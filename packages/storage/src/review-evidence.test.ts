import { describe, expect, it } from 'vitest';
import { nodeSqliteDriver } from '../../adapters-node/src/storage/sqlite.ts';
import { SqlMetadataStore } from './metadata-store.ts';
import { EVIDENCE_READ_CONCURRENCY, reusableEvidence, reviewEvidence } from './review-evidence.ts';
import { sampleEvidence, sampleFinding, sampleReview, T0_MS } from './testing.ts';

const REPO = 'acme/shop';

/** Review A captured production (two executions); review B reused one of them and captured only its preview. */
async function setup() {
  const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock: { now: () => T0_MS } });
  await store.migrate();
  const a = sampleReview({ id: 'rev-a' });
  const b = sampleReview({ id: 'rev-b' });
  await store.saveReview(a);
  await store.saveReview(b);
  const production = { repository: REPO, environment: 'production' as const, executionId: 'exec-1' };
  await store.putEvidence(sampleEvidence({ id: 'a-prod-shot', reviewId: a.id, metadata: production }));
  await store.putEvidence(sampleEvidence({ id: 'a-prod-dom', reviewId: a.id, kind: 'dom_snapshot', metadata: production }));
  await store.putEvidence(sampleEvidence({ id: 'a-prod-other', reviewId: a.id, metadata: { ...production, executionId: 'exec-2' } }));
  await store.putEvidence(sampleEvidence({ id: 'a-preview', reviewId: a.id, metadata: { repository: REPO, environment: 'preview', executionId: 'exec-1' } }));
  await store.putEvidence(sampleEvidence({ id: 'b-preview', reviewId: b.id, metadata: { repository: REPO, environment: 'preview', executionId: 'exec-3' } }));
  await store.putEvidence(sampleEvidence({ id: 'x-prod', reviewId: 'rev-x', metadata: { ...production, repository: 'acme/elsewhere' } }));
  return { store, a, b };
}

describe('reviewEvidence', () => {
  it('[STORE-010] adds every production capture of an execution the findings cite from another review', async () => {
    const { store, b } = await setup();
    await store.saveFindings(b.id, [sampleFinding({ productionEvidence: ['a-prod-shot'], previewEvidence: ['b-preview'] })]);
    expect((await reviewEvidence(store, b)).map((e) => e.id)).toEqual(['b-preview', 'a-prod-shot', 'a-prod-dom']);
  });

  it('[STORE-010] returns only its own rows when nothing is reused, and never another repository or a preview', async () => {
    const { store, a, b } = await setup();
    expect((await reviewEvidence(store, a)).map((e) => e.id)).toEqual(['a-prod-shot', 'a-prod-dom', 'a-prod-other', 'a-preview']);
    const cited = sampleFinding({ productionEvidence: ['x-prod', 'a-preview', 'nope'], previewEvidence: ['b-preview'] });
    expect((await reviewEvidence(store, b, [cited])).map((e) => e.id)).toEqual(['b-preview']);
    const owner = { id: b.id, target: { repository: REPO } };
    expect(reusableEvidence(sampleEvidence({ reviewId: 'rev-a', metadata: { repository: REPO, environment: 'production' } }), owner)).toBe(true);
    expect(reusableEvidence(sampleEvidence({ reviewId: b.id, metadata: { repository: REPO, environment: 'production' } }), owner)).toBe(false);
  });
});

describe('reviewEvidence reads', () => {
  it('[STORE-010] reads the cited rows of another review at most EVIDENCE_READ_CONCURRENCY at a time', async () => {
    const owner = { id: 'rev-b', target: { repository: REPO } };
    const ids = Array.from({ length: 40 }, (_, i) => 'a-prod-' + i);
    let inFlight = 0;
    let peak = 0;
    const store = {
      listEvidence: async () => [],
      listFindings: async () => [],
      getEvidence: async (id: string) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return sampleEvidence({ id, reviewId: 'rev-a', metadata: { repository: REPO, environment: 'production', executionId: 'exec-1' } });
      },
    };
    const items = await reviewEvidence(store, owner, [sampleFinding({ productionEvidence: ids, previewEvidence: ['b-preview'] })]);
    expect(items.map((e) => e.id)).toEqual(ids);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(EVIDENCE_READ_CONCURRENCY);
  });
});
