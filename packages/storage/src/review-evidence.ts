import type { MetadataStore } from '@yomorai/core';
import type { EvidenceItem, Finding, Review } from '@yomorai/schemas';

type Reader = Pick<MetadataStore, 'listEvidence' | 'getEvidence' | 'listFindings'>;
type Owner = Pick<Review, 'id'> & { target: Pick<Review['target'], 'repository'> };

/** The most evidence rows read at once: a review can cite hundreds, and each read is a database round trip. */
export const EVIDENCE_READ_CONCURRENCY = 6;

/** Maps `items` with at most `limit` calls of `fn` in flight; results keep the order of `items`. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Whether an evidence row another review captured can stand in this review (STORE-006, STORE-010): only a
 * production capture of the same repository, the only kind the production-baseline cache reuses.
 */
export function reusableEvidence(item: EvidenceItem, review: Owner): boolean {
  return item.reviewId !== review.id && item.metadata.repository === review.target.repository && item.metadata.environment === 'production';
}

/**
 * STORE-010: the evidence a review rests on. Its own rows, then every production capture of each execution it
 * reused from another review (STORE-006), found through the evidence its findings cite. Rows are returned as
 * stored; whether their bytes still match is for the caller to check, as for the review's own rows.
 */
export async function reviewEvidence(store: Reader, review: Owner, findings?: Finding[]): Promise<EvidenceItem[]> {
  const own = await store.listEvidence(review.id);
  const ids = new Set(own.map((e) => e.id));
  const cited = new Set<string>();
  for (const f of findings ?? (await store.listFindings(review.id))) for (const id of f.productionEvidence) if (!ids.has(id)) cited.add(id);
  if (cited.size === 0) return own;
  // An execution is named by its originating review and its id; every capture of it belongs to the reuse.
  const executions = new Map<string, Set<string>>();
  const foreign: EvidenceItem[] = [];
  for (const item of await mapLimit([...cited], EVIDENCE_READ_CONCURRENCY, (id) => store.getEvidence(id))) {
    if (!item || !reusableEvidence(item, review)) continue;
    foreign.push(item);
    const of = executions.get(item.reviewId) ?? new Set<string>();
    of.add(item.metadata.executionId);
    executions.set(item.reviewId, of);
  }
  const out = [...own];
  for (const [origin, executionIds] of executions) {
    for (const item of await store.listEvidence(origin, { environment: 'production' })) {
      if (ids.has(item.id) || !executionIds.has(item.metadata.executionId) || !reusableEvidence(item, review)) continue;
      ids.add(item.id);
      out.push(item);
    }
  }
  // A cited row the origin no longer lists (none should be) is still shown, so its status is not hidden.
  for (const item of foreign) {
    if (ids.has(item.id)) continue;
    ids.add(item.id);
    out.push(item);
  }
  return out;
}
