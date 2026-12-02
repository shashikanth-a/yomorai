import type { BlobStore, MetadataStore } from '@yomorai/core';
import type { AuditInput, EvidenceItem, EvidenceKind, RepoConfig } from '@yomorai/schemas';

/**
 * STORE-004. An expired evidence row keeps its shape; reads carry
 * `note: 'evidence_expired:<ISO time the blob was removed>'`.
 */
export const EVIDENCE_EXPIRED_PREFIX = 'evidence_expired:';

/** When the evidence was expired, or null if it is still available. */
export function evidenceExpiredAt(item: Pick<EvidenceItem, 'note'>): string | null {
  return item.note?.startsWith(EVIDENCE_EXPIRED_PREFIX) ? item.note.slice(EVIDENCE_EXPIRED_PREFIX.length) : null;
}

type Retention = RepoConfig['retention'];

export function retentionDaysFor(kind: EvidenceKind, retention: Retention): number {
  switch (kind) {
    case 'screenshot':
    case 'diff_mask':
    case 'image_crop':
      return retention.screenshotsDays;
    case 'dom_snapshot':
    case 'ax_tree':
    case 'focus_order':
    case 'axe':
    case 'step_outcomes':
    case 'runtime_events':
    case 'resource_timing':
      return retention.domDays;
    case 'lighthouse':
      return retention.performanceDays;
    case 'model_io':
      return retention.modelIoDays;
  }
}

const DAY_MS = 86_400_000;

/** The `expiresAt` for evidence of this kind captured at `nowMs`. */
export function expiryFor(kind: EvidenceKind, retention: Retention, nowMs: number): string {
  return new Date(nowMs + retentionDaysFor(kind, retention) * DAY_MS).toISOString();
}

export interface ExpireEvidenceOptions {
  store: Pick<MetadataStore, 'listExpiredEvidence' | 'blobReferenced' | 'markEvidenceExpired' | 'appendAudit'>;
  blobs: Pick<BlobStore, 'delete'>;
  /**
   * Epoch milliseconds. Use the same clock the metadata store was built with:
   * the store decides with its own clock whether a blob is still referenced.
   */
  now: number;
  /** Maximum number of evidence rows handled in this run. */
  limit: number;
  /** Where audit records go; defaults to the store's audit log. */
  audit?: (record: AuditInput) => Promise<unknown>;
}

export interface ExpireEvidenceResult {
  expired: number;
  blobsDeleted: number;
  /** Blobs kept because evidence that has not expired references the same content. */
  blobsRetained: number;
  /** True when the run stopped at `limit`; call again to continue. */
  more: boolean;
}

/**
 * One run of the retention job (STORE-004). For each expired row the blob is
 * deleted first (unless unexpired evidence shares it) and the row is marked
 * afterwards, so an interrupted run is simply repeated. Emits one
 * `evidence_expired` audit record per repository touched.
 */
export async function expireEvidence(opts: ExpireEvidenceOptions): Promise<ExpireEvidenceResult> {
  const nowIso = new Date(opts.now).toISOString();
  const items = await opts.store.listExpiredEvidence(nowIso, opts.limit);
  const deletedByHash = new Map<string, boolean>();
  const perRepository = new Map<string, number>();
  let blobsDeleted = 0;
  let blobsRetained = 0;

  for (const item of items) {
    if (!deletedByHash.has(item.sha256)) {
      const referenced = await opts.store.blobReferenced(item.sha256);
      if (referenced) blobsRetained++;
      else {
        await opts.blobs.delete(item.sha256);
        blobsDeleted++;
      }
      deletedByHash.set(item.sha256, !referenced);
    }
    await opts.store.markEvidenceExpired(item.id, nowIso);
    perRepository.set(item.metadata.repository, (perRepository.get(item.metadata.repository) ?? 0) + 1);
  }

  const audit = opts.audit ?? ((record: AuditInput) => opts.store.appendAudit(record));
  for (const [repository, count] of perRepository) {
    await audit({
      timestamp: nowIso,
      actor: { type: 'system', id: 'retention' },
      action: 'evidence_expired',
      target: { repository, subject: `${count} evidence item${count === 1 ? '' : 's'}` },
      outcome: 'success',
      reason: 'retention_period_passed',
    });
  }

  return { expired: items.length, blobsDeleted, blobsRetained, more: items.length >= opts.limit && items.length > 0 };
}
