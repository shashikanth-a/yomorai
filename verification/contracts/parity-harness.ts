/**
 * CLI-005 harness. One local review through the CLI's entry point records
 * every browser execution result; the orchestrator's engine host (the
 * Worker's `engineDeps`, see apps/worker/src/review-run.ts) then reviews the
 * same pull request with a browser that replays those results. Both hosts
 * therefore see identical evidence, and their findings can be compared.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  BudgetLedger,
  Coordinator,
  emptyLedger,
  emptyState,
  SequentialIds,
  systemClock,
  type BlobStore,
  type BrowserProvider,
  type ExecutionRequest,
  type ExecutionResult,
  type MetadataStore,
} from '@yomorai/core';
import { runReview, type EngineCoordinator, type LedgerPort, type ReviewOutcome } from '@yomorai/engine';
import { FakeGitHub } from '@yomorai/github';
import type { Deployment, PullRequestInfo, RepoConfig } from '@yomorai/schemas';
import { MemoryBlobStore, SqlMetadataStore } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike, type D1ResultLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import { R2BlobStore, type R2BucketLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { engineDeps } from '../../apps/worker/src/review-run.ts';

/**
 * Production's second pass (BROWSER-013's variance capture) is keyed apart from the first: it overlaps the first and
 * may finish before it (BROWSER-017), so completion order does not tell the two apart.
 */
const keyOf = (r: Pick<ExecutionRequest, 'environment' | 'scenario' | 'viewportName' | 'capture'>) =>
  r.environment + '|' + r.scenario.id + '|' + r.viewportName + (r.capture === 'variance' ? '|variance' : '');

/** Wraps a browser and keeps every result, in order per environment, scenario and viewport. */
export function recordingProvider(inner: BrowserProvider): BrowserProvider & { recorded: Map<string, ExecutionResult[]> } {
  const recorded = new Map<string, ExecutionResult[]>();
  return {
    name: inner.name,
    recorded,
    async execute(request) {
      // Recorded whole: the screenshots and DOM snapshots stay in the result instead of being streamed
      // (BROWSER-015), so that a replay gives the second engine the same evidence.
      const { sink: _sink, ...whole } = request;
      const result = await inner.execute(whole);
      recorded.set(keyOf(request), [...(recorded.get(keyOf(request)) ?? []), structuredClone(result)]);
      return result;
    },
    close: () => inner.close(),
  };
}

/** Answers each request with the next recorded result for it, under the new execution id. Unrecorded requests fail loudly. */
export function replayingProvider(name: string, recorded: Map<string, ExecutionResult[]>): BrowserProvider & { requests: string[] } {
  const next = new Map<string, number>();
  const requests: string[] = [];
  return {
    name,
    requests,
    async execute(request) {
      const key = keyOf(request);
      requests.push(key);
      const i = next.get(key) ?? 0;
      const result = recorded.get(key)?.[i];
      if (!result) throw new Error('no recorded execution for ' + key + ' #' + (i + 1));
      next.set(key, i + 1);
      return { ...structuredClone(result), executionId: request.executionId };
    },
    async close() {},
  };
}

/* ---------------------------------------------- Cloudflare binding look-alikes */

/** D1 on node:sqlite: statements and atomic batches, as the binding offers. */
function fakeD1(db: DatabaseSync): D1DatabaseLike {
  const bound = new WeakMap<D1PreparedStatementLike, { sql: string; values: unknown[] }>();
  const run = (sql: string, values: unknown[]): D1ResultLike => ({ results: [], meta: { changes: Number(db.prepare(sql).run(...(values as SQLInputValue[])).changes) } });
  const statement = (sql: string, values: unknown[] = []): D1PreparedStatementLike => {
    const s: D1PreparedStatementLike = {
      bind: (...v: unknown[]) => statement(sql, v),
      all: async <T>() => ({ results: db.prepare(sql).all(...(values as SQLInputValue[])) as T[], meta: { changes: 0 } }),
      run: async () => run(sql, values),
    };
    bound.set(s, { sql, values });
    return s;
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => run(bound.get(s)!.sql, bound.get(s)!.values));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function fakeR2(objects = new Map<string, Uint8Array>()): R2BucketLike {
  return {
    get: async (key) => (objects.has(key) ? { arrayBuffer: async () => objects.get(key)!.slice().buffer as ArrayBuffer } : null),
    put: async (key, value, options) => {
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      objects.set(key, new Uint8Array(value as ArrayBuffer).slice());
      return {};
    },
    head: async (key) => (objects.has(key) ? {} : null),
    delete: async (keys) => void (typeof keys === 'string' ? [keys] : keys).forEach((key) => objects.delete(key)),
  };
}

/* ------------------------------------------------------------ orchestrator */

export interface OrchestratorRun {
  outcome: ReviewOutcome;
  store: SqlMetadataStore;
  github: FakeGitHub;
}

/**
 * The orchestrator's engine host: the Worker's `engineDeps` (auth resolver,
 * publisher, test generator, tracer wiring) over a coordinator and ledger, on
 * either Node storage or the Cloudflare storage adapters over look-alikes.
 */
export async function reviewThroughOrchestrator(o: {
  config: RepoConfig;
  pr: PullRequestInfo;
  deployments: { production: Deployment; preview: Deployment };
  browser: BrowserProvider;
  only?: { categories?: ('visual' | 'dom' | 'accessibility' | 'functional' | 'performance' | 'runtime')[]; routes?: string[]; viewports?: string[] };
  storage: 'node' | 'cloudflare';
}): Promise<OrchestratorRun> {
  const clock = systemClock;
  const ids = new SequentialIds();
  const store = new SqlMetadataStore(o.storage === 'cloudflare' ? d1Driver(fakeD1(new DatabaseSync(':memory:'))) : nodeSqliteDriver(':memory:'), { clock });
  await store.migrate();
  const blobs: BlobStore = o.storage === 'cloudflare' ? new R2BlobStore(fakeR2()) : new MemoryBlobStore();
  await store.saveConfig(o.pr.repository, 'parity', o.config, 'maintainer');
  const github = new FakeGitHub().setRepository(o.pr.repository).setPullRequest(o.pr);

  let writes: Promise<unknown> = Promise.resolve();
  const queue = (fn: () => Promise<unknown>) => void (writes = writes.then(fn, fn));
  const coordinator = new Coordinator(
    emptyState(o.pr.repository, true),
    { triggers: o.config.triggers, trust: o.config.trust },
    {
      clock,
      ids,
      configVersion: 'parity',
      audit: (record) => queue(() => store.appendAudit(record)),
      onChange: (state) => {
        for (const review of Object.values(state.reviews)) queue(() => store.saveReview(structuredClone(review)));
      },
    },
  );
  const ledger = new BudgetLedger(emptyLedger());
  const snapshot = {
    number: o.pr.number,
    headSha: o.pr.headSha,
    baseSha: o.pr.baseSha,
    baseRef: o.pr.baseRef,
    author: o.pr.author,
    isFork: o.pr.isFork,
    isDraft: o.pr.isDraft,
    labels: o.pr.labels,
    seq: 1,
  };
  const requested = coordinator.requestReview({ pr: snapshot, actor: 'maint-mia', permission: 'maintain', trigger: 'api' });
  if (!requested.ok) throw new Error(requested.reason);
  const approved = coordinator.approve({ prNumber: o.pr.number, sha: o.pr.headSha, actor: 'maint-mia', permission: 'maintain', channel: 'dashboard' });
  if (!approved.ok) throw new Error(approved.message);
  const started = coordinator.startExecution(requested.reviewId);
  if (!started.ok) throw new Error(started.reason);
  const review = coordinator.getReview(requested.reviewId)!;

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
  const deps = await engineDeps(
    {
      store: store as MetadataStore,
      blobs,
      secrets: { get: async () => null },
      github,
      browser: o.browser,
      performance: null,
      coordinator: coordinatorPort,
      ledger: ledgerPort,
      clock,
      ids,
      logger: noopLogger,
      fetch,
      installationId: 'parity',
      secretValues: [],
      settings: {},
      dashboardUrl: null,
      models: { visual: null, reasoning: null },
    },
    o.config,
  );
  const outcome = await runReview(deps, {
    reviewId: review.id,
    traceId: review.traceId,
    target: review.target,
    pr: o.pr,
    config: o.config,
    isFork: o.pr.isFork,
    files: {},
    deployments: o.deployments,
    ...(o.only ? { only: o.only } : {}),
  });
  await writes;
  return { outcome, store, github };
}
