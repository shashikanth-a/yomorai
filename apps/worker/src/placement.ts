/**
 * DEPLOYOPS-014: run the review work next to its data. A Durable Object, and a Workflow instance, is created in a
 * data centre near the first request for it unless a location hint says otherwise, and never moves afterwards:
 *   https://developers.cloudflare.com/durable-objects/reference/data-location/
 * Smart Placement moves only a Worker's fetch handler, never Durable Objects, Workflows or RPC methods:
 *   https://developers.cloudflare.com/workers/configuration/placement/
 * So the objects a review uses (its Workflow instance, its batch runners, and the repository's agent and the
 * installation's ledger when they are first created) are created with a hint for the region of the D1 database:
 * `YOMORAI_LOCATION_HINT` when set, otherwise the region of D1's primary: a query in a `first-primary` session
 * (https://developers.cloudflare.com/d1/best-practices/read-replication/) and the `served_by_region` it reports. Once
 * known it is kept for the isolate; while unknown (a replica answered, or D1 named no region) it is asked again after
 * `HINT_RETRY_MS`, so one unlucky answer does not leave every object the isolate creates without a hint.
 *
 * DEPLOYOPS-013: `probeHere` measures, from wherever it runs, the data centre it runs in (the `colo` of
 * https://cloudflare.com/cdn-cgi/trace, the documented way to see which data centre serves a request:
 * https://developers.cloudflare.com/speed/troubleshooting/slow-website/) and the round trip to D1 and R2.
 *
 * Nothing here imports the Cloudflare runtime, so it is tested on its own (placement.test.ts).
 */

/** The location hints Durable Objects and Workflow instances accept. */
export const LOCATION_HINTS = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me'] as const;
export type LocationHint = (typeof LOCATION_HINTS)[number];

/** D1's regions (`served_by_region`), each also a location hint. https://developers.cloudflare.com/d1/configuration/data-location/ */
const D1_REGIONS: ReadonlySet<string> = new Set(['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc']);

export interface ResolvedHint {
  hint: LocationHint | null;
  /** `variable`: YOMORAI_LOCATION_HINT; `database`: the region D1 served from; `none`: neither is known. */
  source: 'variable' | 'database' | 'none';
  /** Why the variable was not used, or why D1 gave no region. */
  problem: string | null;
}

/** The value of YOMORAI_LOCATION_HINT: a hint, empty (derive it from D1), or invalid (reported, never used). */
export function parseLocationHint(value: string | undefined): { hint: LocationHint | null; problem: string | null } {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '') return { hint: null, problem: null };
  if ((LOCATION_HINTS as readonly string[]).includes(v)) return { hint: v as LocationHint, problem: null };
  return { hint: null, problem: 'YOMORAI_LOCATION_HINT "' + v.slice(0, 20) + '" is not one of ' + LOCATION_HINTS.join(', ') };
}

/** The hint for a D1 region as `served_by_region` names it (`APAC`), when the primary served it. */
export function hintOfD1Region(region: string | undefined | null, servedByPrimary: boolean | undefined | null): LocationHint | null {
  if (servedByPrimary === false) return null;
  const r = (region ?? '').trim().toLowerCase();
  return D1_REGIONS.has(r) ? (r as LocationHint) : null;
}

/** The parts of D1's result metadata this module reads. https://developers.cloudflare.com/d1/worker-api/return-object/ */
export interface D1MetaLike {
  served_by_region?: string;
  served_by_colo?: string;
  served_by_primary?: boolean;
  timings?: { sql_duration_ms?: number };
}

export interface PlacementDb {
  prepare(sql: string): { all(): Promise<{ meta?: D1MetaLike | object }> };
  /** D1's Sessions API; `first-primary` sends the session's first query to the primary. Absent on look-alikes. */
  withSession?(constraint: 'first-primary'): { prepare(sql: string): { all(): Promise<{ meta?: D1MetaLike | object }> } };
}

export interface PlacementEnv {
  DB: PlacementDb;
  YOMORAI_LOCATION_HINT?: string;
}

/** How long an unknown region (a replica answered, or D1 named none) is kept before D1 is asked again. */
export const HINT_RETRY_MS = 30_000;

/**
 * Per isolate and database binding: the region of D1's primary. A region is kept; no region is kept only until
 * `retryAt`; a failed read is not kept at all.
 */
const derived = new WeakMap<object, { pending: Promise<LocationHint | null>; retryAt: number | null }>();

/** The query whose metadata names the primary's region: in a `first-primary` session where D1 offers one. */
const primaryQuery = (db: PlacementDb) => (typeof db.withSession === 'function' ? db.withSession('first-primary') : db).prepare('SELECT 1').all();

/** The location hint for objects created now (DEPLOYOPS-014). Never throws: without a hint, objects are placed as before. */
export async function locationHintOf(env: PlacementEnv, now: () => number = Date.now): Promise<ResolvedHint> {
  const configured = parseLocationHint(env.YOMORAI_LOCATION_HINT);
  if (configured.hint) return { hint: configured.hint, source: 'variable', problem: null };
  let entry = derived.get(env.DB);
  if (entry && entry.retryAt !== null && now() >= entry.retryAt) entry = undefined;
  if (!entry) {
    const fresh: { pending: Promise<LocationHint | null>; retryAt: number | null } = { pending: Promise.resolve(null), retryAt: null };
    fresh.pending = primaryQuery(env.DB).then((r) => {
      const meta = (r.meta ?? {}) as D1MetaLike;
      const hint = hintOfD1Region(meta.served_by_region, meta.served_by_primary);
      if (!hint) fresh.retryAt = now() + HINT_RETRY_MS;
      return hint;
    });
    entry = fresh;
    derived.set(env.DB, fresh);
    fresh.pending.catch(() => {
      if (derived.get(env.DB) === fresh) derived.delete(env.DB);
    });
  }
  const hint = await entry.pending.catch(() => null);
  if (hint) return { hint, source: 'database', problem: configured.problem };
  return { hint: null, source: 'none', problem: configured.problem ?? 'D1 did not report the region it served from' };
}

/** Options for `namespace.get(id, options)` and `getAgentByName(namespace, name, options)`. */
export async function stubOptions(env: PlacementEnv, now?: () => number): Promise<{ locationHint?: LocationHint }> {
  const { hint } = await locationHintOf(env, now);
  return hint ? { locationHint: hint } : {};
}

interface NamespaceLike<Stub> {
  idFromName(name: string): unknown;
  get(id: never, options?: { locationHint?: LocationHint }): Stub;
}

/** The stub of the object `name`, created (if it is new) with the deployment's location hint. */
export async function placedStub<Stub>(env: PlacementEnv, namespace: NamespaceLike<Stub>, name: string): Promise<Stub> {
  return namespace.get(namespace.idFromName(name) as never, await stubOptions(env));
}

/** A Workflow binding whose new instances are created with the deployment's location hint (`create`, `createBatch`). */
export interface WorkflowLike {
  create(options?: { locationHint?: LocationHint } & Record<string, unknown>): Promise<unknown>;
  createBatch?(batch: ({ locationHint?: LocationHint } & Record<string, unknown>)[]): Promise<unknown>;
  get(id: string): Promise<unknown>;
}

export function placedWorkflow<W extends WorkflowLike>(binding: W, env: PlacementEnv): W {
  const hinted = async <O extends Record<string, unknown>>(options: O | undefined): Promise<O> => {
    const extra = await stubOptions(env);
    // A hint the caller gave wins.
    return { ...extra, ...(options ?? ({} as O)) };
  };
  return {
    create: async (options?: Record<string, unknown>) => binding.create(await hinted(options)),
    createBatch: async (batch: Record<string, unknown>[]) => binding.createBatch!(await Promise.all(batch.map((o) => hinted(o)))),
    get: (id: string) => binding.get(id),
  } as unknown as W;
}

/**
 * The environment with some bindings replaced, for a Durable Object's base class (`RepoAgent`'s Workflow bindings).
 * Every own property of `env` is carried over with its descriptor (enumerable or not, getters kept as getters) on
 * the same prototype, so lookups by name and the Agents SDK's scans of `Object.entries(this.env)` see every binding
 * the original has; a replaced binding keeps the original's enumerability.
 */
export function withBindings<E extends object>(env: E, replaced: Partial<E>): E {
  const copy = Object.create(Object.getPrototypeOf(env) as object | null, Object.getOwnPropertyDescriptors(env)) as E;
  for (const [key, value] of Object.entries(replaced)) {
    if (value === undefined) continue;
    const enumerable = Object.getOwnPropertyDescriptor(env, key)?.enumerable ?? true;
    Object.defineProperty(copy, key, { value, enumerable, configurable: true, writable: true });
  }
  return copy;
}

/* DEPLOYOPS-013: where this code runs, and how far D1 and R2 are from it. */

export interface PlacementBucket {
  head(key: string): Promise<unknown>;
}

export interface ProbeDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  db: PlacementDb;
  bucket: PlacementBucket;
  now: () => number;
}

export interface RoundTrip {
  /** Fastest and slowest of the timed calls, in milliseconds. */
  minMs: number | null;
  maxMs: number | null;
  error: string | null;
}

export interface ProbeReport {
  /** IATA code of the data centre the code ran in, from the trace endpoint; null when it could not be read. */
  colo: string | null;
  database: RoundTrip & { region: string | null; colo: string | null; primary: boolean | null; sqlMs: number | null };
  evidence: RoundTrip;
}

export const TRACE_URL = 'https://cloudflare.com/cdn-cgi/trace';
/** Round trips timed per store; the first may include opening the connection, so the fastest is the one to read. */
export const PROBE_ROUNDS = 3;
/** The key the R2 probe asks for; it never exists, so `head` returns null and nothing is read or written. */
export const PROBE_KEY = 'placement-probe/none';

/** The `colo` line of a trace response, only if it is an IATA-like code (nothing else of the response is kept). */
export function coloOfTrace(text: string): string | null {
  const m = /^colo=([A-Za-z0-9-]{2,8})$/m.exec(text);
  return m ? m[1]!.toUpperCase() : null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : 'failed');

async function timedRounds<T>(deps: Pick<ProbeDeps, 'now'>, call: () => Promise<T>): Promise<RoundTrip & { last: T | null }> {
  const times: number[] = [];
  let last: T | null = null;
  try {
    for (let i = 0; i < PROBE_ROUNDS; i++) {
      const t0 = deps.now();
      last = await call();
      times.push(deps.now() - t0);
    }
  } catch (e) {
    return { minMs: times.length ? Math.min(...times) : null, maxMs: times.length ? Math.max(...times) : null, error: message(e), last };
  }
  return { minMs: Math.min(...times), maxMs: Math.max(...times), error: null, last };
}

/** Where this code runs and its round trips to D1 and R2 (DEPLOYOPS-013). Reads no data and writes nothing. */
export async function probeHere(deps: ProbeDeps): Promise<ProbeReport> {
  const colo = await deps
    .fetch(TRACE_URL, { headers: { accept: 'text/plain' } })
    .then(async (r) => (r.ok ? coloOfTrace(await r.text()) : null))
    .catch(() => null);
  const db = await timedRounds(deps, () => deps.db.prepare('SELECT 1').all());
  const meta = (db.last?.meta ?? {}) as D1MetaLike;
  const evidence = await timedRounds(deps, () => deps.bucket.head(PROBE_KEY));
  return {
    colo,
    database: {
      minMs: db.minMs,
      maxMs: db.maxMs,
      error: db.error,
      region: typeof meta.served_by_region === 'string' ? meta.served_by_region : null,
      colo: typeof meta.served_by_colo === 'string' ? meta.served_by_colo : null,
      primary: typeof meta.served_by_primary === 'boolean' ? meta.served_by_primary : null,
      sqlMs: typeof meta.timings?.sql_duration_ms === 'number' ? meta.timings.sql_duration_ms : null,
    },
    evidence: { minMs: evidence.minMs, maxMs: evidence.maxMs, error: evidence.error },
  };
}

/**
 * The name of the batch runner the check probes: one per hint, created with that hint and reused by every later
 * check, so repeated checks address the same object instead of leaving a new one behind each time.
 */
export const probeRunnerName = (hint: LocationHint | null): string => 'placement-probe:' + (hint ?? 'none');

/** One component of the report: what ran where. */
export interface ComponentReport {
  name: string;
  /**
   * How the object or instance was reached: `new` (created with the hint in effect: a probe Workflow instance per
   * check, the probe batch runner once per hint), `existing` (placed when it was first created), `request`.
   */
  instance: 'new' | 'existing' | 'request';
  probe: ProbeReport | null;
  error: string | null;
}

/**
 * Above this round trip to D1 a component is reported as far from its data: D1 executes a trivial query in well
 * under a millisecond and a round trip within one region takes a few, while the live review that motivated this
 * check measured 230 to 270 ms per call from its Workflow steps.
 */
export const FAR_MS = 50;

export interface PlacementReport {
  ok: boolean;
  locationHint: ResolvedHint;
  components: ComponentReport[];
  /** Plain-language findings: a component far from D1, a hint that differs from D1's region. */
  notes: string[];
}

/** The report from the components' probes. `ok` is false when a probe failed or a component is far from D1. */
export function placementReport(locationHint: ResolvedHint, components: ComponentReport[]): PlacementReport {
  const notes: string[] = [];
  if (locationHint.problem) notes.push(locationHint.problem + '.');
  if (locationHint.source === 'none') notes.push('No location hint: new objects are created near the request that first reaches them.');
  let ok = true;
  for (const c of components) {
    if (c.error || !c.probe) {
      ok = false;
      notes.push(c.name + ': ' + (c.error ?? 'no probe result') + '.');
      continue;
    }
    const region = c.probe.database.region;
    const hintOfRegion = hintOfD1Region(region, c.probe.database.primary);
    if (locationHint.hint && hintOfRegion && locationHint.source === 'variable' && !locationHint.hint.startsWith(hintOfRegion))
      notes.push('YOMORAI_LOCATION_HINT is ' + locationHint.hint + ' but D1 serves from ' + region + '.');
    const d1 = c.probe.database.minMs;
    if (c.probe.database.error || c.probe.evidence.error) {
      ok = false;
      notes.push(c.name + ': ' + (c.probe.database.error ?? c.probe.evidence.error) + '.');
    } else if (d1 !== null && d1 > FAR_MS) {
      ok = false;
      notes.push(
        c.name +
          ' runs in ' +
          (c.probe.colo ?? 'an unknown data centre') +
          ', ' +
          d1 +
          ' ms from D1 (' +
          (region ?? 'unknown region') +
          ')' +
          (c.instance === 'existing' ? '; an existing object does not move (see docs/self-hosting.md, Placement).' : '.'),
      );
    }
  }
  return { ok, locationHint, components, notes: [...new Set(notes)] };
}

/** A probe Workflow instance's status, as `instance.status()` gives it. */
export interface ProbeInstanceStatus {
  status: string;
  output?: unknown;
  error?: { message?: string } | undefined;
}

/** How long the check waits for the probe Workflow's step, and how often it asks. */
export const WORKFLOW_WAIT_MS = 30_000;
export const WORKFLOW_POLL_MS = 500;

/** The probe Workflow's report once it has finished; an error when it failed or did not finish in time. */
export async function awaitProbeWorkflow(
  status: () => Promise<ProbeInstanceStatus>,
  deps: { now: () => number; sleep: (ms: number) => Promise<void>; waitMs?: number; pollMs?: number },
): Promise<{ probe: ProbeReport | null; error: string | null }> {
  const until = deps.now() + (deps.waitMs ?? WORKFLOW_WAIT_MS);
  for (;;) {
    const s = await status().catch((e: unknown) => ({ status: 'unknown', error: { message: message(e) } }) as ProbeInstanceStatus);
    if (s.status === 'complete') return isProbeReport(s.output) ? { probe: s.output, error: null } : { probe: null, error: 'the probe step returned no report' };
    if (s.status === 'errored' || s.status === 'terminated') return { probe: null, error: 'the probe Workflow ' + s.status + (s.error?.message ? ': ' + s.error.message.slice(0, 200) : '') };
    if (deps.now() >= until) return { probe: null, error: 'the probe Workflow did not finish within ' + Math.round((deps.waitMs ?? WORKFLOW_WAIT_MS) / 1000) + ' s (status ' + s.status + ')' };
    await deps.sleep(deps.pollMs ?? WORKFLOW_POLL_MS);
  }
}

export function isProbeReport(v: unknown): v is ProbeReport {
  const o = v as ProbeReport | null;
  return Boolean(o && typeof o === 'object' && 'colo' in o && o.database && typeof o.database === 'object' && o.evidence && typeof o.evidence === 'object');
}

/** What the repository's agent reports (`RepoAgent.placementProbe`): itself, its installation's ledger, and the probe Workflow it started. */
export interface AgentPlacement {
  agent: ProbeReport;
  ledger: ProbeReport | null;
  ledgerError: string | null;
  /** The probe Workflow instance the agent created, as it creates review Workflows; null when it could not. */
  workflow: string | null;
  workflowError: string | null;
}

export interface PlacementCheckDeps {
  hint(): Promise<ResolvedHint>;
  /** The Worker's fetch handler, here. */
  here(): Promise<ProbeReport>;
  /** The batch runner `probeRunnerName(hint)`, created with `hint` the first time and reused after. */
  batchRunner(hint: LocationHint | null): Promise<ProbeReport>;
  /** Start a probe Workflow instance from the Worker, with the hint; its id. */
  startWorkflow(): Promise<string>;
  /** The status of a probe Workflow instance. */
  workflowStatus(id: string): Promise<ProbeInstanceStatus>;
  /** Delete a probe Workflow instance once its result has been read (otherwise its retention of a day ends it). */
  deleteWorkflow(id: string): Promise<void>;
  /** Whether the repository has reviews, so its agent exists (the check never creates one). */
  repositoryKnown(repository: string): Promise<boolean>;
  /** The repository's agent's own probe. */
  agent(repository: string): Promise<AgentPlacement>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const component = async (name: string, instance: ComponentReport['instance'], run: () => Promise<ProbeReport>): Promise<ComponentReport> => {
  try {
    return { name, instance, probe: await run(), error: null };
  } catch (e) {
    return { name, instance, probe: null, error: message(e) };
  }
};

/** A repository's full name as GitHub allows it (`.` and `..` are not names); anything else is refused before an object is addressed. */
export const REPOSITORY_NAME = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

/**
 * DEPLOYOPS-013: where the Worker, a Workflow step, and each Durable Object class run, with their round trips to D1
 * and R2. With a repository, its existing agent and ledger are probed and the Workflow is started by the agent, as
 * review Workflows are; without one, the Workflow is started by the Worker. The answer carries no ids, names or secrets.
 */
export async function placementCheck(deps: PlacementCheckDeps, repository: string | null): Promise<{ status: number; body: PlacementReport | { code: string; message: string; retryable: false } }> {
  if (repository !== null && !REPOSITORY_NAME.test(repository)) return { status: 400, body: { code: 'invalid_input', message: 'repository must be owner/name.', retryable: false } };
  if (repository !== null && !(await deps.repositoryKnown(repository).catch(() => false)))
    return { status: 404, body: { code: 'not_found', message: 'That repository has no reviews on this deployment.', retryable: false } };
  const hint = await deps.hint();
  const components: ComponentReport[] = [await component('Worker (fetch handler)', 'request', () => deps.here())];
  let workflowId: string | null = null;
  let workflowError: string | null = null;
  if (repository !== null) {
    try {
      const a = await deps.agent(repository);
      components.push({ name: 'RepoAgent', instance: 'existing', probe: a.agent, error: null });
      components.push({ name: 'LedgerObject', instance: 'existing', probe: a.ledger, error: a.ledger ? null : (a.ledgerError ?? 'no ledger') });
      workflowId = a.workflow;
      workflowError = a.workflow ? null : (a.workflowError ?? 'the agent started no probe Workflow');
    } catch (e) {
      components.push({ name: 'RepoAgent', instance: 'existing', probe: null, error: message(e) });
      workflowError = 'the agent could not be reached';
    }
  } else {
    try {
      workflowId = await deps.startWorkflow();
    } catch (e) {
      workflowError = message(e);
    }
  }
  components.push(await component('BatchRunner', 'new', () => deps.batchRunner(hint.hint)));
  const name = 'Workflow step' + (repository !== null ? ' (started by the agent)' : ' (started by the Worker)');
  if (workflowId) {
    const w = await awaitProbeWorkflow(() => deps.workflowStatus(workflowId), deps);
    // Each check leaves no probe instance behind; one that cannot be deleted yet ends with its retention.
    await deps.deleteWorkflow(workflowId).catch(() => undefined);
    components.push({ name, instance: 'new', probe: w.probe, error: w.error });
  } else components.push({ name, instance: 'new', probe: null, error: workflowError });
  return { status: 200, body: placementReport(hint, components) };
}
