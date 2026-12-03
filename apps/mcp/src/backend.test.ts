import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileBlobStore } from '../../../packages/adapters-node/src/storage/file-blob-store.ts';
import { nodeSqliteDriver } from '../../../packages/adapters-node/src/storage/sqlite.ts';
import { SqlMetadataStore, putVerified } from '@yomorai/storage';
import { bytesOf, sampleEvidence, sampleFinding, sampleReview, T0_MS } from '../../../packages/storage/src/testing.ts';
import { DATABASE_FILE } from '../../cli/src/local.ts';
import { createLocalBackend, type BackendIo } from './backend.ts';

const REPO = 'acme/shop';
const root = mkdtempSync(join(tmpdir(), 'yomorai-mcp-backend-'));
const dataDir = join(root, 'data');
let tamperedSha = '';

/**
 * Review A captured production; review B reused that capture (STORE-006) and captured only its preview.
 * Review C, of the same repository, has a preview capture B's findings must never borrow.
 */
beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true });
  const driver = nodeSqliteDriver(join(dataDir, DATABASE_FILE));
  const store = new SqlMetadataStore(driver, { clock: { now: () => T0_MS } });
  await store.migrate();
  const blobs = new FileBlobStore(join(dataDir, 'evidence'));
  const put = async (text: string) => (await putVerified(blobs, bytesOf(text), 'image/png')).sha256;
  for (const id of ['rev-a', 'rev-b', 'rev-c']) await store.saveReview(sampleReview({ id }));
  const production = { repository: REPO, environment: 'production' as const, executionId: 'exec-1' };
  await store.putEvidence(sampleEvidence({ id: 'a-prod', reviewId: 'rev-a', sha256: await put('production shot'), metadata: production }));
  tamperedSha = await put('production shot, later tampered');
  await store.putEvidence(sampleEvidence({ id: 'a-prod-tampered', reviewId: 'rev-a', sha256: tamperedSha, metadata: production }));
  const preview = { repository: REPO, environment: 'preview' as const, executionId: 'exec-2' };
  await store.putEvidence(sampleEvidence({ id: 'b-preview', reviewId: 'rev-b', sha256: await put('preview shot'), metadata: preview }));
  await store.putEvidence(sampleEvidence({ id: 'c-preview', reviewId: 'rev-c', sha256: await put('another preview'), metadata: preview }));
  await store.saveFindings('rev-b', [
    sampleFinding({ id: 'F-reused', productionEvidence: ['a-prod'], previewEvidence: ['b-preview'] }),
    sampleFinding({ id: 'F-tampered', productionEvidence: ['a-prod-tampered'], previewEvidence: ['b-preview'] }),
    sampleFinding({ id: 'F-borrowed', productionEvidence: ['a-prod'], previewEvidence: ['c-preview'] }),
    sampleFinding({ id: 'F-preview-as-production', productionEvidence: ['c-preview'], previewEvidence: ['b-preview'] }),
  ]);
  driver.close();
  // Same file, other bytes: what a disk edit after capture looks like.
  const path = blobs.pathFor(tamperedSha);
  rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytesOf('something else entirely'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const io: BackendIo = { env: { HOME: join(root, 'home') }, cwd: root, fetch };
const backend = () => createLocalBackend(io, { dataDir });

describe('local MCP backend: finding evidence', () => {
  it('[STORE-010] lists the production capture a review reused from another review, verified, beside its own preview', async () => {
    const r = await backend().findingEvidence('rev-b', 'F-reused');
    expect(r.evidence.map((e) => [e.item.id, e.status])).toEqual([
      ['a-prod', 'verified'],
      ['b-preview', 'verified'],
    ]);
    expect(new TextDecoder().decode(await r.evidence[0]!.read())).toBe('production shot');
    expect(r.supported).toBe(true);
  });

  it('[STORE-010] a reused production capture whose bytes no longer match is integrity_failed, and the finding is unsupported', async () => {
    const r = await backend().findingEvidence('rev-b', 'F-tampered');
    expect(r.evidence.map((e) => [e.item.id, e.status])).toEqual([
      ['a-prod-tampered', 'integrity_failed'],
      ['b-preview', 'verified'],
    ]);
    expect(r.supported).toBe(false);
  });

  it('[STORE-010] a preview capture of another review is never admitted, as preview or as production, and the finding is unsupported', async () => {
    const borrowed = await backend().findingEvidence('rev-b', 'F-borrowed');
    expect(borrowed.evidence.map((e) => e.item.id)).toEqual(['a-prod']);
    expect(borrowed.supported).toBe(false);
    const relabelled = await backend().findingEvidence('rev-b', 'F-preview-as-production');
    expect(relabelled.evidence.map((e) => e.item.id)).toEqual(['b-preview']);
    expect(relabelled.supported).toBe(false);
  });
});
