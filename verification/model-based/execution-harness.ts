import fc from 'fast-check';
import { expect } from 'vitest';
import { STAGES } from '@yomorai/schemas';
import { harness, sha, type Harness } from '../../packages/core/src/testing.ts';
import { EXEC_TERMINAL, executionInit, executionInvariants, executionStep, type ExecReview, type ExecutionAction, type ExecutionConstants, type ExecutionState } from './models.ts';

/**
 * Harness for the conformance of the coordinator to formal/execution/Execution.tla.
 *
 * The model abstracts approval away, so the harness approves every review as
 * soon as it is created. Model stages are the implementation's stages before
 * `publish`; the stage after it (`generate_tests`) is the model's test
 * generation (TESTGEN-005). Mapping:
 *   Push          (GitHub only; the implementation learns of it through Deliver)
 *   Deliver(d)    handlePullRequestEvent with delivery id d
 *   Start         startExecution
 *   StageOk       stageStarted + stageFinished(succeeded)
 *   StageRetry    stageStarted (the attempt then fails transiently)
 *   StageFail     stageStarted + stageFinished(failed) + fail
 *   Restart       nothing: only in-flight attempt state is lost
 *   Cancel        cancel
 *   Publish(v)    authorizePublication with conclusion v (the verdict, LIFE-015)
 *   Edit(v)       authorizePublication as the enrichment carrying conclusion v
 *   GenerateTests stageStarted(generate_tests) + stageFinished(succeeded, or failed without fail)
 *   Finish        complete
 */
const CONCLUSION = { 1: 'success', 2: 'failure' } as const;
const VERDICT_OF: Record<string, number> = { success: 1, failure: 2 };

const WORK = STAGES.slice(0, STAGES.indexOf('publish'));
export const K: ExecutionConstants = { maxSha: 4, nStages: WORK.length, maxRetry: 2 };
const PR = 7;
const idx = (s: string) => parseInt(s.slice(0, 2), 16);
/** 0 means "the newest head the orchestrator has accepted", resolved against the model at run time. */
const shaArb = fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: K.maxSha }) });
const deliverSha = fc.integer({ min: 1, max: K.maxSha });
export const resolve = (a: ExecutionAction, known: number): ExecutionAction => (a.type !== 'push' && a.type !== 'deliver' && a.sha === 0 ? { ...a, sha: known || 1 } : a);
const on = (type: Exclude<ExecutionAction['type'], 'push' | 'deliver' | 'publish' | 'edit' | 'tests'>, weight: number) => ({
  weight,
  arbitrary: shaArb.map((s) => ({ type, sha: s }) as ExecutionAction),
});
const withVerdict = (type: 'publish' | 'edit', weight: number) => ({
  weight,
  arbitrary: fc.tuple(shaArb, fc.oneof({ weight: 4, arbitrary: fc.constant(1 as const) }, { weight: 1, arbitrary: fc.constant(2 as const) })).map(([s, v]) => ({ type, sha: s, v }) as ExecutionAction),
});

export const action: fc.Arbitrary<ExecutionAction> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<ExecutionAction>({ type: 'push' }) },
  { weight: 8, arbitrary: fc.record({ type: fc.constant('deliver' as const), sha: deliverSha, k: fc.constantFrom(1 as const, 2 as const) }) },
  on('start', 6),
  on('stageOk', 30),
  on('stageRetry', 3),
  on('stageFail', 1),
  on('restart', 1),
  on('cancel', 1),
  withVerdict('publish', 6),
  withVerdict('edit', 4),
  { weight: 4, arbitrary: fc.tuple(shaArb, fc.boolean()).map(([s, failed]) => ({ type: 'tests', sha: s, failed }) as ExecutionAction) },
  on('finish', 4),
);

type Compared = Pick<ExecutionState, 'known' | 'review' | 'stage' | 'runs' | 'pubLog' | 'verdict' | 'editLog' | 'tests'>;

function abstract(h: Harness): Compared {
  const shas = Array.from({ length: K.maxSha }, (_, i) => i + 1);
  const pr = h.c.getPr(PR);
  const reviews = h.c.listReviews(PR);
  const snapshot = h.c.snapshot();
  const review: Record<number, ExecReview> = {};
  const stage: Record<number, number> = {};
  const runs: Record<number, number> = {};
  const verdict: Record<number, number> = {};
  const tests: Record<number, 'pending' | 'done'> = {};
  for (const s of shas) {
    const first = snapshot.publications.find((p) => p.sha === sha(s) && !p.interim && !p.enrichment);
    verdict[s] = first?.conclusion ? VERDICT_OF[first.conclusion]! : 0;
    const r = reviews.find((x) => x.target.headSha === sha(s));
    review[s] = !r ? 'none' : ((r.state === 'pending_approval' ? 'queued' : r.state) as ExecReview);
    stage[s] = r ? r.stages.filter((st) => (WORK as readonly string[]).includes(st.stage) && st.status === 'succeeded').length : 0;
    // A stage the review's end marked skipped was never generated; one that ran ended generated or failed.
    const t = r?.stages.find((st) => st.stage === 'generate_tests');
    tests[s] = t && (t.status === 'succeeded' || t.status === 'failed') ? 'done' : 'pending';
    runs[s] = h.audit.filter((a) => a.action === 'execution_started' && a.target.sha === sha(s)).length;
  }
  return {
    known: pr ? idx(pr.headSha) : 0,
    review,
    stage,
    runs,
    pubLog: [...new Set(snapshot.publications.filter((p) => !p.enrichment).map((p) => idx(p.sha) + ':' + idx(p.headAtPublication)))].sort(),
    verdict,
    tests,
    editLog: [...new Set(snapshot.publications.filter((p) => p.enrichment).map((p) => idx(p.sha) + ':' + idx(p.headAtPublication) + ':' + VERDICT_OF[p.conclusion ?? '']))].sort(),
  };
}

const project = (s: ExecutionState): Compared => ({
  known: s.known,
  review: s.review,
  stage: s.stage,
  runs: s.runs,
  pubLog: [...s.pubLog].sort(),
  verdict: s.verdict,
  editLog: [...s.editLog].sort(),
  tests: s.tests,
});

/**
 * Applies `actions` to the model and to a fresh coordinator (after `plant`, if
 * given, has altered it) and fails with an assertion error at the first step
 * where they disagree or an invariant does not hold on the implementation.
 */
export function run(actions: ExecutionAction[], plant?: (h: Harness) => void): void {
  const h = harness();
  plant?.(h);
  let model = executionInit(K);
  const completions = new Map<string, number>();
  const idOf = (s: number) => h.c.listReviews(PR).find((r) => r.target.headSha === sha(s))?.id;

  for (const raw of actions) {
    const a = resolve(raw, model.known);
    const before = abstract(h);
    const next = executionStep(K, model, a);
    if (a.type === 'push') {
      if (next) model = next;
      continue;
    }
    if (a.type === 'deliver') {
      const d = a.sha + ':' + a.k;
      if (!model.inbox.includes(d)) continue; // GitHub has not produced this delivery yet
      const result = h.deliver(d, 'synchronize', h.pr(PR, a.sha, { seq: a.sha }));
      if (!next) expect(result.outcome, 'redelivery of ' + d).toBe('duplicate');
      else if (result.outcome === 'created') expect(h.approve(PR, a.sha, 'u2', 'maintain').ok).toBe(true);
    } else {
      const id = idOf(a.sha);
      const enabled = next !== null;
      switch (a.type) {
        case 'start':
          if (id) expect(h.c.startExecution(id).ok, 'start').toBe(enabled);
          else expect(enabled).toBe(false);
          break;
        case 'stageOk':
        case 'stageRetry':
        case 'stageFail': {
          if (!id) {
            expect(enabled).toBe(false);
            break;
          }
          const done = model.stage[a.sha]!;
          if (done >= K.nStages) break; // only `publish` is left; not a model stage
          const stage = WORK[done]!;
          if (a.type === 'stageRetry' && !enabled) break; // retry budget is the orchestrator's, not the coordinator's
          const started = h.c.stageStarted(id, stage);
          expect(started.run, a.type + ' on ' + stage).toBe(enabled);
          if (!enabled || a.type === 'stageRetry') break;
          if (a.type === 'stageOk') {
            expect(h.c.stageFinished(id, stage, { status: 'succeeded' }).ok).toBe(true);
            const key = a.sha + ':' + stage;
            completions.set(key, (completions.get(key) ?? 0) + 1);
          } else {
            h.c.stageFinished(id, stage, { status: 'failed', errorCode: 'internal', message: 'boom' });
            expect(h.c.fail(id, { code: 'internal', message: 'boom', stage }).ok).toBe(true);
          }
          break;
        }
        case 'restart':
          break;
        case 'cancel':
          if (id) expect(h.c.cancel({ reviewId: id, reason: 'manual', actor: { type: 'user', id: 'u2' } }).ok, 'cancel').toBe(enabled);
          else expect(enabled).toBe(false);
          break;
        case 'publish':
          if (!id) {
            expect(enabled).toBe(false);
            break;
          }
          expect(h.c.authorizePublication(id, { conclusion: CONCLUSION[a.v] }).ok, 'publish').toBe(enabled);
          break;
        case 'edit':
          if (!id) {
            expect(enabled).toBe(false);
            break;
          }
          expect(h.c.authorizePublication(id, { enrichment: true, conclusion: CONCLUSION[a.v] }).ok, 'edit').toBe(enabled);
          break;
        case 'tests': {
          if (!id) {
            expect(enabled).toBe(false);
            break;
          }
          expect(h.c.stageStarted(id, 'generate_tests').run, 'tests').toBe(enabled);
          if (!enabled) break;
          // A failure is recorded on the stage; the review is not failed (TESTGEN-005).
          expect(h.c.stageFinished(id, 'generate_tests', a.failed ? { status: 'failed', errorCode: 'internal', message: 'boom' } : { status: 'succeeded' }).ok).toBe(true);
          break;
        }
        case 'finish':
          if (!id) {
            expect(enabled).toBe(false);
            break;
          }
          expect(h.c.complete(id).ok, 'finish').toBe(enabled);
          break;
      }
    }
    if (next) model = next;
    const impl = abstract(h);
    expect(impl, 'after ' + JSON.stringify(a)).toEqual(project(model));

    // Invariants of the model, checked on the implementation's own state.
    const asModel = { ...model, ...impl } as ExecutionState;
    expect(executionInvariants.AtMostOneExecPerTarget!(asModel), 'AtMostOneExecPerTarget').toBe(true);
    expect(executionInvariants.NoPublishWhenStale!(asModel), 'NoPublishWhenStale').toBe(true);
    expect(executionInvariants.AtMostOneLive!(asModel), 'AtMostOneLive').toBe(true);
    expect(executionInvariants.EditNotStale!(asModel), 'EditNotStale').toBe(true);
    expect(executionInvariants.EditKeepsVerdict!(asModel), 'EditKeepsVerdict').toBe(true);
    expect(executionInvariants.TestsAfterVerdict!(asModel), 'TestsAfterVerdict').toBe(true);
    expect(executionInvariants.VerdictStands!(asModel), 'VerdictStands').toBe(true);
    expect(executionInvariants.FinishedAfterTests!(asModel), 'FinishedAfterTests').toBe(true);
    expect(
      [...completions.values()].every((n) => n <= 1),
      'CompletedStageNotReRun',
    ).toBe(true);
    for (const s of Object.keys(before.review).map(Number)) {
      if (EXEC_TERMINAL.includes(before.review[s]!)) expect(impl.review[s], 'TerminalIsFinal').toBe(before.review[s]);
      if (before.review[s] === 'cancelled' || before.review[s] === 'superseded') expect(impl.stage[s], 'NoStageAfterCancel').toBe(before.stage[s]);
    }
  }
}
