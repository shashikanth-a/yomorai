import { acquire, connect, launch } from '@cloudflare/playwright';
import { DurableObject } from 'cloudflare:workers';
import { getAgentByName } from 'agents';
import pixelmatchSource from './generated/pixelmatch.txt';
import axeSource from './generated/axe.min.txt';
import { browserRunProvider, closeBrowserRunSession } from '@yomorai/adapters-cloudflare';
import { meterMicros, priceBook, scopesFor, type BrowserProvider, type GitHubPort } from '@yomorai/core';
import type { EngineCoordinator, LedgerPort } from '@yomorai/engine';
import type { Logger } from '@yomorai/telemetry';
import { YomoraiError, type CommentImageRef, type RepoConfig, type Review, type Scenario } from '@yomorai/schemas';
import { dashboardUrlOf } from './checks.ts';
import { settingsOf, type Env } from './env.ts';
import { agentName, clock, evidenceOf, githubOf, inputsOf, loggerOf, performanceOf, redactedValues, secretsOf, storeOf } from './platform.ts';
import type { RepoAgent } from './repo-agent.ts';
import { isPermanent, loadPrepared, runPreparedBatch, withResolvedGithub, type EnginePorts } from './review-run.ts';
import { contextsPerBrowserOf, type DrainedSession, type SessionMeter, type SlotAnswer } from './browser-slots.ts';
import { BROWSER_KEEP_ALIVE_MS, closeReviewSessions, SESSION_RESERVE_MS, type ClosedSessions } from './browser-sessions.ts';
import { commentImageKey, commentImageUrl } from './comment-images.ts';
import { placedStub, probeHere, stubOptions, type ProbeReport } from './placement.ts';
import { probeDepsOf } from './placement-probe.ts';

/**
 * GH-008: capability URLs of comment crops, under the deployment's public base URL. The base is DASHBOARD_URL,
 * as for every other absolute link this Worker publishes; GH-007 changes how that base is found, not this.
 * Without a base URL or SESSION_SECRET the comment has links only.
 */
function commentImageUrlsOf(env: Env, base: string | null): ((ref: CommentImageRef) => Promise<string | null>) | null {
  if (!base || !env.SESSION_SECRET) return null;
  const key = commentImageKey(env.SESSION_SECRET);
  return async (ref) => commentImageUrl(base, await key, ref);
}

/** The repository agent's RPC surface as review steps use it. */
export interface AgentRpc {
  getReview(reviewId: string): Promise<Review | null>;
  checkpoint: EngineCoordinator['checkpoint'];
  stageStarted: EngineCoordinator['stageStarted'];
  beginStage: NonNullable<EngineCoordinator['beginStage']>;
  stageFinished: EngineCoordinator['stageFinished'];
  failReview: EngineCoordinator['fail'];
  cancelReview: EngineCoordinator['cancel'];
  authorizePublication: EngineCoordinator['authorizePublication'];
  completeReview: EngineCoordinator['complete'];
  setPartial: EngineCoordinator['setPartial'];
  awaitHumanAuth: EngineCoordinator['awaitHumanAuth'];
  resumeFromHumanAuth(reviewId: string, actor: string): ReturnType<EngineCoordinator['awaitHumanAuth']>;
  acquireBrowser(holder: string): Promise<SlotAnswer>;
  releaseBrowser(holder: string): Promise<void>;
  takeSession(reviewId: string): Promise<string | null>;
  /** BUDGET-012: the reservation of a session about to be acquired, kept by the agent (not this isolate) until it registers. */
  holdTicket(reviewId: string, meter: SessionMeter): Promise<void>;
  /** `ticket`: the operation id given to `holdTicket`, or null when nothing was reserved. */
  registerSession(sessionId: string, reviewId: string, ticket: string | null): Promise<boolean | void>;
  giveSession(sessionId: string, busyMs: number): Promise<void>;
  dropSession(sessionId: string, busyMs: number): Promise<void>;
  reserveLaunch(): Promise<number>;
  drainSessions(reviewId: string): Promise<DrainedSession[]>;
  forgetSessions(sessionIds: string[]): Promise<void>;
}

export interface LedgerRpc extends LedgerPort {
  closeReview(reviewId: string): Promise<void>;
}

/** What building a step's engine ports needs, wherever the step runs. */
export interface PortsContext {
  env: Env;
  reviewId: string;
  repository: string;
  installationId: string;
  /**
   * DEPLOYOPS-010: the App's GitHub client, resolved at the start of each step (review-run.ts `githubClient`), so a
   * failure follows the step's handling: `provider_unavailable` is retried, `invalid_config` is permanent.
   */
  github: () => Promise<GitHubPort | null>;
  agent: AgentRpc;
  ledger: LedgerRpc;
  logger: Logger;
  /** GH-007: base URL of published links; `DASHBOARD_URL` when absent. */
  dashboardUrl?: string | null;
  /**
   * BUDGET-011: the review's configuration, for the budget scopes and prices a new browser session is reserved
   * and metered under. Without it sessions are still closed, but not metered.
   */
  config?: () => Promise<RepoConfig | null>;
}

/** BUDGET-012: the configuration a step's sessions are reserved under, read from the review's prepared input. */
export const preparedConfig = (env: Env, inputKey: string | null | undefined) => {
  let read: Promise<RepoConfig | null> | null = null;
  return () => (read ??= inputKey ? loadPrepared(inputsOf(env), inputKey).then((input) => input.config) : Promise.resolve(null));
};

/**
 * BROWSER-018, BUDGET-011: close every Browser Run session the review acquired and meter its time as billed.
 * Called when the review's browser work has ended, and again when the review finishes; the second call finds
 * only what was acquired since (test-candidate self-checks).
 */
export function closeReviewBrowsers(c: Pick<PortsContext, 'env' | 'agent' | 'reviewId'>): Promise<ClosedSessions> {
  const env = c.env;
  return closeReviewSessions(
    {
      drain: (id) => c.agent.drainSessions(id),
      forget: (ids) => c.agent.forgetSessions(ids),
      close: (sessionId) => closeBrowserRunSession(env.BROWSER, connect as never, sessionId),
      store: storeOf(env),
      settle: async (installationId, opId, usd) => {
        const ledger = (await placedStub(env, env.LEDGER, installationId)) as unknown as LedgerRpc;
        await ledger.settle(opId, usd);
      },
      now: () => clock.now(),
      keepAliveMs: BROWSER_KEEP_ALIVE_MS,
    },
    c.reviewId,
  );
}

/**
 * A step's engine ports. Its browser holds one of the repository's slots, waiting in line for it
 * (BROWSER-012), reconnects a warm session when one is free, and gives slot and session back when the step
 * ends. Steps that need no browser (every record is already there) never take a slot.
 */
export function enginePorts(c: PortsContext, holder: string, github: GitHubPort | null): { ports: EnginePorts; done: () => Promise<void> } {
  const { env, agent, ledger } = c;
  let slot = false;
  let sequence = 0;
  const remote = browserRunProvider(env.BROWSER, {
    launch: launch as never,
    acquire: acquire as never,
    connect: connect as never,
    sessions: {
      take: () => agent.takeSession(c.reviewId),
      give: (id, usage) => agent.giveSession(id, usage.busyMs),
      drop: (id, usage) => agent.dropSession(id, usage.busyMs),
      launchTurn: () => agent.reserveLaunch(),
      reserve: async () => {
        const config = (await c.config?.()) ?? null;
        if (!config) return null;
        const book = priceBook(config.budgets.prices ?? null);
        const opId = c.reviewId + ':browser-session:' + holder + ':' + clock.now().toString(36) + '-' + ++sequence;
        const scopes = scopesFor({ reviewId: c.reviewId, repository: c.repository, installationId: c.installationId, nowMs: clock.now(), budgets: config.budgets });
        const r = await ledger.reserve({ opId, reviewId: c.reviewId, amountUsd: meterMicros(book, 'browser', SESSION_RESERVE_MS) / 1_000_000, scopes });
        if (!r.ok)
          throw new YomoraiError(
            'budget_exhausted',
            'The ' + r.scope.split(':')[0] + ' budget cannot cover a new browser (needs up to $' + r.requestedUsd.toFixed(4) + ', $' + r.remainingUsd.toFixed(4) + ' left).',
          );
        // Kept by the repository's agent, so the session is metered under it even if this isolate is evicted before it registers.
        await agent.holdTicket(c.reviewId, { opId, repository: c.repository, installationId: c.installationId, priceTableVersion: book.version, browserHourMicros: book.browserHourMicros });
        return opId;
      },
      opened: async (sessionId, ticket) => void (await agent.registerSession(sessionId, c.reviewId, ticket)),
    },
    axeSource,
    pixelmatchSource,
    keepAliveMs: BROWSER_KEEP_ALIVE_MS,
  });
  const take = async () => {
    if (slot) return;
    for (;;) {
      const answer = await agent.acquireBrowser(holder);
      if (answer.granted) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    slot = true;
  };
  const browser: BrowserProvider = {
    name: remote.name,
    execute: async (request) => (await take(), remote.execute(request)),
    diffImages: async (request) => (await take(), remote.diffImages!(request)),
    close: () => remote.close(),
  };
  const coordinator: EngineCoordinator = {
    checkpoint: (id) => agent.checkpoint(id),
    stageStarted: (id, stage) => agent.stageStarted(id, stage),
    // LIFE-013: one round trip to the agent per stage attempt.
    beginStage: (id, stage) => agent.beginStage(id, stage),
    stageFinished: (id, stage, outcome) => agent.stageFinished(id, stage, outcome),
    fail: (id, failure) => agent.failReview(id, failure),
    cancel: (input) => agent.cancelReview(input),
    authorizePublication: (id, opts) => agent.authorizePublication(id, opts),
    complete: (id, opts) => agent.completeReview(id, opts),
    setPartial: (id) => agent.setPartial(id),
    awaitHumanAuth: (id) => agent.awaitHumanAuth(id),
    resumeFromHumanAuth: (id, actor) => agent.resumeFromHumanAuth(id, actor),
  };
  const ports: EnginePorts = {
    store: storeOf(env),
    blobs: evidenceOf(env),
    secrets: secretsOf(env),
    github,
    browser,
    performance: performanceOf(env),
    coordinator,
    ledger: { reserve: (input) => ledger.reserve(input), settle: (opId, usd) => ledger.settle(opId, usd), releaseAll: (id) => ledger.releaseAll(id) },
    clock,
    logger: c.logger,
    fetch: (input, init) => fetch(input, init),
    installationId: c.installationId,
    secretValues: redactedValues(env),
    settings: settingsOf(env),
    dashboardUrl: c.dashboardUrl ?? dashboardUrlOf(env.DASHBOARD_URL),
    // GH-007, GH-008: images are served from the same origin the links use.
    commentImageUrl: commentImageUrlsOf(env, c.dashboardUrl ?? dashboardUrlOf(env.DASHBOARD_URL)),
    ai: env.AI ?? null,
    executionPool: contextsPerBrowserOf(env),
    comparePixelsInBrowser: true,
  };
  return {
    ports,
    done: async () => {
      // LIFE-006: no remote browser connection outlives the step; a healthy session stays warm for the review's next
      // step, and the review closes it when its browser work ends (BROWSER-018).
      await remote.close().catch(() => {});
      if (slot) await agent.releaseBrowser(holder);
    },
  };
}

/** Run `run` with a step's ports; permanent failures become `wrap(error)` (the Workflows `NonRetryableError`). */
export async function withEnginePorts<T>(c: PortsContext, holder: string, run: (ports: EnginePorts) => Promise<T>, wrap: (error: YomoraiError) => Error): Promise<T> {
  // Resolved before the ports are built, so their `secretValues` include stored credentials read here.
  return withResolvedGithub(c.github, (github) => enginePorts(c, c.reviewId + ':' + holder, github), run, wrap);
}

export interface BatchInput {
  reviewId: string;
  repository: string;
  installationId: string;
  selftest: boolean;
  inputKey: string;
  /** `<wave>:<n>`, the batch step's name. */
  name: string;
  scenarios: Scenario[];
}

export type BatchAnswer = { ok: true; derived: Record<string, Scenario[]>; ranDerived: string[] } | { ok: false; code: string; message: string };

/**
 * One scenario batch of a review (LIFE-013, BROWSER-012), run in a Durable Object of its own, addressed by
 * review and batch name. The Workflow step that owns the batch calls `runBatch` and waits; the batch's
 * screenshots, DOM snapshots and browser connection then live in this object's isolate (128 MB) rather
 * than in the review Workflow's, whose steps share one isolate and ran out of memory when two batches ran
 * at once. A retried step calls the same object again; the engine's records make the work resume.
 *
 * Permanent failures (LIFE-014) are answered, not thrown, so the step can end the Workflow without retries:
 * an error's class does not survive the RPC boundary.
 */
export class BatchRunner extends DurableObject<Env> {
  /** DEPLOYOPS-013: where a batch runner runs and its round trips to D1 and R2. */
  async placementProbe(): Promise<ProbeReport> {
    return probeHere(probeDepsOf(this.env));
  }

  async runBatch(input: BatchInput): Promise<BatchAnswer> {
    const env = this.env;
    const agent = (await getAgentByName<Env, RepoAgent>(env.REPO_AGENT, agentName(input.repository), await stubOptions(env))) as unknown as AgentRpc;
    const ledger = (await placedStub(env, env.LEDGER, input.installationId)) as unknown as LedgerRpc;
    const logger = loggerOf(env, { component: 'batch-runner', reviewId: input.reviewId, repository: input.repository, batch: input.name });
    const context: PortsContext = {
      env,
      reviewId: input.reviewId,
      repository: input.repository,
      installationId: input.installationId,
      github: input.selftest ? async () => null : () => githubOf(env, input.installationId),
      agent,
      ledger,
      logger,
      config: preparedConfig(env, input.inputKey),
    };
    try {
      const r = await withEnginePorts(
        context,
        'exec:' + input.name,
        (ports) => runPreparedBatch(ports, inputsOf(env), input.inputKey, input.scenarios, 'batch:' + input.name),
        (e) => e,
      );
      return { ok: true, derived: r.derived, ranDerived: r.ranDerived };
    } catch (error) {
      if (isPermanent(error)) return { ok: false, code: (error as YomoraiError).code, message: (error as Error).message };
      throw error;
    }
  }
}
