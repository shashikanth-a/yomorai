import type { Scenario, StageName } from '@yomorai/schemas';
import type { Logger } from '@yomorai/telemetry';

/**
 * How one review runs as Workflow steps (LIFE-013, LIFE-014), without the Workflows runtime around it.
 *
 * - Engine stages run in named steps, `stage:<name>`. Stages that follow one another with nothing to wait for
 *   between them share one step, named after its last stage (`STAGE_STEPS`): `stage:compare` assembles the
 *   preview and production executions and the comparisons the batches recorded, and `stage:publish` classifies,
 *   reports and publishes the verdict. The step runs the engine up to its last stage, which runs every earlier
 *   stage not recorded yet; the engine records each stage's result, so a step that is retried, or a Workflow
 *   resumed after eviction, repeats only what did not finish (LIFE-008). An instance started with one step per
 *   stage resumes too: a recorded `stage:compare` or `stage:publish` is the same step, and an earlier stage step
 *   recorded without its group's last one is a stage the engine has recorded, so the group step skips it.
 * - The browser work is split into steps per scenario batch, `exec:<wave>:<n>`, fanned out at once with
 *   `Promise.all`. Each batch step runs its scenarios' previews, then their production passes and their
 *   comparisons, on one browser with several contexts, and records every finished execution and
 *   comparison. The stage steps that follow assemble those records in plan order.
 * - Scenarios derived from what the first wave's visits found run in a second wave; which ones run is
 *   decided from the first wave's results by the same rule the engine applies (SCEN-007, SCEN-010). The
 *   second wave does not wait for the whole first wave. A visit's derived scenarios that run whatever the
 *   other visits find run inside the visit's own batch, as soon as its preview has found them, beside its
 *   production passes (`ranDerived`). Those that the batch's visits together make sure start as soon as the
 *   batch has finished, in steps `exec:w2:<batch>:<n>`; those that compete with scenarios not found yet start
 *   once every visit has run, in steps `exec:w2:all:<n>`. What each step runs depends only on recorded step results, never on the
 *   order batches finished in, so its name stays deterministic and the scenarios that run are the same.
 * - Deployments that are not ready yet are polled between steps with durable sleep: no step stays open
 *   while waiting. The readiness deadline is fixed by the first probe, a step result, so it is the same on
 *   every replay of the Workflow; later probes are given it.
 * - MODEL-007: intent inference needs only the pull request, so its model call runs in a step of its own,
 *   `intent:infer`, from the start, beside the deployment probes and discovery, once the coordinator says the review
 *   goes on. It is retried once, two seconds later; a failure after that is left to the intent stage, which makes the
 *   call itself. Intent analysis and scenario planning then share one step, `stage:plan_scenarios`, which waits for
 *   both and returns the plan.
 * - Once every batch has run, `browsers:release` closes the review's browser sessions (BROWSER-018): warm
 *   reuse is between the review's own batches and waves, never across reviews. It runs beside the stages
 *   that follow, which need no browser; the steps that may open a browser again (test candidates' self-checks)
 *   and the end of the review wait for it.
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
  /**
   * MODEL-007: make the intent model call from the pull request alone, before the deployments are known, and record
   * its answer for the intent stage. Without it the stage makes the call itself.
   */
  runIntent?(): Promise<StageRun>;
  /**
   * Run the engine up to and including scenario planning, and return the scenarios it chose; `status` (when given)
   * says whether the review goes on (`paused`).
   */
  planned(): Promise<{ scenarios: Scenario[]; maxScenarios: number; maxDerivedPerRoute: number; status?: StageRun['status']; reason?: string }>;
  /**
   * Run one batch: previews, production passes and comparisons of `scenarios`; visits report what they found, and
   * `ranDerived` the derived scenarios the batch ran itself (those `sureDerived` gives for one visit alone). A result
   * recorded before batches ran any has none.
   */
  runBatch(name: string, scenarios: Scenario[]): Promise<{ derived: Record<string, Scenario[]>; ranDerived?: string[] }>;
  /** The derived scenarios that run, chosen from what every visit found. */
  chooseDerived(planned: Scenario[], found: Record<string, Scenario[]>, limits: { maxScenarios: number; maxDerivedPerRoute: number }): Scenario[];
  /**
   * The derived scenarios found by the visits in `seen` (planned scenario ids) that run whatever the other visits
   * find: always among what `chooseDerived` returns once every visit has been seen, so they may start at once.
   */
  sureDerived(planned: Scenario[], found: Record<string, Scenario[]>, seen: string[], limits: { maxScenarios: number; maxDerivedPerRoute: number }): Scenario[];
  now(): number;
  /**
   * Batch steps in flight at once (default: every batch of a wave). The Worker passes the repository's
   * browser limit: more batches than browsers would only wait for a browser. Each batch runs in a Durable
   * Object of its own (`BatchRunner`), because the steps of one Workflow instance share one isolate's memory.
   */
  maxParallelBatches?: number;
  /**
   * BROWSER-018: once every batch of both waves has run, close the review's browser sessions (and meter them,
   * BUDGET-011). Later browser use (test-candidate self-checks) opens a new session, closed when the review
   * finishes. A failure is logged by the step, never fails the review: the keep-alive closes what it missed.
   */
  releaseBrowsers?(): Promise<void>;
}

/** Steps are bounded well under the platform's guidance of 30 minutes. */
export const STEP_TIMEOUT = '25 minutes';
/**
 * MODEL-016: the model calls of a stage step stop this long after the step starts, leaving 5 minutes of the step for
 * the work after them (report, publication). A call takes at most MAX_CALL_MS (10 minutes, fallback included), so
 * at least two calls in a row fit; what is still running then is decided by the rules and recorded as an evidence gap,
 * and the step finishes instead of timing out.
 */
export const STAGE_MODEL_DEADLINE_MS = 20 * 60_000;
/** MODEL-016: the signal a stage step's model calls run under, started when the step's work starts. */
export const stageModelSignal = (): AbortSignal => AbortSignal.timeout(STAGE_MODEL_DEADLINE_MS);
export const BATCH_SIZE = 4;
const STAGE_RETRIES: StepConfig['retries'] = { limit: 3, delay: '10 seconds', backoff: 'exponential' };
const BATCH_RETRIES: StepConfig['retries'] = { limit: 3, delay: '15 seconds', backoff: 'exponential' };

/**
 * The stages after the browser work, as steps: each group is one step, named after its last stage. Execution and
 * comparison only assemble what the batch steps recorded; classification, report and publication follow one another
 * with nothing between them. Performance and visual description keep steps of their own, which run beside the others
 * (PERF-006, VISUAL-008); test candidates follow the verdict in a step of their own (TESTGEN-005).
 */
export const STAGE_STEPS: StageName[][] = [['execute_preview', 'execute_production', 'compare'], ['measure_performance'], ['describe_visual'], ['classify', 'report', 'publish'], ['generate_tests']];
const VISION_RETRIES: StepConfig['retries'] = STAGE_RETRIES;
/**
 * MODEL-007: the intent step is an optimisation that planning waits for, never a stage of its own: one quick retry,
 * then its failure is left to the intent stage, which makes the call itself. Its timeout bounds the wait at one model
 * call's budget (MAX_CALL_MS, fallback included) and a retry, not a stage's.
 */
export const INTENT_STEP_CONFIG: StepConfig = { retries: { limit: 1, delay: '2 seconds', backoff: 'constant' }, timeout: '10 minutes' };
const RELEASE_CONFIG: StepConfig = { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' };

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

  // MODEL-007: the intent model call needs only the pull request; it runs beside the probes and discovery. A failure
  // past its retries is not the review's: the intent stage then makes the call itself.
  const intent = r.runIntent ? step.do('intent:infer', INTENT_STEP_CONFIG, () => r.runIntent!()).catch(() => null) : null;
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
  if (stopped(discovered)) {
    await intent;
    return discovered;
  }
  // PERF-006: the measurement needs only the deployments; it is awaited after the first publication.
  const perf = r.runPerformance ? step.do('stage:measure_performance', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.runPerformance!()) : null;
  perf?.catch(() => {});
  // Intent analysis and scenario planning, in one step once both the deployments and the intent call are done; it
  // returns the plan. An instance that recorded this step before it returned the plan reads it in `plan:read`.
  await intent;
  let plan = await step.do('stage:plan_scenarios', { retries: STAGE_RETRIES, timeout: STEP_TIMEOUT }, () => r.planned());
  if (plan.status && stopped({ status: plan.status })) return { status: plan.status, ...(plan.reason ? { reason: plan.reason } : {}) };
  if (!plan.scenarios) plan = await step.do('plan:read', { retries: STAGE_RETRIES, timeout: '2 minutes' }, () => r.planned());

  // Browser work: first wave, the planned scenarios; second wave, what their visits found. Every batch step, of
  // either wave, takes one of `maxParallelBatches` lanes, first come first served.
  const limit = Math.max(1, r.maxParallelBatches ?? Number.POSITIVE_INFINITY);
  let busy = 0;
  const waiting: (() => void)[] = [];
  const exec = async (name: string, scenarios: Scenario[]) => {
    if (busy < limit) busy++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await step.do('exec:' + name, { retries: BATCH_RETRIES, timeout: STEP_TIMEOUT }, () => r.runBatch(name, scenarios));
    } finally {
      // The lane passes to the next batch waiting, or is free.
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
  // Batches of at most BATCH_SIZE, but small enough that every browser lane has one: `demand` scenarios with 6
  // lanes run as 6 batches of 2, not 3 batches of 4 (fewer, longer, uneven steps).
  const groupsOf = (scenarios: Scenario[], demand: number) => {
    const lanes = Math.max(1, r.maxParallelBatches ?? Math.ceil(demand / BATCH_SIZE));
    return chunk(scenarios, Math.min(BATCH_SIZE, Math.max(1, Math.ceil(demand / lanes))));
  };
  const first = groupsOf(plan.scenarios, plan.scenarios.length);
  const started = new Set<string>();
  const second: Promise<unknown>[] = [];
  const launch = (name: string, scenarios: Scenario[], demand: number) =>
    groupsOf(scenarios, demand).forEach((group, n) => {
      const batch = exec(name + ':' + n, group);
      // Awaited below; a failure is handled there, not left unhandled while the first wave still runs.
      batch.catch(() => {});
      second.push(batch);
    });
  const results = await Promise.all(
    first.map(async (group, i) => {
      const result = await exec('w1:' + i, group);
      // SCEN-007, SCEN-010: the batch itself ran what each visit's page alone made sure, beside the visit's production
      // passes. What the batch's visits found together makes sure as well starts now. Both depend on this batch's
      // recorded result alone, so the step names and their scenarios are the same on every replay, whichever batch
      // finished first. Sized as if every first-wave batch found as many.
      const ran = new Set(result.ranDerived ?? []);
      for (const id of ran) started.add(id);
      const sure = r
        .sureDerived(
          plan.scenarios,
          result.derived,
          group.map((s) => s.id),
          plan,
        )
        .filter((s) => !ran.has(s.id));
      for (const s of sure) started.add(s.id);
      launch('w2:' + i, sure, sure.length * first.length);
      return result;
    }),
  );
  // The rest of the choice, once every visit has been seen: plan order, never completion order.
  const found = Object.assign({}, ...results.map((b) => b.derived)) as Record<string, Scenario[]>;
  const rest = r.chooseDerived(plan.scenarios, found, plan).filter((s) => !started.has(s.id));
  launch('w2:all', rest, rest.length);
  await Promise.all(second);
  // BROWSER-018: the browser work is over. The sessions close beside assembly, classification and publication, which
  // need no browser; test candidates (whose self-checks open one) and the end of the review wait for it. A failure is
  // logged by the step and never fails the review: the keep-alive closes what it missed (BROWSER-019).
  const released: Promise<unknown> = r.releaseBrowsers ? step.do('browsers:release', RELEASE_CONFIG, () => r.releaseBrowsers!()).catch(() => {}) : Promise.resolve();
  const ended = async (o: StageRun): Promise<StageRun> => {
    await released;
    return o;
  };

  let last: StageRun = { status: 'paused' };
  let vision: Promise<StageRun> | null = null;
  for (const group of STAGE_STEPS) {
    const name = group.at(-1)!;
    if (name === 'measure_performance' && perf) continue;
    if (name === 'describe_visual' && r.runVision) {
      // VISUAL-008: beside classification; awaited only after the verdict is published.
      vision = step.do('stage:describe_visual', { retries: VISION_RETRIES, timeout: STEP_TIMEOUT }, () => r.runVision!());
      vision.catch(() => {});
      continue;
    }
    if (name === 'generate_tests') await released;
    last = await stage(name);
    if (stopped(last)) {
      await vision?.catch(() => {});
      return ended(last);
    }
  }
  await released;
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
