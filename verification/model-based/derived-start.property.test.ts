import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chooseDerived, sureDerived } from '@yomorai/engine';
import type { Scenario } from '@yomorai/schemas';

/**
 * Which derived scenarios may start before every visit has been seen (SCEN-010, SCEN-005). Over generated plans,
 * limits, what each visit finds and the order visits are seen in:
 *
 *   - whatever has been seen so far, every scenario `sureDerived` starts is one `chooseDerived` runs once every
 *     visit has been seen, so starting early never changes the choice;
 *   - with every visit seen, the two agree exactly;
 *   - seeing more never withdraws a scenario already sure.
 */

const scenario = (id: string, route: string, viewport: string, steps: number, priority: number) =>
  ({ id, route, viewport, steps: Array.from({ length: steps }, () => ({ action: 'click' })), priority }) as unknown as Scenario;

const world = fc
  .record({
    routes: fc.integer({ min: 1, max: 6 }),
    viewports: fc.integer({ min: 1, max: 2 }),
    extra: fc.integer({ min: 0, max: 3 }),
    maxDerivedPerRoute: fc.integer({ min: 0, max: 4 }),
    room: fc.integer({ min: 0, max: 20 }),
    seed: fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 64, maxLength: 64 }),
  })
  .chain((w) =>
    fc.record({
      w: fc.constant(w),
      order: fc.shuffledSubarray(
        Array.from({ length: w.routes * w.viewports + w.extra }, (_, i) => i),
        { minLength: w.routes * w.viewports + w.extra },
      ),
    }),
  );

describe('derived scenarios started before every visit is seen', () => {
  it('[SCEN-010, SCEN-005] what starts early is always part of the final choice, and with every visit seen it is the final choice', () => {
    fc.assert(
      fc.property(world, ({ w, order }) => {
        let n = 0;
        const next = () => w.seed[n++ % w.seed.length]!;
        // Visits (one step, the first of each route and viewport), then multi-step planned scenarios that find nothing.
        const planned: Scenario[] = [];
        for (let r = 0; r < w.routes; r++) for (let v = 0; v < w.viewports; v++) planned.push(scenario('visit-' + r + '-' + v, '/r' + r, 'vp' + v, 1, next()));
        for (let e = 0; e < w.extra; e++) planned.push(scenario('flow-' + e, '/r0', 'vp0', 3, next()));
        const found: Record<string, Scenario[]> = {};
        for (const p of planned.filter((s) => s.steps.length === 1)) {
          const count = next() % (w.maxDerivedPerRoute + 1);
          found[p.id] = Array.from({ length: count }, (_, k) => scenario('d-' + p.id + '-' + k, p.route, p.viewport, 2, next()));
        }
        const limits = { maxScenarios: planned.length + w.room, maxDerivedPerRoute: w.maxDerivedPerRoute };
        const final = chooseDerived(planned, found, limits).run.map((s) => s.id);
        const ids = (list: Scenario[]) => list.map((s) => s.id);
        let before: string[] = [];
        for (let k = 0; k <= order.length; k++) {
          const seen = order.slice(0, k).map((i) => planned[i]!.id);
          const sure = ids(sureDerived(planned, found, seen, limits));
          for (const id of sure) expect(final).toContain(id);
          for (const id of before) expect(sure).toContain(id);
          before = sure;
        }
        expect([...before].sort()).toEqual([...final].sort());
      }),
      { numRuns: 2000, seed: 20261203 },
    );
  });
});
