import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Coordinator, CoordinatorState } from '../../packages/core/src/coordinator.ts';
import type { Harness } from '../../packages/core/src/testing.ts';
import { action, K, resolve, run } from '../model-based/execution-harness.ts';
import { executionInit, executionStep, type ExecutionAction } from '../model-based/models.ts';
import { STAGES } from '@yomorai/schemas';

/**
 * VERIFY-004 as a user of the conformance suite sees it: when the coordinator
 * is broken so that it can publish the result of a superseded commit, the
 * stateful property test drives it with generated event sequences, fails, and
 * reports a shrunk sequence that reproduces the defect.
 */

const sequences = fc.array(action, { maxLength: 90, size: 'max' });

/**
 * The defect: publication of the verdict of a review whose work had finished
 * before a newer head superseded it. Supersession itself still happens, so the
 * coordinator agrees with the model on every step until the stale result is
 * published. (The comment edit keeps its own check, so the reported sequence
 * is the stale verdict, not a stale edit.)
 */
const stalePublication = (h: Harness): void => {
  const c = h.c as unknown as { state: CoordinatorState; authorizePublication: Coordinator['authorizePublication'] };
  const real = c.authorizePublication.bind(c);
  c.authorizePublication = (id: string, opts?: Parameters<Coordinator['authorizePublication']>[1]) => {
    const review = c.state.reviews[id];
    // Its work: every stage before the publication (test candidates follow it, TESTGEN-005).
    if (opts?.enrichment || review?.state !== 'superseded' || review.stages.some((st) => STAGES.indexOf(st.stage) < STAGES.indexOf('publish') && st.status !== 'succeeded')) return real(id, opts);
    const pr = c.state.prs[String(review.target.prNumber)]!;
    c.state.publications.push({
      reviewId: id,
      sha: review.target.headSha,
      headAtPublication: pr.headSha,
      at: new Date(0).toISOString(),
      ...(opts?.conclusion ? { conclusion: opts.conclusion } : {}),
      ...(opts?.enrichment ? { enrichment: true } : {}),
    });
    return { ok: true, sha: review.target.headSha };
  };
};

/** Replays a sequence through the model and returns, per publish attempt, the SHA and the newest known head at that moment. */
function publishAttempts(actions: ExecutionAction[]): { sha: number; known: number }[] {
  let m = executionInit(K);
  const out: { sha: number; known: number }[] = [];
  for (const raw of actions) {
    const a = resolve(raw, m.known);
    if (a.type === 'publish') out.push({ sha: a.sha, known: m.known });
    m = executionStep(K, m, a) ?? m;
  }
  return out;
}

describe('model-to-implementation conformance', () => {
  it('[VERIFY-004] a generated sequence that makes the implementation publish for a superseded SHA fails the property test and reports the shrunk sequence', () => {
    const property = fc.property(sequences, (actions) => run(actions, stalePublication));
    const params = { numRuns: 3000, seed: 20261130 };

    const out = fc.check(property, params);
    expect(out.failed).toBe(true);
    const shrunk = out.counterexample![0] as ExecutionAction[];
    // Shrinking reduced a sequence of up to 90 events to a handful.
    expect(out.numShrinks).toBeGreaterThan(0);
    // Shortest reproduction: deliver, start, every work stage, deliver a newer head, publish.
    expect(shrunk.length).toBeLessThanOrEqual(K.nStages + 6);
    // The reported sequence ends in publishing a commit that is no longer the newest head.
    const attempts = publishAttempts(shrunk);
    expect(shrunk[shrunk.length - 1]!.type).toBe('publish');
    expect(attempts[attempts.length - 1]!.sha, JSON.stringify(shrunk)).toBeLessThan(attempts[attempts.length - 1]!.known);
    // It is a reproduction: it fails the broken coordinator and passes the real one.
    expect(() => run(shrunk, stalePublication)).toThrow();
    expect(() => run(shrunk)).not.toThrow();

    // What the test run reports is the shrunk sequence itself.
    let message = '';
    try {
      fc.assert(property, params);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Counterexample: \[/);
    expect(message).toMatch(/Shrunk \d+ time/);
    expect(message).toContain('"publish"');
  }, 120_000);

  it('[VERIFY-004] the unmodified coordinator passes the same property with the same seed', () => {
    const out = fc.check(
      fc.property(sequences, (actions) => run(actions)),
      { numRuns: 500, seed: 20261130 },
    );
    expect(out.failed).toBe(false);
  }, 120_000);
});
