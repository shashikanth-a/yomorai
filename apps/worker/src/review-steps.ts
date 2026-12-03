import type { Scenario, StageName } from '@yomorai/schemas';
import type { Logger } from '@yomorai/telemetry';

/**
 * How one review runs as Workflow steps (LIFE-013, LIFE-014), without the Workflows runtime around it.
 *
 * - Every engine stage is its own named step, `stage:<name>`. The engine records each stage's result,
 *   so a step that is retried, or a Workflow resumed after eviction, repeats only what did not finish.
 * - The browser work is split into steps per scenario batch, `exec:<wave>:<n>`, fanned out at once with
 *   `Promise.all`. Each batch step runs its scenarios' previews, then their production passes and their
 *   comparisons, on one browser with several contexts, and records every finished execution and
 *   comparison. The stage steps that follow assemble those records in plan order.
 * - Scenarios derived from what the first wave's visits found run in a second wave; which ones run is
 *   decided from the first wave's results by the same rule the engine applies (SCEN-007, SCEN-010).
 * - Deployments that are not ready yet are polled between steps with durable sleep: no step stays open
 *   while waiting. The readiness deadline is fixed by the first probe, a step result, so it is the same on
 *   every replay of the Workflow; later probes are given it.
 * - `finish` cleans up in one step and publishes the final check in another, `finish:check`; they are
 *   independent, and either failing after its retries is logged: the Workflow still ends with its outcome.
 * - Performance measurement runs in its own step beside the browser work (PERF-006). When the other
 *   stages are done first, the report is published with performance pending, and a final publication
 *   step updates it once the measurement step has finished.
 * - Visual description runs in its own step beside classification (VISUAL-008): the verdict is published
 *   without it, and a last publication step adds the descriptions to the comment once (LIFE-015).
 * - Test candidates are generated in the step after the verdict's (TESTGEN-005), or, when performance held the
 *   verdict back, in a step after the final publication. The review ends in whichever step comes last.
 * - Step names are deterministic, every step's timeout is at most 30 minutes, and permanent failures
 *   (invalid configuration, missing authorization, a stale review) are not retried.
 */

export interface StepConfig {
  retries: { limit: number; delay: string; backoff: 'constant' | 'linear' | 'exponential' };
  timeout: string;
}

/** The part of `WorkflowStep` this uses. */
export interface StepRuntime {
  do<T>(name: string, config: StepConfig, run: () => Promise<T>): Promise<T>;
  sleep(name: string, durationMs: number): Promise<void>;
}

export type StageRun = { status: 'paused' | 'succeeded' | 'stopped' | 'failed'; reason?: string };

/** A deployment probe's answer: ready, or poll again after `retryInMs`, until `deadlineMs`. */
export type ProbeAnswer = { ready: true } | { ready: false; retryInMs: number; deadlineMs: number };

export interface ReviewSteps {
  /**
   * Are both deployments discoverable and ready? Checked once, never waited for inside the step. The first probe
   * fixes the readiness deadline (`deadlineMs` undefined); every later probe is given the first one's deadline.
   */
  probeDeployments(deadlineMs?: number): Promise<ProbeAnswer>;
  /** Run the engine up to and including `stage`. */
  runUntil(stage: StageName): Promise<StageRun>;
  /**
   * PERF-006: run the performance measurement on its own, once the deployments are known. Without it the
   * measurement runs as an ordinary stage between comparison and visual description.
   */
  runPerformance?(): Promise<StageRun>;
  /**
   * VISUAL-008: run the visual description on its own, once the comparison is done. Without it the
   * description runs as an ordinary stage between comparison and classification.
   */
  runVision?(): Promise<StageRun>;
  /** The scenarios the plan stage chose (after it has run). */
  planned(): Promise<{ scenarios: Scenario[]; maxScenarios: number; maxDerivedPerRoute: number }>;
  /** Run one batch: previews, production passes and comparisons of `scenarios`; visits report what they found. */
  runBatch(name: string, scenarios: Scenario[]): Promise<{ derived: Record<string, Scenario[]> }>;
  /** The derived scenarios that run, chosen from what every visit found. */
  chooseDerived(planned: Scenario[], found: Record<string, Scenario[]>, limits: { maxScenarios: number; maxDerivedPerRoute: number }): Scenario[];
  now(): number;
  /**
   * Batch steps in flight at once (default: every batch of a wave). The Worker passes the repository's
   * browser limit: more batches than browsers would only wait for a browser. Each batch runs in a Durable
   * Object of its own (`BatchRunner`), because the steps of one Workflow instance share one isolate's memory.
   */
  maxParallelBatches?: number;
}

/** Steps are bounded well under the platform's guidance of 30 minutes. */
export const STEP_TIMEOUT = '25 minutes';
export const BATCH_SIZE = 4;
const STAGE_RETRIES: StepConfig['retries'] = { limit: 3, delay: '10 seconds', backoff: 'exponential' };
const BATCH_RETRIES: StepConfig['retries'] = { limit: 3, delay: '15 seconds', backoff: 'exponential' };

/** Engine stages in order; the browser stages are preceded by their batch steps. */
const BEFORE_BROWSER: StageName[] = ['analyze_intent', 'plan_scenarios'];
const AFTER_BROWSER: StageName[] = ['execute_preview', 'execute_production', 'compare', 'measure_performance', 'describe_visual', 'classify', 'report', 'publish', 'generate_tests'];
const VISION_RETRIES: StepConfig['retries'] = STAGE_RETRIES;

export const chunk = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

const FINISH_CONFIG: StepConfig = { retries: { limit: 4, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' };

/**
 * An error as it may cross the Workflows step boundary, which keeps only `name` and `message`: its code goes in a
 * `[yomorai:<code>]` prefix of the message.
 */
export function withCodeInMessage(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code !== 'string' || message.startsWith('[yomorai:')) return error instanceof Error ? error : new Error(message);
  return new Error('[yomorai:' + code + '] ' + message);
}

/** The code of an error that crossed the step boundary (`withCodeInMessage`); `error` when it has none. */
export const codeOfStepError = (error: unknown): string => /^\[yomorai:([a-z_]+)\]/.exec(error instanceof Error ? error.message : '')?.[1] ?? 'error';

/**
 * The end of every review, as two independent steps. `finish` cleans up (idempotent, so a retried step is safe);
 * `finish:check` publishes the final check, with its own retries for a transient failure, and runs whether or not the
 * cleanup succeeded. Either one still failing after its retries is logged (`release_failed`, `check_not_published`):
 * the Workflow ends with its outcome either way.
 */
export async function finishReview(step: StepRuntime, r: { cleanup(): Promise<void>; check(): Promise<void> }, logger: Logger): Promise<void> {
  await step
    .do('finish', FINISH_CONFIG, async () => {
      await r.cleanup().catch((error: unknown) => {
        throw withCodeInMessage(error);
      });
    })
    .catch((error: unknown) => logger.warn('release_failed', { code: codeOfStepError(error) }));
  await step
    .do('finish:check', FINISH_CONFIG, async () => {
      await r.check().catch((error: unknown) => {
        throw withCodeInMessage(error);
      });
    })
    .catch((error: unknown) => logger.warn('check_not_published', { code: codeOfStepError(error) }));
}

export async function runReviewSteps(step: StepRuntime, r: ReviewSteps): Promise<StageRun> {
  const stage = (name: StageName) => step.do('stage:' + name, { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runUntil(name));
  const stopped = (o: StageRun) => o.status === 'stopped' || o.status === 'failed' || o.status === 'succeeded';

  // Deployments: poll with durable sleep until ready or the readiness deadline; then the stage decides. The deadline
  // comes from the first probe's recorded result, so a replay after a sleep does not move it.
  let deadlineMs: number | undefined;
  for (let n = 1; ; n++) {
    const probe = await step.do('deployments:probe:' + n, { retries: STAGE_RETRIES, timeout: '2 minutes' }, () => r.probeDeployments(deadlineMs));
    if (probe.ready) break;
    deadlineMs ??= probe.deadlineMs;
    if (r.now() >= deadlineMs) break;
    await step.sleep('deployments:wait:' + n, Math.min(probe.retryInMs, Math.max(1000, deadlineMs - r.now())));
  }
  const discovered = await stage('discover_deployments');
  if (stopped(discovered)) return discovered;
  // PERF-006: the measurement needs only the deployments; it is awaited after the first publication.
  const perf = r.runPerformance ? step.do('stage:measure_performance', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runPerformance!()) : null;
  perf?.catch(() => {});
  for (const name of BEFORE_BROWSER) {
    const o = await stage(name);
    if (stopped(o)) return o;
  }

  // Browser work: first wave, the planned scenarios; second wave, what their visits found.
  const plan = await step.do('plan:read', { retries: STAGE_RETRIES, timeout: '2 minutes' }, () => r.planned());
  const batch = async (wave: string, scenarios: Scenario[]) => {
    // Batches of at most BATCH_SIZE, but small enough that every browser lane has one: a wave of 12
    // scenarios with 6 lanes runs as 6 batches of 2, not 3 batches of 4 (fewer, longer, uneven steps).
    const lanes = Math.max(1, r.maxParallelBatches ?? Math.ceil(scenarios.length / BATCH_SIZE));
    const groups = chunk(scenarios, Math.min(BATCH_SIZE, Math.max(1, Math.ceil(scenarios.length / lanes))));
    const results: { derived: Record<string, Scenario[]> }[] = [];
    let next = 0;
    const lane = async () => {
      while (next < groups.length) {
        const i = next++;
        results[i] = await step.do('exec:' + wave + ':' + i, { retries: BATCH_RETRIES, timeout: STEP_TIMEOUT }, () => r.runBatch(wave + ':' + i, groups[i]!));
      }
    };
    await Promise.all(Array.from({ length: Math.min(groups.length, Math.max(1, r.maxParallelBatches ?? groups.length)) }, lane));
    return results;
  };
  const first = await batch('w1', plan.scenarios);
  const found = Object.assign({}, ...first.map((b) => b.derived)) as Record<string, Scenario[]>;
  const derived = r.chooseDerived(plan.scenarios, found, plan);
  if (derived.length) await batch('w2', derived);

  let last: StageRun = { status: 'paused' };
  let vision: Promise<StageRun> | null = null;
  for (const name of AFTER_BROWSER) {
    if (name === 'measure_performance' && perf) continue;
    if (name === 'describe_visual' && r.runVision) {
      // VISUAL-008: beside classification; awaited only after the verdict is published.
      vision = step.do('stage:describe_visual', { retries: VISION_RETRIES, timeout: STEP_TIMEOUT }, () => r.runVision!());
      vision.catch(() => {});
      continue;
    }
    last = await stage(name);
    if (stopped(last)) {
      await vision?.catch(() => {});
      return last;
    }
  }
  if (perf) {
    const measured = await perf;
    if (measured.status === 'stopped' || measured.status === 'failed') return measured;
    // `publish` paused: the report went out with performance pending; now it is updated with the results.
    if (last.status === 'paused') last = await step.do('stage:publish:final', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runUntil('publish'));
    // TESTGEN-005: test candidates follow that verdict (a no-op when they were generated already).
    if (last.status === 'paused') last = await step.do('stage:generate_tests:final', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runUntil('generate_tests'));
  }
  if (vision) {
    const described = await vision;
    if (described.status === 'stopped' || described.status === 'failed') return last.status === 'paused' ? described : last;
    // `publish` paused: the verdict went out with descriptions pending; one edit of the comment adds them.
    if (last.status === 'paused') last = await step.do('stage:publish:enrich', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runUntil('publish'));
  }
  return last;
}
