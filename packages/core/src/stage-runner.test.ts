import { describe, expect, it } from 'vitest';
import { YomoraiError } from '@yomorai/schemas';
import { createLogger, createTracer, memoryExporter, memorySink, Metrics } from '@yomorai/telemetry';
import { backoffDelay, DEFAULT_RETRY, localCoordinatorPort, MemoryStageResults, preloadedResults, runStage, skipStage, type StageHost } from './stage-runner.ts';
import { harness } from './testing.ts';

function setup() {
  const h = harness();
  const r = h.deliver('d1', 'opened', h.pr(7, 1));
  h.approve(7, 1);
  h.c.startExecution(r.reviewId!);
  const { sink, events } = memorySink();
  const slept: number[] = [];
  const exporter = memoryExporter();
  const tracer = createTracer({ exporter, now: () => h.clock.now() });
  const root = tracer.startTrace({ traceId: 'a'.repeat(32), name: 'review' });
  const host: StageHost = {
    coordinator: localCoordinatorPort(h.c),
    results: new MemoryStageResults(),
    clock: h.clock,
    sleep: async (ms) => {
      slept.push(ms);
      h.clock.advance(ms);
    },
    logger: createLogger({ sink, now: () => 't' }).child({ traceId: 'a'.repeat(32) }),
    metrics: new Metrics(),
    trace: root,
    random: () => 0.5,
  };
  return { h, id: r.reviewId!, host, events, slept, exporter, tracer, root };
}

const transient = () => new YomoraiError('provider_unavailable', 'rate limited', { retryable: true });

describe('stage runner', () => {
  it('[LIFE-005] retries a transient failure and stores exactly one result', async () => {
    const { h, id, host, slept } = setup();
    let calls = 0;
    const effects: string[] = [];
    const result = await runStage(host, id, 'execute_preview', async ({ attempt }) => {
      calls++;
      if (attempt === 1) throw transient();
      effects.push('evidence@attempt-' + attempt);
      return { evidence: 3 };
    });
    expect(result).toEqual({ status: 'succeeded', value: { evidence: 3 }, cached: false });
    expect(calls).toBe(2);
    expect(effects).toEqual(['evidence@attempt-2']);
    expect(slept).toHaveLength(1);
    expect(h.c.getReview(id)!.stages.find((s) => s.stage === 'execute_preview')).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('[LIFE-005] does not retry a permanent failure and fails the review', async () => {
    const { h, id, host, slept } = setup();
    let calls = 0;
    const result = await runStage(host, id, 'discover_deployments', async () => {
      calls++;
      throw new YomoraiError('preview_not_found_for_sha', 'no preview for this commit');
    });
    expect(result).toEqual({ status: 'failed', code: 'preview_not_found_for_sha', message: 'no preview for this commit' });
    expect(calls).toBe(1);
    expect(slept).toEqual([]);
    expect(h.c.getReview(id)).toMatchObject({ state: 'failed', failure: { code: 'preview_not_found_for_sha', stage: 'discover_deployments' } });
  });

  it('[LIFE-005] gives up after the bounded number of attempts, with growing delays', async () => {
    const { h, id, host, slept } = setup();
    let calls = 0;
    const result = await runStage(host, id, 'execute_preview', async () => {
      calls++;
      throw transient();
    });
    expect(result.status).toBe('failed');
    expect(calls).toBe(DEFAULT_RETRY.maxAttempts);
    expect(slept).toHaveLength(DEFAULT_RETRY.maxAttempts - 1);
    expect(slept[1]!).toBeGreaterThan(slept[0]!);
    expect(backoffDelay(DEFAULT_RETRY, 20, () => 1)).toBeLessThanOrEqual(DEFAULT_RETRY.maxDelayMs);
    expect(h.c.getReview(id)!.state).toBe('failed');
  });

  it('[LIFE-005] budget exhaustion is permanent and ends the review as budget_exhausted', async () => {
    const { h, id, host } = setup();
    const result = await runStage(host, id, 'classify', async () => {
      throw new YomoraiError('budget_exhausted', 'repository budget reached');
    });
    expect(result).toMatchObject({ status: 'failed', code: 'budget_exhausted' });
    expect(h.c.getReview(id)).toMatchObject({ state: 'budget_exhausted', partial: true });
  });

  it('[LIFE-006] starts no stage after cancellation, including between retries', async () => {
    const { h, id, host } = setup();
    let calls = 0;
    const result = await runStage(host, id, 'execute_preview', async () => {
      calls++;
      h.c.cancel({ reviewId: id, reason: 'manual', actor: { type: 'user', id: 'maint-mia' } });
      throw transient();
    });
    expect(result).toEqual({ status: 'stopped', reason: 'manual' });
    expect(calls).toBe(1);
    const next = await runStage(host, id, 'compare', async () => {
      calls++;
      return 1;
    });
    expect(next.status).toBe('stopped');
    expect(calls).toBe(1);
  });

  it('[LIFE-008] does not re-execute a completed stage after a restart', async () => {
    const { h, id, host } = setup();
    let calls = 0;
    const fn = async () => {
      calls++;
      return { scenarios: 4 };
    };
    await runStage(host, id, 'execute_preview', fn);
    // A new orchestrator invocation: same durable result store and coordinator.
    const again = await runStage({ ...host, logger: host.logger }, id, 'execute_preview', fn);
    expect(again).toEqual({ status: 'succeeded', value: { scenarios: 4 }, cached: true });
    expect(calls).toBe(1);
    expect(h.c.getReview(id)!.stages.find((s) => s.stage === 'execute_preview')!.attempts).toBe(1);
  });

  it('[BUDGET-004] cancels the review once its duration limit has passed', async () => {
    const { h, id, host } = setup();
    const limited = { ...host, deadlineMs: h.clock.now() + 1000 };
    h.clock.advance(5000);
    const result = await runStage(limited, id, 'compare', async () => 1);
    expect(result).toEqual({ status: 'stopped', reason: 'duration_limit' });
    expect(h.c.getReview(id)).toMatchObject({ state: 'cancelled', cancelReason: 'duration_limit' });
  });

  it('[LIFE-011] logs every attempt with stage, attempt, outcome, duration and error code under one trace id', async () => {
    const { id, host, events } = setup();
    await runStage(host, id, 'execute_preview', async ({ attempt }) => {
      if (attempt === 1) throw transient();
      return 1;
    });
    const finished = events.filter((e) => e.event === 'stage_finished');
    expect(finished.map((e) => [e.attempt, e.outcome, e.errorCode])).toEqual([
      [1, 'retrying', 'provider_unavailable'],
      [2, 'succeeded', undefined],
    ]);
    for (const e of events) {
      expect(e.traceId).toBe('a'.repeat(32));
      expect(e.reviewId).toBe(id);
      expect(e.stage).toBe('execute_preview');
    }
    expect(finished.every((e) => typeof e.durationMs === 'number')).toBe(true);
    expect(host.metrics!.snapshot().counters).toEqual([{ name: 'stage_attempts', value: 2, labels: { stage: 'execute_preview' } }]);
  });

  it('[LIFE-012] exports one span per stage attempt under the review root', async () => {
    const { id, host, exporter, tracer, root } = setup();
    await runStage(host, id, 'execute_preview', async ({ attempt, span }) => {
      if (attempt === 1) throw transient();
      span!.child('browser execution', { type: 'tool' }).end();
      return 1;
    });
    root.end();
    await tracer.flush();
    const stages = exporter.spans.filter((s) => s.name === 'stage:execute_preview');
    expect(stages.map((s) => [s.level, s.parentSpanId])).toEqual([
      ['WARNING', root.spanId],
      ['DEFAULT', root.spanId],
    ]);
    const tool = exporter.spans.find((s) => s.name === 'browser execution')!;
    expect(tool).toMatchObject({ type: 'tool', parentSpanId: stages[1]!.spanId });
  });

  it('[LIFE-003] records a stage that does not apply as skipped, with the reason', async () => {
    const { h, id, host } = setup();
    await skipStage(host, id, 'measure_performance', 'no performance routes configured');
    expect(h.c.getReview(id)!.stages.find((s) => s.stage === 'measure_performance')).toMatchObject({ status: 'skipped', message: 'no performance routes configured' });
  });
});

/** Stored results that count reads of whole stages. */
function countingResults() {
  const inner = new MemoryStageResults();
  const reads = { get: 0, getMany: 0 };
  const store = {
    get: (id: string, stage: Parameters<MemoryStageResults['get']>[1]) => (reads.get++, inner.get(id, stage)),
    getMany: (id: string, stages: Parameters<MemoryStageResults['getMany']>[1]) => (reads.getMany++, inner.getMany(id, stages)),
    put: inner.put.bind(inner),
    getPart: inner.getPart.bind(inner),
    putPart: inner.putPart.bind(inner),
  };
  return { store, reads };
}

describe('step state', () => {
  it('[LIFE-013, LIFE-008] a step reads the finished stages it passes through in one query, and runs only the next', async () => {
    const { id, host } = setup();
    const { store, reads } = countingResults();
    for (const stage of ['discover_deployments', 'analyze_intent', 'plan_scenarios'] as const) await store.put(id, stage, { done: stage });
    const step = { ...host, results: preloadedResults(store, id) };
    const ran: string[] = [];
    for (const stage of ['discover_deployments', 'analyze_intent', 'plan_scenarios', 'execute_preview'] as const) {
      const r = await runStage(step, id, stage, async () => (ran.push(stage), { done: stage }));
      expect(r).toMatchObject({ status: 'succeeded', value: { done: stage }, cached: stage !== 'execute_preview' });
    }
    expect(ran).toEqual(['execute_preview']);
    // One query for the finished stages; the stage not found there is asked for again when it is about to run.
    expect(reads).toEqual({ get: 1, getMany: 1 });
    // A stage this step wrote, or one another step may still finish, is read from the store again.
    expect(await step.results.get(id, 'execute_preview')).toEqual({ value: { done: 'execute_preview' } });
    expect(await step.results.get(id, 'measure_performance')).toBeNull();
    await store.put(id, 'measure_performance', { by: 'another step' });
    expect(await step.results.get(id, 'measure_performance')).toEqual({ value: { by: 'another step' } });
    expect(reads).toEqual({ get: 4, getMany: 1 });
  });

  it('[LIFE-013] a preloaded result is served as a copy, as a read from the store would be', async () => {
    const { store } = countingResults();
    await store.put('rev', 'compare', { observations: [1] });
    const view = preloadedResults(store, 'rev');
    ((await view.get('rev', 'compare'))!.value as { observations: number[] }).observations.push(2);
    expect(await view.get('rev', 'compare')).toEqual({ value: { observations: [1] } });
  });

  it('[LIFE-013, LIFE-003] the checkpoint and the start of a stage are one coordinator call where the coordinator offers it', async () => {
    const { h, id, host } = setup();
    const calls: string[] = [];
    const inner = host.coordinator;
    const coordinator = {
      ...inner,
      checkpoint: (r: string) => (calls.push('checkpoint'), inner.checkpoint(r)),
      stageStarted: (r: string, s: Parameters<typeof inner.stageStarted>[1]) => (calls.push('stageStarted'), inner.stageStarted(r, s)),
      beginStage: async (r: string, s: Parameters<typeof inner.stageStarted>[1]) => {
        calls.push('beginStage');
        const checkpoint = h.c.checkpoint(r);
        return checkpoint.action === 'continue' ? { checkpoint, started: h.c.stageStarted(r, s) } : { checkpoint };
      },
    };
    const r = await runStage({ ...host, coordinator }, id, 'discover_deployments', async () => 1);
    expect(r).toMatchObject({ status: 'succeeded', value: 1 });
    expect(calls).toEqual(['beginStage']);
    expect(h.c.getReview(id)!.stages.find((s) => s.stage === 'discover_deployments')).toMatchObject({ status: 'succeeded', attempts: 1 });
    await h.c.cancel({ reviewId: id, reason: 'user', actor: { type: 'user', id: 'u' } });
    expect(await runStage({ ...host, coordinator }, id, 'analyze_intent', async () => 2)).toMatchObject({ status: 'stopped' });
    expect(calls).toEqual(['beginStage', 'beginStage']);
  });
});
