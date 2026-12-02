/**
 * The deploy package behind the "Deploy to Cloudflare" button (DEPLOYOPS-007)
 * against what it deploys: the Worker's exported classes and the database its
 * migrations produce. `wrangler deploy --dry-run` of the built package runs in
 * .github/workflows/deploy-branch.yml; the button itself needs a Cloudflare account.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SqlMetadataStore } from '@yomorai/storage';
import { parseJsonc } from '../../apps/cli/src/worker-config.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';
import { generatedFiles, migrationFileNames } from '../../scripts/build-deploy.ts';

const worker = (path: string) => readFileSync(new URL('../../apps/worker/' + path, import.meta.url), 'utf8');
const files = generatedFiles({ wranglerSource: worker('wrangler.jsonc'), wranglerVersion: '4.169.1' });
const config = parseJsonc(files['wrangler.jsonc']!) as {
  durable_objects: { bindings: { class_name: string }[] };
  migrations: { new_sqlite_classes: string[] }[];
  workflows: { class_name: string }[];
};

describe('deploy package', () => {
  it('[DEPLOYOPS-007] every Durable Object and Workflow class the package configures or migrates is exported by the Worker', () => {
    const exported = /export \{ ([^}]+) \};/
      .exec(worker('src/index.ts'))![1]!
      .split(',')
      .map((s) => s.trim());
    const named = [...config.durable_objects.bindings.map((b) => b.class_name), ...config.migrations.flatMap((m) => m.new_sqlite_classes), ...config.workflows.map((w) => w.class_name)];
    for (const name of named) expect(exported, name).toContain(name);
  });

  it('[DEPLOYOPS-007, DEPLOYOPS-005] the package migrations, applied in order as the deploy script does, bring an empty database to the schema the Worker needs', async () => {
    const driver = nodeSqliteDriver(':memory:');
    for (const file of migrationFileNames()) {
      for (const statement of worker('migrations/' + file)
        .split(/;\s*\n/)
        .map((x) => x.replace(/^--.*$/gm, '').trim())
        .filter(Boolean))
        await driver.run(statement);
    }
    expect(await new SqlMetadataStore(driver, { clock: { now: () => 0 } }).schemaStatus()).toMatchObject({ upToDate: true });
    expect(await driver.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_credentials'")).toHaveLength(1);
  });
});
