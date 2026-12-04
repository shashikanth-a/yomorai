import { describe, expect, it } from 'vitest';
import type { EngineDeps } from '@yomorai/engine';
import { MEASURED, replayReview, ROUND_TRIPS, ROUTES, type ReplayResult } from './critical-path.ts';

/**
 * VERIFY-009: the path to the verdict of a 14-scenario Cloudflare review, replayed with 250 ms per storage, coordinator
 * and ledger call. The bounds are what this version measures; a change that adds a round trip, or puts back on the path
 * something that ran beside it, fails here.
 */
const bounds = {
  /** Sequential round trips (and step dispatches) from the start of the Workflow to the verdict. */
  roundTrips: 121,
  /** With the model, browser and session-release times measured on the deployment. */
  verdictMs: 58_850,
  /** Of those, in the step shared by classification, report and publication, and in the planning step. */
  publishRoundTrips: 43,
  planRoundTrips: 19,
};

const step = (r: ReplayResult, name: string) => r.steps.find((s) => s.name === name)!;
const trips = (r: ReplayResult, name: string) => (step(r, name).endMs - step(r, name).startMs) / ROUND_TRIPS.callMs;

describe('critical path to the verdict', () => {
  it('[VERIFY-009] the round trips the verdict waits for one after another stay within the recorded bound', async () => {
    const r = await replayReview(ROUND_TRIPS);
    expect(r.status).toBe('succeeded');
    expect(r.verdictMs / ROUND_TRIPS.callMs).toBeLessThanOrEqual(bounds.roundTrips);
    expect(trips(r, 'stage:publish')).toBeLessThanOrEqual(bounds.publishRoundTrips);
    expect(trips(r, 'stage:plan_scenarios')).toBeLessThanOrEqual(bounds.planRoundTrips);
  });

  it('[VERIFY-009, LIFE-013] with the measured model, browser and release times, the simulated time to the verdict stays within the recorded bound', async () => {
    const r = await replayReview(MEASURED);
    expect(r.status).toBe('succeeded');
    expect(r.verdictMs).toBeLessThanOrEqual(bounds.verdictMs);
  });

  it('[MODEL-007, LIFE-013] the intent model call runs from the start, beside the deployment probes and discovery; planning waits for both', async () => {
    const r = await replayReview(MEASURED);
    const intent = step(r, 'intent:infer');
    const discover = step(r, 'stage:discover_deployments');
    expect(intent.startMs).toBe(0);
    expect(intent.startMs).toBeLessThan(discover.endMs);
    expect(intent.endMs).toBeGreaterThan(discover.startMs);
    expect(step(r, 'stage:plan_scenarios').startMs).toBeGreaterThanOrEqual(Math.max(intent.endMs, discover.endMs));
    expect(r.steps.map((s) => s.name)).not.toContain('stage:analyze_intent');
    // The intent stage uses the recorded answer: one call in all.
    expect(r.modelCalls.intent).toBe(1);
  });

  it('[MODEL-007, MODEL-003] an unusable intent answer recorded by the intent step leaves the same note and verdict as the stage calling the model itself', async () => {
    const withStep = await replayReview(ROUND_TRIPS, { intentReply: 'not json' });
    const withoutStep = await replayReview(ROUND_TRIPS, { intentReply: 'not json', noIntentStep: true });
    expect(withStep.published).toEqual(withoutStep.published);
    expect(withStep.published[0]!.partialReasons).toContain('intent was not assessed by a model: invalid_model_output');
    expect(withStep.modelCalls.intent).toBe(withoutStep.modelCalls.intent);
  });

  it('[BROWSER-018, LIFE-013] the browser sessions close beside the comparison, once every batch has run, and before test candidates', async () => {
    const r = await replayReview(MEASURED);
    const release = step(r, 'browsers:release');
    const compare = step(r, 'stage:compare');
    const lastBatch = Math.max(...r.steps.filter((s) => s.name.startsWith('exec:')).map((s) => s.endMs));
    expect(release.startMs).toBeGreaterThanOrEqual(lastBatch);
    expect(compare.startMs).toBe(release.startMs);
    expect(step(r, 'stage:generate_tests').startMs).toBeGreaterThanOrEqual(release.endMs);
  });

  it('[CLASS-020, MODEL-007] a scenario is linked once its own classification is in, three round trips later at most, and what is published does not depend on which batch answers first', async () => {
    const narrow: { classified: number[]; linked: number[] } = { classified: [], linked: [] };
    await replayReview(MEASURED, { onClassified: (_n, at) => narrow.classified.push(at), onLink: (_f, at) => narrow.linked.push(at) });
    expect(narrow.linked).toHaveLength(2);
    for (const at of narrow.linked) expect(at - narrow.classified[0]!).toBeLessThanOrEqual(3 * MEASURED.callMs);

    // 14 differences: two classification batches (12 and 2). The small one answers first, and its scenarios are linked
    // while the large one is still running.
    const events: string[] = [];
    const smallFirst = await replayReview(
      { ...MEASURED, classifyMs: 2000, classifyPerObservationMs: 500 },
      { changedRoutes: ROUTES, onClassified: (n) => events.push('classified:' + n), onLink: (f) => events.push('link:' + f.join(',')) },
    );
    expect(events.slice(0, 4)).toEqual(['classified:2', 'link:F-013', 'link:F-014', 'classified:12']);
    // Both batches answer at once: the same verdict, findings and rules.
    const together = await replayReview(MEASURED, { changedRoutes: ROUTES });
    expect(smallFirst.published).toEqual(together.published);
    expect(smallFirst.published.map((p) => p.kind)).toEqual(['verdict']);
    expect(smallFirst.published[0]!.findings).toHaveLength(14);
  });

  it('[MODEL-007, BUDGET-002, CLASS-020] a linker call reserves only once every classification batch has reserved: under a budget a link would exhaust, no batch is refused, whichever model answers first', async () => {
    // A budget with room for the classification only: once a linker call has reserved, nothing else fits.
    const tight =
      (order: string[]) =>
      (ledger: EngineDeps['ledger']): EngineDeps['ledger'] => ({
        ...ledger,
        reserve: async (i) => {
          const what = i.opId.includes(':model:intent_link:') ? 'link' : i.opId.includes(':model:classify') ? 'classify' : 'other';
          if (what !== 'other') order.push(what);
          if (what === 'classify' && order.includes('link')) return { ok: false, scope: 'review:' + i.reviewId, remainingUsd: 0, requestedUsd: i.amountUsd };
          return ledger.reserve(i);
        },
      });
    // 14 differences in two batches (12 and 2), one call at a time: the first batch's scenarios are ready to link
    // while the second batch has yet to start. Either batch may answer first.
    const runs = await Promise.all(
      [MEASURED, { ...MEASURED, classifyMs: 2000, classifyPerObservationMs: 500 }, { ...MEASURED, linkMs: [0] }].map(async (timings) => {
        const order: string[] = [];
        const r = await replayReview(timings, { changedRoutes: ROUTES, maxConcurrentCalls: 1, ledger: tight(order) });
        return { r, order };
      }),
    );
    const roomy = await replayReview(MEASURED, { changedRoutes: ROUTES, maxConcurrentCalls: 1 });
    for (const { r, order } of runs) {
      expect(r.status).toBe('succeeded');
      expect(order.lastIndexOf('classify')).toBeLessThan(order.indexOf('link'));
      expect(r.modelCalls.classify).toBe(2);
      expect(r.modelCalls.link).toBeGreaterThan(0);
      // Every difference was assessed: the same verdict as with room for everything.
      expect(r.published).toEqual(roomy.published);
    }
  });

  it('[LIFE-014, MODEL-007] model I/O records get the same evidence ids whichever classification batch or linker call finishes first', async () => {
    const smallFirst = await replayReview({ ...MEASURED, classifyMs: 2000, classifyPerObservationMs: 500, linkMs: [3800, 2500] }, { changedRoutes: ROUTES });
    const together = await replayReview(MEASURED, { changedRoutes: ROUTES });
    expect(smallFirst.modelIo.length).toBeGreaterThan(3);
    expect(smallFirst.modelIo).toEqual(together.modelIo);
    // Derived from the operation, not taken from the review's counter.
    for (const e of together.modelIo) expect(e.id).toMatch(/^ev_[0-9a-v]{13}_\d+$/);
  });

  it('[TESTGEN-005, LIFE-013] the report counts the test candidates recorded while classification ran: they are read at report time', async () => {
    const r = await replayReview(ROUND_TRIPS, { testsDuringClassify: 3 });
    expect(r.status).toBe('succeeded');
    expect(r.published[0]!.testCandidates).toBe(3);
  });

  it('[LIFE-013, LIFE-006, MODEL-007] the intent step calls the model only while the review may go on: a cancelled review makes no intent call', async () => {
    const r = await replayReview(ROUND_TRIPS, { cancelled: true });
    expect(r.status).toBe('stopped');
    expect(r.modelCalls.intent).toBe(0);
    expect(r.published).toEqual([]);
  });

  it("[LIFE-013, MODEL-007] an intent step that keeps failing is retried once, soon: planning waits seconds for it, never a stage step's backoff, and the stage makes the call itself", async () => {
    const ok = await replayReview(MEASURED);
    const failing = await replayReview(MEASURED, { intentStepFails: true });
    expect(failing.status).toBe('succeeded');
    const intent = step(failing, 'intent:infer');
    expect(intent.endMs - intent.startMs).toBeLessThanOrEqual(MEASURED.stepMs + 2000);
    // The plan waits at most the intent call the stage then makes itself.
    expect(step(failing, 'stage:plan_scenarios').endMs - step(ok, 'stage:plan_scenarios').endMs).toBeLessThanOrEqual(MEASURED.intentMs);
    expect(failing.modelCalls.intent).toBe(1);
    expect(failing.published).toEqual(ok.published);
  });

  it('[CLASS-020, MODEL-007, MODEL-016] a scenario linked early is linked once: when the classification turns out unavailable, the difference its call was not about is an evidence gap, not a second call', async () => {
    // /search shows a second difference the classifier, in the small batch that answers first, says the description
    // intends; its scenarios are linked on that answer. Then the large batch finds the model unavailable, and no
    // classification counts.
    const scenario = { changedRoutes: ROUTES, secondDifference: 'Sale ends Sunday', statedChange: 'Adds a button for the sale' };
    const timings = { ...MEASURED, classifyMs: 2000, classifyPerObservationMs: 500 };
    const answered = await replayReview(timings, scenario);
    expect(answered.published[0]!.findings.filter((f) => f.classification === 'intended_change').map((f) => f.id)).toEqual(['F-014', 'F-016']);

    const linked: string[][] = [];
    const r = await replayReview(timings, { ...scenario, classifyUnavailableAbove: 4, onLink: (f) => linked.push(f) });
    expect(r.status).toBe('succeeded');
    // One call per scenario, each about the differences open when it was made.
    expect(linked).toContainEqual(['F-013']);
    expect(linked).toContainEqual(['F-015']);
    expect(linked.flat().filter((f) => f === 'F-013' || f === 'F-015')).toHaveLength(2);
    expect(linked.flat()).not.toContain('F-014');
    expect(linked.flat()).not.toContain('F-016');
    // The two differences no call was about are evidence gaps (one per scenario), beside the classification's.
    const [verdict] = r.published;
    expect(verdict!.partialReasons).toContain('2 AI requests could not be made, so the differences they concern were decided by the rules alone');
    expect(verdict!.findings.every((f) => f.classification !== 'intended_change')).toBe(true);
  });
});
