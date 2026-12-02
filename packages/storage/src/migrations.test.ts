import { describe, expect, it } from 'vitest';
import { nodeSqliteDriver } from '../../adapters-node/src/storage/sqlite.ts';
import { applyMigrations, assertSchemaCurrent, currentSchemaVersion, EXPECTED_SCHEMA_VERSION, MIGRATIONS, schemaStatus, type Migration } from './migrations.ts';
import { T0 } from './testing.ts';

const now = (): string => T0;

describe('migrations', () => {
  it('[DEPLOYOPS-005] the built-in migrations are numbered 1..n and the expected version is the last one', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_m, i) => i + 1));
    expect(EXPECTED_SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });

  it('[DEPLOYOPS-005] the migrations create every table the store uses', async () => {
    const driver = nodeSqliteDriver(':memory:');
    expect(await currentSchemaVersion(driver)).toBe(0);
    expect(await applyMigrations(driver, { now })).toBe(EXPECTED_SCHEMA_VERSION);
    const tables = (await driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);
    expect(tables).toEqual([
      'api_tokens',
      'app_credentials',
      'audit_head',
      'audit_log',
      'auth_profiles',
      'baseline_cache',
      'deployments',
      'evidence',
      'evidence_gaps',
      'findings',
      'host_state',
      'intent_records',
      'memory_entries',
      'noise_candidates',
      'repo_config_versions',
      'repo_settings',
      'reports',
      'reviews',
      'scenarios',
      'schema_version',
      'spend_entries',
      'spend_head',
      'stage_results',
      'test_candidates',
      'usage_events',
    ]);
    driver.close();
  });

  it('[DEPLOYOPS-005] migrations out of order are refused before anything is applied', async () => {
    const driver = nodeSqliteDriver(':memory:');
    const skipping: Migration[] = [...MIGRATIONS, { version: MIGRATIONS.length + 2, name: 'skips one', statements: ['CREATE TABLE x (id TEXT)'] }];
    await expect(applyMigrations(driver, { now, migrations: skipping })).rejects.toThrow(/numbered 1\.\.n/);
    expect(await currentSchemaVersion(driver)).toBe(0);
    driver.close();
  });

  it('[DEPLOYOPS-005] only pending migrations run, and a schema one migration behind makes assertSchemaCurrent throw', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await applyMigrations(driver, { now });
    const n = MIGRATIONS.length;
    const next: Migration = { version: n + 1, name: 'add notes', statements: ['CREATE TABLE notes (id TEXT PRIMARY KEY)'] };
    const set = [...MIGRATIONS, next];
    const status = await schemaStatus(driver, set);
    expect(status).toEqual({ current: n, expected: n + 1, upToDate: false });
    await expect(assertSchemaCurrent({ schemaStatus: async () => status })).rejects.toMatchObject({ code: 'schema_out_of_date', retryable: false });
    expect(await applyMigrations(driver, { now, migrations: set })).toBe(n + 1);
    expect(await applyMigrations(driver, { now, migrations: set })).toBe(n + 1);
    expect(await schemaStatus(driver, set)).toEqual({ current: n + 1, expected: n + 1, upToDate: true });
    // A build older than the database is not "behind" and keeps serving.
    expect(await schemaStatus(driver)).toEqual({ current: n + 1, expected: n, upToDate: true });
    driver.close();
  });
});
