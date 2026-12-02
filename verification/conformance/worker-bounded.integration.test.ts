/**
 * The Worker's work per request, per webhook and per retention run, counted: every call to the database driver
 * and to the R2 bucket is one subrequest of the invocation, and a Worker invocation may make at most 1000.
 */
import { describe, expect, it } from 'vitest';
import { createApi, type ApiHost, type Identity } from '@yomorai/api';
import { ManualClock, type GitHubPort } from '@yomorai/core';
import type { MeResponse } from '@yomorai/schemas';
import { signWebhookBody } from '@yomorai/security';
import { SqlMetadataStore, type SqlDriver } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { R2BlobStore, type R2BucketLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { requestScoped } from '../../apps/worker/src/host.ts';
import { installationKey } from '../../apps/worker/src/repo-config.ts';
import { RETENTION_RUN, runRetention } from '../../apps/worker/src/retention-run.ts';
import type { Sessions } from '../../apps/worker/src/session.ts';
import { handleWebhook, type RepoAgentPort } from '../../apps/worker/src/webhook.ts';
import { sampleEvidence, T0_MS, DAY_MS } from '../../packages/storage/src/testing.ts';

const SECRET = 'webhook-secret-for-tests';

/** A migrated store whose driver counts its calls. */
async function countedStore(clock: { now(): number }) {
  const inner = nodeSqliteDriver(':memory:');
  const calls = { all: 0, run: 0, batch: 0, statements: 0 };
  const driver: SqlDriver = {
    all: (sql, params) => (calls.all++, inner.all(sql, params)),
    run: (sql, params) => (calls.run++, inner.run(sql, params)),
    batch: (statements) => (calls.batch++, (calls.statements += statements.length), inner.batch(statements)),
  };
  const store = new SqlMetadataStore(driver, { clock });
  await store.migrate();
  const reset = () => Object.assign(calls, { all: 0, run: 0, batch: 0, statements: 0 });
  reset();
  return { store, calls, total: () => calls.all + calls.run + calls.batch, reset, close: () => inner.close() };
}

function countingBucket() {
  const keys = new Set<string>();
  const calls = { head: 0, get: 0, put: 0, delete: 0, deletedKeys: 0, largestDelete: 0 };
  const bucket: R2BucketLike = {
    head: async (key) => (calls.head++, keys.has(key) ? {} : null),
    get: async () => (calls.get++, null),
    put: async (key) => (calls.put++, keys.add(key), {}),
    delete: async (k) => {
      const list = typeof k === 'string' ? [k] : k;
      calls.delete++;
      calls.deletedKeys += list.length;
      calls.largestDelete = Math.max(calls.largestDelete, list.length);
      for (const key of list) keys.delete(key);
    },
  };
  return { bucket, calls, total: () => calls.head + calls.get + calls.put + calls.delete };
}

describe('Worker: bounded work', () => {
  it('[STORE-009] a nightly run over a backlog of 6000 expired items in 40 repositories stays under 1000 subrequests and the next runs finish it', async () => {
    const clock = { now: () => T0_MS };
    const db = await countedStore(clock);
    const r2 = countingBucket();
    const blobs = new R2BlobStore(r2.bucket);
    const rows = 6000;
    for (let i = 0; i < rows; i++) {
      await db.store.putEvidence(
        sampleEvidence({ id: 'ev-' + i, sha256: i.toString(16).padStart(64, '0'), expiresAt: new Date(T0_MS + DAY_MS).toISOString(), metadata: { repository: 'acme/r' + (i % 40) } }),
      );
    }
    const now = T0_MS + 2 * DAY_MS;
    clock.now = () => now;
    let left = rows;
    for (let run = 1; left > 0; run++) {
      db.reset();
      Object.assign(r2.calls, { head: 0, get: 0, put: 0, delete: 0, deletedKeys: 0 });
      const result = await runRetention({ store: db.store, blobs, now });
      const subrequests = db.total() + r2.total();
      expect(subrequests, 'run ' + run).toBeLessThan(500);
      expect(r2.calls.largestDelete).toBeLessThanOrEqual(1000);
      expect(result.expired).toBeLessThanOrEqual(RETENTION_RUN.passes * RETENTION_RUN.limit);
      expect(result.expired).toBeGreaterThan(0);
      left -= result.expired;
      expect(result.more, 'run ' + run).toBe(left > 0);
      expect(run).toBeLessThan(5);
    }
    expect(await db.store.listExpiredEvidence(new Date(now).toISOString(), 10)).toEqual([]);
    // Every repository got one audit record per pass it was handled in, never one per row.
    expect((await db.store.listAudit({ limit: 500 })).length).toBeLessThan(rows / 10);
    db.close();
  });

  it('[DASH-012] the repositories of a signed-in user are recorded with one read and one write, once per request, through an API built once', async () => {
    const clock = new ManualClock();
    const db = await countedStore(clock);
    const N = 50;
    const reposOf = (login: string) => Array.from({ length: N }, (_, i) => ({ repository: login + '/repo-' + i, installationId: String(1000 + i) }));
    let listings = 0;
    const sessions = {
      repositories: async (request: Request) => {
        listings++;
        return reposOf(request.headers.get('x-user')!);
      },
    } as unknown as Sessions;
    const base = {
      store: db.store,
      clock,
      logger: noopLogger,
      authenticate: async (request: Request): Promise<Identity | null> => {
        const login = request.headers.get('x-user');
        return login ? { login, avatarUrl: null, via: 'session' } : null;
      },
      permissionFor: async () => 'read' as const,
      coordinator: () => ({ minApproverPermission: async () => 'maintain' as const }),
    } as unknown as ApiHost;
    // One stored installation is already right, one is stale.
    await db.store.putStates([
      [installationKey('ada/repo-0'), '1000'],
      [installationKey('ada/repo-1'), 'old'],
    ]);
    db.reset();
    const api = createApi(requestScoped(base, { sessions, store: db.store, logger: noopLogger }));
    const me = (user: string) => api.request('http://worker.test/api/me', { headers: { 'x-user': user } });

    const ada = await me('ada');
    const bob = await me('bob');
    const adaRepos = ((await ada.json()) as MeResponse).repositories.map((r) => r.repository);
    const bobRepos = ((await bob.json()) as MeResponse).repositories.map((r) => r.repository);
    expect(adaRepos).toEqual(reposOf('ada').map((r) => r.repository));
    expect(bobRepos).toEqual(reposOf('bob').map((r) => r.repository));
    expect(listings).toBe(2);
    // Per request: one read of the installations and one transaction for the changed ones (the schema is read once, by the first).
    expect(db.calls.batch).toBe(2);
    expect(db.calls.statements).toBe(Math.ceil((N - 1) / 30) + Math.ceil(N / 30));
    expect(db.calls.all - 2).toBe(2 * 1);
    expect(await db.store.getState(installationKey('ada/repo-1'))).toBe('1001');
    expect(await db.store.getState(installationKey('bob/repo-49'))).toBe('1049');

    // A request that is not signed in has no repositories of a session, whatever the API saw before.
    expect(await requestScoped(base, { sessions, store: db.store, logger: noopLogger }).repositories({ login: 'ada', avatarUrl: null, via: 'session' })).toEqual([]);
    db.close();
  });

  it('[STORE-006] an installation event of 120 repositories is recorded in one transaction, and removed repositories lose their cache in one', async () => {
    const clock = new ManualClock();
    const db = await countedStore(clock);
    const repos = Array.from({ length: 120 }, (_, i) => ({ full_name: 'acme/repo-' + i }));
    const deliver = async (event: string, payload: unknown) => {
      const body = JSON.stringify(payload);
      return handleWebhook(
        {
          secret: SECRET,
          store: db.store,
          clock,
          logger: noopLogger,
          dashboardUrl: null,
          githubFor: () => ({}) as GitHubPort,
          agent: () => ({}) as RepoAgentPort,
        },
        new TextEncoder().encode(body),
        new Headers({ 'x-github-event': event, 'x-github-delivery': 'd-' + event, 'x-hub-signature-256': await signWebhookBody(SECRET, body) }),
      );
    };
    db.reset();
    expect((await deliver('installation', { action: 'created', installation: { id: 77, account: { login: 'acme' } }, repositories: repos })).status).toBe(200);
    expect(db.calls.batch).toBe(1);
    expect(db.calls.run).toBe(0);
    expect(await db.store.getState(installationKey('acme/repo-119'))).toBe('77');

    db.reset();
    const removed = repos.slice(0, 100);
    expect((await deliver('installation_repositories', { action: 'removed', installation: { id: 77, account: { login: 'acme' } }, repositories_removed: removed })).status).toBe(200);
    expect(db.calls.run + db.calls.batch).toBe(1);
    db.close();
  });
});
