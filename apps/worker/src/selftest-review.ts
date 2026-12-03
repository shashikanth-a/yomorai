import { documentedFacts, PLAN_DEFAULTS } from '@yomorai/ai';
import { readSpendView, type BlobStore, type Clock, type MetadataStore, type OpResult, type PullRequestEvent } from '@yomorai/core';
import { parseBuildId } from '@yomorai/deployments';
import type { ReviewInput } from '@yomorai/engine';
import { BUILTIN_VIEWPORTS, RepoConfig, type ChangedFile, type Deployment, type Permission, type Review } from '@yomorai/schemas';
import { putVerified } from '@yomorai/storage';
import type { RepoSetup, StartOptions } from './repo-core.ts';
import { SOURCE_LIMITS } from './review-run.ts';

/**
 * Operator self-test review (DEPLOYOPS-002): a full review of two given origins with a supplied pull
 * request, run by the real `ReviewWorkflow` (Browser Run, the configured or plan-default models, the
 * spend ledger, evidence in R2), without GitHub. It exists so that an operator can measure and check a
 * deployment before any repository is connected.
 *
 *   POST /healthz/review        { production, preview, pr: { title, body, diff | files }, routes?, viewports?, ... }
 *                               → { reviewId, repository }
 *   GET  /healthz/review/<id>   → state, stage timings, findings, spend by category and every model call
 *
 * Both are behind SELFTEST_TOKEN, exactly like /healthz/deep (404 when it is unset). The review belongs
 * to a reserved repository name, `yomorai-selftest/<name>`, which no GitHub installation can have, so
 * nothing is read from or published to GitHub. The token holder is the approver; the approval is
 * recorded like any other, against the exact head commit.
 */

export const SELFTEST_OWNER = 'yomorai-selftest';
export const SELFTEST_INSTALLATION = 'selftest';
const ACTOR = 'selftest:operator';

export interface SelfTestReviewRequest {
  production: string;
  preview: string;
  /** Commits the two origins serve; read from `buildIdPath` when not given. */
  productionSha?: string;
  previewSha?: string;
  pr: { number?: number; title: string; body: string; labels?: string[]; author?: string; diff?: string; files?: ChangedFile[] };
  routes?: string[];
  viewports?: string[];
  /** Source files at the head commit, for impact analysis (optional, bounded like a prepared review's). */
  source?: Record<string, string>;
  /** `yomorai-selftest/<name>`: reviews under one name share a production-baseline cache. */
  name?: string;
  /**
   * Measurement only: a documented Workers AI vision model to use instead of the plan default (the
   * reasoning model stays the plan default). Plan defaults change only through the bake-off (VERIFY-015).
   */
  visualModel?: string;
  buildIdPath?: string;
  /** SCEN-011: where interaction scenarios run (default `all_routes`, the repository default). */
  deriveOn?: 'all_routes' | 'changed_routes';
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function httpsOrigin(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The changed files of a unified diff (`git diff` output). Only what a pull request's file list carries:
 * path, status, line counts and the patch text.
 */
export function parseUnifiedDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git '));
  for (const section of sections) {
    const head = /^diff --git a\/(\S+) b\/(\S+)/.exec(section);
    if (!head) continue;
    const [, from, to] = head as unknown as [string, string, string];
    const lines = section.split('\n');
    const hunk = lines.findIndex((l) => l.startsWith('@@'));
    const body = hunk === -1 ? [] : lines.slice(hunk);
    const status: ChangedFile['status'] = /^new file mode/m.test(section) ? 'added' : /^deleted file mode/m.test(section) ? 'removed' : from !== to ? 'renamed' : 'modified';
    files.push({
      path: to,
      ...(status === 'renamed' ? { previousPath: from } : {}),
      status,
      additions: body.filter((l) => l.startsWith('+')).length,
      deletions: body.filter((l) => l.startsWith('-')).length,
      ...(body.length ? { patch: body.join('\n').replace(/\n$/, '') } : {}),
    });
  }
  return files;
}

/** Validate a POST /healthz/review body. Nothing in it is executed; origins must be https. */
export function parseSelfTestRequest(body: unknown): Parsed<SelfTestReviewRequest> {
  const bad = (message: string): Parsed<SelfTestReviewRequest> => ({ ok: false, message });
  if (!isObject(body)) return bad('The body must be a JSON object.');
  const production = httpsOrigin(body.production);
  const preview = httpsOrigin(body.preview);
  if (!production || !preview) return bad('production and preview must be https origins.');
  if (production === preview) return bad('production and preview must be different origins.');
  for (const k of ['productionSha', 'previewSha'] as const)
    if (body[k] !== undefined && (typeof body[k] !== 'string' || !SHA.test(body[k] as string))) return bad(k + ' must be a 40-character lower-case hex commit id.');
  const pr = body.pr;
  if (!isObject(pr) || typeof pr.title !== 'string' || typeof pr.body !== 'string') return bad('pr.title and pr.body are required strings.');
  if (pr.number !== undefined && !(Number.isInteger(pr.number) && (pr.number as number) >= 1)) return bad('pr.number must be a positive integer.');
  if (pr.labels !== undefined && !strings(pr.labels)) return bad('pr.labels must be a list of strings.');
  if (pr.author !== undefined && typeof pr.author !== 'string') return bad('pr.author must be a string.');
  if (pr.diff !== undefined && typeof pr.diff !== 'string') return bad('pr.diff must be a unified diff.');
  if (pr.files !== undefined && !Array.isArray(pr.files)) return bad('pr.files must be a list of changed files.');
  const routes = body.routes;
  if (routes !== undefined && !(strings(routes) && routes.length >= 1 && routes.length <= 20 && routes.every((r) => r.startsWith('/')))) return bad('routes must be 1 to 20 paths starting with "/".');
  const viewports = body.viewports;
  if (viewports !== undefined && !(strings(viewports) && viewports.length >= 1 && viewports.every((v) => v in BUILTIN_VIEWPORTS)))
    return bad('viewports must name built-in viewports: ' + Object.keys(BUILTIN_VIEWPORTS).join(', ') + '.');
  if (body.name !== undefined && !(typeof body.name === 'string' && NAME.test(body.name))) return bad('name must be 1 to 40 lower-case letters, digits or hyphens.');
  if (body.visualModel !== undefined && !(typeof body.visualModel === 'string' && documentedFacts(body.visualModel).imageInput === true))
    return bad('visualModel must be a documented Workers AI model with image input.');
  if (body.buildIdPath !== undefined && !(typeof body.buildIdPath === 'string' && body.buildIdPath.startsWith('/'))) return bad('buildIdPath must start with "/".');
  if (body.deriveOn !== undefined && body.deriveOn !== 'all_routes' && body.deriveOn !== 'changed_routes') return bad('deriveOn must be all_routes or changed_routes.');
  const source = body.source;
  if (source !== undefined && !(isObject(source) && Object.values(source).every((v) => typeof v === 'string'))) return bad('source must map paths to file contents.');
  const files = pr.files !== undefined ? (pr.files as ChangedFile[]) : typeof pr.diff === 'string' ? parseUnifiedDiff(pr.diff) : [];
  return {
    ok: true,
    value: {
      production,
      preview,
      ...(typeof body.productionSha === 'string' ? { productionSha: body.productionSha } : {}),
      ...(typeof body.previewSha === 'string' ? { previewSha: body.previewSha } : {}),
      pr: {
        ...(pr.number !== undefined ? { number: pr.number as number } : {}),
        title: pr.title,
        body: pr.body,
        ...(pr.labels !== undefined ? { labels: pr.labels as string[] } : {}),
        ...(pr.author !== undefined ? { author: pr.author as string } : {}),
        files,
      },
      ...(routes !== undefined ? { routes: routes as string[] } : {}),
      ...(viewports !== undefined ? { viewports: viewports as string[] } : {}),
      ...(source !== undefined ? { source: source as Record<string, string> } : {}),
      ...(body.name !== undefined ? { name: body.name as string } : {}),
      ...(body.buildIdPath !== undefined ? { buildIdPath: body.buildIdPath as string } : {}),
      ...(body.visualModel !== undefined ? { visualModel: body.visualModel as string } : {}),
      ...(body.deriveOn !== undefined ? { deriveOn: body.deriveOn as 'all_routes' | 'changed_routes' } : {}),
    },
  };
}

/** The repository agent as the self-test uses it. */
export interface SelfTestAgent {
  configure(setup: RepoSetup): Promise<void>;
  requestReview(input: {
    pr: PullRequestEvent['pr'];
    actor: string;
    permission: Permission;
    trigger: Review['trigger'];
  }): Promise<{ ok: true; reviewId: string; created: boolean } | { ok: false; reason: string }>;
  approve(input: { prNumber: number; sha: string; actor: string; permission: Permission; channel: 'cli' }): Promise<{ ok: true } | { ok: false; message?: string; reason?: string }>;
  getReview(reviewId: string): Promise<Review | null>;
  startExecution(reviewId: string, options: StartOptions): Promise<OpResult>;
}

export interface SelfTestDeps {
  agent(repository: string): SelfTestAgent;
  /** Where prepared review inputs are kept (the workflow's input store). */
  inputs: BlobStore;
  fetch: typeof fetch;
  clock: Clock;
}

export class SelfTestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The bounded subset of the supplied source, as a prepared review would collect it. */
function boundedSource(source: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let total = 0;
  for (const [path, text] of Object.entries(source).slice(0, SOURCE_LIMITS.maxFiles)) {
    if (text.length > SOURCE_LIMITS.maxFileBytes || total + text.length > SOURCE_LIMITS.maxTotalBytes) continue;
    total += text.length;
    out[path] = text;
  }
  return out;
}

async function servedCommit(deps: SelfTestDeps, origin: string, path: string): Promise<string> {
  let text = '';
  try {
    const res = await deps.fetch(new URL(path, origin).href, { redirect: 'manual', headers: { 'cache-control': 'no-cache' } });
    if (res.ok) text = await res.text();
  } catch {
    // reported below
  }
  const sha = parseBuildId(text);
  if (!sha) throw new SelfTestError(422, 'No commit id at ' + origin + path + '; pass productionSha and previewSha.');
  return sha;
}

/** The configuration a self-test review runs with: static deployments, the requested routes as critical routes. */
export function selfTestConfig(r: Pick<SelfTestReviewRequest, 'production' | 'preview' | 'routes' | 'viewports' | 'buildIdPath' | 'visualModel' | 'deriveOn'>): RepoConfig {
  const readiness = { buildIdPath: r.buildIdPath ?? '/build-id' };
  return RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: [r.production], discovery: [{ type: 'static', url: r.production }], readiness },
      preview: { origins: [r.preview], discovery: [{ type: 'static', url: r.preview }], readiness },
    },
    routes: { include: (r.routes ?? ['/']).map((path) => ({ path, critical: true })) },
    defaultViewports: r.viewports ?? ['desktop-1440'],
    ...(r.deriveOn ? { budgets: { limits: { deriveOn: r.deriveOn } } } : {}),
    ...(r.visualModel ? { models: { visual: { provider: 'workers-ai', model: r.visualModel }, reasoning: PLAN_DEFAULTS.paid.reasoning, judge: PLAN_DEFAULTS.paid.judge } } : {}),
  });
}

/**
 * Create, approve and start a self-test review. The prepared input is stored first, so the workflow's
 * `prepare` step only reads it back.
 */
export async function startSelfTestReview(deps: SelfTestDeps, r: SelfTestReviewRequest): Promise<{ reviewId: string; repository: string; baseSha: string; headSha: string }> {
  const repository = SELFTEST_OWNER + '/' + (r.name ?? 'sample');
  const config = selfTestConfig(r);
  const buildIdPath = config.environments.production.readiness.buildIdPath ?? '/build-id';
  const baseSha = r.productionSha ?? (await servedCommit(deps, r.production, buildIdPath));
  const headSha = r.previewSha ?? (await servedCommit(deps, r.preview, buildIdPath));
  const number = r.pr.number ?? 1;
  const agent = deps.agent(repository);
  await agent.configure({ repository, isOrgRepo: false, policy: { triggers: config.triggers, trust: config.trust }, configVersion: 'selftest', installationId: SELFTEST_INSTALLATION });
  const pr = { number, headSha, baseSha, baseRef: 'main', author: r.pr.author ?? 'selftest', isFork: false, isDraft: false, labels: r.pr.labels ?? [], seq: deps.clock.now() };
  const created = await agent.requestReview({ pr, actor: ACTOR, permission: 'admin', trigger: 'api' });
  if (!created.ok) throw new SelfTestError(409, 'The review could not be created: ' + created.reason);
  if (!created.created) throw new SelfTestError(409, 'A review of this pull request at ' + headSha + ' already exists (' + created.reviewId + '); pass another previewSha or pr.number.');
  if ((await agent.getReview(created.reviewId))?.state === 'pending_approval') {
    const approved = await agent.approve({ prNumber: number, sha: headSha, actor: ACTOR, permission: 'admin', channel: 'cli' });
    if (!approved.ok) throw new SelfTestError(409, 'The review could not be approved: ' + (approved.message ?? approved.reason ?? 'refused'));
  }
  const review = await agent.getReview(created.reviewId);
  if (!review) throw new SelfTestError(500, 'The review disappeared.');
  const deployment = (environment: 'production' | 'preview', url: string, sha: string): Deployment => ({
    environment,
    url,
    provider: 'static',
    deploymentId: 'selftest-' + environment + '-' + sha.slice(0, 12),
    sha,
    source: 'selftest',
    readyAt: null,
  });
  const input: ReviewInput = {
    reviewId: review.id,
    traceId: review.traceId,
    target: review.target,
    pr: { repository, number, title: r.pr.title, body: r.pr.body, labels: pr.labels, author: pr.author, baseRef: 'main', baseSha, headSha, isFork: false, isDraft: false, files: r.pr.files ?? [] },
    config,
    isFork: false,
    files: boundedSource(r.source ?? {}),
    deployments: { production: deployment('production', r.production, baseSha), preview: deployment('preview', r.preview, headSha) },
    only: { ...(r.routes ? { routes: r.routes } : {}), ...(r.viewports ? { viewports: r.viewports } : {}) },
  };
  const stored = await putVerified(deps.inputs, new TextEncoder().encode(JSON.stringify(input)), 'application/json');
  const started = await agent.startExecution(review.id, { selftest: { inputKey: stored.sha256 } });
  if (!started.ok) throw new SelfTestError(409, 'The review could not be started: ' + started.reason);
  return { reviewId: review.id, repository, baseSha, headSha };
}

const ms = (a: string | null, b: string | null) => (a && b ? Date.parse(b) - Date.parse(a) : null);

async function publicationTimes(store: Pick<MetadataStore, 'getPart'>, reviewId: string, createdAt: string) {
  const at = async (key: string) => ((await store.getPart?.(reviewId, 'publish', key))?.value as { at?: string; pending?: boolean } | undefined) ?? null;
  const [interim, verdict, enriched] = [await at('interim'), await at('verdict'), await at('enriched')];
  return {
    interimMs: interim?.at ? ms(createdAt, interim.at) : null,
    verdictMs: verdict?.at ? ms(createdAt, verdict.at) : null,
    descriptionsPendingAtVerdict: verdict?.pending ?? null,
    enrichedMs: enriched?.at ? ms(createdAt, enriched.at) : null,
  };
}

/** What GET /healthz/review/<id> answers: state and stage timings, findings, spend and every model call. */
export async function selfTestReviewStatus(
  deps: { store: Pick<MetadataStore, 'getReview' | 'getReport' | 'listSpend' | 'spendSummary' | 'verifySpend' | 'getPart'>; agent(repository: string): Pick<SelfTestAgent, 'getReview'> },
  reviewId: string,
): Promise<Record<string, unknown> | null> {
  const mirrored = await deps.store.getReview(reviewId);
  if (!mirrored || !mirrored.target.repository.startsWith(SELFTEST_OWNER + '/')) return null;
  const review = (await deps.agent(mirrored.target.repository).getReview(reviewId)) ?? mirrored;
  const report = await deps.store.getReport(reviewId);
  const spend = await readSpendView(deps.store, { kind: 'review', id: reviewId, period: null });
  const entries = await deps.store.listSpend({ reviewId });
  return {
    reviewId,
    repository: review.target.repository,
    target: review.target,
    state: review.state,
    failure: review.failure ?? null,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    wallMs: ms(review.createdAt, review.updatedAt),
    // LIFE-015: when the verdict (check run conclusion) went out, and when the comment edit added the descriptions.
    publications: await publicationTimes(deps.store, reviewId, review.createdAt),
    stages: review.stages.map((s) => ({ stage: s.stage, status: s.status, attempts: s.attempts, startedAt: s.startedAt, endedAt: s.endedAt, ms: ms(s.startedAt, s.endedAt), message: s.message })),
    report: report && {
      conclusion: report.conclusion,
      partial: report.partial,
      costUsd: report.costUsd,
      scenarios: report.scenarios.map((s) => ({ id: s.id, route: s.route, viewport: s.viewport, status: s.status, sources: s.sources })),
      findings: report.findings.map((f) => ({
        category: f.category,
        kind: f.observation.kind,
        route: f.route,
        viewport: f.viewport,
        selector: f.observation.selector,
        classification: f.classification,
        severity: f.severity,
        intentRef: f.intentRef,
        proposed: f.gate.proposed,
        proposedSeverity: f.gate.proposedSeverity,
        summary: f.observation.summary,
        rules: f.gate.rules,
      })),
      intent: report.intent
        ? report.intent.items.map((i) => ({ id: i.id, kind: i.kind, source: i.source, statement: i.statement, quote: i.quote, routes: i.routes, components: i.components, categories: i.categories }))
        : null,
    },
    spend: {
      totalMicros: spend.totals.totalMicros,
      byCategory: spend.totals.byCategory,
      byStage: spend.totals.byStage,
      byModel: spend.totals.byModel,
      verified: spend.verified,
      // AUDIT-008: unverified only because entries were still being appended, not a failed check.
      ...(spend.stillWriting ? { stillWriting: true } : {}),
      priceTable: spend.priceTable,
      notice: spend.notice,
    },
    operations: entries.map((e) => ({
      at: e.at,
      category: e.category,
      stage: e.stage,
      purpose: e.purpose,
      model: e.model,
      effort: e.effort,
      tokens: e.tokens,
      quantity: e.quantity,
      latencyMs: e.latencyMs,
      status: e.status,
      cached: e.cached,
      costMicros: e.costMicros,
      maxOutputTokens: e.profile?.maxOutputTokens ?? null,
    })),
  };
}
