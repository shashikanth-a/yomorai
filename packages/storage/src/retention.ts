import type { BlobStore, MetadataStore } from '@yomorai/core';
import type { AuditInput, EvidenceItem, EvidenceKind, RepoConfig } from '@yomorai/schemas';
import { deleteBlobs } from './blobs.ts';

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
  store: Pick<MetadataStore, 'listExpiredEvidence' | 'referencedBlobs' | 'markEvidenceExpiredMany' | 'appendAudit'>;
  blobs: Pick<BlobStore, 'delete' | 'deleteMany'>;
  /**
   * Epoch milliseconds. Use the same clock the metadata store was built with:
   * the store decides with its own clock whether a blob is still referenced.
   */
  now: number;
  /** Maximum number of evidence rows handled in this run. */
  limit: number;
  /**
   * Maximum number of repositories handled in this run (each costs one audit append). Rows of further
   * repositories are left for the next run. Default: no limit.
   */
  maxRepositories?: number;
  /** Where audit records go; defaults to the store's audit log. */
  audit?: (record: AuditInput) => Promise<unknown>;
}

export interface ExpireEvidenceResult {
  expired: number;
  blobsDeleted: number;
  /** Blobs kept because evidence that has not expired references the same content. */
  blobsRetained: number;
  /** True when the run stopped at `limit` or `maxRepositories`; call again to continue. */
  more: boolean;
}

/**
 * One run of the retention job (STORE-004, STORE-009, AUDIT-006). The expired rows are read in one query; which
 * of their blobs unexpired evidence still shares is asked in one query per chunk of hashes. Then, in this order:
 * one `evidence_expired` audit record per repository touched; the other blobs deleted in as few calls as the blob
 * store allows; the rows marked in one transaction. The records go first, so no evidence is ever removed without
 * its record: a run that fails before them deletes nothing, and a run interrupted after them is simply repeated
 * (the repeated run writes its records again, so an interrupted expiry may be recorded twice, never not at all).
 */
export async function expireEvidence(opts: ExpireEvidenceOptions): Promise<ExpireEvidenceResult> {
  const nowIso = new Date(opts.now).toISOString();
  const listed = await opts.store.listExpiredEvidence(nowIso, opts.limit);
  const perRepository = new Map<string, number>();
  const items: typeof listed = [];
  for (const item of listed) {
    const repository = item.metadata.repository;
    if (!perRepository.has(repository) && opts.maxRepositories !== undefined && perRepository.size >= opts.maxRepositories) continue;
    perRepository.set(repository, (perRepository.get(repository) ?? 0) + 1);
    items.push(item);
  }

  const hashes = [...new Set(items.map((i) => i.sha256))];
  const referenced = await opts.store.referencedBlobs(hashes);
  const unreferenced = hashes.filter((h) => !referenced.has(h));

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

  await deleteBlobs(opts.blobs, unreferenced);
  await opts.store.markEvidenceExpiredMany(
    items.map((i) => i.id),
    nowIso,
  );

  const more = (listed.length >= opts.limit && listed.length > 0) || items.length < listed.length;
  return { expired: items.length, blobsDeleted: unreferenced.length, blobsRetained: hashes.length - unreferenced.length, more };
}
