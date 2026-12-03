import type { BlobStore, MetadataStore } from '@yomorai/core';
import { YomoraiError, type EvidenceKind, type IntentRecord, type Scenario } from '@yomorai/schemas';
import { sha256Hex } from '@yomorai/security';
import { readVerified } from './blobs.ts';
import type { ReviewDocumentReader } from './metadata-store.ts';
import { evidenceExpiredAt } from './retention.ts';
import { reviewEvidence } from './review-evidence.ts';

/* ---------------------------------------------------------------- tar */

export interface TarEntry {
  path: string;
  bytes: Uint8Array;
}

const BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function tarHeader(path: string, size: number, mtimeSeconds: number): Uint8Array {
  const header = new Uint8Array(BLOCK);
  const put = (text: string, offset: number, length: number): void => {
    const bytes = encoder.encode(text);
    if (bytes.length > length) throw new YomoraiError('internal', `tar field too long: ${text}`);
    header.set(bytes, offset);
  };
  const octal = (n: number, digits: number): string => n.toString(8).padStart(digits, '0');
  put(path, 0, 100);
  put(octal(0o644, 7) + '\0', 100, 8);
  put(octal(0, 7) + '\0', 108, 8);
  put(octal(0, 7) + '\0', 116, 8);
  put(octal(size, 11) + '\0', 124, 12);
  put(octal(mtimeSeconds, 11) + '\0', 136, 12);
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // regular file
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  const sum = header.reduce((a, b) => a + b, 0);
  put(octal(sum, 6) + '\0 ', 148, 8);
  return header;
}

/** Write an uncompressed POSIX (ustar) archive of regular files. */
export function writeTar(entries: readonly TarEntry[], mtimeSeconds = 0): Uint8Array {
  const padded = (n: number): number => Math.ceil(n / BLOCK) * BLOCK;
  const total = entries.reduce((sum, e) => sum + BLOCK + padded(e.bytes.byteLength), 0) + 2 * BLOCK;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const entry of entries) {
    out.set(tarHeader(entry.path, entry.bytes.byteLength, mtimeSeconds), offset);
    out.set(entry.bytes, offset + BLOCK);
    offset += BLOCK + padded(entry.bytes.byteLength);
  }
  return out;
}

/** Read an archive produced by `writeTar`. Throws when a header is damaged or the archive is truncated. */
export function readTar(tar: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  const text = (block: Uint8Array, offset: number, length: number): string => {
    const field = block.subarray(offset, offset + length);
    const end = field.indexOf(0);
    return decoder.decode(end === -1 ? field : field.subarray(0, end));
  };
  let offset = 0;
  for (;;) {
    if (offset + BLOCK > tar.byteLength) throw new Error('archive is truncated');
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) return entries;
    const stored = parseInt(text(header, 148, 8).trim(), 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (stored !== sum) throw new Error(`archive header at offset ${offset} is damaged`);
    const type = header[156];
    if (type !== 0x30 && type !== 0) throw new Error(`unsupported archive entry type at offset ${offset}`);
    const size = parseInt(text(header, 124, 12).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + BLOCK + size > tar.byteLength) throw new Error('archive is truncated');
    entries.push({ path: text(header, 0, 100), bytes: tar.slice(offset + BLOCK, offset + BLOCK + size) });
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
}

/* ------------------------------------------------------------- export */

export type ExportFileKind = 'review' | 'report' | 'findings' | 'intent' | 'scenarios' | EvidenceKind;

export interface ExportManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
  kind: ExportFileKind;
  /** null for the metadata documents. */
  evidenceId: string | null;
  /** True when the file is not in the archive; `reason` says why. */
  missing?: true;
  reason?: 'evidence_expired' | 'blob_missing' | 'evidence_integrity_failed';
  expiredAt?: string;
}

export interface ExportManifest {
  formatVersion: 1;
  reviewId: string;
  generatedAt: string;
  files: ExportManifestEntry[];
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/json': 'json',
  'text/html': 'html',
  'text/plain': 'txt',
};

const extensionFor = (contentType: string): string => EXTENSIONS[contentType.split(';')[0]!.trim().toLowerCase()] ?? 'bin';

export interface ExportReviewOptions {
  /** A store that also implements `ReviewDocumentReader` supplies intent and scenarios directly; otherwise they come from the report. */
  store: MetadataStore & Partial<ReviewDocumentReader>;
  blobs: BlobStore;
  reviewId: string;
  /** Epoch milliseconds used for `generatedAt`; defaults to the current time. */
  now?: number;
}

/**
 * STORE-005: one archive with a review's metadata, findings and evidence and a
 * manifest of hashes. Evidence that has expired, is absent or fails its
 * integrity check is listed in the manifest with `missing: true`.
 */
export async function exportReview(opts: ExportReviewOptions): Promise<Uint8Array> {
  const { store, blobs, reviewId } = opts;
  const review = await store.getReview(reviewId);
  if (!review) throw new YomoraiError('not_found', `review ${reviewId} does not exist`);
  const report = await store.getReport(reviewId);
  const findings = await store.listFindings(reviewId);
  const intent: IntentRecord | null = (await store.getIntent?.(reviewId)) ?? report?.intent ?? null;
  const storedScenarios: Scenario[] = (await store.listScenarios?.(reviewId)) ?? [];
  const scenarios = storedScenarios.length > 0 ? storedScenarios : (report?.scenarios ?? []);
  const generatedAt = new Date(opts.now ?? Date.now()).toISOString();

  const entries: TarEntry[] = [];
  const files: ExportManifestEntry[] = [];
  const documents: [ExportFileKind, unknown][] = [
    ['review', review],
    ['report', report],
    ['findings', findings],
    ['intent', intent],
    ['scenarios', scenarios],
  ];
  for (const [kind, value] of documents) {
    const bytes = encoder.encode(JSON.stringify(value, null, 2) + '\n');
    const path = `${kind}.json`;
    entries.push({ path, bytes });
    files.push({ path, sha256: await sha256Hex(bytes), bytes: bytes.byteLength, kind, evidenceId: null });
  }

  const written = new Set<string>();
  // STORE-010: the production captures reused from another review are part of what the findings rest on.
  for (const item of await reviewEvidence(store, review, findings)) {
    const path = `evidence/${item.sha256}.${extensionFor(item.contentType)}`;
    const entry: ExportManifestEntry = { path, sha256: item.sha256, bytes: item.bytes, kind: item.kind, evidenceId: item.id };
    const expiredAt = evidenceExpiredAt(item);
    if (expiredAt !== null) {
      files.push({ ...entry, missing: true, reason: 'evidence_expired', expiredAt });
      continue;
    }
    try {
      const bytes = await readVerified(blobs, item.sha256);
      if (!written.has(path)) {
        written.add(path);
        entries.push({ path, bytes });
      }
      files.push({ ...entry, bytes: bytes.byteLength });
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'not_found') files.push({ ...entry, missing: true, reason: 'blob_missing' });
      else if (error instanceof YomoraiError && error.code === 'evidence_integrity_failed') files.push({ ...entry, missing: true, reason: 'evidence_integrity_failed' });
      else throw error;
    }
  }

  const manifest: ExportManifest = { formatVersion: 1, reviewId, generatedAt, files };
  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2) + '\n');
  return writeTar([{ path: 'manifest.json', bytes: manifestBytes }, ...entries], Math.floor(Date.parse(generatedAt) / 1000));
}

export interface ExportMismatch {
  path: string;
  reason: 'archive_unreadable' | 'manifest_missing' | 'manifest_invalid' | 'file_missing' | 'size_mismatch' | 'hash_mismatch' | 'unlisted_file';
  expected?: string;
  actual?: string;
}

function parseManifest(bytes: Uint8Array): ExportManifest | null {
  try {
    const value = JSON.parse(decoder.decode(bytes)) as Partial<ExportManifest> | null;
    if (!value || typeof value.reviewId !== 'string' || !Array.isArray(value.files)) return null;
    for (const f of value.files as Partial<ExportManifestEntry>[]) {
      if (!f || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || typeof f.bytes !== 'number') return null;
    }
    return value as ExportManifest;
  } catch {
    return null;
  }
}

/**
 * Read an export back and recompute every hash in its manifest (STORE-005).
 * The manifest itself is the reference and is not covered by a hash.
 */
export async function verifyExport(tarBytes: Uint8Array): Promise<{ ok: boolean; mismatches: ExportMismatch[]; manifest: ExportManifest | null }> {
  let entries: TarEntry[];
  try {
    entries = readTar(tarBytes);
  } catch (error) {
    const actual = error instanceof Error ? error.message : String(error);
    return { ok: false, mismatches: [{ path: '', reason: 'archive_unreadable', actual }], manifest: null };
  }
  const byPath = new Map(entries.map((e) => [e.path, e.bytes]));
  const manifestBytes = byPath.get('manifest.json');
  if (!manifestBytes) return { ok: false, mismatches: [{ path: 'manifest.json', reason: 'manifest_missing' }], manifest: null };
  const manifest = parseManifest(manifestBytes);
  if (!manifest) return { ok: false, mismatches: [{ path: 'manifest.json', reason: 'manifest_invalid' }], manifest: null };

  const mismatches: ExportMismatch[] = [];
  const listed = new Set<string>(['manifest.json']);
  const checked = new Set<string>();
  for (const file of manifest.files) {
    if (file.missing) continue;
    listed.add(file.path);
    // Several evidence items may share one file; report a damaged file once.
    const key = `${file.path}\n${file.sha256}\n${file.bytes}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const bytes = byPath.get(file.path);
    if (!bytes) {
      mismatches.push({ path: file.path, reason: 'file_missing', expected: file.sha256 });
      continue;
    }
    const actual = await sha256Hex(bytes);
    if (actual !== file.sha256) mismatches.push({ path: file.path, reason: 'hash_mismatch', expected: file.sha256, actual });
    else if (bytes.byteLength !== file.bytes) mismatches.push({ path: file.path, reason: 'size_mismatch', expected: String(file.bytes), actual: String(bytes.byteLength) });
  }
  for (const entry of entries) {
    if (!listed.has(entry.path)) mismatches.push({ path: entry.path, reason: 'unlisted_file' });
  }
  return { ok: mismatches.length === 0, mismatches, manifest };
}
