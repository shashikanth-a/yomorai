/**
 * A fresh self-hosted installation, as far as it can run without a
 * Cloudflare account and a GitHub App (DEPLOYOPS-002).
 *
 * `yomorai init --cloudflare` runs every provisioning step against a stand-in
 * for wrangler that does locally what wrangler does remotely: it creates an
 * empty database, applies the migrations directory named in wrangler.jsonc
 * (and nothing else), and records each secret it reads on stdin. The Worker's
 * own code then runs on that database: a pull request arrives through the
 * webhook signed with the App's webhook secret, waits for approval, is approved
 * by a maintainer, runs and receives its check.
 *
 * Not covered: the real wrangler, the GitHub App created on the setup page
 * (one-click-setup.integration.test.ts), workerd, Browser Run and
 * `yomorai doctor` against the deployed Worker.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import { FakeGitHub } from '@yomorai/github';
import { CHECK_NAME } from '@yomorai/reporting';
import { signWebhookBody } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike, type D1ResultLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import { R2BlobStore, type R2BucketLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { memoryKv } from '../../apps/worker/src/kv.ts';
import { LedgerCore } from '../../apps/worker/src/ledger-core.ts';
import { RepoCore } from '../../apps/worker/src/repo-core.ts';
import { prepareReview, runPrepared } from '../../apps/worker/src/review-run.ts';
import { handleWebhook, type WebhookContext } from '../../apps/worker/src/webhook.ts';
import { sha } from '../../packages/core/src/testing.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const WORKER_URL = 'https://yomorai.example.workers.dev';
const REPO = 'acme/shop';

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

function fakeR2(): R2BucketLike {
  const objects = new Map<string, Uint8Array>();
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

/** Each step succeeds and nothing differs between environments. */
function scriptedBrowser(): BrowserProvider & { executions: ExecutionRequest[] } {
  const executions: ExecutionRequest[] = [];
  return {
    name: 'scripted',
    executions,
    async execute(request): Promise<ExecutionResult> {
      executions.push(request);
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
    async close() {},
  };
}

/** What wrangler would do, done locally. */
function localWrangler() {
  const state = { databases: new Map<string, DatabaseSync>(), buckets: new Set<string>(), secrets: new Map<string, string>(), deployed: false, applied: [] as string[], commands: [] as string[] };
  const wranglerConfig = readFileSync(join(root, 'apps', 'worker', 'wrangler.jsonc'), 'utf8');
  const migrationsDir = /"migrations_dir":\s*"([^"]+)"/.exec(wranglerConfig)![1]!;
  const runner = async (command: string, args: string[], input?: string) => {
    state.commands.push([command, ...args].join(' '));
    if (command !== 'wrangler') return { code: 0, stdout: '', stderr: '' };
    const [a, b, c] = args;
    if (a === 'd1' && b === 'create') state.databases.set(c!, new DatabaseSync(':memory:'));
    else if (a === 'r2' && b === 'bucket' && c === 'create') state.buckets.add(args[3]!);
    // CLI-009: the value arrives on stdin, as wrangler reads it when no terminal is attached.
    else if (a === 'secret' && b === 'put') state.secrets.set(c!, (input ?? '').trimEnd());
    else if (a === 'd1' && b === 'migrations' && c === 'apply') {
      const db = state.databases.get(args[3]!);
      if (!db) return { code: 1, stdout: '', stderr: 'no such database' };
      const dir = join(root, 'apps', 'worker', migrationsDir);
      for (const file of readdirSync(dir)
        .filter((f) => f.endsWith('.sql'))
        .sort()) {
        db.exec(readFileSync(join(dir, file), 'utf8'));
        state.applied.push(file);
      }
    } else if (a === 'deploy') state.deployed = true;
    else return { code: 1, stdout: '', stderr: 'unexpected wrangler command' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { state, runner };
}

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('fresh installation', () => {
  it('[DEPLOYOPS-002] init provisions everything, the migrated database serves the Worker, and a pull request gets its check after approval', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-install-'));
    const wrangler = localWrangler();
    const out: string[] = [];
    const code = await runCli(['init', '--cloudflare', '--yes', '--dir', dir, '--worker-url', WORKER_URL], {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => out.push(s) },
      env: { HOME: dir },
      cwd: dir,
      fetch,
      run: (command, args, opts) => wrangler.runner(command, args, opts.input),
    });
    expect(code, out.join('')).toBe(0);
    const { state } = wrangler;
    // Every resource the quick start names was created, the schema applied and the Worker deployed; doctor runs last.
    expect([...state.databases.keys()]).toEqual(['yomorai']);
    expect([...state.buckets]).toEqual(['yomorai-evidence']);
    // CLI-009: the secrets the Worker needs before its setup page, generated, set through stdin and never printed.
    expect([...state.secrets.keys()]).toEqual(['SETUP_TOKEN', 'SESSION_SECRET', 'YOMORAI_CREDENTIALS_KEY']);
    for (const value of state.secrets.values()) {
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      expect(out.join('')).not.toContain(value);
    }
    expect(readFileSync(join(dir, '.config', 'yomorai', 'yomorai', 'setup-token'), 'utf8').trim()).toBe(state.secrets.get('SETUP_TOKEN'));
    expect(out.join('')).toContain(WORKER_URL + '/setup');
    expect(state.applied.length).toBeGreaterThan(0);
    expect(state.deployed).toBe(true);
    expect(state.commands.at(-1)).toBe('yomorai doctor --url ' + WORKER_URL);
    const manifest = JSON.parse(readFileSync(join(dir, '.yomorai', 'github-app-manifest.json'), 'utf8')) as {
      hook_attributes: { url: string };
      default_events: string[];
      default_permissions: Record<string, string>;
    };
    expect(manifest.hook_attributes.url).toBe(WORKER_URL + '/webhooks/github');
    expect(manifest.default_events).toEqual(expect.arrayContaining(['pull_request', 'issue_comment', 'check_run']));
    expect(manifest.default_permissions).toMatchObject({ checks: 'write', pull_requests: 'write' });

    // The Worker on the database exactly as wrangler left it: no migration of its own.
    const db = state.databases.get('yomorai')!;
    const clock = new ManualClock();
    const store = new SqlMetadataStore(d1Driver(fakeD1(db)), { clock });
    expect(await store.schemaStatus()).toMatchObject({ upToDate: true });
    const github = new FakeGitHub().setRepository(REPO, { isOrgRepo: true, defaultBranch: 'main' });
    github.setFiles(REPO, 'main', { 'yomorai.config.yaml': readFileSync(join(dir, 'yomorai.config.yaml'), 'utf8') });
    github.setPermission(REPO, 'maint-mia', 'maintain');
    const ids = new SequentialIds();
    const workflows: string[] = [];
    const agent = new RepoCore({ kv: memoryKv(new Map()), store, clock, ids, logger: noopLogger, startWorkflow: async (r) => void workflows.push(r.id), broadcast: () => {} });
    // The GitHub App, and with it the webhook secret, is created on the setup page (one-click-setup.integration.test.ts).
    const secret = 'webhook-secret-of-the-app-created-at-setup';
    const ctx: WebhookContext = { secret, store, clock, logger: noopLogger, dashboardUrl: WORKER_URL, githubFor: () => github, agent: () => agent };
    let n = 0;
    const deliver = async (event: string, payload: unknown, key = secret) => {
      const body = JSON.stringify(payload);
      return handleWebhook(ctx, new TextEncoder().encode(body), new Headers({ 'x-github-event': event, 'x-github-delivery': 'd-' + ++n, 'x-hub-signature-256': await signWebhookBody(key, body) }));
    };

    // A delivery signed with anything but the installed secret is refused.
    const prPayload = {
      action: 'opened',
      installation: { id: 42 },
      repository: { full_name: REPO, id: 1 },
      sender: { login: 'dev-ada' },
      pull_request: {
        number: 7,
        state: 'open',
        draft: false,
        updated_at: '2026-11-30T10:00:01.000Z',
        user: { login: 'dev-ada' },
        labels: [],
        head: { sha: sha(1), repo: { id: 1, full_name: REPO } },
        base: { sha: sha(0), ref: 'main', repo: { id: 1, full_name: REPO } },
      },
    };
    github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), title: 'Round the primary button', author: 'dev-ada', updatedAtMs: Date.UTC(2026, 10, 30, 10, 0, 1) });
    expect((await deliver('pull_request', prPayload, 'some-other-secret')).status).toBe(401);

    const opened = await deliver('pull_request', prPayload);
    expect(opened.status).toBe(200);
    const reviewId = opened.body.reviewId!;
    expect((await agent.getReview(reviewId))!.state).toBe('pending_approval');
    expect(github.checkRuns.filter((c) => c.headSha === sha(1) && c.name === CHECK_NAME).at(-1)).toMatchObject({ conclusion: 'action_required' });

    const approve = await deliver('issue_comment', {
      action: 'created',
      installation: { id: 42 },
      repository: { full_name: REPO, id: 1 },
      sender: { login: 'maint-mia', type: 'User' },
      issue: { number: 7, pull_request: {} },
      comment: { id: 99, body: '/yomorai approve ' + sha(1), user: { login: 'maint-mia', type: 'User' } },
    });
    expect(approve.body).toMatchObject({ outcome: 'approved_and_started', reviewId });
    expect(workflows).toEqual([reviewId]);

    // The repository's preview provider has deployed the head commit, as the starter configuration expects.
    const deployment = github.addDeployment(REPO, { sha: sha(1), environment: 'Preview' });
    github.addDeploymentStatus(REPO, deployment.id, 'success', 'https://preview.example.com');

    // The workflow step: the review runs on the bindings and publishes its check on the reviewed commit.
    const bucket = fakeR2();
    const inputs = new R2BlobStore(bucket, 'review-inputs/sha256/');
    const prepared = await prepareReview({ github, store, inputs, logger: noopLogger }, (await agent.getReview(reviewId))!);
    if (!prepared.ok) throw new Error(prepared.message);
    const ledger = new LedgerCore(memoryKv(new Map()));
    const browser = scriptedBrowser();
    const outcome = await runPrepared(
      {
        store,
        blobs: new R2BlobStore(bucket),
        secrets: { get: async (name) => state.secrets.get(name) ?? null },
        github,
        browser,
        performance: null,
        coordinator: {
          checkpoint: (id) => agent.checkpoint(id),
          stageStarted: (id, s) => agent.stageStarted(id, s),
          stageFinished: (id, s, o) => agent.stageFinished(id, s, o),
          fail: (id, f) => agent.fail(id, f),
          cancel: (i) => agent.cancel(i),
          authorizePublication: (id) => agent.authorizePublication(id),
          complete: (id, o) => agent.complete(id, o),
          setPartial: (id) => agent.setPartial(id),
          awaitHumanAuth: (id) => agent.awaitHumanAuth(id),
          resumeFromHumanAuth: (id, a) => agent.resumeFromHumanAuth(id, a),
        },
        ledger: { reserve: async (i) => ledger.reserve(i), settle: async (op, usd) => ledger.settle(op, usd), releaseAll: async (id) => void ledger.releaseAll(id) },
        clock,
        ids,
        logger: noopLogger,
        fetch: (async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === '/build-id') return new Response(url.hostname.startsWith('preview') ? sha(1) : sha(0));
          return new Response('<html><title>Shop</title></html>', { headers: { 'content-type': 'text/html' } });
        }) as typeof fetch,
        installationId: '42',
        secretValues: [...state.secrets.values()],
        settings: {},
        dashboardUrl: WORKER_URL,
        models: { visual: null, reasoning: null },
        sleep: async () => {},
      },
      inputs,
      prepared.inputKey,
    );
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'succeeded' });
    expect(browser.executions.length).toBeGreaterThan(0);
    const check = github.checkRuns.filter((c) => c.headSha === sha(1) && c.name === CHECK_NAME).at(-1)!;
    expect(check.status).toBe('completed');
    expect(check.conclusion).toMatch(/success|neutral/);
    expect((await store.getReport(reviewId))!.target.headSha).toBe(sha(1));
    expect(await store.verifyAudit()).toMatchObject({ ok: true });
    db.close();
  }, 60_000);
});
