import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from 'agents/workflows';
import { NonRetryableError } from 'cloudflare:workflows';
import { chooseDerived, precaptureProduction, sureDerived } from '@yomorai/engine';
import { effectiveConfig } from './repo-config.ts';
import { deploymentKeyPolicy, type Scenario, type YomoraiError } from '@yomorai/schemas';
import { dashboardUrlOf, publishReviewCheck } from './checks.ts';
import { settingsOf, type Env } from './env.ts';
import { planOf } from './plan.ts';
import { clock, githubOf, inputsOf, loggerOf, secretsOf, storeOf } from './platform.ts';
import type { RepoAgent, ReviewWorkflowParams } from './repo-agent.ts';
import {
  finishStep,
  loadPrepared,
  plannedScenarios,
  prepareReview,
  probeDeployments,
  runPreparedBatch,
  runPreparedIntent,
  runPreparedPerformance,
  runPreparedUntil,
  runPreparedVision,
  precaptureStep,
  probeDeadline,
  readinessDeadlineOf,
  prepareStep,
  probeStep,
  type ResolveGithub,
  type EnginePorts,
  type Prepared,
} from './review-run.ts';
import { finishReview, runReviewSteps, stageModelSignal, type StepRuntime } from './review-steps.ts';
import { browserLimitOf } from './browser-slots.ts';
import { placedStub } from './placement.ts';
import { closeReviewBrowsers, preparedConfig, withEnginePorts, type AgentRpc, type LedgerRpc, type PortsContext } from './engine-ports.ts';

/**
 * One Workflow instance per review (design D2), started by the repository's
 * agent when the review becomes `running`.
 *
 * Steps (LIFE-013; the orchestration itself is in review-steps.ts):
 *   prepare                 read configuration from the default branch, the pull request,
 *                           its changed files and the head commit's source; store them as
 *                           one object and return only its key
 *   intent:infer            the intent model call, from the pull request alone, beside the
 *                           probes and discovery (MODEL-007)
 *   deployments:probe:<n>   are the deployments ready? Between probes the Workflow sleeps
 *                           durably (`deployments:wait:<n>`); no step waits
 *   stage:<name>            engine stages; stages with nothing to wait for between them share
 *                           the step of the last one (`stage:compare`, `stage:publish`). The
 *                           engine records each stage, and each finished execution and
 *                           comparison, in the database, so a retried step repeats only
 *                           unfinished work (LIFE-008)
 *   exec:<wave>:<n>         browser work per batch of scenarios, fanned out in parallel; each
 *                           holds one of the repository's browser slots (BROWSER-012). Derived
 *                           scenarios that run whatever other visits find run in the batch of
 *                           the visit that found them, or start as soon as it has finished
 *                           (`exec:w2:<batch>:<n>`); the rest once every visit has run
 *                           (`exec:w2:all:<n>`)
 *   browsers:release        once every batch has run: close the review's browser sessions and
 *                           meter their time as billed (BROWSER-018, BUDGET-011), beside the
 *                           stages that follow; test candidates and `finish` wait for it
 *   finish                  close what browsers the review still has (test-candidate self-checks),
 *                           release what it still holds in the ledger, drop the prepared input,
 *                           and show the final state on the check run when the review ended
 *                           without a report
 *
 * Every step sets its own timeout (at most 30 minutes) and retries; permanent failures end the
 * Workflow without retries (LIFE-014). Nothing large is returned from a step: results are in D1
 * and R2 (step results are limited to 1 MiB).
 * https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/
 * https://developers.cloudflare.com/workflows/build/rules-of-workflows/
 */

export class ReviewWorkflow extends AgentWorkflow<RepoAgent, ReviewWorkflowParams, { stage: string }, Env> {
  override async run(event: AgentWorkflowEvent<ReviewWorkflowParams>, step: AgentWorkflowStep): Promise<{ status: string; reason?: string }> {
    const { reviewId, repository, installationId } = event.payload;
    const env = this.env;
    const agent = this.agent as unknown as AgentRpc;
    const ledger = (await placedStub(env, env.LEDGER, installationId)) as unknown as LedgerRpc;
    const logger = loggerOf(env, { component: 'review-workflow', reviewId, repository });
    // An operator self-test review (selftest-review.ts) never reads from or publishes to GitHub.
    const selftest = event.payload.selftest ?? null;
    /**
     * DEPLOYOPS-010: the App's credentials may come from D1, where a read can fail, so each step resolves the client
     * itself (eagerly, once) through the one resolver (review-run.ts `githubClient`), never the top of `run`.
     */
    const resolveGithub: ResolveGithub = selftest ? async () => null : () => githubOf(env, installationId);
    const inputs = inputsOf(env);
    // GH-007: the links use DASHBOARD_URL, or the origin of the request that started this review.
    const dashboardUrl = dashboardUrlOf(env.DASHBOARD_URL) ?? event.payload.dashboardUrl ?? null;
    const context: PortsContext = { env, reviewId, repository, installationId, github: resolveGithub, agent, ledger, logger, dashboardUrl };
    const nonRetryable = (e: YomoraiError) => new NonRetryableError(e.message, e.code);
    const withPorts = <T>(holder: string, run: (ports: EnginePorts) => Promise<T>): Promise<T> => withEnginePorts(context, holder, run, nonRetryable);
    /**
     * A batch runs in its own Durable Object (`BatchRunner`), so its screenshots, DOM snapshots and browser
     * connection use that object's isolate and memory, not this instance's, whose steps share one isolate.
     */
    const runBatchIsolated = async (runners: NonNullable<Env['BATCH_RUNNER']>, name: string, scenarios: Scenario[]) => {
      const runner = await placedStub(env, runners, reviewId + ':' + name);
      const r = await runner.runBatch({ reviewId, repository, installationId, selftest: Boolean(selftest), inputKey: prepared.ok ? prepared.inputKey : '', name, scenarios });
      if (!r.ok) throw new NonRetryableError(r.message, r.code);
      return { derived: r.derived, ranDerived: r.ranDerived };
    };
    // AUTHZ-008: a pre-capture instance captures production for the baseline cache and does nothing else.
    if (event.payload.precapture) {
      const pre = event.payload.precapture;
      return step.do('precapture', { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' }, timeout: '25 minutes' }, async () => {
        return precaptureStep(resolveGithub, async (github): Promise<{ status: string; reason?: string }> => {
          const effective = await effectiveConfig(github, storeOf(env), repository);
          if (!effective) return { status: 'skipped', reason: 'no configuration' };
          // A client resolved already (no second resolution), and the configuration new browser sessions are reserved under.
          const r = await withEnginePorts(
            { ...context, github: async () => github, config: async () => effective.config },
            'precapture',
            (ports) =>
              precaptureProduction(
                { store: ports.store, blobs: ports.blobs, browser: ports.browser, ledger: ports.ledger, clock: ports.clock, fetch: ports.fetch, installationId, secretValues: ports.secretValues },
                { repository, config: effective.config, commit: pre.sha, productionUrl: pre.url, ref: pre.ref, defaultBranch: pre.defaultBranch },
              ),
            nonRetryable,
          ).finally(() => closeReviewBrowsers(context).catch(() => {}));
          await ledger.closeReview(reviewId);
          return { status: r.status, ...('reason' in r ? { reason: r.reason } : {}) };
        });
      });
    }

    const prepared = await step.do('prepare', { retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' }, timeout: '5 minutes' }, async (): Promise<Prepared> => {
      if (selftest) {
        const input = await loadPrepared(inputs, selftest.inputKey).catch(() => null);
        if (!input || input.reviewId !== reviewId) return { ok: false, code: 'stale_review', message: 'The self-test input is missing or belongs to another review.' };
        return { ok: true, inputKey: selftest.inputKey, maxDurationMinutes: input.config.budgets.limits.maxDurationMinutes };
      }
      return prepareStep(resolveGithub, async (github) => {
        const review = await agent.getReview(reviewId);
        if (!review) return { ok: false, code: 'stale_review', message: 'The review no longer exists.' };
        return prepareReview({ github, store: storeOf(env), inputs, logger, plan: planOf(settingsOf(env)), keyPolicy: deploymentKeyPolicy(settingsOf(env)) }, review);
      });
    });

    const runtime: StepRuntime = {
      do: (name, config, run) => step.do(name, config as never, run as never) as never,
      sleep: (name, ms) => step.sleep(name, ms),
    };
    let outcome: { status: string; reason?: string };
    // Missing or unusable credentials are answered by `prepare` itself, which resolves them.
    if (!prepared.ok) {
      const message = prepared.message;
      await step.do('fail', { retries: { limit: 4, delay: '5 seconds', backoff: 'exponential' }, timeout: '1 minute' }, async () => {
        await agent.failReview(reviewId, { code: prepared.code, message, stage: null });
      });
      outcome = { status: 'failed', reason: message };
    } else {
      const inputKey = prepared.inputKey;
      // BUDGET-012: new browser sessions are reserved under the review's budgets and priced at its table.
      context.config = preparedConfig(env, inputKey);
      outcome = await runReviewSteps(runtime, {
        // One deadline: the one the first probe recorded, or, in the first probe's step, computed once from now.
        probeDeployments: (recordedMs) => {
          const deadline = readinessDeadlineOf(recordedMs, () => probeDeadline(inputs, inputKey, Date.now()));
          return probeStep(
            resolveGithub,
            logger,
            (github) => probeDeployments({ github, secrets: secretsOf(env), fetch: (input, init) => fetch(input, init), clock }, inputs, inputKey, deadline),
            deadline,
          );
        },
        runUntil: (stage) => withPorts('stage:' + stage, (ports) => runPreparedUntil(ports, inputs, inputKey, stage, stageModelSignal())),
        runPerformance: () => withPorts('stage:measure_performance', (ports) => runPreparedPerformance(ports, inputs, inputKey)),
        runVision: () => withPorts('stage:describe_visual', (ports) => runPreparedVision(ports, inputs, inputKey, stageModelSignal())),
        runIntent: () => withPorts('intent:infer', (ports) => runPreparedIntent(ports, inputs, inputKey, stageModelSignal())),
        planned: () =>
          withPorts('stage:plan_scenarios', async (ports) => {
            const { scenarios, config, status, reason } = await plannedScenarios(ports, inputs, inputKey, stageModelSignal());
            return { scenarios, maxScenarios: config.budgets.limits.maxScenarios, maxDerivedPerRoute: config.budgets.limits.maxDerivedPerRoute, status, ...(reason ? { reason } : {}) };
          }),
        runBatch: (name, scenarios) =>
          env.BATCH_RUNNER ? runBatchIsolated(env.BATCH_RUNNER, name, scenarios) : withPorts('exec:' + name, (ports) => runPreparedBatch(ports, inputs, inputKey, scenarios, 'batch:' + name)),
        chooseDerived: (planned, found, limits) => chooseDerived(planned, found, limits).run,
        sureDerived: (planned, found, seen, limits) => sureDerived(planned, found, seen, limits),
        now: () => Date.now(),
        maxParallelBatches: browserLimitOf(env),
        releaseBrowsers: async () => {
          const closed = await closeReviewBrowsers(context);
          logger.info('browsers_closed', { sessions: closed.closed, wallMs: closed.wallMs, idleMs: closed.idleMs });
        },
      });
    }

    await finishReview(
      runtime,
      {
        // Idempotent, so a retried step is safe: closing a closed review releases nothing more; deleting a deleted
        // input is a no-op.
        cleanup: async () => {
          // BROWSER-018: before the ledger closes the review, so each session's reservation is settled with its time.
          await closeReviewBrowsers(context);
          await ledger.closeReview(reviewId);
          if (prepared.ok) await inputs.delete(prepared.inputKey);
        },
        // Safe to run again (a replay across a deploy after the old combined finish step, a retry): publishReviewCheck
        // upserts by the review's external id (GitHubPort.upsertCheckRun), so it never adds a second check run.
        check: async () => {
          const review = await agent.getReview(reviewId);
          // A finished review was published by the engine. Any other ending is shown as what it is, never as a result (LIFE-007).
          if (review && review.state !== 'succeeded' && review.state !== 'running') {
            await finishStep(resolveGithub, logger, (github) => publishReviewCheck(github, review, { dashboardUrl }));
          }
        },
      },
      logger,
    );
    return outcome;
  }
}
