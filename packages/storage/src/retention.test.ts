import { describe, expect, it } from 'vitest';
import { EvidenceKind, RepoConfig, type AuditInput } from '@yomorai/schemas';
import { nodeSqliteDriver } from '../../adapters-node/src/storage/sqlite.ts';
import { sampleConfig } from '../../schemas/src/testing.ts';
import { MemoryBlobStore, putVerified } from './blobs.ts';
import { SqlMetadataStore } from './metadata-store.ts';
import { evidenceExpiredAt, expireEvidence, expiryFor, retentionDaysFor } from './retention.ts';
import { bytesOf, DAY_MS, sampleEvidence, T0_MS } from './testing.ts';

const iso = (ms: number): string => new Date(ms).toISOString();

describe('retention', () => {
  it('[STORE-004] every evidence kind maps to its configured retention class', () => {
    const retention = RepoConfig.parse(sampleConfig({ retention: { screenshotsDays: 3, domDays: 5, performanceDays: 7, modelIoDays: 11, auditDays: 400 } })).retention;
    const days = Object.fromEntries(EvidenceKind.options.map((kind) => [kind, retentionDaysFor(kind, retention)]));
    expect(days).toEqual({
      screenshot: 3,
      diff_mask: 3,
      image_crop: 3,
      dom_snapshot: 5,
      ax_tree: 5,
      focus_order: 5,
      axe: 5,
      step_outcomes: 5,
      runtime_events: 5,
      resource_timing: 5,
      lighthouse: 7,
      model_io: 11,
    });
    expect(expiryFor('model_io', retention, T0_MS)).toBe(iso(T0_MS + 11 * DAY_MS));
    expect(expiryFor('lighthouse', RepoConfig.parse(sampleConfig()).retention, T0_MS)).toBe(iso(T0_MS + 90 * DAY_MS));
  });

  it('[STORE-004] evidenceExpiredAt reads the expiry date from the note', () => {
    expect(evidenceExpiredAt({ note: 'evidence_expired:2026-12-31T00:00:00.000Z' })).toBe('2026-12-31T00:00:00.000Z');
    expect(evidenceExpiredAt({ note: 'captured after retry' })).toBeNull();
    expect(evidenceExpiredAt({})).toBeNull();
  });

  it('[STORE-004] an interrupted run is repeated safely and audit records go to the given sink, one per repository', async () => {
    const clock = {
      t: T0_MS,
      now(): number {
        return this.t;
      },
    };
    const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock });
    await store.migrate();
    const blobs = new MemoryBlobStore();
    const a = await putVerified(blobs, bytesOf('a'), 'image/png');
    const b = await putVerified(blobs, bytesOf('b'), 'image/png');
    const expiresAt = iso(T0_MS + DAY_MS);
    await store.putEvidence(sampleEvidence({ id: 'ev-a', sha256: a.sha256, bytes: 1, expiresAt }));
    await store.putEvidence(sampleEvidence({ id: 'ev-b', sha256: b.sha256, bytes: 1, expiresAt, metadata: { repository: 'acme/docs' } }));
    await store.putEvidence(sampleEvidence({ id: 'ev-forever', sha256: '3'.repeat(64), expiresAt: null }));
    clock.t = T0_MS + 2 * DAY_MS;

    // The first run stops after deleting a blob, before the row is marked.
    let failing = true;
    const flaky = {
      listExpiredEvidence: store.listExpiredEvidence.bind(store),
      referencedBlobs: store.referencedBlobs.bind(store),
      appendAudit: store.appendAudit.bind(store),
      markEvidenceExpiredMany: async (ids: readonly string[], at: string): Promise<void> => {
        if (failing) throw new Error('interrupted');
        await store.markEvidenceExpiredMany(ids, at);
      },
    };
    await expect(expireEvidence({ store: flaky, blobs, now: clock.now(), limit: 10 })).rejects.toThrow('interrupted');
    expect(await store.listAudit({})).toEqual([]);

    failing = false;
    const sink: AuditInput[] = [];
    const result = await expireEvidence({ store: flaky, blobs, now: clock.now(), limit: 10, audit: async (r) => void sink.push(r) });
    expect(result).toEqual({ expired: 2, blobsDeleted: 2, blobsRetained: 0, more: false });
    expect(await blobs.has(a.sha256)).toBe(false);
    expect(await blobs.has(b.sha256)).toBe(false);
    expect(sink.map((r) => [r.action, r.target.repository, r.target.subject])).toEqual([
      ['evidence_expired', 'acme/shop', '1 evidence item'],
      ['evidence_expired', 'acme/docs', '1 evidence item'],
    ]);
    expect(await store.listAudit({})).toEqual([]);
    expect(evidenceExpiredAt((await store.getEvidence('ev-forever'))!)).toBeNull();
    // Marking is idempotent: the first expiry date is kept.
    await store.markEvidenceExpired('ev-a', iso(clock.t + DAY_MS));
    expect(evidenceExpiredAt((await store.getEvidence('ev-a'))!)).toBe(iso(clock.t));
  });
});
