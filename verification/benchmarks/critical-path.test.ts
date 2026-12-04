import { describe, expect, it } from 'vitest';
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
});
