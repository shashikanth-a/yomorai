import { persistExecution } from '@yomorai/browser';
import { meterMicros, priceBook, scopesFor, settleOperation, type BlobStore, type BrowserProvider, type Clock, type MetadataStore, type ScopeLimit } from '@yomorai/core';
import { planScenarios, profileFor, viewportProfiles } from '@yomorai/scenarios';
import { YomoraiError, type AuditInput, type IntentRecord, type Permission, type RepoConfig, type RepoSettings, type SpendEntryInput } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { blockedAuditRecords } from './navigation.ts';
import { expiryFor } from '@yomorai/storage';
import { baselineCacheKey, cacheEntryFor, productionCommitNow } from './baseline-cache.ts';
import type { LedgerPort } from './context.ts';
import { knownRoutes } from './pipeline.ts';
import { derivedIds } from './pool.ts';

/**
 * Opt-in production-baseline pre-capture (AUTHZ-008, design D9).
 *
 * Off by default. A maintainer enables it per repository; the change is audited, and so is a refusal.
 * When the default branch deploys, the configured production scenarios run at the deployed commit, under
 * the production guard and within the budget, and their captures enter the baseline cache (STORE-006).
 * Later reviews whose production reports that commit may reuse them, under the cache's own key rules.
 *
 * This executes against production before, and independently of, any pull-request approval. It never
 * opens a preview deployment and never runs pull-request code: the only URL it visits is production's.
 */

/**
 * Change the setting. Only a maintainer may (the repository's approver permission, AUTHZ-004: maintain on
 * organisation repositories, admin on personal ones); a refusal is audited as well as a change.
 */
export async function setPrecapture(input: {
  store: Pick<MetadataStore, 'getRepoSettings' | 'putRepoSettings' | 'appendAudit'>;
  repository: string;
  enabled: boolean;
  actor: string;
  /** The actor's live permission on the repository, and whether it reaches the maintainer level. */
  permission: Permission;
  maintainer: boolean;
  nowIso: string;
}): Promise<{ ok: true; settings: RepoSettings } | { ok: false; reason: 'not_maintainer' }> {
  const record = (outcome: AuditInput['outcome'], reason: string): AuditInput => ({
    actor: { type: 'user', id: input.actor },
    action: 'precapture_setting_changed',
    target: { repository: input.repository, subject: 'precapture:' + (input.enabled ? 'on' : 'off') },
    outcome,
    reason,
  });
  if (!input.maintainer) {
    await input.store.appendAudit(record('denied', 'not_maintainer:' + input.permission));
    return { ok: false, reason: 'not_maintainer' };
  }
  const settings = await input.store.getRepoSettings(input.repository);
  const next: RepoSettings = { ...settings, precapture: { enabled: input.enabled, changedBy: input.actor, changedAt: input.nowIso } };
  // AUDIT-006: the setting and the record of its change are written in one transaction.
  await input.store.putRepoSettings(input.repository, next, record('success', input.enabled ? 'enabled: executes against production before and independently of pull-request approval' : 'disabled'));
  return { ok: true, settings: next };
}

const EMPTY_INTENT: IntentRecord = {
  summary: 'production baseline pre-capture',
  items: [],
  affectedRoutes: [],
  affectedComponents: [],
  dataDependencies: [],
  navigation: [],
  uncertainty: { level: 'high', reasons: ['no pull request'], openQuestions: [] },
  suspiciousContent: [],
  inferredBy: { model: null, promptVersion: null },
};

export interface PrecaptureDeps {
  store: MetadataStore;
  blobs: BlobStore;
  browser: BrowserProvider;
  ledger: LedgerPort;
  clock: Clock;
  fetch: typeof fetch;
  installationId: string;
  secretValues: string[];
}

export type PrecaptureOutcome =
  | { status: 'not_enabled' }
  | { status: 'skipped'; reason: 'not_default_branch' | 'commit_mismatch' | 'not_production' | 'cache_disabled' }
  | { status: 'captured'; scenarios: number; cached: number; executions: number };

const EXECUTION_ESTIMATE_MS = 90_000;

/**
 * Run the pre-capture for one default-branch deployment. Nothing happens unless the repository's
 * setting is on; production must still report the deployed commit; only production is visited.
 */
export async function precaptureProduction(
  deps: PrecaptureDeps,
  input: {
    repository: string;
    config: RepoConfig;
    /** The deployed default-branch commit. */
    commit: string;
    /** Production as configured; must be in the production origin allowlist. */
    productionUrl: string;
    /** The ref the deployment was made from, and the repository's default branch. */
    ref: string;
    defaultBranch: string;
  },
): Promise<PrecaptureOutcome> {
  const settings = await deps.store.getRepoSettings(input.repository);
  if (!settings.precapture.enabled) return { status: 'not_enabled' };
  if (input.ref !== input.defaultBranch && input.ref !== 'refs/heads/' + input.defaultBranch) return { status: 'skipped', reason: 'not_default_branch' };
  const { config } = input;
  const production = config.environments.production;
  if (!production.origins.includes(new URL(input.productionUrl).origin)) return { status: 'skipped', reason: 'not_production' };
  if (config.cache.productionTtlMinutes <= 0) return { status: 'skipped', reason: 'cache_disabled' };
  // The capture must be of the commit that was deployed, and production must say so itself.
  if ((await productionCommitNow(deps.fetch, input.productionUrl, production.readiness.buildIdPath)) !== input.commit) return { status: 'skipped', reason: 'commit_mismatch' };

  const runId = 'pre_' + input.commit.slice(0, 12);
  const book = priceBook(config.budgets.prices ?? null);
  const redactor = createRedactor(deps.secretValues);
  const now = () => deps.clock.now();
  const scopes = (): ScopeLimit[] => [
    // Pre-capture has no review; it is charged to the repository and installation, plus a scope of its own.
    { scope: 'precapture:' + input.repository + ':' + input.commit, limitUsd: config.budgets.perReviewUsd },
    ...scopesFor({ reviewId: runId, repository: input.repository, installationId: deps.installationId, nowMs: now(), budgets: config.budgets }).filter((s) => !s.scope.startsWith('review:')),
  ];
  const profiles = viewportProfiles(config);
  // The configured production scenarios: configured routes and scenarios, with no pull request to scope them.
  const planned = planScenarios({ config, intent: EMPTY_INTENT, routes: knownRoutes(config, []) })
    .scenarios
    // Signed-in scenarios need an identity a pull request's review would choose; they are not pre-captured.
    .filter((s) => !profileFor(s, 'production', config));
  let executions = 0;
  let cached = 0;

  await deps.store.appendAudit({
    actor: { type: 'system', id: 'precapture' },
    action: 'precapture_executed',
    target: { repository: input.repository, sha: input.commit, subject: 'production ' + new URL(input.productionUrl).origin },
    outcome: 'success',
    reason: 'enabled_by:' + (settings.precapture.changedBy ?? 'unknown'),
  });

  for (const scenario of planned) {
    for (const pass of [1, 2]) {
      const opId = runId + ':precapture:' + scenario.id + ':' + pass;
      const estimate = meterMicros(book, 'browser', EXECUTION_ESTIMATE_MS) + meterMicros(book, 'storage', 50_000_000);
      const reserved = await deps.ledger.reserve({ opId, reviewId: runId, amountUsd: estimate / 1_000_000, scopes: scopes() });
      if (!reserved.ok) throw new YomoraiError('budget_exhausted', 'The ' + reserved.scope.split(':')[0] + ' budget cannot cover a pre-capture.');
      const ids = derivedIds(opId);
      const executionId = 'ex_' + ids.token;
      let micros = 0;
      let settled = false;
      try {
        const result = await deps.browser.execute({
          executionId,
          environment: 'production',
          baseUrl: input.productionUrl,
          scenario,
          viewport: profiles[scenario.viewport]!,
          viewportName: scenario.viewport,
          // The production guard (SCEN-003) and the navigation allowlist apply as in any review.
          allowedOrigins: production.origins,
          safeRequests: production.safeRequests,
          ignoredRequests: production.ignoredRequests,
          analysis: config.analysis,
          stopBefore: null,
          auth: null,
          audits: { axe: pass === 1, focusOrder: pass === 1 },
          ...(pass === 2 ? { capture: 'variance' as const } : {}),
        });
        executions++;
        const persisted = await persistExecution({
          result,
          provenance: {
            reviewId: runId,
            repository: input.repository,
            prNumber: 0,
            commitSha: input.commit,
            deploymentId: 'precapture',
            route: scenario.route,
            viewport: scenario.viewport,
            pass,
            attempt: 1,
          },
          blobs: deps.blobs,
          store: deps.store,
          ids,
          redactor,
          expiresAt: (kind) => expiryFor(kind, config.retention, now()),
        });
        const entries: SpendEntryInput[] = [
          {
            reviewId: null,
            repository: input.repository,
            installationId: deps.installationId,
            opId,
            category: 'browser',
            stage: 'precapture',
            purpose: 'browser_seconds',
            provider: result.browserProvider,
            model: null,
            effort: null,
            tokens: null,
            quantity: { unit: 'ms', amount: Math.round(result.browserSeconds * 1000) },
            latencyMs: Math.round(result.browserSeconds * 1000),
            status: 'ok',
            cached: false,
            costMicros: meterMicros(book, 'browser', Math.round(result.browserSeconds * 1000)),
            priceTableVersion: book.version,
            profile: null,
          },
          {
            reviewId: null,
            repository: input.repository,
            installationId: deps.installationId,
            opId,
            category: 'storage',
            stage: 'precapture',
            purpose: 'storage_bytes',
            provider: 'evidence',
            model: null,
            effort: null,
            tokens: null,
            quantity: { unit: 'bytes', amount: persisted.bytes },
            latencyMs: null,
            status: 'ok',
            cached: false,
            costMicros: meterMicros(book, 'storage', persisted.bytes),
            priceTableVersion: book.version,
            profile: null,
          },
        ];
        micros = await settleOperation(deps, opId, entries);
        settled = true;
        for (const a of blockedAuditRecords(result.blocked, (t) => redactor.redact(t))) {
          await deps.store.appendAudit({
            actor: { type: 'system', id: 'browser' },
            action: a.action,
            target: { repository: input.repository, sha: input.commit, executionId, subject: a.subject },
            outcome: 'denied',
            reason: a.reason,
          });
        }
        const nav = result.steps.steps.find((s) => s.action === 'navigate');
        const last = result.checkpoints.at(-1);
        const run = {
          ref: {
            executionId,
            index: persisted.index,
            checkpoints: result.checkpoints.map((c) => c.name),
            firstGuardedStep: result.firstGuardedStep,
            firstGuardedRequest: result.firstGuardedRequest ? redactor.redact(result.firstGuardedRequest).slice(0, 200) : null,
            browserVersion: result.browserVersion,
            authenticated: false,
            completed: result.steps.completed,
            stoppedBefore: result.steps.stoppedBefore,
            authChallenge: result.authChallenge,
            navigationFailed: Boolean(nav && nav.outcome !== 'succeeded'),
            navigationReason: nav && nav.outcome !== 'succeeded' ? redactor.redact(nav.message ?? nav.outcome).slice(0, 300) : null,
          },
          gaps: persisted.gaps,
          domEvidence: last ? (persisted.index[last.name + ':dom_snapshot'] ?? null) : null,
        };
        const key = await baselineCacheKey({
          repository: input.repository,
          productionCommit: input.commit,
          scenario,
          viewport: profiles[scenario.viewport]!,
          browserVersion: result.browserVersion,
          authProfile: 'none',
          analysis: config.analysis,
          guard: { origins: config.environments.production.origins, safeRequests: config.environments.production.safeRequests, ignoredRequests: config.environments.production.ignoredRequests },
          pass,
        });
        const entry = await cacheEntryFor({
          store: deps.store,
          key,
          repository: input.repository,
          productionCommit: input.commit,
          scenarioId: scenario.id,
          pass,
          originReviewId: runId,
          run,
          nowMs: now(),
          ttlMs: config.cache.productionTtlMinutes * 60_000,
        });
        // A pass 2 without its pass 1 is useless for self-variance; a deploy during the capture voids it.
        const still = entry ? (await productionCommitNow(deps.fetch, input.productionUrl, production.readiness.buildIdPath)) === input.commit : false;
        if (entry && still) {
          await deps.store.putBaselineCache(entry);
          cached++;
        } else if (pass === 1) {
          break;
        }
      } finally {
        // A failed capture settles at zero, with an entry that says so.
        if (!settled)
          await settleOperation(deps, opId, [
            {
              reviewId: null,
              repository: input.repository,
              installationId: deps.installationId,
              opId,
              category: 'browser',
              stage: 'precapture',
              purpose: 'browser_seconds',
              provider: deps.browser.name,
              model: null,
              effort: null,
              tokens: null,
              quantity: null,
              latencyMs: null,
              status: 'error',
              cached: false,
              costMicros: micros,
              priceTableVersion: book.version,
              profile: null,
            },
          ]);
      }
    }
  }
  return { status: 'captured', scenarios: planned.length, cached, executions };
}
