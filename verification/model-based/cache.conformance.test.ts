import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cacheEntryFor, reuseBaseline } from '@yomorai/engine';
import { MemoryBlobStore, SqlMetadataStore } from '@yomorai/storage';
import { sha256Hex } from '@yomorai/security';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';

/**
 * Conformance of the production-baseline cache (STORE-006) to formal/cache/Cache.tla, over the real
 * store, blob store and reuse checks:
 *
 *   Deploy     production starts serving another commit
 *   Capture    a complete or partial capture at the commit production serves, under a key
 *   Tamper     the bytes of an entry's evidence are changed behind the store's back
 *   Tick       time passes
 *   Reuse      `reuseBaseline` for a key
 *   Prune      the retention run removes invalidated and expired entries (`pruneBaselineCache`)
 *
 * Invariants checked after every reuse, as in the model:
 *   NoStaleReuse               the reused entry was captured at the commit production reports now
 *   OnlyCompleteVerifiedReuse  it was complete, untampered, of the same key and within its time to live
 */

const COMMITS = ['a'.repeat(40), 'c'.repeat(40)];
const KEYS = ['1'.repeat(64), '2'.repeat(64)];
const TTL_MS = 2 * 60_000;

type Action = { type: 'deploy' } | { type: 'capture'; key: number; complete: boolean } | { type: 'tamper'; key: number } | { type: 'tick' } | { type: 'reuse'; key: number } | { type: 'prune' };

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.constant({ type: 'deploy' as const }),
  fc.record({ type: fc.constant('capture' as const), key: fc.integer({ min: 0, max: 1 }), complete: fc.boolean() }),
  fc.record({ type: fc.constant('tamper' as const), key: fc.integer({ min: 0, max: 1 }) }),
  fc.constant({ type: 'tick' as const }),
  fc.record({ type: fc.constant('reuse' as const), key: fc.integer({ min: 0, max: 1 }) }),
  fc.constant({ type: 'prune' as const }),
);

async function run(actions: Action[], opts: { skipCommitCheck?: boolean } = {}): Promise<string[]> {
  const driver = nodeSqliteDriver(':memory:');
  let now = Date.parse('2026-11-30T10:00:00.000Z');
  const store = new SqlMetadataStore(driver, { clock: { now: () => now } });
  await store.migrate();
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const blobs = new MemoryBlobStore(objects);
  let serving = 0;
  let n = 0;
  // What the model knows about each key's latest entry, to check the invariants against.
  const truth = new Map<string, { commit: string; complete: boolean; tampered: boolean; created: number }>();
  const violations: string[] = [];
  const fetcher = (async () => new Response(COMMITS[serving]!)) as unknown as typeof fetch;

  for (const a of actions) {
    if (a.type === 'deploy') serving = 1 - serving;
    else if (a.type === 'tick') now += 60_000;
    else if (a.type === 'prune') await store.pruneBaselineCache(new Date(now).toISOString());
    else if (a.type === 'capture') {
      const key = KEYS[a.key]!;
      const bytes = new TextEncoder().encode('capture ' + ++n);
      const sha = await sha256Hex(bytes);
      await blobs.put(sha, bytes, 'image/png');
      const evidenceId = 'ev-' + n;
      await store.putEvidence({
        id: evidenceId,
        reviewId: 'rev-' + n,
        kind: 'screenshot',
        sha256: sha,
        bytes: bytes.length,
        contentType: 'image/png',
        expiresAt: null,
        metadata: {
          repository: 'acme/shop',
          prNumber: 1,
          commitSha: COMMITS[serving]!,
          deploymentId: 'p',
          environment: 'production',
          route: '/',
          viewport: 'desktop-1440',
          browserProvider: 'x',
          browserVersion: '1',
          timestamp: new Date(now).toISOString(),
          scenarioId: 'sc-1',
          executionId: 'ex-' + n,
          checkpoint: 'final',
          pass: 1,
          attempt: 1,
        },
      });
      const entry = await cacheEntryFor({
        store,
        key,
        repository: 'acme/shop',
        productionCommit: COMMITS[serving]!,
        scenarioId: 'sc-1',
        pass: 1,
        originReviewId: 'rev-' + n,
        run: { ref: { executionId: 'ex-' + n, index: { 'final:screenshot': evidenceId }, completed: a.complete, navigationFailed: false, authChallenge: null }, gaps: [] },
        nowMs: now,
        ttlMs: TTL_MS,
      });
      if (entry) {
        await store.putBaselineCache(entry);
        truth.set(key, { commit: COMMITS[serving]!, complete: true, tampered: false, created: now });
      } else {
        // A partial capture is never stored, and replaces what the key held.
        await store.invalidateBaselineCache({ key }, 'partial_capture');
        truth.delete(key);
      }
    } else if (a.type === 'tamper') {
      const entry = await store.getBaselineCache(KEYS[a.key]!);
      if (!entry) continue;
      for (const sha of Object.values(entry.evidence)) {
        const o = objects.get(sha);
        if (o) objects.set(sha, { ...o, bytes: new Uint8Array([9]) });
      }
      const t = truth.get(KEYS[a.key]!);
      if (t) t.tampered = true;
    } else {
      const key = KEYS[a.key]!;
      const discovered = COMMITS[opts.skipCommitCheck ? 0 : serving]!;
      const r = await reuseBaseline(
        {
          store,
          blobs,
          fetch: opts.skipCommitCheck ? ((async () => new Response(COMMITS[0]!)) as unknown as typeof fetch) : fetcher,
          nowMs: now,
          repository: 'acme/shop',
          production: { url: 'https://app.example.com', sha: discovered },
          buildIdPath: '/build-id',
        },
        key,
      );
      if ('hit' in r) {
        const t = truth.get(key);
        if (r.hit.productionCommit !== COMMITS[serving]) violations.push('NoStaleReuse');
        if (!t || !t.complete || t.tampered || now - t.created >= TTL_MS || r.hit.key !== key) violations.push('OnlyCompleteVerifiedReuse');
      }
    }
  }
  driver.close();
  return violations;
}

describe('production-baseline cache conformance to formal/cache', () => {
  it('[STORE-006] no reuse is ever stale, partial, tampered, expired or of another key, in any interleaving', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 25 }), async (actions) => {
        expect(await run(actions)).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });

  it('[STORE-006] the planted bug of the model (no re-read of production at reuse) is caught', async () => {
    // Capture at A, deploy C, reuse believing discovery's stale A: the model's counterexample.
    const violations = await run([{ type: 'capture', key: 0, complete: true }, { type: 'deploy' }, { type: 'reuse', key: 0 }], { skipCommitCheck: true });
    expect(violations).toContain('NoStaleReuse');
  });
});
