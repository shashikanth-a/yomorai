/**
 * The Worker's own logic, exercised without the Cloudflare runtime: the
 * webhook handler, the repository agent's core, the ledger's core and the
 * review run are built over look-alikes of the bindings (D1 on node:sqlite,
 * an R2-like bucket in memory, a map as Durable Object storage, FakeGitHub
 * and a scripted browser).
 *
 * Not covered here, because it only exists inside workerd: the `RepoAgent`,
 * `LedgerObject`, `ReviewWorkflow` and `PerfRunner` classes themselves (thin
 * shells over what is tested), Durable Object RPC, the Workflows step
 * runtime and its retries, WebSocket broadcast, Browser Run, the container,
 * the static assets binding and the cron trigger.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock, monthKey, SequentialIds, type BlobStore, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import { encodePng } from '@yomorai/analysis-visual';
import { createApi } from '@yomorai/api';
import { chooseDerived, sureDerived, type LedgerPort } from '@yomorai/engine';
import { FakeGitHub } from '@yomorai/github';
import { CHECK_NAME, runActionIdentifier, runAgainAction } from '@yomorai/reporting';
import { MAX_CALL_MS, STAGES, YomoraiError, type AuditRecord, type DomNode, type Review, type ReviewEvent, type StartReviewResponse, type TestCandidate } from '@yomorai/schemas';
import { signWebhookBody } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike, type D1ResultLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import { R2BlobStore, type R2BucketLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { memoryKv, sqlKv, type SqlStorageLike } from '../../apps/worker/src/kv.ts';
import { LedgerCore } from '../../apps/worker/src/ledger-core.ts';
import { RepoCore, type RepoSetup } from '../../apps/worker/src/repo-core.ts';
import {
  collectSourceFiles,
  loadPrepared,
  permanentlyFailing,
  plannedScenarios,
  prepareReview,
  probeDeadline,
  probeDeployments,
  readinessDeadlineOf,
  runPrepared,
  runPreparedBatch,
  runPreparedUntil,
  type EnginePorts,
} from '../../apps/worker/src/review-run.ts';
import { BATCH_SIZE, chunk, runReviewSteps, STAGE_MODEL_DEADLINE_MS, STAGE_STEPS, STEP_TIMEOUT, type ReviewSteps, type StepRuntime } from '../../apps/worker/src/review-steps.ts';
import { BrowserSlots, browserLimitOf, launchIntervalOf } from '../../apps/worker/src/browser-slots.ts';
import { openSession, sealSession } from '../../apps/worker/src/session.ts';
import { handleWebhook, type WebhookContext, type WebhookResponse } from '../../apps/worker/src/webhook.ts';
import { createWorkerHost, hostsByOrigin, requestScoped } from '../../apps/worker/src/host.ts';
import { checkKind, dashboardUrlOf } from '../../apps/worker/src/checks.ts';
import type { Sessions } from '../../apps/worker/src/session.ts';
import { parseSelfTestRequest, parseUnifiedDiff, SELFTEST_OWNER, selfTestReviewStatus, SelfTestError, startSelfTestReview, type SelfTestDeps } from '../../apps/worker/src/selftest-review.ts';
import type { StartOptions } from '../../apps/worker/src/repo-core.ts';
import { sha } from '../../packages/core/src/testing.ts';

const REPO = 'acme/shop';
const SECRET = 'webhook-secret-for-tests';
const INSTALLATION = 42;
const CONFIG = [
  'version: 1',
  'environments:',
  '  production:',
  '    origins: ["https://app.example.com"]',
  '    discovery: [{ type: static, url: "https://app.example.com" }]',
  '  preview:',
  '    origins: ["https://preview.example.com"]',
  '    discovery: [{ type: static, url: "https://preview.example.com" }]',
  '    readiness: { buildIdPath: /build-id, timeoutSeconds: 5 }',
  'routes: { discover: [], include: [{ path: /, critical: true }] }',
  'scenarios: [{ id: home, route: /, steps: [{ action: navigate, path: / }] }]',
  'defaultViewports: [desktop-1440]',
  '',
].join('\n');

/* ------------------------------------------------- binding look-alikes */

/** D1 on node:sqlite: no interactive transactions, only `batch` is atomic. */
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

function fakeR2(objects = new Map<string, Uint8Array>()): R2BucketLike & { objects: Map<string, Uint8Array> } {
  return {
    objects,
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

/** Enough of a scripted browser for the engine: every step succeeds and nothing differs between environments. */
function scriptedBrowser(onExecute: (request: ExecutionRequest) => Promise<void> = async () => {}): BrowserProvider & { executions: ExecutionRequest[]; closed: number } {
  const executions: ExecutionRequest[] = [];
  const provider = {
    name: 'scripted',
    executions,
    closed: 0,
    async execute(request: ExecutionRequest): Promise<ExecutionResult> {
      executions.push(request);
      await onExecute(request);
      const at = '2026-11-30T10:00:00.000Z';
      const steps = request.scenario.steps.map((step, index) => ({ index, action: step.action, outcome: 'succeeded' as const, url: request.baseUrl, dialogOpen: false, durationMs: 5 }));
      return {
        executionId: request.executionId,
        environment: request.environment,
        scenarioId: request.scenario.id,
        browserProvider: 'scripted',
        browserVersion: '1.0',
        startedAt: at,
        endedAt: at,
        steps: { steps, completed: true, stoppedBefore: null },
        checkpoints: [
          {
            name: 'final',
            afterStep: steps.length - 1,
            screenshot: null,
            dom: { url: request.baseUrl, title: 'Shop', viewport: { width: 1440, height: 900 }, document: { width: 1440, height: 900 }, nodes: [], truncated: false },
            axTree: { nodes: [] },
            focusOrder: null,
            axe: null,
            missing: [{ kind: 'screenshot' as const, reason: 'the scripted browser takes no screenshots' }],
          },
        ],
        runtime: [],
        resources: { entries: [] },
        blocked: [],
        firstGuardedStep: null,
        authChallenge: null,
        browserSeconds: 2,
      };
    },
    async close() {
      provider.closed++;
    },
  };
  return provider;
}

/* --------------------------------------------------------------- world */

interface World {
  db: DatabaseSync;
  store: SqlMetadataStore;
  bucket: ReturnType<typeof fakeR2>;
  evidence: BlobStore;
  inputs: BlobStore;
  github: FakeGitHub;
  clock: ManualClock;
  /** Durable Object storage of the repository agent and of the ledger. It outlives the objects. */
  agentDisk: Map<string, string>;
  ledgerDisk: Map<string, string>;
  agent: RepoCore;
  ledger: LedgerCore;
  workflows: string[];
  broadcasts: ReviewEvent[];
  /** Drop the in-memory agent and ledger and build new ones from what is on their disks. */
  evict(): void;
  ctx: WebhookContext;
  deliver(event: string, payload: unknown, opts?: { delivery?: string; signature?: string }): Promise<WebhookResponse>;
  audit(): Promise<AuditRecord[]>;
  ports(over?: Partial<EnginePorts>): EnginePorts;
}

let seq = 0;
async function world(): Promise<World> {
  const db = new DatabaseSync(':memory:');
  const clock = new ManualClock();
  const store = new SqlMetadataStore(d1Driver(fakeD1(db)), { clock });
  await store.migrate();
  const bucket = fakeR2();
  const github = new FakeGitHub().setRepository(REPO, { isOrgRepo: true, defaultBranch: 'main' });
  github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG });
  for (const [user, permission] of [
    ['maint-mia', 'maintain'],
    ['triage-tom', 'triage'],
    ['dev-ada', 'write'],
  ] as const)
    github.setPermission(REPO, user, permission);
  const ids = new SequentialIds();
  const agentDisk = new Map<string, string>();
  const ledgerDisk = new Map<string, string>();
  const workflows: string[] = [];
  const broadcasts: ReviewEvent[] = [];
  const build = () =>
    new RepoCore({
      kv: memoryKv(agentDisk),
      store,
      clock,
      ids,
      logger: noopLogger,
      startWorkflow: async (review) => void workflows.push(review.id),
      broadcast: (event) => void broadcasts.push(event),
    });
  const w: World = {
    db,
    store,
    bucket,
    github,
    clock,
    agentDisk,
    ledgerDisk,
    workflows,
    broadcasts,
    evidence: new R2BlobStore(bucket),
    inputs: new R2BlobStore(bucket, 'review-inputs/sha256/'),
    agent: build(),
    ledger: new LedgerCore(memoryKv(ledgerDisk)),
    evict() {
      w.agent = build();
      w.ledger = new LedgerCore(memoryKv(ledgerDisk));
    },
    ctx: {
      secret: SECRET,
      store,
      clock,
      logger: noopLogger,
      dashboardUrl: 'https://yomorai.example.com',
      githubFor: () => github,
      // Looked up on every call, as a Durable Object stub would be: an evicted object is simply built again.
      agent: () => ({
        configure: (setup) => w.agent.configure(setup),
        getReview: (id) => w.agent.getReview(id),
        listReviews: (pr) => w.agent.listReviews(pr),
        currentReview: (pr) => w.agent.currentReview(pr),
        getPr: (pr) => w.agent.getPr(pr),
        minApproverPermission: () => w.agent.minApproverPermission(),
        handlePullRequestEvent: (event) => w.agent.handlePullRequestEvent(event),
        approve: (input) => w.agent.approve(input),
        revoke: (input) => w.agent.revoke(input),
        cancel: (input) => w.agent.cancel(input),
        requestReview: (input) => w.agent.requestReview(input),
        resumeFromHumanAuth: (id, actor) => w.agent.resumeFromHumanAuth(id, actor),
        startExecution: (id) => w.agent.startExecution(id),
      }),
    },
    async deliver(event, payload, opts = {}) {
      const body = JSON.stringify(payload);
      const headers = new Headers({
        'x-github-event': event,
        'x-github-delivery': opts.delivery ?? 'delivery-' + ++seq,
        'x-hub-signature-256': opts.signature ?? (await signWebhookBody(SECRET, body)),
      });
      return handleWebhook(w.ctx, new TextEncoder().encode(body), headers);
    },
    audit: () => store.listAudit({ limit: 500 }),
    ports(over = {}) {
      const ledger: LedgerPort = {
        reserve: async (input) => w.ledger.reserve(input),
        settle: async (opId, usd) => w.ledger.settle(opId, usd),
        releaseAll: async (id) => void w.ledger.releaseAll(id),
      };
      return {
        store,
        blobs: w.evidence,
        secrets: { get: async () => null },
        github,
        browser: scriptedBrowser(),
        performance: null,
        // The agent is looked up per call for the same reason as above.
        coordinator: {
          checkpoint: (id) => w.agent.checkpoint(id),
          stageStarted: (id, stage) => w.agent.stageStarted(id, stage),
          stageFinished: (id, stage, outcome) => w.agent.stageFinished(id, stage, outcome),
          fail: (id, failure) => w.agent.fail(id, failure),
          cancel: (input) => w.agent.cancel(input),
          authorizePublication: (id) => w.agent.authorizePublication(id),
          complete: (id, o) => w.agent.complete(id, o),
          setPartial: (id) => w.agent.setPartial(id),
          awaitHumanAuth: (id) => w.agent.awaitHumanAuth(id),
          resumeFromHumanAuth: (id, actor) => w.agent.resumeFromHumanAuth(id, actor),
        },
        ledger,
        clock,
        ids,
        logger: noopLogger,
        fetch: (async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === '/build-id') return new Response(url.hostname.startsWith('preview') ? currentPreviewBuild : sha(0));
          return new Response('<html><title>Shop</title></html>', { headers: { 'content-type': 'text/html' } });
        }) as typeof fetch,
        installationId: String(INSTALLATION),
        secretValues: [],
        settings: {},
        dashboardUrl: 'https://yomorai.example.com',
        models: { visual: null, reasoning: null },
        sleep: async () => {},
        ...over,
      };
    },
  };
  return w;
}

/** What the preview deployment says it was built from. */
let currentPreviewBuild = sha(1);

const repository = { full_name: REPO, id: 1 };
const installation = { id: INSTALLATION };
let updated = Date.UTC(2026, 10, 30, 10, 0, 0);
const prPayload = (action: string, headN: number, over: Record<string, unknown> = {}) => ({
  action,
  installation,
  repository,
  sender: { login: 'dev-ada' },
  pull_request: {
    number: 7,
    state: action === 'closed' ? 'closed' : 'open',
    draft: false,
    updated_at: new Date((updated += 1000)).toISOString(),
    user: { login: 'dev-ada' },
    labels: [],
    head: { sha: sha(headN), repo: { id: 1, full_name: REPO } },
    base: { sha: sha(0), ref: 'main', repo: { id: 1, full_name: REPO } },
    ...over,
  },
});
const commentPayload = (actor: string, body: string) => ({
  action: 'created',
  installation,
  repository,
  sender: { login: actor, type: 'User' },
  issue: { number: 7, pull_request: {} },
  comment: { id: ++seq, body, user: { login: actor, type: 'User' } },
});

async function opened(w: World, headN = 1): Promise<Review> {
  w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(headN), baseSha: sha(0), title: 'Round the primary button', author: 'dev-ada', updatedAtMs: updated + 500 });
  const res = await w.deliver('pull_request', prPayload(headN === 1 ? 'opened' : 'synchronize', headN));
  expect(res.status).toBe(200);
  return (await w.agent.getReview(res.body.reviewId!))!;
}

const checksOn = (w: World, headSha: string) => w.github.checkRuns.filter((c) => c.headSha === headSha && c.name === CHECK_NAME);

let w: World;
beforeEach(async () => {
  currentPreviewBuild = sha(1);
  w = await world();
});
afterEach(() => {
  w.db.close();
});

/* --------------------------------------------------------------- tests */

describe('worker: model call bounds', () => {
  it('[MODEL-016] a stage step stops its model calls with 5 minutes of the step left, and two worst-case calls fit before that', () => {
    const step = Number(/^(\d+) minutes$/.exec(STEP_TIMEOUT)![1]) * 60_000;
    expect(STAGE_MODEL_DEADLINE_MS + 5 * 60_000).toBeLessThanOrEqual(step);
    expect(STAGE_MODEL_DEADLINE_MS).toBeGreaterThanOrEqual(2 * MAX_CALL_MS);
  });
});

describe('worker: webhook intake', () => {
  it('[LIFE-009, AUDIT-004] a forged delivery is answered 401, changes nothing and leaves no audit record', async () => {
    const before = new Map(w.agentDisk);
    for (const signature of ['sha256=' + '0'.repeat(64), 'sha256=nonsense', '']) {
      const res = await w.deliver('pull_request', prPayload('opened', 1), { delivery: 'forged-1', signature });
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ ok: false, code: 'not_authorized' });
    }
    expect(w.agentDisk).toEqual(before);
    expect(await w.agent.listReviews()).toEqual([]);
    expect(w.github.calls).toEqual([]);
    expect(w.workflows).toEqual([]);
    expect(await w.audit()).toEqual([]);
    // A body signed with the right secret but altered afterwards is forged too.
    const body = JSON.stringify(prPayload('opened', 1));
    const altered = await handleWebhook(
      w.ctx,
      new TextEncoder().encode(body.replace('"opened"', '"reopened"')),
      new Headers({ 'x-github-event': 'pull_request', 'x-github-delivery': 'forged-2', 'x-hub-signature-256': await signWebhookBody(SECRET, body) }),
    );
    expect(altered.status).toBe(401);
    expect(await w.agent.listReviews()).toEqual([]);
  });

  it('[AUTHZ-001] a new pull request gets a review that waits, and an action_required check naming the commit', async () => {
    const review = await opened(w);
    expect(review).toMatchObject({ state: 'pending_approval', approval: null, target: { repository: REPO, prNumber: 7, headSha: sha(1) }, trigger: 'pull_request' });
    expect(w.workflows).toEqual([]);
    const checks = checksOn(w, sha(1));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: 'completed', conclusion: 'action_required', externalId: 'yomorai:' + review.id });
    expect(checks[0]!.summary).toContain('/yomorai approve ' + sha(1).slice(0, 7));
    expect(checks[0]!.summary).toContain(sha(1));
    expect(checks[0]!.actions).toEqual([expect.objectContaining({ identifier: ('approve:' + sha(1)).slice(0, 20) })]);
    // The configuration came from the default branch and is what the dashboard would show.
    expect(await w.store.getConfig(REPO)).toMatchObject({ author: 'default-branch' });
    expect(await w.store.getReview(review.id)).toEqual(review);
    expect(w.agent.outboxSize()).toBe(0);
  });

  it('[GH-001] the pending check is on the reviewed SHA and no completed result exists before approval', async () => {
    await opened(w);
    expect(w.github.checkRuns.every((c) => c.headSha === sha(1))).toBe(true);
    expect(w.github.checkRuns.flatMap((c) => c.history.map((h) => h.conclusion))).toEqual(['action_required']);
    // GH-006: the only comment says the review waits; it carries no result.
    const comments = w.github.commentsOn(REPO, 7);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain('Waiting for approval');
    expect(comments[0]!.body).not.toContain('### Findings');
  });

  it('[LIFE-004] a duplicate delivery creates one review and one check, and an older event starts nothing', async () => {
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0) });
    const payload = prPayload('opened', 1);
    const first = await w.deliver('pull_request', payload, { delivery: 'same-id' });
    const second = await w.deliver('pull_request', payload, { delivery: 'same-id' });
    expect(first.body).toMatchObject({ ok: true, outcome: 'created' });
    expect(second.body).toMatchObject({ ok: true, outcome: 'duplicate', reviewId: null });
    // The same event redelivered under a new id finds the existing review of that commit.
    expect((await w.deliver('pull_request', payload)).body).toMatchObject({ outcome: 'existing', reviewId: first.body.reviewId });
    expect(await w.agent.listReviews()).toHaveLength(1);
    expect(checksOn(w, sha(1))).toHaveLength(1);
    expect(checksOn(w, sha(1))[0]!.history).toHaveLength(1);

    const stale = prPayload('synchronize', 5);
    (stale.pull_request as { updated_at: string }).updated_at = new Date(Date.UTC(2026, 10, 30, 9, 0, 0)).toISOString();
    expect((await w.deliver('pull_request', stale)).body).toMatchObject({ outcome: 'stale' });
    expect((await w.agent.listReviews()).map((r) => r.target.headSha)).toEqual([sha(1)]);
  });

  it('[LIFE-010, GH-010] with path triggers the changed paths are fetched, and a pull request that touches none of them gets no review, only the neutral not-reviewed check', async () => {
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'triggers: { paths: ["apps/web/**"] }\n' });
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), files: [{ path: 'docs/readme.md', status: 'modified', additions: 1, deletions: 0 }] });
    expect((await w.deliver('pull_request', prPayload('opened', 1))).body).toMatchObject({ outcome: 'not_triggered', reviewId: null });
    expect(w.github.calls).toContain('listChangedFiles');
    // GH-010: no review, only the neutral check of the commit with its Run review button.
    expect(w.github.checkRuns).toEqual([expect.objectContaining({ externalId: 'yomorai:not-reviewed:7', conclusion: 'neutral', headSha: sha(1) })]);
    expect(w.github.checkRuns[0]!.summary).toContain('changes none of the paths');
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(2), baseSha: sha(0), files: [{ path: 'apps/web/src/App.tsx', status: 'modified', additions: 1, deletions: 0 }] });
    expect((await w.deliver('pull_request', prPayload('synchronize', 2))).body).toMatchObject({ outcome: 'created' });
  });
});

describe('worker: approval', () => {
  it('[AUTHZ-004, AUDIT-007] /yomorai approve by a user with too little permission is denied, audited only for a collaborator; nothing starts', async () => {
    const review = await opened(w);
    const res = await w.deliver('issue_comment', commentPayload('triage-tom', '/yomorai approve ' + sha(1)));
    expect(res.body).toMatchObject({ ok: true, outcome: 'denied', reason: 'insufficient_permission' });
    expect(w.github.calls).toContain('getPermission');
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(w.workflows).toEqual([]);
    // AUDIT-007: triage is below write; the refusal is answered, not audited. A collaborator's is.
    expect((await w.audit()).filter((r) => r.action === 'approval_denied')).toEqual([]);
    expect((await w.deliver('issue_comment', commentPayload('dev-ada', '/yomorai approve ' + sha(1)))).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect((await w.audit()).find((r) => r.action === 'approval_denied')).toMatchObject({
      actor: { type: 'user', id: 'dev-ada' },
      outcome: 'denied',
      reason: 'insufficient_permission',
      target: { repository: REPO, prNumber: 7, sha: sha(1) },
    });
    // The author cannot approve their own pull request, whatever their permission.
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    expect((await w.deliver('issue_comment', commentPayload('dev-ada', '/yomorai approve ' + sha(1)))).body).toMatchObject({ outcome: 'denied', reason: 'self_approval_not_allowed' });
    // A wrong commit is refused with both SHAs named to the commenter.
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(9)))).body).toMatchObject({ outcome: 'denied', reason: 'sha_mismatch' });
    const reply = w.github.commentsOn(REPO, 7).at(-1)!.body;
    expect(reply).toContain(sha(9));
    expect(reply).toContain(sha(1));
    expect(w.workflows).toEqual([]);
  });

  it('[AUTHZ-006] /yomorai approve by a maintainer is accepted with their live permission, then execution and its workflow start once', async () => {
    const review = await opened(w);
    const payload = commentPayload('maint-mia', '/yomorai approve ' + sha(1).slice(0, 8) + '\nlooks fine');
    const res = await w.deliver('issue_comment', payload, { delivery: 'approve-1' });
    expect(res.body).toMatchObject({ ok: true, outcome: 'approved_and_started', reviewId: review.id });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'running', approval: { approver: 'maint-mia', permission: 'maintain', channel: 'comment', headSha: sha(1), revokedAt: null } });
    expect(w.workflows).toEqual([review.id]);
    expect(checksOn(w, sha(1))[0]).toMatchObject({ status: 'in_progress', title: 'Review in progress' });
    const actions = (await w.audit()).map((r) => r.action);
    expect(actions).toContain('approval_granted');
    expect(actions).toContain('execution_started');
    // The delivery arrives again: the approval is not repeated and no second execution starts (LIFE-004).
    expect((await w.deliver('issue_comment', payload, { delivery: 'approve-1' })).body).toMatchObject({ outcome: 'denied', reason: 'already_approved' });
    expect(w.workflows).toEqual([review.id]);
    expect(w.broadcasts.filter((e) => e.type === 'review').at(-1)).toMatchObject({ review: { id: review.id, state: 'running' } });
    expect(JSON.stringify(w.broadcasts)).not.toMatch(/reservation|committed|limitUsd/);
  });

  it('[AUTHZ-006] the check-run button approves through the same validator, bound to the commit of that check', async () => {
    const review = await opened(w);
    const action = (actor: string, identifier: string, headN = 1) => ({
      action: 'requested_action',
      installation,
      repository,
      sender: { login: actor },
      requested_action: { identifier },
      check_run: { id: 5, head_sha: sha(headN), external_id: 'yomorai:' + review.id, pull_requests: [{ number: 7 }] },
    });
    expect((await w.deliver('check_run', action('triage-tom', ('approve:' + sha(1)).slice(0, 20)))).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect((await w.deliver('check_run', action('maint-mia', 'approve:' + sha(2).slice(0, 12)))).body).toMatchObject({ outcome: 'ignored', reason: 'action_does_not_match_check' });
    expect(w.workflows).toEqual([]);
    expect((await w.deliver('check_run', action('maint-mia', ('approve:' + sha(1)).slice(0, 20)))).body).toMatchObject({ outcome: 'approved_and_started' });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'running', approval: { channel: 'check_run', approver: 'maint-mia' } });
    expect(w.workflows).toEqual([review.id]);
  });

  it('[AUTHZ-003] a push after approval supersedes the approved review; nothing runs for the new commit until it is approved itself', async () => {
    const first = await opened(w);
    // Approved but not started yet: the approval alone must not carry over.
    expect((await w.agent.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel: 'comment' })).ok).toBe(true);
    const second = await opened(w, 2);
    expect(await w.agent.getReview(first.id)).toMatchObject({ state: 'superseded', supersededBy: second.id });
    expect(second).toMatchObject({ state: 'pending_approval', approval: null, target: { headSha: sha(2) } });
    expect((await w.agent.startExecution(first.id)).ok).toBe(false);
    expect((await w.agent.startExecution(second.id)).ok).toBe(false);
    expect(w.workflows).toEqual([]);
    expect((await w.audit()).map((r) => r.action)).toEqual(expect.arrayContaining(['approval_invalidated', 'review_superseded']));
    expect(checksOn(w, sha(1))[0]).toMatchObject({ conclusion: 'neutral', title: 'Replaced by a newer commit' });
    expect(checksOn(w, sha(2))[0]).toMatchObject({ conclusion: 'action_required' });
    // The old approval command does not approve the new head.
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)))).body).toMatchObject({ outcome: 'denied', reason: 'sha_mismatch' });
    expect(w.workflows).toEqual([]);
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(2)))).body).toMatchObject({ outcome: 'approved_and_started' });
    expect(w.workflows).toEqual([second.id]);
  });

  it("[AUTHZ-007] revoke and cancel commands act on the current review with the commenter's live permission", async () => {
    const review = await opened(w);
    expect((await w.agent.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel: 'comment' })).ok).toBe(true);
    expect((await w.deliver('issue_comment', commentPayload('triage-tom', '/yomorai revoke'))).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai revoke'))).body).toMatchObject({ outcome: 'revoked' });
    expect((await w.agent.getReview(review.id))!.state).toBe('pending_approval');
    expect((await w.agent.startExecution(review.id)).ok).toBe(false);
    expect((await w.deliver('issue_comment', commentPayload('triage-tom', '/yomorai cancel'))).body).toMatchObject({ outcome: 'denied' });
    expect((await w.deliver('issue_comment', commentPayload('dev-ada', '/yomorai cancel'))).body).toMatchObject({ outcome: 'cancelled' });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'cancelled', cancelReason: 'cancelled_by_maintainer' });
    expect(checksOn(w, sha(1))[0]).toMatchObject({ conclusion: 'cancelled' });
    expect(w.workflows).toEqual([]);
  });
});

describe('worker: durable state', () => {
  it('[LIFE-008] review state, approvals, delivery memory and the outbox survive eviction of the agent', async () => {
    const review = await opened(w);
    await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)));
    expect(await w.agent.stageStarted(review.id, 'discover_deployments')).toEqual({ run: true, attempt: 1 });
    await w.agent.stageFinished(review.id, 'discover_deployments', { status: 'succeeded' });
    const before = await w.agent.getReview(review.id);

    w.evict();
    expect(await w.agent.getReview(review.id)).toEqual(before);
    expect(w.agent.configured()).toMatchObject({ repository: REPO, isOrgRepo: true, installationId: String(INSTALLATION) });
    expect(await w.agent.minApproverPermission()).toBe('maintain');
    // A completed stage is not started again; the next one is (resume at the first unfinished stage).
    expect(await w.agent.stageStarted(review.id, 'discover_deployments')).toEqual({ run: false, reason: 'already_completed' });
    expect(await w.agent.stageStarted(review.id, 'analyze_intent')).toEqual({ run: true, attempt: 1 });
    // Deliveries seen before the eviction are still duplicates after it.
    expect((await w.deliver('pull_request', prPayload('opened', 1), { delivery: 'delivery-' + 1 })).body.outcome).toMatch(/duplicate|existing/);
    expect(await w.agent.listReviews()).toHaveLength(1);
    expect(w.workflows).toEqual([review.id]);
  });

  it('[LIFE-008] a transition whose database write failed is in durable storage and reaches the database after a restart', async () => {
    const review = await opened(w);
    const save = w.store.saveReview.bind(w.store);
    const append = w.store.appendAudit.bind(w.store);
    w.store.saveReview = async () => {
      throw new Error('D1 unavailable');
    };
    w.store.appendAudit = async () => {
      throw new Error('D1 unavailable');
    };
    expect((await w.agent.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel: 'dashboard' })).ok).toBe(true);
    expect((await w.agent.getReview(review.id))!.state).toBe('queued');
    expect(w.agent.outboxSize()).toBeGreaterThan(0);
    w.store.saveReview = save;
    w.store.appendAudit = append;
    expect((await w.store.getReview(review.id))!.state).toBe('pending_approval');

    w.evict();
    expect((await w.agent.getReview(review.id))!.state).toBe('queued');
    await w.agent.flush();
    expect(w.agent.outboxSize()).toBe(0);
    expect(await w.store.getReview(review.id)).toMatchObject({ state: 'queued', approval: { approver: 'maint-mia' } });
    expect((await w.audit()).filter((r) => r.action === 'approval_granted')).toHaveLength(1);
    expect(await w.store.verifyAudit()).toMatchObject({ ok: true });
  });

  it('[LIFE-008] the key-value layer on Durable Object SQL storage round-trips and lists by prefix', () => {
    const db = new DatabaseSync(':memory:');
    // Like the platform's `exec`, statements run when called, not when their rows are read.
    const sql: SqlStorageLike = {
      exec: (query, ...bindings) => {
        const rows = /^\s*SELECT/i.test(query) ? (db.prepare(query).all(...(bindings as SQLInputValue[])) as Record<string, unknown>[]) : (db.prepare(query).run(...(bindings as SQLInputValue[])), []);
        return { toArray: () => rows };
      },
    };
    const kv = sqlKv(sql);
    kv.put('review:b', '2');
    kv.put('review:a', '1');
    kv.put('review:a', '1b');
    kv.put('reviewer', 'x');
    kv.put('state', 's');
    expect(kv.get('review:a')).toBe('1b');
    expect(kv.get('missing')).toBeNull();
    expect(kv.list('review:')).toEqual([
      ['review:a', '1b'],
      ['review:b', '2'],
    ]);
    kv.delete('review:a');
    expect(sqlKv(sql).list('review')).toEqual([
      ['review:b', '2'],
      ['reviewer', 'x'],
    ]);
    db.close();
  });

  it('[BUDGET-005] the ledger serializes reservations per installation and keeps them across eviction', async () => {
    const month = monthKey(w.clock.now());
    const scopes = (reviewId: string) => [
      { scope: 'review:' + reviewId, limitUsd: 1 },
      { scope: 'installation:42:' + month, limitUsd: 1 },
    ];
    // Two reviews race for a budget that only one of the two reservations fits in.
    const results = await Promise.all([
      (async () => w.ledger.reserve({ opId: 'a:1', reviewId: 'rev_a', amountUsd: 0.6, scopes: scopes('rev_a') }))(),
      (async () => w.ledger.reserve({ opId: 'b:1', reviewId: 'rev_b', amountUsd: 0.6, scopes: scopes('rev_b') }))(),
    ]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    w.ledger.settle('a:1', 0.25);

    w.evict();
    expect(w.ledger.usage(['installation:42:' + month, 'review:rev_a', 'nope'])).toEqual({
      ['installation:42:' + month]: { limitUsd: 1, committedUsd: 0.25, reservedUsd: 0, remainingUsd: 0.75 },
      'review:rev_a': { limitUsd: 1, committedUsd: 0.25, reservedUsd: 0, remainingUsd: 0.75 },
      nope: null,
    });
    // Settling again after the restart changes nothing (idempotent per operation).
    w.ledger.settle('a:1', 0.25);
    expect(w.ledger.usage(['installation:42:' + month])['installation:42:' + month]!.committedUsd).toBe(0.25);
    expect(w.ledger.reserve({ opId: 'a:2', reviewId: 'rev_a', amountUsd: 0.5, scopes: scopes('rev_a') }).ok).toBe(true);
    w.ledger.closeReview('rev_a');
    expect([...w.ledgerDisk.keys()].filter((k) => k.startsWith('res:'))).toEqual([]);
    expect(w.ledger.usage(['installation:42:' + month])['installation:42:' + month]).toMatchObject({ committedUsd: 0.25, reservedUsd: 0 });
    expect(w.ledger.invariantHolds()).toBe(true);
  });
});

describe('worker: running a review', () => {
  async function approved(headN = 1): Promise<Review> {
    const review = await opened(w, headN);
    w.github.setFiles(REPO, sha(headN), {
      'src/App.tsx': 'export const App = () => null;\n',
      'src/App.test.tsx': 'test',
      'node_modules/x/index.js': 'x',
      'package.json': '{"name":"shop"}',
      'docs/readme.md': '# docs',
    });
    const res = await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(headN)));
    expect(res.body.outcome).toBe('approved_and_started');
    return (await w.agent.getReview(review.id))!;
  }

  it('[AUTHZ-005] the configuration is read from the default branch, never from the pull request, and source files are bounded', async () => {
    const review = await approved();
    // The pull request tries to loosen the policy in its own branch.
    w.github.setFiles(REPO, sha(1), {
      'yomorai.config.yaml': CONFIG + 'trust: { allowSelfApproval: true, minApproverPermission: write }\n',
      'src/App.tsx': 'export const App = () => null;\n',
      'src/big.ts': 'x'.repeat(5000),
      'src/b.ts': 'b',
      'src/c.ts': 'c',
    });
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, review);
    expect(prepared).toMatchObject({ ok: true, maxDurationMinutes: 30 });
    if (!prepared.ok) return;
    const input = JSON.parse(new TextDecoder().decode((await w.inputs.get(prepared.inputKey))!)) as {
      config: { trust: { allowSelfApproval: boolean } };
      files: Record<string, string>;
      pr: { title: string; headSha: string };
    };
    expect(input.config.trust.allowSelfApproval).toBe(false);
    expect(input.pr).toMatchObject({ title: 'Round the primary button', headSha: sha(1) });
    expect(await w.agent.minApproverPermission()).toBe('maintain');
    expect([...w.bucket.objects.keys()].every((k) => k.startsWith('review-inputs/sha256/'))).toBe(true);

    const config = (await w.store.getConfig(REPO))!.config;
    const bounded = await collectSourceFiles(w.github, REPO, sha(1), config, ['src/c.ts'], { maxFiles: 2, maxFileBytes: 1000, maxTotalBytes: 10_000 });
    expect(bounded.truncated).toBe(true);
    expect(Object.keys(bounded.files).sort()).toEqual(['src/App.tsx', 'src/c.ts']);
  });

  it('[GH-003] an approved review runs through the engine on the bindings and publishes one result on the reviewed commit', async () => {
    const review = await approved();
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, review);
    if (!prepared.ok) throw new Error(prepared.message);
    const ports = w.ports();
    const outcome = await runPrepared(ports, w.inputs, prepared.inputKey);
    expect(outcome).toEqual({ status: 'succeeded' });
    const done = (await w.agent.getReview(review.id))!;
    expect(done.state).toBe('succeeded');
    expect(done.stages.map((s) => s.status)).toEqual(STAGES.map(() => expect.stringMatching(/succeeded|skipped/)));
    const check = checksOn(w, sha(1));
    expect(check).toHaveLength(1);
    expect(check[0]!.history.map((h) => h.status)).toEqual(['completed', 'in_progress', 'completed']);
    expect(check[0]!.conclusion).toMatch(/success|neutral/);
    const comments = w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot);
    expect(comments).toHaveLength(1);
    expect(await w.store.getReport(review.id)).toMatchObject({ reviewId: review.id, target: { headSha: sha(1) } });
    expect((await w.store.getReview(review.id))!.state).toBe('succeeded');
    const actions = (await w.audit()).map((r) => r.action);
    expect(actions.filter((a) => a === 'result_published')).toHaveLength(1);
    expect(actions).toContain('execution_completed');
    // Evidence went to the bucket under its hash; usage was metered and the ledger balanced.
    expect([...w.bucket.objects.keys()].some((k) => k.startsWith('evidence/sha256/'))).toBe(true);
    const month = monthKey(w.clock.now());
    const usage = w.ledger.usage(['review:' + review.id, 'repo:' + REPO + ':' + month, 'installation:42:' + month]);
    expect(usage['review:' + review.id]).toMatchObject({ reservedUsd: 0 });
    expect(usage['installation:42:' + month]!.committedUsd).toBeGreaterThan(0);
    // BUDGET-006: what was settled is exactly the sum of the review's spend ledger entries.
    const entries = await w.store.listSpend({ reviewId: review.id });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.reduce((n, e) => n + e.costMicros, 0)).toBe(Math.round(usage['repo:' + REPO + ':' + month]!.committedUsd * 1_000_000));
    expect((await w.store.verifySpend()).ok).toBe(true);

    // The workflow step is retried after the review finished: the engine re-enters and does nothing again (LIFE-008).
    const executions = (ports.browser as ReturnType<typeof scriptedBrowser>).executions.length;
    const again = w.ports();
    await runPrepared(again, w.inputs, prepared.inputKey);
    expect((again.browser as ReturnType<typeof scriptedBrowser>).executions).toHaveLength(0);
    expect(executions).toBeGreaterThan(0);
    expect(check[0]!.history).toHaveLength(3);
    expect(w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot)).toHaveLength(1);
  });

  it('[LIFE-008] a review interrupted mid-run resumes after eviction without repeating finished browser work', async () => {
    const review = await approved();
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, review);
    if (!prepared.ok) throw new Error(prepared.message);
    // The first attempt stops existing while production is being executed, after preview finished:
    // its browser call never returns, as when an isolate is evicted mid-step.
    let reachedProduction!: () => void;
    const atProduction = new Promise<void>((resolve) => (reachedProduction = resolve));
    const first = scriptedBrowser((request) => {
      if (request.environment !== 'production') return Promise.resolve();
      reachedProduction();
      return new Promise<void>(() => {});
    });
    void runPrepared(w.ports({ browser: first }), w.inputs, prepared.inputKey);
    await atProduction;
    expect(first.executions.map((e) => e.environment)).toEqual(['preview', 'production']);
    // Production started as soon as the preview it depends on had finished (BROWSER-009); the preview stage then completes.
    await expect.poll(async () => (await w.agent.getReview(review.id))!.stages.find((s) => s.stage === 'execute_production')).toMatchObject({ status: 'running', attempts: 1 });

    // The workflow retries the step in a new isolate; the agent was evicted in between too.
    w.evict();
    const second = scriptedBrowser();
    const outcome = await runPrepared(w.ports({ browser: second }), w.inputs, prepared.inputKey);
    expect(outcome).toEqual({ status: 'succeeded' });
    // Preview was complete and stored, so the second attempt went straight to production. The only preview
    // executions it made are the self-checks of generated test candidates, a later stage (TESTGEN-003).
    expect(second.executions[0]!.environment).toBe('production');
    const candidates = await w.store.listTestCandidates({ reviewId: review.id });
    expect(second.executions.filter((e) => e.environment === 'preview')).toHaveLength(candidates.length);
    const resumed = (await w.agent.getReview(review.id))!;
    expect(resumed.state).toBe('succeeded');
    expect(resumed.stages.find((s) => s.stage === 'execute_preview')).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(resumed.stages.find((s) => s.stage === 'execute_production')).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(1);
    // LIFE-014: the retried execution reserved under the key the abandoned attempt used, so the reservation that
    // attempt left open was settled by the retry: one reservation per execution, and nothing stays held.
    const reservations = [...w.ledgerDisk.keys()].filter((k) => k.startsWith('res:' + review.id + ':browser:'));
    expect(reservations.filter((k) => k.endsWith(':production:1'))).toHaveLength(1);
    expect(new Set(reservations).size).toBe(reservations.length);
    expect(w.ledger.usage(['review:' + review.id])['review:' + review.id]).toMatchObject({ reservedUsd: 0 });
    w.ledger.closeReview(review.id);
    expect(w.ledger.usage(['review:' + review.id])['review:' + review.id]).toMatchObject({ reservedUsd: 0 });
  });

  it('[LIFE-007] when the head moves during the run nothing is published as a result for the old or the new commit', async () => {
    const review = await approved();
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, review);
    if (!prepared.ok) throw new Error(prepared.message);
    // The author pushes while the browser is working on the preview.
    let pushed = false;
    const browser = scriptedBrowser(async () => {
      if (pushed) return;
      pushed = true;
      await opened(w, 2);
    });
    const outcome = await runPrepared(w.ports({ browser }), w.inputs, prepared.inputKey);
    expect(outcome.status).toBe('stopped');
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'superseded' });
    expect((await w.agent.authorizePublication(review.id)).ok).toBe(false);
    // No completed result anywhere: the old commit's check says it was replaced, the new one waits for approval.
    expect(checksOn(w, sha(1))[0]).toMatchObject({ status: 'completed', conclusion: 'neutral', title: 'Replaced by a newer commit' });
    expect(checksOn(w, sha(2))[0]).toMatchObject({ conclusion: 'action_required' });
    expect(w.github.checkRuns.flatMap((c) => c.history).some((h) => h.conclusion === 'success' || h.conclusion === 'failure')).toBe(false);
    // The one comment (GH-006) now says the new commit waits; no result was posted for either commit.
    const comments = w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain('Waiting for approval');
    expect(comments[0]!.body).toContain(sha(2));
    expect(comments[0]!.body).not.toContain('### Findings');
    expect(await w.store.getReport(review.id)).toBeNull();
    const actions = (await w.audit()).map((r) => r.action);
    expect(actions).not.toContain('result_published');
    expect(actions).not.toContain('execution_completed');
    expect(w.ledger.usage(['review:' + review.id])['review:' + review.id]?.reservedUsd ?? 0).toBe(0);
    // No stage started after the supersession was recorded (LIFE-006).
    const stages = (await w.agent.getReview(review.id))!.stages;
    expect(stages.filter((s) => s.status === 'succeeded').map((s) => s.stage)).not.toContain('publish');
    expect(stages.find((s) => s.stage === 'publish')!.status).toBe('skipped');
  });

  it('[LIFE-006] closing the pull request cancels the running review and a later start is refused', async () => {
    const review = await approved();
    expect((await w.deliver('pull_request', prPayload('closed', 1))).body).toMatchObject({ outcome: 'closed' });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'cancelled', cancelReason: 'pr_closed' });
    expect(await w.agent.checkpoint(review.id)).toMatchObject({ action: 'stop' });
    expect(await w.agent.stageStarted(review.id, 'discover_deployments')).toMatchObject({ run: false });
    expect(checksOn(w, sha(1))[0]).toMatchObject({ conclusion: 'cancelled' });
    // A workflow that dies afterwards does not turn the cancelled review into a failed one (LIFE-002).
    await w.agent.workflowFailed(review.id, 'boom');
    expect((await w.agent.getReview(review.id))!.state).toBe('cancelled');
  });
});

/* ----------------------------------------------------- Workflow steps */

/**
 * The Workflows step runtime as far as the review needs it: a step's result is kept under its name and
 * never recomputed; `evict()` makes the instance disappear, losing the results of steps still running,
 * as when the platform evicts it. A new `run` with the same memory replays finished steps from memory.
 */
function stepRuntime() {
  const memory = new Map<string, unknown>();
  const log: { name: string; start: number; end: number }[] = [];
  let evicted = false;
  class Evicted extends Error {}
  let onEvict: (() => void)[] = [];
  const runtime: StepRuntime = {
    async do(name, config, run) {
      expect(Number(/^(\d+) minutes$/.exec(config.timeout)?.[1] ?? 0)).toBeLessThanOrEqual(30);
      if (memory.has(name)) return structuredClone(memory.get(name)) as never;
      if (evicted) throw new Evicted();
      const start = performance.now();
      // Eviction ends the instance: whatever a step was still doing is lost with it.
      const value = await Promise.race([run(), new Promise<never>((_, reject) => onEvict.push(() => reject(new Evicted())))]);
      if (evicted) throw new Evicted();
      memory.set(name, structuredClone(value));
      log.push({ name, start, end: performance.now() });
      return value;
    },
    async sleep(name) {
      if (evicted) throw new Evicted();
      log.push({ name, start: performance.now(), end: performance.now() });
    },
  };
  const evict = () => {
    evicted = true;
    for (const f of onEvict) f();
    onEvict = [];
  };
  return { runtime, memory, log, evict, resume: () => void (evicted = false), Evicted };
}

const MANY_ROUTES = ['/', '/a', '/b', '/c', '/d', '/e', '/f', '/g', '/h'];
const CONFIG_MANY = CONFIG.replace(
  'routes: { discover: [], include: [{ path: /, critical: true }] }',
  'routes: { discover: [], include: [' + MANY_ROUTES.map((p) => '{ path: "' + p + '", critical: true }').join(', ') + '] }',
);

describe('worker: review as Workflow steps', () => {
  const approvedMany = () => approvedWith(CONFIG_MANY);
  async function approvedWith(config: string): Promise<{ review: Review; inputKey: string }> {
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': config });
    const review = await opened(w, 1);
    w.github.setFiles(REPO, sha(1), { 'src/App.tsx': 'export const App = () => null;\n' });
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)))).body.outcome).toBe('approved_and_started');
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, review);
    if (!prepared.ok) throw new Error(prepared.message);
    return { review, inputKey: prepared.inputKey };
  }
  const steps = (inputKey: string, portsFor: (holder: string) => EnginePorts, batches: string[] = []): ReviewSteps => ({
    probeDeployments: (recordedMs) =>
      probeDeployments(
        { github: w.github, secrets: { get: async () => null }, fetch: w.ports().fetch, clock: w.clock },
        w.inputs,
        inputKey,
        readinessDeadlineOf(recordedMs, () => probeDeadline(w.inputs, inputKey, w.clock.now())),
      ),
    runUntil: (stage) => runPreparedUntil(portsFor('stage:' + stage), w.inputs, inputKey, stage),
    planned: async () => {
      const { scenarios, config } = await plannedScenarios(portsFor('plan'), w.inputs, inputKey);
      return { scenarios, maxScenarios: config.budgets.limits.maxScenarios, maxDerivedPerRoute: config.budgets.limits.maxDerivedPerRoute };
    },
    runBatch: (name, scenarios) => (batches.push(name), runPreparedBatch(portsFor('exec:' + name), w.inputs, inputKey, scenarios, 'batch:' + name)),
    chooseDerived: (planned, found, limits) => chooseDerived(planned, found, limits).run,
    sureDerived,
    now: () => w.clock.now(),
  });

  it('[LIFE-013] stages run as named steps (those with nothing between them share one), browser work runs as parallel batch steps, and after eviction only the unfinished batch runs again', async () => {
    const { review, inputKey } = await approvedMany();
    const s = stepRuntime();
    // First life: the last batch's browser never answers, and the instance is evicted once the other batches finished.
    const lastBatch = new Set<string>();
    const hanging = scriptedBrowser((r) => (lastBatch.has(r.scenario.id) ? new Promise<void>(() => {}) : new Promise<void>((resolve) => setTimeout(resolve, 15))));
    const batches: string[] = [];
    const first = steps(inputKey, () => w.ports({ browser: hanging }), batches);
    const planned = await first.planned();
    const groups = chunk(planned.scenarios, BATCH_SIZE);
    expect(groups.length).toBe(3);
    for (const sc of groups[2]!) lastBatch.add(sc.id);
    const done = new Set<string>();
    const watching = {
      ...first,
      runBatch: async (name: string, list: typeof planned.scenarios) => {
        const r = await first.runBatch(name, list);
        done.add(name);
        // Evicted just after the second batch's result was kept.
        if (done.size === 2) setTimeout(s.evict, 0);
        return r;
      },
    };
    await expect(runReviewSteps(s.runtime, watching)).rejects.toBeInstanceOf(s.Evicted);
    expect([...s.memory.keys()].filter((k) => k.startsWith('exec:')).sort()).toEqual(['exec:w1:0', 'exec:w1:1']);
    // The two batches that finished ran at the same time.
    const [a, b] = s.log.filter((l) => l.name.startsWith('exec:'));
    expect(Math.max(a!.start, b!.start)).toBeLessThan(Math.min(a!.end, b!.end));

    // Second life: the agent and ledger are rebuilt from storage; finished steps come from the step memory.
    w.evict();
    s.resume();
    const fresh = scriptedBrowser();
    const rerun: string[] = [];
    const outcome = await runReviewSteps(
      s.runtime,
      steps(inputKey, () => w.ports({ browser: fresh }), rerun),
    );
    expect(outcome.status).toBe('succeeded');
    expect(rerun).toEqual(['w1:2']);
    // Only the unfinished batch's scenarios ran in the browser (the rest are generated tests' self-checks, a later stage).
    const reviewed = new Set(planned.scenarios.map((x) => x.id));
    // (Self-checks of generated tests run without audits; review executions always audit, BROWSER-004.)
    expect(new Set(fresh.executions.filter((e) => reviewed.has(e.scenario.id) && e.audits?.axe !== false).map((e) => e.scenario.id))).toEqual(lastBatch);
    const done2 = (await w.agent.getReview(review.id))!;
    // Deterministic step names, in stage order, after the deployment probe: one per stage, except intent analysis and
    // scenario planning (the step `stage:plan_scenarios`, which returns the plan), the stages that only assemble what
    // the batches recorded (the step `stage:compare`) and classification, report and publication (the step
    // `stage:publish`), which share the step of their last stage.
    const stageSteps = [...s.memory.keys()].filter((k) => k.startsWith('stage:')).map((k) => k.slice(6));
    expect(stageSteps).toEqual(['discover_deployments', 'plan_scenarios', 'compare', 'measure_performance', 'describe_visual', 'publish', 'generate_tests']);
    // The groups cover the stages after the browser work, each once and in order; every stage ran, once.
    expect(['discover_deployments', 'analyze_intent', 'plan_scenarios', ...STAGE_STEPS.flat()]).toEqual([...STAGES]);
    expect(done2.stages.map((st) => [st.stage, st.status, st.attempts])).toEqual(STAGES.map((st) => [st, expect.stringMatching(/succeeded|skipped/), expect.any(Number)]));
    for (const st of done2.stages) expect(st.attempts).toBeLessThanOrEqual(1);
    expect([...s.memory.keys()][0]).toBe('deployments:probe:1');
    expect(done2.state).toBe('succeeded');
    expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(1);
  });

  /** A browser whose pages offer a disclosure button and a select to derive scenarios from, with a timeline of executions. */
  function controlsBrowser(delays: { visitPreview: number; visitProduction: number; derived: number }) {
    // A page with a disclosure button and a select to derive scenarios from.
    const node = (id: number, parent: number | null, tag: string, extra: Partial<DomNode> = {}): DomNode => ({
      id,
      parent,
      depth: parent === null ? 0 : 1,
      tag,
      attrs: {},
      text: '',
      box: { x: 0, y: id * 20, width: 200, height: 18 },
      visible: true,
      interactive: false,
      role: null,
      name: null,
      styles: {},
      path: 'html>' + tag + ':' + id,
      ...extra,
    });
    const nodes = [
      node(0, null, 'body'),
      node(1, 0, 'button', { attrs: { 'aria-expanded': 'false' }, interactive: true, role: 'button', name: 'Open filters' }),
      node(2, 0, 'select', { attrs: { id: 'sort' }, interactive: true, role: 'combobox', name: 'Sort' }),
      node(3, 2, 'option', { attrs: { value: 'name' }, text: 'Name' }),
      node(4, 2, 'option', { attrs: { value: 'price' }, text: 'Price' }),
    ];
    const timeline: { id: string; environment: string; start: number; end: number }[] = [];
    let visitId = '';
    const base = scriptedBrowser();
    const browser: BrowserProvider = {
      name: 'scripted',
      execute: async (request) => {
        const start = performance.now();
        const visit = request.scenario.id === visitId;
        await new Promise((resolve) => setTimeout(resolve, visit ? (request.environment === 'production' ? delays.visitProduction : delays.visitPreview) : delays.derived));
        const out = await base.execute(request);
        timeline.push({ id: request.scenario.id, environment: request.environment, start, end: performance.now() });
        return { ...out, checkpoints: out.checkpoints.map((c) => ({ ...c, dom: { ...c.dom!, nodes } })) };
      },
      close: async () => {},
    };
    return { browser, timeline, watch: (id: string) => void (visitId = id) };
  }

  it("[SCEN-010, BROWSER-009, LIFE-013] a visit's derived scenarios run in its own batch beside its production passes, so the batch takes about as long as the longer of the two, not their sum", async () => {
    const { inputKey } = await approvedWith(CONFIG);
    // The visit's production passes are slow (300 ms each, its preview 10 ms); every derived execution takes 100 ms.
    const { browser, timeline, watch } = controlsBrowser({ visitPreview: 10, visitProduction: 300, derived: 100 });
    const planned = (await plannedScenarios(w.ports({ browser }), w.inputs, inputKey)).scenarios;
    const visit = planned.find((s) => s.steps.length === 1)!;
    watch(visit.id);
    const begun = performance.now();
    const out = await runPreparedBatch(w.ports({ browser }), w.inputs, inputKey, [visit], 'batch:w1:0');
    const ended = performance.now();
    const found = (out.derived[visit.id] ?? []).map((s) => s.id);
    expect(found.length).toBeGreaterThan(0);
    // Everything the visit found fits, so the batch ran all of it itself.
    expect(out.ranDerived).toEqual(found);
    const of = (id: string, environment?: string) => timeline.filter((t) => t.id === id && (!environment || t.environment === environment));
    const visitPreview = of(visit.id, 'preview')[0]!;
    const visitProduction = of(visit.id, 'production');
    expect(visitProduction.length).toBeGreaterThan(0);
    const visitEnd = Math.max(...visitProduction.map((t) => t.end));
    for (const id of found) {
      const [preview] = of(id, 'preview');
      const production = of(id, 'production');
      // Finished within the batch; its preview after the visit's preview, its production after its own preview (BROWSER-009).
      expect(preview).toBeDefined();
      expect(production.length).toBeGreaterThan(0);
      expect(preview!.start).toBeGreaterThanOrEqual(visitPreview.end);
      for (const p of production) {
        expect(p.start).toBeGreaterThanOrEqual(preview!.end);
        expect(p.end).toBeLessThanOrEqual(ended);
      }
      // Beside the visit's production passes, not after them.
      expect(preview!.start).toBeLessThan(visitEnd);
    }
    // The batch's length is about the longer of the two chains, well under their sum.
    const visitChain = visitEnd - visitPreview.start;
    const derivedChain = Math.max(...found.map((id) => Math.max(...of(id).map((t) => t.end)) - of(id, 'preview')[0]!.start));
    expect(ended - begun).toBeLessThan(visitChain + derivedChain / 2);
  });

  it('[SCEN-010, SCEN-005, LIFE-013] under the scenario limit a batch runs only what its visit alone makes sure, and returns only once their production passes have finished', async () => {
    // One visit, room for only one of what it finds: the batch runs the best one and leaves the other to the choice.
    const { inputKey } = await approvedWith(CONFIG + 'budgets: { limits: { maxScenarios: 2 } }\n');
    // Here the derived executions are the slow ones (200 ms each), the visit's quick.
    const { browser, timeline, watch } = controlsBrowser({ visitPreview: 10, visitProduction: 20, derived: 200 });
    const { scenarios: planned, config } = await plannedScenarios(w.ports({ browser }), w.inputs, inputKey);
    expect(planned).toHaveLength(1);
    const visit = planned[0]!;
    watch(visit.id);
    const out = await runPreparedBatch(w.ports({ browser }), w.inputs, inputKey, [visit], 'batch:w1:0');
    const ended = performance.now();
    const found = out.derived[visit.id] ?? [];
    expect(found.length).toBeGreaterThan(1);
    const best = chooseDerived(planned, out.derived, config.budgets.limits).run.map((x) => x.id);
    expect(best).toHaveLength(1);
    expect(out.ranDerived).toEqual(best);
    // Only that one ran, and all of it (preview and production) before the batch returned.
    const derivedRuns = timeline.filter((t) => t.id !== visit.id);
    expect(new Set(derivedRuns.map((t) => t.id))).toEqual(new Set(best));
    expect(derivedRuns.filter((t) => t.environment === 'production').length).toBeGreaterThan(0);
    for (const t of derivedRuns) expect(t.end).toBeLessThanOrEqual(ended);
  });

  it('[TESTGEN-005, LIFE-013, LIFE-008] the verdict step publishes before the test step generates candidates; a test step that dies mid-way runs again, stores no candidate twice and counts them all', async () => {
    const { review, inputKey } = await approvedMany();
    const s = stepRuntime();
    const botComments = () => w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot).length;
    let atFirstSave: { history: string[]; conclusion: string | null | undefined; comments: number } | null = null;
    // The test step's isolate is evicted after the generator stored its candidates and before the stage recorded its result.
    const dying = new Proxy(w.store, {
      get(target, key) {
        if (key === 'saveTestCandidates')
          return async (candidates: TestCandidate[]) => {
            await target.saveTestCandidates(candidates);
            const check = checksOn(w, sha(1))[0]!;
            atFirstSave ??= { history: check.history.map((h) => h.status), conclusion: check.conclusion, comments: botComments() };
            setTimeout(s.evict, 0);
            return new Promise<void>(() => {});
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(
      runReviewSteps(
        s.runtime,
        steps(inputKey, (holder) => (holder === 'stage:generate_tests' ? w.ports({ store: dying }) : w.ports())),
      ),
    ).rejects.toBeInstanceOf(s.Evicted);
    const names = [...s.memory.keys()];
    // The verdict's step (classification, report and publication) is the last one recorded; the test step never finished.
    expect(names.filter((n) => n.startsWith('stage:')).at(-1)).toBe('stage:publish');
    expect(names).not.toContain('stage:generate_tests');
    // When the candidates were stored, the check run was already completed with the verdict and the comment posted.
    expect(atFirstSave).toEqual({ history: ['completed', 'in_progress', 'completed'], conclusion: expect.stringMatching(/success|neutral|failure/), comments: 1 });
    const stored = await w.store.listTestCandidates({ reviewId: review.id });
    expect(stored.length).toBeGreaterThan(0);
    expect((await w.agent.getReview(review.id))!.state).toBe('running');

    s.resume();
    const outcome = await runReviewSteps(
      s.runtime,
      steps(inputKey, () => w.ports()),
    );
    expect(outcome.status).toBe('succeeded');
    const after = await w.store.listTestCandidates({ reviewId: review.id });
    expect(after.map((c) => c.scenarioId).sort()).toEqual(stored.map((c) => c.scenarioId).sort());
    expect((await w.store.getReport(review.id))!.testCandidates).toBe(after.length);
    const done = (await w.agent.getReview(review.id))!;
    expect(done.state).toBe('succeeded');
    expect(done.stages.find((st) => st.stage === 'generate_tests')).toMatchObject({ status: 'succeeded', attempts: 2 });
    // Nothing was published again: one verdict, one comment, the check run as it was.
    expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(1);
    expect(botComments()).toBe(1);
    expect(checksOn(w, sha(1))[0]!.history).toHaveLength(3);
  });

  it('[TESTGEN-005, PERF-006, LIFE-013] when performance holds the verdict back, test candidates are generated in a step after the final publication', async () => {
    const s = stepRuntime();
    const order: string[] = [];
    let measured!: () => void;
    const perfDone = new Promise<void>((resolve) => (measured = resolve));
    let verdict = false;
    let tests = false;
    const r: ReviewSteps = {
      sureDerived: () => [],
      probeDeployments: async () => ({ ready: true }),
      runUntil: async (stage) => {
        order.push(stage);
        if (stage === 'publish') {
          // The first publish step publishes the interim results and waits; the final one publishes the verdict.
          if (order.filter((x) => x === 'publish').length === 1) {
            measured();
            return { status: 'paused' };
          }
          verdict = true;
          return { status: 'paused' };
        }
        // The engine generates candidates only once the verdict is out; then the review ends.
        if (stage === 'generate_tests') return verdict ? ((tests = true), { status: 'succeeded' }) : { status: 'paused' };
        return { status: 'paused' };
      },
      runPerformance: async () => (await perfDone, { status: 'paused' }),
      planned: async () => ({ scenarios: [], maxScenarios: 25, maxDerivedPerRoute: 2 }),
      runBatch: async () => ({ derived: {} }),
      chooseDerived: () => [],
      now: () => 0,
    };
    const outcome = await runReviewSteps(s.runtime, r);
    expect(outcome.status).toBe('succeeded');
    expect(tests).toBe(true);
    const names = [...s.memory.keys()].filter((n) => n.startsWith('stage:'));
    // Steps in the order they finished: the measurement, then the final publication, then the test step after it.
    expect(names.slice(-2)).toEqual(['stage:publish:final', 'stage:generate_tests:final']);
    expect(names.indexOf('stage:measure_performance')).toBeLessThan(names.indexOf('stage:publish:final'));
    expect(names.indexOf('stage:publish')).toBeLessThan(names.indexOf('stage:generate_tests'));
  });

  /** The store, except that `when(method, args)` evicts the instance and never answers that call. */
  const dyingStore = (s: ReturnType<typeof stepRuntime>, when: (method: string, args: unknown[]) => boolean) =>
    new Proxy(w.store, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (when(String(key), args)) {
            setTimeout(s.evict, 0);
            return new Promise<never>(() => {});
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

  for (const cut of [
    { group: 'compare', at: 'put', stage: 'compare', recorded: ['execute_preview', 'execute_production'], again: 'compare' },
    { group: 'publish', at: 'getPart', stage: 'publish', recorded: ['classify', 'report'], again: null },
  ] as const) {
    it(`[LIFE-013, LIFE-008, LIFE-015] a stage:${cut.group} step that dies mid-way runs again and repeats none of the stages it had recorded`, async () => {
      const { review, inputKey } = await approvedMany();
      const s = stepRuntime();
      // The step dies after its first stages were recorded: before the comparison is stored, or before the verdict is read.
      const dying = dyingStore(s, (method, args) => method === cut.at && args[1] === cut.stage);
      await expect(
        runReviewSteps(
          s.runtime,
          steps(inputKey, (holder) => (holder === 'stage:' + cut.group ? w.ports({ store: dying }) : w.ports())),
        ),
      ).rejects.toBeInstanceOf(s.Evicted);
      expect(s.memory.has('stage:' + cut.group)).toBe(false);
      for (const st of cut.recorded) expect(await w.store.get(review.id, st)).not.toBeNull();
      expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(0);

      w.evict();
      s.resume();
      const fresh = scriptedBrowser();
      const outcome = await runReviewSteps(
        s.runtime,
        steps(inputKey, () => w.ports({ browser: fresh })),
      );
      expect(outcome.status).toBe('succeeded');
      const done = (await w.agent.getReview(review.id))!;
      expect(done.state).toBe('succeeded');
      // The stages the step had recorded ran once; only the one it was in ran again.
      for (const st of cut.recorded) expect(done.stages.find((x) => x.stage === st)).toMatchObject({ status: 'succeeded', attempts: 1 });
      if (cut.again) expect(done.stages.find((x) => x.stage === cut.again)).toMatchObject({ status: 'succeeded', attempts: 2 });
      // No browser work again, and the verdict published once.
      const reviewed = new Set((await w.store.listScenarios(review.id)).map((x) => x.id));
      expect(fresh.executions.filter((e) => reviewed.has(e.scenario.id) && e.audits?.axe !== false)).toEqual([]);
      expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(1);
    });
  }

  for (const cut of [
    { before: 'compare', old: ['execute_preview', 'execute_production'] },
    { before: 'publish', old: ['execute_preview', 'execute_production', 'compare', 'classify', 'report'] },
  ] as const) {
    it(`[LIFE-013, LIFE-008] an instance started with one step per stage resumes after the grouping, its stage steps up to ${cut.old.at(-1)} recorded under their old names`, async () => {
      const { review, inputKey } = await approvedMany();
      const s = stepRuntime();
      const base = steps(inputKey, () => w.ports());
      // The steps as they were before the grouping: one per stage. The instance is evicted before `cut.before`'s step.
      const legacy: StepRuntime = {
        sleep: (name, ms) => s.runtime.sleep(name, ms),
        async do(name, config, run) {
          const group = STAGE_STEPS.find((g) => g.length > 1 && name === 'stage:' + g.at(-1));
          if (!group) return s.runtime.do(name, config, run);
          let last: unknown;
          for (const st of group) {
            if (st === cut.before) {
              s.evict();
              throw new s.Evicted();
            }
            last = await s.runtime.do('stage:' + st, config, () => base.runUntil(st));
          }
          return last as never;
        },
      };
      await expect(runReviewSteps(legacy, base)).rejects.toBeInstanceOf(s.Evicted);
      for (const st of cut.old) expect(s.memory.has('stage:' + st)).toBe(true);

      // After the deploy: the same memory, the grouped steps.
      w.evict();
      s.resume();
      const fresh = scriptedBrowser();
      const outcome = await runReviewSteps(
        s.runtime,
        steps(inputKey, () => w.ports({ browser: fresh })),
      );
      expect(outcome.status).toBe('succeeded');
      const done = (await w.agent.getReview(review.id))!;
      expect(done.state).toBe('succeeded');
      for (const st of STAGES) expect(done.stages.find((x) => x.stage === st)!.attempts).toBeLessThanOrEqual(1);
      expect(s.memory.has('stage:' + cut.before)).toBe(true);
      const reviewed = new Set((await w.store.listScenarios(review.id)).map((x) => x.id));
      expect(fresh.executions.filter((e) => reviewed.has(e.scenario.id) && e.audits?.axe !== false)).toEqual([]);
      expect((await w.audit()).filter((r) => r.action === 'result_published')).toHaveLength(1);
    });
  }

  it('[LIFE-013, BROWSER-012] with a batch limit, no more batch steps run at once than the limit, and every batch still runs', async () => {
    const { inputKey } = await approvedMany();
    const s = stepRuntime();
    const slow = scriptedBrowser(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    const batches: string[] = [];
    const outcome = await runReviewSteps(s.runtime, { ...steps(inputKey, () => w.ports({ browser: slow }), batches), maxParallelBatches: 2 });
    expect(outcome.status).toBe('succeeded');
    expect(batches.filter((b) => b.startsWith('w1:')).sort()).toEqual(['w1:0', 'w1:1', 'w1:2']);
    const exec = s.log.filter((l) => l.name.startsWith('exec:w1:'));
    for (const a of exec) expect(exec.filter((b) => b.start <= a.start && b.end > a.start).length).toBeLessThanOrEqual(2);
  });

  it('[LIFE-013] a preview that is not ready yet is polled with durable sleep between steps; no step waits', async () => {
    const { inputKey } = await approvedMany();
    currentPreviewBuild = sha(9);
    const s = stepRuntime();
    let probes = 0;
    const base = steps(inputKey, () => w.ports());
    const r: ReviewSteps = {
      ...base,
      probeDeployments: async (deadlineMs) => {
        const p = await base.probeDeployments(deadlineMs);
        if (++probes === 3) currentPreviewBuild = sha(1);
        return p;
      },
    };
    const outcome = await runReviewSteps(s.runtime, r);
    expect(outcome.status).toBe('succeeded');
    const names = s.log.map((l) => l.name);
    expect(names.slice(0, 7)).toEqual(['deployments:probe:1', 'deployments:wait:1', 'deployments:probe:2', 'deployments:wait:2', 'deployments:probe:3', 'deployments:wait:3', 'deployments:probe:4']);
  });

  it('[LIFE-013] a preview that never appears ends the durable wait at the deadline fixed by the first probe, though the Workflow replays after every sleep', async () => {
    const { inputKey } = await approvedMany();
    currentPreviewBuild = sha(9);
    const start = w.clock.now();
    // Workflows semantics: recorded step results; a durable sleep ends the run, replayed once it has elapsed.
    const record = new Map<string, unknown>();
    class Replay extends Error {}
    const runtime: StepRuntime = {
      async do(name, _config, run) {
        if (!record.has(name)) record.set(name, await run());
        return structuredClone(record.get(name)) as never;
      },
      async sleep(name, ms) {
        if (record.has(name)) return;
        record.set(name, true);
        w.clock.advance(ms);
        throw new Replay();
      },
    };
    const r: ReviewSteps = { ...steps(inputKey, () => w.ports()), runUntil: async () => ({ status: 'failed', reason: 'the preview did not become ready' }) };
    let outcome: Awaited<ReturnType<typeof runReviewSteps>> | null = null;
    for (let replays = 0; replays < 50 && !outcome; replays++) {
      outcome = await runReviewSteps(runtime, r).catch((error: unknown) => {
        if (error instanceof Replay) return null;
        throw error;
      });
    }
    expect(outcome).toMatchObject({ status: 'failed' });
    // The longer readiness timeout of the two environments after the first probe, whatever the replays.
    const first = record.get('deployments:probe:1') as { ready: false; retryInMs: number; deadlineMs: number };
    const timeout = first.deadlineMs - start;
    expect(timeout).toBeGreaterThanOrEqual(5_000);
    expect(w.clock.now()).toBe(first.deadlineMs);
    const probes = [...record.keys()].filter((k) => k.startsWith('deployments:probe:'));
    expect(probes).toHaveLength(Math.ceil(timeout / first.retryInMs));
    for (const name of probes) expect((record.get(name) as { deadlineMs: number }).deadlineMs).toBe(first.deadlineMs);
    currentPreviewBuild = sha(1);
  });

  it('[LIFE-014] a permanent failure ends the step without retries, and a retried batch reserves under the same operation keys', async () => {
    const wrapped: string[] = [];
    class NonRetryable extends Error {}
    const permanent = await permanentlyFailing(
      async () => {
        throw new YomoraiError('invalid_config', 'bad config');
      },
      (e) => (wrapped.push(e.code), new NonRetryable(e.message)),
    ).catch((e: unknown) => e);
    expect(permanent).toBeInstanceOf(NonRetryable);
    const transient = await permanentlyFailing(
      async () => {
        throw new YomoraiError('provider_unavailable', 'try later', { retryable: true });
      },
      (e) => (wrapped.push(e.code), new NonRetryable(e.message)),
    ).catch((e: unknown) => e);
    expect(transient).toBeInstanceOf(YomoraiError);
    expect(wrapped).toEqual(['invalid_config']);

    const { review, inputKey } = await approvedMany();
    const planned = await steps(inputKey, () => w.ports()).planned();
    const batch = chunk(planned.scenarios, BATCH_SIZE)[0]!;
    // The first attempt dies in the middle of its batch; the step is retried in a new isolate.
    let calls = 0;
    const dying = scriptedBrowser(() => (++calls > 2 ? new Promise<void>(() => {}) : Promise.resolve()));
    void runPreparedBatch(w.ports({ browser: dying }), w.inputs, inputKey, batch, 'batch:w1:0');
    await expect.poll(() => calls).toBeGreaterThan(2);
    const keysBefore = new Set([...w.ledgerDisk.keys()].filter((k) => k.startsWith('res:' + review.id + ':browser:')));
    w.evict();
    await runPreparedBatch(w.ports(), w.inputs, inputKey, batch, 'batch:w1:0');
    const keysAfter = [...w.ledgerDisk.keys()].filter((k) => k.startsWith('res:' + review.id + ':browser:'));
    // Every reservation of the first attempt was taken up again under its own key; none was made twice.
    for (const k of keysBefore) expect(keysAfter).toContain(k);
    expect(new Set(keysAfter).size).toBe(keysAfter.length);
    expect(keysAfter.length).toBe(batch.length * 3);
  });

  it('[LIFE-014, STORE-003] a batch retried after its isolate died between writing evidence and recording the execution captures again under new identifiers', async () => {
    const { review, inputKey } = await approvedMany();
    const planned = await steps(inputKey, () => w.ports()).planned();
    const batch = chunk(planned.scenarios, BATCH_SIZE)[0]!;
    // Every capture differs from the one before it, as real screenshots and DOM snapshots do.
    let n = 0;
    const varying = () => {
      const b = scriptedBrowser();
      const execute = b.execute.bind(b);
      b.execute = async (r) => {
        const x = await execute(r);
        x.checkpoints[0]!.dom!.title = 'Shop ' + ++n;
        return x;
      };
      return b;
    };
    // First attempt: evidence is written, then the isolate dies (the Workflow reports "exceeded memory limit") before any result is kept.
    const dying = new Proxy(w.store, {
      get: (t, p) => (p === 'putPart' ? () => new Promise(() => {}) : typeof Reflect.get(t, p) === 'function' ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p)),
    });
    void runPreparedBatch(w.ports({ browser: varying(), store: dying }), w.inputs, inputKey, batch, 'batch:w1:0');
    await expect.poll(async () => (await w.store.listEvidence(review.id)).length).toBeGreaterThan(0);
    const before = (await w.store.listEvidence(review.id)).map((e) => e.id);
    w.evict();
    // The retry runs the same batch under the same step name: it must neither collide with nor overwrite what the dead attempt wrote.
    await runPreparedBatch(w.ports({ browser: varying() }), w.inputs, inputKey, batch, 'batch:w1:0');
    const after = (await w.store.listEvidence(review.id)).map((e) => e.id);
    for (const id of before) expect(after).toContain(id);
    expect(after.length).toBeGreaterThan(before.length);
  });

  it('[LIFE-014, STORE-003] a batch retried after its isolate died between writing a difference mask and recording the comparison compares again under new identifiers', async () => {
    const { review, inputKey } = await approvedMany();
    const planned = await steps(inputKey, () => w.ports()).planned();
    const batch = chunk(planned.scenarios, BATCH_SIZE)[0]!;
    // Production and preview differ, so every comparison stores a difference mask.
    const shot = (v: number) => encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(v).map((x, i) => (i % 4 === 3 ? 255 : x)) });
    const differing = () => {
      const b = scriptedBrowser();
      const execute = b.execute.bind(b);
      b.execute = async (r) => {
        const x = await execute(r);
        x.checkpoints[0] = { ...x.checkpoints[0]!, screenshot: shot(r.environment === 'preview' ? 40 : 200), missing: [] };
        return x;
      };
      return b;
    };
    const masks = async () => (await w.store.listEvidence(review.id)).filter((e) => e.kind === 'diff_mask').map((e) => e.id);
    // First attempt: the executions are kept, a mask is written, then the isolate dies before the comparison is kept.
    const dying = new Proxy(w.store, {
      get: (t, p) =>
        p === 'putPart'
          ? (id: string, stage: string, key: string, v: unknown) => (stage === 'compare' ? new Promise(() => {}) : t.putPart(id, stage as never, key, v))
          : typeof Reflect.get(t, p) === 'function'
            ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t)
            : Reflect.get(t, p),
    });
    void runPreparedBatch(w.ports({ browser: differing(), store: dying }), w.inputs, inputKey, batch, 'batch:w1:0');
    await expect.poll(async () => (await masks()).length).toBeGreaterThan(0);
    const before = await masks();
    w.evict();
    await runPreparedBatch(w.ports({ browser: differing() }), w.inputs, inputKey, batch, 'batch:w1:0');
    const after = await masks();
    for (const id of before) expect(after).toContain(id);
    expect(after.length).toBeGreaterThan(before.length);
  });
});

describe('worker: browser slots of a repository', () => {
  it('[BROWSER-012] two reviews of one repository never hold more browsers than its limit, and waiting reviews are served in order', async () => {
    expect(browserLimitOf({ BROWSERS_PER_REPOSITORY: '3', BROWSER_ACCOUNT_LIMIT: '200' })).toBe(3);
    expect(browserLimitOf({ BROWSERS_PER_REPOSITORY: '8', BROWSER_ACCOUNT_LIMIT: '3' })).toBe(3);
    // BROWSER-016: the measured default, never above the account's concurrency (3 when it is not stated).
    expect(browserLimitOf({ BROWSER_ACCOUNT_LIMIT: '200' })).toBe(12);
    expect(browserLimitOf({})).toBe(3);
    const disk = new Map<string, string>();
    const slots = new BrowserSlots(memoryKv(disk), { limit: 3, leaseMs: 60_000, keepAliveMs: 600_000 });
    let held = 0;
    let peak = 0;
    const served: string[] = [];
    // Two reviews, each wanting 2 browsers at once for a few rounds of work.
    const holder = async (name: string, rounds: number) => {
      for (let i = 0; i < rounds; i++) {
        while (!slots.acquire(name, 0).granted) await new Promise((r) => setTimeout(r, 1));
        served.push(name);
        held++;
        peak = Math.max(peak, held);
        await new Promise((r) => setTimeout(r, 3));
        held--;
        slots.release(name);
      }
    };
    await Promise.all([holder('rev-a:b0', 3), holder('rev-a:b1', 3), holder('rev-b:b0', 3), holder('rev-b:b1', 3)]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(served).toHaveLength(12);
    // In order: with every slot taken, places in line are served first come, first served.
    const line = new BrowserSlots(memoryKv(new Map()), { limit: 1, leaseMs: 60_000, keepAliveMs: 600_000 });
    expect(line.acquire('one', 0)).toEqual({ granted: true });
    expect(line.acquire('two', 0)).toEqual({ granted: false, position: 1 });
    expect(line.acquire('three', 0)).toEqual({ granted: false, position: 2 });
    line.release('one');
    expect(line.acquire('three', 0)).toEqual({ granted: false, position: 2 });
    expect(line.acquire('two', 0)).toEqual({ granted: true });
    // A holder that died gives its slot up when its lease runs out.
    expect(line.acquire('three', 61_000)).toEqual({ granted: true });
  });

  it('[BROWSER-011, BROWSER-012] warm sessions are reused one holder at a time, and a failed or stale one is never offered again', () => {
    const slots = new BrowserSlots(memoryKv(new Map()), { limit: 2, leaseMs: 60_000, keepAliveMs: 600_000 });
    expect(slots.takeSession('rev-a', 0)).toBeNull();
    slots.registerSession('s1', 'rev-a', null, 0);
    slots.registerSession('s2', 'rev-a', null, 0);
    slots.giveSession('s1', 0, 0);
    slots.giveSession('s2', 0, 0);
    const taken = slots.takeSession('rev-a', 1000);
    expect(['s1', 's2']).toContain(taken);
    expect(slots.freeSessions()).toBe(1);
    slots.dropSession(taken === 's1' ? 's2' : 's1', 0, 1000);
    expect(slots.takeSession('rev-a', 1000)).toBeNull();
    // Idle past its keep-alive, the service has closed it.
    slots.registerSession('s3', 'rev-a', null, 0);
    slots.giveSession('s3', 0, 0);
    expect(slots.takeSession('rev-a', 600_000)).toBeNull();
  });
});

describe('worker: sessions', () => {
  it("[DASH-001] a session cookie is sealed: it opens only with the deployment's secret, unaltered and unexpired", async () => {
    const secret = 's'.repeat(40);
    const now = Date.UTC(2026, 10, 30, 10, 0, 0);
    const sealed = await sealSession(secret, { login: 'maint-mia', avatarUrl: null, token: 'ghu_user_token_value', exp: now + 60_000 });
    expect(sealed).not.toContain('maint-mia');
    expect(sealed).not.toContain('ghu_user_token_value');
    expect(await openSession(secret, sealed, now)).toEqual({ login: 'maint-mia', avatarUrl: null, token: 'ghu_user_token_value', exp: now + 60_000 });
    expect(await openSession('t'.repeat(40), sealed, now)).toBeNull();
    expect(await openSession(secret, sealed, now + 60_001)).toBeNull();
    const [iv, body] = sealed.split('.') as [string, string];
    const flipped = iv + '.' + (body[0] === 'A' ? 'B' : 'A') + body.slice(1);
    expect(await openSession(secret, flipped, now)).toBeNull();
    expect(await openSession(secret, 'not-a-cookie', now)).toBeNull();
  });
});

// A type-level check that the fixture type above stays in step with the agent setup.
export type _Setup = RepoSetup;

describe('worker: operator self-test review', () => {
  const PROD = 'https://prod.selftest.example';
  const PREV = 'https://preview.selftest.example';
  const DIFF = [
    'diff --git a/src/styles/base.css b/src/styles/base.css',
    'index 1111111..2222222 100644',
    '--- a/src/styles/base.css',
    '+++ b/src/styles/base.css',
    '@@ -10,3 +10,3 @@ footer {',
    '-  padding: var(--space-5) 0;',
    '+  padding: var(--space-6) 0;',
    ' }',
    '',
  ].join('\n');
  const body = (over: Record<string, unknown> = {}) => ({
    production: PROD,
    preview: PREV,
    routes: ['/', '/checkout'],
    viewports: ['desktop-1440', 'mobile-390'],
    pr: { number: 102, title: 'Tidy footer spacing', body: 'Only the footer padding changes.', diff: DIFF },
    ...over,
  });

  /** One agent per self-test repository, over a map as its storage, like the Durable Object. */
  function selfTestWorld() {
    const started: { reviewId: string; options: StartOptions }[] = [];
    const cores = new Map<string, RepoCore>();
    const core = (repository: string) => {
      let c = cores.get(repository);
      if (!c) {
        c = new RepoCore({
          kv: memoryKv(new Map()),
          store: w.store,
          clock: w.clock,
          ids: new SequentialIds(),
          logger: noopLogger,
          startWorkflow: async (review, _setup, options) => void started.push({ reviewId: review.id, options }),
          broadcast: () => {},
        });
        cores.set(repository, c);
      }
      return c;
    };
    const served: Record<string, string> = { [PROD]: sha(0), [PREV]: sha(1) };
    const deps: SelfTestDeps = {
      agent: (repository) => {
        const c = core(repository);
        return {
          configure: (x) => c.configure(x),
          requestReview: (x) => c.requestReview(x),
          approve: (x) => c.approve(x),
          getReview: (id) => c.getReview(id),
          startExecution: (id, o) => c.startExecution(id, o),
        };
      },
      inputs: w.inputs,
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        return url.pathname === '/build-id' && served[url.origin] ? new Response(served[url.origin]) : new Response('not found', { status: 404 });
      }) as typeof fetch,
      clock: w.clock,
    };
    return { deps, started, core };
  }

  it('[DEPLOYOPS-002] the request is validated: https origins only, distinct, built-in viewports, commit ids, and a unified diff becomes the changed files', () => {
    expect(parseSelfTestRequest(body({ production: 'http://prod.example' }))).toMatchObject({ ok: false });
    expect(parseSelfTestRequest(body({ preview: PROD }))).toMatchObject({ ok: false });
    expect(parseSelfTestRequest(body({ viewports: ['huge'] }))).toMatchObject({ ok: false });
    expect(parseSelfTestRequest(body({ productionSha: 'abc' }))).toMatchObject({ ok: false });
    expect(parseSelfTestRequest(body({ name: '../x' }))).toMatchObject({ ok: false });
    expect(parseSelfTestRequest({ ...body(), pr: { title: 'x' } })).toMatchObject({ ok: false });
    const ok = parseSelfTestRequest(body());
    expect(ok.ok && ok.value.pr.files).toEqual([{ path: 'src/styles/base.css', status: 'modified', additions: 1, deletions: 1, patch: expect.stringContaining('+  padding: var(--space-6) 0;') }]);
    expect(parseUnifiedDiff('diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n')).toMatchObject([
      { path: 'a.ts', status: 'added', additions: 1, deletions: 0 },
    ]);
  });

  it('[DEPLOYOPS-002, LIFE-013, AUDIT-008] a self-test review is approved, started with its prepared input, runs without GitHub, and reports its stages, findings and spend, still being written or not', async () => {
    const t = selfTestWorld();
    const parsed = parseSelfTestRequest(body());
    if (!parsed.ok) throw new Error(parsed.message);
    const started = await startSelfTestReview(t.deps, parsed.value);
    expect(started).toMatchObject({ repository: SELFTEST_OWNER + '/sample', baseSha: sha(0), headSha: sha(1) });
    expect(t.started).toEqual([{ reviewId: started.reviewId, options: { selftest: { inputKey: expect.stringMatching(/^[0-9a-f]{64}$/) } } }]);
    const agent = t.core(started.repository);
    expect((await agent.getReview(started.reviewId))!.state).toBe('running');
    // The prepared input carries the deployments, so nothing is discovered through GitHub.
    const inputKey = t.started[0]!.options.selftest!.inputKey;
    const input = await loadPrepared(w.inputs, inputKey);
    expect(input.deployments).toMatchObject({ production: { url: PROD, sha: sha(0) }, preview: { url: PREV, sha: sha(1) } });
    expect(input.only).toEqual({ routes: ['/', '/checkout'], viewports: ['desktop-1440', 'mobile-390'] });
    expect(input.config.routes.include).toEqual([expect.objectContaining({ path: '/', critical: true }), expect.objectContaining({ path: '/checkout', critical: true })]);
    expect(input.config.environments.production.readiness.buildIdPath).toBe('/build-id');
    expect(input.pr).toMatchObject({ number: 102, title: 'Tidy footer spacing', files: [expect.objectContaining({ path: 'src/styles/base.css' })] });
    expect(await probeDeployments({ github: null, secrets: { get: async () => null }, fetch: t.deps.fetch, clock: w.clock }, w.inputs, inputKey, async () => w.clock.now())).toEqual({ ready: true });

    const coordinator = {
      checkpoint: (id: string) => agent.checkpoint(id),
      stageStarted: (id: string, stage: Parameters<RepoCore['stageStarted']>[1]) => agent.stageStarted(id, stage),
      stageFinished: (id: string, stage: Parameters<RepoCore['stageFinished']>[1], o: Parameters<RepoCore['stageFinished']>[2]) => agent.stageFinished(id, stage, o),
      fail: (id: string, f: Parameters<RepoCore['fail']>[1]) => agent.fail(id, f),
      cancel: (input: Parameters<RepoCore['cancel']>[0]) => agent.cancel(input),
      authorizePublication: (id: string) => agent.authorizePublication(id),
      complete: (id: string, o?: { partial?: boolean }) => agent.complete(id, o),
      setPartial: (id: string) => agent.setPartial(id),
      awaitHumanAuth: (id: string) => agent.awaitHumanAuth(id),
      resumeFromHumanAuth: (id: string, actor: string) => agent.resumeFromHumanAuth(id, actor),
    };
    const ports = w.ports({ github: null, coordinator, installationId: 'selftest', fetch: t.deps.fetch });
    expect(await runPrepared(ports, w.inputs, inputKey)).toEqual({ status: 'succeeded' });
    const browser = ports.browser as ReturnType<typeof scriptedBrowser>;
    // Two routes × two viewports; every execution is on one of the two given origins.
    expect(new Set(browser.executions.map((e) => e.scenario.route + ' ' + e.viewportName)).size).toBe(4);
    expect(browser.executions.every((e) => e.baseUrl === PROD || e.baseUrl === PREV)).toBe(true);
    // Nothing was read from or written to GitHub.
    expect(w.github.calls).toEqual([]);

    const status = (await selfTestReviewStatus({ store: w.store, agent: () => agent }, started.reviewId))!;
    expect(status).toMatchObject({ state: 'succeeded', repository: SELFTEST_OWNER + '/sample', report: { conclusion: expect.any(String) } });
    expect((status.stages as { stage: string; ms: number | null }[]).find((s) => s.stage === 'execute_preview')!.ms).toEqual(expect.any(Number));
    expect((status.operations as { category: string }[]).some((o) => o.category === 'browser')).toBe(true);
    expect((status.spend as { totalMicros: number }).totalMicros).toBeGreaterThan(0);
    expect(status.spend).toMatchObject({ verified: true });
    expect(status.spend).not.toHaveProperty('stillWriting');
    // AUDIT-008: a ledger another review is still appending to is reported as such, not as a failed check.
    const s = w.store;
    const growing = { ok: false as const, growing: true as const, verifiedThroughSeq: 3, reason: 'the spend ledger kept growing while it was verified' };
    const busy = {
      getReview: (id: string) => s.getReview(id),
      getReport: (id: string) => s.getReport(id),
      listSpend: (q: Parameters<typeof s.listSpend>[0]) => s.listSpend(q),
      spendSummary: (q: Parameters<typeof s.spendSummary>[0]) => s.spendSummary(q),
      getPart: (...a: Parameters<typeof s.getPart>) => s.getPart(...a),
      verifySpend: async () => growing,
    };
    const writing = (await selfTestReviewStatus({ store: busy, agent: () => agent }, started.reviewId))!;
    expect(writing.spend).toMatchObject({ verified: false, stillWriting: true });
    const audit = (await w.audit()).filter((a) => a.target.repository === SELFTEST_OWNER + '/sample').map((a) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['approval_granted', 'execution_started']));
  });

  it('[DEPLOYOPS-002] commits are read from the build identifiers; the same head twice is refused, a new head is a new review; other repositories are not readable', async () => {
    const t = selfTestWorld();
    const parsed = parseSelfTestRequest(body({ name: 'repush' }));
    if (!parsed.ok) throw new Error(parsed.message);
    const first = await startSelfTestReview(t.deps, parsed.value);
    await expect(startSelfTestReview(t.deps, parsed.value)).rejects.toThrow(SelfTestError);
    const second = await startSelfTestReview(t.deps, { ...parsed.value, previewSha: sha(9) });
    expect(second).toMatchObject({ repository: SELFTEST_OWNER + '/repush', baseSha: sha(0), headSha: sha(9) });
    expect(second.reviewId).not.toBe(first.reviewId);
    await expect(startSelfTestReview(t.deps, { ...parsed.value, production: 'https://nothing.example', previewSha: sha(8) })).rejects.toMatchObject({ status: 422 });
    // A review of a connected repository is never served by the self-test route.
    const review = await opened(w);
    expect(await selfTestReviewStatus({ store: w.store, agent: () => w.agent }, review.id)).toBeNull();
  });
});

describe('worker: staggered browser launches', () => {
  it('[BROWSER-012, BROWSER-016] new browsers of a repository are launched at least the configured interval apart, in the order asked', () => {
    expect(launchIntervalOf({})).toBe(400);
    expect(launchIntervalOf({ BROWSER_LAUNCH_INTERVAL_MS: '500' })).toBe(500);
    const slots = new BrowserSlots(memoryKv(new Map()), { limit: 12, leaseMs: 60_000, keepAliveMs: 600_000, launchIntervalMs: 400 });
    // Twelve batches asking at the same moment: turns at 0, 400, 800, ... ms, so at most 2.5 launches a second.
    const waits = Array.from({ length: 12 }, () => slots.reserveLaunch(1000));
    expect(waits).toEqual(Array.from({ length: 12 }, (_, i) => i * 400));
    // Asked later than the last turn: no wait.
    expect(slots.reserveLaunch(1000 + 12 * 400 + 5000)).toBe(0);
  });
});

describe('worker: visual description beside classification', () => {
  it('[LIFE-013, LIFE-015, VISUAL-008] the description step runs beside classification; the verdict step does not wait for it, and one final step adds the descriptions', async () => {
    const s = stepRuntime();
    const order: string[] = [];
    let release!: () => void;
    const described = new Promise<void>((resolve) => (release = resolve));
    let publishes = 0;
    const r: ReviewSteps = {
      probeDeployments: async () => ({ ready: true }),
      runUntil: async (stage) => {
        order.push(stage);
        if (stage === 'publish') {
          publishes++;
          // The verdict went out with descriptions pending: release them now; the next publish edits once.
          if (publishes === 1) {
            release();
            return { status: 'paused' };
          }
          return { status: 'succeeded' };
        }
        return { status: 'paused' };
      },
      runVision: async () => {
        order.push('vision:start');
        await described;
        order.push('vision:end');
        return { status: 'paused' };
      },
      planned: async () => ({ scenarios: [], maxScenarios: 25, maxDerivedPerRoute: 2 }),
      runBatch: async () => ({ derived: {} }),
      chooseDerived: () => [],
      sureDerived: () => [],
      now: () => 0,
    };
    const outcome = await runReviewSteps(s.runtime, r);
    expect(outcome.status).toBe('succeeded');
    // The description step started before the step that classifies, reports and publishes the verdict, and that step
    // finished before the description did.
    expect(order.indexOf('vision:start')).toBeGreaterThan(-1);
    expect(order.indexOf('vision:start')).toBeLessThan(order.indexOf('publish'));
    expect(order.indexOf('publish')).toBeLessThan(order.indexOf('vision:end'));
    expect(order.filter((x) => x === 'classify' || x === 'report')).toEqual([]);
    expect(order.filter((x) => x === 'describe_visual')).toEqual([]);
    const names = [...s.memory.keys()];
    expect(names).toContain('stage:describe_visual');
    expect(names.indexOf('stage:publish')).toBeLessThan(names.indexOf('stage:publish:enrich'));
    expect(publishes).toBe(2);
  });
});

describe('worker: wide fan-out', () => {
  it('[BROWSER-016, LIFE-013] with a browser limit as large as the wave, every scenario runs in its own batch step, all at once', async () => {
    const s = stepRuntime();
    const sc = (id: string) => ({ id }) as unknown as Parameters<ReviewSteps['runBatch']>[1][number];
    const planned = ['a', 'b', 'c', 'd', 'e', 'f'].map(sc);
    const derived = Array.from({ length: 12 }, (_, i) => sc('d' + i));
    // Each visit finds two of them, and all of them fit.
    const foundBy = (id: string) => derived.slice(planned.findIndex((p) => p.id === id) * 2).slice(0, 2);
    const sizes: Record<string, number> = {};
    let inFlight = 0;
    let peak = 0;
    const r: ReviewSteps = {
      probeDeployments: async () => ({ ready: true }),
      runUntil: async (stage) => ({ status: stage === 'publish' ? 'succeeded' : 'paused' }),
      planned: async () => ({ scenarios: planned, maxScenarios: 25, maxDerivedPerRoute: 2 }),
      runBatch: async (name, list) => {
        sizes[name] = list.length;
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { derived: name.startsWith('w1') ? { [list[0]!.id]: foundBy(list[0]!.id) } : {} };
      },
      chooseDerived: (from, found) => from.flatMap((p) => found[p.id] ?? []),
      sureDerived: (_, found, seen) => seen.flatMap((id) => found[id] ?? []),
      now: () => 0,
      maxParallelBatches: 12,
    };
    expect((await runReviewSteps(s.runtime, r)).status).toBe('succeeded');
    expect(
      Object.entries(sizes)
        .filter(([n]) => n.startsWith('w1'))
        .map(([, n]) => n),
    ).toEqual([1, 1, 1, 1, 1, 1]);
    expect(
      Object.entries(sizes)
        .filter(([n]) => n.startsWith('w2'))
        .map(([, n]) => n),
    ).toEqual(Array.from({ length: 12 }, () => 1));
    expect(peak).toBe(12);
  });
});

describe('worker: derived scenarios start with the batch that found them', () => {
  type Sc = Parameters<ReviewSteps['runBatch']>[1][number];
  const visitOf = (route: string) => ({ id: 'visit' + route, route, viewport: 'desktop-1280', steps: [{ action: 'visit' }], priority: 50 }) as unknown as Sc;
  const derivedOf = (route: string, n: number, priority: number) => ({ id: 'derived' + route + '-' + n, route, viewport: 'desktop-1280', steps: [{}, {}], priority }) as unknown as Sc;
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /**
   * Review steps over a scripted batch runner: `found` per visit id, and how long each first-wave batch takes. With
   * `inBatch`, a batch runs what each of its visits alone makes sure itself, as the engine does, and reports it.
   */
  function scripted(planned: Sc[], found: Record<string, Sc[]>, limits: { maxScenarios: number; maxDerivedPerRoute: number }, delayOf: (name: string) => Promise<unknown>, inBatch = false) {
    const ran: Record<string, string[]> = {};
    const ranInBatch: Record<string, string[]> = {};
    const events: string[] = [];
    const r: ReviewSteps = {
      probeDeployments: async () => ({ ready: true }),
      runUntil: async (stage) => ({ status: stage === 'publish' ? 'succeeded' : 'paused' }),
      planned: async () => ({ scenarios: planned, ...limits }),
      runBatch: async (name, list) => {
        ran[name] = list.map((s) => s.id);
        events.push('start:' + name);
        await delayOf(name);
        events.push('end:' + name);
        const derived = Object.fromEntries(list.filter((s) => found[s.id]).map((s) => [s.id, found[s.id]!]));
        if (!inBatch || !name.startsWith('w1:')) return { derived };
        ranInBatch[name] = list.flatMap((s) => sureDerived(planned, { [s.id]: found[s.id] ?? [] }, [s.id], limits).map((x) => x.id));
        return { derived, ranDerived: ranInBatch[name] };
      },
      chooseDerived: (from, f, l) => chooseDerived(from, f, l).run,
      sureDerived,
      now: () => 0,
      maxParallelBatches: 12,
    };
    return { r, ran, ranInBatch, events };
  }

  it('[SCEN-010, BROWSER-009, LIFE-013] a derived scenario starts as soon as the batch that found it has finished, while a slow unrelated first-wave batch still runs', async () => {
    const planned = ['/a', '/b', '/c'].map(visitOf);
    const found: Record<string, Sc[]> = { 'visit/a': [derivedOf('/a', 1, 60), derivedOf('/a', 2, 40)], 'visit/b': [derivedOf('/b', 1, 60)], 'visit/c': [derivedOf('/c', 1, 60)] };
    let release!: () => void;
    // The batch visiting /c finishes only once the scenarios /a and /b found have run (or, failing that, after 300 ms).
    const slow = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 300);
    });
    const s = stepRuntime();
    const { r, ran, events } = scripted(planned, found, { maxScenarios: 25, maxDerivedPerRoute: 2 }, async (name) => {
      if (name === 'w1:2') return slow;
      await settle(2);
      if (['end:w2:0:0', 'end:w2:0:1', 'end:w2:1:0'].every((e) => events.includes(e))) release();
    });
    expect((await runReviewSteps(s.runtime, r)).status).toBe('succeeded');
    // The derived scenarios ran in steps named after the batch that found them, before the slow batch ended.
    expect(ran['w2:0:0']!.length + ran['w2:0:1']!.length + ran['w2:1:0']!.length).toBe(3);
    for (const name of ['w2:0:0', 'w2:0:1', 'w2:1:0']) expect(events.indexOf('end:' + name)).toBeLessThan(events.indexOf('end:w1:2'));
    // /c's own derived scenario started once /c had been visited, never before (BROWSER-009).
    expect(events.indexOf('start:w2:2:0')).toBeGreaterThan(events.indexOf('end:w1:2'));
    // Every derived scenario that is chosen ran exactly once.
    const second = Object.entries(ran)
      .filter(([name]) => name.startsWith('w2:'))
      .flatMap(([, ids]) => ids);
    expect(second.sort()).toEqual(
      Object.values(found)
        .flat()
        .map((x) => x.id)
        .sort(),
    );
  });

  it('[SCEN-010, SCEN-005, LIFE-013] under the scenario limit the same derived scenarios run in the same named steps whatever order the batches finish in, and a replay runs none again', async () => {
    // Four visits find two each; room for 7 of the 8. Each visit's best runs whatever the others find; the rest
    // compete by priority once every visit has been seen.
    const routes = ['/a', '/b', '/c', '/d'];
    const planned = routes.map(visitOf);
    const found: Record<string, Sc[]> = Object.fromEntries(routes.map((route, i) => ['visit' + route, [derivedOf(route, 1, 90 - 10 * i), derivedOf(route, 2, 10 + 10 * i)]]));
    const limits = { maxScenarios: planned.length + 7, maxDerivedPerRoute: 2 };
    const chosen = chooseDerived(planned, found, limits).run.map((x) => x.id);
    expect(chosen).toHaveLength(7);
    expect(chosen).not.toContain('derived/a-2');
    const orders = [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [2, 0, 3, 1],
      [1, 3, 0, 2],
    ];
    const finishing = (order: number[]) => (name: string) => settle(name.startsWith('w1:') ? 4 * (order.indexOf(Number(name.slice(3))) + 1) : 1);
    let reference: Record<string, string[]> | null = null;
    for (const order of orders) {
      const s = stepRuntime();
      const { r, ran, events } = scripted(planned, found, limits, finishing(order));
      expect((await runReviewSteps(s.runtime, r)).status).toBe('succeeded');
      const second = Object.entries(ran).filter(([name]) => name.startsWith('w2:'));
      // Exactly the chosen set, each once.
      expect(second.flatMap(([, ids]) => ids).sort()).toEqual([...chosen].sort());
      // Each batch's best started before the last first-wave batch finished; the rest only after it.
      const lastEnd = events.indexOf('end:w1:' + order[3]);
      for (const i of order.slice(0, 3)) expect(events.indexOf('start:w2:' + i + ':0')).toBeLessThan(lastEnd);
      for (const [name] of second.filter(([n]) => n.startsWith('w2:all:'))) expect(events.indexOf('start:' + name)).toBeGreaterThan(lastEnd);
      // The same steps, with the same scenarios, whatever the order.
      reference ??= ran;
      expect(ran).toEqual(reference);
      // A replay of the finished Workflow, its batches finishing in another order, runs no batch again.
      const replay = scripted(planned, found, limits, finishing([...order].reverse()));
      expect((await runReviewSteps(s.runtime, replay.r)).status).toBe('succeeded');
      expect(replay.ran).toEqual({});
    }
    expect(Object.keys(reference!).sort()).toEqual(['w1:0', 'w1:1', 'w1:2', 'w1:3', 'w2:0:0', 'w2:1:0', 'w2:2:0', 'w2:3:0', 'w2:all:0', 'w2:all:1', 'w2:all:2']);
  });

  it('[SCEN-010, SCEN-005, LIFE-013] what batches ran themselves is not run again: further sure ones of the batch stream, and the remainder is exactly the choice minus what already started', async () => {
    // Two batches of two visits, each visit finding two; room for 7 of the 8. A visit alone makes its best sure (run in
    // its batch); a batch's two visits together make its best three sure (one more streams); the last one chosen
    // competes until every visit has been seen.
    const routes = ['/a', '/b', '/c', '/d'];
    const planned = routes.map(visitOf);
    const found: Record<string, Sc[]> = Object.fromEntries(routes.map((route, i) => ['visit' + route, [derivedOf(route, 1, 90 - 10 * i), derivedOf(route, 2, 10 + 10 * i)]]));
    const limits = { maxScenarios: planned.length + 7, maxDerivedPerRoute: 2 };
    const chosen = chooseDerived(planned, found, limits).run.map((x) => x.id);
    let reference: unknown = null;
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const s = stepRuntime();
      const { r, ran, ranInBatch, events } = scripted(planned, found, limits, (name) => settle(name.startsWith('w1:') ? 5 * (order.indexOf(Number(name.slice(3))) + 1) : 1), true);
      expect((await runReviewSteps(s.runtime, { ...r, maxParallelBatches: 2 })).status).toBe('succeeded');
      expect(ranInBatch).toEqual({ 'w1:0': ['derived/a-1', 'derived/b-1'], 'w1:1': ['derived/c-1', 'derived/d-1'] });
      const second = Object.fromEntries(Object.entries(ran).filter(([name]) => name.startsWith('w2:')));
      expect(second).toEqual({ 'w2:0:0': ['derived/b-2'], 'w2:1:0': ['derived/d-2'], 'w2:all:0': ['derived/c-2'] });
      // In the batches, streamed or after every visit: exactly the choice, each once.
      expect([...Object.values(ranInBatch).flat(), ...Object.values(second).flat()].sort()).toEqual([...chosen].sort());
      // The streamed one started before the other first-wave batch finished.
      const firstDone = order[0]!;
      expect(events.indexOf('start:w2:' + firstDone + ':0')).toBeLessThan(events.indexOf('end:w1:' + order[1]));
      reference ??= second;
      expect(second).toEqual(reference);
    }
  });

  it('[BROWSER-012, LIFE-013] first-wave batches and the derived batches started beside them share the browser limit', async () => {
    const routes = ['/a', '/b', '/c', '/d', '/e'];
    const planned = routes.map(visitOf);
    const found: Record<string, Sc[]> = Object.fromEntries(routes.map((route) => ['visit' + route, [derivedOf(route, 1, 60), derivedOf(route, 2, 50)]]));
    let inFlight = 0;
    let peak = 0;
    const s = stepRuntime();
    const { r, ran } = scripted(planned, found, { maxScenarios: 25, maxDerivedPerRoute: 2 }, async (name) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await settle(name === 'w1:0' ? 2 : 6);
      inFlight--;
    });
    expect((await runReviewSteps(s.runtime, { ...r, maxParallelBatches: 2 })).status).toBe('succeeded');
    expect(peak).toBe(2);
    // Every derived scenario still ran, once.
    const second = Object.entries(ran)
      .filter(([name]) => name.startsWith('w2:'))
      .flatMap(([, ids]) => ids);
    expect(second.sort()).toEqual(
      Object.values(found)
        .flat()
        .map((x) => x.id)
        .sort(),
    );
  });
});

describe('worker: trusted authors and the approval comment (AUTHZ-009, GH-006, GH-007)', () => {
  const trust = (setting: string) => w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'trust: { autoApproveAuthors: ' + setting + ' }\n' });
  const botComments = () => w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot && c.body.includes('<!-- yomorai:review -->'));
  /** The `issue_comment` `edited` delivery GitHub sends when `sender` changes the App's comment from `from` to `to`. */
  const edited = (sender: string, commentId: number, from: string, to: string, senderType = 'User') => ({
    action: 'edited',
    installation,
    repository,
    sender: { login: sender, type: senderType },
    issue: { number: 7, pull_request: {} },
    comment: { id: commentId, body: to, user: { login: 'yomorai[bot]', type: 'Bot' } },
    changes: { body: { from } },
  });
  const tick = (body: string) => body.replace('- [ ] Approve', '- [x] Approve');

  it("[AUTHZ-009] the maintainer's own pull request from a branch of the repository starts without a comment, approved by policy for its SHA", async () => {
    trust('write');
    const review = await opened(w);
    expect(review).toMatchObject({ state: 'running', approval: { channel: 'policy', approver: 'dev-ada', permission: 'write', headSha: sha(1) } });
    expect(w.workflows).toEqual([review.id]);
    expect(w.github.calls).toContain('getPermission');
    expect((await w.audit()).find((r) => r.action === 'approval_granted')).toMatchObject({
      actor: { type: 'system', id: 'trust_policy' },
      target: { repository: REPO, prNumber: 7, sha: sha(1), reviewId: review.id },
      reason: 'policy:autoApproveAuthors=write;author=dev-ada;permission=write;sender=dev-ada;senderPermission=write',
    });
    expect(checksOn(w, sha(1))[0]).toMatchObject({ status: 'in_progress' });
    // A new commit: the permission is read again and the new SHA gets its own approval by policy.
    const second = await opened(w, 2);
    expect(second).toMatchObject({ state: 'running', approval: { channel: 'policy', headSha: sha(2) } });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'superseded' });
    expect(w.workflows).toEqual([review.id, second.id]);
  });

  it('[AUTHZ-009] a fork, a permission below the setting and an unreadable permission all wait for a maintainer', async () => {
    trust('write');
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), author: 'dev-ada', updatedAtMs: updated + 500 });
    const fork = await w.deliver('pull_request', prPayload('opened', 1, { head: { sha: sha(1), repo: { id: 99, full_name: 'stranger/shop' } } }));
    expect(await w.agent.getReview(fork.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null, isFork: true });

    w.github.setPermission(REPO, 'dev-ada', 'read');
    const low = await opened(w, 2);
    expect(low).toMatchObject({ state: 'pending_approval', approval: null });

    w.github.setPermission(REPO, 'dev-ada', 'write');
    w.github.getPermission = async () => {
      throw new YomoraiError('provider_unavailable', 'GitHub is not answering', { retryable: true });
    };
    const unreadable = await opened(w, 3);
    expect(unreadable).toMatchObject({ state: 'pending_approval', approval: null });
    expect(w.workflows).toEqual([]);
    expect((await w.audit()).some((r) => r.action === 'approval_granted')).toBe(false);
  });

  it("[AUTHZ-009] a push by someone below the setting to a maintainer's branch waits: the pusher's permission is read live too", async () => {
    trust('maintain');
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    // Under maintain, opening is not a push: who wrote the head is unknown, so it waits (AUTHZ-009).
    expect(await opened(w)).toMatchObject({ state: 'pending_approval', approval: null });
    // dev-ada's own push is approved by policy: the sender of a synchronize is the pusher.
    const first = await opened(w, 2);
    expect(first).toMatchObject({ state: 'running', approval: { channel: 'policy', headSha: sha(2) } });
    // A collaborator with write access pushes to dev-ada's branch: the event's sender is the pusher.
    w.github.setPermission(REPO, 'intern-ivo', 'write');
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(4), baseSha: sha(0), author: 'dev-ada', updatedAtMs: updated + 500 });
    const pushed = await w.deliver('pull_request', { ...prPayload('synchronize', 4), sender: { login: 'intern-ivo' } });
    const review = (await w.agent.getReview(pushed.body.reviewId!))!;
    expect(review).toMatchObject({ state: 'pending_approval', approval: null });
    expect(w.workflows).toEqual([first.id]);
    // The pusher's permission cannot be read: the next head waits as well.
    const read = w.github.getPermission.bind(w.github);
    w.github.getPermission = async (repo, user) => {
      if (user === 'maint-mia') throw new YomoraiError('provider_unavailable', 'GitHub is not answering', { retryable: true });
      return read(repo, user);
    };
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(5), baseSha: sha(0), author: 'dev-ada', updatedAtMs: updated + 500 });
    const unreadable = await w.deliver('pull_request', { ...prPayload('synchronize', 5), sender: { login: 'maint-mia' } });
    expect(await w.agent.getReview(unreadable.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    expect((await w.audit()).filter((r) => r.action === 'approval_granted')).toHaveLength(1);
  });

  it('[AUTHZ-009] a draft pushed by a collaborator, then marked ready for review by a maintainer, waits under maintain; under write it is approved', async () => {
    trust('maintain');
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    w.github.setPermission(REPO, 'maint-mia', 'admin');
    w.github.setPermission(REPO, 'intern-ivo', 'write');
    const draft = (action: string, headN: number, sender: string) => {
      w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(headN), baseSha: sha(0), author: 'dev-ada', updatedAtMs: updated + 500 });
      return w.deliver('pull_request', { ...prPayload(action, headN, { draft: action !== 'ready_for_review' }), sender: { login: sender } });
    };
    // dev-ada opens a draft; intern-ivo (write) pushes to it; maint-mia (admin) clicks Ready for review.
    expect((await draft('opened', 1, 'dev-ada')).body).toMatchObject({ outcome: 'not_triggered' });
    expect((await draft('synchronize', 2, 'intern-ivo')).body).toMatchObject({ outcome: 'not_triggered' });
    w.github.calls.length = 0;
    const ready = await draft('ready_for_review', 2, 'maint-mia');
    expect(ready.body).toMatchObject({ outcome: 'created' });
    expect(await w.agent.getReview(ready.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    // No permission is even read: under maintain a ready_for_review can never be approved by policy.
    expect(w.github.calls).not.toContain('getPermission');
    expect(w.workflows).toEqual([]);
    expect((await w.audit()).some((r) => r.action === 'approval_granted')).toBe(false);

    // Under write, whoever pushed a branch of this repository holds write: the same sequence is approved by policy.
    w.db.close();
    w = await world();
    trust('write');
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    w.github.setPermission(REPO, 'maint-mia', 'admin');
    w.github.setPermission(REPO, 'intern-ivo', 'write');
    await draft('opened', 1, 'dev-ada');
    await draft('synchronize', 2, 'intern-ivo');
    const readyWrite = await draft('ready_for_review', 2, 'maint-mia');
    expect(await w.agent.getReview(readyWrite.body.reviewId!)).toMatchObject({ state: 'running', approval: { channel: 'policy', headSha: sha(2) } });
  });

  it('[GH-006, GH-007] a waiting review is shown in the one comment with the SHA, the dashboard Approve link and the command; approved, the same comment says it runs', async () => {
    const review = await opened(w);
    let comments = botComments();
    expect(comments).toHaveLength(1);
    const body = comments[0]!.body;
    expect(body).toContain('Waiting for approval');
    expect(body).toContain(sha(1));
    expect(body).toContain('[Approve in the dashboard](https://yomorai.example.com/acme/shop/reviews/' + review.id + ')');
    expect(body).toContain('/yomorai approve ' + sha(1).slice(0, 7));
    expect(body).toContain('- [ ] Approve and run the review of');
    // The check keeps its approve button.
    expect(checksOn(w, sha(1))[0]!.actions).toHaveLength(1);

    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)))).body).toMatchObject({ outcome: 'approved_and_started' });
    comments = botComments();
    expect(comments).toHaveLength(1);
    expect(comments[0]!.id).toBe(w.github.commentsOn(REPO, 7).find((c) => c.authorIsBot)!.id);
    expect(comments[0]!.body).toContain('Review running');
    expect(comments[0]!.body).toContain('approved by maint\\-mia');
  });

  it('[GH-006] ticking the checkbox approves as the maintainer who ticked it, through the same checks as the command', async () => {
    const review = await opened(w);
    const comment = botComments()[0]!;
    const res = await w.deliver('issue_comment', edited('maint-mia', comment.id, comment.body, tick(comment.body)));
    expect(res.body).toMatchObject({ outcome: 'approved_and_started', reviewId: review.id });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'running', approval: { approver: 'maint-mia', permission: 'maintain', channel: 'comment', headSha: sha(1) } });
    expect(w.workflows).toEqual([review.id]);
    expect(botComments()).toHaveLength(1);
    expect(botComments()[0]!.body).toContain('Review running');
  });

  it('[GH-006] a tick by someone without permission is refused, explained and unticked; the author cannot tick their own', async () => {
    const review = await opened(w);
    const comment = { ...botComments()[0]! };
    // GitHub stores the ticked box before it sends the event.
    w.github.commentsOn(REPO, 7).find((c) => c.id === comment.id)!.body = tick(comment.body);
    const res = await w.deliver('issue_comment', edited('triage-tom', comment.id, comment.body, tick(comment.body)));
    expect(res.body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect(await w.agent.getReview(review.id)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(botComments()[0]!.body).toContain('- [ ] Approve and run the review of');
    expect(w.github.commentsOn(REPO, 7).at(-1)!.body).toContain('Yomorai did not act on the last command from triage\\-tom');
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    expect((await w.deliver('issue_comment', edited('dev-ada', comment.id, comment.body, tick(comment.body)))).body).toMatchObject({ outcome: 'denied', reason: 'self_approval_not_allowed' });
    expect(w.workflows).toEqual([]);
  });

  it('[GH-006, LIFE-004] a redelivered tick is processed once: the refusal is not explained twice, an approval not repeated', async () => {
    const review = await opened(w);
    const comment = { ...botComments()[0]! };
    const refused = edited('triage-tom', comment.id, comment.body, tick(comment.body));
    expect((await w.deliver('issue_comment', refused, { delivery: 'tick-1' })).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    const replies = () => w.github.commentsOn(REPO, 7).filter((c) => c.body.includes('did not act on the last command from triage'));
    const after = replies().length;
    expect(after).toBeGreaterThan(0);
    const calls = w.github.calls.length;
    expect((await w.deliver('issue_comment', refused, { delivery: 'tick-1' })).body).toMatchObject({ outcome: 'duplicate' });
    expect(replies()).toHaveLength(after);
    expect(w.github.calls.length).toBe(calls);
    // The maintainer's tick, delivered twice: one approval, one start.
    const approved = edited('maint-mia', comment.id, comment.body, tick(comment.body));
    expect((await w.deliver('issue_comment', approved, { delivery: 'tick-2' })).body).toMatchObject({ outcome: 'approved_and_started', reviewId: review.id });
    expect((await w.deliver('issue_comment', approved, { delivery: 'tick-2' })).body).toMatchObject({ outcome: 'duplicate' });
    expect(w.workflows).toEqual([review.id]);
    expect((await w.audit()).filter((r) => r.action === 'approval_granted')).toHaveLength(1);
  });

  it('[GH-006] a tick for a superseded SHA, an edit by the App, and a look-alike comment are ignored', async () => {
    await opened(w);
    const old = botComments()[0]!.body;
    const second = await opened(w, 2);
    const comment = botComments()[0]!;
    // The box of the first commit, ticked after the push.
    expect((await w.deliver('issue_comment', edited('maint-mia', comment.id, old, tick(old)))).body).toMatchObject({ outcome: 'ignored', reason: 'sha_not_head' });
    // The App's own edit.
    expect((await w.deliver('issue_comment', edited('yomorai[bot]', comment.id, comment.body, tick(comment.body), 'Bot'))).body).toMatchObject({ outcome: 'ignored', reason: 'edit_by_bot' });
    // Another bot's comment with the same checkbox.
    expect((await w.deliver('issue_comment', edited('maint-mia', comment.id + 1000, comment.body, tick(comment.body)))).body).toMatchObject({ outcome: 'ignored', reason: 'not_own_comment' });
    expect(await w.agent.getReview(second.id)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(w.workflows).toEqual([]);
  });

  it('[GH-007] with no DASHBOARD_URL the links use the origin the deployment was reached at, and the workflow is given it', async () => {
    expect(dashboardUrlOf('', 'https://yomorai.example.workers.dev/webhooks/github')).toBe('https://yomorai.example.workers.dev');
    expect(dashboardUrlOf(undefined, 'https://yomorai.example.workers.dev/api/reviews')).toBe('https://yomorai.example.workers.dev');
    expect(dashboardUrlOf('https://dash.example.com', 'https://yomorai.example.workers.dev/x')).toBe('https://dash.example.com');
    expect(dashboardUrlOf('', null)).toBeNull();
    w.ctx.dashboardUrl = dashboardUrlOf('', 'https://yomorai.example.workers.dev/webhooks/github');
    const starts: (StartOptions | undefined)[] = [];
    const startExecution = w.agent.startExecution.bind(w.agent);
    w.agent.startExecution = (id, options) => {
      starts.push(options);
      return startExecution(id, options);
    };
    const base = w.ctx.agent;
    w.ctx.agent = (r) => ({ ...base(r), startExecution: (id, options) => w.agent.startExecution(id, options) });
    const review = await opened(w);
    expect(botComments()[0]!.body).toContain('(https://yomorai.example.workers.dev/acme/shop/reviews/' + review.id + ')');
    expect(checksOn(w, sha(1))[0]!.detailsUrl).toBe('https://yomorai.example.workers.dev/acme/shop/reviews/' + review.id);
    await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)));
    expect(starts).toEqual([{ dashboardUrl: 'https://yomorai.example.workers.dev' }]);
  });

  it('[GH-007] through the request path, a webhook reaching the deployment at an origin links its check and comment there, unless DASHBOARD_URL is set', async () => {
    // The Worker's own selection of a host per environment and origin (index.ts uses `hostsByOrigin` the same way).
    const index = readFileSync(new URL('../../apps/worker/src/index.ts', import.meta.url), 'utf8');
    expect(index).toContain('hostsByOrigin(partsOf, (env: Env) => env.DASHBOARD_URL)');
    expect(index).toContain('hostOf(await appEnvOf(env), url.origin)');
    type Env = { DASHBOARD_URL?: string };
    const hostOf = hostsByOrigin(
      (_env: Env) => ({
        store: w.store,
        blobs: w.evidence,
        clock: w.clock,
        logger: noopLogger,
        sessions: { authenticate: async () => null } as unknown as Sessions,
        settings: { GITHUB_WEBHOOK_SECRET: SECRET },
        agent: (r: string) => w.ctx.agent(r),
        ledgerUsage: async () => ({}),
        githubFor: async () => w.github,
        has: { browser: true, ai: false, performance: false },
      }),
      (env) => env.DASHBOARD_URL,
    );
    const post = async (env: Env, url: string, headN: number) => {
      w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(headN), baseSha: sha(0), title: 'Round the primary button', author: 'dev-ada', updatedAtMs: updated + 500 });
      const body = JSON.stringify(prPayload(headN === 1 ? 'opened' : 'synchronize', headN));
      const request = new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'delivery-' + ++seq, 'x-hub-signature-256': await signWebhookBody(SECRET, body) },
        body,
      });
      const entry = hostOf(env, new URL(request.url).origin);
      // DEPLOY-008: the Worker's host is a hosted deployment.
      expect(entry.host.hosted).toBe(true);
      const res = await createApi(requestScoped(entry.host, entry.parts)).fetch(request);
      expect(res.status).toBe(200);
      return (await w.agent.getReview(((await res.json()) as { reviewId: string }).reviewId))!;
    };
    const links = (headN: number, base: string, review: Review) => {
      expect(checksOn(w, sha(headN)).at(-1)!.detailsUrl).toBe(base + '/acme/shop/reviews/' + review.id);
      const comment = w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot && c.body.includes('<!-- yomorai:review -->'))[0]!.body;
      expect(comment).toContain('[Approve in the dashboard](' + base + '/acme/shop/reviews/' + review.id + ')');
    };

    // DASHBOARD_URL empty: the origin the webhook reached, on each origin the deployment answers at.
    const unset: Env = { DASHBOARD_URL: '' };
    links(1, 'https://yomorai.example.workers.dev', await post(unset, 'https://yomorai.example.workers.dev/webhooks/github', 1));
    links(2, 'https://review.example.org', await post(unset, 'https://review.example.org/webhooks/github', 2));
    // DASHBOARD_URL set: it wins over the origin.
    links(3, 'https://dash.example.com', await post({ DASHBOARD_URL: 'https://dash.example.com' }, 'https://yomorai.example.workers.dev/webhooks/github', 3));
  });
});

describe('worker: re-run and starting a review from GitHub (LIFE-019, AUTHZ-010, GH-010, DASH-010)', () => {
  /** The pull request as GitHub reports it now: head `headN`, updated after every event delivered so far. */
  const head = (headN = 1, over: Record<string, unknown> = {}) =>
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(headN), baseSha: sha(0), title: 'Round the primary button', author: 'dev-ada', updatedAtMs: (updated += 1000), ...over });

  /** The head's review, approved by a maintainer and run to completion through the engine: its check is the finished report. */
  async function finished(): Promise<Review> {
    const review = await opened(w);
    w.github.setFiles(REPO, sha(1), { 'src/App.tsx': 'export const App = () => null;\n', 'package.json': '{"name":"shop"}' });
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai approve ' + sha(1)))).body.outcome).toBe('approved_and_started');
    const prepared = await prepareReview({ github: w.github, store: w.store, inputs: w.inputs, logger: noopLogger }, (await w.agent.getReview(review.id))!);
    if (!prepared.ok) throw new Error(prepared.message);
    expect(await runPrepared(w.ports(), w.inputs, prepared.inputKey)).toEqual({ status: 'succeeded' });
    const done = (await w.agent.getReview(review.id))!;
    expect(done.state).toBe('succeeded');
    head();
    return done;
  }

  const checkOf = (reviewId: string) => w.github.checkRuns.find((c) => c.externalId === 'yomorai:' + reviewId);
  const botComments = () => w.github.commentsOn(REPO, 7).filter((c) => c.authorIsBot);
  const statusComment = () => botComments().find((c) => c.body.includes('<!-- yomorai:review -->'))!.body;
  const replies = () => botComments().filter((c) => c.body.includes('<!-- yomorai:command -->'));

  /** The dashboard API of this deployment, signed in as `login` (permission read live from GitHub). */
  function dashboard(login: string) {
    const host = createWorkerHost({
      store: w.store,
      blobs: w.evidence,
      clock: w.clock,
      logger: noopLogger,
      sessions: { authenticate: async () => ({ login, avatarUrl: null, via: 'session' }) } as unknown as Sessions,
      settings: { GITHUB_WEBHOOK_SECRET: SECRET },
      agent: (r: string) => w.ctx.agent(r),
      ledgerUsage: async () => ({}),
      githubFor: async () => w.github,
      has: { browser: true, ai: false, performance: false },
      dashboardUrl: 'https://yomorai.example.com',
      permissionCacheMs: 0,
    });
    const api = createApi(host);
    return async (prNumber = 7) => {
      const res = await api.fetch(
        new Request('https://yomorai.example.com/api/repos/acme/shop/reviews', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prNumber }) }),
      );
      return { status: res.status, body: (await res.json()) as StartReviewResponse };
    };
  }

  const rerequest = (source: 'check_run' | 'check_suite', actor: string, review: Review | null, headN = 1) =>
    source === 'check_run'
      ? {
          action: 'rerequested',
          installation,
          repository,
          sender: { login: actor, type: 'User' },
          check_run: { id: 9, name: CHECK_NAME, head_sha: sha(headN), external_id: review ? 'yomorai:' + review.id : 'yomorai:not-reviewed:7', pull_requests: [{ number: 7 }] },
        }
      : { action: 'rerequested', installation, repository, sender: { login: actor, type: 'User' }, check_suite: { id: 10, head_sha: sha(headN), pull_requests: [{ number: 7 }] } };

  const press = (actor: string, identifier: string, externalId: string, headN = 1, prs: { number: number }[] = [{ number: 7 }]) => ({
    action: 'requested_action',
    installation,
    repository,
    sender: { login: actor },
    requested_action: { identifier },
    check_run: { id: 5, head_sha: sha(headN), external_id: externalId, pull_requests: prs },
  });

  it('[LIFE-019, AUTHZ-010, GH-010, DASH-010] a maintainer re-runs a finished review from the dashboard: a new review starts, and its check and the comment show it at once', async () => {
    w.github.setPermission(REPO, 'maint-mia', 'maintain');
    const old = await finished();
    expect(checkOf(old.id)!.actions).toEqual([runAgainAction(sha(1), 7)]);
    const oldConclusion = checkOf(old.id)!.conclusion;
    const commentsBefore = botComments().length;
    const started = await dashboard('maint-mia')();
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ created: true, rerun: true, outcome: 'started', state: 'running' });
    expect(started.body.message).toContain('again');
    const fresh = (await w.agent.getReview(started.body.reviewId))!;
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({ trigger: 'rerun', state: 'running', target: old.target, approval: { approver: 'maint-mia', channel: 'dashboard', headSha: sha(1) } });
    expect(w.workflows).toEqual([old.id, fresh.id]);
    // The finished review and its check are history; the new review has its own check, in progress.
    expect(await w.agent.getReview(old.id)).toEqual(old);
    // Its check keeps its conclusion and result, says it was superseded by the re-run, links it, and loses Run again.
    expect(checkOf(old.id)).toMatchObject({ status: 'completed', conclusion: oldConclusion, title: 'Superseded by a re-run of this commit', actions: [] });
    expect(checkOf(old.id)!.summary).toContain('/acme/shop/reviews/' + started.body.reviewId);
    expect(checkOf(fresh.id)).toMatchObject({ status: 'in_progress', title: 'Review in progress', headSha: sha(1) });
    // One consolidated comment, now about the new review.
    expect(botComments()).toHaveLength(commentsBefore);
    expect(statusComment()).toContain('Review running');
    expect(statusComment()).toContain('/acme/shop/reviews/' + fresh.id);
    expect(await w.agent.currentReview(7)).toMatchObject({ id: fresh.id });
    expect((await w.audit()).map((r) => r.action)).toEqual(expect.arrayContaining(['review_rerun', 'approval_granted', 'execution_started']));
    // A second click finds the running review: nothing new.
    const again = await dashboard('maint-mia')();
    expect(again.body).toMatchObject({ reviewId: fresh.id, created: false, outcome: 'already_running', state: 'running' });
    expect(again.body.message).toContain('already running');
    expect(await w.agent.listReviews(7)).toHaveLength(2);
    expect(w.workflows).toEqual([old.id, fresh.id]);
  });

  it('[AUTHZ-010, DASH-010, GH-006] a collaborator re-runs from the dashboard: the new review waits, and the check and the comment show how a maintainer approves it', async () => {
    w.github.setPermission(REPO, 'wri-wes', 'write');
    const old = await finished();
    const res = await dashboard('wri-wes')();
    expect(res.body).toMatchObject({ created: true, rerun: true, outcome: 'waiting_for_approval', state: 'pending_approval' });
    expect(res.body.message).toContain('waiting for a maintainer');
    expect(res.body.message).toContain('maintain');
    expect(w.workflows).toEqual([old.id]);
    expect(checkOf(res.body.reviewId)).toMatchObject({ conclusion: 'action_required', actions: [expect.objectContaining({ identifier: ('approve:' + sha(1)).slice(0, 20) })] });
    expect(statusComment()).toContain('Waiting for approval');
    // The maintainer approves the waiting re-run through the check's button.
    expect((await w.deliver('check_run', press('maint-mia', ('approve:' + sha(1)).slice(0, 20), 'yomorai:' + res.body.reviewId))).body).toMatchObject({ outcome: 'approved_and_started' });
    expect(w.workflows).toEqual([old.id, res.body.reviewId]);
  });

  it("[LIFE-019, LIFE-004, GH-010, AUTHZ-010] GitHub's Re-run of the check run and of the check suite run the head again once, and only for a maintainer", async () => {
    const old = await finished();
    // The author's Re-run (an admin, without self-approval), then a collaborator's: refused, explained, nothing created.
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    const refused = await w.deliver('check_run', rerequest('check_run', 'dev-ada', old), { delivery: 'rr-0' });
    expect(refused.body).toMatchObject({ outcome: 'denied', reason: 'self_approval_not_allowed' });
    w.github.setPermission(REPO, 'wri-wes', 'write');
    expect((await w.deliver('check_run', rerequest('check_run', 'wri-wes', old), { delivery: 'rr-00' })).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    // One reply comment, rewritten for the latest refusal.
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.body).toContain('needs maintain permission');
    expect(await w.agent.listReviews(7)).toHaveLength(1);
    expect((await w.deliver('check_run', rerequest('check_run', 'wri-wes', old), { delivery: 'rr-00' })).body).toMatchObject({ outcome: 'duplicate' });

    // The maintainer's Re-run of the check run.
    const one = await w.deliver('check_run', rerequest('check_run', 'maint-mia', old), { delivery: 'rr-1' });
    expect(one.body).toMatchObject({ outcome: 'approved_and_started', reason: 'rerun' });
    const second = (await w.agent.getReview(one.body.reviewId!))!;
    expect(second).toMatchObject({ trigger: 'rerun', state: 'running', approval: { approver: 'maint-mia', channel: 'check_run' } });
    expect(checkOf(second.id)).toMatchObject({ status: 'in_progress' });
    // Redelivered: nothing new.
    expect((await w.deliver('check_run', rerequest('check_run', 'maint-mia', old), { delivery: 'rr-1' })).body).toMatchObject({ outcome: 'duplicate' });
    // Pressed again while it runs: the running review, nothing new.
    expect((await w.deliver('check_run', rerequest('check_run', 'maint-mia', second), { delivery: 'rr-2' })).body).toMatchObject({ outcome: 'existing', reviewId: second.id });
    expect(w.workflows).toEqual([old.id, second.id]);

    // Re-run all checks after the second review was cancelled: a third review.
    expect((await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai cancel'))).body).toMatchObject({ outcome: 'cancelled' });
    head();
    const suite = await w.deliver('check_suite', rerequest('check_suite', 'maint-mia', null), { delivery: 'rs-1' });
    expect(suite.body).toMatchObject({ outcome: 'approved_and_started' });
    expect((await w.deliver('check_suite', rerequest('check_suite', 'maint-mia', null), { delivery: 'rs-1' })).body).toMatchObject({ outcome: 'duplicate' });
    expect((await w.agent.listReviews(7)).map((r) => r.state).sort()).toEqual(['cancelled', 'running', 'succeeded']);
    expect(w.workflows).toHaveLength(3);
    // Another App's check run is not ours.
    expect(
      (await w.deliver('check_run', { ...rerequest('check_run', 'maint-mia', old), check_run: { id: 11, name: 'CI', head_sha: sha(1), external_id: 'build', pull_requests: [] } })).body,
    ).toMatchObject({
      outcome: 'ignored',
      reason: 'not_our_check',
    });
  });

  it('[GH-010, LIFE-019] Run again on the finished check reviews that commit again; on an older commit, or for another commit, it starts nothing', async () => {
    const old = await finished();
    const id = runActionIdentifier(sha(1), 7);
    expect((await w.deliver('check_run', press('maint-mia', 'run:' + sha(2).slice(0, 16), 'yomorai:' + old.id))).body).toMatchObject({ outcome: 'ignored', reason: 'action_does_not_match_check' });
    expect((await w.deliver('check_run', press('maint-mia', id, 'yomorai:' + old.id), { delivery: 'ra-1' })).body).toMatchObject({ outcome: 'approved_and_started' });
    expect((await w.agent.currentReview(7))!).toMatchObject({ trigger: 'rerun', state: 'running', approval: { channel: 'check_run' } });
    expect((await w.deliver('check_run', press('maint-mia', id, 'yomorai:' + old.id), { delivery: 'ra-1' })).body).toMatchObject({ outcome: 'duplicate' });
    // A push moves the head: Run again on the old commit's check reviews nothing and names the head.
    await opened(w, 2);
    head(2);
    expect((await w.deliver('check_run', press('maint-mia', id, 'yomorai:' + old.id))).body).toMatchObject({ outcome: 'ignored', reason: 'sha_not_head' });
    expect(replies().at(-1)!.body).toContain(sha(2).slice(0, 7));
    expect((await w.agent.listReviews(7)).filter((r) => r.target.headSha === sha(1))).toHaveLength(2);
  });

  it('[GH-010, LIFE-010, AUTHZ-010] a commit no trigger reviewed gets one neutral check with Run review; a collaborator is refused on the check, a maintainer starts it', async () => {
    head(1, { isDraft: true });
    const draft = prPayload('opened', 1);
    (draft.pull_request as { draft: boolean }).draft = true;
    expect((await w.deliver('pull_request', draft)).body).toMatchObject({ outcome: 'not_triggered', reason: 'draft' });
    const notReviewed = () => w.github.checkRuns.filter((c) => c.externalId === 'yomorai:not-reviewed:7' && c.headSha === sha(1));
    expect(notReviewed()).toHaveLength(1);
    expect(notReviewed()[0]).toMatchObject({ name: CHECK_NAME, status: 'completed', conclusion: 'neutral', title: 'Not reviewed yet: ' + sha(1).slice(0, 7) });
    expect(notReviewed()[0]!.summary).toContain('draft');
    expect(notReviewed()[0]!.actions).toEqual([{ label: 'Run review', description: 'Review this commit now', identifier: runActionIdentifier(sha(1), 7) }]);
    // The same commit again (reopened): still one check run.
    const reopened = prPayload('reopened', 1);
    (reopened.pull_request as { draft: boolean }).draft = true;
    await w.deliver('pull_request', reopened);
    expect(notReviewed()).toHaveLength(1);
    expect(await w.agent.listReviews()).toEqual([]);

    head(1, { isDraft: true });
    expect((await w.deliver('check_run', press('dev-ada', runActionIdentifier(sha(1), 7), 'yomorai:not-reviewed:7'))).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect(notReviewed()[0]!.summary).toContain('**Not started:**');
    expect(notReviewed()[0]!.summary).toContain('dev\\-ada');
    expect(await w.agent.listReviews()).toEqual([]);
    expect((await w.deliver('check_run', press('maint-mia', runActionIdentifier(sha(1), 7), 'yomorai:not-reviewed:7'))).body).toMatchObject({ outcome: 'approved_and_started' });
    const review = (await w.agent.currentReview(7))!;
    expect(review).toMatchObject({ state: 'running', approval: { approver: 'maint-mia', channel: 'check_run' } });
    expect(checkOf(review.id)).toMatchObject({ status: 'in_progress' });
    expect(w.workflows).toEqual([review.id]);
    // The not-reviewed check is retired: it points to the review and has no button.
    expect(notReviewed()).toHaveLength(1);
    expect(notReviewed()[0]).toMatchObject({ conclusion: 'neutral', title: 'Reviewed in the Yomorai check', actions: [] });
  });

  it('[AUTHZ-010, LIFE-010, LIFE-004] /yomorai review starts a review only for someone who may approve; a collaborator is told once and nothing is created; a fork works for a maintainer', async () => {
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'triggers: { events: [] }\n' });
    head();
    expect((await w.deliver('pull_request', prPayload('opened', 1))).body).toMatchObject({ outcome: 'not_triggered' });
    head();
    const asked = commentPayload('dev-ada', '/yomorai review');
    expect((await w.deliver('issue_comment', asked, { delivery: 'cmd-1' })).body).toMatchObject({ outcome: 'denied', reason: 'insufficient_permission' });
    expect((await w.deliver('issue_comment', asked, { delivery: 'cmd-1' })).body).toMatchObject({ outcome: 'duplicate' });
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.body).toContain('needs maintain permission');
    expect(w.github.calls.filter((c) => c === 'upsertComment')).toHaveLength(1);
    expect(await w.agent.listReviews()).toEqual([]);
    expect((await w.audit()).find((r) => r.action === 'approval_denied')).toMatchObject({ actor: { id: 'dev-ada' }, reason: 'insufficient_permission;request:comment' });

    const mia = commentPayload('maint-mia', '/yomorai review');
    const started = await w.deliver('issue_comment', mia, { delivery: 'cmd-2' });
    expect(started.body).toMatchObject({ outcome: 'approved_and_started' });
    expect(await w.agent.getReview(started.body.reviewId!)).toMatchObject({ trigger: 'command', state: 'running', approval: { approver: 'maint-mia', channel: 'comment' } });
    expect((await w.deliver('issue_comment', mia, { delivery: 'cmd-2' })).body).toMatchObject({ outcome: 'duplicate' });
    expect(w.workflows).toEqual([started.body.reviewId]);
    expect(checkOf(started.body.reviewId!)).toMatchObject({ status: 'in_progress' });

    // A fork's pull request, a new head: the maintainer's command is their approval of that commit.
    const fork = { repo: { id: 99, full_name: 'someone/shop' } };
    head(2, { isFork: true });
    const forkPayload = prPayload('synchronize', 2);
    (forkPayload.pull_request as { head: unknown }).head = { sha: sha(2), ...fork };
    await w.deliver('pull_request', forkPayload);
    head(2, { isFork: true });
    const forked = await w.deliver('issue_comment', commentPayload('maint-mia', '/yomorai review'));
    expect(forked.body).toMatchObject({ outcome: 'approved_and_started' });
    expect(await w.agent.getReview(forked.body.reviewId!)).toMatchObject({ isFork: true, target: { headSha: sha(2) }, state: 'running', approval: { approver: 'maint-mia' } });
  });
  /** The host's own start-review path, as the API calls it after checking the caller's access. */
  const hostFor = () =>
    createWorkerHost({
      store: w.store,
      blobs: w.evidence,
      clock: w.clock,
      logger: noopLogger,
      sessions: { authenticate: async () => null } as unknown as Sessions,
      settings: { GITHUB_WEBHOOK_SECRET: SECRET },
      agent: (r: string) => w.ctx.agent(r),
      ledgerUsage: async () => ({}),
      githubFor: async () => w.github,
      has: { browser: true, ai: false, performance: false },
      dashboardUrl: 'https://yomorai.example.com',
      permissionCacheMs: 0,
    });
  const tokenOf = (scopes: string[]) => ({ login: 'ci-bot-token', avatarUrl: null, via: 'token' as const, tokenScopes: scopes, tokenRepository: REPO });

  it('[AUTHZ-010] an API token requests a review that waits; only a token with the approve scope approves, with the permission that scope stands for', async () => {
    // With the approver minimum lowered to write, a review-scoped token (which stands for write) must still not approve.
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'trust: { minApproverPermission: write }\n' });
    const old = await finished();
    const reviewOnly = await hostFor().startReview(REPO, { prNumber: 7 }, tokenOf(['read', 'review']));
    expect(reviewOnly).toMatchObject({ created: true, rerun: true, outcome: 'waiting_for_approval', state: 'pending_approval' });
    expect(await w.agent.getReview(reviewOnly.reviewId)).toMatchObject({ approval: null });
    expect(w.workflows).toEqual([old.id]);
    // The approve scope approves the waiting review, recorded as the API channel with the minimum it stands for.
    const approving = await hostFor().startReview(REPO, { prNumber: 7 }, tokenOf(['read', 'review', 'approve']));
    expect(approving).toMatchObject({ reviewId: reviewOnly.reviewId, created: false, outcome: 'started', state: 'running' });
    expect(await w.agent.getReview(reviewOnly.reviewId)).toMatchObject({ approval: { approver: 'ci-bot-token', channel: 'api', permission: 'write' } });
    expect(w.workflows).toEqual([old.id, reviewOnly.reviewId]);
  });

  it('[AUTHZ-010, AUTHZ-005] a dashboard request for a fork pull request is refused with the reason when forks are not reviewed; nothing waits', async () => {
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'trust: { forks: { allow: false } }\n' });
    await w.store.putState('installation:' + REPO, String(INSTALLATION));
    head(1, { isFork: true });
    await expect(hostFor().startReview(REPO, { prNumber: 7 }, { login: 'maint-mia', avatarUrl: null, via: 'session' })).rejects.toMatchObject({
      code: 'not_authorized',
      message: 'This repository does not run reviews for pull requests from forks.',
    });
    expect(await w.agent.listReviews(7)).toEqual([]);
  });

  it('[GH-010, LIFE-020] the not-reviewed check is retired when the commit gets a review: marked ready, or labelled; its record goes with it', async () => {
    const notReviewed = () => w.github.checkRuns.filter((c) => c.externalId === 'yomorai:not-reviewed:7' && c.headSha === sha(1));
    const record = (n: number) => w.store.getState('not-reviewed:' + REPO + '#7@' + sha(n));
    head(1, { isDraft: true });
    const draft = prPayload('opened', 1);
    (draft.pull_request as { draft: boolean }).draft = true;
    await w.deliver('pull_request', draft);
    expect(notReviewed()[0]).toMatchObject({ title: 'Not reviewed yet: ' + sha(1).slice(0, 7), actions: [expect.objectContaining({ label: 'Run review' })] });
    expect(await record(1)).toBe('open');
    head();
    const ready = await w.deliver('pull_request', prPayload('ready_for_review', 1));
    expect(ready.body).toMatchObject({ outcome: 'created' });
    expect(checkOf(ready.body.reviewId!)).toMatchObject({ conclusion: 'action_required' });
    expect(await record(1)).toBeNull();
    expect(notReviewed()).toHaveLength(1);
    expect(notReviewed()[0]).toMatchObject({ title: 'Reviewed in the Yomorai check', actions: [] });
    expect(notReviewed()[0]!.summary).toContain('/acme/shop/reviews/' + ready.body.reviewId);

    // A label trigger: the unlabelled commit is not reviewed; once labelled, the next delivery for it (reopened)
    // creates the review and retires the check.
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'triggers: { labels: [review-me] }\n' });
    const notReviewed2 = () => w.github.checkRuns.filter((c) => c.externalId === 'yomorai:not-reviewed:7' && c.headSha === sha(2));
    head(2);
    expect((await w.deliver('pull_request', prPayload('synchronize', 2))).body).toMatchObject({ outcome: 'not_triggered', reason: 'labels' });
    expect(notReviewed2()[0]).toMatchObject({ title: 'Not reviewed yet: ' + sha(2).slice(0, 7) });
    head(2, { labels: ['review-me'] });
    const labelled = await w.deliver('pull_request', prPayload('reopened', 2, { labels: [{ name: 'review-me' }] }));
    expect(labelled.body).toMatchObject({ outcome: 'created' });
    expect(notReviewed2()[0]).toMatchObject({ title: 'Reviewed in the Yomorai check', actions: [] });
  });

  it('[GH-010, AUTHZ-010] Run review on a fork pull request works: the button names the pull request, which the check run does not list', async () => {
    head(1, { isFork: true, isDraft: true });
    const draft = prPayload('opened', 1);
    (draft.pull_request as { draft: boolean; head: unknown }).draft = true;
    (draft.pull_request as { head: unknown }).head = { sha: sha(1), repo: { id: 99, full_name: 'someone/shop' } };
    await w.deliver('pull_request', draft);
    head(1, { isFork: true, isDraft: true });
    const check = w.github.checkRuns.find((c) => c.externalId === 'yomorai:not-reviewed:7')!;
    const identifier = check.actions![0]!.identifier;
    expect(identifier).toBe(runActionIdentifier(sha(1), 7));
    // GitHub sends a fork head's check run without pull requests. Even a check whose external id names no pull
    // request (as the first version wrote it) is acted on: the button names it.
    const res = await w.deliver('check_run', press('maint-mia', identifier, 'yomorai:not-reviewed', 1, []));
    expect(res.body).toMatchObject({ outcome: 'approved_and_started' });
    expect(await w.agent.getReview(res.body.reviewId!)).toMatchObject({ isFork: true, state: 'running', target: { prNumber: 7, headSha: sha(1) } });
    // A button naming a pull request whose head is another commit starts nothing.
    head(1, { isFork: true });
    w.github.setPullRequest({ repository: REPO, number: 8, headSha: sha(3), baseSha: sha(0), updatedAtMs: (updated += 1000) });
    expect((await w.deliver('check_run', press('maint-mia', runActionIdentifier(sha(1), 8), 'yomorai:not-reviewed:8', 1, []))).body).toMatchObject({ outcome: 'ignored', reason: 'sha_not_head' });
    expect(await w.agent.listReviews(8)).toEqual([]);
  });

  it('[GH-010, DEPLOY-008] with a configuration the deployment cannot run, Re-run, Run again and /yomorai review start nothing and say why; Re-run of the configuration check reads it again', async () => {
    const old = await finished();
    const invalid = CONFIG.replace('    readiness: { buildIdPath: /build-id, timeoutSeconds: 5 }\n', '');
    expect(invalid).not.toBe(CONFIG);
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': invalid });
    head();
    for (const [event, payload] of [
      ['check_run', rerequest('check_run', 'maint-mia', old)],
      ['check_suite', rerequest('check_suite', 'maint-mia', null)],
      ['check_run', press('maint-mia', runActionIdentifier(sha(1), 7), 'yomorai:' + old.id)],
      ['issue_comment', commentPayload('maint-mia', '/yomorai review')],
    ] as const) {
      expect((await w.deliver(event, payload)).body, event).toMatchObject({ outcome: 'invalid_config', reason: 'environments.preview.discovery.0' });
    }
    expect(await w.agent.listReviews(7)).toHaveLength(1);
    expect(replies().at(-1)!.body).toContain('cannot be run by this deployment');
    const configCheck = () => w.github.checkRuns.find((c) => c.externalId === 'yomorai:config' && c.headSha === sha(1))!;
    expect(configCheck()).toMatchObject({ conclusion: 'failure', title: 'Configuration cannot verify the preview' });

    // GitHub's Re-run of the configuration check: read again, still invalid, written again; never a review.
    const configRerun = { ...rerequest('check_run', 'maint-mia', old), check_run: { id: 12, name: CHECK_NAME, head_sha: sha(1), external_id: 'yomorai:config', pull_requests: [{ number: 7 }] } };
    expect((await w.deliver('check_run', configRerun)).body).toMatchObject({ outcome: 'invalid_config' });
    // Fixed on the default branch: the check says so and the commit gets the not-reviewed check with Run review; nothing starts.
    w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG });
    expect((await w.deliver('check_run', configRerun)).body).toMatchObject({ outcome: 'config_ok' });
    expect(configCheck()).toMatchObject({ conclusion: 'neutral', title: 'Configuration can run now', actions: [] });
    expect(w.github.checkRuns.find((c) => c.externalId === 'yomorai:not-reviewed:7' && c.headSha === sha(1))).toMatchObject({ actions: [expect.objectContaining({ label: 'Run review' })] });
    expect(await w.agent.listReviews(7)).toHaveLength(1);
    // Re-run of the unconfigured check is not a review check either.
    expect(checkKind(CHECK_NAME, 'yomorai:unconfigured')).toBe('unconfigured');
    expect(checkKind(CHECK_NAME, 'yomorai:config')).toBe('config');
    expect(checkKind(CHECK_NAME, 'yomorai:not-reviewed:7')).toBe('not_reviewed');
    expect(checkKind(CHECK_NAME, 'yomorai:' + old.id)).toBe('review');
    expect(checkKind('CI', 'yomorai:' + old.id)).toBeNull();
  });

  it('[LIFE-004, AUTHZ-010] a refusal is written once per person and commit; deliveries are remembered only in the bounded delivery memory', async () => {
    w.github.setPermission(REPO, 'wri-wes', 'write');
    const old = await finished();
    const upserts = () => w.github.calls.filter((c) => c === 'upsertComment').length;
    expect((await w.deliver('check_run', rerequest('check_run', 'wri-wes', old))).body).toMatchObject({ outcome: 'denied' });
    const after = upserts();
    // Pressed again (new deliveries): the same refusal for the same commit is not written again.
    expect((await w.deliver('check_run', rerequest('check_run', 'wri-wes', old))).body).toMatchObject({ outcome: 'denied' });
    expect((await w.deliver('check_run', press('wri-wes', runActionIdentifier(sha(1), 7), 'yomorai:' + old.id))).body).toMatchObject({ outcome: 'denied' });
    expect(upserts()).toBe(after);
    expect(replies()).toHaveLength(1);
    // Someone else's refusal is written.
    w.github.setPermission(REPO, 'tri-tom', 'triage');
    await w.deliver('check_run', rerequest('check_run', 'tri-tom', old));
    expect(upserts()).toBe(after + 1);
    expect(replies()[0]!.body).toContain('tri-tom'.replace('-', '\\-'));
    // No per-delivery record is kept outside the coordinator's bounded memory.
    expect(w.db.prepare("SELECT count(*) AS n FROM host_state WHERE key LIKE 'delivery:request:%'").get()).toEqual({ n: 0 });
  });
});
