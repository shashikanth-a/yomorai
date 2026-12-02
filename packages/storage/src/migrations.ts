import { YomoraiError } from '@yomorai/schemas';
import type { SqlDriver } from './sql.ts';

/**
 * Ordered, forward-only schema migrations (DEPLOYOPS-005). One set serves D1
 * and local SQLite. A migration is applied together with its `schema_version`
 * row in a single transaction, so a failed migration leaves nothing behind.
 *
 * Records are stored as validated JSON documents next to the columns that are
 * queried on.
 */
export interface Migration {
  version: number;
  name: string;
  statements: readonly string[];
}

const listTable = (name: string): string => `CREATE TABLE ${name} (review_id TEXT NOT NULL, position INTEGER NOT NULL, item_id TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (review_id, position))`;

const refuse = (name: string, event: string, table: string, message: string, when = ''): string =>
  `CREATE TRIGGER ${name} BEFORE ${event} ON ${table}${when ? ` WHEN ${when}` : ''} BEGIN SELECT RAISE(ABORT, '${message}'); END`;

const V1: Migration = {
  version: 1,
  name: 'initial',
  statements: [
    `CREATE TABLE reviews (
      id TEXT PRIMARY KEY, repository TEXT NOT NULL, pr_number INTEGER NOT NULL, head_sha TEXT NOT NULL,
      state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, doc TEXT NOT NULL)`,
    'CREATE INDEX reviews_by_repository ON reviews (repository, created_at DESC, id DESC)',
    'CREATE INDEX reviews_by_pr ON reviews (repository, pr_number, created_at DESC, id DESC)',

    `CREATE TABLE stage_results (
      review_id TEXT NOT NULL, stage TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (review_id, stage))`,

    // STORE-003: evidence rows are write-once. Only `expired_at` may be set, once.
    `CREATE TABLE evidence (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, kind TEXT NOT NULL, environment TEXT NOT NULL,
      scenario_id TEXT NOT NULL, execution_id TEXT NOT NULL, checkpoint TEXT NOT NULL, attempt INTEGER NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, expires_at TEXT, expired_at TEXT,
      created_at TEXT NOT NULL, doc TEXT NOT NULL)`,
    'CREATE INDEX evidence_by_review ON evidence (review_id, kind)',
    'CREATE INDEX evidence_by_hash ON evidence (sha256)',
    'CREATE INDEX evidence_by_expiry ON evidence (expires_at) WHERE expired_at IS NULL',
    refuse(
      'evidence_write_once',
      'UPDATE OF id, review_id, kind, environment, scenario_id, execution_id, checkpoint, attempt, sha256, bytes, expires_at, created_at, doc',
      'evidence',
      'evidence is write-once',
    ),
    refuse('evidence_expired_once', 'UPDATE OF expired_at', 'evidence', 'evidence is already expired', 'OLD.expired_at IS NOT NULL'),
    refuse('evidence_no_delete', 'DELETE', 'evidence', 'evidence rows are never deleted'),

    listTable('deployments'),
    listTable('scenarios'),
    listTable('evidence_gaps'),
    listTable('findings'),
    'CREATE TABLE intent_records (review_id TEXT PRIMARY KEY, doc TEXT NOT NULL, updated_at TEXT NOT NULL)',
    'CREATE TABLE reports (review_id TEXT PRIMARY KEY, generated_at TEXT NOT NULL, doc TEXT NOT NULL)',

    'CREATE TABLE test_candidates (id TEXT PRIMARY KEY, review_id TEXT NOT NULL, scenario_id TEXT NOT NULL, state TEXT NOT NULL, doc TEXT NOT NULL)',
    'CREATE INDEX test_candidates_by_review ON test_candidates (review_id)',

    `CREATE TABLE usage_events (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, repository TEXT NOT NULL, meter TEXT NOT NULL, subject TEXT NOT NULL,
      quantity REAL NOT NULL, cost_usd REAL NOT NULL, at TEXT NOT NULL, month TEXT NOT NULL, doc TEXT NOT NULL)`,
    'CREATE INDEX usage_by_repository_month ON usage_events (repository, month)',

    // AUDIT-003: append-only chain. `audit_head` pins the newest record so that
    // removing records from the end is detected as well.
    `CREATE TABLE audit_log (
      seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL,
      repository TEXT, target_json TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL,
      prev_hash TEXT NOT NULL, hash TEXT NOT NULL)`,
    'CREATE INDEX audit_by_repository ON audit_log (repository, seq)',
    refuse('audit_no_update', 'UPDATE', 'audit_log', 'the audit log is append-only'),
    refuse('audit_no_delete', 'DELETE', 'audit_log', 'the audit log is append-only'),
    'CREATE TABLE audit_head (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, hash TEXT NOT NULL)',
    "INSERT INTO audit_head (id, seq, hash) VALUES (1, 0, '')",

    `CREATE TABLE repo_config_versions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, repository TEXT NOT NULL, version TEXT NOT NULL,
      config_json TEXT NOT NULL, author TEXT NOT NULL, saved_at TEXT NOT NULL, UNIQUE (repository, version))`,

    `CREATE TABLE auth_profiles (
      repository TEXT NOT NULL, environment TEXT NOT NULL, profile_id TEXT NOT NULL,
      encrypted TEXT NOT NULL, key_version TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (repository, environment, profile_id))`,

    `CREATE TABLE api_tokens (
      id TEXT PRIMARY KEY, repository TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`,
    'CREATE INDEX api_tokens_by_repository ON api_tokens (repository)',

    'CREATE TABLE host_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  ],
};

const V2: Migration = {
  version: 2,
  name: 'spend ledger, baseline cache, memory, repository settings',
  statements: [
    // BUDGET-006: append-only, hash-chained like the audit log; `spend_head` pins the newest entry.
    `CREATE TABLE spend_entries (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, review_id TEXT, repository TEXT NOT NULL, installation_id TEXT NOT NULL,
      op_id TEXT NOT NULL, category TEXT NOT NULL, stage TEXT, model TEXT, cost_micros INTEGER NOT NULL, at TEXT NOT NULL,
      day TEXT NOT NULL, month TEXT NOT NULL, doc TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL)`,
    'CREATE INDEX spend_by_review ON spend_entries (review_id, seq)',
    'CREATE INDEX spend_by_repository ON spend_entries (repository, month, day)',
    'CREATE INDEX spend_by_installation ON spend_entries (installation_id, month, day)',
    'CREATE INDEX spend_by_op ON spend_entries (op_id)',
    refuse('spend_no_update', 'UPDATE', 'spend_entries', 'the spend ledger is append-only'),
    refuse('spend_no_delete', 'DELETE', 'spend_entries', 'the spend ledger is append-only'),
    'CREATE TABLE spend_head (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, hash TEXT NOT NULL)',
    "INSERT INTO spend_head (id, seq, hash) VALUES (1, 0, '')",

    // STORE-006: metadata only; the evidence stays under its own hashes and retention.
    `CREATE TABLE baseline_cache (
      key TEXT PRIMARY KEY, repository TEXT NOT NULL, production_commit TEXT NOT NULL, scenario_id TEXT NOT NULL,
      origin_review_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, invalidated_at TEXT, doc TEXT NOT NULL)`,
    'CREATE INDEX baseline_cache_by_repository ON baseline_cache (repository, production_commit)',

    // CLASS-014
    `CREATE TABLE memory_entries (
      id TEXT PRIMARY KEY, repository TEXT NOT NULL, route TEXT NOT NULL, viewport TEXT NOT NULL, fingerprint TEXT NOT NULL,
      expires_at TEXT NOT NULL, removed_at TEXT, doc TEXT NOT NULL)`,
    'CREATE INDEX memory_by_repository ON memory_entries (repository, route, viewport)',
    `CREATE TABLE noise_candidates (
      id TEXT PRIMARY KEY, repository TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, doc TEXT NOT NULL,
      UNIQUE (repository, fingerprint))`,

    // AUTHZ-008 and other deployment-held repository settings.
    'CREATE TABLE repo_settings (repository TEXT PRIMARY KEY, doc TEXT NOT NULL, updated_at TEXT NOT NULL)',
  ],
};

const V3: Migration = {
  version: 3,
  name: 'app credentials',
  statements: [
    // DEPLOYOPS-010: the GitHub App created by the setup page, sealed with AES-256-GCM under YOMORAI_CREDENTIALS_KEY.
    // A record is written once; rotating it is a delete and a new setup.
    `CREATE TABLE app_credentials (
      name TEXT PRIMARY KEY, iv TEXT NOT NULL, ciphertext TEXT NOT NULL, key_version TEXT NOT NULL, created_at TEXT NOT NULL)`,
  ],
};

const V4: Migration = {
  version: 4,
  name: 'report summaries',
  statements: [
    // STORE-007: what a list of reviews shows of a report, written in the same statement as the report. Null for
    // reports stored before this version until a list reads them.
    'ALTER TABLE reports ADD COLUMN summary TEXT',
  ],
};

const V5: Migration = {
  version: 5,
  name: 'query indexes',
  statements: [
    // DASH-012: the review list filtered by state, newest first, read from the index instead of filtered after LIMIT.
    'CREATE INDEX reviews_by_repository_state ON reviews (repository, state, created_at DESC, id DESC)',
    // The configuration in force: the newest version of a repository without sorting its versions.
    'CREATE INDEX repo_config_versions_latest ON repo_config_versions (repository, seq DESC)',
  ],
};

export const MIGRATIONS: readonly Migration[] = [V1, V2, V3, V4, V5];

const latest = (migrations: readonly Migration[]): number => migrations.reduce((max, m) => Math.max(max, m.version), 0);

/** The schema version this build needs. */
export const EXPECTED_SCHEMA_VERSION = latest(MIGRATIONS);

function assertOrdered(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new YomoraiError('internal', `migrations must be numbered 1..n in order; found version ${m.version} at position ${i + 1}`);
    }
  });
}

/** The version recorded in the database; 0 when no migration has been applied. Read-only. */
export async function currentSchemaVersion(driver: SqlDriver): Promise<number> {
  const table = await driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'");
  if (table.length === 0) return 0;
  const rows = await driver.all<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_version');
  return Number(rows[0]?.version ?? 0);
}

export interface SchemaStatus {
  current: number;
  expected: number;
  upToDate: boolean;
}

export async function schemaStatus(driver: SqlDriver, migrations: readonly Migration[] = MIGRATIONS): Promise<SchemaStatus> {
  const current = await currentSchemaVersion(driver);
  const expected = latest(migrations);
  return { current, expected, upToDate: current >= expected };
}

/** Apply every pending migration in order and return the version reached. Safe to call repeatedly. */
export async function applyMigrations(driver: SqlDriver, opts: { now: () => string; migrations?: readonly Migration[] }): Promise<number> {
  const migrations = opts.migrations ?? MIGRATIONS;
  assertOrdered(migrations);
  await driver.run('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  let current = await currentSchemaVersion(driver);
  for (const m of migrations) {
    if (m.version <= current) continue;
    try {
      await driver.batch([...m.statements.map((sql) => ({ sql })), { sql: 'INSERT INTO schema_version (version, applied_at) VALUES (?, ?)', params: [m.version, opts.now()] }]);
    } catch (error) {
      // Another process may have applied the same migration in the meantime.
      if ((await currentSchemaVersion(driver)) < m.version) {
        throw new YomoraiError('internal', `migration ${m.version} (${m.name}) failed and was rolled back`, { cause: error });
      }
    }
    current = Math.max(current, m.version);
  }
  return current;
}

/**
 * DEPLOYOPS-005: a host calls this before serving and refuses service when it
 * throws (`schema_out_of_date`).
 */
export async function assertSchemaCurrent(store: { schemaStatus(): Promise<SchemaStatus> }): Promise<void> {
  const status = await store.schemaStatus();
  if (!status.upToDate) {
    throw new YomoraiError('schema_out_of_date', `database schema is at version ${status.current} but version ${status.expected} is required; apply migrations with the deploy command`, {
      details: { current: status.current, expected: status.expected },
    });
  }
}
