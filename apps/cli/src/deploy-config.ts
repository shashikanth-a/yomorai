/**
 * DEPLOYOPS-012: a deployment's Wrangler configuration, generated from the committed template
 * (`apps/worker/wrangler.jsonc`) and a local file of deployment values, and checked against the template.
 *
 * The template says what the Worker needs: which paths reach it before the static assets (`run_worker_first`),
 * which bindings it reads, and which Durable Object classes exist. The values say what belongs to one
 * deployment: ids, names, variables, and the Durable Object migrations it has already applied. A deployment
 * created before a class existed has a different migration history than the template, and that history must
 * never be rewritten, so the generator keeps it and appends what is missing.
 */
import { DeployValues, DurableObjectMigration, type DeployValuesInput } from '@yomorai/schemas';
import { parseJsonc } from './worker-config.ts';

type Json = Record<string, unknown>;

export const DEFAULT_TEMPLATE = 'apps/worker/wrangler.jsonc';
export const DEFAULT_VALUES = 'apps/worker/wrangler.values.jsonc';
export const DEFAULT_OUT = 'apps/worker/wrangler.deploy.jsonc';

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The Durable Object classes a migration history leaves in place, with their storage. */
export function classesAfter(migrations: readonly DurableObjectMigration[]): Map<string, 'sqlite' | 'kv'> {
  const out = new Map<string, 'sqlite' | 'kv'>();
  for (const m of migrations) {
    for (const c of m.new_sqlite_classes ?? []) out.set(c, 'sqlite');
    for (const c of m.new_classes ?? []) out.set(c, 'kv');
    for (const r of m.renamed_classes ?? []) {
      const kind = out.get(r.from);
      out.delete(r.from);
      if (kind) out.set(r.to, kind);
    }
    for (const c of m.deleted_classes ?? []) out.delete(c);
  }
  return out;
}

function migrationsOf(config: Json): DurableObjectMigration[] {
  const parsed = DurableObjectMigration.array().safeParse(config.migrations ?? []);
  return parsed.success ? parsed.data : [];
}

/** Durable Object classes the template binds, with the storage its migrations give them. */
function requiredClasses(template: Json): Map<string, 'sqlite' | 'kv'> {
  const created = classesAfter(migrationsOf(template));
  const out = new Map<string, 'sqlite' | 'kv'>();
  for (const b of arr(obj(template.durable_objects).bindings)) {
    const cls = str(obj(b).class_name);
    if (cls) out.set(cls, created.get(cls) ?? 'sqlite');
  }
  return out;
}

/** A tag not used yet: `v<n+1>` after the highest numbered `v<n>`. */
function nextTag(migrations: readonly DurableObjectMigration[]): string {
  const used = new Set(migrations.map((m) => m.tag));
  let n = Math.max(0, ...migrations.map((m) => Number(/^v(\d+)$/.exec(m.tag)?.[1] ?? 0))) + 1;
  while (used.has('v' + n)) n++;
  return 'v' + n;
}

export interface Generated {
  config: Json;
  text: string;
  /** What the generator did beyond copying, for the operator. */
  notes: string[];
}

/** DEPLOYOPS-012: the deployment's configuration from the template and its values. */
export function generateDeployConfig(
  templateText: string,
  valuesInput: DeployValuesInput,
  sources: { template: string; values: string } = { template: DEFAULT_TEMPLATE, values: DEFAULT_VALUES },
): Generated {
  const values = DeployValues.parse(valuesInput);
  const template = parseJsonc(templateText) as Json;
  const notes: string[] = [];
  const config: Json = structuredClone(template);
  if (values.name) config.name = values.name;
  if (values.accountId) config.account_id = values.accountId;

  const d1 = arr(config.d1_databases).map(obj);
  const db = d1.find((d) => d.binding === 'DB');
  if (!db) throw new Error('the template has no D1 binding DB');
  db.database_id = values.databaseId;
  if (values.databaseName) db.database_name = values.databaseName;
  if (values.bucketName) {
    const bucket = arr(config.r2_buckets)
      .map(obj)
      .find((b) => b.binding === 'EVIDENCE');
    if (bucket) bucket.bucket_name = values.bucketName;
  }
  config.vars = { ...obj(template.vars), ...values.vars };

  if (!values.container) {
    // As in the deploy package: no container, so no PERF_RUNNER binding. The class stays in the migrations.
    delete config.containers;
    const durable = obj(config.durable_objects);
    durable.bindings = arr(durable.bindings).filter((b) => obj(b).name !== 'PERF_RUNNER');
  }

  if (values.durableObjectMigrations) {
    const history = [...values.durableObjectMigrations];
    const present = classesAfter(history);
    const missing = [...requiredClasses(template)].filter(([cls]) => !present.has(cls));
    const sqlite = missing.filter(([, kind]) => kind === 'sqlite').map(([cls]) => cls);
    const kv = missing.filter(([, kind]) => kind === 'kv').map(([cls]) => cls);
    if (missing.length > 0) {
      const added: DurableObjectMigration = { tag: nextTag(history), ...(sqlite.length ? { new_sqlite_classes: sqlite } : {}), ...(kv.length ? { new_classes: kv } : {}) };
      history.push(added);
      notes.push(
        'Durable Object class ' +
          missing.map(([c]) => c).join(', ') +
          ' is new to this deployment; appended migration ' +
          added.tag +
          '. After deploying, add it to durableObjectMigrations in ' +
          sources.values +
          '.',
      );
    }
    config.migrations = history;
  }

  const header = [
    '// Generated by `yomorai deploy-config` from ' + sources.template + ' and ' + sources.values + '. Do not edit:',
    '// change the values file (or the template) and run it again. `yomorai doctor` reports drift from the template.',
    '// Holds no secrets: set those with `wrangler secret put <NAME>`.',
  ].join('\n');
  return { config, text: header + '\n' + JSON.stringify(config, null, 2) + '\n', notes };
}

/**
 * The values of an existing, hand-made deployment configuration: what `deploy-config` needs to regenerate it
 * without changing its ids, variables or migration history.
 */
export function valuesFromExisting(templateText: string, existingText: string): DeployValuesInput {
  const template = parseJsonc(templateText) as Json;
  const existing = parseJsonc(existingText) as Json;
  const db = arr(existing.d1_databases)
    .map(obj)
    .find((d) => d.binding === 'DB');
  const templateDb = arr(template.d1_databases)
    .map(obj)
    .find((d) => d.binding === 'DB');
  const bucket = arr(existing.r2_buckets)
    .map(obj)
    .find((b) => b.binding === 'EVIDENCE');
  const templateBucket = arr(template.r2_buckets)
    .map(obj)
    .find((b) => b.binding === 'EVIDENCE');
  const templateVars = obj(template.vars);
  const vars = Object.fromEntries(Object.entries(obj(existing.vars)).filter(([k, v]) => typeof v === 'string' && templateVars[k] !== v)) as Record<string, string>;
  const out: DeployValuesInput = { databaseId: str(db?.database_id) ?? '' };
  if (str(existing.name) && existing.name !== template.name) out.name = str(existing.name)!;
  if (str(existing.account_id)) out.accountId = str(existing.account_id)!;
  if (str(db?.database_name) && db?.database_name !== templateDb?.database_name) out.databaseName = str(db?.database_name)!;
  if (str(bucket?.bucket_name) && bucket?.bucket_name !== templateBucket?.bucket_name) out.bucketName = str(bucket?.bucket_name)!;
  if (existing.containers === undefined && template.containers !== undefined) out.container = false;
  if (Object.keys(vars).length > 0) out.vars = vars;
  // Always recorded: the migrations a deployment applied are its own, even when they equal the template's today.
  const migrations = migrationsOf(existing);
  if (migrations.length > 0) out.durableObjectMigrations = migrations;
  return out;
}

export interface DriftProblem {
  status: 'warn' | 'fail';
  message: string;
}

/** Binding name and what it binds, by kind. */
function bindings(config: Json): Map<string, string> {
  const out = new Map<string, string>();
  const list = (kind: string, items: unknown, key: string, detail: (b: Json) => string) => {
    for (const b of arr(items).map(obj)) {
      const name = str(b[key]);
      if (name) out.set(kind + ' ' + name, detail(b));
    }
  };
  list('D1', config.d1_databases, 'binding', () => '');
  list('R2', config.r2_buckets, 'binding', () => '');
  list('KV', config.kv_namespaces, 'binding', () => '');
  list('service', config.services, 'binding', (b) => str(b.service) ?? '');
  list('queue producer', obj(config.queues).producers, 'binding', (b) => str(b.queue) ?? '');
  list('Durable Object', obj(config.durable_objects).bindings, 'name', (b) => str(b.class_name) ?? '');
  list('Workflow', config.workflows, 'binding', (b) => str(b.class_name) ?? '');
  for (const kind of ['browser', 'ai', 'assets'] as const) {
    const name = str(obj(config[kind]).binding);
    if (name) out.set(kind + ' ' + name, '');
  }
  return out;
}

/**
 * DEPLOYOPS-012: every difference between a deployment's configuration and what the template requires, in
 * routing (`assets.run_worker_first`), bindings and Durable Object migrations. Ids, names and variables are the
 * deployment's own and are not compared.
 */
export function deployConfigDrift(templateText: string, deployedText: string): DriftProblem[] {
  const template = parseJsonc(templateText) as Json;
  let deployed: Json;
  try {
    deployed = parseJsonc(deployedText) as Json;
  } catch (error) {
    return [{ status: 'fail', message: 'the deployment configuration is not valid JSONC: ' + (error instanceof Error ? error.message : String(error)) }];
  }
  const problems: DriftProblem[] = [];
  const fail = (message: string) => void problems.push({ status: 'fail', message });
  const warn = (message: string) => void problems.push({ status: 'warn', message });

  // Routing: a path the template sends to the Worker first and the deployment serves as an asset.
  const wanted = obj(template.assets).run_worker_first;
  const have = obj(deployed.assets).run_worker_first;
  if (wanted === true) {
    if (have !== true) fail('assets.run_worker_first must be true, as in the template');
  } else if (Array.isArray(wanted) && have !== true) {
    const present = new Set(arr(have).filter((p): p is string => typeof p === 'string'));
    const missing = wanted.filter((p): p is string => typeof p === 'string' && !present.has(p));
    if (missing.length > 0) fail('assets.run_worker_first lacks ' + missing.join(', ') + ': those requests would be answered by the static assets, not the Worker');
  }

  // Bindings.
  const need = bindings(template);
  const got = bindings(deployed);
  const noContainer = deployed.containers === undefined;
  for (const [key, detail] of need) {
    if (!got.has(key)) {
      if (key === 'Durable Object PERF_RUNNER' && noContainer) warn('no PERF_RUNNER binding and no container: performance is measured only with PERF_RUNNER_URL');
      else fail('binding ' + key + ' is missing');
    } else if (got.get(key) !== detail) fail('binding ' + key + ' binds ' + (got.get(key) || '(nothing)') + ', the template ' + detail);
  }
  for (const key of got.keys()) if (!need.has(key)) warn('binding ' + key + ' is not in the template');
  const db = arr(deployed.d1_databases)
    .map(obj)
    .find((d) => d.binding === 'DB');
  if (db && (!str(db.database_id) || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(String(db.database_id)))) fail('the D1 binding DB still has the placeholder database_id');

  // Durable Object migrations: every class the template binds is created, with the template's storage.
  const parsed = DurableObjectMigration.array().safeParse(deployed.migrations ?? []);
  if (!parsed.success) fail('migrations is not a list of Durable Object migrations');
  else {
    const tags = parsed.data.map((m) => m.tag);
    const dup = tags.find((t, i) => tags.indexOf(t) !== i);
    if (dup) fail('migration tag ' + dup + ' appears twice');
    const present = classesAfter(parsed.data);
    const required = requiredClasses(template);
    for (const [cls, kind] of required) {
      const boundHere = arr(obj(deployed.durable_objects).bindings).some((b) => obj(b).class_name === cls);
      if (!present.has(cls)) {
        if (boundHere || !noContainer || cls !== 'PerfRunner')
          fail('Durable Object class ' + cls + ' is never created by a migration; append { "tag": "' + nextTag(parsed.data) + '", "new_sqlite_classes": ["' + cls + '"] }');
      } else if (present.get(cls) !== kind) fail('Durable Object class ' + cls + ' is created with ' + present.get(cls) + ' storage; the template uses ' + kind);
    }
  }
  return problems;
}
