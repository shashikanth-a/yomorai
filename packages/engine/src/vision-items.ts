import type { VisualItem } from '@yomorai/ai';
import type { BlobStore, MetadataStore } from '@yomorai/core';
import { DomSnapshot, type Box, type EvidenceItem, type Observation } from '@yomorai/schemas';
import { EVIDENCE_READ_CONCURRENCY, readVerified } from '@yomorai/storage';
import { cropPng } from './crop.ts';
import { mapLimit, Semaphore } from './pool.ts';

/** Differences whose evidence is read and cropped at once: a few screenshots in memory, not every one. */
export const VISION_PREPARED_AT_ONCE = 3;

const dec = new TextDecoder();

/** Evidence rows by id: in one query per chunk where the store can, otherwise a few reads at a time. */
export async function evidenceRecords(store: Pick<MetadataStore, 'getEvidence' | 'getEvidenceMany'>, evidenceIds: readonly string[]): Promise<Map<string, EvidenceItem>> {
  const ids = [...new Set(evidenceIds)];
  if (ids.length === 0) return new Map();
  if (store.getEvidenceMany) return store.getEvidenceMany(ids);
  const rows = await mapLimit(ids, EVIDENCE_READ_CONCURRENCY, (id) => store.getEvidence(id));
  return new Map(rows.flatMap((row, i) => (row ? [[ids[i]!, row] as const] : [])));
}

/** The DOM snapshot's row among an observation's evidence ids: the first of them that is one. */
export function domRecordAmong(evidence: readonly string[], records: ReadonlyMap<string, EvidenceItem>): EvidenceItem | null {
  for (const id of evidence) {
    const row = records.get(id);
    if (row?.kind === 'dom_snapshot') return row;
  }
  return null;
}

export const parseDom = (bytes: Uint8Array | null): DomSnapshot | null => (bytes ? DomSnapshot.parse(JSON.parse(dec.decode(bytes))) : null);

export interface VisionPrepDeps {
  store: Pick<MetadataStore, 'getEvidence' | 'getEvidenceMany'>;
  blobs: Pick<BlobStore, 'get'>;
  /** Device pixels per CSS pixel of a viewport profile. */
  scaleOf(viewport: string): number;
  /** MODEL-008: the regions to fill before any pixel is sent, or null when they cannot be determined. */
  fills(dom: DomSnapshot | null): Box[] | null;
  /** The crop; `cropPng` unless a test watches it. */
  crop?: typeof cropPng;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T> | null): Promise<Settled<T | null>> =>
  p
    ? p.then(
        (value): Settled<T> => ({ ok: true, value }),
        (error: unknown): Settled<T> => ({ ok: false, error }),
      )
    : Promise.resolve({ ok: true, value: null });
const take = async <T>(p: Promise<Settled<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw r.error;
  return r.value;
};

type Prepared = { item: VisualItem } | { notRedactable: string } | null;

/**
 * VISUAL-007: describes each difference in a call of its own, at most `lanes` calls at once (MODEL-007).
 *
 * Every evidence row the differences cite is read in one query, and each difference's screenshots and DOM
 * snapshots are read together (STORE-002: through their hashes), a few differences and reads at a time. A
 * difference goes to a call as soon as its own crops are ready, so the first call never waits for the others'.
 * Calls are made in the order of `observations` and results returned in it. A difference without a preview
 * screenshot is skipped; one whose sensitive regions cannot be determined is not sent (MODEL-008). A failure
 * is the one reading the differences one after another, before any call, would have met first.
 */
export async function describeEach<R>(
  observations: readonly Observation[],
  deps: VisionPrepDeps,
  lanes: number,
  describe: (item: VisualItem) => Promise<R>,
): Promise<{ described: R[]; notRedactable: string[] }> {
  const records = await evidenceRecords(
    deps.store,
    observations.flatMap((o) => [...o.previewEvidence, ...o.productionEvidence]),
  );
  const reads = new Semaphore(EVIDENCE_READ_CONCURRENCY);
  const read = (row: EvidenceItem | null | undefined) => (row ? reads.run(() => readVerified(deps.blobs, row.sha256)) : null);
  const crop = deps.crop ?? cropPng;
  const prepare = async (o: Observation): Promise<Prepared> => {
    const [prodId, prevId] = [o.productionEvidence[0], o.previewEvidence[0]];
    if (!prevId) return null;
    // All four reads at once; their results are taken in the order they were once read, so an error or a
    // missing screenshot counts exactly where it did.
    const prevPngR = settle(read(records.get(prevId)));
    const prodPngR = settle(prodId ? read(records.get(prodId)) : null);
    const prevDomR = settle(read(domRecordAmong(o.previewEvidence, records)));
    const prodDomR = settle(read(domRecordAmong(o.productionEvidence, records)));
    const prevPng = await take(prevPngR);
    if (!prevPng) return null;
    const prodPng = prodId ? await take(prodPngR) : null;
    const prevFill = deps.fills(parseDom(await take(prevDomR)));
    const prodFill = prodId && prodPng ? deps.fills(parseDom(await take(prodDomR))) : [];
    if (prevFill === null || prodFill === null) return { notRedactable: o.id };
    const scale = deps.scaleOf(o.viewport);
    const prodCrop = settle(prodId && prodPng ? crop(prodPng, o.region!, scale, { fill: prodFill }) : null);
    const prevCrop = settle(crop(prevPng, o.region!, scale, { fill: prevFill }));
    const production = await take(prodCrop);
    return {
      item: {
        observation: o,
        production: prodId && production ? { evidenceId: prodId, png: production } : null,
        preview: { evidenceId: prevId, png: (await take(prevCrop))! },
        diff: null,
      },
    };
  };
  const gate = new Semaphore(VISION_PREPARED_AT_ONCE);
  const preparing = observations.map((o) => settle(gate.run(() => prepare(o))));
  const results = new Array<R>(observations.length);
  let next = 0;
  let stopped = false;
  const lane = async () => {
    while (!stopped && next < observations.length) {
      const i = next++;
      const p = await preparing[i]!;
      if (!p.ok) {
        stopped = true;
        return;
      }
      if (p.value && 'item' in p.value) {
        try {
          results[i] = await describe(p.value.item);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }
  };
  const calls = await Promise.allSettled(Array.from({ length: Math.min(observations.length, Math.max(1, lanes)) }, lane));
  const prepared = await Promise.all(preparing);
  const failedPrep = prepared.find((p) => !p.ok);
  if (failedPrep && !failedPrep.ok) throw failedPrep.error;
  const failedCall = calls.find((c): c is PromiseRejectedResult => c.status === 'rejected');
  if (failedCall) throw failedCall.reason;
  const described: R[] = [];
  const notRedactable: string[] = [];
  for (const [i, p] of prepared.entries()) {
    const v = (p as { ok: true; value: Prepared }).value;
    if (v && 'item' in v) described.push(results[i]!);
    else if (v) notRedactable.push(v.notRedactable);
  }
  return { described, notRedactable };
}
