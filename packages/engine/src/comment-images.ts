import type { BlobStore, MetadataStore } from '@yomorai/core';
import { SEVERITY_ORDER, type Box, type CommentImageRef, type CommentImages, type DomSnapshot, type EvidenceItem, type Finding } from '@yomorai/schemas';
import { sha256Hex } from '@yomorai/security';
import { evidenceExpiredAt } from '@yomorai/storage';
import { cropPng } from './crop.ts';

/**
 * GH-008: the production and preview crops a pull-request comment shows under a visual finding.
 *
 * Where: here, after classification, in the engine. The affected region is known only once the screenshots
 * were compared, so the browser executor cannot cut it; and cutting only the findings the comment shows keeps
 * the work to a few crops per review instead of one per checkpoint.
 *
 * Masks: a crop is cut from a copy of the stored screenshot in which every masked, redaction-selected and
 * secret-bearing region is filled first (the same `fills` the model path uses, MODEL-008). A screenshot whose
 * regions cannot be determined gets no crop; without a preview crop the finding has no images at all.
 *
 * Authentication: no crop is ever cut for a finding whose scenario used an authentication profile in either
 * environment. A crop is served at an anonymous capability URL that GitHub's image proxy fetches, and a
 * logged-in page shows content (names, orders, account data) that no configured mask is known to cover; such
 * a finding keeps its evidence links, which need a dashboard session.
 *
 * Expiry: each crop is `image_crop` evidence that expires when the screenshot it was cut from does, so the
 * retention run removes both together and a capability URL never outlives its source.
 *
 * Idempotent: a crop's id is derived from the review, the finding, the environment, the source and the
 * region, so a retried or repeated report step finds the crop it stored before instead of adding another.
 */

/** Whether a review stores crops: the repository wants images (`report.commentImages`) and the host serves them. */
export const wantsCommentImages = (config: { report: { commentImages: boolean } }, host: { commentImages?: boolean }): boolean => config.report.commentImages && host.commentImages === true;

/** At most this many findings get images: the most severe ones the comment shows in full. */
export const MAX_COMMENT_IMAGE_FINDINGS = 10;
const CROP = { padding: 48, maxSide: 800 } as const;

export interface CommentImageDeps {
  reviewId: string;
  store: Pick<MetadataStore, 'getEvidence' | 'putEvidence'>;
  blobs: Pick<BlobStore, 'put'>;
  /** Verified bytes of an evidence item. */
  bytesOf(evidenceId: string): Promise<Uint8Array | null>;
  /** The DOM snapshot among these evidence ids, if any. */
  domOf(evidence: string[]): Promise<DomSnapshot | null>;
  /** Regions to fill before cropping (masks, redaction selectors, secrets), or null when they cannot be determined. */
  fills(dom: DomSnapshot | null): Box[] | null;
  /**
   * Whether the scenario ran (or may have run) with an authentication profile in either environment. An
   * unknown scenario must answer true: a crop is cut only when the run is known to be anonymous.
   */
  authenticated(scenarioId: string): boolean;
  /** Device pixels per CSS pixel of a viewport profile. */
  scaleOf(viewport: string): number;
  /** Expiry for a crop whose source has none recorded. */
  fallbackExpiry(): string;
  nowIso(): string;
  /** Called once for each crop newly stored, for storage metering. */
  stored?(evidenceId: string, bytes: number): Promise<void>;
}

const rank = (f: Finding) => SEVERITY_ORDER.length - 1 - SEVERITY_ORDER.indexOf(f.severity);

/**
 * Findings the comment shows in full (not intended, environmental or informational) that have a region and
 * come from an anonymous scenario, most severe first.
 */
export function commentImageCandidates(findings: readonly Finding[], authenticated: (scenarioId: string) => boolean): Finding[] {
  return findings
    .filter(
      (f) => f.observation.region && !authenticated(f.observation.scenarioId) && f.classification !== 'intended_change' && f.classification !== 'environmental_difference' && f.severity !== 'info',
    )
    .sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_COMMENT_IMAGE_FINDINGS);
}

async function screenshotAmong(deps: CommentImageDeps, ids: readonly string[]): Promise<EvidenceItem | null> {
  for (const id of ids) {
    const item = await deps.store.getEvidence(id);
    if (item?.kind === 'screenshot' && !evidenceExpiredAt(item)) return item;
  }
  return null;
}

async function cropOf(deps: CommentImageDeps, f: Finding, environment: 'production' | 'preview', evidence: string[]): Promise<CommentImageRef | null> {
  const source = await screenshotAmong(deps, evidence);
  if (!source) return null;
  const region = f.observation.region!;
  const key = [deps.reviewId, f.id, environment, source.id, region.x, region.y, region.width, region.height].join('|');
  const id = 'crop-' + (await sha256Hex(new TextEncoder().encode(key))).slice(0, 40);
  const existing = await deps.store.getEvidence(id);
  if (existing) return existing.kind === 'image_crop' && existing.expiresAt && !evidenceExpiredAt(existing) ? { evidenceId: id, expiresAt: existing.expiresAt } : null;
  // MODEL-008's rule applies here as well: an image whose sensitive regions are unknown is not shown.
  const fill = deps.fills(await deps.domOf(evidence));
  if (fill === null) return null;
  const png = await deps.bytesOf(source.id);
  if (!png) return null;
  const bytes = await cropPng(png, region, deps.scaleOf(f.viewport), { ...CROP, fill });
  const sha256 = await sha256Hex(bytes);
  const expiresAt = source.expiresAt ?? deps.fallbackExpiry();
  await deps.blobs.put(sha256, bytes, 'image/png');
  await deps.store.putEvidence({
    id,
    reviewId: deps.reviewId,
    kind: 'image_crop',
    sha256,
    bytes: bytes.byteLength,
    contentType: 'image/png',
    metadata: { ...source.metadata, timestamp: deps.nowIso() },
    note: 'crop of ' + source.id,
    expiresAt,
  });
  await deps.stored?.(id, bytes.byteLength);
  return { evidenceId: id, expiresAt };
}

/** The crops of the findings the comment shows with images. A finding without a preview crop is left out. */
export async function commentImagesFor(findings: readonly Finding[], deps: CommentImageDeps): Promise<CommentImages[]> {
  const out: CommentImages[] = [];
  for (const f of commentImageCandidates(findings, deps.authenticated)) {
    // The observation's own evidence: the screenshot and DOM snapshot of the checkpoint the region belongs to.
    const preview = await cropOf(deps, f, 'preview', f.observation.previewEvidence);
    if (!preview) continue;
    const production = await cropOf(deps, f, 'production', f.observation.productionEvidence);
    out.push({ findingId: f.id, production, preview });
  }
  return out;
}
