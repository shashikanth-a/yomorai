/**
 * The engine's `generateTests` hook: one candidate per scenario whose preview
 * run completed, built from stored evidence, type-checked and run once
 * against the preview (TESTGEN-001..003).
 */
import type { BlobStore, BrowserProvider, Clock, IdGenerator, MetadataStore } from '@yomorai/core';
import type { AuthResolver, EngineDeps } from '@yomorai/engine';
import { BUILTIN_VIEWPORTS, concreteOrigins, StepOutcomes, type TestCandidate } from '@yomorai/schemas';
import { sha256Hex } from '@yomorai/security';
import { candidateFrom } from './candidate.ts';
import { validateCandidate, type Typecheck } from './selfcheck.ts';

export interface TestGeneratorOptions {
  store: Pick<MetadataStore, 'getEvidence' | 'saveTestCandidates' | 'listTestCandidates'>;
  /** Where evidence bytes live. Without it no step outcomes can be read and no candidate is produced. */
  blobs?: Pick<BlobStore, 'get'>;
  browser: BrowserProvider;
  ids: IdGenerator;
  clock: Clock;
  /** Type-checks generated code; `typecheckCandidate` from `node.ts` on Node hosts. */
  typecheck?: Typecheck;
  /** Supplies browser state for scenarios that need a signed-in session. */
  auth?: AuthResolver | null;
  /** At most this many candidates per review. Default 20. */
  maxCandidates?: number;
  /** Stop starting new self-checks after this long. Default 5 minutes. */
  maxDurationMs?: number;
  baseUrlEnv?: string;
}

export function createTestGenerator(opts: TestGeneratorOptions): NonNullable<EngineDeps['generateTests']> {
  const decoder = new TextDecoder();

  /** Step outcomes read back through the evidence record and its content hash; null when anything is missing or altered. */
  async function loadSteps(evidenceId: string | undefined, reviewId: string): Promise<StepOutcomes | null> {
    if (!evidenceId || !opts.blobs) return null;
    const item = await opts.store.getEvidence(evidenceId);
    if (!item || item.reviewId !== reviewId || item.kind !== 'step_outcomes' || item.metadata.environment !== 'preview') return null;
    const bytes = await opts.blobs.get(item.sha256);
    if (!bytes || (await sha256Hex(bytes)) !== item.sha256) return null;
    try {
      const parsed = StepOutcomes.safeParse(JSON.parse(decoder.decode(bytes)));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  return async ({ input, runs, deployments }) => {
    const { reviewId, config } = input;
    const started = opts.clock.now();
    const deadline = started + (opts.maxDurationMs ?? 5 * 60_000);
    const limit = opts.maxCandidates ?? 20;
    const profiles = { ...BUILTIN_VIEWPORTS, ...config.viewports };
    const env = config.environments.preview;
    // A retried stage must not store a second candidate for the same scenario.
    const existing = await opts.store.listTestCandidates({ reviewId });
    const done = new Set(existing.map((c) => c.scenarioId));
    const created: TestCandidate[] = [];

    for (const run of runs) {
      if (existing.length + created.length >= limit || opts.clock.now() >= deadline) break;
      const preview = run.preview;
      if (!preview || !preview.completed || preview.navigationFailed || preview.authChallenge || preview.stoppedBefore !== null) continue;
      if (done.has(run.scenario.id)) continue;
      const outcomesKey = Object.keys(preview.index).find((k) => k.endsWith(':step_outcomes'));
      const previewSteps = await loadSteps(outcomesKey ? preview.index[outcomesKey] : undefined, reviewId);
      if (!previewSteps) continue;
      const candidate = candidateFrom({
        scenario: run.scenario,
        previewSteps,
        evidenceIndex: preview.index,
        reviewId,
        ids: opts.ids,
        viewports: config.viewports,
        ...(opts.baseUrlEnv ? { baseUrlEnv: opts.baseUrlEnv } : {}),
      });
      if (!candidate) continue;
      done.add(run.scenario.id);

      const viewport = profiles[run.scenario.viewport];
      if (!viewport) {
        created.push({ ...candidate, state: 'invalid', selfCheck: { status: 'not_run', message: `viewport profile ${run.scenario.viewport} is not defined` } });
        continue;
      }
      const executionId = opts.ids.next('ex');
      let auth: { origins: string[]; storageState: unknown } | null = null;
      if (run.scenario.authProfile) {
        try {
          auth = opts.auth
            ? await opts.auth.stateFor({ reviewId, repository: input.target.repository, environment: 'preview', profileId: run.scenario.authProfile, baseUrl: deployments.preview.url, executionId })
            : null;
        } catch {
          auth = null;
        }
        if (!auth) {
          created.push({
            ...candidate,
            state: 'invalid',
            selfCheck: { status: 'not_run', message: `the scenario needs auth profile ${run.scenario.authProfile}, which was not available for the self-check` },
          });
          continue;
        }
      }
      created.push(
        await validateCandidate({
          candidate,
          browser: opts.browser,
          baseUrl: deployments.preview.url,
          viewport,
          allowedOrigins: concreteOrigins(env.origins, deployments.preview.url),
          safeRequests: env.safeRequests,
          analysis: config.analysis,
          executionId,
          auth,
          ...(opts.typecheck ? { typecheck: opts.typecheck } : {}),
        }),
      );
    }

    if (created.length > 0) await opts.store.saveTestCandidates(created);
    return created.length;
  };
}
