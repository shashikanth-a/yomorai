/**
 * Storage contract: one suite, run against every metadata backend (SQLite in
 * memory, SQLite on a file that is reopened, and the D1 driver on a D1
 * look-alike) and every blob backend (memory, filesystem, R2 look-alike).
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSpendView, type BlobStore } from '@yomorai/core';
import { RepoConfig, YomoraiError, type AuditInput } from '@yomorai/schemas';
import { canonicalJson, sha256Hex } from '@yomorai/security';
import {
  assertSchemaCurrent,
  blobStatus,
  CHAIN_CATCH_UP_ROUNDS,
  deleteBlobs,
  EXPECTED_SCHEMA_VERSION,
  evidenceExpiredAt,
  expireEvidence,
  expiryFor,
  exportReview,
  MemoryBlobStore,
  MIGRATIONS,
  putVerified,
  readTar,
  readVerified,
  SqlMetadataStore,
  verifyExport,
  type MemoryBlobObject,
  type Migration,
  type SqlDriver,
  type SqlValue,
} from '@yomorai/storage';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike, type D1ResultLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import { R2BlobStore, type R2BucketLike, type R2ObjectLike, type R2PutOptionsLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { FileBlobStore } from '../../packages/adapters-node/src/storage/file-blob-store.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';
import {
  bytesOf,
  DAY_MS,
  sampleCandidate,
  sampleEvidence,
  sampleFinding,
  sampleIntent,
  sampleReport,
  sampleReview,
  sampleScenario,
  sampleUsage,
  T0,
  T0_MS,
} from '../../packages/storage/src/testing.ts';

/* ------------------------------------------------------------ helpers */

const clockAt = (ms: number) => ({
  t: ms,
  now(): number {
    return this.t;
  },
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof YomoraiError ? error.code : `unexpected: ${String(error)}`;
  }
  return 'no error';
}

const iso = (ms: number): string => new Date(ms).toISOString();

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

const auditInput = (over: Partial<AuditInput> = {}): AuditInput => ({
  actor: { type: 'user', id: 'maint-mia' },
  action: 'approval_granted',
  target: { repository: 'acme/shop', prNumber: 7, sha: 'b'.repeat(40), reviewId: 'rev-1' },
  outcome: 'success',
  reason: 'approved',
  ...over,
});

/* ------------------------------------------------- metadata backends */

/**
 * A D1 look-alike on node:sqlite. Like D1 it has no interactive
 * transactions: only `batch` is atomic, and transaction statements and
 * `undefined` parameters are refused.
 */
function fakeD1(db: DatabaseSync): D1DatabaseLike {
  const bound = new WeakMap<D1PreparedStatementLike, { sql: string; values: unknown[] }>();
  const check = (sql: string, values: unknown[]): SQLInputValue[] => {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(sql)) throw new Error('D1_ERROR: transaction statements are not supported');
    if (values.some((v) => v === undefined)) throw new Error('D1_TYPE_ERROR: undefined is not a supported value');
    return values as SQLInputValue[];
  };
  const execute = (sql: string, values: unknown[]): D1ResultLike => ({
    results: [],
    meta: { changes: Number(db.prepare(sql).run(...check(sql, values)).changes) },
  });
  const statement = (sql: string, values: unknown[] = []): D1PreparedStatementLike => {
    const s: D1PreparedStatementLike = {
      bind: (...v: unknown[]) => statement(sql, v),
      all: async <T>() => ({ results: db.prepare(sql).all(...check(sql, values)) as T[], meta: { changes: 0 } }),
      run: async () => execute(sql, values),
    };
    bound.set(s, { sql, values });
    return s;
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => {
          const b = bound.get(s);
          if (!b) throw new Error('unknown statement');
          return execute(b.sql, b.values);
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

interface MetadataBackend {
  /** A driver on the same data; for the file backend the database is closed and opened again. */
  open(): SqlDriver;
  close(): void;
}

const metadataBackends: [string, () => MetadataBackend][] = [
  [
    'node:sqlite in memory',
    () => {
      const driver = nodeSqliteDriver(':memory:');
      return { open: () => driver, close: () => driver.close() };
    },
  ],
  [
    'node:sqlite file, reopened',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'yomorai-meta-'));
      let driver: ReturnType<typeof nodeSqliteDriver> | null = null;
      return {
        open: () => {
          driver?.close();
          driver = nodeSqliteDriver(join(dir, 'metadata.sqlite'));
          return driver;
        },
        close: () => {
          driver?.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  ],
  [
    'd1Driver on a D1 look-alike',
    () => {
      const db = new DatabaseSync(':memory:');
      const d1 = fakeD1(db);
      return { open: () => d1Driver(d1), close: () => db.close() };
    },
  ],
];

describe.each(metadataBackends)('metadata store contract: %s', (_name, create) => {
  let backend: MetadataBackend;
  let clock: ReturnType<typeof clockAt>;
  let raw: SqlDriver;

  /** A new store on freshly (re)opened storage. */
  const reopen = (options: { secretValues?: string[]; migrations?: readonly Migration[] } = {}): SqlMetadataStore => {
    raw = backend.open();
    return new SqlMetadataStore(raw, { clock, ...options });
  };
  const migrated = async (options: { secretValues?: string[] } = {}): Promise<SqlMetadataStore> => {
    const store = reopen(options);
    await store.migrate();
    return store;
  };

  beforeEach(() => {
    backend = create();
    clock = clockAt(T0_MS);
  });
  afterEach(() => backend.close());

  /* ------------------------------------------------------- migrations */

  it('[DEPLOYOPS-005] a database with no migrations applied is reported as behind and refused', async () => {
    const store = reopen();
    expect(await store.schemaStatus()).toEqual({ current: 0, expected: EXPECTED_SCHEMA_VERSION, upToDate: false });
    expect(await codeOf(assertSchemaCurrent(store))).toBe('schema_out_of_date');
  });

  it('[DEPLOYOPS-005] migrations apply once, in order, and are recorded', async () => {
    const store = reopen();
    expect(await store.migrate()).toBe(EXPECTED_SCHEMA_VERSION);
    expect(await store.migrate()).toBe(EXPECTED_SCHEMA_VERSION);
    const again = reopen();
    expect(await again.schemaStatus()).toEqual({ current: EXPECTED_SCHEMA_VERSION, expected: EXPECTED_SCHEMA_VERSION, upToDate: true });
    await expect(assertSchemaCurrent(again)).resolves.toBeUndefined();
    expect(await raw.all('SELECT version, applied_at FROM schema_version')).toEqual(MIGRATIONS.map((m) => ({ version: m.version, applied_at: T0 })));
  });

  it('[DEPLOYOPS-005] a database one migration behind is not up to date until the migration is applied', async () => {
    await migrated();
    const next: Migration = { version: EXPECTED_SCHEMA_VERSION + 1, name: 'next', statements: ['CREATE TABLE next_feature (id TEXT PRIMARY KEY)'] };
    const newer = reopen({ migrations: [...MIGRATIONS, next] });
    expect(await newer.schemaStatus()).toEqual({ current: EXPECTED_SCHEMA_VERSION, expected: EXPECTED_SCHEMA_VERSION + 1, upToDate: false });
    const error = await assertSchemaCurrent(newer).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(YomoraiError);
    expect((error as YomoraiError).code).toBe('schema_out_of_date');
    expect((error as YomoraiError).details).toEqual({ current: EXPECTED_SCHEMA_VERSION, expected: EXPECTED_SCHEMA_VERSION + 1 });
    expect(await newer.migrate()).toBe(EXPECTED_SCHEMA_VERSION + 1);
    await expect(assertSchemaCurrent(newer)).resolves.toBeUndefined();
  });

  it('[DEPLOYOPS-005] a failing migration is rolled back completely', async () => {
    await migrated();
    const broken: Migration = {
      version: EXPECTED_SCHEMA_VERSION + 1,
      name: 'broken',
      statements: ['CREATE TABLE half_done (id TEXT PRIMARY KEY)', 'CREATE TABLE reviews (id TEXT)'],
    };
    const store = reopen({ migrations: [...MIGRATIONS, broken] });
    await expect(store.migrate()).rejects.toThrow(/rolled back/);
    expect((await store.schemaStatus()).current).toBe(EXPECTED_SCHEMA_VERSION);
    expect(await raw.all("SELECT name FROM sqlite_master WHERE name = 'half_done'")).toEqual([]);
  });

  /* --------------------------------------------------------- metadata */

  it('[STORE-001] review metadata is written to the database and read back after reopening', async () => {
    const store = await migrated();
    const review = sampleReview();
    await store.saveReview(review);
    await store.saveIntent('rev-1', sampleIntent());
    await store.saveScenarios('rev-1', [sampleScenario(), sampleScenario({ id: 'sc-2', name: 'Second' })]);
    await store.saveFindings('rev-1', [sampleFinding(), sampleFinding({ id: 'F-002' })]);
    await store.saveGaps('rev-1', [{ kind: 'axe', environment: 'preview', scenarioId: 'sc-1', checkpoint: 'final', reason: 'timeout' }]);
    await store.saveDeployments('rev-1', [
      { environment: 'preview', url: 'https://preview.example.com/', provider: 'static', deploymentId: 'dep-1', sha: 'b'.repeat(40), source: 'config', readyAt: null },
    ]);
    await store.saveReport(sampleReport());
    await store.saveTestCandidates([sampleCandidate()]);
    await store.putState('coordinator:acme/shop', '{"n":1}');

    const after = reopen();
    expect(await after.getReview('rev-1')).toEqual(review);
    expect(await after.getReview('rev-missing')).toBeNull();
    expect(await after.getIntent('rev-1')).toEqual(sampleIntent());
    expect((await after.listScenarios('rev-1')).map((s) => s.id)).toEqual(['sc-1', 'sc-2']);
    expect((await after.listFindings('rev-1')).map((f) => f.id)).toEqual(['F-001', 'F-002']);
    expect(await after.listGaps('rev-1')).toHaveLength(1);
    expect((await after.listDeployments('rev-1'))[0]?.deploymentId).toBe('dep-1');
    expect(await after.getReport('rev-1')).toEqual(sampleReport());
    expect(await after.getTestCandidate('tc-1')).toEqual(sampleCandidate());
    expect(await after.listTestCandidates({ repository: 'acme/shop' })).toHaveLength(1);
    expect(await after.listTestCandidates({ repository: 'acme/other' })).toHaveLength(0);
    expect(await after.getState('coordinator:acme/shop')).toBe('{"n":1}');
    expect(await after.getState('missing')).toBeNull();

    // Saving a list again replaces it; saving a review again updates it.
    await after.saveFindings('rev-1', [sampleFinding({ id: 'F-003' })]);
    await after.saveReview({ ...review, state: 'running', updatedAt: iso(T0_MS + 1000) });
    expect((await after.listFindings('rev-1')).map((f) => f.id)).toEqual(['F-003']);
    expect((await after.getReview('rev-1'))?.state).toBe('running');
  });

  it('[STORE-001] records that do not match their schema are refused on write', async () => {
    const store = await migrated();
    expect(await codeOf(store.saveReview({ ...sampleReview(), state: 'nonsense' } as never))).toBe('invalid_input');
    expect(await codeOf(store.putEvidence({ ...sampleEvidence(), sha256: 'short' }))).toBe('invalid_input');
    expect(await codeOf(store.saveFindings('rev-1', [{ ...sampleFinding(), confidence: 2 }]))).toBe('invalid_input');
    expect(await store.getReview('rev-1')).toBeNull();
  });

  it('[STORE-001] reviews are listed newest first, page by page, with an opaque cursor', async () => {
    const store = await migrated();
    for (let i = 1; i <= 5; i++) {
      await store.saveReview(sampleReview({ id: `rev-${i}`, createdAt: iso(T0_MS + i * 1000), target: { ...sampleReview().target, prNumber: i % 2 === 0 ? 8 : 7 } }));
    }
    await store.saveReview(sampleReview({ id: 'rev-other', target: { ...sampleReview().target, repository: 'acme/other' } }));

    const first = await store.listReviews({ repository: 'acme/shop', limit: 2 });
    expect(first.items.map((r) => r.id)).toEqual(['rev-5', 'rev-4']);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.listReviews({ repository: 'acme/shop', limit: 2, cursor: first.nextCursor });
    expect(second.items.map((r) => r.id)).toEqual(['rev-3', 'rev-2']);
    const third = await store.listReviews({ repository: 'acme/shop', limit: 2, cursor: second.nextCursor });
    expect(third.items.map((r) => r.id)).toEqual(['rev-1']);
    expect(third.nextCursor).toBeNull();

    expect((await store.listReviews({ repository: 'acme/shop', prNumber: 8 })).items.map((r) => r.id)).toEqual(['rev-4', 'rev-2']);
    expect(await codeOf(store.listReviews({ repository: 'acme/shop', cursor: 'not a cursor' }))).toBe('invalid_input');
  });

  it('[STORE-001] usage is summarised per meter and subject and per review for one month', async () => {
    const store = await migrated();
    await store.appendUsage(
      [
        sampleUsage({ id: 'u1', quantity: 10, costUsd: 0.25 }),
        sampleUsage({ id: 'u2', quantity: 5, costUsd: 0.125 }),
        sampleUsage({ id: 'u3', reviewId: 'rev-2', meter: 'model_input_tokens', subject: 'model-a', quantity: 1000, costUsd: 0.5 }),
        sampleUsage({ id: 'u4', at: '2026-12-01T00:00:00.000Z', costUsd: 9 }),
      ],
      'acme/shop',
    );
    await store.appendUsage([sampleUsage({ id: 'u1', quantity: 10, costUsd: 0.25 })], 'acme/shop'); // a retry is not counted twice
    await store.appendUsage([sampleUsage({ id: 'u5', costUsd: 7 })], 'acme/other');

    expect(await store.usageSummary('acme/shop', '2026-11')).toEqual({
      repository: 'acme/shop',
      month: '2026-11',
      totalUsd: 0.875,
      byMeter: [
        { meter: 'browser_seconds', subject: 'local-chromium', quantity: 15, costUsd: 0.375 },
        { meter: 'model_input_tokens', subject: 'model-a', quantity: 1000, costUsd: 0.5 },
      ],
      byReview: [
        { reviewId: 'rev-1', costUsd: 0.375 },
        { reviewId: 'rev-2', costUsd: 0.5 },
      ],
    });
    expect((await store.usageSummary('acme/shop', '2026-10')).totalUsd).toBe(0);
    expect(await codeOf(store.usageSummary('acme/shop', 'November'))).toBe('invalid_input');
  });

  it('[LIFE-008] a completed stage result is stored durably and returned instead of running the stage again', async () => {
    const store = await migrated();
    expect(await store.get('rev-1', 'compare')).toBeNull();
    await store.put('rev-1', 'compare', { observations: 3, nested: [1, { a: null }] });
    await store.put('rev-1', 'publish', undefined);
    const after = reopen();
    expect(await after.get('rev-1', 'compare')).toEqual({ value: { observations: 3, nested: [1, { a: null }] } });
    expect(await after.get('rev-1', 'publish')).toEqual({ value: null });
    expect(await after.get('rev-2', 'compare')).toBeNull();
  });

  /* --------------------------------------------------------- evidence */

  it('[STORE-003] an overwrite attempt is refused and the original evidence is kept', async () => {
    const store = await migrated();
    const original = sampleEvidence();
    await store.putEvidence(original);
    await expect(store.putEvidence(sampleEvidence())).resolves.toBeUndefined(); // identical content: a harmless retry
    expect(await codeOf(store.putEvidence(sampleEvidence({ sha256: '2'.repeat(64) })))).toBe('invalid_input');
    expect(await codeOf(store.putEvidence(sampleEvidence({ note: 'changed' })))).toBe('invalid_input');
    const after = reopen();
    expect(await after.getEvidence('ev-1')).toEqual(original);
    expect(await after.listEvidence('rev-1')).toHaveLength(1);
  });

  it('[STORE-003] a retried stage writes new evidence under attempt 2 and the first attempt is retained', async () => {
    const store = await migrated();
    await store.putEvidence(sampleEvidence({ id: 'ev-shot-a1', metadata: { attempt: 1 } }));
    await store.putEvidence(sampleEvidence({ id: 'ev-shot-a2', sha256: '2'.repeat(64), metadata: { attempt: 2 } }));
    const items = await store.listEvidence('rev-1', { kind: 'screenshot' });
    expect(items.map((e) => [e.id, e.metadata.attempt, e.sha256[0]])).toEqual([
      ['ev-shot-a1', 1, '1'],
      ['ev-shot-a2', 2, '2'],
    ]);
    expect(await store.listEvidence('rev-1', { kind: 'axe' })).toEqual([]);
    expect(await store.listEvidence('rev-1', { environment: 'production' })).toEqual([]);
    expect(await store.listEvidence('rev-1', { scenarioId: 'sc-1', environment: 'preview' })).toHaveLength(2);
  });

  it('[STORE-003] several evidence items are written in one batch; a retry is a no-op and a changed item is still refused', async () => {
    const store = await migrated();
    const items = [
      sampleEvidence({ id: 'ev-a' }),
      sampleEvidence({ id: 'ev-b', kind: 'dom_snapshot', sha256: '2'.repeat(64) }),
      sampleEvidence({ id: 'ev-c', kind: 'ax_tree', sha256: '3'.repeat(64) }),
    ];
    await store.putEvidenceMany(items);
    await expect(store.putEvidenceMany(items)).resolves.toBeUndefined(); // identical content: a harmless retry
    expect(await codeOf(store.putEvidenceMany([items[0]!, sampleEvidence({ id: 'ev-b', kind: 'dom_snapshot', sha256: '4'.repeat(64) })]))).toBe('invalid_input');
    await store.putEvidenceMany([]);
    const after = reopen();
    expect(await after.getEvidence('ev-b')).toEqual(items[1]);
    expect((await after.listEvidence('rev-1')).map((e) => e.id).sort()).toEqual(['ev-a', 'ev-b', 'ev-c']);
  });

  it('[STORE-003] the database itself refuses to modify or delete an evidence row', async () => {
    const store = await migrated();
    await store.putEvidence(sampleEvidence());
    await expect(raw.run("UPDATE evidence SET sha256 = ? WHERE id = 'ev-1'", ['2'.repeat(64)])).rejects.toThrow(/write-once/);
    await expect(raw.run("UPDATE evidence SET doc = '{}' WHERE id = 'ev-1'")).rejects.toThrow(/write-once/);
    await expect(raw.run("DELETE FROM evidence WHERE id = 'ev-1'")).rejects.toThrow(/never deleted/);
    expect(await store.getEvidence('ev-1')).toEqual(sampleEvidence());
  });

  it('[STORE-004] expired screenshots are deleted, their rows show evidence_expired with the date, and the run is audited', async () => {
    const store = await migrated();
    const blobs = new MemoryBlobStore();
    const retention = RepoConfig.parse(sampleConfig()).retention;
    const expiresAt = expiryFor('screenshot', retention, T0_MS);
    expect(expiresAt).toBe(iso(T0_MS + 30 * DAY_MS));

    const unique = await putVerified(blobs, bytesOf('screenshot only this evidence has'), 'image/png');
    const shared = await putVerified(blobs, bytesOf('screenshot two evidence items share'), 'image/png');
    await store.putEvidence(sampleEvidence({ id: 'ev-unique', sha256: unique.sha256, bytes: unique.bytes, expiresAt }));
    await store.putEvidence(sampleEvidence({ id: 'ev-shared-old', sha256: shared.sha256, bytes: shared.bytes, expiresAt }));
    await store.putEvidence(sampleEvidence({ id: 'ev-shared-kept', sha256: shared.sha256, bytes: shared.bytes, expiresAt: iso(T0_MS + 90 * DAY_MS) }));

    clock.t = T0_MS + 29 * DAY_MS;
    expect(await expireEvidence({ store, blobs, now: clock.now(), limit: 100 })).toEqual({ expired: 0, blobsDeleted: 0, blobsRetained: 0, more: false });
    expect(await store.blobReferenced(unique.sha256)).toBe(true);

    clock.t = T0_MS + 31 * DAY_MS;
    expect(await expireEvidence({ store, blobs, now: clock.now(), limit: 100 })).toEqual({ expired: 2, blobsDeleted: 1, blobsRetained: 1, more: false });

    const after = reopen();
    const expired = await after.getEvidence('ev-unique');
    expect(expired).toEqual({ ...sampleEvidence({ id: 'ev-unique', sha256: unique.sha256, bytes: unique.bytes, expiresAt }), note: `evidence_expired:${iso(clock.t)}` });
    expect(evidenceExpiredAt(expired!)).toBe(iso(clock.t));
    expect(evidenceExpiredAt((await after.getEvidence('ev-shared-kept'))!)).toBeNull();
    expect(await blobs.has(unique.sha256)).toBe(false);
    expect(await codeOf(readVerified(blobs, unique.sha256))).toBe('not_found');
    // Content still referenced by unexpired evidence is kept.
    expect(await blobs.has(shared.sha256)).toBe(true);
    expect(await after.blobReferenced(shared.sha256)).toBe(true);
    expect(await after.blobReferenced(unique.sha256)).toBe(false);

    const audit = await after.listAudit({ repository: 'acme/shop' });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'evidence_expired',
      actor: { type: 'system', id: 'retention' },
      outcome: 'success',
      target: { repository: 'acme/shop', subject: '2 evidence items' },
      timestamp: iso(clock.t),
    });

    // Nothing is left to expire, and an idle run writes no audit record.
    expect((await expireEvidence({ store: after, blobs, now: clock.now(), limit: 100 })).expired).toBe(0);
    expect(await after.listAudit({})).toHaveLength(1);
    expect(await codeOf(after.markEvidenceExpired('ev-missing', iso(clock.t)))).toBe('not_found');
  });

  it('[STORE-004] a retention run handles at most `limit` rows and reports that more remain', async () => {
    const store = await migrated();
    const blobs = new MemoryBlobStore();
    for (let i = 0; i < 3; i++) {
      const blob = await putVerified(blobs, bytesOf(`dom ${i}`), 'application/json');
      await store.putEvidence(sampleEvidence({ id: `ev-${i}`, kind: 'dom_snapshot', sha256: blob.sha256, bytes: blob.bytes, expiresAt: iso(T0_MS + (i + 1) * DAY_MS) }));
    }
    clock.t = T0_MS + 10 * DAY_MS;
    expect((await store.listExpiredEvidence(iso(clock.t), 10)).map((e) => e.id)).toEqual(['ev-0', 'ev-1', 'ev-2']);
    expect(await expireEvidence({ store, blobs, now: clock.now(), limit: 2 })).toEqual({ expired: 2, blobsDeleted: 2, blobsRetained: 0, more: true });
    expect(await expireEvidence({ store, blobs, now: clock.now(), limit: 2 })).toEqual({ expired: 1, blobsDeleted: 1, blobsRetained: 0, more: false });
  });

  /* ----------------------------------------------------------- export */

  it('[STORE-005] every hash in an export manifest matches its file, and a corrupted export is detected', async () => {
    const store = await migrated();
    const blobs = new MemoryBlobStore();
    await store.saveReview(sampleReview());
    await store.saveReport(sampleReport());
    await store.saveFindings('rev-1', [sampleFinding()]);
    await store.saveIntent('rev-1', sampleIntent());
    await store.saveScenarios('rev-1', [sampleScenario()]);

    const pngBytes = bytesOf('PNG bytes of the checkout screenshot');
    const png = await putVerified(blobs, pngBytes, 'image/png');
    const dom = await putVerified(blobs, bytesOf('{"nodes":[]}'), 'application/json');
    const gone = await putVerified(blobs, bytesOf('an old screenshot'), 'image/png');
    await store.putEvidence(sampleEvidence({ id: 'ev-png', sha256: png.sha256, bytes: png.bytes }));
    await store.putEvidence(sampleEvidence({ id: 'ev-png-again', sha256: png.sha256, bytes: png.bytes, metadata: { attempt: 2 } }));
    await store.putEvidence(sampleEvidence({ id: 'ev-dom', kind: 'dom_snapshot', contentType: 'application/json', sha256: dom.sha256, bytes: dom.bytes }));
    await store.putEvidence(sampleEvidence({ id: 'ev-expired', sha256: gone.sha256, bytes: gone.bytes, expiresAt: iso(T0_MS + DAY_MS) }));
    await store.putEvidence(sampleEvidence({ id: 'ev-lost', kind: 'axe', contentType: 'application/json', sha256: '9'.repeat(64), bytes: 10 }));
    clock.t = T0_MS + 2 * DAY_MS;
    await expireEvidence({ store, blobs, now: clock.now(), limit: 10 });

    const reopened = reopen();
    const tar = await exportReview({ store: reopened, blobs, reviewId: 'rev-1', now: clock.now() });
    const paths = readTar(tar).map((e) => e.path);
    expect(paths).toEqual(['manifest.json', 'review.json', 'report.json', 'findings.json', 'intent.json', 'scenarios.json', `evidence/${png.sha256}.png`, `evidence/${dom.sha256}.json`]);

    const verified = await verifyExport(tar);
    expect(verified.mismatches).toEqual([]);
    expect(verified.ok).toBe(true);
    const manifest = verified.manifest!;
    expect(manifest).toMatchObject({ reviewId: 'rev-1', generatedAt: iso(clock.t) });
    // The user recomputes the hashes independently of verifyExport.
    for (const file of manifest.files.filter((f) => !f.missing)) {
      const entry = readTar(tar).find((e) => e.path === file.path);
      expect(await sha256Hex(entry!.bytes)).toBe(file.sha256);
    }
    const byEvidence = Object.fromEntries(manifest.files.filter((f) => f.evidenceId).map((f) => [f.evidenceId, f]));
    expect(byEvidence['ev-png']).toEqual({ path: `evidence/${png.sha256}.png`, sha256: png.sha256, bytes: png.bytes, kind: 'screenshot', evidenceId: 'ev-png' });
    expect(byEvidence['ev-png-again']?.path).toBe(`evidence/${png.sha256}.png`);
    // Expired and lost evidence is listed, not silently dropped.
    expect(byEvidence['ev-expired']).toMatchObject({ missing: true, reason: 'evidence_expired', expiredAt: iso(clock.t), sha256: gone.sha256 });
    expect(byEvidence['ev-lost']).toMatchObject({ missing: true, reason: 'blob_missing' });
    expect(JSON.parse(new TextDecoder().decode(readTar(tar).find((e) => e.path === 'review.json')!.bytes))).toEqual(sampleReview());

    const corrupted = tar.slice();
    const at = indexOfBytes(corrupted, pngBytes);
    expect(at).toBeGreaterThan(0);
    corrupted[at + 3] = corrupted[at + 3]! ^ 0xff;
    const bad = await verifyExport(corrupted);
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toEqual([expect.objectContaining({ path: `evidence/${png.sha256}.png`, reason: 'hash_mismatch', expected: png.sha256 })]);

    // Damage the header of the second file (it follows the manifest's header and padded content).
    const second = 512 + Math.ceil(readTar(tar)[0]!.bytes.byteLength / 512) * 512;
    const brokenHeader = tar.slice();
    brokenHeader[second] = brokenHeader[second]! ^ 0xff;
    expect((await verifyExport(brokenHeader)).mismatches[0]?.reason).toBe('archive_unreadable');
    expect((await verifyExport(tar.slice(0, tar.length - 2048))).ok).toBe(false);

    expect(await codeOf(exportReview({ store: reopened, blobs, reviewId: 'rev-none' }))).toBe('not_found');
  });

  /* ------------------------------------------------------------ audit */

  it('[AUDIT-001] a credential load is audited with profile, review, execution and actor, and no secret', async () => {
    const secret = 'storage-state-cookie-9f3c1a';
    const store = await migrated({ secretValues: [secret] });
    const record = await store.appendAudit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'credential_accessed',
      target: { repository: 'acme/shop', reviewId: 'rev-1', executionId: 'ex-1', subject: 'auth-profile:member' },
      outcome: 'success',
      reason: 'profile_loaded',
    });
    expect(record).toMatchObject({
      seq: 1,
      timestamp: T0,
      prevHash: '',
      action: 'credential_accessed',
      actor: { type: 'system', id: 'orchestrator' },
      target: { reviewId: 'rev-1', executionId: 'ex-1', subject: 'auth-profile:member' },
    });
    const stored = await raw.all('SELECT * FROM audit_log');
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(await reopen().listAudit({}))).toContain('auth-profile:member');
  });

  it('[AUDIT-002] a denied approval records actor, PR, SHA, outcome and reason', async () => {
    const store = await migrated();
    clock.t = T0_MS + 5000;
    const record = await store.appendAudit(auditInput({ actor: { type: 'user', id: 'dev-ada' }, action: 'approval_denied', outcome: 'denied', reason: 'insufficient_permission' }));
    expect(record).toMatchObject({
      timestamp: iso(T0_MS + 5000),
      actor: { type: 'user', id: 'dev-ada' },
      action: 'approval_denied',
      target: { repository: 'acme/shop', prNumber: 7, sha: 'b'.repeat(40) },
      outcome: 'denied',
      reason: 'insufficient_permission',
    });
    expect((await store.listAudit({ repository: 'acme/shop' }))[0]).toEqual(record);
    expect(await store.listAudit({ repository: 'acme/other' })).toEqual([]);
    // A caller-provided timestamp is kept; unknown fields and actions are refused.
    expect((await store.appendAudit(auditInput({ timestamp: '2026-11-30T09:00:00.000Z' }))).timestamp).toBe('2026-11-30T09:00:00.000Z');
    expect(await codeOf(store.appendAudit({ ...auditInput(), action: 'made_up' } as never))).toBe('invalid_input');
    expect(await codeOf(store.appendAudit({ ...auditInput(), target: { password: 'x' } } as never))).toBe('invalid_input');
  });

  it('[AUDIT-002] a record containing a secret value is rejected and nothing is written', async () => {
    const secret = 'ghs_installationTokenValue123';
    const store = await migrated({ secretValues: [secret, ''] });
    await store.appendAudit(auditInput());
    for (const input of [
      auditInput({ reason: `token ${secret} was used` }),
      auditInput({ target: { repository: 'acme/shop', subject: secret } }),
      auditInput({ actor: { type: 'system', id: `id-${secret}` } }),
    ]) {
      const error = await store.appendAudit(input).catch((e: unknown) => e);
      expect((error as YomoraiError).code).toBe('invalid_input');
      expect((error as YomoraiError).message).not.toContain(secret);
    }
    expect(await store.listAudit({})).toHaveLength(1);
    expect(JSON.stringify(await raw.all('SELECT * FROM audit_log'))).not.toContain(secret);
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 1 });
  });

  const seedAudit = async (n: number): Promise<SqlMetadataStore> => {
    const store = await migrated();
    for (let i = 1; i <= n; i++) {
      clock.t = T0_MS + i * 1000;
      await store.appendAudit(auditInput({ reason: `event ${i}` }));
    }
    return store;
  };
  /** What someone with direct database access would have to do first. */
  const dropAuditGuards = async (): Promise<void> => {
    await raw.run('DROP TRIGGER audit_no_update');
    await raw.run('DROP TRIGGER audit_no_delete');
  };

  it('[AUDIT-003] records are chained by hash and the chain verifies after reopening', async () => {
    const store = await migrated();
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 0 });
    const a = await store.appendAudit(auditInput({ reason: 'first' }));
    const b = await store.appendAudit(auditInput({ reason: 'second' }));
    const c = await reopen().appendAudit(auditInput({ reason: 'third' }));
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
    expect([a.prevHash, b.prevHash, c.prevHash]).toEqual(['', a.hash, b.hash]);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([a.hash, b.hash, c.hash]).size).toBe(3);

    const after = reopen();
    expect(await after.verifyAudit()).toEqual({ ok: true, records: 3 });
    expect((await after.listAudit({})).map((r) => r.seq)).toEqual([3, 2, 1]);
    expect((await after.listAudit({ beforeSeq: 3, limit: 1 })).map((r) => r.seq)).toEqual([2]);
  });

  it('[AUDIT-003] concurrent appends, also from separate store instances, form one unbroken chain', async () => {
    const one = await migrated();
    const two = new SqlMetadataStore(raw, { clock });
    const records = await Promise.all(Array.from({ length: 24 }, (_x, i) => (i % 2 ? one : two).appendAudit(auditInput({ reason: `event ${i}` }))));
    expect(records.map((r) => r.seq).sort((x, y) => x - y)).toEqual(Array.from({ length: 24 }, (_x, i) => i + 1));
    expect(await one.verifyAudit()).toEqual({ ok: true, records: 24 });
  });

  it('[AUDIT-006] an audited change and its record take effect together: when the record cannot be written, the change is not made', async () => {
    await migrated();
    // No backoff waits: the refused appends below are retried at once.
    const store = new SqlMetadataStore(raw, { clock, sleep: async () => undefined });
    await store.saveTestCandidates([sampleCandidate()]);
    const token = { id: 'tok-1', repository: 'acme/shop', name: 'ci', tokenHash: 'a'.repeat(64), scopes: ['read'], createdAt: T0, lastUsedAt: null, revokedAt: null };
    const profile = { repository: 'acme/shop', environment: 'preview' as const, profileId: 'shopper', encrypted: '{"v":1,"iv":"aa","ct":"bb"}', keyVersion: 'v1', updatedAt: T0 };
    const settings = { precapture: { enabled: true, changedBy: 'maint-mia', changedAt: T0 } };
    const config = RepoConfig.parse(sampleConfig());
    const changes: [string, () => Promise<unknown>][] = [
      ['token created', () => store.putApiToken(token, auditInput({ action: 'api_token_created' }))],
      ['profile stored', () => store.putAuthProfile(profile, auditInput({ action: 'credential_accessed' }))],
      ['settings changed', () => store.putRepoSettings('acme/shop', settings, auditInput({ action: 'precapture_setting_changed' }))],
      ['configuration saved', () => store.saveConfig('acme/shop', 'cfg-9', config, 'maint-mia', auditInput({ action: 'config_changed' }))],
      ['candidate decided', () => store.decideTestCandidate('tc-1', 'proposed', { state: 'approved', decidedBy: 'maint-mia', decidedAt: T0 }, auditInput({ action: 'test_candidate_approved' }))],
    ];
    const tables = async () =>
      JSON.stringify(
        await Promise.all(['api_tokens', 'auth_profiles', 'repo_settings', 'repo_config_versions', 'test_candidates', 'audit_log', 'audit_head'].map((t) => raw.all(`SELECT * FROM ${t}`))),
      );
    const before = await tables();
    await raw.run("CREATE TRIGGER audit_down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log unavailable'); END");
    for (const [what, change] of changes) await expect(change(), what).rejects.toThrow();
    expect(await tables()).toBe(before);
    await raw.run('DROP TRIGGER audit_down');
    for (const [, change] of changes) await change();
    // Revoking is audited by the call that revokes, and only by it.
    await store.revokeApiToken('tok-1', T0, auditInput({ action: 'api_token_revoked' }));
    await store.revokeApiToken('tok-1', T0, auditInput({ action: 'api_token_revoked' }));
    await expect(store.revokeApiToken('tok-9', T0, auditInput({ action: 'api_token_revoked' }))).rejects.toMatchObject({ code: 'not_found' });
    expect((await store.listAudit({})).map((r) => r.action).reverse()).toEqual([
      'api_token_created',
      'credential_accessed',
      'precapture_setting_changed',
      'config_changed',
      'test_candidate_approved',
      'api_token_revoked',
    ]);
    expect(await store.findApiToken('a'.repeat(64))).toMatchObject({ revokedAt: T0 });
    expect(await store.getAuthProfile('acme/shop', 'preview', 'shopper')).toMatchObject({ keyVersion: 'v1' });
    expect(await store.getRepoSettings('acme/shop')).toEqual(settings);
    expect(await store.getConfig('acme/shop')).toMatchObject({ version: 'cfg-9' });
    expect((await store.getTestCandidate('tc-1'))!.state).toBe('approved');
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 6 });
    // A configuration version that exists with other content is refused before anything is written.
    const other = RepoConfig.parse(sampleConfig({ trust: { minApproverPermission: 'write' } }));
    await expect(store.saveConfig('acme/shop', 'cfg-9', other, 'maint-mia', auditInput({ action: 'config_changed' }))).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 6 });
  });

  it('[AUDIT-006] a configuration version saved by several calls at once, also from separate store instances, is audited once; other content is refused unaudited', async () => {
    const one = await migrated();
    const two = new SqlMetadataStore(raw, { clock });
    const config = RepoConfig.parse(sampleConfig());
    const other = RepoConfig.parse(sampleConfig({ trust: { minApproverPermission: 'write' } }));
    const save = (store: SqlMetadataStore, c: RepoConfig) => store.saveConfig('acme/shop', 'cfg-race', c, 'maint-mia', auditInput({ action: 'config_changed' }));
    // Every save passed the up-front content check before any of them inserted.
    const results = await Promise.allSettled([save(one, config), save(two, config), save(one, config), save(two, config)]);
    expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : r.status))).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect((await one.listAudit({})).filter((r) => r.action === 'config_changed')).toHaveLength(1);
    // Saved again later with the same content: accepted, changes nothing, writes no record.
    await save(two, config);
    expect((await one.listAudit({})).filter((r) => r.action === 'config_changed')).toHaveLength(1);
    // Other content for the version loses, whether it is caught up front or by the insert.
    const differs = await Promise.allSettled([save(one, other), save(two, other)]);
    expect(differs.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect((await one.listAudit({})).filter((r) => r.action === 'config_changed')).toHaveLength(1);
    expect(await one.verifyAudit()).toEqual({ ok: true, records: 1 });
    expect((await one.getConfig('acme/shop', 'cfg-race'))!.config).toEqual(config);
  });

  it('[AUDIT-006, TESTGEN-004] a decision applies only from the state it was made in; of concurrent decisions exactly one lands, with one record', async () => {
    const one = await migrated();
    const two = new SqlMetadataStore(raw, { clock });
    await one.saveTestCandidates([sampleCandidate()]);
    const decide = (store: SqlMetadataStore, state: 'approved' | 'rejected') =>
      store.decideTestCandidate(
        'tc-1',
        'proposed',
        { state, decidedBy: 'maint-mia', decidedAt: T0 },
        auditInput({ action: state === 'approved' ? 'test_candidate_approved' : 'test_candidate_rejected' }),
      );
    const results = await Promise.all([decide(one, 'approved'), decide(two, 'rejected'), decide(one, 'rejected'), decide(two, 'approved')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = ['approved', 'rejected', 'rejected', 'approved'][results.indexOf(true)];
    expect((await one.getTestCandidate('tc-1'))!.state).toBe(winner);
    const records = await one.listAudit({});
    expect(records).toHaveLength(1);
    expect(records[0]!.action).toBe(winner === 'approved' ? 'test_candidate_approved' : 'test_candidate_rejected');
    expect(await decide(one, 'approved')).toBe(false);
    expect(await one.listAudit({})).toHaveLength(1);
    await expect(one.decideTestCandidate('tc-9', 'proposed', { state: 'approved', decidedBy: 'x', decidedAt: T0 }, auditInput())).rejects.toMatchObject({ code: 'not_found' });
    expect(await one.verifyAudit()).toEqual({ ok: true, records: 1 });
  });

  it('[LIFE-020] a state claim is won exactly once, an abandoned claim is taken over, and old entries are pruned by prefix', async () => {
    const one = await migrated();
    const two = new SqlMetadataStore(raw, { clock });
    const claims = await Promise.all(Array.from({ length: 8 }, (_x, i) => (i % 2 ? one : two).claimState('delivery:a', 'pending')));
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A claim is not taken over while it is fresh, nor once it holds a result.
    const reclaim = { value: 'pending', before: new Date(T0_MS - 1000).toISOString() };
    expect(await one.claimState('delivery:a', 'pending', reclaim)).toBe(false);
    clock.t = T0_MS + 60_000;
    expect(await one.claimState('delivery:a', 'pending', { value: 'pending', before: new Date(clock.t - 1000).toISOString() })).toBe(true);
    await one.putState('delivery:a', 'denied');
    clock.t = T0_MS + 120_000;
    expect(await one.claimState('delivery:a', 'pending', { value: 'pending', before: new Date(clock.t).toISOString() })).toBe(false);
    expect(await one.getState('delivery:a')).toBe('denied');
    await one.deleteState('delivery:a');
    expect(await one.claimState('delivery:a', 'pending')).toBe(true);

    clock.t = T0_MS;
    for (let i = 0; i < 5; i++) await one.putState('delivery:old-' + i, 'handled');
    await one.putState('deliveryx', 'kept: another prefix');
    await one.putState('installation:acme/shop', '42');
    clock.t = T0_MS + 10 * DAY_MS;
    await one.putState('delivery:new', 'handled');
    const cutoff = new Date(T0_MS + 7 * DAY_MS).toISOString();
    // Five old deliveries and the claim of delivery:a (written at T0 + 120 s), at most three per call.
    expect(await one.pruneState('delivery:', cutoff, 3)).toBe(3);
    expect(await one.pruneState('delivery:', cutoff, 3)).toBe(3);
    expect(await one.pruneState('delivery:', cutoff, 3)).toBe(0);
    expect(await one.getState('delivery:new')).toBe('handled');
    expect(await one.getState('deliveryx')).toBe('kept: another prefix');
    expect(await one.getState('installation:acme/shop')).toBe('42');
    expect(await one.getState('delivery:a')).toBeNull();
  });

  it('[AUDIT-003] the audit log is append-only: the database refuses updates and deletes', async () => {
    const store = await seedAudit(2);
    await expect(raw.run("UPDATE audit_log SET reason = 'rewritten' WHERE seq = 1")).rejects.toThrow(/append-only/);
    await expect(raw.run('DELETE FROM audit_log WHERE seq = 1')).rejects.toThrow(/append-only/);
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 2 });
  });

  it('[AUDIT-003] a deleted record is reported as a chain break at its position', async () => {
    await seedAudit(4);
    await dropAuditGuards();
    await raw.run('DELETE FROM audit_log WHERE seq = 2');
    const result = await reopen().verifyAudit();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 2 });
    expect(result.ok === false && result.reason).toMatch(/deleted/);
  });

  it('[AUDIT-008, AUDIT-003] verifying while records are appended never reports an intact log as broken', async () => {
    const store = await seedAudit(1);
    const other = new SqlMetadataStore(raw, { clock });
    let writing = true;
    const writers = (async () => {
      for (let i = 0; i < 60; i++) await Promise.all([store.appendAudit(auditInput({ reason: `a${i}` })), other.appendAudit(auditInput({ reason: `b${i}` }))]);
      writing = false;
    })();
    const results: Awaited<ReturnType<SqlMetadataStore['verifyAudit']>>[] = [];
    while (writing) results.push(await other.verifyAudit());
    await writers;
    expect(results.length).toBeGreaterThan(1);
    // A walk may give up on a head that keeps moving (still being written), but never reports a break.
    expect(results.filter((r) => !r.ok && !('growing' in r))).toEqual([]);
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 1 + 60 * 2 });
  });

  it('[AUDIT-003] deleting the newest records is detected as well', async () => {
    await seedAudit(4);
    await dropAuditGuards();
    await raw.run('DELETE FROM audit_log WHERE seq >= 3');
    const result = await reopen().verifyAudit();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 3 });
    expect(result.ok === false && result.reason).toMatch(/deleted/);
  });

  it('[AUDIT-003] a modified record is reported at its position', async () => {
    await seedAudit(4);
    await dropAuditGuards();
    await raw.run("UPDATE audit_log SET outcome = 'denied' WHERE seq = 3");
    const result = await reopen().verifyAudit();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 3 });
    expect(result.ok === false && result.reason).toMatch(/modified/);

    // Rewriting the record's own hash does not help: the next record still points at the old one.
    const rows = await raw.all<{ hash: string }>('SELECT hash FROM audit_log WHERE seq = 2');
    await raw.run('UPDATE audit_log SET hash = ? WHERE seq = 3', [rows[0]!.hash]);
    expect(await reopen().verifyAudit()).toMatchObject({ ok: false, brokenAtSeq: 3 });
  });

  it('[AUDIT-003] reordered records are reported at the first position out of order', async () => {
    await seedAudit(4);
    await dropAuditGuards();
    await raw.batch([{ sql: 'UPDATE audit_log SET seq = -1 WHERE seq = 2' }, { sql: 'UPDATE audit_log SET seq = 2 WHERE seq = 3' }, { sql: 'UPDATE audit_log SET seq = 3 WHERE seq = -1' }]);
    const result = await reopen().verifyAudit();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 2 });
    expect(result.ok === false && result.reason).toMatch(/reordered/);
  });

  /* --------------------------------------------- baseline cache, spend ledger */

  const cacheEntry = (over: Record<string, unknown> = {}) => ({
    key: 'a'.repeat(64),
    repository: 'acme/shop',
    productionCommit: 'c'.repeat(40),
    scenarioId: 'sc-1',
    pass: 1,
    originReviewId: 'rev-1',
    originExecutionId: 'ex_1',
    createdAt: T0,
    expiresAt: new Date(T0_MS + 30 * 60_000).toISOString(),
    run: { ref: { executionId: 'ex_1' } },
    evidence: { 'ev-1': '1'.repeat(64) },
    invalidatedAt: null,
    invalidatedReason: null,
    ...over,
  });

  it('[STORE-006] cache metadata is stored durably, invalidated with its reason, and removed with its repository', async () => {
    const store = await migrated();
    await store.putBaselineCache(cacheEntry());
    await store.putBaselineCache(cacheEntry({ key: 'b'.repeat(64), productionCommit: 'd'.repeat(40) }));
    await store.putBaselineCache(cacheEntry({ key: 'e'.repeat(64), repository: 'acme/other' }));
    const again = reopen();
    expect(await again.getBaselineCache('a'.repeat(64))).toMatchObject({ repository: 'acme/shop', originReviewId: 'rev-1', evidence: { 'ev-1': '1'.repeat(64) } });
    // A production deploy invalidates every entry of another commit, and only of this repository.
    expect(await again.invalidateBaselineCache({ repository: 'acme/shop', productionCommitNot: 'c'.repeat(40) }, 'production_deployed')).toBe(1);
    expect(await again.getBaselineCache('b'.repeat(64))).toMatchObject({ invalidatedReason: 'production_deployed' });
    expect((await again.getBaselineCache('a'.repeat(64)))!.invalidatedAt).toBeNull();
    // Invalidating everything everywhere is refused.
    await expect(again.invalidateBaselineCache({}, 'x')).rejects.toThrow(/refusing/);
    expect(await again.deleteBaselineCache('acme/shop')).toBe(2);
    expect(await again.getBaselineCache('a'.repeat(64))).toBeNull();
    expect(await again.getBaselineCache('e'.repeat(64))).not.toBeNull();
  });

  const spendInput = (over: Record<string, unknown> = {}) => ({
    reviewId: 'rev-1',
    repository: 'acme/shop',
    installationId: '42',
    opId: 'rev-1:model:classify:b0:1',
    category: 'model' as const,
    stage: 'classify',
    purpose: 'classify',
    provider: 'workers-ai',
    model: '@cf/qwen/qwen3.8-27b',
    effort: 'low',
    tokens: { input: 1234, cachedInput: 0, output: 200, reasoning: 0 },
    quantity: null,
    latencyMs: 900,
    status: 'ok' as const,
    cached: false,
    costMicros: 1196,
    priceTableVersion: '2026-12-01.1',
    profile: null,
    ...over,
  });

  it('[BUDGET-006] spend entries are appended in order, chained by hash, and verify after reopening', async () => {
    const store = await migrated();
    const written = await store.appendSpend([spendInput(), spendInput({ status: 'truncated', costMicros: 10 })]);
    expect(written.map((e) => e.seq)).toEqual([1, 2]);
    expect(written[1]!.prevHash).toBe(written[0]!.hash);
    // Concurrent writers, also through a separate store instance, form one chain.
    const two = new SqlMetadataStore(raw, { clock });
    await Promise.all([store.appendSpend([spendInput({ reviewId: 'rev-2' })]), two.appendSpend([spendInput({ reviewId: 'rev-3' })])]);
    const again = reopen();
    expect(await again.verifySpend()).toEqual({ ok: true, entries: 4 });
    expect((await again.listSpend({ reviewId: 'rev-1' })).map((e) => e.status)).toEqual(['ok', 'truncated']);
    expect((await again.listSpend({ repository: 'acme/shop', period: T0.slice(0, 7) })).length).toBe(4);
  });

  it('[BUDGET-012] an operation appended once per operation is recorded once by concurrent writers, and each gets the recorded entry', async () => {
    const store = await migrated();
    const two = new SqlMetadataStore(raw, { clock });
    const op = 'rev-1:browser-session:exec:w1:0:1';
    const entry = (costMicros: number) => spendInput({ opId: op, category: 'browser', stage: null, model: null, effort: null, tokens: null, quantity: { unit: 'ms', amount: costMicros }, costMicros });
    // Two closers of one session, through separate store instances, each with the end time it saw.
    const [a, b] = await Promise.all([store.appendSpend([entry(5)], { oncePerOp: true }), two.appendSpend([entry(7)], { oncePerOp: true })]);
    const recorded = await store.listSpend({ opId: op });
    expect(recorded).toHaveLength(1);
    expect(a).toEqual(recorded);
    expect(b).toEqual(recorded);
    // A retry long after records nothing more; an ordinary append of another operation is unaffected.
    expect(await store.appendSpend([entry(9)], { oncePerOp: true })).toEqual(recorded);
    await store.appendSpend([spendInput(), spendInput()]);
    expect(await reopen().verifySpend()).toEqual({ ok: true, entries: 3 });
    await expect(store.appendSpend([entry(1), spendInput()], { oncePerOp: true })).rejects.toThrow(/one operation id/);
  });

  it('[BUDGET-006] the spend ledger is append-only: the database refuses updates and deletes, and a changed copy is detected', async () => {
    const store = await migrated();
    await store.appendSpend([spendInput(), spendInput()]);
    await expect(raw.run('UPDATE spend_entries SET cost_micros = 0 WHERE seq = 1')).rejects.toThrow(/append-only/);
    await expect(raw.run('DELETE FROM spend_entries WHERE seq = 2')).rejects.toThrow(/append-only/);
    // With the trigger bypassed (someone with database access), the chain still tells.
    await raw.run('DROP TRIGGER spend_no_update');
    await raw.run('UPDATE spend_entries SET cost_micros = 0 WHERE seq = 1');
    expect(await store.verifySpend()).toMatchObject({ ok: false, brokenAtSeq: 1 });
  });

  it('[AUDIT-008, BUDGET-006] verifying while entries are appended never reports an intact ledger as broken', async () => {
    const store = await migrated();
    const other = new SqlMetadataStore(raw, { clock });
    await store.appendSpend([spendInput()]);
    let writing = true;
    const writers = (async () => {
      for (let i = 0; i < 60; i++) {
        await Promise.all([store.appendSpend([spendInput({ reviewId: `rev-a${i}` }), spendInput({ reviewId: `rev-a${i}` })]), other.appendSpend([spendInput({ reviewId: `rev-b${i}` })])]);
      }
      writing = false;
    })();
    const results: Awaited<ReturnType<SqlMetadataStore['verifySpend']>>[] = [];
    while (writing) results.push(await other.verifySpend());
    await writers;
    expect(results.length).toBeGreaterThan(1);
    // A walk may give up on a head that keeps moving (still being written), but never reports a break.
    expect(results.filter((r) => !r.ok && !('growing' in r))).toEqual([]);
    expect(await store.verifySpend()).toEqual({ ok: true, entries: 1 + 60 * 3 });
  });

  /**
   * A driver on the same database whose every read of `table` first lets `writer` append: a writer faster than
   * any walk of the chain. It stops after 50 appends only so that an unbounded walk fails this test instead of
   * hanging it.
   */
  const racedBy = (table: string, writer: () => Promise<unknown>): { driver: SqlDriver; headReads: () => number } => {
    let reads = 0;
    const db = raw;
    return {
      headReads: () => reads,
      driver: {
        run: (sql, params) => db.run(sql, params),
        batch: (statements) => db.batch(statements),
        async all<T>(sql: string, params?: readonly SqlValue[]): Promise<T[]> {
          if (sql.includes('FROM ' + table)) {
            if (++reads <= 50) await writer();
          }
          return db.all<T>(sql, params);
        },
      },
    };
  };

  it('[AUDIT-008, BUDGET-006] a ledger that never stops growing is reported as still being written, within a bounded walk, not as broken', async () => {
    const writer = await migrated();
    await writer.appendSpend([spendInput()]);
    const raced = racedBy('spend_head', () => writer.appendSpend([spendInput({ reviewId: 'rev-busy' })]));
    const checker = new SqlMetadataStore(raced.driver, { clock });
    const result = await checker.verifySpend();
    expect(result).toMatchObject({ ok: false, growing: true, reason: expect.stringMatching(/kept growing/) });
    expect(result).not.toHaveProperty('brokenAtSeq');
    expect(raced.headReads()).toBe(CHAIN_CATCH_UP_ROUNDS + 1);
    // Everything it walked is intact and named as such; the dashboard says "still being written", not red.
    expect('verifiedThroughSeq' in result && result.verifiedThroughSeq).toBe(1 + CHAIN_CATCH_UP_ROUNDS);
    const view = await readSpendView(checker, { kind: 'review', id: 'rev-1', period: null });
    expect(view).toMatchObject({ verified: false, stillWriting: true });
    // Once the writer stops, the same ledger verifies.
    expect(await writer.verifySpend()).toMatchObject({ ok: true });
  });

  it('[AUDIT-008, AUDIT-003] an audit log that never stops growing is reported as still being written, within a bounded walk', async () => {
    const writer = await seedAudit(1);
    let n = 0;
    const raced = racedBy('audit_head', () => writer.appendAudit(auditInput({ reason: `busy ${n++}` })));
    const result = await new SqlMetadataStore(raced.driver, { clock }).verifyAudit();
    expect(result).toMatchObject({ ok: false, growing: true, verifiedThroughSeq: 1 + CHAIN_CATCH_UP_ROUNDS });
    expect(raced.headReads()).toBe(CHAIN_CATCH_UP_ROUNDS + 1);
    expect(await writer.verifyAudit()).toMatchObject({ ok: true });
  });

  it('[AUDIT-008, AUDIT-003] a record planted outside the chain is reported as a break even while the log is still being written', async () => {
    const writer = await seedAudit(1);
    const first = (await raw.all<Record<string, unknown>>('SELECT * FROM audit_log WHERE seq = 1'))[0]!;
    await raw.run('INSERT INTO audit_log (seq, ts, actor_type, actor_id, action, repository, target_json, outcome, reason, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [
      0,
      first.ts,
      'user',
      'mallory',
      'approval_granted',
      first.repository,
      first.target_json,
      'success',
      'planted',
      '',
      first.hash,
    ] as never);
    let n = 0;
    const raced = racedBy('audit_head', () => writer.appendAudit(auditInput({ reason: `busy ${n++}` })));
    const result = await new SqlMetadataStore(raced.driver, { clock }).verifyAudit();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 1, reason: expect.stringMatching(/outside the chain/) });
    expect(result).not.toHaveProperty('growing');
  });

  it('[AUDIT-008, BUDGET-006] an entry planted outside the chain is reported as a break, whether or not the ledger is still being written', async () => {
    const writer = await migrated();
    await writer.appendSpend([spendInput()]);
    // A copy of the first entry numbered 0, outside the chain the walk follows from 1.
    await raw.run(
      `INSERT INTO spend_entries (seq, id, review_id, repository, installation_id, op_id, category, stage, model, cost_micros, at, day, month, doc, prev_hash, hash)
       SELECT 0, 'sp_0', review_id, repository, installation_id, op_id, category, stage, model, cost_micros, at, day, month, doc, prev_hash, hash FROM spend_entries WHERE seq = 1`,
    );
    expect(await writer.verifySpend()).toMatchObject({ ok: false, brokenAtSeq: 1, reason: expect.stringMatching(/outside the chain/) });
    const raced = racedBy('spend_head', () => writer.appendSpend([spendInput({ reviewId: 'rev-busy' })]));
    const result = await new SqlMetadataStore(raced.driver, { clock }).verifySpend();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 1, reason: expect.stringMatching(/outside the chain/) });
    expect(result).not.toHaveProperty('growing');
  });

  it('[AUDIT-008, BUDGET-006] an entry planted past the head, or the newest entry removed, is still detected', async () => {
    const store = await migrated();
    const written = await store.appendSpend([spendInput(), spendInput(), spendInput()]);
    // A copy of the newest entry, renumbered and linked to it, written without moving the head.
    const last = written.at(-1)!;
    const { hash: _h, ...body } = { ...last, seq: 4, id: 'sp_4', prevHash: last.hash };
    const planted = { ...body, hash: await sha256Hex(body.prevHash + canonicalJson(body)) };
    await raw.run(
      `INSERT INTO spend_entries (seq, id, review_id, repository, installation_id, op_id, category, stage, model, cost_micros, at, day, month, doc, prev_hash, hash)
       SELECT 4, 'sp_4', review_id, repository, installation_id, op_id, category, stage, model, cost_micros, at, day, month, ?, ?, ? FROM spend_entries WHERE seq = 3`,
      [JSON.stringify(planted), planted.prevHash, planted.hash],
    );
    expect(await store.verifySpend()).toMatchObject({ ok: false, reason: expect.stringMatching(/head/) });
    await raw.run('DROP TRIGGER spend_no_delete');
    // Removing it again, and the newest real entry with it, leaves the head pointing past the ledger.
    await raw.run('DELETE FROM spend_entries WHERE seq >= 3');
    expect(await store.verifySpend()).toMatchObject({ ok: false, brokenAtSeq: 3, reason: expect.stringMatching(/deleted/) });
  });

  it('[CLASS-014] memory entries and noise candidates are stored per repository, and expired or removed entries are not active', async () => {
    const store = await migrated();
    const entry = {
      id: 'mem-1',
      repository: 'acme/shop',
      kind: 'noise_mask' as const,
      route: '/',
      viewport: 'desktop-1440',
      fingerprint: 'f'.repeat(64),
      description: 'carousel',
      createdBy: 'ana',
      createdAt: T0,
      renewedBy: null,
      renewedAt: null,
      expiresAt: new Date(T0_MS + 30 * DAY_MS).toISOString(),
      removedBy: null,
      removedAt: null,
      fromCandidate: null,
    };
    await store.putMemoryEntry(entry);
    await store.putMemoryEntry({ ...entry, id: 'mem-2', expiresAt: new Date(T0_MS + DAY_MS).toISOString() });
    await store.putMemoryEntry({ ...entry, id: 'mem-3', removedBy: 'ana', removedAt: T0 });
    const at = new Date(T0_MS + 2 * DAY_MS).toISOString();
    const again = reopen();
    expect((await again.listMemoryEntries('acme/shop', { activeAt: at })).map((e) => e.id)).toEqual(['mem-1']);
    expect((await again.listMemoryEntries('acme/shop')).length).toBe(3);
    await again.putNoiseCandidate({
      id: 'nc-1',
      repository: 'acme/shop',
      route: '/',
      viewport: 'desktop-1440',
      fingerprint: 'f'.repeat(64),
      description: 'carousel',
      seenIn: 5,
      outOf: 6,
      reviewIds: ['r1'],
      proposedAt: T0,
      state: 'proposed',
    });
    expect((await again.listNoiseCandidates('acme/shop')).map((c) => c.state)).toEqual(['proposed']);
  });

  /* --------------------------------------------- bounded work (batched queries) */

  /** A store over the same data whose driver counts its calls: one call is one D1 subrequest. */
  const counting = () => {
    const calls = { all: 0, run: 0, batch: 0 };
    const d = raw;
    const driver: SqlDriver = {
      all: (sql, params) => (calls.all++, d.all(sql, params)),
      run: (sql, params) => (calls.run++, d.run(sql, params)),
      batch: (statements) => (calls.batch++, d.batch(statements)),
    };
    return { store: new SqlMetadataStore(driver, { clock }), calls, total: () => calls.all + calls.run + calls.batch };
  };

  it('[DASH-012] a state filter is applied before the page is cut', async () => {
    const store = await migrated();
    for (let i = 0; i < 30; i++) {
      const at = iso(T0_MS + i * 60_000);
      await store.saveReview(sampleReview({ id: 'rev-' + String(i).padStart(2, '0'), state: i < 5 ? 'pending_approval' : 'succeeded', createdAt: at, updatedAt: at }));
    }
    const page = await store.listReviews({ repository: 'acme/shop', state: 'pending_approval', limit: 3 });
    expect(page.items.map((r) => r.id)).toEqual(['rev-04', 'rev-03', 'rev-02']);
    const rest = await store.listReviews({ repository: 'acme/shop', state: 'pending_approval', limit: 3, cursor: page.nextCursor });
    expect(rest).toEqual({ items: [expect.objectContaining({ id: 'rev-01' }), expect.objectContaining({ id: 'rev-00' })], nextCursor: null });
    expect((await store.listReviews({ repository: 'acme/shop', state: 'pending_approval', limit: 25 })).items).toHaveLength(5);
    expect((await store.listReviews({ repository: 'acme/shop', state: 'failed' })).items).toEqual([]);
  });

  it('[DASH-012] pull-request numbers and host state of many keys are read in one query per 90 and written in one transaction', async () => {
    await migrated();
    const { store, calls, total } = counting();
    for (let i = 0; i < 200; i++) await store.saveReview(sampleReview({ id: 'rev-' + i, target: { ...sampleReview().target, prNumber: 1000 + i } }));
    calls.run = 0;
    const ids = [...Array.from({ length: 200 }, (_, i) => 'rev-' + i), 'rev-missing', 'rev-0'];
    const numbers = await store.reviewPrNumbers(ids);
    expect(numbers.size).toBe(200);
    expect(numbers.get('rev-199')).toBe(1199);
    expect(calls.all).toBe(3);

    const entries = Array.from({ length: 100 }, (_, i) => ['installation:acme/r' + i, String(i)] as const);
    const before = total();
    await store.putStates(entries);
    expect(total() - before).toBe(1);
    const states = await store.getStates([...entries.map(([k]) => k), 'installation:acme/none']);
    expect(total() - before).toBe(1 + 2);
    expect(states.size).toBe(100);
    expect(states.get('installation:acme/r42')).toBe('42');
    await store.putStates([['installation:acme/r42', '4242']]);
    expect(await reopen().getState('installation:acme/r42')).toBe('4242');
  });

  it('[STORE-006] invalidation is one statement however many entries match; a day after expiry or invalidation an entry is pruned', async () => {
    await migrated();
    const { store, total } = counting();
    for (let i = 0; i < 40; i++) await store.putBaselineCache(cacheEntry({ key: i.toString(16).padStart(64, '0'), productionCommit: (i < 30 ? 'd' : 'c').repeat(40) }));
    // An entry with a long time to live, invalidated now: pruned for its invalidation, not its expiry.
    await store.putBaselineCache(cacheEntry({ key: '9'.repeat(64), productionCommit: 'd'.repeat(40), expiresAt: iso(T0_MS + 10 * DAY_MS) }));
    const before = total();
    expect(await store.invalidateBaselineCache({ repository: 'acme/shop', productionCommitNot: 'c'.repeat(40) }, 'production_deployed')).toBe(31);
    expect(total() - before).toBe(1);
    const again = reopen();
    expect(await again.getBaselineCache('0'.repeat(64))).toMatchObject({ invalidatedAt: T0, invalidatedReason: 'production_deployed' });
    expect(await again.getBaselineCache((35).toString(16).padStart(64, '0'))).toMatchObject({ invalidatedAt: null, invalidatedReason: null });
    // Already invalidated entries keep their first date and reason.
    clock.t = T0_MS + 60_000;
    expect(await again.invalidateBaselineCache({ repository: 'acme/shop' }, 'other')).toBe(10);
    expect(await again.getBaselineCache('0'.repeat(64))).toMatchObject({ invalidatedAt: T0, invalidatedReason: 'production_deployed' });

    await again.putBaselineCache(cacheEntry({ key: 'f'.repeat(64), createdAt: iso(T0_MS + 2 * DAY_MS), expiresAt: iso(T0_MS + 3 * DAY_MS) }));
    // Pruning removes what was invalidated or expired before the cutoff, nothing else.
    expect(await again.pruneBaselineCache(iso(T0_MS))).toBe(0);
    expect(await again.pruneBaselineCache(iso(T0_MS + DAY_MS))).toBe(41);
    expect(await again.getBaselineCache('9'.repeat(64))).toBeNull();
    expect(await again.getBaselineCache('f'.repeat(64))).not.toBeNull();
    // Several removed repositories are deleted in one transaction.
    await again.putBaselineCache(cacheEntry({ key: 'e'.repeat(64), repository: 'acme/other' }));
    const c = counting();
    expect(await c.store.deleteBaselineCache(['acme/shop', 'acme/other', 'acme/none'])).toBe(2);
    expect(c.total()).toBe(1);
  });

  it('[STORE-009] a retention run of 500 rows from 3 repositories makes a handful of calls, not three per row', async () => {
    await migrated();
    const { store, calls, total } = counting();
    const bucket = new FakeR2Bucket();
    const blobs = new R2BlobStore(bucket);
    const expiresAt = iso(T0_MS + DAY_MS);
    const repos = ['acme/a', 'acme/b', 'acme/c'];
    const shared = await putVerified(blobs, bytesOf('kept: still referenced'), 'image/png');
    await store.putEvidence(sampleEvidence({ id: 'ev-keeper', sha256: shared.sha256, expiresAt: iso(T0_MS + 90 * DAY_MS) }));
    for (let i = 0; i < 500; i++) {
      const sha = i === 0 ? shared.sha256 : (await putVerified(blobs, bytesOf('expiring ' + i), 'image/png')).sha256;
      await store.putEvidence(sampleEvidence({ id: 'ev-' + i, sha256: sha, expiresAt, metadata: { repository: repos[i % 3]! } }));
    }
    clock.t = T0_MS + 2 * DAY_MS;
    const before = { ...calls, total: total() };
    bucket.calls.delete = 0;
    const result = await expireEvidence({ store, blobs, now: clock.now(), limit: 600 });
    expect(result).toEqual({ expired: 500, blobsDeleted: 499, blobsRetained: 1, more: false });
    // One list, ceil(500 / 90) = 6 reference queries, one transaction to mark, three audit appends of two calls each.
    expect(calls.all - before.all).toBe(1 + 6 + 3);
    expect(calls.batch - before.batch).toBe(1 + 3);
    expect(total() - before.total).toBe(14);
    expect(bucket.calls.delete).toBe(1);
    expect(bucket.objects.size).toBe(1);
    expect((await store.listAudit({})).map((a) => a.target.repository + ': ' + a.target.subject).sort()).toEqual([
      'acme/a: 167 evidence items',
      'acme/b: 167 evidence items',
      'acme/c: 166 evidence items',
    ]);
    expect(evidenceExpiredAt((await store.getEvidence('ev-499'))!)).toBe(iso(clock.t));
  });

  it('[STORE-009] a run bounded to some repositories leaves the rows of the others for the next run', async () => {
    const store = await migrated();
    const blobs = new MemoryBlobStore();
    for (let i = 0; i < 6; i++) {
      const stored = await putVerified(blobs, bytesOf('row ' + i), 'image/png');
      await store.putEvidence(sampleEvidence({ id: 'ev-' + i, sha256: stored.sha256, expiresAt: iso(T0_MS + DAY_MS - (6 - i)), metadata: { repository: 'acme/r' + (i % 3) } }));
    }
    clock.t = T0_MS + 2 * DAY_MS;
    const first = await expireEvidence({ store, blobs, now: clock.now(), limit: 100, maxRepositories: 2 });
    expect(first).toEqual({ expired: 4, blobsDeleted: 4, blobsRetained: 0, more: true });
    expect(evidenceExpiredAt((await store.getEvidence('ev-2'))!)).toBeNull();
    expect(await store.listAudit({})).toHaveLength(2);
    const second = await expireEvidence({ store, blobs, now: clock.now(), limit: 100, maxRepositories: 2 });
    expect(second).toEqual({ expired: 2, blobsDeleted: 2, blobsRetained: 0, more: false });
  });

  it('[BUDGET-010] spend totals cover every entry, beyond the 10,000 a listing returns', async () => {
    const store = await migrated();
    const total = 10_050;
    for (let start = 0; start < total; start += 2500) {
      await store.appendSpend(
        Array.from({ length: Math.min(2500, total - start) }, (_, k) => {
          const i = start + k;
          return spendInput({ reviewId: 'rev-' + (i % 4), costMicros: 1 + (i % 7), at: iso(T0_MS + (i % 3) * DAY_MS), ...(i % 2 ? { category: 'browser', model: null, stage: null } : {}) });
        }),
      );
    }
    const expected = Array.from({ length: total }, (_, i) => 1 + (i % 7)).reduce((a, b) => a + b, 0);
    expect(await store.listSpend({ repository: 'acme/shop' })).toHaveLength(10_000);
    const summary = await store.spendSummary({ repository: 'acme/shop' });
    expect(summary.totalMicros).toBe(expected);
    expect(summary.entries).toBe(total);
    expect(Object.values(summary.byDay).reduce((a, b) => a + b, 0)).toBe(expected);
    expect(Object.keys(summary.byDay).sort()).toEqual([T0.slice(0, 10), iso(T0_MS + DAY_MS).slice(0, 10), iso(T0_MS + 2 * DAY_MS).slice(0, 10)]);
    expect(summary.byCategory.model! + summary.byCategory.browser!).toBe(expected);
    expect(summary.priceTableVersions).toEqual(['2026-12-01.1']);
    const view = await readSpendView(store, { kind: 'installation', id: '42', period: null });
    expect(view.totals).toMatchObject({ totalMicros: expected, entries: total });
    expect(Object.keys(view.byMonth).sort()).toEqual(['2026-11', '2026-12']);
    expect(view.byMonth['2026-11']! + view.byMonth['2026-12']!).toBe(expected);
    // A review's model calls are read page by page, all of them.
    const review = await readSpendView(store, { kind: 'review', id: 'rev-0', period: null });
    expect(review.modelCalls).toHaveLength(Math.ceil(total / 4));
    expect(review.totals.entries).toBe(Math.ceil(total / 4));
    // Paging through entries returns each once.
    const page = await store.listSpend({ reviewId: 'rev-1', limit: 1000, afterSeq: 4000 });
    expect(page[0]!.seq).toBe(4002);
    expect(page).toHaveLength(1000);
  });
});

/* ------------------------------------------------------ blob backends */

/**
 * Like R2: a SHA-256 given at upload is checked against the bytes (a mismatch is refused) and kept as the
 * object's checksum, which `head` returns. Bytes change only by a new upload, which replaces the checksum.
 */
class FakeR2Bucket implements R2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; options: R2PutOptionsLike | undefined; checksum: string | null }>();
  writes = 0;
  readonly calls = { head: 0, get: 0, delete: 0 };

  async head(key: string): Promise<R2ObjectLike | null> {
    this.calls.head++;
    const object = this.objects.get(key);
    if (!object) return null;
    return { size: object.bytes.byteLength, checksums: object.checksum ? { sha256: hexBytes(object.checksum).buffer as ArrayBuffer } : {} };
  }
  async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
    this.calls.get++;
    const object = this.objects.get(key);
    return object ? { arrayBuffer: async () => object.bytes.slice().buffer as ArrayBuffer } : null;
  }
  async put(key: string, value: Uint8Array | ArrayBuffer, options?: R2PutOptionsLike): Promise<object | null> {
    const bytes = new Uint8Array(value).slice();
    if (options?.sha256 !== undefined && options.sha256 !== (await sha256Hex(bytes))) throw new Error('The SHA-256 checksum you specified did not match what we received.');
    // The condition and the write are one step, as in R2.
    if (options?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
    this.writes++;
    this.objects.set(key, { bytes, options, checksum: options?.sha256 ?? null });
    return { key };
  }
  async delete(keys: string | string[]): Promise<void> {
    this.calls.delete++;
    for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key);
  }
  /** Someone with access to the bucket uploads other bytes under the key (R2 never lets bytes change otherwise). */
  replace(key: string, bytes: Uint8Array, checksum: string | null = null): void {
    this.objects.set(key, { bytes, options: undefined, checksum });
  }
}

const hexBytes = (hex: string): Uint8Array => new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));

interface BlobBackend {
  blobs: BlobStore;
  /** Change stored bytes behind the store's back. */
  tamper(sha256: string, bytes: Uint8Array): void;
  close(): void;
}

const blobBackends: [string, () => BlobBackend][] = [
  [
    'MemoryBlobStore',
    () => {
      const objects = new Map<string, MemoryBlobObject>();
      return { blobs: new MemoryBlobStore(objects), tamper: (sha, bytes) => void (objects.get(sha)!.bytes = bytes), close: () => undefined };
    },
  ],
  [
    'FileBlobStore',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'yomorai-blobs-'));
      const blobs = new FileBlobStore(dir);
      return {
        blobs,
        tamper: (sha, bytes) => {
          chmodSync(blobs.pathFor(sha), 0o644);
          writeFileSync(blobs.pathFor(sha), bytes);
        },
        close: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
  ],
  [
    'R2BlobStore on an R2 look-alike',
    () => {
      const bucket = new FakeR2Bucket();
      return { blobs: new R2BlobStore(bucket), tamper: (sha, bytes) => bucket.replace(`evidence/sha256/${sha}`, bytes), close: () => undefined };
    },
  ],
];

describe.each(blobBackends)('blob store contract: %s', (_name, create) => {
  let backend: BlobBackend;
  beforeEach(() => {
    backend = create();
  });
  afterEach(() => backend.close());

  it('[STORE-002] an object is stored under the SHA-256 of its bytes and read back unchanged', async () => {
    const bytes = bytesOf('a screenshot');
    const stored = await putVerified(backend.blobs, bytes, 'image/png');
    expect(stored).toEqual({ sha256: await sha256Hex(bytes), bytes: bytes.byteLength, created: true });
    expect(await backend.blobs.has(stored.sha256)).toBe(true);
    expect(await backend.blobs.get(stored.sha256)).toEqual(bytes);
    expect(await readVerified(backend.blobs, stored.sha256)).toEqual(bytes);
    const empty = await putVerified(backend.blobs, new Uint8Array(), 'application/octet-stream');
    expect(await readVerified(backend.blobs, empty.sha256)).toEqual(new Uint8Array());
  });

  it('[STORE-002] bytes are refused under a key that is not their hash', async () => {
    const wrong = await sha256Hex('something else');
    expect(await codeOf(backend.blobs.put(wrong, bytesOf('a screenshot'), 'image/png'))).toBe('invalid_input');
    expect(await backend.blobs.has(wrong)).toBe(false);
    for (const key of ['../../etc/passwd', 'ABC', '1'.repeat(63), `${'1'.repeat(64)}/x`]) {
      expect(await codeOf(backend.blobs.put(key, bytesOf('x'), 'text/plain'))).toBe('invalid_input');
      expect(await codeOf(backend.blobs.get(key))).toBe('invalid_input');
    }
  });

  it('[STORE-002] a tampered screenshot fails its integrity check', async () => {
    const stored = await putVerified(backend.blobs, bytesOf('the original screenshot'), 'image/png');
    backend.tamper(stored.sha256, bytesOf('a different screenshot!'));
    expect(await backend.blobs.get(stored.sha256)).toEqual(bytesOf('a different screenshot!'));
    const error = await readVerified(backend.blobs, stored.sha256).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(YomoraiError);
    expect((error as YomoraiError).code).toBe('evidence_integrity_failed');
    expect((error as YomoraiError).details).toMatchObject({ expected: stored.sha256 });
  });

  it('[STORE-002] a missing object is reported as not found', async () => {
    const absent = await sha256Hex('never stored');
    expect(await backend.blobs.get(absent)).toBeNull();
    expect(await backend.blobs.has(absent)).toBe(false);
    expect(await codeOf(readVerified(backend.blobs, absent))).toBe('not_found');
  });

  it('[STORE-003] an existing object is never overwritten', async () => {
    const bytes = bytesOf('written once');
    const first = await putVerified(backend.blobs, bytes, 'image/png');
    backend.tamper(first.sha256, bytesOf('marker: still the first object'));
    // A second put of the same content must leave the stored object untouched.
    expect(await backend.blobs.put(first.sha256, bytes, 'image/png')).toEqual({ created: false });
    expect(await backend.blobs.get(first.sha256)).toEqual(bytesOf('marker: still the first object'));
    // Different bytes can never be put under the existing key at all.
    expect(await codeOf(backend.blobs.put(first.sha256, bytesOf('replacement'), 'image/png'))).toBe('invalid_input');
  });

  it('[STORE-003] concurrent writers of the same object create it exactly once', async () => {
    const bytes = bytesOf('raced');
    const sha = await sha256Hex(bytes);
    const results = await Promise.all(Array.from({ length: 8 }, () => backend.blobs.put(sha, bytes, 'image/png')));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await readVerified(backend.blobs, sha)).toEqual(bytes);
  });

  it('[STORE-008] the status of an object: verified when intact, integrity_failed when replaced, missing when absent', async () => {
    const stored = await putVerified(backend.blobs, bytesOf('a screenshot to list'), 'image/png');
    expect(await blobStatus(backend.blobs, stored.sha256)).toBe('verified');
    expect(await blobStatus(backend.blobs, await sha256Hex('never stored'))).toBe('missing');
    backend.tamper(stored.sha256, bytesOf('other bytes under the same key'));
    expect(await blobStatus(backend.blobs, stored.sha256)).toBe('integrity_failed');
  });

  it('[STORE-009] several objects are deleted at once; absent ones are ignored', async () => {
    const a = await putVerified(backend.blobs, bytesOf('expiring a'), 'image/png');
    const b = await putVerified(backend.blobs, bytesOf('expiring b'), 'image/png');
    const kept = await putVerified(backend.blobs, bytesOf('kept'), 'image/png');
    await deleteBlobs(backend.blobs, [a.sha256, b.sha256, await sha256Hex('never stored')]);
    expect([await backend.blobs.has(a.sha256), await backend.blobs.has(b.sha256), await backend.blobs.has(kept.sha256)]).toEqual([false, false, true]);
  });

  it('[STORE-004] a deleted object is gone and deleting again is harmless', async () => {
    const stored = await putVerified(backend.blobs, bytesOf('expiring'), 'image/png');
    await backend.blobs.delete(stored.sha256);
    await backend.blobs.delete(stored.sha256);
    expect(await backend.blobs.has(stored.sha256)).toBe(false);
    expect(await backend.blobs.get(stored.sha256)).toBeNull();
  });
});

describe('blob backend specifics', () => {
  it('[STORE-001] the CLI stores evidence in a local directory under sha256/<aa>/<hash>, read-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yomorai-blobs-'));
    try {
      const blobs = new FileBlobStore(dir);
      const stored = await putVerified(blobs, bytesOf('local evidence'), 'image/png');
      const path = join(dir, 'sha256', stored.sha256.slice(0, 2), stored.sha256);
      expect(blobs.pathFor(stored.sha256)).toBe(path);
      expect(existsSync(path)).toBe(true);
      // A second store on the same directory sees the same objects.
      expect(await readVerified(new FileBlobStore(dir), stored.sha256)).toEqual(bytesOf('local evidence'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[STORE-001] R2 objects are keyed evidence/sha256/<hash> and carry their content type', async () => {
    const bucket = new FakeR2Bucket();
    const stored = await putVerified(new R2BlobStore(bucket), bytesOf('remote evidence'), 'image/png');
    const object = bucket.objects.get(`evidence/sha256/${stored.sha256}`);
    // STORE-008: the upload carries its SHA-256, which R2 checks against the bytes and keeps.
    expect(object?.options).toEqual({ onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'image/png' }, customMetadata: { sha256: stored.sha256 }, sha256: stored.sha256 });
  });

  it('[STORE-008] R2: an object uploaded with its hash is listed with one metadata request and no download', async () => {
    const bucket = new FakeR2Bucket();
    const blobs = new R2BlobStore(bucket);
    const stored = await Promise.all(['one', 'two', 'three'].map((t) => putVerified(blobs, bytesOf('screenshot ' + t), 'image/png')));
    bucket.calls.head = 0;
    for (const s of stored) expect(await blobStatus(blobs, s.sha256)).toBe('verified');
    expect(bucket.calls).toEqual({ head: 3, get: 0, delete: 0 });
    expect(await blobs.head(stored[0]!.sha256)).toEqual({ bytes: bytesOf('screenshot one').byteLength, sha256: stored[0]!.sha256 });
  });

  it('[STORE-008] R2: an object without an attested hash (stored earlier, or replaced) is read and hashed', async () => {
    const bucket = new FakeR2Bucket();
    const blobs = new R2BlobStore(bucket);
    const bytes = bytesOf('stored before uploads carried a hash');
    const sha = await sha256Hex(bytes);
    bucket.replace(blobs.keyFor(sha), bytes);
    expect(await blobs.head(sha)).toEqual({ bytes: bytes.byteLength, sha256: null });
    expect(await blobStatus(blobs, sha)).toBe('verified');
    expect(bucket.calls.get).toBe(1);
    // Replaced with other bytes and no hash: the read finds the mismatch.
    bucket.replace(blobs.keyFor(sha), bytesOf('replaced'));
    expect(await blobStatus(blobs, sha)).toBe('integrity_failed');
    // Replaced with other bytes and their own hash, as R2 would require: the attested hash is not the key.
    bucket.replace(blobs.keyFor(sha), bytesOf('replaced'), await sha256Hex(bytesOf('replaced')));
    const gets = bucket.calls.get;
    expect(await blobStatus(blobs, sha)).toBe('integrity_failed');
    expect(bucket.calls.get).toBe(gets);
    // R2 refuses an upload whose bytes do not match the hash it carries.
    await expect(bucket.put('x', bytesOf('a'), { sha256: sha })).rejects.toThrow(/did not match/);
  });

  it('[STORE-009] R2: deleting 2500 objects takes three calls of at most 1000 keys', async () => {
    const bucket = new FakeR2Bucket();
    const blobs = new R2BlobStore(bucket);
    const hashes = await Promise.all(Array.from({ length: 2500 }, (_, i) => sha256Hex('object ' + i)));
    for (const h of hashes) bucket.replace(blobs.keyFor(h), new Uint8Array());
    await deleteBlobs(blobs, hashes);
    expect(bucket.calls.delete).toBe(3);
    expect(bucket.objects.size).toBe(0);
  });

  it('[STORE-003] an R2 write is a conditional create: losing a race reports the object as existing', async () => {
    // `head` misses an object that another writer creates in the meantime.
    class RacingBucket extends FakeR2Bucket {
      override async head(): Promise<R2ObjectLike | null> {
        return null;
      }
    }
    const bucket = new RacingBucket();
    const blobs = new R2BlobStore(bucket);
    const bytes = bytesOf('raced in R2');
    expect((await putVerified(blobs, bytes, 'image/png')).created).toBe(true);
    expect((await putVerified(blobs, bytes, 'image/png')).created).toBe(false);
    expect(bucket.writes).toBe(1);
  });
});
