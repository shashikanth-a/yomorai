import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { action, K, resolve, run } from './execution-harness.ts';
import { executionInit, executionStep, type ExecutionAction } from './models.ts';

/** Conformance of the coordinator to formal/execution/Execution.tla; the mapping is documented in execution-harness.ts. */
describe('execution model conformance', () => {
  it('[LIFE-001, LIFE-002, LIFE-004, LIFE-006, LIFE-007, LIFE-008, LIFE-015, TESTGEN-005, VERIFY-004] the coordinator follows Execution.tla under duplicates, reordering, retries, failures, cancellation, verdicts, comment edits and test generation', () => {
    fc.assert(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) => run(actions)),
      { numRuns: 10_000 },
    );
    // The verdict and edit actions (LIFE-015) make each run longer: about 60 s on an idle machine.
  }, 300_000);

  it('[LIFE-005, VERIFY-004] sequences that reach publication are actually generated', () => {
    let published = 0;
    let superseded = 0;
    fc.assert(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) => {
        let m = executionInit(K);
        for (const raw of actions) m = executionStep(K, m, resolve(raw, m.known)) ?? m;
        if (m.pubLog.length) published++;
        if (Object.values(m.review).includes('superseded')) superseded++;
      }),
      { numRuns: 3000 },
    );
    expect(published).toBeGreaterThan(20);
    expect(superseded).toBeGreaterThan(20);
  });

  it('[LIFE-007, VERIFY-004] detects an implementation that publishes a stale result, with a shrunk counterexample', () => {
    const out = fc.check(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) =>
        run(actions, (h) => {
          // Planted defect: newer heads no longer supersede, and publication no longer checks the head.
          const c = h.c as unknown as { supersede: () => void; authorized: () => boolean };
          c.supersede = () => {};
          c.authorized = () => true;
        }),
      ),
      { numRuns: 3000 },
    );
    expect(out.failed).toBe(true);
    expect((out.counterexample![0] as ExecutionAction[]).length).toBeLessThanOrEqual(6);
  });

  it('[LIFE-004, VERIFY-004] detects an implementation that forgets delivery ids', () => {
    const out = fc.check(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) =>
        run(actions, (h) => {
          // Planted defect: deduplication memory of zero deliveries.
          (h.c as unknown as { deliveryMemory: number }).deliveryMemory = 0;
        }),
      ),
      { numRuns: 3000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[LIFE-015, VERIFY-004] sequences that reach a comment edit are actually generated', () => {
    let edited = 0;
    fc.assert(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) => {
        let m = executionInit(K);
        for (const raw of actions) m = executionStep(K, m, resolve(raw, m.known)) ?? m;
        if (m.editLog.length) edited++;
      }),
      { numRuns: 3000 },
    );
    expect(edited).toBeGreaterThan(20);
  });

  it('[LIFE-015, VERIFY-004] detects an implementation whose comment edit carries another verdict', () => {
    const out = fc.check(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) =>
        run(actions, (h) => {
          // Planted defect: the edit is authorized with whatever conclusion was published first.
          const c = h.c as unknown as {
            authorizePublication: (id: string, o?: { enrichment?: boolean; conclusion?: string }) => unknown;
            snapshot: () => { publications: { reviewId: string; interim?: boolean; enrichment?: boolean; conclusion?: string }[] };
          };
          const original = c.authorizePublication.bind(c);
          c.authorizePublication = (id, o) => {
            const first = c.snapshot().publications.find((p) => p.reviewId === id && !p.interim && !p.enrichment);
            return original(id, o?.enrichment && first ? { ...o, conclusion: first.conclusion } : o);
          };
        }),
      ),
      { numRuns: 3000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[LIFE-015, VERIFY-004] detects an implementation that edits the comment of a superseded review', () => {
    const out = fc.check(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) =>
        run(actions, (h) => {
          // Planted defect: newer heads no longer supersede a review whose verdict went out.
          const c = h.c as unknown as { supersede: (r: { state: string }) => void };
          const original = c.supersede.bind(c);
          c.supersede = (r) => {
            if (r.state !== 'running') original(r);
          };
        }),
      ),
      { numRuns: 3000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[TESTGEN-005, VERIFY-004] sequences that generate test candidates after a verdict, and end after them, are actually generated', () => {
    let generated = 0;
    let finished = 0;
    fc.assert(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) => {
        let m = executionInit(K);
        for (const raw of actions) m = executionStep(K, m, resolve(raw, m.known)) ?? m;
        if (Object.values(m.tests).includes('done')) generated++;
        if (Object.values(m.review).includes('succeeded')) finished++;
      }),
      { numRuns: 3000 },
    );
    // About 65 and 20 of 3000 (a finished review needs every stage, the verdict, the tests and the end); bounds well below.
    expect(generated).toBeGreaterThan(20);
    expect(finished).toBeGreaterThan(5);
  });

  type Planted = {
    verdictPublished: (id: string) => boolean;
    complete: (id: string, o?: { partial?: boolean }) => { ok: boolean };
    stageFinished: (id: string, stage: string, o: { status: string }) => { ok: boolean };
    fail: (id: string, f: { code: string; message: string; stage: string | null }) => { ok: boolean };
    state: { reviews: Record<string, { stages: { stage: string; status: string }[] }> };
  };
  const detects = (plant: (c: Planted) => void) =>
    fc.check(
      fc.property(fc.array(action, { maxLength: 90, size: 'max' }), (actions) => run(actions, (h) => plant(h.c as unknown as Planted))),
      { numRuns: 3000 },
    ).failed;

  it('[TESTGEN-005, VERIFY-004] detects an implementation that starts test generation before the verdict is published', () => {
    // Planted defect: the stage after the publication no longer waits for the verdict.
    expect(detects((c) => (c.verdictPublished = () => true))).toBe(true);
  });

  it('[TESTGEN-005, VERIFY-004] detects an implementation that ends a review before its test candidates', () => {
    // Planted defect: completing a review skips the test generation that has not run yet.
    expect(
      detects((c) => {
        const original = c.complete.bind(c);
        c.complete = (id, o) => {
          for (const st of c.state.reviews[id]?.stages ?? []) if (st.stage === 'generate_tests' && st.status === 'pending') st.status = 'skipped';
          return original(id, o);
        };
      }),
    ).toBe(true);
  });

  it('[TESTGEN-005, VERIFY-004] detects an implementation whose failed test generation fails a review whose verdict is published', () => {
    // Planted defect: a failed test generation fails the review, as an ordinary stage failure would.
    expect(
      detects((c) => {
        const original = c.stageFinished.bind(c);
        c.stageFinished = (id, stage, o) => {
          const r = original(id, stage, o);
          if (stage === 'generate_tests' && o.status === 'failed') c.fail(id, { code: 'internal', message: 'boom', stage });
          return r;
        };
      }),
    ).toBe(true);
  });
});
