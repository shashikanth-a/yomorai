import type { BlobStore, CheckpointSink, ExecutionResult, IdGenerator, MetadataStore } from '@yomorai/core';
import { EvidenceItem, EvidenceMetadata, type EvidenceGap, type EvidenceKind } from '@yomorai/schemas';
import { sha256Hex, utf8, type Redactor } from '@yomorai/security';

/**
 * Turns what an execution captured into stored evidence (BROWSER-004,
 * BROWSER-005, STORE-002, STORE-003).
 *
 * Every item is written under the hash of its bytes with full provenance.
 * Metadata is validated before anything is stored, so an item without, say, a
 * deployment id never becomes evidence. Text evidence is redacted first:
 * secrets never enter the evidence store (AUTH-004).
 */

export interface ExecutionProvenance {
  reviewId: string;
  repository: string;
  prNumber: number;
  commitSha: string;
  deploymentId: string;
  route: string;
  viewport: string;
  /** 1, or 2 for the second production pass. */
  pass: number;
  attempt: number;
}

export interface PersistedExecution {
  items: EvidenceItem[];
  gaps: EvidenceGap[];
  /** Evidence id by `<checkpoint>:<kind>`, plus `:runtime_events`, `:resource_timing`, `:step_outcomes` for the execution. */
  index: Record<string, string>;
  bytes: number;
}

const JSON_TYPE = 'application/json';

interface WriterInput {
  provenance: ExecutionProvenance;
  blobs: BlobStore;
  store: Pick<MetadataStore, 'putEvidence'> & Partial<Pick<MetadataStore, 'putEvidenceMany'>>;
  ids: IdGenerator;
  redactor: Redactor;
  expiresAt: (kind: EvidenceKind) => string | null;
}

/** Items written so far for one execution: by `persistExecution`, or streamed by a `CheckpointSink` first. */
export interface EvidenceWritten {
  items: EvidenceItem[];
  index: Record<string, string>;
  bytes: number;
}

type Who = { environment: ExecutionResult['environment']; scenarioId: string; executionId: string; browserProvider: string; browserVersion: string; timestamp: string };

/** One item to store: what it is, where it was captured, and its bytes. */
interface Put {
  who: Who;
  kind: EvidenceKind;
  checkpoint: string;
  data: Uint8Array;
  contentType: string;
  note?: string | undefined;
}

/**
 * Stores a group of items (one checkpoint's, say) at once. Identifiers are allocated in the order of `puts`
 * before anything is awaited, so they never depend on which write finishes first. Each blob is stored before
 * the metadata that references it (STORE-002); the metadata of the group goes in one batch when the store can
 * (STORE-001). Items that were stored are recorded in `written` in the order of `puts`, also when another one
 * failed; the first failure in that order is then rethrown, after every write of the group has settled.
 */
function writer(input: WriterInput, written: EvidenceWritten) {
  const p = input.provenance;
  return async (puts: readonly Put[]): Promise<void> => {
    const prepared = puts.map((put) => ({
      put,
      // BROWSER-005: provenance is validated before the item exists.
      metadata: EvidenceMetadata.parse({
        repository: p.repository,
        prNumber: p.prNumber,
        commitSha: p.commitSha,
        deploymentId: p.deploymentId,
        environment: put.who.environment,
        route: p.route,
        viewport: p.viewport,
        browserProvider: put.who.browserProvider,
        browserVersion: put.who.browserVersion,
        timestamp: put.who.timestamp,
        scenarioId: put.who.scenarioId,
        executionId: put.who.executionId,
        checkpoint: put.checkpoint,
        pass: p.pass,
        attempt: p.attempt,
      }),
      id: input.ids.next('ev'),
    }));
    const batched = Boolean(input.store.putEvidenceMany);
    const settled = await Promise.allSettled(
      prepared.map(async ({ put, metadata, id }) => {
        const sha256 = await sha256Hex(put.data);
        const item = EvidenceItem.parse({
          id,
          reviewId: p.reviewId,
          kind: put.kind,
          sha256,
          bytes: put.data.byteLength,
          contentType: put.contentType,
          metadata,
          ...(put.note ? { note: put.note } : {}),
          expiresAt: input.expiresAt(put.kind),
        });
        await input.blobs.put(sha256, put.data, put.contentType);
        if (!batched) await input.store.putEvidence(item);
        return item;
      }),
    );
    let failure: { reason: unknown } | null = null;
    let stored: EvidenceItem[] = [];
    for (const s of settled) {
      if (s.status === 'fulfilled') stored.push(s.value);
      else failure ??= { reason: s.reason };
    }
    if (batched && stored.length > 0) {
      try {
        await input.store.putEvidenceMany!(stored);
      } catch (error) {
        // One transaction: none of the group's metadata was written.
        failure ??= { reason: error };
        stored = [];
      }
    }
    for (const item of stored) {
      written.items.push(item);
      written.index[item.metadata.checkpoint + ':' + item.kind] = item.id;
      written.bytes += item.bytes;
    }
    if (failure) throw failure.reason;
  };
}

/**
 * BROWSER-015: a sink that stores each checkpoint's screenshot and DOM snapshot as the executor captures them,
 * with the same provenance, hashing and redaction as `persistExecution`, which then adds the rest. `written`
 * holds what was stored so far, also when the execution fails afterwards (its bytes are still metered).
 */
export function createEvidenceSink(input: WriterInput & { environment: ExecutionResult['environment']; scenarioId: string; executionId: string; now: () => string }): {
  sink: CheckpointSink;
  written: EvidenceWritten;
} {
  const written: EvidenceWritten = { items: [], index: {}, bytes: 0 };
  const put = writer(input, written);
  const who = (item: { browserProvider: string; browserVersion: string }): Who => ({
    environment: input.environment,
    scenarioId: input.scenarioId,
    executionId: input.executionId,
    browserProvider: item.browserProvider,
    browserVersion: item.browserVersion,
    timestamp: input.now(),
  });
  const toPut = (item: Parameters<CheckpointSink['put']>[0]): Put =>
    item.kind === 'screenshot'
      ? { who: who(item), kind: 'screenshot', checkpoint: item.checkpoint, data: item.data as Uint8Array, contentType: 'image/png', note: item.note }
      : { who: who(item), kind: 'dom_snapshot', checkpoint: item.checkpoint, data: utf8(JSON.stringify(input.redactor.redactValue(item.data))), contentType: JSON_TYPE, note: item.note };
  const sink: CheckpointSink = {
    put: (item) => put([toPut(item)]),
    // A checkpoint's screenshot and DOM snapshot are stored at once.
    putAll: (items) => put(items.map(toPut)),
  };
  return { sink, written };
}

export async function persistExecution(
  input: WriterInput & {
    result: ExecutionResult;
    /** BROWSER-015: what a sink already stored for this execution. */
    streamed?: EvidenceWritten;
  },
): Promise<PersistedExecution> {
  const { result } = input;
  const written: EvidenceWritten = input.streamed ?? { items: [], index: {}, bytes: 0 };
  const gaps: EvidenceGap[] = [];
  const write = writer(input, written);
  const who: Who = {
    environment: result.environment,
    scenarioId: result.scenarioId,
    executionId: result.executionId,
    browserProvider: result.browserProvider,
    browserVersion: result.browserVersion,
    timestamp: result.endedAt,
  };
  const json = (value: unknown) => utf8(JSON.stringify(input.redactor.redactValue(value)));
  const gap = (kind: EvidenceKind, checkpoint: string, reason: string) => void gaps.push({ kind, environment: result.environment, scenarioId: result.scenarioId, checkpoint, reason });

  // BROWSER-013: a variance pass (the second production pass) captures screenshots and DOM snapshots only.
  const variance = result.capture === 'variance';
  const last = result.checkpoints.at(-1)?.name ?? 'final';
  /** The execution's own items, stored with its last checkpoint's. */
  const tail = (): Put[] => [
    { who, kind: 'runtime_events', checkpoint: last, data: json({ events: [...result.runtime, ...result.blocked] }), contentType: JSON_TYPE },
    ...(variance ? [] : [{ who, kind: 'resource_timing' as const, checkpoint: last, data: json(result.resources), contentType: JSON_TYPE }]),
    { who, kind: 'step_outcomes', checkpoint: last, data: json(result.steps), contentType: JSON_TYPE },
  ];

  // A checkpoint's items are stored at once, checkpoints one after another. Identifiers follow the order the
  // items are listed in, as they did when each was stored in turn.
  for (const [i, cp] of result.checkpoints.entries()) {
    const group: Put[] = [];
    const put = (kind: EvidenceKind, data: Uint8Array, contentType: string, note?: string) => void group.push({ who, kind, checkpoint: cp.name, data, contentType, note });
    const reasons = new Map(cp.missing.map((m) => [m.kind, m.reason]));
    const streamed = new Set(cp.streamed ?? []);
    if (cp.screenshot) put('screenshot', cp.screenshot, 'image/png', cp.screenshotNote);
    else if (!streamed.has('screenshot')) gap('screenshot', cp.name, reasons.get('screenshot') ?? 'not captured');
    if (cp.dom) put('dom_snapshot', json(cp.dom), JSON_TYPE, cp.dom.truncated ? 'snapshot truncated at the node limit' : undefined);
    else if (!streamed.has('dom_snapshot')) gap('dom_snapshot', cp.name, reasons.get('dom_snapshot') ?? 'not captured');
    if (cp.axTree) put('ax_tree', json(cp.axTree), JSON_TYPE);
    else if (!variance) gap('ax_tree', cp.name, reasons.get('ax_tree') ?? 'not captured');
    if (cp.axe) put('axe', json(cp.axe), JSON_TYPE);
    // The audit runs only when accessibility is analysed; one that was not asked for is not missing (CLI-002).
    else if (reasons.has('axe')) gap('axe', cp.name, reasons.get('axe')!);
    if (cp.focusOrder) put('focus_order', json(cp.focusOrder), JSON_TYPE);
    else if (reasons.has('focus_order')) gap('focus_order', cp.name, reasons.get('focus_order')!);
    if (i === result.checkpoints.length - 1) group.push(...tail());
    if (group.length > 0) await write(group);
  }
  if (result.checkpoints.length === 0) {
    for (const kind of variance ? (['screenshot', 'dom_snapshot'] as const) : (['screenshot', 'dom_snapshot', 'ax_tree'] as const))
      gap(kind, 'final', 'the scenario ended before any checkpoint was reached');
    await write(tail());
  }
  return { items: written.items, gaps, index: written.index, bytes: written.bytes };
}
