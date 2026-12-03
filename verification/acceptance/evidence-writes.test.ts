/**
 * An execution's evidence is stored a checkpoint at a time, the items of a checkpoint at once, and the
 * comparison reads a checkpoint's evidence at once. Identifiers, the index and integrity do not depend on
 * which write or read finishes first, and a failed write fails the execution as it did when items were
 * stored one after another.
 */
import { describe, expect, it } from 'vitest';
import { createEvidenceSink, persistExecution, type ExecutionProvenance } from '@yomorai/browser';
import { ManualClock, SequentialIds, type BlobStore, type CapturedCheckpoint, type ExecutionResult } from '@yomorai/core';
import { type DomSnapshot, type EvidenceItem } from '@yomorai/schemas';
import { createRedactor, sha256Hex } from '@yomorai/security';
import { MemoryBlobStore, readVerified, SqlMetadataStore } from '@yomorai/storage';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { configWith, scriptedBrowser } from './scripted-review.ts';

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A memory blob store whose puts take `delay(call)` ms, recording what was in flight. */
function slowBlobs(delay: (call: number) => number, fail?: (sha256: string) => boolean) {
  const inner = new MemoryBlobStore();
  let calls = 0;
  let inFlight = 0;
  const events: string[] = [];
  const stats = { peak: 0 };
  const blobs: BlobStore = {
    async put(sha256, bytes, contentType) {
      const call = calls++;
      const wait = Math.max(1, delay(call));
      inFlight++;
      stats.peak = Math.max(stats.peak, inFlight);
      events.push('start:' + call);
      try {
        await tick(wait);
        if (fail?.(sha256)) throw new Error('object store unavailable');
        return await inner.put(sha256, bytes, contentType);
      } finally {
        inFlight--;
        events.push('end:' + call);
      }
    },
    get: (sha256) => inner.get(sha256),
    has: (sha256) => inner.has(sha256),
    delete: (sha256) => inner.delete(sha256),
  };
  return { blobs, inner, events, stats, inFlight: () => inFlight };
}

const dom = (title: string): DomSnapshot => ({
  url: 'https://preview.example.com/',
  title,
  viewport: { width: 1440, height: 900 },
  document: { width: 1440, height: 900 },
  nodes: [],
  truncated: false,
});

const checkpoint = (name: string, n: number): CapturedCheckpoint => ({
  name,
  afterStep: n,
  screenshot: new Uint8Array([137, 80, 78, 71, n, n + 1]),
  dom: dom(name),
  axTree: { nodes: [] },
  axe: { engine: 'axe ' + name, violations: [], incomplete: 0, passes: n },
  focusOrder: { stops: [], truncated: n > 0 },
  missing: [],
});

const result = (): ExecutionResult => ({
  executionId: 'ex-1',
  environment: 'preview',
  scenarioId: 'home',
  browserProvider: 'scripted',
  browserVersion: '131.0',
  startedAt: '2026-11-30T10:00:00.000Z',
  endedAt: '2026-11-30T10:00:01.000Z',
  steps: { steps: [], completed: true, stoppedBefore: null },
  checkpoints: [checkpoint('landed', 0), checkpoint('final', 1)],
  runtime: [],
  resources: { entries: [] },
  blocked: [],
  firstGuardedStep: null,
  authChallenge: null,
  browserSeconds: 1,
  capture: 'full',
});

const provenance: ExecutionProvenance = {
  reviewId: 'rev_1',
  repository: 'acme/shop',
  prNumber: 7,
  commitSha: 'b'.repeat(40),
  deploymentId: 'dep-1',
  route: '/',
  viewport: 'desktop-1440',
  pass: 1,
  attempt: 1,
};

async function sqlStore(): Promise<SqlMetadataStore> {
  const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock: new ManualClock() });
  await store.migrate();
  return store;
}

const persist = (blobs: BlobStore, store: { putEvidence(i: EvidenceItem): Promise<void>; putEvidenceMany?(i: readonly EvidenceItem[]): Promise<void> }) =>
  persistExecution({ result: result(), provenance, blobs, store, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });

/** What storing the items one after another assigned: identifiers in the order the items are listed. */
const SEQUENTIAL_INDEX = {
  'landed:screenshot': 'ev_1',
  'landed:dom_snapshot': 'ev_2',
  'landed:ax_tree': 'ev_3',
  'landed:axe': 'ev_4',
  'landed:focus_order': 'ev_5',
  'final:screenshot': 'ev_6',
  'final:dom_snapshot': 'ev_7',
  'final:ax_tree': 'ev_8',
  'final:axe': 'ev_9',
  'final:focus_order': 'ev_10',
  'final:runtime_events': 'ev_11',
  'final:resource_timing': 'ev_12',
  'final:step_outcomes': 'ev_13',
};

describe('evidence writes', () => {
  it("[STORE-002, STORE-003, BROWSER-015] a checkpoint's items are stored at once, checkpoints in order, with the identifiers and index of storing them one by one", async () => {
    const runs = [];
    // Later writes finish first in one run and last in the other: completion order must not matter.
    for (const delay of [(call: number) => 40 - call * 3, (call: number) => 2 + call * 3]) {
      const slow = slowBlobs(delay);
      const store = await sqlStore();
      const out = await persist(slow.blobs, store);
      expect(slow.stats.peak).toBeGreaterThan(1);
      runs.push({ out, slow, store });
    }
    for (const { out, slow, store } of runs) {
      expect(out.index).toEqual(SEQUENTIAL_INDEX);
      expect(out.items.map((i) => i.metadata.checkpoint + ':' + i.kind)).toEqual(Object.keys(SEQUENTIAL_INDEX));
      expect(out.gaps).toEqual([]);
      expect(out.bytes).toBe(out.items.reduce((n, i) => n + i.bytes, 0));
      // The first checkpoint's five writes all end before any write of the second starts.
      const at = (event: string) => slow.events.indexOf(event);
      const lastLandedEnd = Math.max(...[0, 1, 2, 3, 4].map((c) => at('end:' + c)));
      const firstFinalStart = Math.min(...[5, 6, 7, 8, 9, 10, 11, 12].map((c) => at('start:' + c)));
      expect(slow.events).toHaveLength(26);
      expect(lastLandedEnd).toBeLessThan(firstFinalStart);
      // Integrity: every item is stored under the hash of its bytes, with its metadata.
      for (const item of out.items) {
        expect(await sha256Hex(await readVerified(slow.blobs, item.sha256))).toBe(item.sha256);
        expect(await store.getEvidence(item.id)).toEqual(item);
      }
    }
    expect(runs[0]!.out.items).toEqual(runs[1]!.out.items);
  });

  it("[STORE-002, BROWSER-015] a checkpoint's metadata is written in one batch after its objects when the store can batch", async () => {
    const slow = slowBlobs(() => 5);
    const store = await sqlStore();
    const batches: string[][] = [];
    const putEvidence = store.putEvidence.bind(store);
    const putEvidenceMany = store.putEvidenceMany.bind(store);
    const out = await persist(slow.blobs, {
      putEvidence,
      putEvidenceMany: async (items) => {
        // Every object the batch references is already stored.
        for (const i of items) expect(await slow.inner.has(i.sha256)).toBe(true);
        batches.push(items.map((i) => i.id));
        await putEvidenceMany(items);
      },
    });
    expect(batches).toEqual([
      ['ev_1', 'ev_2', 'ev_3', 'ev_4', 'ev_5'],
      ['ev_6', 'ev_7', 'ev_8', 'ev_9', 'ev_10', 'ev_11', 'ev_12', 'ev_13'],
    ]);
    expect(out.index).toEqual(SEQUENTIAL_INDEX);
  });

  it('[STORE-003, BROWSER-015] a failed write fails the execution after the rest of its checkpoint settled; a retry stores the same items idempotently', async () => {
    const failing = (await sha256Hex(new TextEncoder().encode(JSON.stringify({ engine: 'axe landed', violations: [], incomplete: 0, passes: 0 })))).toString();
    let down = true;
    const slow = slowBlobs(
      (call) => Math.max(1, 10 - call),
      (h) => down && h === failing,
    );
    const store = await sqlStore();
    const ids = new SequentialIds();
    const sinkless = { result: result(), provenance, blobs: slow.blobs, store, ids, redactor: createRedactor(), expiresAt: () => null };
    const streamed = { items: [] as EvidenceItem[], index: {} as Record<string, string>, bytes: 0 };
    await expect(persistExecution({ ...sinkless, streamed })).rejects.toThrow('object store unavailable');
    // Nothing is left running behind the failure, and the later checkpoint was never started.
    expect(slow.inFlight()).toBe(0);
    expect(Object.keys(streamed.index)).toEqual(['landed:screenshot', 'landed:dom_snapshot', 'landed:ax_tree', 'landed:focus_order']);
    expect((await store.listEvidence('rev_1')).map((e) => e.id).sort()).toEqual(['ev_1', 'ev_2', 'ev_3', 'ev_5']);

    // The retried step derives the same identifiers and writes again: what exists is a no-op, the rest is added.
    down = false;
    const out = await persistExecution({ ...sinkless, ids: new SequentialIds() });
    expect(out.index).toEqual(SEQUENTIAL_INDEX);
    expect((await store.listEvidence('rev_1')).length).toBe(13);
  });

  it("[BROWSER-015] the sink stores a checkpoint's screenshot and DOM snapshot at once, the screenshot's identifier first", async () => {
    const slow = slowBlobs((call) => 20 - call * 10);
    const store = await sqlStore();
    const { sink, written } = createEvidenceSink({
      provenance,
      blobs: slow.blobs,
      store,
      ids: new SequentialIds(),
      redactor: createRedactor(),
      expiresAt: () => null,
      environment: 'preview',
      scenarioId: 'home',
      executionId: 'ex-1',
      now: () => '2026-11-30T10:00:00.000Z',
    });
    const meta = { checkpoint: 'landed', browserProvider: 'scripted', browserVersion: '131.0' };
    await sink.putAll!([
      { ...meta, kind: 'screenshot', data: new Uint8Array([1, 2, 3]) },
      { ...meta, kind: 'dom_snapshot', data: dom('landed') },
    ]);
    expect(slow.stats.peak).toBe(2);
    expect(written.index).toEqual({ 'landed:screenshot': 'ev_1', 'landed:dom_snapshot': 'ev_2' });
    expect(written.items.map((i) => i.kind)).toEqual(['screenshot', 'dom_snapshot']);
  });

  it("[STORE-002, VISUAL-006] the comparison reads a checkpoint's evidence at once, each read verified by hash", async () => {
    const engine = await createLocalEngine({
      repository: 'acme/shop',
      config: configWith(),
      configVersion: 'test',
      browser: scriptedBrowser(),
      models: {},
      clock: new ManualClock(),
      ids: new SequentialIds(),
      actor: 'local:test',
    });
    const blobs = engine.deps.blobs;
    const get = blobs.get.bind(blobs);
    let inFlight = 0;
    let peak = 0;
    blobs.get = async (sha256) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await tick(5);
        return await get(sha256);
      } finally {
        inFlight--;
      }
    };
    const outcome = await engine.review({
      pr: {
        repository: 'acme/shop',
        number: 6,
        title: 'Sale button',
        body: 'Adds a button.',
        labels: [],
        author: 'dev-ada',
        baseRef: 'main',
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        isFork: false,
        isDraft: false,
        files: [],
      },
      deployments: {
        production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: 'a'.repeat(40), source: 'test', readyAt: null },
        preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
      },
      only: { categories: ['visual', 'dom', 'accessibility', 'runtime', 'functional'] },
    });
    expect(outcome.report).toBeDefined();
    expect(peak).toBeGreaterThan(2);
    await engine.close();
  });
});
