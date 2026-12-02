import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from 'agents/workflows';
import { NonRetryableError } from 'cloudflare:workflows';
import { chooseDerived, precaptureProduction } from '@yomorai/engine';
import { effectiveConfig } from './repo-config.ts';
import type { Scenario } from '@yomorai/schemas';
import { publishReviewCheck } from './checks.ts';
import type { Env } from './env.ts';
import { clock, githubOf, inputsOf, loggerOf, secretsOf, storeOf } from './platform.ts';
import type { RepoAgent, ReviewWorkflowParams } from './repo-agent.ts';
import {
  finishGithub,
  githubClient,
  loadPrepared,
  plannedScenarios,
  prepareReview,
  probeDeployments,
  runPreparedBatch,
  runPreparedPerformance,
  runPreparedUntil,
  runPreparedVision,
  stepGithub,
  type EnginePorts,
  type Prepared,
} from './review-run.ts';
import { runReviewSteps, type StepRuntime } from './review-steps.ts';
import { browserLimitOf } from './browser-slots.ts';
import { withEnginePorts, type AgentRpc, type LedgerRpc, type PortsContext } from './engine-ports.ts';

/**
 * One Workflow instance per review (design D2), started by the repository's
 * agent when the review becomes `running`.
 *
 * Steps (LIFE-013; the orchestration itself is in review-steps.ts):
 *   prepare                 read configuration from the default branch, the pull request,
 *                           its changed files and the head commit's source; store them as
 *                           one object and return only its key
 *   deployments:probe:<n>   are the deployments ready? Between probes the Workflow sleeps
 *                           durably (`deployments:wait:<n>`); no step waits
 *   stage:<name>            one engine stage per step. The engine records each stage, and
 *                           each finished execution and comparison, in the database, so a
 *                           retried step repeats only unfinished work (LIFE-008)
 *   exec:<wave>:<n>         browser work per batch of scenarios, fanned out in parallel; each
 *                           holds one of the repository's browser slots (BROWSER-012)
 *   finish                  release what the review still holds in the ledger, drop the
 *                           prepared input, and show the final state on the check run when
 *                           the review ended without a report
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
    const ledger = env.LEDGER.get(env.LEDGER.idFromName(installationId)) as unknown as LedgerRpc;
    const logger = loggerOf(env, { component: 'review-workflow', reviewId, repository });
    // An operator self-test review (selftest-review.ts) never reads from or publishes to GitHub.
    const selftest = event.payload.selftest ?? null;
    /**
     * DEPLOYOPS-010: the App's credentials may come from D1, where a read can fail, so each step resolves the client
     * itself (eagerly, once) through the one resolver (review-run.ts `githubClient`), never the top of `run`.
     */
    const resolveGithub = () => githubClient(() => githubOf(env, installationId));
    const inputs = inputsOf(env);
    const context: PortsContext = { env, reviewId, repository, installationId, github: selftest ? async () => null : resolveGithub, agent, ledger, logger };
    const withPorts = <T>(holder: string, run: (ports: EnginePorts) => Promise<T>): Promise<T> => withEnginePorts(context, holder, run, (e) => new NonRetryableError(e.message, e.code));
    /**
     * A batch runs in its own Durable Object (`BatchRunner`), so its screenshots, DOM snapshots and browser
     * connection use that object's isolate and memory, not this instance's, whose steps share one isolate.
     */
    const runBatchIsolated = async (runners: NonNullable<Env['BATCH_RUNNER']>, name: string, scenarios: Scenario[]) => {
      const runner = runners.get(runners.idFromName(reviewId + ':' + name));
      const r = await runner.runBatch({ reviewId, repository, installationId, selftest: Boolean(selftest), inputKey: prepared.ok ? prepared.inputKey : '', name, scenarios });
      if (!r.ok) throw new NonRetryableError(r.message, r.code);
      return { derived: r.derived };
    };
    // AUTHZ-008: a pre-capture instance captures production for the baseline cache and does nothing else.
    if (event.payload.precapture) {
      const pre = event.payload.precapture;
      return step.do('precapture', { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' }, timeout: '25 minutes' }, async () => {
        // Permanent credential problems are main's answer; transient ones are thrown, so the step retries.
        const resolved = await stepGithub(resolveGithub);
        if ('failure' in resolved) return { status: 'failed', reason: resolved.failure.message };
        const github = resolved.github;
        if (!github) return { status: 'failed', reason: 'The GitHub App credentials are not set.' };
        const effective = await effectiveConfig(github, storeOf(env), repository);
        if (!effective) return { status: 'skipped', reason: 'no configuration' };
        const r = await withPorts('precapture', (ports) =>
          precaptureProduction(
            { store: ports.store, blobs: ports.blobs, browser: ports.browser, ledger: ports.ledger, clock: ports.clock, fetch: ports.fetch, installationId, secretValues: ports.secretValues },
            { repository, config: effective.config, commit: pre.sha, productionUrl: pre.url, ref: pre.ref, defaultBranch: pre.defaultBranch },
          ),
        );
        await ledger.closeReview(reviewId);
        return { status: r.status, ...('reason' in r ? { reason: r.reason } : {}) };
      });
    }

    const prepared = await step.do('prepare', { retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' }, timeout: '5 minutes' }, async (): Promise<Prepared> => {
      if (selftest) {
        const input = await loadPrepared(inputs, selftest.inputKey).catch(() => null);
        if (!input || input.reviewId !== reviewId) return { ok: false, code: 'stale_review', message: 'The self-test input is missing or belongs to another review.' };
        return { ok: true, inputKey: selftest.inputKey, maxDurationMinutes: input.config.budgets.limits.maxDurationMinutes };
      }
      // A permanent credential problem is answered like missing credentials, so `fail` and `finish` run; a transient
      // one is thrown, so the step retries it.
      const resolved = await stepGithub(resolveGithub);
      if ('failure' in resolved) return { ok: false, code: 'invalid_config', message: resolved.failure.message };
      const github = resolved.github;
      if (!github) return { ok: false, code: 'invalid_config', message: 'The GitHub App credentials are not set.' };
      const review = await agent.getReview(reviewId);
      if (!review) return { ok: false, code: 'stale_review', message: 'The review no longer exists.' };
      return prepareReview({ github, store: storeOf(env), inputs, logger }, review);
    });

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
      const startedAt = Date.now();
      const runtime: StepRuntime = {
        do: (name, config, run) => step.do(name, config as never, run as never) as never,
        sleep: (name, ms) => step.sleep(name, ms),
      };
      outcome = await runReviewSteps(runtime, {
        probeDeployments: async () => {
          // A permanent credential problem leaves the probe without a client, as main runs it without credentials.
          const resolved = selftest ? { github: null } : await stepGithub(resolveGithub);
          const github = 'failure' in resolved ? null : resolved.github;
          return probeDeployments({ github, secrets: secretsOf(env), fetch: (input, init) => fetch(input, init), clock }, inputs, inputKey, startedAt);
        },
        runUntil: (stage) => withPorts('stage:' + stage, (ports) => runPreparedUntil(ports, inputs, inputKey, stage)),
        runPerformance: () => withPorts('stage:measure_performance', (ports) => runPreparedPerformance(ports, inputs, inputKey)),
        runVision: () => withPorts('stage:describe_visual', (ports) => runPreparedVision(ports, inputs, inputKey)),
        planned: () =>
          withPorts('plan', async (ports) => {
            const { scenarios, config } = await plannedScenarios(ports, inputs, inputKey);
            return { scenarios, maxScenarios: config.budgets.limits.maxScenarios, maxDerivedPerRoute: config.budgets.limits.maxDerivedPerRoute };
          }),
        runBatch: (name, scenarios) =>
          env.BATCH_RUNNER ? runBatchIsolated(env.BATCH_RUNNER, name, scenarios) : withPorts('exec:' + name, (ports) => runPreparedBatch(ports, inputs, inputKey, scenarios, 'batch:' + name)),
        chooseDerived: (planned, found, limits) => chooseDerived(planned, found, limits).run,
        now: () => Date.now(),
        maxParallelBatches: browserLimitOf(env),
      });
    }

    await step.do('finish', { retries: { limit: 4, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' }, async () => {
      await ledger.closeReview(reviewId);
      if (prepared.ok) await inputs.delete(prepared.inputKey);
      const review = await agent.getReview(reviewId);
      // A finished review was published by the engine. Any other ending is shown as what it is, never as a result (LIFE-007).
      if (!selftest && review && review.state !== 'succeeded' && review.state !== 'running') {
        // Best effort, after the cleanup above: no client, for whatever reason, leaves the check as it is.
        const github = await finishGithub(resolveGithub, logger);
        if (github) await publishReviewCheck(github, review, { dashboardUrl: env.DASHBOARD_URL ?? null });
      }
    });
    return outcome;
  }
}
