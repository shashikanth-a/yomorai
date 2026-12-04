import { describe, expect, it } from 'vitest';
import { browserRunProvider } from '@yomorai/adapters-cloudflare';
import { meterMicros, PRICE_TABLE } from '@yomorai/core';
import type { Scenario, SpendEntry, SpendEntryInput } from '@yomorai/schemas';
import { BrowserSlots, browserLimitOf, launchIntervalOf, type SessionMeter } from '../../apps/worker/src/browser-slots.ts';
import { BROWSER_KEEP_ALIVE_MS, closeReviewSessions, SESSION_RESERVE_MS, type SessionCloseDeps } from '../../apps/worker/src/browser-sessions.ts';
import { memoryKv } from '../../apps/worker/src/kv.ts';
import { finishReview, runReviewSteps, type ReviewSteps, type StageRun, type StepRuntime } from '../../apps/worker/src/review-steps.ts';

/**
 * BROWSER-018, BROWSER-019, BUDGET-011, BUDGET-012: a review's Browser Run sessions are reused between its own
 * batches and waves, closed when its browser work ends however the review ends, never left open longer than the
 * safety keep-alive, and metered as Browser Run bills them: wall time from acquisition to close.
 */

const meter = (opId: string): SessionMeter => ({ opId, repository: 'acme/shop', installationId: '42', priceTableVersion: PRICE_TABLE.version, browserHourMicros: PRICE_TABLE.browserHourMicros });

/** A clock the test moves, the repository's slots, and closing and ledger ports that record what they were asked. */
function world() {
  let now = 1_000_000;
  const slots = new BrowserSlots(memoryKv(new Map()), { limit: 12, leaseMs: 35 * 60_000, keepAliveMs: BROWSER_KEEP_ALIVE_MS, launchIntervalMs: 400 });
  const open = new Set<string>();
  const closed: string[] = [];
  const entries: SpendEntry[] = [];
  const settled = new Map<string, number[]>();
  let acquired = 0;
  const deps: SessionCloseDeps = {
    drain: async (id) => slots.drainSessions(id),
    forget: async (ids) => slots.forgetSessions(ids),
    close: async (id) => {
      if (!open.delete(id)) return false;
      closed.push(id);
      return true;
    },
    store: {
      appendSpend: async (input: SpendEntryInput[]) => {
        const added = input.map((e, i) => ({ ...e, seq: entries.length + i + 1, id: 'sp' + (entries.length + i), at: new Date(now).toISOString(), prevHash: '', hash: '' }) as SpendEntry);
        entries.push(...added);
        return added;
      },
      listSpend: async (f) => entries.filter((e) => (f.opId === undefined || e.opId === f.opId) && (f.reviewId === undefined || e.reviewId === f.reviewId)).slice(0, f.limit ?? 1000),
    },
    settle: async (_installation, opId, usd) => void settled.set(opId, [...(settled.get(opId) ?? []), usd]),
    now: () => now,
    keepAliveMs: BROWSER_KEEP_ALIVE_MS,
  };
  /**
   * One batch step of a review, as its provider uses the slots: reconnect a free session of the review or acquire a
   * new one, keep it busy for `busyMs`, give it back.
   */
  const batch = async (reviewId: string, busyMs: number, opts: { fail?: boolean } = {}) => {
    let id = slots.takeSession(reviewId, now);
    if (!id) {
      id = 's' + ++acquired;
      open.add(id);
      slots.registerSession(id, reviewId, meter(reviewId + ':browser-session:' + id), now);
    }
    now += busyMs;
    if (opts.fail) throw new Error('the batch failed');
    slots.giveSession(id, busyMs, now);
    return id;
  };
  return { slots, deps, open, closed, entries, settled, batch, acquired: () => acquired, tick: (ms: number) => void (now += ms), now: () => now };
}

/** A Workflow runtime that runs steps in order and records their names. */
function runtime(): StepRuntime & { names: string[] } {
  const names: string[] = [];
  return {
    names,
    async do(name, _config, run) {
      const value = await run();
      names.push(name);
      return value;
    },
    async sleep(name) {
      names.push(name);
    },
  };
}

const sc = (id: string) => ({ id }) as unknown as Scenario;

/** A review of three planned scenarios whose first visit finds one derived scenario; batches use the world's slots. */
function review(w: ReturnType<typeof world>, reviewId: string, ends: { compare?: StageRun['status']; batchFails?: boolean } = {}): ReviewSteps & { batches: string[] } {
  const batches: string[] = [];
  return {
    batches,
    probeDeployments: async () => ({ ready: true }),
    runUntil: async (stage) => ({ status: stage === 'compare' ? (ends.compare ?? 'paused') : stage === 'generate_tests' ? 'succeeded' : 'paused' }),
    planned: async () => ({ scenarios: [sc('a'), sc('b'), sc('c')], maxScenarios: 10, maxDerivedPerRoute: 3 }),
    runBatch: async (name, scenarios) => {
      batches.push(name + ':' + (await w.batch(reviewId, 20_000, { fail: Boolean(ends.batchFails) && name.startsWith('w2') })));
      // The gap to the next batch step (Workflow dispatch, a new BatchRunner): 3 s, the measured median.
      w.tick(3000);
      const derived: Record<string, Scenario[]> = scenarios.some((s) => s.id === 'a') ? { a: [sc('a-derived')] } : {};
      return { derived };
    },
    chooseDerived: (_planned, found) => Object.values(found).flat(),
    sureDerived: () => [],
    now: () => w.now(),
    maxParallelBatches: 1,
    releaseBrowsers: async () => void (await closeReviewSessions(w.deps, reviewId)),
  };
}

describe('browser sessions of a review', () => {
  it('[BROWSER-018] a session is reused between the waves of one review, never by another review of the repository', async () => {
    const w = world();
    const r = review(w, 'rev-a');
    const steps = runtime();
    expect((await runReviewSteps(steps, r)).status).toBe('succeeded');
    // The first wave's batch and the second wave's ran on the one session, one after the other.
    expect(r.batches.map((b) => b.replace(/:\d+:/, ':'))).toEqual(['w1:s1', 'w2:all:s1']);
    expect(w.acquired()).toBe(1);
    // Another review of the repository acquires its own session while one of the first review's is free.
    const other = world();
    await other.batch('rev-a', 1000);
    expect(other.slots.takeSession('rev-b', other.now())).toBeNull();
    expect(other.slots.takeSession('rev-a', other.now())).toBe('s1');
  });

  it('[BROWSER-018] when the browser work ends, every session the review acquired is closed, before the stages that need no browser', async () => {
    const w = world();
    const steps = runtime();
    expect((await runReviewSteps(steps, review(w, 'rev-a'))).status).toBe('succeeded');
    const release = steps.names.indexOf('browsers:release');
    expect(release).toBeGreaterThan(steps.names.findLastIndex((n) => n.startsWith('exec:')));
    expect(release).toBeLessThan(steps.names.indexOf('stage:compare'));
    expect(w.closed).toEqual(['s1']);
    expect(w.open.size).toBe(0);
    expect(w.slots.drainSessions('rev-a')).toEqual([]);
  });

  it('[BROWSER-018] a review that is cancelled, or fails in a stage, has closed its sessions, and its finish closes what was opened since', async () => {
    for (const status of ['stopped', 'failed'] as const) {
      const w = world();
      const steps = runtime();
      expect((await runReviewSteps(steps, review(w, 'rev-a', { compare: status }))).status).toBe(status);
      expect(w.open.size).toBe(0);
      // A later browser use of the review (a test candidate's self-check) opens a session; finish closes it.
      await w.batch('rev-a', 5000);
      expect(w.open.size).toBe(1);
      await finishReview(steps, { cleanup: async () => void (await closeReviewSessions(w.deps, 'rev-a')), check: async () => {} }, { warn: () => {} } as never);
      expect(w.open.size).toBe(0);
      expect(w.closed).toEqual(['s1', 's2']);
    }
  });

  it('[BROWSER-018] a review whose batch fails past its retries has its sessions closed by the Workflow-error path, held ones included', async () => {
    const w = world();
    await expect(runReviewSteps(runtime(), review(w, 'rev-a', { batchFails: true }))).rejects.toThrow('the batch failed');
    // The failing batch still held its session when its step ended.
    expect(w.open.size).toBe(1);
    expect(w.slots.drainSessions('rev-a')[0]!.freeAt).toBeNull();
    // RepoAgent.onWorkflowError closes the review's sessions with the same function.
    await closeReviewSessions(w.deps, 'rev-a');
    expect(w.open.size).toBe(0);
  });

  it('[BROWSER-019] no session outlives its last use by more than the safety keep-alive, and a stale one is not offered', () => {
    expect(BROWSER_KEEP_ALIVE_MS).toBeGreaterThanOrEqual(10_000);
    expect(BROWSER_KEEP_ALIVE_MS).toBeLessThanOrEqual(90_000);
    // Measured on the deployment: a freed session was taken by the next batch step at most 19 s later.
    expect(BROWSER_KEEP_ALIVE_MS * 0.8).toBeGreaterThan(19_000);
    const w = world();
    w.slots.registerSession('s1', 'rev-a', null, 0);
    w.slots.giveSession('s1', 0, 0);
    expect(w.slots.takeSession('rev-a', BROWSER_KEEP_ALIVE_MS * 0.8)).toBeNull();
    // Idle past the keep-alive, the service closed it then: it is recorded as ended at that time.
    expect(w.slots.takeSession('rev-a', BROWSER_KEEP_ALIVE_MS + 1)).toBeNull();
    expect(w.slots.drainSessions('rev-a')[0]!.endedAt).toBe(BROWSER_KEEP_ALIVE_MS);
  });

  it('[BROWSER-019] the adapter acquires every new session with the safety keep-alive', async () => {
    const asked: unknown[] = [];
    const provider = browserRunProvider({ fetch: async () => undefined } as never, {
      launch: (async () => {
        throw new Error('not used');
      }) as never,
      acquire: (async (_b: never, options: unknown) => (asked.push(options), { sessionId: 's1' })) as never,
      connect: (async () => {
        throw Object.assign(new Error('closed'), { status: 400 });
      }) as never,
      sessions: { take: async () => null, give: async () => {}, drop: async () => {} },
      keepAliveMs: BROWSER_KEEP_ALIVE_MS,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });
    await expect(provider.execute({ scenario: { steps: [] } } as never)).rejects.toThrow();
    expect(asked).toEqual([{ keep_alive: BROWSER_KEEP_ALIVE_MS }]);
    await provider.close();
  });
});

describe('browser time in the ledger', () => {
  it('[BUDGET-011] a closed session adds its wall time not metered by executions, so the browser entries equal the session time billed', async () => {
    const w = world();
    // Busy 90 s, then idle 30 s before the review's browser work ends.
    await w.batch('rev-a', 90_000);
    w.tick(30_000);
    const closed = await closeReviewSessions(w.deps, 'rev-a');
    expect(closed).toEqual({ closed: 1, wallMs: 120_000, idleMs: 30_000 });
    const [entry] = w.entries;
    expect(entry).toMatchObject({ category: 'browser', purpose: 'browser_session_idle', reviewId: 'rev-a', quantity: { unit: 'ms', amount: 30_000 }, latencyMs: 120_000 });
    // $0.09 an hour: the executions' 90 s and the session's 30 s add up to the 120 s billed.
    const executions = meterMicros(PRICE_TABLE, 'browser', 90_000);
    expect(executions + entry!.costMicros).toBe(meterMicros(PRICE_TABLE, 'browser', 120_000));
    expect(meterMicros(PRICE_TABLE, 'browser', 3_600_000)).toBe(90_000);
    expect(w.settled.get('rev-a:browser-session:s1')).toEqual([entry!.costMicros / 1_000_000]);
  });

  it('[BUDGET-011] a session the service closed already is metered until its keep-alive after its last use', async () => {
    const w = world();
    await w.batch('rev-a', 10_000);
    // The session closed on its own (its keep-alive passed); closing it finds nothing.
    w.open.clear();
    w.tick(10 * 60_000);
    const closed = await closeReviewSessions(w.deps, 'rev-a');
    expect(closed).toEqual({ closed: 0, wallMs: 10_000 + BROWSER_KEEP_ALIVE_MS, idleMs: BROWSER_KEEP_ALIVE_MS });
  });

  it('[BUDGET-012] a retried close adds no second entry and settles the same amount', async () => {
    const w = world();
    await w.batch('rev-a', 5000);
    w.tick(5000);
    // The step meters the session, then dies before the records are forgotten; its retry drains them again.
    const forget = w.deps.forget;
    w.deps.forget = async () => {};
    await closeReviewSessions(w.deps, 'rev-a');
    w.deps.forget = forget;
    await closeReviewSessions(w.deps, 'rev-a');
    expect(w.entries).toHaveLength(1);
    expect(new Set(w.settled.get('rev-a:browser-session:s1'))).toEqual(new Set([w.entries[0]!.costMicros / 1_000_000]));
    expect(w.slots.drainSessions('rev-a')).toEqual([]);
  });

  it('[BUDGET-012, BROWSER-016] a new session is reserved before its launch turn and acquisition; a budget that cannot cover it acquires nothing', async () => {
    const events: string[] = [];
    const make = (budget: boolean) =>
      browserRunProvider({ fetch: async () => undefined } as never, {
        launch: (async () => {
          throw new Error('not used');
        }) as never,
        acquire: (async () => (events.push('acquire'), { sessionId: 's1' })) as never,
        connect: (async () => {
          events.push('connect');
          throw Object.assign(new Error('closed'), { status: 400 });
        }) as never,
        sessions: {
          take: async () => null,
          give: async () => {},
          drop: async () => void events.push('drop'),
          launchTurn: async () => (events.push('turn'), 0),
          reserve: async () => {
            events.push('reserve');
            if (!budget) throw Object.assign(new Error('The review budget cannot cover a new browser'), { code: 'budget_exhausted' });
            return 'op-1';
          },
          opened: async (id, ticket) => void events.push('opened:' + id + ':' + ticket),
        },
        retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      });
    const covered = make(true);
    await expect(covered.execute({ scenario: { steps: [] } } as never)).rejects.toThrow();
    expect(events.slice(0, 5)).toEqual(['reserve', 'turn', 'acquire', 'opened:s1:op-1', 'connect']);
    await covered.close();
    events.length = 0;
    const refused = make(false);
    await expect(refused.execute({ scenario: { steps: [] } } as never)).rejects.toMatchObject({ code: 'budget_exhausted' });
    expect(events).toEqual(['reserve']);
    await refused.close();
    // The reservation covers the keep-alive and the longest measured browser work of a review; concurrency and the
    // launch interval are what they were.
    expect(SESSION_RESERVE_MS).toBeGreaterThanOrEqual(BROWSER_KEEP_ALIVE_MS + 143_000);
    expect(browserLimitOf({ BROWSER_ACCOUNT_LIMIT: '200' })).toBe(12);
    expect(launchIntervalOf({})).toBe(400);
  });
});
