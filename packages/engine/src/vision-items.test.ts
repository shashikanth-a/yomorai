import { describe, expect, it } from 'vitest';
import { decodePng, encodePng } from '@yomorai/analysis-visual';
import type { VisualItem } from '@yomorai/ai';
import { MemoryBlobStore } from '@yomorai/storage';
import { sha256Hex } from '@yomorai/security';
import type { EvidenceItem, Observation } from '@yomorai/schemas';
import { cropPng } from './crop.ts';
import { describeEach, VISION_PREPARED_AT_ONCE, type VisionPrepDeps } from './vision-items.ts';

const W = 200;
const H = 1_200;
const shot = (shade: number) => encodePng({ width: W, height: H, data: new Uint8Array(W * H * 4).fill(shade) });
const dom = (truncated: boolean) =>
  new TextEncoder().encode(JSON.stringify({ url: 'http://x/', title: 't', viewport: { width: W, height: H }, document: { width: W, height: H }, nodes: [], truncated }));

/** A store and blob store holding each observation's screenshot and DOM snapshot, counting every read. */
async function fixture(n: number, opts: { truncatedPreviewDom?: number[]; noPreview?: number[]; missingBlob?: number[] } = {}) {
  const blobs = new MemoryBlobStore();
  const rows = new Map<string, EvidenceItem>();
  const observations: Observation[] = [];
  const put = async (id: string, kind: 'screenshot' | 'dom_snapshot', bytes: Uint8Array, skipBlob = false) => {
    const sha256 = await sha256Hex(bytes);
    if (!skipBlob) await blobs.put(sha256, bytes, 'application/octet-stream');
    rows.set(id, { id, kind, sha256 } as EvidenceItem);
  };
  for (let i = 0; i < n; i++) {
    for (const env of ['prod', 'prev'] as const) {
      await put(`ev_${env}_png_${i}`, 'screenshot', shot(env === 'prod' ? 10 + i : 100 + i), env === 'prev' && opts.missingBlob?.includes(i));
      await put(`ev_${env}_dom_${i}`, 'dom_snapshot', dom(env === 'prev' && opts.truncatedPreviewDom?.includes(i) === true));
    }
    observations.push({
      id: 'O-' + String(i + 1).padStart(3, '0'),
      viewport: 'desktop-1440',
      region: { x: 10, y: 50 + i, width: 40, height: 20 },
      productionEvidence: [`ev_prod_png_${i}`, `ev_prod_dom_${i}`],
      previewEvidence: opts.noPreview?.includes(i) ? [] : [`ev_prev_png_${i}`, `ev_prev_dom_${i}`],
    } as unknown as Observation);
  }
  const reads = { getEvidence: 0, getEvidenceMany: 0, blobs: 0 };
  const log: string[] = [];
  const deps: VisionPrepDeps = {
    store: {
      getEvidence: async (id) => (reads.getEvidence++, rows.get(id) ?? null),
      getEvidenceMany: async (ids) => (reads.getEvidenceMany++, new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])))),
    },
    blobs: {
      get: async (sha) => {
        reads.blobs++;
        await new Promise((r) => setTimeout(r, 2));
        return blobs.get(sha);
      },
    },
    scaleOf: () => 1,
    fills: (d) => (d && !d.truncated ? [] : null),
    crop: async (...args) => {
      log.push('crop:' + args[1].y);
      return cropPng(...args);
    },
  };
  return { observations, deps, reads, log };
}

describe('visual description preparation', () => {
  it('[VISUAL-007, STORE-002] reads every evidence row in one query and each screenshot and DOM snapshot once', async () => {
    const { observations, deps, reads } = await fixture(5);
    const items: VisualItem[] = [];
    const r = await describeEach(observations, deps, 3, async (item) => (items.push(item), item.observation.id));
    expect(r).toEqual({ described: ['O-001', 'O-002', 'O-003', 'O-004', 'O-005'], notRedactable: [] });
    // Before: 8 row reads per difference (each screenshot, then each DOM snapshot's row twice), one after another.
    expect(reads).toEqual({ getEvidence: 0, getEvidenceMany: 1, blobs: 5 * 4 });
    // The crops are those of the whole image, with the evidence ids they came from.
    const first = items.find((i) => i.observation.id === 'O-001')!;
    expect(first.preview.evidenceId).toBe('ev_prev_png_0');
    expect(first.production!.evidenceId).toBe('ev_prod_png_0');
    expect(Buffer.from(first.preview.png)).toEqual(Buffer.from(await cropPng(shot(100), { x: 10, y: 50, width: 40, height: 20 }, 1, { fill: [] })));
    expect(decodePng(first.production!.png).data[0]).toBe(10);
  });

  it('[VISUAL-007, MODEL-007] the first call starts before the last difference is cropped, never more calls at once than the bound, results in order', async () => {
    const { observations, deps, log } = await fixture(7);
    let inFlight = 0;
    let peak = 0;
    const r = await describeEach(observations, deps, 2, async (item) => {
      log.push('call:' + item.observation.id);
      peak = Math.max(peak, ++inFlight);
      await new Promise((res) => setTimeout(res, 15));
      inFlight--;
      return item.observation.id;
    });
    expect(r.described).toEqual(observations.map((o) => o.id));
    expect(peak).toBe(2);
    const lastCrop = log.findLastIndex((x) => x.startsWith('crop:'));
    expect(log.indexOf('call:O-001')).toBeLessThan(lastCrop);
    // Calls are made in the order of the differences.
    expect(log.filter((x) => x.startsWith('call:'))).toEqual(observations.map((o) => 'call:' + o.id));
    expect(VISION_PREPARED_AT_ONCE).toBeLessThan(observations.length);
  });

  it('[VISUAL-007, MODEL-008] a difference without a preview screenshot is skipped and one whose regions are unknown is not sent; the rest are', async () => {
    const { observations, deps } = await fixture(4, { noPreview: [1], truncatedPreviewDom: [2] });
    const sent: string[] = [];
    const r = await describeEach(observations, deps, 3, async (item) => (sent.push(item.observation.id), item.observation.id));
    expect(r).toEqual({ described: ['O-001', 'O-004'], notRedactable: ['O-003'] });
    expect(sent.sort()).toEqual(['O-001', 'O-004']);
  });

  it('[VISUAL-007, STORE-002] a screenshot missing from storage fails the description as it did when read first', async () => {
    const { observations, deps } = await fixture(4, { missingBlob: [2] });
    await expect(describeEach(observations, deps, 3, async (item) => item.observation.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('[VISUAL-007] without a batch read, rows are read a few at a time, still once each', async () => {
    const { observations, deps, reads } = await fixture(3);
    const { getEvidenceMany: _, ...single } = deps.store;
    const r = await describeEach(observations, { ...deps, store: single }, 3, async (item) => item.observation.id);
    expect(r.described).toHaveLength(3);
    expect(reads.getEvidence).toBe(3 * 4);
  });
});
