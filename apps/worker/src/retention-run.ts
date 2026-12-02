import type { BlobStore, MetadataStore } from '@yomorai/core';
import { BASELINE_CACHE_PRUNE_MS, expireEvidence } from '@yomorai/storage';

/**
 * STORE-009: one scheduled run stays well inside the Workers limit of 1000 subrequests per invocation. A pass
 * costs one list, one reference query per 90 hashes, one transaction, one R2 delete per 1000 keys and an audit
 * append (about two requests) per repository: about 1 + 6 + 1 + 1 + 2 x 25 = 59 for 500 rows of 25
 * repositories, so 8 passes stay under 500. What is left waits for the next night.
 */
export const RETENTION_RUN = { passes: 8, limit: 500, maxRepositories: 25 } as const;

export interface RetentionRunResult {
  expired: number;
  blobsDeleted: number;
  /** Rows were left for the next run. */
  more: boolean;
  /** Baseline-cache rows removed (STORE-006). */
  cachePruned: number;
}

/** STORE-004: the nightly run. Evidence past its retention period is removed and the removal is audited. */
export async function runRetention(p: {
  store: Pick<MetadataStore, 'listExpiredEvidence' | 'referencedBlobs' | 'markEvidenceExpiredMany' | 'appendAudit' | 'pruneBaselineCache'>;
  blobs: Pick<BlobStore, 'delete' | 'deleteMany'>;
  now: number;
}): Promise<RetentionRunResult> {
  let expired = 0;
  let blobsDeleted = 0;
  let more = false;
  for (let pass = 0; pass < RETENTION_RUN.passes; pass++) {
    const result = await expireEvidence({ store: p.store, blobs: p.blobs, now: p.now, limit: RETENTION_RUN.limit, maxRepositories: RETENTION_RUN.maxRepositories });
    expired += result.expired;
    blobsDeleted += result.blobsDeleted;
    more = result.more;
    if (!more) break;
  }
  // STORE-006: cache rows that can no longer be reused are removed a day after they expired or were invalidated.
  const cachePruned = await p.store.pruneBaselineCache(new Date(p.now - BASELINE_CACHE_PRUNE_MS).toISOString());
  return { expired, blobsDeleted, more, cachePruned };
}
