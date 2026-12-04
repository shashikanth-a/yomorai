/**
 * Placement on Cloudflare (DEPLOYOPS-013, DEPLOYOPS-014) against what the platform and the deployment tooling use:
 * the location hints the Workers runtime types declare, the Worker template and the configuration `deploy-config`
 * generates from it, and the D1 adapter's results. The hints taking effect, and the colo the probe reads, exist only
 * on Cloudflare: `GET /healthz/placement` on a deployment checks those.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import { deployConfigDrift, generateDeployConfig } from '../../apps/cli/src/deploy-config.ts';
import { parseJsonc } from '../../apps/cli/src/worker-config.ts';
import { LOCATION_HINTS, locationHintOf, placedStub, placedWorkflow, withBindings } from '../../apps/worker/src/placement.ts';

const worker = (path: string) => readFileSync(new URL('../../apps/worker/' + path, import.meta.url), 'utf8');
const template = worker('wrangler.jsonc');

/** The members of a string-literal union type in the Workers runtime types. */
function unionOf(name: string): string[] {
  const require = createRequire(new URL('../../apps/worker/package.json', import.meta.url));
  const types = readFileSync(require.resolve('@cloudflare/workers-types/index.d.ts'), 'utf8');
  const body = new RegExp('type ' + name + ' =([^;]+);').exec(types)?.[1];
  if (!body) throw new Error(name + ' not found in @cloudflare/workers-types');
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

/** A D1 binding look-alike that answers as D1 does on Cloudflare, with the region and primary in `meta`. */
function d1(meta: Record<string, unknown>): D1DatabaseLike & { queries: string[] } {
  const queries: string[] = [];
  const statement = (sql: string): D1PreparedStatementLike => ({
    bind: () => statement(sql),
    all: async <T>() => (queries.push(sql), { results: [{ 1: 1 } as T], meta: { changes: 0, ...meta } }),
    run: async () => (queries.push(sql), { meta: { changes: 0, ...meta } }),
  });
  return { prepare: statement, batch: async () => [], queries };
}

describe('placement on Cloudflare', () => {
  it('[DEPLOYOPS-014] the hints accepted are exactly those Durable Objects and Workflow instances take', () => {
    expect([...LOCATION_HINTS].sort()).toEqual(unionOf('DurableObjectLocationHint').sort());
    expect([...LOCATION_HINTS].sort()).toEqual(unionOf('WorkflowInstanceLocationHint').sort());
  });

  it('[DEPLOYOPS-014] the template ships the variable empty, so a deployment follows its D1 database unless the operator pins a region', () => {
    const config = parseJsonc(template) as { vars: Record<string, string> };
    expect(config.vars.YOMORAI_LOCATION_HINT).toBe('');
    const generated = generateDeployConfig(template, { databaseId: '11111111-2222-3333-4444-555555555555', vars: { YOMORAI_LOCATION_HINT: 'apac' } }).config as { vars: Record<string, string> };
    expect(generated.vars.YOMORAI_LOCATION_HINT).toBe('apac');
  });

  it('[DEPLOYOPS-014] with the D1 binding the Worker uses, the hint is the region of its primary, and the same binding serves the stores', async () => {
    const db = d1({ served_by_region: 'APAC', served_by_primary: true });
    expect(await d1Driver(db).all('SELECT 1')).toEqual([{ 1: 1 }]);
    expect(await locationHintOf({ DB: db })).toEqual({ hint: 'apac', source: 'database', problem: null });
    const gets: unknown[] = [];
    await placedStub({ DB: db }, { idFromName: (n: string) => n, get: (id: never, o?: unknown) => gets.push([id, o]) }, 'acme/shop');
    const created: unknown[] = [];
    await placedWorkflow({ create: async (o?: unknown) => created.push(o), get: async () => null }, { DB: db }).create({ id: 'rev_1' });
    expect(gets).toEqual([['acme/shop', { locationHint: 'apac' }]]);
    expect(created).toEqual([{ locationHint: 'apac', id: 'rev_1' }]);
    // One query for the region, then none: the isolate keeps it.
    expect(db.queries).toEqual(['SELECT 1', 'SELECT 1']);
  });

  it("[DEPLOYOPS-014] the repository agent's environment exposes every binding and variable of the Worker, with only its Workflow bindings placed", () => {
    const config = parseJsonc(template) as {
      d1_databases: { binding: string }[];
      r2_buckets: { binding: string }[];
      durable_objects: { bindings: { name: string }[] };
      workflows: { binding: string }[];
      browser?: { binding: string };
      ai?: { binding: string };
      assets?: { binding?: string };
      vars: Record<string, string>;
    };
    const workflows = config.workflows.map((w) => w.binding);
    const bindings = [
      ...config.d1_databases.map((b) => b.binding),
      ...config.r2_buckets.map((b) => b.binding),
      ...config.durable_objects.bindings.map((b) => b.name),
      ...workflows,
      ...[config.browser?.binding, config.ai?.binding, config.assets?.binding].filter((b): b is string => Boolean(b)),
    ];
    expect(bindings).toEqual(expect.arrayContaining(['DB', 'EVIDENCE', 'REPO_AGENT', 'LEDGER', 'BATCH_RUNNER', 'REVIEW_WORKFLOW', 'PLACEMENT_PROBE', 'BROWSER']));
    const env: Record<string, unknown> = {};
    for (const name of bindings) env[name] = workflows.includes(name) ? { create: async () => null, get: async () => null } : { idFromName: (n: string) => n, binding: name };
    for (const [name, value] of Object.entries(config.vars)) env[name] = value;
    // Whatever the runtime's environment looks like, a binding that is not an enumerable own property is kept too.
    Object.defineProperty(env, 'HIDDEN', { value: { binding: 'HIDDEN' }, enumerable: false });
    const replaced = { REVIEW_WORKFLOW: { create: async () => 'placed', get: async () => null }, PLACEMENT_PROBE: { create: async () => 'placed', get: async () => null } };
    const agentEnv = withBindings(env, replaced);
    for (const name of [...bindings, ...Object.keys(config.vars), 'HIDDEN']) expect(agentEnv[name], name).toBe(name in replaced ? replaced[name as keyof typeof replaced] : env[name]);
    // What the Agents SDK scans: the same names, in the same order, and each namespace found by identity.
    expect(Object.keys(agentEnv)).toEqual(Object.keys(env));
    expect(
      Object.entries(agentEnv)
        .filter(([, v]) => v && typeof v === 'object' && 'create' in v && 'get' in v)
        .map(([k]) => k),
    ).toEqual(workflows);
    expect(Object.entries(agentEnv).find(([, v]) => v === env.REPO_AGENT)?.[0]).toBe('REPO_AGENT');
    expect(Object.getOwnPropertyDescriptor(agentEnv, 'HIDDEN')?.enumerable).toBe(false);
    // The Worker's own environment is untouched.
    expect(env.REVIEW_WORKFLOW).not.toBe(replaced.REVIEW_WORKFLOW);
    expect(worker('src/repo-agent.ts')).toMatch(/super\(\s*ctx,\s*withBindings\(env,/);
  });

  it('[DEPLOYOPS-013] the placement check is routed to the Worker and its probe Workflow is configured, and a deployment without it is told', () => {
    const config = parseJsonc(template) as { assets: { run_worker_first: string[] }; workflows: { binding: string; class_name: string; name: string }[] };
    expect(config.assets.run_worker_first).toContain('/healthz/*');
    expect(config.workflows).toContainEqual({ name: 'yomorai-placement-probe', binding: 'PLACEMENT_PROBE', class_name: 'PlacementProbeWorkflow' });
    expect(worker('src/index.ts')).toMatch(/export \{[^}]*\bPlacementProbeWorkflow\b[^}]*\};/);
    // A deployment configuration generated before this release lacks the binding; doctor names it.
    const before = JSON.parse(generateDeployConfig(template, { databaseId: '11111111-2222-3333-4444-555555555555' }).text.replace(/^\/\/.*$/gm, '')) as { workflows: { binding: string }[] };
    before.workflows = before.workflows.filter((w) => w.binding !== 'PLACEMENT_PROBE');
    const problems = deployConfigDrift(template, JSON.stringify(before));
    expect(problems.map((p) => p.message).join('\n')).toContain('PLACEMENT_PROBE');
  });
});
