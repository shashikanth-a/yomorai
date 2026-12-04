import { mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import {
  BudgetLedger,
  Coordinator,
  emptyLedger,
  emptyState,
  randomIds,
  systemClock,
  type BrowserProvider,
  type Clock,
  type CoordinatorState,
  type IdGenerator,
  type LedgerState,
  type ModelProvider,
  type PerformanceProvider,
  type SecretStore,
} from '@yomorai/core';
import { runReview, type AuthResolver, type EngineCoordinator, type EngineDeps, type LedgerPort, type Publisher, type ReviewInput, type ReviewOutcome } from '@yomorai/engine';
import { LocalSource, type Category, type Deployment, type PullRequestInfo, type RepoConfig } from '@yomorai/schemas';
import { MemoryBlobStore, SqlMetadataStore } from '@yomorai/storage';
import { Metrics, noopLogger, type Logger, type Tracer } from '@yomorai/telemetry';
import { createTestGenerator } from '@yomorai/testgen';
import { typecheckCandidate } from '../../testgen/src/node.ts';
import { localChromiumProvider } from './browser.ts';
import { FileBlobStore, nodeSqliteDriver } from './storage/index.ts';

/**
 * A complete engine host in one process: SQLite, a local evidence folder and
 * local Chromium. This is what the CLI, the MCP server in local mode and the
 * end-to-end tests run. It uses the same engine, coordinator and ledger as the
 * Cloudflare deployment (CLI-005).
 */

export interface LocalEngineOptions {
  repository: string;
  config: RepoConfig;
  configVersion: string;
  /** Directory for the database and evidence; omit to keep everything in memory. */
  dataDir?: string;
  models?: { visual?: ModelProvider | null; reasoning?: ModelProvider | null; linker?: ModelProvider | null; linkerFallback?: ModelProvider | null };
  performance?: PerformanceProvider | null;
  browser?: BrowserProvider;
  auth?: AuthResolver | null;
  publish?: Publisher;
  secrets?: SecretStore;
  secretValues?: string[];
  logger?: Logger;
  tracer?: Tracer;
  clock?: Clock;
  ids?: IdGenerator;
  /** Who is running the review; recorded as the approver of local reviews. */
  actor?: string;
  generateTests?: EngineDeps['generateTests'];
  /** Generate Playwright test candidates from verified scenarios (TESTGEN-001..003). */
  tests?: boolean;
  /** Browser executions in flight at once (BROWSER-009). Default: 4, or 2 on CI runners (`CI` is set). */
  executionPool?: number;
}

/** BROWSER-009: the measured knee is 4 contexts on a workstation; hosted CI runners have 4 vCPUs, so 2 there. */
export function defaultExecutionPool(env: Record<string, string | undefined> = process.env): number {
  const configured = Number(env.YOMORAI_EXECUTION_POOL);
  if (Number.isInteger(configured) && configured >= 1 && configured <= 16) return configured;
  return env.CI ? 2 : 4;
}

export interface LocalReviewRequest {
  pr: PullRequestInfo;
  deployments: { production: Deployment; preview: Deployment };
  files?: Record<string, string>;
  only?: { categories?: Category[]; routes?: string[]; viewports?: string[] };
  /** CLI-010: the branch and commit subject the review was run on, recorded beside it to name it. */
  source?: LocalSource;
  /** MODEL-016: a deadline for the review's model calls; calls still running when it aborts become evidence gaps. */
  modelSignal?: AbortSignal;
}

export interface LocalEngine {
  deps: EngineDeps;
  coordinator: Coordinator;
  ledger: BudgetLedger;
  store: SqlMetadataStore;
  review(request: LocalReviewRequest): Promise<ReviewOutcome & { reviewId: string }>;
  /** Resolves when every state change and audit record queued so far has been written to the store. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

const COORDINATOR_KEY = (repository: string) => 'coordinator:' + repository;
const LEDGER_KEY = 'ledger';
const SOURCE_KEY = (reviewId: string) => 'local-source:' + reviewId;

/**
 * CLI-010: the branch and commit subject recorded with each local review, or null (older reviews, or none
 * recorded). One read for a page of reviews (DASH-011), in the order of `reviewIds`.
 */
export async function readLocalSources(store: Pick<SqlMetadataStore, 'getStates'>, reviewIds: readonly string[]): Promise<(LocalSource | null)[]> {
  const values = await store.getStates(reviewIds.map(SOURCE_KEY));
  return reviewIds.map((id) => parseLocalSource(values.get(SOURCE_KEY(id)) ?? null));
}

function parseLocalSource(raw: string | null): LocalSource | null {
  if (raw === null) return null;
  try {
    const parsed = LocalSource.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function createLocalEngine(o: LocalEngineOptions): Promise<LocalEngine> {
  const clock = o.clock ?? systemClock;
  const ids = o.ids ?? randomIds;
  if (o.dataDir) mkdirSync(o.dataDir, { recursive: true });
  const driver = nodeSqliteDriver(o.dataDir ? join(o.dataDir, 'yomorai.sqlite') : ':memory:');
  const store = new SqlMetadataStore(driver, { clock, secretValues: o.secretValues ?? [] });
  await store.migrate();
  const blobs = o.dataDir ? new FileBlobStore(join(o.dataDir, 'evidence')) : new MemoryBlobStore();
  await store.saveConfig(o.repository, o.configVersion, o.config, o.actor ?? 'local');

  // State changes are persisted in order, one write at a time.
  let writes: Promise<void> = Promise.resolve();
  const persist = (key: string, value: unknown) => void (writes = writes.then(() => store.putState(key, JSON.stringify(value))).catch(() => {}));
  const saved = await store.getState(COORDINATOR_KEY(o.repository));
  const coordinator = new Coordinator(
    saved ? (JSON.parse(saved) as CoordinatorState) : emptyState(o.repository, false),
    { triggers: o.config.triggers, trust: o.config.trust },
    {
      clock,
      ids,
      configVersion: o.configVersion,
      audit: (record) =>
        void (writes = writes
          .then(() => store.appendAudit(record))
          .then(() => {})
          .catch(() => {})),
      onChange: (state) => {
        persist(COORDINATOR_KEY(o.repository), state);
        for (const review of Object.values(state.reviews)) void (writes = writes.then(() => store.saveReview(review)).catch(() => {}));
      },
    },
  );
  const savedLedger = await store.getState(LEDGER_KEY);
  const ledger = new BudgetLedger(savedLedger ? (JSON.parse(savedLedger) as LedgerState) : emptyLedger(), (state) => persist(LEDGER_KEY, state));

  const coordinatorPort: EngineCoordinator = {
    checkpoint: async (id) => coordinator.checkpoint(id),
    stageStarted: async (id, s) => coordinator.stageStarted(id, s),
    stageFinished: async (id, s, outcome) => coordinator.stageFinished(id, s, outcome),
    fail: async (id, f) => coordinator.fail(id, f),
    cancel: async (i) => coordinator.cancel(i),
    authorizePublication: async (id, opts) => coordinator.authorizePublication(id, opts),
    complete: async (id, opts) => coordinator.complete(id, opts),
    setPartial: async (id) => coordinator.setPartial(id),
    awaitHumanAuth: async (id) => coordinator.awaitHumanAuth(id),
    resumeFromHumanAuth: async (id, actor) => coordinator.resumeFromHumanAuth(id, actor),
  };
  const ledgerPort: LedgerPort = {
    reserve: async (i) => ledger.reserve(i),
    settle: async (opId, usd) => void ledger.settle(opId, usd),
    releaseAll: async (id) => void ledger.releaseAll(id),
  };
  const browser = o.browser ?? localChromiumProvider();
  // LIFE-011: stage counters and durations, always collected.
  const metrics = new Metrics();
  const deps: EngineDeps = {
    store,
    blobs,
    secrets: o.secrets ?? { get: async (name) => process.env[name] ?? null },
    github: null,
    browser,
    performance: o.performance ?? null,
    models: { visual: o.models?.visual ?? null, reasoning: o.models?.reasoning ?? null, linker: o.models?.linker ?? null, linkerFallback: o.models?.linkerFallback ?? null },
    coordinator: coordinatorPort,
    ledger: ledgerPort,
    auth: o.auth ?? null,
    publish: o.publish ?? (async () => {}),
    clock,
    ids,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetch,
    logger: o.logger ?? noopLogger,
    metrics,
    ...(o.tracer ? { tracer: o.tracer } : {}),
    installationId: 'local',
    secretValues: o.secretValues ?? [],
    concurrency: { executions: o.executionPool ?? defaultExecutionPool() },
    ...(o.generateTests
      ? { generateTests: o.generateTests }
      : o.tests
        ? { generateTests: createTestGenerator({ store, blobs, browser, ids, clock, typecheck: (code) => typecheckCandidate(code) }) }
        : {}),
  };

  let seq = 0;
  async function review(request: LocalReviewRequest): Promise<ReviewOutcome & { reviewId: string }> {
    const actor = o.actor ?? 'local:' + (userInfo().username || 'user');
    const { pr } = request;
    const snapshot = {
      number: pr.number,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      baseRef: pr.baseRef,
      author: pr.author,
      ...(pr.title ? { title: pr.title } : {}),
      isFork: pr.isFork,
      isDraft: pr.isDraft,
      labels: pr.labels,
      seq: clock.now() + ++seq,
    };
    const created = coordinator.requestReview({ pr: snapshot, actor, permission: 'admin', trigger: 'cli' });
    if (!created.ok) throw new Error('Could not create the review: ' + created.reason);
    if (request.source) persist(SOURCE_KEY(created.reviewId), LocalSource.parse(request.source));
    // Running a review from your own machine is the approval: it is recorded like any other,
    // against the exact head SHA, with the local user as approver.
    const current = coordinator.getReview(created.reviewId)!;
    if (current.state === 'pending_approval') {
      const approved = coordinator.approve({ prNumber: pr.number, sha: pr.headSha, actor, permission: 'admin', channel: 'cli' });
      if (!approved.ok) throw new Error('Could not approve the review: ' + approved.message);
    }
    if (coordinator.getReview(created.reviewId)!.state === 'queued') {
      const started = coordinator.startExecution(created.reviewId);
      if (!started.ok) throw new Error('Could not start the review: ' + started.reason);
    }
    const r = coordinator.getReview(created.reviewId)!;
    const input: ReviewInput = {
      reviewId: r.id,
      traceId: r.traceId,
      target: r.target,
      pr,
      config: o.config,
      isFork: pr.isFork,
      files: request.files ?? {},
      deployments: request.deployments,
      ...(request.only ? { only: request.only } : {}),
    };
    const outcome = await runReview(deps, input, request.modelSignal ? { modelSignal: request.modelSignal } : {});
    await writes;
    return { ...outcome, reviewId: r.id };
  }

  return {
    deps,
    coordinator,
    ledger,
    store,
    review,
    async flush() {
      await writes;
    },
    async close() {
      await writes;
      if (!o.browser) await browser.close();
      driver.close?.();
    },
  };
}
