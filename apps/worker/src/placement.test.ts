import { describe, expect, it } from 'vitest';
import {
  awaitProbeWorkflow,
  coloOfTrace,
  FAR_MS,
  HINT_RETRY_MS,
  hintOfD1Region,
  locationHintOf,
  parseLocationHint,
  placedStub,
  placedWorkflow,
  placementCheck,
  PROBE_KEY,
  PROBE_ROUNDS,
  probeHere,
  probeRunnerName,
  stubOptions,
  TRACE_URL,
  type PlacementCheckDeps,
  type PlacementDb,
  type ProbeReport,
} from './placement.ts';

/** A D1 look-alike whose results carry the metadata D1 returns, counting the queries it answers. */
function fakeDb(meta: Record<string, unknown> | (() => Record<string, unknown>), opts: { fail?: number } = {}) {
  let calls = 0;
  let failures = opts.fail ?? 0;
  const db: PlacementDb & { calls: () => number } = {
    prepare: (sql: string) => ({
      all: async () => {
        expect(sql).toBe('SELECT 1');
        calls++;
        if (failures > 0) {
          failures--;
          throw new Error('D1_ERROR: network connection lost');
        }
        return { results: [{ 1: 1 }], meta: typeof meta === 'function' ? meta() : meta };
      },
    }),
    calls: () => calls,
  };
  return db;
}

const APAC = { served_by_region: 'APAC', served_by_colo: 'SIN', served_by_primary: true, timings: { sql_duration_ms: 0.12 } };

describe('location hint (DEPLOYOPS-014)', () => {
  it('[DEPLOYOPS-014] YOMORAI_LOCATION_HINT accepts the documented hints in any case and reports anything else without using it', () => {
    expect(parseLocationHint('apac')).toEqual({ hint: 'apac', problem: null });
    expect(parseLocationHint(' WEUR ')).toEqual({ hint: 'weur', problem: null });
    expect(parseLocationHint('apac-se').hint).toBe('apac-se');
    expect(parseLocationHint('')).toEqual({ hint: null, problem: null });
    expect(parseLocationHint(undefined)).toEqual({ hint: null, problem: null });
    const bad = parseLocationHint('asia-south1');
    expect(bad.hint).toBeNull();
    expect(bad.problem).toContain('is not one of');
  });

  it("[DEPLOYOPS-014] D1's region becomes the hint only when the primary served the query", () => {
    expect(hintOfD1Region('APAC', true)).toBe('apac');
    expect(hintOfD1Region('ENAM', undefined)).toBe('enam');
    expect(hintOfD1Region('OC', true)).toBe('oc');
    // A read replica says nothing about where writes go.
    expect(hintOfD1Region('WEUR', false)).toBeNull();
    expect(hintOfD1Region(undefined, true)).toBeNull();
    expect(hintOfD1Region('XYZ', true)).toBeNull();
  });

  it('[DEPLOYOPS-014] the variable wins and costs no query; otherwise the region D1 serves from is read once per isolate', async () => {
    const db = fakeDb(APAC);
    expect(await locationHintOf({ DB: db, YOMORAI_LOCATION_HINT: 'weur' })).toEqual({ hint: 'weur', source: 'variable', problem: null });
    expect(db.calls()).toBe(0);
    expect(await locationHintOf({ DB: db })).toEqual({ hint: 'apac', source: 'database', problem: null });
    expect(await locationHintOf({ DB: db, YOMORAI_LOCATION_HINT: '' })).toMatchObject({ hint: 'apac', source: 'database' });
    expect(await stubOptions({ DB: db })).toEqual({ locationHint: 'apac' });
    expect(db.calls()).toBe(1);
    // An invalid variable is reported and D1's region used instead.
    const r = await locationHintOf({ DB: db, YOMORAI_LOCATION_HINT: 'nowhere' });
    expect(r).toMatchObject({ hint: 'apac', source: 'database' });
    expect(r.problem).toContain('nowhere');
  });

  it('[DEPLOYOPS-014] a failed D1 read places objects as before (no hint) and is tried again on the next call', async () => {
    const db = fakeDb(APAC, { fail: 1 });
    expect(await locationHintOf({ DB: db })).toMatchObject({ hint: null, source: 'none' });
    expect(await stubOptions({ DB: db })).toEqual({ locationHint: 'apac' });
    expect(db.calls()).toBe(2);
    const unknown = fakeDb({});
    expect(await stubOptions({ DB: unknown })).toEqual({});
  });

  it("[DEPLOYOPS-014] a replica's answer is not kept for the isolate: D1 is asked again after a short wait, and the primary's region is then kept", async () => {
    let answer: Record<string, unknown> = { served_by_region: 'WEUR', served_by_primary: false };
    const db = fakeDb(() => answer);
    let t = 0;
    const now = () => t;
    expect(await locationHintOf({ DB: db }, now)).toMatchObject({ hint: null, source: 'none' });
    answer = APAC;
    t = HINT_RETRY_MS - 1;
    // Within the wait, no query per object created.
    expect(await stubOptions({ DB: db }, now)).toEqual({});
    expect(db.calls()).toBe(1);
    t = HINT_RETRY_MS;
    expect(await stubOptions({ DB: db }, now)).toEqual({ locationHint: 'apac' });
    t = 10 * HINT_RETRY_MS;
    expect(await stubOptions({ DB: db }, now)).toEqual({ locationHint: 'apac' });
    expect(db.calls()).toBe(2);
  });

  it('[DEPLOYOPS-014] where D1 offers sessions, the region is read in a session whose first query goes to the primary', async () => {
    const constraints: string[] = [];
    const db: PlacementDb = {
      prepare: () => ({
        all: async () => {
          throw new Error('outside a session');
        },
      }),
      withSession: (constraint) => (constraints.push(constraint), fakeDb(APAC)),
    };
    expect(await locationHintOf({ DB: db })).toEqual({ hint: 'apac', source: 'database', problem: null });
    expect(constraints).toEqual(['first-primary']);
  });

  it('[DEPLOYOPS-014] Durable Object stubs are addressed by name and created with the hint', async () => {
    const seen: unknown[] = [];
    const namespace = {
      idFromName: (name: string) => 'id:' + name,
      get: (id: never, options?: { locationHint?: string }) => {
        seen.push([id, options]);
        return { stub: id };
      },
    };
    expect(await placedStub({ DB: fakeDb(APAC) }, namespace, 'rev_1:w1:0')).toEqual({ stub: 'id:rev_1:w1:0' });
    expect(await placedStub({ DB: fakeDb({}) }, namespace, 'inst')).toEqual({ stub: 'id:inst' });
    expect(seen).toEqual([
      ['id:rev_1:w1:0', { locationHint: 'apac' }],
      ['id:inst', {}],
    ]);
  });

  it('[DEPLOYOPS-014] Workflow instances are created with the hint, keeping every option of the caller; a hint the caller gives wins', async () => {
    const created: unknown[] = [];
    const binding = {
      create: async (o?: Record<string, unknown>) => (created.push(o), { id: String(o?.id) }),
      createBatch: async (b: Record<string, unknown>[]) => (created.push(b), b.map((o) => ({ id: String(o.id) }))),
      get: async (id: string) => ({ id }),
    };
    const placed = placedWorkflow(binding, { DB: fakeDb(APAC) });
    // What the Agents SDK checks before it uses a binding (`runWorkflow`).
    expect('create' in placed && 'get' in placed).toBe(true);
    await placed.create({ id: 'rev_1', params: { reviewId: 'rev_1' }, retention: { successRetention: '1 day' } });
    await placed.create({ id: 'rev_2', locationHint: 'weur' });
    await placed.createBatch!([{ id: 'a' }, { id: 'b' }]);
    expect(await placed.get('rev_1')).toEqual({ id: 'rev_1' });
    expect(created).toEqual([
      { locationHint: 'apac', id: 'rev_1', params: { reviewId: 'rev_1' }, retention: { successRetention: '1 day' } },
      { locationHint: 'weur', id: 'rev_2' },
      [
        { locationHint: 'apac', id: 'a' },
        { locationHint: 'apac', id: 'b' },
      ],
    ]);
  });
});

/** A clock that advances by the given steps, one per reading. */
const steppingClock = (steps: number[]) => {
  let t = 1_000;
  let i = 0;
  return () => (t += steps[i++ % steps.length]!);
};

const trace = 'fl=12f\nh=cloudflare.com\nip=203.0.113.9\nts=1796387475.1\nvisit_scheme=https\nuag=\ncolo=SIN\nsliver=none\nhttp=http/1.1\nloc=SG\ntls=TLSv1.3\n';

describe('placement probe (DEPLOYOPS-013)', () => {
  it('[DEPLOYOPS-013] only the data centre code is taken from the trace response', () => {
    expect(coloOfTrace(trace)).toBe('SIN');
    expect(coloOfTrace('ip=1.2.3.4\nloc=US\n')).toBeNull();
    expect(coloOfTrace('colo=<script>\n')).toBeNull();
  });

  it('[DEPLOYOPS-013] reports its data centre and timed round trips to D1 and R2, reading nothing but D1 metadata and an absent key', async () => {
    const heads: string[] = [];
    const urls: string[] = [];
    const db = fakeDb(APAC);
    // Each round trip reads the clock twice: before (step 0) and after (the elapsed step).
    const now = steppingClock([0, 240, 0, 231, 0, 236, 0, 9, 0, 3, 0, 4]);
    const r = await probeHere({
      fetch: async (url) => (urls.push(url), new Response(trace)),
      db,
      bucket: { head: async (key) => (heads.push(key), null) },
      now,
    });
    expect(urls).toEqual([TRACE_URL]);
    expect(db.calls()).toBe(PROBE_ROUNDS);
    expect(heads).toEqual(Array(PROBE_ROUNDS).fill(PROBE_KEY));
    expect(r).toEqual({
      colo: 'SIN',
      database: { minMs: 231, maxMs: 240, error: null, region: 'APAC', colo: 'SIN', primary: true, sqlMs: 0.12 },
      evidence: { minMs: 3, maxMs: 9, error: null },
    });
    // Nothing of the trace but the colo: not the egress address.
    expect(JSON.stringify(r)).not.toContain('203.0.113.9');
  });

  it('[DEPLOYOPS-013] a failed store or trace is reported as such, never as a measurement', async () => {
    const r = await probeHere({
      fetch: async () => {
        throw new Error('network');
      },
      db: fakeDb(APAC, { fail: 5 }),
      bucket: {
        head: async () => {
          throw new Error('R2 unavailable\nstack');
        },
      },
      now: () => 0,
    });
    expect(r.colo).toBeNull();
    expect(r.database).toMatchObject({ minMs: null, error: 'D1_ERROR: network connection lost', region: null });
    expect(r.evidence).toEqual({ minMs: null, maxMs: null, error: 'R2 unavailable' });
  });

  it('[DEPLOYOPS-013] waiting for the probe Workflow: its report when complete; an error when it fails or does not finish in time', async () => {
    const report: ProbeReport = { colo: 'SIN', database: { minMs: 2, maxMs: 3, error: null, region: 'APAC', colo: 'SIN', primary: true, sqlMs: 0.1 }, evidence: { minMs: 4, maxMs: 5, error: null } };
    let t = 0;
    const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
    const states = [{ status: 'queued' }, { status: 'running' }, { status: 'complete', output: report }];
    expect(await awaitProbeWorkflow(async () => states.shift()!, clock)).toEqual({ probe: report, error: null });
    expect((await awaitProbeWorkflow(async () => ({ status: 'errored', error: { message: 'boom' } }), clock)).error).toBe('the probe Workflow errored: boom');
    t = 0;
    const slow = await awaitProbeWorkflow(async () => ({ status: 'queued' }), { ...clock, waitMs: 2_000, pollMs: 500 });
    expect(slow).toEqual({ probe: null, error: 'the probe Workflow did not finish within 2 s (status queued)' });
    expect((await awaitProbeWorkflow(async () => ({ status: 'complete', output: { nope: 1 } }), clock)).error).toBe('the probe step returned no report');
  });

  const near = (colo: string, ms = 3): ProbeReport => ({
    colo,
    database: { minMs: ms, maxMs: ms + 2, error: null, region: 'APAC', colo: 'SIN', primary: true, sqlMs: 0.1 },
    evidence: { minMs: ms + 1, maxMs: ms + 4, error: null },
  });

  function deps(over: Partial<PlacementCheckDeps> = {}) {
    const calls: string[] = [];
    let t = 0;
    const d: PlacementCheckDeps = {
      hint: async () => ({ hint: 'apac', source: 'database', problem: null }),
      here: async () => near('SIN'),
      batchRunner: async (hint) => (calls.push('runner ' + probeRunnerName(hint)), near('SIN')),
      startWorkflow: async () => (calls.push('startWorkflow'), 'placement-abc-123'),
      workflowStatus: async (id) => (calls.push('status ' + id), { status: 'complete', output: near('SIN') }),
      deleteWorkflow: async (id) => void calls.push('delete ' + id),
      repositoryKnown: async (name) => (calls.push('known ' + name), name === 'acme/shop'),
      agent: async () => (calls.push('agent'), { agent: near('IAD', 232), ledger: near('IAD', 228), ledgerError: null, workflow: 'placement-def-456', workflowError: null }),
      now: () => t,
      sleep: async (ms) => void (t += ms),
      ...over,
    };
    return { d, calls };
  }

  it('[DEPLOYOPS-013] without a repository: the Worker, a new batch runner and a Workflow step started by the Worker, all near D1', async () => {
    const { d, calls } = deps();
    const r = await placementCheck(d, null);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, locationHint: { hint: 'apac', source: 'database' }, notes: [] });
    const body = r.body as { components: { name: string; instance: string; probe: ProbeReport | null }[] };
    expect(body.components.map((c) => [c.name, c.instance, c.probe?.colo])).toEqual([
      ['Worker (fetch handler)', 'request', 'SIN'],
      ['BatchRunner', 'new', 'SIN'],
      ['Workflow step (started by the Worker)', 'new', 'SIN'],
    ]);
    expect(calls).toEqual(['startWorkflow', 'runner placement-probe:apac', 'status placement-abc-123', 'delete placement-abc-123']);
    // No instance ids in the answer.
    expect(JSON.stringify(r.body)).not.toContain('placement-abc');
  });

  it('[DEPLOYOPS-013] with a repository: its existing agent and ledger, and a Workflow the agent started; one far from D1 fails the check and says it does not move', async () => {
    const { d, calls } = deps();
    const r = await placementCheck(d, 'acme/shop');
    const body = r.body as { ok: boolean; components: { name: string; instance: string; probe: ProbeReport | null }[]; notes: string[] };
    expect(body.ok).toBe(false);
    expect(body.components.map((c) => [c.name, c.instance, c.probe?.colo])).toEqual([
      ['Worker (fetch handler)', 'request', 'SIN'],
      ['RepoAgent', 'existing', 'IAD'],
      ['LedgerObject', 'existing', 'IAD'],
      ['BatchRunner', 'new', 'SIN'],
      ['Workflow step (started by the agent)', 'new', 'SIN'],
    ]);
    expect(body.notes).toEqual([
      'RepoAgent runs in IAD, 232 ms from D1 (APAC); an existing object does not move (see docs/self-hosting.md, Placement).',
      'LedgerObject runs in IAD, 228 ms from D1 (APAC); an existing object does not move (see docs/self-hosting.md, Placement).',
    ]);
    expect(calls).toEqual(['known acme/shop', 'agent', 'runner placement-probe:apac', 'status placement-def-456', 'delete placement-def-456']);
    expect(232).toBeGreaterThan(FAR_MS);
    const text = JSON.stringify(r.body);
    expect(text).not.toContain('acme');
    expect(text).not.toContain('placement-def');
  });

  it('[DEPLOYOPS-013] repeated checks leave nothing behind: one probe batch runner per hint, reused, and each probe Workflow instance deleted once read', async () => {
    let n = 0;
    const { d, calls } = deps({ startWorkflow: async () => (calls.push('startWorkflow'), 'placement-' + ++n) });
    await placementCheck(d, null);
    await placementCheck(d, null);
    expect(calls.filter((c) => c.startsWith('runner') || c.startsWith('delete'))).toEqual(['runner placement-probe:apac', 'delete placement-1', 'runner placement-probe:apac', 'delete placement-2']);
    expect(probeRunnerName('weur')).toBe('placement-probe:weur');
    expect(probeRunnerName(null)).toBe('placement-probe:none');
    // An instance that cannot be deleted yet does not change the answer; its retention ends it.
    const failing = deps({
      deleteWorkflow: async () => {
        throw new Error('instance is running');
      },
    });
    expect((await placementCheck(failing.d, null)).body).toMatchObject({ ok: true, notes: [] });
  });

  it('[DEPLOYOPS-013] a malformed or unknown repository addresses no object (no agent is created by the check)', async () => {
    const { d, calls } = deps();
    expect((await placementCheck(d, '../x')).status).toBe(400);
    expect((await placementCheck(d, 'acme/other')).status).toBe(404);
    expect(calls).toEqual(['known acme/other']);
  });

  it('[DEPLOYOPS-013] a missing probe Workflow binding or a failing component is reported, and the check is not ok', async () => {
    const { d } = deps({
      startWorkflow: async () => {
        throw new Error('this deployment has no PLACEMENT_PROBE Workflow binding');
      },
      batchRunner: async () => {
        throw new Error('this deployment has no BATCH_RUNNER binding');
      },
      hint: async () => ({ hint: null, source: 'none', problem: 'D1 did not report the region it served from' }),
    });
    const r = await placementCheck(d, null);
    const body = r.body as { ok: boolean; notes: string[] };
    expect(body.ok).toBe(false);
    expect(body.notes).toEqual([
      'D1 did not report the region it served from.',
      'No location hint: new objects are created near the request that first reaches them.',
      'BatchRunner: this deployment has no BATCH_RUNNER binding.',
      'Workflow step (started by the Worker): this deployment has no PLACEMENT_PROBE Workflow binding.',
    ]);
  });

  it('[DEPLOYOPS-013] a hint set by hand that differs from the region D1 serves from is pointed out', async () => {
    const { d } = deps({ hint: async () => ({ hint: 'enam', source: 'variable', problem: null }) });
    const body = (await placementCheck(d, null)).body as { notes: string[] };
    expect(body.notes).toEqual(['YOMORAI_LOCATION_HINT is enam but D1 serves from APAC.']);
  });
});
