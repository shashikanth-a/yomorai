/**
 * API contract: `createApi` driven through `app.request` with a real
 * metadata store (SQLite in memory), a real coordinator and ledger, and a
 * small host written here. No network.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi, reviewEvents, ReviewEventHub, type ApiHost, type CoordinatorFacade } from '@yomorai/api';
import { BudgetLedger, Coordinator, emptyState, iso, ManualClock, monthKey, SequentialIds, type PullRequestSnapshot } from '@yomorai/core';
import {
  ApiError,
  RepoConfig,
  STAGES,
  YomoraiError,
  type ApiTokenView,
  type ApproveResponse,
  type AuditRecord,
  type AuthProfileView,
  type ConfigResponse,
  type CreateTokenResponse,
  type EvidenceView,
  type Finding,
  type FindingDetail,
  type MeResponse,
  type Page,
  type Permission,
  type RepoConfigInput,
  type RepositoryDetail,
  type RepositorySummary,
  type Review,
  type ReviewDetail,
  type ReviewEvent,
  type ReviewReport,
  type ReviewSummary,
  type StartReviewResponse,
  type TestCandidate,
  type TestExportResponse,
  type UsageResponse,
  MemoryEntry,
  SPEND_NOTICE,
  SpendView,
  summarizeReport,
} from '@yomorai/schemas';
import { generateKeyHex, sha256Hex } from '@yomorai/security';
import { MemoryBlobStore, MIGRATIONS, putVerified, readTar, SqlMetadataStore, type MemoryBlobObject } from '@yomorai/storage';
import { R2BlobStore, type R2BucketLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { noopLogger } from '@yomorai/telemetry';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { startLocalServer } from '../../packages/adapters-node/src/server.ts';
import { nodeSqliteDriver, type NodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { sha } from '../../packages/core/src/testing.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';
import { bytesOf, sampleCandidate, sampleEvidence, sampleFinding, sampleReport, sampleUsage } from '../../packages/storage/src/testing.ts';

const REPO = 'acme/shop';
const EMPTY = 'acme/empty';
const HIDDEN = 'acme/hidden';
const PROFILE_SECRET = 'hunter2-correct-horse';

const PERMISSIONS: Record<string, Record<string, Permission>> = {
  [REPO]: { 'reader-rae': 'read', 'writer-wes': 'write', 'maint-mia': 'maintain', 'dev-ada': 'maintain', 'triage-tom': 'triage' },
  [EMPTY]: { 'maint-mia': 'maintain', 'reader-rae': 'read' },
  [HIDDEN]: { 'maint-mia': 'none' },
};

interface World {
  app: ReturnType<typeof createApi>;
  host: ApiHost;
  store: SqlMetadataStore;
  driver: NodeSqliteDriver;
  clock: ManualClock;
  objects: Map<string, MemoryBlobObject>;
  coordinator: Coordinator;
  ledger: BudgetLedger;
  /** Resolves when every write the coordinator queued has reached the store. */
  settled(): Promise<void>;
  reviewId: string;
  started: { repository: string; prNumber: number; by: string }[];
  call(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
}

const config = (over: Partial<RepoConfigInput> = {}): RepoConfig =>
  RepoConfig.parse(
    sampleConfig({
      authProfiles: { shopper: { mode: 'human_assisted', environment: 'preview', origins: ['https://preview.example.com'] } },
      budgets: { perReviewUsd: 1, perRepositoryMonthlyUsd: 10, perInstallationMonthlyUsd: 100 },
      ...over,
    }),
  );

const snapshot = (n: number, headN: number, seq: number, over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  number: n,
  headSha: sha(headN),
  baseSha: sha(0),
  baseRef: 'main',
  author: 'dev-ada',
  isFork: false,
  isDraft: false,
  labels: [],
  seq,
  ...over,
});

async function world(opts: { migrations?: typeof MIGRATIONS; heartbeatMs?: number } = {}): Promise<World> {
  const clock = new ManualClock();
  const driver = nodeSqliteDriver(':memory:');
  // No waits between audit append attempts: the tests that make the log refuse appends do not sit out the backoff.
  const store = new SqlMetadataStore(driver, { clock, sleep: async () => undefined, ...(opts.migrations ? { migrations: opts.migrations } : {}) });
  await new SqlMetadataStore(driver, { clock }).migrate();
  const objects = new Map<string, MemoryBlobObject>();
  const blobs = new MemoryBlobStore(objects);
  const hub = new ReviewEventHub();
  const ids = new SequentialIds();
  const started: World['started'] = [];
  const cfg = config();
  for (const repository of [REPO, EMPTY, HIDDEN]) await store.saveConfig(repository, 'cfg-1', cfg, 'maint-mia');

  let writes: Promise<unknown> = Promise.resolve();
  const queue = (fn: () => Promise<unknown>) => void (writes = writes.then(fn, fn));
  const coordinators = new Map<string, Coordinator>();
  const last = new Map<string, Review>();
  const coordinatorOf = (repository: string): Coordinator => {
    let c = coordinators.get(repository);
    if (!c) {
      c = new Coordinator(
        emptyState(repository, true),
        { triggers: cfg.triggers, trust: cfg.trust },
        {
          clock,
          ids,
          configVersion: 'cfg-1',
          audit: (record) => queue(() => store.appendAudit(record)),
          onChange: (state) => {
            for (const review of Object.values(state.reviews)) {
              const copy = structuredClone(review);
              for (const event of reviewEvents(last.get(copy.id) ?? null, copy, iso(clock.now()))) hub.publish(copy.id, event);
              last.set(copy.id, copy);
              queue(() => store.saveReview(copy));
            }
          },
        },
      );
      coordinators.set(repository, c);
    }
    return c;
  };
  const facade = (repository: string): CoordinatorFacade => {
    const c = coordinatorOf(repository);
    const after = async <T>(value: T): Promise<T> => {
      await writes;
      return value;
    };
    return {
      getReview: async (id) => c.getReview(id),
      listReviews: async (pr) => c.listReviews(pr),
      currentReview: async (pr) => c.currentReview(pr),
      getPr: async (pr) => c.getPr(pr),
      minApproverPermission: async () => c.minApproverPermission(),
      approve: (input) => after(c.approve(input)),
      revoke: (input) => after(c.revoke(input)),
      cancel: (input) => after(c.cancel(input)),
      requestReview: (input) => after(c.requestReview(input)),
      resumeFromHumanAuth: (id, actor) => after(c.resumeFromHumanAuth(id, actor)),
      retitle: (pr, title) => after(void c.backfillTitle(pr, title)),
    };
  };
  const ledger = new BudgetLedger();
  const profileKey = generateKeyHex();

  const host: ApiHost = {
    // A deployment that discovers previews itself, as the Worker is (DEPLOY-008).
    hosted: true,
    store,
    blobs,
    clock,
    ids,
    logger: noopLogger,
    authenticate: async (request) => {
      const login = request.headers.get('x-test-user');
      return login ? { login, avatarUrl: 'https://avatars.example/' + login, via: 'session' } : null;
    },
    permissionFor: async (identity, repository) => PERMISSIONS[repository]?.[identity.login] ?? 'none',
    repositories: async () => [REPO, EMPTY, HIDDEN],
    coordinator: facade,
    startReview: async (repository, request, identity) => {
      started.push({ repository, prNumber: request.prNumber, by: identity.login });
      const r = coordinatorOf(repository).requestReview({ pr: snapshot(request.prNumber, 9, clock.now()), actor: identity.login, permission: 'write', trigger: 'api' });
      if (!r.ok) throw new YomoraiError('stale_review', r.reason);
      await writes;
      return { reviewId: r.reviewId, created: r.created, state: coordinatorOf(repository).getReview(r.reviewId)!.state };
    },
    ledgerUsage: async (scopes) => Object.fromEntries(scopes.map((s) => [s, ledger.usage(s)])),
    installationId: async () => '42',
    subscribe: (reviewId, listener) => hub.subscribe(reviewId, listener),
    integrations: async () => [
      { name: 'github', available: true, detail: 'installed' },
      { name: 'browser', available: true, detail: 'scripted' },
      { name: 'performance', available: false, detail: 'No performance runner is configured.' },
      { name: 'visual_model', available: false, detail: 'No visual model is configured.' },
      { name: 'reasoning_model', available: false, detail: 'No reasoning model is configured.' },
      { name: 'tracing', available: false, detail: 'No trace destination is configured.' },
    ],
    repositoryInfo: async () => ({ isOrgRepo: true, defaultBranch: 'main' }),
    loadConfig: (repository) => store.getConfig(repository),
    saveConfig: async (repository, loaded, author, audit) => {
      await store.saveConfig(repository, loaded.version, loaded.config, author, audit);
      coordinatorOf(repository).setPolicy({ triggers: loaded.config.triggers, trust: loaded.config.trust }, loaded.version);
    },
    exportTests: async (_repository, request) => ({
      mode: request.mode,
      files: request.candidateIds.map((id) => ({ path: request.directory + '/' + id + '.spec.ts', content: '// ' + id })),
      patch: null,
      pullRequest: null,
      candidates: [],
    }),
    profileKey: async () => ({ keyHex: profileKey, keyVersion: 'v1' }),
    pullRequest: async (repository, prNumber) => ({
      repository,
      number: prNumber,
      title: 'Round the primary button',
      body: '',
      labels: [],
      author: 'dev-ada',
      baseRef: 'main',
      baseSha: sha(0),
      headSha: sha(1),
      isFork: false,
      isDraft: false,
      files: [{ path: 'src/Button.tsx', status: 'modified', additions: 1, deletions: 1, patch: '-radius: 0\n+radius: 8' }],
    }),
  };

  // One pull request with a review awaiting approval.
  const delivered = coordinatorOf(REPO).handlePullRequestEvent({ deliveryId: 'd-1', action: 'opened', pr: snapshot(7, 1, 1) });
  await writes;
  const app = createApi(host, { heartbeatMs: opts.heartbeatMs ?? 15_000 });
  return {
    app,
    host,
    store,
    driver,
    clock,
    objects,
    coordinator: coordinatorOf(REPO),
    ledger,
    reviewId: delivered.reviewId!,
    started,
    settled: async () => void (await writes),
    call: async (user, method, path, body, headers = {}) =>
      app.request('http://yomorai.test' + path, {
        method,
        headers: { ...(user ? { 'x-test-user': user } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  };
}

/** Store a finished report with one finding resting on two stored evidence items. */
async function withResults(w: World): Promise<{ finding: Finding; productionSha: string; previewSha: string }> {
  const review = w.coordinator.getReview(w.reviewId)!;
  const production = await putVerified(w.host.blobs, bytesOf('production-screenshot'), 'image/png');
  const preview = await putVerified(w.host.blobs, bytesOf('<html><script>alert(1)</script></html>'), 'text/html');
  const meta = { repository: REPO, prNumber: 7, commitSha: review.target.headSha };
  await w.store.putEvidence(sampleEvidence({ id: 'ev-prod-1', reviewId: review.id, sha256: production.sha256, bytes: production.bytes, metadata: { ...meta, environment: 'production' } }));
  await w.store.putEvidence(sampleEvidence({ id: 'ev-1', reviewId: review.id, kind: 'dom_snapshot', contentType: 'text/html', sha256: preview.sha256, bytes: preview.bytes, metadata: meta }));
  const finding = sampleFinding();
  await w.store.saveFindings(review.id, [finding]);
  await w.store.saveReport(sampleReport({ reviewId: review.id, target: review.target, findings: [finding] }));
  await w.store.saveTestCandidates([sampleCandidate({ reviewId: review.id })]);
  await w.store.appendUsage([sampleUsage({ reviewId: review.id, at: iso(w.clock.now()), costUsd: 0.25 })], REPO);
  return { finding, productionSha: production.sha256, previewSha: preview.sha256 };
}

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const errorOf = async (res: Response) => ApiError.parse(await res.json());
const auditOf = async (w: World): Promise<AuditRecord[]> => {
  await w.settled();
  return w.store.listAudit({ repository: REPO, limit: 200 });
};

let w: World;
beforeEach(async () => {
  w = await world();
});
/** Queued coordinator writes are awaited first, so none lands on a closed database. */
const closeWorld = async (x: World): Promise<void> => {
  await x.settled();
  x.driver.close();
};
afterEach(async () => {
  await closeWorld(w);
});

describe('API contract: reading', () => {
  it('[DASH-007] every read route answers with the shape the contract declares, from stored data only', async () => {
    const { finding } = await withResults(w);

    const health = await json<{ ok: boolean; schema: { current: number; expected: number; upToDate: boolean } }>(await w.call(null, 'GET', '/healthz'));
    expect(health).toEqual({ ok: true, schema: { current: MIGRATIONS.length, expected: MIGRATIONS.length, upToDate: true } });

    const me = await json<MeResponse>(await w.call('maint-mia', 'GET', '/api/me'));
    expect(me.user).toEqual({ login: 'maint-mia', avatarUrl: 'https://avatars.example/maint-mia' });
    expect(me.via).toBe('session');
    expect(me.repositories).toEqual([
      { repository: REPO, permission: 'maintain', canApprove: true },
      { repository: EMPTY, permission: 'maintain', canApprove: true },
    ]);

    const repos = await json<RepositorySummary[]>(await w.call('maint-mia', 'GET', '/api/repos'));
    expect(repos.map((r) => r.repository)).toEqual([REPO, EMPTY]);
    expect(repos[0]).toMatchObject({ configured: true, permission: 'maintain', awaitingApproval: 1, monthBudgetUsd: 10, monthSpendUsd: 0.25 });
    expect(repos[0]!.lastReview).toMatchObject({ id: w.reviewId, prNumber: 7, prTitle: 'Round the primary button', state: 'pending_approval', canApprove: true });

    const detail = await json<RepositoryDetail>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop'));
    expect(detail).toMatchObject({ repository: REPO, isOrgRepo: true, defaultBranch: 'main', minApproverPermission: 'maintain' });
    expect(detail.integrations.find((i) => i.name === 'performance')).toEqual({ name: 'performance', available: false, detail: 'No performance runner is configured.' });

    const cfg = await json<ConfigResponse>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop/config'));
    expect(cfg).toMatchObject({ version: 'cfg-1', author: 'maint-mia' });
    expect(cfg.config.environments.production.origins).toEqual(['https://app.example.com']);
    expect(cfg.yaml).toContain('https://app.example.com');

    const reviews = await json<Page<ReviewSummary>>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?pr=7&limit=10'));
    expect(reviews.nextCursor).toBeNull();
    expect(reviews.items).toHaveLength(1);
    expect(reviews.items[0]).toMatchObject({
      id: w.reviewId,
      repository: REPO,
      prNumber: 7,
      author: 'dev-ada',
      headSha: sha(1),
      baseSha: sha(0),
      partial: false,
      conclusion: 'neutral',
      findings: { intended_change: 0, confirmed_regression: 0, unintended_change: 1, environmental_difference: 0, inconclusive: 0 },
      evidenceCompleteness: 1,
      costUsd: 0.12,
    });
    expect((await json<Page<ReviewSummary>>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?state=running'))).items).toEqual([]);

    const review = await json<ReviewDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId));
    expect(review.review.id).toBe(w.reviewId);
    expect(review.review.stages.map((s) => s.stage)).toEqual([...STAGES]);
    expect(review.summary.canApprove).toBe(false);
    expect(review.report?.reviewId).toBe(w.reviewId);
    expect(review).toMatchObject({ deployments: [], scenarios: [expect.objectContaining({ id: 'sc-1' })], evidenceGaps: [], humanAuth: null });
    expect(review.intent?.summary).toBe('Round the primary button');

    expect(await json<Finding[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/findings'))).toEqual([finding]);

    const fd = await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/findings/F-001'));
    expect(fd.finding).toEqual(finding);
    expect(fd.productionEvidence.map((e) => [e.id, e.status])).toEqual([['ev-prod-1', 'verified']]);
    expect(fd.previewEvidence.map((e) => [e.id, e.status, e.contentUrl])).toEqual([['ev-1', 'verified', '/api/evidence/ev-1/content']]);
    expect(fd.diff).toEqual([{ path: 'src/Button.tsx', impact: 'speculative', patch: '-radius: 0\n+radius: 8' }]);
    expect(fd.supported).toBe(true);

    const evidence = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/evidence'));
    expect(evidence.map((e) => e.id).sort()).toEqual(['ev-1', 'ev-prod-1']);
    expect(await json<EvidenceView>(await w.call('reader-rae', 'GET', '/api/evidence/ev-1'))).toMatchObject({ id: 'ev-1', status: 'verified', kind: 'dom_snapshot' });

    const tests = await json<TestCandidate[]>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/tests?reviewId=' + w.reviewId + '&state=proposed'));
    expect(tests.map((t) => t.id)).toEqual(['tc-1']);
    expect((await json<TestCandidate>(await w.call('reader-rae', 'GET', '/api/tests/tc-1'))).state).toBe('proposed');

    const auditRows = await json<AuditRecord[]>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/audit?limit=5'));
    expect(Array.isArray(auditRows)).toBe(true);
    expect(await json(await w.call('maint-mia', 'GET', '/api/audit/verify'))).toMatchObject({ ok: true });

    const profiles = await json<AuthProfileView[]>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/auth-profiles'));
    expect(profiles).toEqual([{ profileId: 'shopper', environment: 'preview', mode: 'human_assisted', origins: ['https://preview.example.com'], readOnly: false, secretSetAt: null }]);
    expect(await json<ApiTokenView[]>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop/tokens'))).toEqual([]);
  });

  it('[DASH-007] a repository with no reviews returns empty lists and no sample rows', async () => {
    const summary = (await json<RepositorySummary[]>(await w.call('maint-mia', 'GET', '/api/repos'))).find((r) => r.repository === EMPTY)!;
    expect(summary).toMatchObject({ lastReview: null, awaitingApproval: 0, monthSpendUsd: 0 });
    expect(await json(await w.call('maint-mia', 'GET', '/api/repos/acme/empty/reviews'))).toEqual({ items: [], nextCursor: null });
    expect(await json(await w.call('maint-mia', 'GET', '/api/repos/acme/empty/tests'))).toEqual([]);
    expect(await json(await w.call('maint-mia', 'GET', '/api/repos/acme/empty/audit'))).toEqual([]);
    expect(await json(await w.call('maint-mia', 'GET', '/api/repos/acme/empty/tokens'))).toEqual([]);
    const usage = await json<UsageResponse>(await w.call('maint-mia', 'GET', '/api/repos/acme/empty/usage'));
    expect(usage).toMatchObject({ totalUsd: 0, byMeter: [], byReview: [] });
    expect(usage.budgets.every((b) => b.committedUsd === 0 && b.reservedUsd === 0 && !b.warning)).toBe(true);
  });

  it('[STORE-005] a review export is a tar archive with a manifest', async () => {
    await withResults(w);
    const res = await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-tar');
    const names = readTar(new Uint8Array(await res.arrayBuffer())).map((e) => e.path);
    expect(names).toContain('manifest.json');
  });

  it('[DASH-003] the events stream sends the current review first, then each stage change, and heartbeats', async () => {
    await closeWorld(w);
    w = await world({ heartbeatMs: 20 });
    const res = await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/events');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events: ReviewEvent[] = [];
    const until = async (done: () => boolean) => {
      while (!done()) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('stream ended early');
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const data = buffer
            .slice(0, end)
            .split('\n')
            .find((l) => l.startsWith('data: '));
          buffer = buffer.slice(end + 2);
          if (data) events.push(JSON.parse(data.slice(6)) as ReviewEvent);
        }
      }
    };
    await until(() => events.length >= 1);
    expect(events[0]).toMatchObject({ type: 'review', review: { id: w.reviewId, state: 'pending_approval' } });

    expect(w.coordinator.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel: 'dashboard' }).ok).toBe(true);
    expect(w.coordinator.startExecution(w.reviewId).ok).toBe(true);
    expect(w.coordinator.stageStarted(w.reviewId, 'discover_deployments')).toEqual({ run: true, attempt: 1 });
    await until(() => events.some((e) => e.type === 'stage') && events.some((e) => e.type === 'heartbeat'));
    expect(events.find((e) => e.type === 'stage')).toMatchObject({ type: 'stage', reviewId: w.reviewId, stage: 'discover_deployments', status: 'running', attempt: 1, errorCode: null });
    expect(events.filter((e) => e.type === 'review').at(-1)).toMatchObject({ review: { state: 'running' } });
    await reader.cancel();
  });
});

describe('API contract: who may do what', () => {
  it('[DASH-001] requests without an identity are answered 401 and nothing else', async () => {
    for (const [method, path] of [
      ['GET', '/api/me'],
      ['GET', '/api/repos'],
      ['GET', '/api/reviews/' + w.reviewId],
      ['POST', '/api/reviews/' + w.reviewId + '/approve'],
      ['GET', '/api/audit/verify'],
    ] as const) {
      const res = await w.call(null, method, path, method === 'POST' ? { sha: sha(1) } : undefined);
      expect(res.status, method + ' ' + path).toBe(401);
      expect((await errorOf(res)).code).toBe('not_authorized');
    }
    expect((await w.call(null, 'GET', '/api/me', undefined, { authorization: 'Bearer yom_' + 'a'.repeat(64) })).status).toBe(401);
  });

  it('[DASH-001] a repository the caller cannot read is 404, the same as one that does not exist', async () => {
    await withResults(w);
    for (const user of ['outsider-oz', 'maint-mia']) {
      const target = user === 'maint-mia' ? 'acme/hidden' : 'acme/shop';
      for (const path of ['', '/config', '/reviews', '/tests', '/usage', '/audit', '/auth-profiles', '/tokens']) {
        const res = await w.call(user, 'GET', '/api/repos/' + target + path);
        expect(res.status, user + ' ' + path).toBe(404);
        expect((await errorOf(res)).code).toBe('not_found');
      }
    }
    const unknown = await w.call('maint-mia', 'GET', '/api/repos/acme/does-not-exist');
    const hidden = await w.call('maint-mia', 'GET', '/api/repos/acme/hidden');
    expect(await unknown.json()).toEqual(await hidden.json());
    for (const path of ['/api/reviews/' + w.reviewId, '/api/reviews/' + w.reviewId + '/findings', '/api/evidence/ev-1', '/api/evidence/ev-1/content', '/api/tests/tc-1']) {
      expect((await w.call('outsider-oz', 'GET', path)).status, path).toBe(404);
    }
    expect((await w.call('outsider-oz', 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) })).status).toBe(404);
    expect((await json<MeResponse>(await w.call('outsider-oz', 'GET', '/api/me'))).repositories).toEqual([]);
    expect(await json(await w.call('outsider-oz', 'GET', '/api/repos'))).toEqual([]);
  });

  it('[DASH-001] a read-only user can view settings but every mutation is rejected with 403', async () => {
    await withResults(w);
    expect((await w.call('reader-rae', 'GET', '/api/repos/acme/shop/config')).status).toBe(200);
    expect((await w.call('reader-rae', 'GET', '/api/repos/acme/shop/auth-profiles')).status).toBe(200);
    expect((await w.call('reader-rae', 'POST', '/api/repos/acme/shop/config/validate', { config: sampleConfig() })).status).toBe(200);

    const before = JSON.stringify(w.coordinator.snapshot());
    const mutations: [string, string, unknown][] = [
      ['PUT', '/api/repos/acme/shop/config', { config: sampleConfig() }],
      ['POST', '/api/repos/acme/shop/reviews', { prNumber: 7 }],
      ['POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) }],
      ['POST', '/api/reviews/' + w.reviewId + '/revoke', undefined],
      ['POST', '/api/reviews/' + w.reviewId + '/cancel', { reason: 'no' }],
      ['POST', '/api/reviews/' + w.reviewId + '/human-auth/complete', undefined],
      ['POST', '/api/tests/tc-1/decision', { decision: 'approve' }],
      ['POST', '/api/repos/acme/shop/tests/export', { candidateIds: ['tc-1'], mode: 'files' }],
      ['PUT', '/api/repos/acme/shop/auth-profiles/preview/shopper', { credentials: { password: PROFILE_SECRET } }],
      ['GET', '/api/repos/acme/shop/tokens', undefined],
      ['POST', '/api/repos/acme/shop/tokens', { name: 'ci' }],
      ['DELETE', '/api/repos/acme/shop/tokens/tok_1', undefined],
    ];
    for (const [method, path, payload] of mutations) {
      const res = await w.call('reader-rae', method, path, payload);
      expect(res.status, method + ' ' + path).toBe(403);
      expect((await errorOf(res)).code, method + ' ' + path).toBe('not_authorized');
    }
    expect(JSON.stringify(w.coordinator.snapshot())).toBe(before);
    expect(w.started).toEqual([]);
    expect((await w.store.getConfig(REPO))!.version).toBe('cfg-1');
    expect((await w.store.getTestCandidate('tc-1'))!.state).toBe('proposed');
    expect(await w.store.listAuthProfiles(REPO)).toEqual([]);
  });

  it('[DASH-001] write permission may start and cancel reviews but not change settings or approve', async () => {
    const start = await w.call('writer-wes', 'POST', '/api/repos/acme/shop/reviews', { prNumber: 8 });
    expect(start.status).toBe(200);
    const startedReview = await json<StartReviewResponse>(start);
    expect(startedReview).toMatchObject({ created: true, state: 'pending_approval' });
    expect(w.started).toEqual([{ repository: REPO, prNumber: 8, by: 'writer-wes' }]);
    expect((await w.call('writer-wes', 'POST', '/api/repos/acme/shop/reviews', { prNumber: 8, extra: true })).status).toBe(422);

    for (const [method, path, payload] of [
      ['PUT', '/api/repos/acme/shop/config', { config: sampleConfig() }],
      ['POST', '/api/repos/acme/shop/tokens', { name: 'ci' }],
      ['POST', '/api/reviews/' + w.reviewId + '/revoke', undefined],
      ['POST', '/api/reviews/' + w.reviewId + '/human-auth/complete', undefined],
    ] as const) {
      expect((await w.call('writer-wes', method, path, payload)).status, path).toBe(403);
    }
    const cancelled = await w.call('writer-wes', 'POST', '/api/reviews/' + startedReview.reviewId + '/cancel', { reason: 'not needed' });
    expect(await json(cancelled)).toEqual({ ok: true });
    expect(w.coordinator.getReview(startedReview.reviewId)).toMatchObject({ state: 'cancelled', cancelReason: 'not needed' });
    expect((await w.call('writer-wes', 'POST', '/api/reviews/' + startedReview.reviewId + '/cancel')).status).toBe(409);
  });

  it('[AUTHZ-006] a maintainer approves from the dashboard through the coordinator, and may revoke', async () => {
    const res = await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1).slice(0, 10) });
    expect(res.status).toBe(200);
    expect(await json<ApproveResponse>(res)).toEqual({ ok: true, reviewId: w.reviewId, headSha: sha(1) });
    expect(w.coordinator.getReview(w.reviewId)).toMatchObject({ state: 'queued', approval: { approver: 'maint-mia', permission: 'maintain', channel: 'dashboard', headSha: sha(1) } });
    expect((await auditOf(w)).some((r) => r.action === 'approval_granted' && r.actor.id === 'maint-mia' && r.reason === 'channel:dashboard')).toBe(true);

    expect(await json(await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/revoke'))).toEqual({ ok: true });
    expect(w.coordinator.getReview(w.reviewId)!.state).toBe('pending_approval');
    expect((await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/human-auth/complete')).status).toBe(409);

    const viaCli = await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) }, { 'x-yomorai-client': 'cli' });
    expect(viaCli.status).toBe(200);
    expect(w.coordinator.getReview(w.reviewId)!.approval!.channel).toBe('cli');
  });

  it("[AUTHZ-004, AUDIT-007] approval with a wrong SHA, too little permission, or by the author returns the coordinator's reason and audits a collaborator's denial", async () => {
    const cases: [string, string, number, string, string][] = [
      ['maint-mia', sha(2), 409, 'sha_mismatch', 'stale_review'],
      ['triage-tom', sha(1), 403, 'insufficient_permission', 'not_authorized'],
      ['writer-wes', sha(1), 403, 'insufficient_permission', 'not_authorized'],
      ['dev-ada', sha(1), 403, 'self_approval_not_allowed', 'not_authorized'],
    ];
    for (const [user, named, status, reason, code] of cases) {
      const res = await w.call(user, 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: named });
      expect(res.status, user).toBe(status);
      const payload = await json<Extract<ApproveResponse, { ok: false }> & { code: string }>(res);
      expect(payload).toMatchObject({ ok: false, reason, code, retryable: false });
      expect(ApiError.safeParse(payload).success).toBe(true);
      if (reason === 'sha_mismatch') {
        expect(payload.message).toContain(sha(2));
        expect(payload.message).toContain(sha(1));
      }
    }
    expect(w.coordinator.getReview(w.reviewId)).toMatchObject({ state: 'pending_approval', approval: null });
    const denied = (await auditOf(w)).filter((r) => r.action === 'approval_denied');
    // AUDIT-007: triage is below write; that refusal is answered but not audited.
    expect(denied.map((r) => [r.actor.id, r.reason, r.outcome]).sort()).toEqual([
      ['dev-ada', 'self_approval_not_allowed', 'denied'],
      ['maint-mia', 'sha_mismatch', 'denied'],
      ['writer-wes', 'insufficient_permission', 'denied'],
    ]);
    expect((await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: 'xyz' })).status).toBe(422);
  });

  it('[DASH-001] API tokens are stored as hashes, shown once, and limited to their repository and scopes', async () => {
    const created = await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'ci', scopes: ['read', 'review'] });
    expect(created.status).toBe(201);
    const { token, secret } = await json<CreateTokenResponse>(created);
    expect(secret).toMatch(/^yom_[0-9a-f]{64}$/);
    expect(token).toMatchObject({ name: 'ci', scopes: ['read', 'review'], lastUsedAt: null, revokedAt: null });
    const stored = await w.driver.all<Record<string, unknown>>('SELECT * FROM api_tokens');
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(stored)).toContain(await sha256Hex(secret));
    const listed = await w.call('maint-mia', 'GET', '/api/repos/acme/shop/tokens');
    expect(await listed.text()).not.toContain(secret);

    const bearer = { authorization: 'Bearer ' + secret };
    const me = await json<MeResponse>(await w.call(null, 'GET', '/api/me', undefined, bearer));
    expect(me).toMatchObject({ via: 'token', user: { login: 'token:ci' }, repositories: [{ repository: REPO, permission: 'write', canApprove: false }] });
    expect((await w.call(null, 'GET', '/api/repos/acme/shop/reviews', undefined, bearer)).status).toBe(200);
    expect((await w.call(null, 'POST', '/api/repos/acme/shop/reviews', { prNumber: 9 }, bearer)).status).toBe(200);
    expect((await w.call(null, 'GET', '/api/repos/acme/empty/reviews', undefined, bearer)).status).toBe(404);
    // Outside its scopes: approving, and anything that manages settings.
    for (const [method, path, payload] of [
      ['POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) }],
      ['POST', '/api/reviews/' + w.reviewId + '/revoke', undefined],
      ['GET', '/api/repos/acme/shop/config', undefined],
      ['PUT', '/api/repos/acme/shop/config', { config: sampleConfig() }],
      ['POST', '/api/repos/acme/shop/tokens', { name: 'more' }],
    ] as const) {
      expect((await w.call(null, method, path, payload, bearer)).status, path).toBe(403);
    }
    expect(w.coordinator.getReview(w.reviewId)!.approval).toBeNull();

    const approver = await json<CreateTokenResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'release', scopes: ['read', 'approve'] }));
    const approved = await w.call(null, 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) }, { authorization: 'Bearer ' + approver.secret });
    expect(approved.status).toBe(200);
    expect(w.coordinator.getReview(w.reviewId)!.approval).toMatchObject({ approver: 'token:release', channel: 'api' });
    expect((await w.call(null, 'POST', '/api/repos/acme/shop/reviews', { prNumber: 9 }, { authorization: 'Bearer ' + approver.secret })).status).toBe(403);

    expect(await json(await w.call('maint-mia', 'DELETE', '/api/repos/acme/shop/tokens/' + token.id))).toEqual({ ok: true });
    expect((await w.call(null, 'GET', '/api/me', undefined, bearer)).status).toBe(401);
    const actions = (await auditOf(w)).map((r) => r.action);
    expect(actions.filter((a) => a === 'api_token_created')).toHaveLength(2);
    expect(actions).toContain('api_token_revoked');
  });

  it('[AUDIT-005] only a maintainer of a served repository, or an approve-scoped token, may verify the whole audit log, and one walk serves ten minutes', async () => {
    // Readers, writers, people with no access, and API tokens without the approve scope are refused.
    for (const user of ['reader-rae', 'writer-wes', 'triage-tom', 'outsider-oz']) {
      const res = await w.call(user, 'GET', '/api/audit/verify');
      expect(res.status, user).toBe(403);
      expect((await errorOf(res)).code).toBe('not_authorized');
    }
    const ci = await json<CreateTokenResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'ci', scopes: ['read', 'review'] }));
    expect((await w.call(null, 'GET', '/api/audit/verify', undefined, { authorization: 'Bearer ' + ci.secret })).status).toBe(403);
    // None of the refusals walked the log or cached anything.
    expect(await w.store.getState('audit:verify')).toBeNull();

    await w.settled();
    const first = await json<{ ok: boolean; records: number; checkedAt: string }>(await w.call('maint-mia', 'GET', '/api/audit/verify'));
    expect(first).toEqual({ ok: true, records: expect.any(Number), checkedAt: iso(w.clock.now()) });
    // Within ten minutes the same walk is answered, even though the log has grown since.
    await w.store.appendAudit({ actor: { type: 'system', id: 'test' }, action: 'config_changed', target: { repository: REPO }, outcome: 'success', reason: 'grown' });
    w.clock.advance(10 * 60_000 - 1);
    expect(await json(await w.call('dev-ada', 'GET', '/api/audit/verify'))).toEqual(first);
    // After ten minutes the log is walked again; a token with the approve scope (what `audit verify --remote` sends) may ask.
    w.clock.advance(1);
    const release = await json<CreateTokenResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'release', scopes: ['read', 'approve'] }));
    await w.settled();
    const second = await json<{ ok: boolean; records: number; checkedAt: string }>(await w.call(null, 'GET', '/api/audit/verify', undefined, { authorization: 'Bearer ' + release.secret }));
    expect(second).toEqual({ ok: true, records: first.records + 2, checkedAt: iso(w.clock.now()) });
  });

  it('[AUDIT-005, AUDIT-008] a stored verification is read through its schema: a malformed or still-growing entry is never served, the log is walked again', async () => {
    await w.settled();
    const at = iso(w.clock.now());
    for (const planted of [
      { ok: true, checkedAt: at },
      { ok: true, records: 'all', checkedAt: at },
      { ok: false, growing: true, verifiedThroughSeq: 1, reason: 'kept growing', checkedAt: at },
    ]) {
      await w.store.putState('audit:verify', JSON.stringify(planted));
      const answer = await json<Record<string, unknown>>(await w.call('maint-mia', 'GET', '/api/audit/verify'));
      expect(answer, JSON.stringify(planted)).toEqual({ ok: true, records: expect.any(Number), checkedAt: at });
    }
  });

  it('[AUDIT-005] the maintainer check of a verification is bounded: fifty repositories at most, six at a time, stopping at the first that grants it', async () => {
    const names = Array.from({ length: 200 }, (_, i) => 'acme/r' + String(i).padStart(3, '0'));
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    let maintainOf = new Set<string>();
    w.host.repositories = async () => names;
    w.host.permissionFor = async (_identity, repository) => {
      asked.push(repository);
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return maintainOf.has(repository) ? 'maintain' : 'read';
    };
    // A reader of 200 repositories: refused after checking fifty, never more than six at once.
    const refused = await w.call('reader-rae', 'GET', '/api/audit/verify');
    expect(refused.status).toBe(403);
    expect(new Set(asked).size).toBe(50);
    expect(asked.every((r) => names.indexOf(r) < 50)).toBe(true);
    expect(most).toBeLessThanOrEqual(6);
    // A maintainer of the eighth: the checks stop with the batch that found it.
    asked.length = 0;
    maintainOf = new Set([names[7]!]);
    const allowed = await w.call('reader-rae', 'GET', '/api/audit/verify');
    expect(allowed.status).toBe(200);
    expect(asked.filter((r) => r !== 'acme/shop').length).toBeLessThanOrEqual(12);
  });
});

describe('API contract: evidence', () => {
  it('[STORE-002] evidence content is served verified, inert and immutable', async () => {
    await withResults(w);
    const res = await w.call('reader-rae', 'GET', '/api/evidence/ev-1/content');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html><script>alert(1)</script></html>');
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('cache-control')).toContain('private, immutable');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect((await w.call('reader-rae', 'GET', '/api/evidence/nope/content')).status).toBe(404);
  });

  it('[STORE-002] tampered evidence is refused with 409 and its finding is no longer supported', async () => {
    const { previewSha } = await withResults(w);
    w.objects.set(previewSha, { bytes: bytesOf('<html>edited</html>'), contentType: 'text/html' });
    const res = await w.call('reader-rae', 'GET', '/api/evidence/ev-1/content');
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe('evidence_integrity_failed');
    expect(JSON.stringify(error)).not.toContain('edited');
    expect((await json<EvidenceView>(await w.call('reader-rae', 'GET', '/api/evidence/ev-1'))).status).toBe('integrity_failed');
    const fd = await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/findings/F-001'));
    expect(fd.supported).toBe(false);
    expect(fd.previewEvidence[0]!.status).toBe('integrity_failed');
    expect(fd.productionEvidence[0]!.status).toBe('verified');
  });

  it('[STORE-004] expired evidence is 410, and missing content is reported as missing', async () => {
    const { productionSha } = await withResults(w);
    await w.store.markEvidenceExpired('ev-1', iso(w.clock.now()));
    const res = await w.call('reader-rae', 'GET', '/api/evidence/ev-1/content');
    expect(res.status).toBe(410);
    expect((await errorOf(res)).details).toMatchObject({ reason: 'evidence_expired' });
    w.objects.delete(productionSha);
    expect((await w.call('reader-rae', 'GET', '/api/evidence/ev-prod-1/content')).status).toBe(404);
    const views = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/evidence'));
    expect(Object.fromEntries(views.map((e) => [e.id, e.status]))).toEqual({ 'ev-1': 'expired', 'ev-prod-1': 'missing' });
    expect((await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/findings/F-001'))).supported).toBe(false);
  });
});

/**
 * Review B reuses review A's production execution (STORE-006): B's finding cites A's production row, and B
 * stores only its preview. A also holds a production row of another execution and its own preview.
 */
async function withReusedProduction(w: World): Promise<{ reviewB: string; productionSha: string; finding: Finding }> {
  const { productionSha } = await withResults(w);
  const a = w.coordinator.getReview(w.reviewId)!;
  const meta = { repository: REPO, prNumber: 7, commitSha: a.target.headSha, environment: 'production' as const };
  const dom = await putVerified(w.host.blobs, bytesOf('<html>production</html>'), 'text/html');
  await w.store.putEvidence(sampleEvidence({ id: 'ev-prod-dom', reviewId: a.id, kind: 'dom_snapshot', contentType: 'text/html', sha256: dom.sha256, bytes: dom.bytes, metadata: meta }));
  const other = await putVerified(w.host.blobs, bytesOf('other execution'), 'image/png');
  await w.store.putEvidence(sampleEvidence({ id: 'ev-prod-other', reviewId: a.id, sha256: other.sha256, bytes: other.bytes, metadata: { ...meta, executionId: 'exec-other' } }));
  const b = w.coordinator.handlePullRequestEvent({ deliveryId: 'd-b', action: 'opened', pr: snapshot(8, 2, 2) }).reviewId!;
  await w.settled();
  const target = w.coordinator.getReview(b)!.target;
  const preview = await putVerified(w.host.blobs, bytesOf('<html>preview b</html>'), 'text/html');
  await w.store.putEvidence(
    sampleEvidence({
      id: 'ev-b-1',
      reviewId: b,
      kind: 'dom_snapshot',
      contentType: 'text/html',
      sha256: preview.sha256,
      bytes: preview.bytes,
      metadata: { repository: REPO, prNumber: 8, commitSha: target.headSha },
    }),
  );
  const finding = sampleFinding({ productionEvidence: ['ev-prod-1'], previewEvidence: ['ev-b-1'] });
  await w.store.saveFindings(b, [finding]);
  await w.store.saveReport(sampleReport({ reviewId: b, target, findings: [finding] }));
  return { reviewB: b, productionSha, finding };
}

describe('API contract: reused production evidence', () => {
  it('[STORE-010] a review that reused production lists that execution verified, and its finding is supported and exported', async () => {
    const { reviewB } = await withReusedProduction(w);
    const views = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/evidence'));
    expect(Object.fromEntries(views.map((e) => [e.id, [e.reviewId === reviewB ? 'own' : 'reused', e.status]]))).toEqual({
      'ev-b-1': ['own', 'verified'],
      'ev-prod-1': ['reused', 'verified'],
      'ev-prod-dom': ['reused', 'verified'],
    });
    const fd = await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/findings/F-001'));
    expect(fd.supported).toBe(true);
    expect(fd.productionEvidence.map((e) => [e.id, e.status])).toEqual([['ev-prod-1', 'verified']]);
    const res = await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/export');
    const manifest = JSON.parse(new TextDecoder().decode(readTar(new Uint8Array(await res.arrayBuffer())).find((e) => e.path === 'manifest.json')!.bytes)) as {
      files: { evidenceId: string | null; missing?: boolean }[];
    };
    const exported = manifest.files.filter((f) => f.evidenceId !== null);
    expect(exported.map((f) => f.evidenceId).sort()).toEqual(['ev-b-1', 'ev-prod-1', 'ev-prod-dom']);
    expect(exported.every((f) => !f.missing)).toBe(true);
    // Review A's own listing is unchanged.
    const own = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/evidence'));
    expect(own.map((e) => e.id).sort()).toEqual(['ev-1', 'ev-prod-1', 'ev-prod-dom', 'ev-prod-other']);
  });

  it('[STORE-010] a tampered or missing reused blob is reported as such, and the finding is unsupported', async () => {
    const { reviewB, productionSha } = await withReusedProduction(w);
    w.objects.set(productionSha, { bytes: bytesOf('replaced'), contentType: 'image/png' });
    const views = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/evidence'));
    expect(views.find((e) => e.id === 'ev-prod-1')!.status).toBe('integrity_failed');
    const fd = await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/findings/F-001'));
    expect(fd.supported).toBe(false);
    expect(fd.productionEvidence[0]!.status).toBe('integrity_failed');
    w.objects.delete(productionSha);
    const gone = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/evidence'));
    expect(gone.find((e) => e.id === 'ev-prod-1')!.status).toBe('missing');
    expect((await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/findings/F-001'))).supported).toBe(false);
  });

  it("[STORE-010] another repository's evidence, another review's preview, and reused production cited as preview are not counted", async () => {
    const { reviewB } = await withReusedProduction(w);
    const foreign = await putVerified(w.host.blobs, bytesOf('elsewhere'), 'image/png');
    await w.store.putEvidence(sampleEvidence({ id: 'ev-hidden', reviewId: 'rev-hidden', sha256: foreign.sha256, bytes: foreign.bytes, metadata: { repository: HIDDEN, environment: 'production' } }));
    const cases: [string[], string[]][] = [
      [['ev-hidden'], ['ev-b-1']],
      [['ev-prod-1'], ['ev-1']],
      [['ev-1'], ['ev-b-1']],
      [['ev-prod-1'], ['ev-prod-dom']],
    ];
    for (const [production, preview] of cases) {
      await w.store.saveFindings(reviewB, [sampleFinding({ productionEvidence: production, previewEvidence: preview })]);
      const views = await json<EvidenceView[]>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/evidence'));
      expect(views.map((e) => e.id)).not.toContain('ev-hidden');
      expect(views.map((e) => e.id)).not.toContain('ev-1');
      const fd = await json<FindingDetail>(await w.call('reader-rae', 'GET', '/api/reviews/' + reviewB + '/findings/F-001'));
      expect(fd.supported).toBe(false);
      expect([...fd.productionEvidence, ...fd.previewEvidence].map((e) => e.id)).not.toContain('ev-hidden');
      expect(fd.previewEvidence.map((e) => e.id)).toEqual(preview.filter((id) => id === 'ev-b-1'));
      expect(fd.productionEvidence.map((e) => e.id)).not.toContain('ev-1');
    }
  });
});

describe('API contract: settings', () => {
  it('[DASH-002] saving a valid configuration stores a new version, applies its policy and is audited', async () => {
    const next = sampleConfig({ trust: { minApproverPermission: 'write' } });
    expect(await json(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/config/validate', { config: next }))).toEqual({ ok: true });
    const res = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/config', { config: next });
    expect(res.status).toBe(200);
    const saved = await json<ConfigResponse>(res);
    expect(saved.author).toBe('maint-mia');
    expect(saved.version).not.toBe('cfg-1');
    expect(saved.config.trust.minApproverPermission).toBe('write');
    expect((await json<RepositoryDetail>(await w.call('maint-mia', 'GET', '/api/repos/acme/shop'))).minApproverPermission).toBe('write');
    expect((await auditOf(w)).find((r) => r.action === 'config_changed')).toMatchObject({
      actor: { type: 'user', id: 'maint-mia' },
      outcome: 'success',
      target: { repository: REPO, subject: 'config:' + saved.version },
    });
  });

  it('[DASH-002] an allowlist entry that is not an HTTPS origin is rejected with a field-level error', async () => {
    const bad = sampleConfig();
    bad.environments.production.origins = ['http://app.example.com'];
    const validated = await json<{ ok: false; issues: { path: string; message: string }[] }>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/config/validate', { config: bad }));
    expect(validated.ok).toBe(false);
    const res = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/config', { config: bad });
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error.code).toBe('invalid_config');
    const issues = error.details!.issues as { path: string; message: string }[];
    expect(issues).toEqual(validated.issues);
    expect(issues.some((i) => i.path === 'environments.production.origins.0' && /https origin/.test(i.message))).toBe(true);
    expect((await w.store.getConfig(REPO))!.version).toBe('cfg-1');
    expect((await auditOf(w)).some((r) => r.action === 'config_changed')).toBe(false);
  });

  it('[DEPLOY-008] a static preview without a build identifier path is refused by the deployment, naming the field and the fix', async () => {
    const blind = sampleConfig();
    blind.environments.preview.discovery = [{ type: 'static', url: 'https://preview.example.com' }];
    const validated = await json<{ ok: false; issues: { path: string; message: string }[] }>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/config/validate', { config: blind }));
    expect(validated).toEqual({ ok: false, issues: [{ path: 'environments.preview.discovery.0', message: expect.stringContaining('readiness.buildIdPath') }] });
    const res = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/config', { config: blind });
    expect(res.status).toBe(422);
    expect((await errorOf(res)).details!.issues).toEqual(validated.issues);
    expect((await w.store.getConfig(REPO))!.version).toBe('cfg-1');
    // With the build identifier path the same discovery is accepted.
    blind.environments.preview.readiness = { buildIdPath: '/build-id' };
    expect(await json(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/config/validate', { config: blind }))).toEqual({ ok: true });
  });

  it('[DEPLOY-008] a local server (yomorai serve) accepts a static preview without a build identifier path; only a hosted deployment refuses it', async () => {
    const blind = sampleConfig();
    blind.environments.preview.discovery = [{ type: 'static', url: 'https://preview.example.com' }];
    const local = createApi({ ...w.host, hosted: undefined });
    const call = (method: string, path: string, body: unknown) =>
      local.request('http://yomorai.test' + path, { method, headers: { 'x-test-user': 'maint-mia', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(await json(await call('POST', '/api/repos/acme/shop/config/validate', { config: blind }))).toEqual({ ok: true });
    expect((await call('PUT', '/api/repos/acme/shop/config', { config: blind })).status).toBe(200);
    expect((await w.store.getConfig(REPO))!.config.environments.preview.discovery).toEqual([{ type: 'static', url: 'https://preview.example.com' }]);
  });

  it('[AUTH-004] configuration that carries secret material is refused, naming the field', async () => {
    const withSecret = { ...sampleConfig(), models: { reasoning: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-live-123456' } } };
    const res = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/config', { config: withSecret });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain('models.reasoning.apiKey');
    expect(text).not.toContain('sk-live-123456');
    expect((await w.store.getConfig(REPO))!.version).toBe('cfg-1');
  });

  it('[AUTH-004] a stored authentication profile secret is encrypted and never appears in any response', async () => {
    await withResults(w);
    const put = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/auth-profiles/preview/shopper', { credentials: { username: 'shopper@example.com', password: PROFILE_SECRET } });
    expect(put.status).toBe(200);
    const texts = [await put.text()];
    expect(JSON.parse(texts[0]!)).toMatchObject({ profileId: 'shopper', environment: 'preview', secretSetAt: iso(w.clock.now()) });
    for (const path of [
      '/api/me',
      '/api/repos',
      '/api/repos/acme/shop',
      '/api/repos/acme/shop/auth-profiles',
      '/api/repos/acme/shop/config',
      '/api/repos/acme/shop/audit',
      '/api/repos/acme/shop/reviews',
      '/api/reviews/' + w.reviewId,
      '/api/repos/acme/shop/usage',
      '/api/repos/acme/shop/tokens',
      '/api/reviews/' + w.reviewId + '/export',
    ]) {
      const res = await w.call('maint-mia', 'GET', path);
      expect(res.status, path).toBe(200);
      texts.push(new TextDecoder('latin1').decode(await res.arrayBuffer()));
    }
    for (const text of texts) expect(text).not.toContain(PROFILE_SECRET);
    const row = await w.store.getAuthProfile(REPO, 'preview', 'shopper');
    expect(row!.encrypted).not.toContain(PROFILE_SECRET);
    expect(JSON.parse(row!.encrypted)).toMatchObject({ v: 1, keyVersion: 'v1' });
    expect((await auditOf(w)).find((r) => r.action === 'credential_accessed')).toMatchObject({ reason: 'profile_secret_stored', target: { subject: 'auth-profile:preview/shopper' } });
    expect((await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/auth-profiles/production/shopper', { credentials: { a: 'b' } })).status).toBe(404);
    expect((await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/auth-profiles/preview/shopper', {})).status).toBe(422);
  });

  it('[AUDIT-006] a change whose audit record cannot be written is not made: tokens, configuration, profiles, pre-capture, decisions', async () => {
    await withResults(w);
    const created = await json<CreateTokenResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'keep', scopes: ['read'] }));
    await w.settled();
    const rows = async () =>
      JSON.stringify(
        await Promise.all(['api_tokens', 'repo_config_versions', 'auth_profiles', 'repo_settings', 'test_candidates', 'audit_log'].map((t) => w.driver.all(`SELECT * FROM ${t} ORDER BY rowid`))),
      );
    const before = await rows();
    // The audit log refuses every append, as a failed database write would.
    await w.driver.run("CREATE TRIGGER audit_down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log unavailable'); END");
    const attempts = [
      ['POST', '/api/repos/acme/shop/tokens', { name: 'ci', scopes: ['read'] }],
      ['DELETE', '/api/repos/acme/shop/tokens/' + created.token.id, undefined],
      ['PUT', '/api/repos/acme/shop/auth-profiles/preview/shopper', { credentials: { username: 'u', password: PROFILE_SECRET } }],
      ['PUT', '/api/repos/acme/shop/settings/precapture', { enabled: true }],
      ['POST', '/api/tests/tc-1/decision', { decision: 'reject' }],
      // Last: the new configuration has no authentication profile.
      ['PUT', '/api/repos/acme/shop/config', { config: sampleConfig({ trust: { minApproverPermission: 'write' } }) }],
    ] as const;
    for (const [method, path, payload] of attempts) {
      const res = await w.call('maint-mia', method, path, payload);
      expect(res.status, method + ' ' + path).toBe(500);
    }
    expect(await rows()).toBe(before);
    // With the log back, the same requests take effect, each with its record.
    await w.driver.run('DROP TRIGGER audit_down');
    for (const [method, path, payload] of attempts) expect((await w.call('maint-mia', method, path, payload)).status, method + ' ' + path).toBeLessThan(300);
    const actions = (await auditOf(w)).map((r) => r.action);
    for (const action of ['api_token_created', 'api_token_revoked', 'config_changed', 'credential_accessed', 'precapture_setting_changed', 'test_candidate_rejected'] as const) {
      expect(actions, action).toContain(action);
    }
    expect(await w.store.verifyAudit()).toMatchObject({ ok: true });
  });

  it('[AUDIT-006, TESTGEN-004] of two concurrent decisions on one candidate exactly one is recorded and audited as a success', async () => {
    await withResults(w);
    const [a, b] = await Promise.all([
      w.call('maint-mia', 'POST', '/api/tests/tc-1/decision', { decision: 'approve' }),
      w.call('maint-mia', 'POST', '/api/tests/tc-1/decision', { decision: 'reject' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = (await json<TestCandidate>(a.status === 200 ? a : b)).state;
    expect((await w.store.getTestCandidate('tc-1'))!.state).toBe(winner);
    const records = (await auditOf(w)).filter((r) => r.target.subject === 'tc-1');
    const successes = records.filter((r) => r.outcome === 'success');
    expect(successes).toHaveLength(1);
    expect(successes[0]!.action).toBe(winner === 'approved' ? 'test_candidate_approved' : 'test_candidate_rejected');
    expect(records.filter((r) => r.outcome === 'denied')).toHaveLength(1);
  });

  it('[DASH-005] a maintainer decides on a test candidate and the decision is audited', async () => {
    await withResults(w);
    const rejected = await json<TestCandidate>(await w.call('maint-mia', 'POST', '/api/tests/tc-1/decision', { decision: 'reject' }));
    expect(rejected).toMatchObject({ id: 'tc-1', state: 'rejected', decidedBy: 'maint-mia', decidedAt: iso(w.clock.now()) });
    expect((await auditOf(w)).find((r) => r.action === 'test_candidate_rejected')).toMatchObject({ actor: { id: 'maint-mia' }, target: { subject: 'tc-1', reviewId: w.reviewId } });
    // A decided candidate is final; the refused attempt is audited too.
    expect((await w.call('maint-mia', 'POST', '/api/tests/tc-1/decision', { decision: 'approve' })).status).toBe(409);
    expect((await auditOf(w)).some((r) => r.action === 'test_candidate_approved' && r.outcome === 'denied')).toBe(true);
    expect((await w.call('maint-mia', 'POST', '/api/tests/tc-1/decision', { decision: 'maybe' })).status).toBe(422);
    await w.store.saveTestCandidates([sampleCandidate({ id: 'tc-2', reviewId: w.reviewId, scenarioId: 'sc-2' })]);
    expect((await json<TestCandidate>(await w.call('maint-mia', 'POST', '/api/tests/tc-2/decision', { decision: 'approve' }))).state).toBe('approved');
    const exported = await json<TestExportResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tests/export', { candidateIds: ['tc-1'], mode: 'files' }));
    expect(exported).toMatchObject({ mode: 'files', files: [{ path: 'tests/yomorai/tc-1.spec.ts' }], patch: null, pullRequest: null });
    expect((await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tests/export', { candidateIds: ['tc-other'], mode: 'files' })).status).toBe(404);
  });
});

describe('API contract: usage', () => {
  it('[DASH-006] usage lists meters with prices and warns once committed plus reserved reaches 80% of a budget', async () => {
    await withResults(w);
    const month = monthKey(w.clock.now());
    const scopes = [
      { scope: 'repo:' + REPO + ':' + month, limitUsd: 10 },
      { scope: 'installation:42:' + month, limitUsd: 100 },
    ];
    expect(w.ledger.reserve({ opId: 'op-1', reviewId: w.reviewId, amountUsd: 5, scopes }).ok).toBe(true);
    w.ledger.settle('op-1', 5);
    expect(w.ledger.reserve({ opId: 'op-2', reviewId: w.reviewId, amountUsd: 2.9, scopes }).ok).toBe(true);

    const below = await json<UsageResponse>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/usage?month=' + month));
    expect(below).toMatchObject({ repository: REPO, month, totalUsd: 0.25, priceTableDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(below.byMeter).toEqual([{ meter: 'browser_seconds', subject: 'local-chromium', quantity: 10, costUsd: 0.25, unitPriceUsd: expect.any(Number) }]);
    expect(below.byReview).toEqual([{ reviewId: w.reviewId, prNumber: 7, costUsd: 0.25 }]);
    expect(below.limits).toEqual({ maxScenarios: 25, maxViewports: 2, maxPerformanceRoutes: 3, maxDurationMinutes: 30, maxDerivedPerRoute: 2, deriveOn: 'all_routes' });
    const repoBudget = (u: UsageResponse) => u.budgets.find((b) => b.scope === 'repo:' + REPO + ':' + month)!;
    expect(repoBudget(below)).toMatchObject({ limitUsd: 10, committedUsd: 5, reservedUsd: 2.9, warning: false });
    expect(repoBudget(below).remainingUsd).toBeCloseTo(2.1, 6);
    expect(below.budgets.find((b) => b.scope === 'installation:42:' + month)).toMatchObject({ limitUsd: 100, warning: false });

    // One more reservation takes committed + reserved to exactly 80%.
    expect(w.ledger.reserve({ opId: 'op-3', reviewId: w.reviewId, amountUsd: 0.1, scopes }).ok).toBe(true);
    const at = await json<UsageResponse>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/usage'));
    expect(repoBudget(at)).toMatchObject({ committedUsd: 5, reservedUsd: 3, warning: true });
    expect(at.budgets.find((b) => b.scope.startsWith('installation:'))!.warning).toBe(false);
    expect((await json<RepositorySummary[]>(await w.call('reader-rae', 'GET', '/api/repos')))[0]!.monthSpendUsd).toBe(8);
    expect((await w.call('reader-rae', 'GET', '/api/repos/acme/shop/usage?month=2026-13')).status).toBe(422);
  });
});

describe('API contract: spend, settings and memory', () => {
  const spendEntry = (reviewId: string, over: Record<string, unknown> = {}) => ({
    reviewId,
    repository: REPO,
    installationId: 'local',
    opId: reviewId + ':model:classify:b0:1',
    category: 'model' as const,
    stage: 'classify',
    purpose: 'classify',
    provider: 'workers-ai',
    model: '@cf/qwen/qwen3.8-27b',
    effort: 'low',
    tokens: { input: 1000, cachedInput: 0, output: 100, reasoning: 0 },
    quantity: null,
    latencyMs: 900,
    status: 'ok' as const,
    cached: false,
    costMicros: 770,
    priceTableVersion: '2026-12-04.1',
    profile: null,
    at: iso(w.clock.now()),
    ...over,
  });

  it('[BUDGET-008] spend per review lists model calls, and per repository and installation by day and month, each with the price table date and the estimate notice', async () => {
    await w.store.appendSpend([
      spendEntry(w.reviewId),
      spendEntry(w.reviewId, {
        category: 'browser',
        model: null,
        effort: null,
        tokens: null,
        quantity: { unit: 'ms', amount: 2000 },
        purpose: 'browser_seconds',
        provider: 'scripted',
        costMicros: 50,
      }),
    ]);
    const review = SpendView.parse(await json(await w.call('reader-rae', 'GET', '/api/reviews/' + w.reviewId + '/spend')));
    expect(review.totals).toMatchObject({ totalMicros: 820, byCategory: { model: 770, browser: 50 }, byModel: { '@cf/qwen/qwen3.8-27b': 770 } });
    expect(review.modelCalls).toHaveLength(1);
    expect(review.notice).toBe(SPEND_NOTICE);
    expect(review.priceTable).toEqual({ version: '2026-12-04.1', date: '2026-12-04' });
    const month = iso(w.clock.now()).slice(0, 7);
    const repo = SpendView.parse(await json(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/spend?period=' + month)));
    expect(repo.byMonth).toEqual({ [month]: 820 });
    expect(Object.values(repo.byDay).reduce((a, b) => a + b, 0)).toBe(820);
    const inst = SpendView.parse(await json(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/spend?scope=installation&period=' + month)));
    expect(inst.scope.kind).toBe('installation');
    expect((await w.call('reader-rae', 'GET', '/api/repos/acme/shop/spend?period=2026')).status).toBe(422);
    expect((await w.call(null, 'GET', '/api/reviews/' + w.reviewId + '/spend')).status).toBe(401);
  });

  it('[AUTHZ-008] pre-capture is off by default; a maintainer turns it on, a writer is refused, and both are audited', async () => {
    expect(await json(await w.call('writer-wes', 'GET', '/api/repos/acme/shop/settings'))).toEqual({ precapture: { enabled: false, changedBy: null, changedAt: null } });
    const refused = await w.call('writer-wes', 'PUT', '/api/repos/acme/shop/settings/precapture', { enabled: true });
    expect(refused.status).toBe(403);
    const on = await w.call('maint-mia', 'PUT', '/api/repos/acme/shop/settings/precapture', { enabled: true });
    expect(on.status).toBe(200);
    expect(await json(on)).toMatchObject({ precapture: { enabled: true, changedBy: 'maint-mia' } });
    const audit = (await auditOf(w)).filter((a) => a.action === 'precapture_setting_changed');
    expect(audit.map((a) => [a.actor.id, a.outcome])).toEqual(
      expect.arrayContaining([
        ['writer-wes', 'denied'],
        ['maint-mia', 'success'],
      ]),
    );
  });

  it('[CLASS-014] memory is created, renewed and removed by maintainers only; a deterministic failure is refused; every action is audited', async () => {
    const { finding } = await withResults(w);
    const create = await w.call('maint-mia', 'POST', '/api/repos/acme/shop/memory', { reviewId: w.reviewId, findingId: finding.id, kind: 'accepted_baseline' });
    expect(create.status).toBe(201);
    const entry = MemoryEntry.parse(await json(create));
    expect(entry).toMatchObject({ createdBy: 'maint-mia', route: finding.route, viewport: finding.viewport });
    expect((await w.call('writer-wes', 'POST', '/api/repos/acme/shop/memory/' + entry.id + '/renew', {})).status).toBe(403);
    expect((await w.call('maint-mia', 'POST', '/api/repos/acme/shop/memory/' + entry.id + '/renew', { days: 90 })).status).toBe(200);
    const listed = await json<{ entries: { id: string; active: boolean }[] }>(await w.call('reader-rae', 'GET', '/api/repos/acme/shop/memory'));
    expect(listed.entries).toEqual([expect.objectContaining({ id: entry.id, active: true })]);
    expect((await w.call('maint-mia', 'DELETE', '/api/repos/acme/shop/memory/' + entry.id)).status).toBe(200);
    // A runtime error is never remembered.
    await w.store.saveFindings(w.reviewId, [
      finding,
      { ...finding, id: 'F-002', category: 'runtime', observation: { ...finding.observation, category: 'runtime', kind: 'introduced_page_error', deterministicFailure: true } },
    ]);
    const refused = await w.call('maint-mia', 'POST', '/api/repos/acme/shop/memory', { reviewId: w.reviewId, findingId: 'F-002', kind: 'accepted_baseline' });
    expect(refused.status).toBe(422);
    expect((await errorOf(refused)).code).toBe('deterministic_failure_not_acceptable');
    const actions = (await auditOf(w)).map((a) => a.action + ':' + a.outcome);
    expect(actions).toEqual(expect.arrayContaining(['memory_entry_created:success', 'memory_entry_renewed:success', 'memory_entry_removed:success', 'memory_entry_refused:denied']));
  });
});

describe('API contract: operations', () => {
  it('[DEPLOYOPS-005, LIFE-009] with the schema one migration behind, API routes and signed webhooks answer 503 while /healthz answers; an unsigned webhook is still 401', async () => {
    await closeWorld(w);
    w = await world({ migrations: [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: 'next', statements: [] }] });
    let webhooks = 0;
    let verifiedCalls = 0;
    // As the Worker's intake does: the signature first, then what the API asks to run once it verified.
    w.host.handleWebhook = async (_raw, headers, opts) => {
      if (headers.get('x-hub-signature-256') !== 'sha256=good') return { status: 401, body: { ok: false, reason: 'signature_mismatch' } };
      verifiedCalls++;
      await opts?.verified?.();
      return { status: 200, body: { ok: true, n: ++webhooks } };
    };
    // LIFE-009, AUDIT-004: a forged delivery is refused for its signature, without learning that a migration is pending.
    const forged = await w.app.request('http://yomorai.test/webhooks/github', { method: 'POST', headers: { 'x-hub-signature-256': 'sha256=00' }, body: '{}' });
    expect(forged.status).toBe(401);
    expect(verifiedCalls).toBe(0);
    const signed = await w.app.request('http://yomorai.test/webhooks/github', { method: 'POST', headers: { 'x-hub-signature-256': 'sha256=good' }, body: '{}' });
    expect(signed.status).toBe(503);
    expect(await errorOf(signed)).toMatchObject({ code: 'schema_out_of_date', retryable: true });
    for (const [user, method, path] of [
      ['maint-mia', 'GET', '/api/me'],
      [null, 'GET', '/api/repos'],
      ['maint-mia', 'GET', '/api/reviews/' + w.reviewId],
      ['maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/approve'],
    ] as const) {
      const res = await w.call(user, method, path, method === 'POST' ? { sha: sha(1) } : undefined);
      expect(res.status, path).toBe(503);
      const error = await errorOf(res);
      expect(error).toMatchObject({ code: 'schema_out_of_date', retryable: true, details: { current: MIGRATIONS.length, expected: MIGRATIONS.length + 1 } });
    }
    expect(webhooks).toBe(0);
    expect(w.coordinator.getReview(w.reviewId)!.state).toBe('pending_approval');
    const health = await w.call(null, 'GET', '/healthz');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, schema: { current: MIGRATIONS.length, expected: MIGRATIONS.length + 1, upToDate: false } });
  });

  it('[LIFE-009] webhooks go to the host with the body exactly as received; a host without intake answers 404', async () => {
    expect((await w.call(null, 'POST', '/webhooks/github', { zen: 'hi' })).status).toBe(404);
    const seen: { body: string; signature: string | null }[] = [];
    w.host.handleWebhook = async (raw, headers) => {
      seen.push({ body: new TextDecoder().decode(raw), signature: headers.get('x-hub-signature-256') });
      return { status: 401, body: { ok: false, reason: 'signature_mismatch' } };
    };
    const res = await w.app.request('http://yomorai.test/webhooks/github', { method: 'POST', headers: { 'x-hub-signature-256': 'sha256=00' }, body: '{ "zen" :  "spaces  kept" }' });
    expect(res.status).toBe(401);
    expect(seen).toEqual([{ body: '{ "zen" :  "spaces  kept" }', signature: 'sha256=00' }]);
  });

  it('[GH-003] an unexpected failure is answered 500 `internal` with no detail, and every response carries the security headers', async () => {
    const logged: unknown[] = [];
    w.host.logger = { ...noopLogger, error: (_event, fields) => void logged.push(fields) };
    w.host.integrations = async () => {
      throw new Error('D1_ERROR: secret-table exploded at /srv/worker.js:42');
    };
    const res = await w.call('maint-mia', 'GET', '/api/repos/acme/shop');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ code: 'internal', message: 'The request could not be completed.', retryable: false });
    expect(text).not.toMatch(/D1_ERROR|worker\.js|stack/);
    expect(JSON.stringify(logged)).toContain('D1_ERROR');

    for (const response of [res, await w.call(null, 'GET', '/healthz'), await w.call(null, 'GET', '/api/me'), await w.call('maint-mia', 'GET', '/nowhere')]) {
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
    // Cross-origin: refused by default, allowed only for a listed origin; a cookie session cannot be driven from another site.
    const preflight = { origin: 'https://evil.example', 'access-control-request-method': 'POST' };
    expect((await w.call(null, 'OPTIONS', '/api/me', undefined, preflight)).status).toBe(403);
    expect((await w.call('maint-mia', 'POST', '/api/reviews/' + w.reviewId + '/approve', { sha: sha(1) }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(w.coordinator.getReview(w.reviewId)!.approval).toBeNull();
    const open = createApi(w.host, { cors: { origins: ['https://dash.example'] } });
    const allowed = await open.request('http://yomorai.test/api/me', { headers: { 'x-test-user': 'maint-mia', origin: 'https://dash.example' } });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://dash.example');
    expect((await open.request('http://yomorai.test/api/me', { method: 'OPTIONS', headers: { origin: 'https://dash.example', 'access-control-request-method': 'GET' } })).status).toBe(204);
  });
});

/** `Server-Timing` of a response as `{ channel: calls }`. */
const timingOf = (res: Response): Record<string, number> => {
  const header = res.headers.get('server-timing') ?? '';
  return Object.fromEntries(
    header
      .split(',')
      .filter((part) => part.trim() !== '')
      .map((part) => {
        const [name, ...params] = part.trim().split(';');
        const desc = params.find((p) => p.startsWith('desc=')) ?? 'desc="0 calls"';
        return [name!, Number(/"(\d+) call/.exec(desc)?.[1] ?? NaN)];
      }),
  );
};

/** Counts the SQL statements the store runs while `run` runs. */
async function statementsDuring(w: World, run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const { all, run: exec, batch } = w.driver;
  w.driver.all = async <T>(sql: string, params?: readonly (string | number | null)[]): Promise<T[]> => (seen.push(sql), all.call(w.driver, sql, params) as Promise<T[]>);
  w.driver.run = async (sql, params) => (seen.push(sql), exec.call(w.driver, sql, params));
  w.driver.batch = async (statements) => (seen.push(...statements.map((s) => s.sql)), batch.call(w.driver, statements));
  try {
    await run();
  } finally {
    Object.assign(w.driver, { all, run: exec, batch });
  }
  return seen;
}

/** `n` pull requests, each with one review that has a stored title and a stored report, newest last. */
async function titledReviews(w: World, n: number, firstPr = 100): Promise<{ ids: string[]; reports: Map<string, ReviewReport> }> {
  const ids: string[] = [];
  const reports = new Map<string, ReviewReport>();
  for (let i = 0; i < n; i++) {
    w.clock.advance(1000);
    const pr = firstPr + i;
    const r = w.coordinator.handlePullRequestEvent({ deliveryId: 'list-' + pr, action: 'opened', pr: snapshot(pr, pr, 1000 + pr, { title: 'Change number ' + pr }) });
    const review = w.coordinator.getReview(r.reviewId!)!;
    const findings = Array.from({ length: (i % 4) + 1 }, (_, k) =>
      sampleFinding({ id: 'F-' + k, classification: k % 2 === 0 ? 'confirmed_regression' : 'intended_change', evidenceCompleteness: (k + 1) / 4 }),
    );
    const report = sampleReport({ reviewId: review.id, target: review.target, findings, conclusion: i % 2 === 0 ? 'failure' : 'success', costUsd: i / 100 });
    await w.store.saveReport(report);
    reports.set(review.id, report);
    ids.push(review.id);
  }
  await w.settled();
  return { ids: ids.reverse(), reports };
}

describe('API contract: bounded reads (DASH-011, STORE-007)', () => {
  it('[DASH-011, STORE-007] 25 reviews are listed with two store reads and no GitHub call, showing what their reports say', async () => {
    const { ids, reports } = await titledReviews(w, 25);
    const lookups: number[] = [];
    const pullRequest = w.host.pullRequest!;
    w.host.pullRequest = async (repository, prNumber) => (lookups.push(prNumber), pullRequest(repository, prNumber));

    // DASH-012: the first request also checks the schema, which is then cached; measure steady-state requests.
    await w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?limit=1');
    let res!: Response;
    const statements = await statementsDuring(w, async () => {
      res = await w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?limit=25');
    });
    expect(res.status).toBe(200);
    const page = await json<Page<ReviewSummary>>(res);
    expect(page.items.map((r) => r.id)).toEqual(ids);
    for (const item of page.items) {
      const s = summarizeReport(reports.get(item.id)!);
      expect(item).toMatchObject({ prTitle: 'Change number ' + item.prNumber, conclusion: s.conclusion, findings: s.findings, evidenceCompleteness: s.evidenceCompleteness, costUsd: s.costUsd });
    }
    const timing = timingOf(res);
    // The schema check is cached: the page of reviews and the summaries of their reports.
    expect(timing.store).toBe(2);
    expect(timing.github).toBe(0);
    expect(lookups).toEqual([]);
    expect(statements.filter((sql) => /\bFROM reports\b/.test(sql) && !/summary/.test(sql))).toEqual([]);

    // The same number of statements for one review as for 25.
    const one = await statementsDuring(w, () => w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?limit=1'));
    expect(statements.length).toBe(one.length);
  });

  it('[DASH-011] reviews stored without a title ask GitHub once per pull request, not once per review', async () => {
    // Three reviews of pull request 7 (no title kept, as before this release) and one of pull request 8.
    for (const head of [2, 3]) {
      w.clock.advance(1000);
      w.coordinator.handlePullRequestEvent({ deliveryId: 'u-' + head, action: 'synchronize', pr: snapshot(7, head, 10 + head) });
    }
    w.clock.advance(1000);
    w.coordinator.handlePullRequestEvent({ deliveryId: 'u-8', action: 'opened', pr: snapshot(8, 1, 20) });
    await w.settled();
    const lookups: number[] = [];
    const pullRequest = w.host.pullRequest!;
    w.host.pullRequest = async (repository, prNumber) => (lookups.push(prNumber), pullRequest(repository, prNumber));
    // A fresh API: nothing cached from an earlier request.
    const api = createApi(w.host);
    const res = await api.request('http://yomorai.test/api/repos/acme/shop/reviews', { headers: { 'x-test-user': 'maint-mia' } });
    const page = await json<Page<ReviewSummary>>(res);
    expect(page.items).toHaveLength(4);
    expect(page.items.every((r) => r.prTitle === 'Round the primary button')).toBe(true);
    expect(lookups.sort()).toEqual([7, 8]);
    expect(timingOf(res).github).toBe(2);
  });

  it('[DASH-011] a title read from GitHub is kept on the reviews of its pull request, so the next request asks GitHub nothing; one request asks for at most ten', async () => {
    // Twelve pull requests whose reviews were stored without a title (before this release), plus pull request 7's.
    for (let pr = 20; pr < 32; pr++) {
      w.clock.advance(1000);
      w.coordinator.handlePullRequestEvent({ deliveryId: 'old-' + pr, action: 'opened', pr: snapshot(pr, 1, 100 + pr) });
    }
    await w.settled();
    const lookups: number[] = [];
    const pullRequest = w.host.pullRequest!;
    w.host.pullRequest = async (repository, prNumber) => (lookups.push(prNumber), pullRequest(repository, prNumber));
    const list = async () => {
      // A fresh API each time: no title is remembered between requests except in the store.
      const res = await createApi(w.host).request('http://yomorai.test/api/repos/acme/shop/reviews?limit=50', { headers: { 'x-test-user': 'maint-mia' } });
      await w.settled();
      return { res, page: await json<Page<ReviewSummary>>(res) };
    };
    const first = await list();
    expect(first.page.items).toHaveLength(13);
    expect(new Set(lookups).size).toBe(lookups.length);
    expect(lookups).toHaveLength(10);
    expect(timingOf(first.res).github).toBe(10);
    // Rows beyond the cap show no title yet.
    expect(first.page.items.filter((r) => r.prTitle === null)).toHaveLength(3);
    const stored = (await w.store.listReviews({ repository: 'acme/shop', limit: 50 })).items;
    expect(stored.filter((r) => lookups.includes(r.target.prNumber)).every((r) => r.prTitle === 'Round the primary button')).toBe(true);

    lookups.length = 0;
    const second = await list();
    expect(lookups).toHaveLength(3);
    expect(second.page.items.every((r) => r.prTitle === 'Round the primary button')).toBe(true);

    lookups.length = 0;
    const third = await list();
    expect(lookups).toEqual([]);
    expect(timingOf(third.res).github).toBe(0);
    expect(third.page.items.every((r) => r.prTitle === 'Round the primary button')).toBe(true);
  });

  it('[STORE-007, DASH-011] a report stored before summaries were kept is listed with the same values, and its summary is stored by that read', async () => {
    const { finding } = await withResults(w);
    await w.driver.run('UPDATE reports SET summary = NULL');
    const res = await w.call('maint-mia', 'GET', '/api/repos/acme/shop/reviews?pr=7');
    const [item] = (await json<Page<ReviewSummary>>(res)).items;
    expect(item).toMatchObject({
      conclusion: 'neutral',
      findings: { intended_change: 0, confirmed_regression: 0, unintended_change: 1, environmental_difference: 0, inconclusive: 0 },
      evidenceCompleteness: finding.evidenceCompleteness,
      costUsd: 0.12,
    });
    const [row] = await w.driver.all<{ summary: string | null }>('SELECT summary FROM reports WHERE review_id = ?', [w.reviewId]);
    expect(JSON.parse(row!.summary!).summary).toEqual(summarizeReport((await w.store.getReport(w.reviewId))!));
    // The review page and the list agree.
    const detail = await json<ReviewDetail>(await w.call('maint-mia', 'GET', '/api/reviews/' + w.reviewId));
    expect(detail.summary).toEqual(item);
  });

  it('[DASH-011] /api/repos and /api/me read repositories six at a time, in the order the host lists them, and ask GitHub nothing for titled reviews', async () => {
    const names = Array.from({ length: 14 }, (_, i) => 'acme/r' + String(i).padStart(2, '0'));
    for (const [i, name] of names.entries()) {
      if (i % 2 === 1) continue;
      const r = await w.host.coordinator(name).requestReview({ pr: snapshot(i + 1, i + 1, 1, { title: 'Title ' + i }), actor: 'dev-ada', permission: 'write', trigger: 'api' });
      expect(r.ok).toBe(true);
    }
    await w.settled();
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    w.host.repositories = async () => names;
    w.host.permissionFor = async (_identity, repository) => {
      asked.push(repository);
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return repository.endsWith('13') ? 'none' : 'read';
    };
    const lookups: number[] = [];
    w.host.pullRequest = async () => (lookups.push(0), null);

    const res = await w.call('reader-rae', 'GET', '/api/repos');
    const repos = await json<RepositorySummary[]>(res);
    expect(repos.map((r) => r.repository)).toEqual(names.slice(0, 13));
    expect(repos.filter((r) => r.lastReview !== null).map((r) => r.lastReview!.prTitle)).toEqual(['Title 0', 'Title 2', 'Title 4', 'Title 6', 'Title 8', 'Title 10', 'Title 12']);
    expect(asked.sort()).toEqual([...names].sort());
    expect(most).toBe(6);
    expect(lookups).toEqual([]);
    const timing = timingOf(res);
    expect(timing.github).toBe(0);
    expect(timing.permission).toBe(names.length + 1);

    inFlight = 0;
    most = 0;
    const me = await json<MeResponse>(await w.call('reader-rae', 'GET', '/api/me'));
    expect(me.repositories.map((r) => r.repository)).toEqual(names.slice(0, 13));
    expect(most).toBe(6);
  });

  it('[DASH-011] Server-Timing names channels and counts only: no repository, user or value', async () => {
    await withResults(w);
    for (const path of ['/api/me', '/api/repos', '/api/repos/acme/shop/reviews', '/api/reviews/' + w.reviewId]) {
      const res = await w.call('maint-mia', 'GET', path);
      const header = res.headers.get('server-timing') ?? '';
      expect(header).toMatch(/^store;desc="\d+ calls?";dur=[\d.]+(, [a-z]+;desc="\d+ calls?";dur=[\d.]+)*$/);
      for (const secret of ['acme', 'shop', 'maint-mia', w.reviewId]) expect(header).not.toContain(secret);
    }
    expect((await w.call(null, 'GET', '/healthz')).headers.get('server-timing')).toBeNull();
  });
});

/** Counts calls to each method of an object, passing them through. */
function counted<T extends object>(target: T): { proxy: T; calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const proxy = new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls[String(key)] = (calls[String(key)] ?? 0) + 1;
        return (value as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
  return { proxy, calls };
}

/** An R2 look-alike that keeps the SHA-256 given at upload, as R2 does, and counts metadata requests and downloads. */
function countingBucket() {
  const objects = new Map<string, { bytes: Uint8Array; checksum: string | null }>();
  const calls = { head: 0, get: 0 };
  const bucket: R2BucketLike = {
    head: async (key) => {
      calls.head++;
      const o = objects.get(key);
      return o ? { size: o.bytes.byteLength, checksums: o.checksum ? { sha256: new Uint8Array(o.checksum.match(/../g)!.map((b) => parseInt(b, 16))).buffer as ArrayBuffer } : {} } : null;
    },
    get: async (key) => {
      calls.get++;
      const o = objects.get(key);
      return o ? { arrayBuffer: async () => o.bytes.slice().buffer as ArrayBuffer } : null;
    },
    put: async (key, value, options) => {
      if (objects.has(key)) return null;
      objects.set(key, { bytes: new Uint8Array(value as ArrayBuffer).slice(), checksum: options?.sha256 ?? null });
      return {};
    },
    delete: async (keys) => void (typeof keys === 'string' ? [keys] : keys).forEach((k) => objects.delete(k)),
  };
  return { bucket, objects, calls };
}

describe('API contract: bounded work per request', () => {
  it('[STORE-008] listing N evidence items asks R2 for N heads and downloads nothing; the content is still read and verified', async () => {
    const r2 = countingBucket();
    const blobs = new R2BlobStore(r2.bucket);
    const app = createApi({ ...w.host, blobs });
    const get = (path: string) => app.request('http://yomorai.test' + path, { headers: { 'x-test-user': 'reader-rae' } });
    const review = w.coordinator.getReview(w.reviewId)!;
    const meta = { repository: REPO, prNumber: 7, commitSha: review.target.headSha };
    const N = 7;
    const shas: string[] = [];
    for (let i = 0; i < N; i++) {
      const stored = await putVerified(blobs, bytesOf('screenshot ' + i), 'image/png');
      shas.push(stored.sha256);
      await w.store.putEvidence(sampleEvidence({ id: 'ev-r2-' + i, reviewId: review.id, sha256: stored.sha256, bytes: stored.bytes, metadata: meta }));
    }
    r2.calls.head = 0;
    const listed = await json<EvidenceView[]>(await get('/api/reviews/' + w.reviewId + '/evidence'));
    expect(listed.map((e) => e.status)).toEqual(Array(N).fill('verified'));
    expect(r2.calls).toEqual({ head: N, get: 0 });
    expect((await json<EvidenceView>(await get('/api/evidence/ev-r2-0'))).status).toBe('verified');
    expect(r2.calls).toEqual({ head: N + 1, get: 0 });

    // Serving the bytes reads them and checks their hash.
    const content = await get('/api/evidence/ev-r2-0/content');
    expect(content.status).toBe(200);
    expect(r2.calls.get).toBe(1);

    // Someone replaces an object in the bucket: the listing and the content both report it.
    r2.objects.set('evidence/sha256/' + shas[1], { bytes: bytesOf('replaced'), checksum: null });
    const after = await json<EvidenceView[]>(await get('/api/reviews/' + w.reviewId + '/evidence'));
    expect(after.find((e) => e.id === 'ev-r2-1')!.status).toBe('integrity_failed');
    const refused = await get('/api/evidence/ev-r2-1/content');
    expect(refused.status).toBe(409);
    expect((await errorOf(refused)).code).toBe('evidence_integrity_failed');
    r2.objects.delete('evidence/sha256/' + shas[2]);
    expect((await json<EvidenceView>(await get('/api/evidence/ev-r2-2'))).status).toBe('missing');
  });

  it('[DASH-012] the schema version is read until it is found current, then not again by the same API', async () => {
    const { proxy, calls } = counted(w.store);
    const app = createApi({ ...w.host, store: proxy });
    for (let i = 0; i < 4; i++) expect((await app.request('http://yomorai.test/api/me', { headers: { 'x-test-user': 'maint-mia' } })).status).toBe(200);
    expect(calls.schemaStatus).toBe(1);
  });

  it('[DASH-012] an API token records its last use at most once an hour, through waitUntil where there is one', async () => {
    const { secret, token } = await json<CreateTokenResponse>(await w.call('maint-mia', 'POST', '/api/repos/acme/shop/tokens', { name: 'ci', scopes: ['read'] }));
    const { proxy, calls } = counted(w.store);
    const app = createApi({ ...w.host, store: proxy });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {}, props: {} };
    const use = async () => {
      expect((await app.request('http://yomorai.test/api/me', { headers: { authorization: 'Bearer ' + secret } }, {}, ctx)).status).toBe(200);
      await Promise.all(pending);
    };
    const lastUsed = async () => (await w.store.listApiTokens(REPO)).find((t) => t.id === token.id)!.lastUsedAt;

    await use();
    expect(calls.touchApiToken).toBe(1);
    expect(pending).toHaveLength(1);
    const first = await lastUsed();
    expect(first).toBe(iso(w.clock.now()));
    for (let i = 0; i < 5; i++) {
      w.clock.advance(10 * 60_000);
      await use();
    }
    expect(calls.touchApiToken).toBe(1);
    expect(await lastUsed()).toBe(first);
    w.clock.advance(10 * 60_000);
    await use();
    expect(calls.touchApiToken).toBe(2);
    expect(await lastUsed()).toBe(iso(w.clock.now()));
  });

  it("[DASH-012] the usage view reads its reviews' pull-request numbers in one query, not one per review", async () => {
    const month = monthKey(w.clock.now());
    const ids = Array.from({ length: 12 }, (_, i) => 'rev-usage-' + i);
    for (const [i, id] of ids.entries()) {
      await w.store.saveReview({ ...w.coordinator.getReview(w.reviewId)!, id, target: { ...w.coordinator.getReview(w.reviewId)!.target, prNumber: 100 + i } });
      await w.store.appendUsage([sampleUsage({ id: 'u-' + id, reviewId: id, at: iso(w.clock.now()), costUsd: 0.01 })], REPO);
    }
    await w.store.appendUsage([sampleUsage({ id: 'u-gone', reviewId: 'rev-gone', at: iso(w.clock.now()), costUsd: 0.01 })], REPO);
    const { proxy, calls } = counted(w.store);
    const app = createApi({ ...w.host, store: proxy });
    const usage = await json<UsageResponse>(await app.request('http://yomorai.test/api/repos/acme/shop/usage?month=' + month, { headers: { 'x-test-user': 'maint-mia' } }));
    const byId = new Map(usage.byReview.map((r) => [r.reviewId, r.prNumber]));
    expect(ids.map((id) => byId.get(id))).toEqual(ids.map((_, i) => 100 + i));
    expect(byId.get('rev-gone')).toBeNull();
    expect(calls.getReview ?? 0).toBe(0);
    expect(calls.reviewPrNumbers).toBe(1);
  });
});

describe('local server', () => {
  it('[CLI-003] serves the same API on the loopback interface and refuses requests without its token', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'yomorai-static-'));
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>dashboard</title>');
    const engine = await createLocalEngine({
      repository: REPO,
      config: config(),
      configVersion: 'cfg-1',
      actor: 'local:tester',
      browser: {
        name: 'unused',
        execute: async () => {
          throw new Error('no browser in this test');
        },
        close: async () => {},
      },
    });
    const server = await startLocalServer({ engine, port: 0, staticDir, actor: 'local:tester' });
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(server.token.length).toBeGreaterThanOrEqual(32);
      const get = (path: string, token?: string) => fetch(server.url + path, { redirect: 'manual', headers: token ? { authorization: 'Bearer ' + token } : {} });
      expect((await get('/api/me')).status).toBe(401);
      expect((await get('/api/me', 'wrong-token')).status).toBe(401);
      expect((await get('/healthz')).status).toBe(200);
      const me = await json<MeResponse>(await get('/api/me', server.token));
      expect(me).toEqual({ user: { login: 'local:tester', avatarUrl: null }, via: 'local', repositories: [{ repository: REPO, permission: 'admin', canApprove: true }] });
      expect(await json(await get('/api/repos/acme/shop/reviews', server.token))).toEqual({ items: [], nextCursor: null });
      // DEPLOY-008: the local server is not a hosted deployment; a static preview without buildIdPath is only warned about locally.
      const blind = sampleConfig();
      blind.environments.preview.discovery = [{ type: 'static', url: 'https://preview.example.com' }];
      const validated = await fetch(server.url + '/api/repos/acme/shop/config/validate', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json' },
        body: JSON.stringify({ config: blind }),
      });
      expect(await json(validated)).toEqual({ ok: true });
      expect((await get('/api/repos/acme/other', server.token)).status).toBe(404);
      expect((await get('/webhooks/github', server.token)).status).toBe(404);
      // The dashboard shell is static and holds no data; unknown paths fall back to it, files outside the folder do not exist.
      expect(await (await get('/')).text()).toContain('dashboard');
      expect(await (await get('/reviews/rev_1')).text()).toContain('dashboard');
      expect((await get('/missing.js')).status).toBe(404);
      expect((await get('/..%2f..%2fetc%2fpasswd')).status).toBe(404);
      const signIn = await get('/?token=' + server.token);
      expect(signIn.status).toBe(302);
      expect(signIn.headers.get('set-cookie')).toContain('HttpOnly');
      expect((await get('/?token=nope')).status).toBe(401);
      const start = await fetch(server.url + '/api/repos/acme/shop/reviews', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json' },
        body: JSON.stringify({ prNumber: 3 }),
      });
      expect(start.status).toBe(422);
    } finally {
      await server.close();
      await engine.close();
      rmSync(staticDir, { recursive: true, force: true });
    }
  });
});
