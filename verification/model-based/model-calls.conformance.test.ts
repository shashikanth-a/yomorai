import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EngineDeps } from '@yomorai/engine';
import { MEASURED, replayReview, ROUTES } from '../benchmarks/critical-path.ts';

/**
 * Conformance of the classification stage's model calls to formal/budget/ModelCalls.tla. A whole review is replayed
 * (in virtual time) with generated model latencies, call bounds and changed routes; the reservations the engine makes
 * against the ledger are the model's actions:
 *
 *   StartBatch(b)  a reservation of `<review>:model:classify:b<n>:1`
 *   EndBatch(b)    its settlement
 *   StartLink(l)   a reservation of `<review>:model:intent_link:<scenario>:1`
 *   EndLink(l)     its settlement
 *
 * and the run must keep the model's invariants: ClassifyBeforeLinks (no batch reserves after a link has),
 * BoundRespected (never more batches in flight than the bound) and EveryCallDecided (every call reserved is settled).
 */

type Event = { kind: 'reserve' | 'settle'; call: 'batch' | 'link'; opId: string };

const recording =
  (events: Event[]) =>
  (ledger: EngineDeps['ledger']): EngineDeps['ledger'] => {
    const kind = (opId: string) => (opId.includes(':model:intent_link:') ? 'link' : opId.includes(':model:classify') ? 'batch' : null);
    return {
      ...ledger,
      reserve: async (i) => {
        const call = kind(i.opId);
        if (call) events.push({ kind: 'reserve', call, opId: i.opId });
        return ledger.reserve(i);
      },
      settle: async (opId, actual) => {
        const call = kind(opId);
        if (call) events.push({ kind: 'settle', call, opId });
        return ledger.settle(opId, actual);
      },
    };
  };

describe('model calls conform to ModelCalls.tla', () => {
  it('[MODEL-007, BUDGET-002, CLASS-020, VERIFY-004] whatever the latencies and the bound, batches reserve before any link, within the bound, and every call is settled', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          bound: fc.integer({ min: 1, max: 3 }),
          classifyMs: fc.integer({ min: 0, max: 9000 }),
          perObservationMs: fc.integer({ min: 0, max: 800 }),
          linkMs: fc.array(fc.integer({ min: 0, max: 5000 }), { minLength: 1, maxLength: 4 }),
          // Mostly every route (two batches: 12 differences and the rest), sometimes fewer (one batch).
          routes: fc.oneof({ weight: 3, arbitrary: fc.constant(ROUTES) }, { weight: 1, arbitrary: fc.subarray(ROUTES, { minLength: 1 }) }),
          second: fc.boolean(),
        }),
        async (g) => {
          const events: Event[] = [];
          const r = await replayReview(
            { ...MEASURED, classifyMs: g.classifyMs, classifyPerObservationMs: g.perObservationMs, linkMs: g.linkMs },
            { changedRoutes: g.routes, maxConcurrentCalls: g.bound, ledger: recording(events), ...(g.second ? { secondDifference: 'Sale ends Sunday' } : {}) },
          );
          expect(r.status).toBe('succeeded');
          const reserves = events.filter((e) => e.kind === 'reserve');
          // ClassifyBeforeLinks
          const firstLink = reserves.findIndex((e) => e.call === 'link');
          if (firstLink >= 0) expect(reserves.slice(firstLink).some((e) => e.call === 'batch')).toBe(false);
          // BoundRespected
          let inFlight = 0;
          for (const e of events.filter((x) => x.call === 'batch')) {
            inFlight += e.kind === 'reserve' ? 1 : -1;
            expect(inFlight).toBeLessThanOrEqual(g.bound);
          }
          // EveryCallDecided
          const settled = new Set(events.filter((e) => e.kind === 'settle').map((e) => e.opId));
          for (const e of reserves) expect(settled.has(e.opId)).toBe(true);
        },
      ),
      { numRuns: 20 },
    );
  });
});
