import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../apps/cli/src/worker-config.ts';
import { parse as parseYaml } from 'yaml';
import {
  BINDING_DESCRIPTIONS,
  DEPLOY_SCRIPT,
  deployPackageJson,
  deployWranglerConfig,
  generatedFiles,
  installedWranglerVersion,
  LOCKFILE,
  lockfileProblem,
  migrationFileNames,
} from './build-deploy.ts';

type Json = Record<string, unknown>;

const source = readFileSync(new URL('../apps/worker/wrangler.jsonc', import.meta.url), 'utf8');
const files = generatedFiles({ wranglerSource: source, wranglerVersion: '4.169.1' });
const config = parseJsonc(files['wrangler.jsonc']!) as Json;
const pkg = JSON.parse(files['package.json']!) as { scripts: Record<string, string>; devDependencies: Record<string, string>; cloudflare: { bindings: Record<string, { description: string }> } };

/** Every binding name the configuration declares. */
function bindingsOf(c: Json): string[] {
  const names: string[] = [];
  for (const d of (c.d1_databases as { binding: string }[]) ?? []) names.push(d.binding);
  for (const r of (c.r2_buckets as { binding: string }[]) ?? []) names.push(r.binding);
  for (const b of (c.durable_objects as { bindings: { name: string }[] }).bindings) names.push(b.name);
  for (const w of (c.workflows as { binding: string }[]) ?? []) names.push(w.binding);
  for (const key of ['browser', 'ai', 'assets'] as const) if (c[key]) names.push((c[key] as { binding: string }).binding);
  return names.sort();
}

describe('deploy package (scripts/build-deploy.ts)', () => {
  it('[DEPLOYOPS-007] the Wrangler configuration runs the prebuilt bundle and the dashboard, with no container and no container binding', () => {
    expect(config.containers).toBeUndefined();
    expect(config.build).toBeUndefined();
    expect(config.main).toBe('worker/index.js');
    expect(config.no_bundle).toBe(true);
    expect(config.rules).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'Text', globs: ['**/*.txt'] })]));
    expect(config.assets).toMatchObject({ directory: 'public', binding: 'ASSETS', not_found_handling: 'single-page-application' });
    expect((config.assets as { run_worker_first: string[] }).run_worker_first).toEqual(expect.arrayContaining(['/api/*', '/webhooks/*', '/auth/*', '/setup', '/setup/*']));
    const durable = (config.durable_objects as { bindings: { name: string }[] }).bindings.map((b) => b.name);
    expect(durable).toEqual(['REPO_AGENT', 'LEDGER', 'BATCH_RUNNER']);
    expect(bindingsOf(config)).toEqual(['AI', 'ASSETS', 'BATCH_RUNNER', 'BROWSER', 'DB', 'EVIDENCE', 'LEDGER', 'PLACEMENT_PROBE', 'REPO_AGENT', 'REVIEW_WORKFLOW']);
  });

  it('[DEPLOYOPS-007] everything else is the Worker configuration unchanged: Durable Object migrations, Workflow, limits, placement, cron and variables', () => {
    const original = parseJsonc(source) as Json;
    for (const key of ['name', 'compatibility_date', 'compatibility_flags', 'limits', 'placement', 'migrations', 'workflows', 'triggers', 'vars', 'r2_buckets', 'browser', 'ai', 'observability']) {
      expect(config[key]).toEqual(original[key]);
    }
    expect(config.d1_databases).toEqual([{ binding: 'DB', database_name: 'yomorai', database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: 'migrations' }]);
    // The source is not changed by the transformation.
    const copy = structuredClone(original);
    deployWranglerConfig(copy);
    expect(copy).toEqual(original);
  });

  it('[DEPLOYOPS-007] the deploy script applies the D1 migrations by binding before deploying, with a pinned Wrangler', () => {
    expect(DEPLOY_SCRIPT).toBe('wrangler d1 migrations apply DB --remote && wrangler deploy');
    expect(pkg.scripts).toEqual({ deploy: DEPLOY_SCRIPT });
    expect(pkg.devDependencies).toEqual({ wrangler: '4.169.1' });
  });

  it('[DEPLOYOPS-007] every binding and every prompted secret is described, and the secrets example names exactly the setup secrets with empty values', () => {
    const lines = files['.dev.vars.example']!.trim().split('\n');
    const names = lines.map((l) => /^([A-Z_]+)=/.exec(l)?.[1]);
    expect(names).toEqual(['SETUP_TOKEN', 'SESSION_SECRET', 'YOMORAI_CREDENTIALS_KEY']);
    for (const line of lines) expect(line).toMatch(/^[A-Z_]+= # \S/);
    for (const name of [...bindingsOf(config), ...(names as string[])]) expect(pkg.cloudflare.bindings[name]?.description, name).toBeTruthy();
    expect(Object.keys(pkg.cloudflare.bindings).sort()).toEqual(Object.keys(BINDING_DESCRIPTIONS).sort());
  });

  it('[DEPLOYOPS-007] the package holds no account identifier, resource id or secret value', () => {
    const all = Object.values(files).join('\n');
    expect(all).not.toMatch(/account_id/);
    // Keys, tokens, account ids and commit ids are long hex strings. A commit id would also change the package on every
    // push, and the deploy-branch workflow would never see it unchanged.
    expect(all).not.toMatch(/[0-9a-f]{32}/i);
    const again = generatedFiles({ wranglerSource: source, wranglerVersion: '4.169.1' });
    expect(again).toEqual(files);
    // The only resource id is the all-zero placeholder the button replaces.
    expect([...all.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map((m) => m[0])).toEqual(['00000000-0000-0000-0000-000000000000']);
    expect(files['.gitignore']).toContain('.dev.vars');
  });

  it('[DEPLOYOPS-007] every committed D1 migration is part of the package, including the app_credentials table', () => {
    const names = migrationFileNames();
    expect(names[0]).toBe('0001_initial.sql');
    expect(names).toContain('0003_app_credentials.sql');
    expect(names).toContain('0004_report_summaries.sql');
    expect(names).toContain('0005_query_indexes.sql');
    expect(names).toEqual([...names].sort());
  });

  it('[DEPLOYOPS-007] the committed lockfile pins the Wrangler this repository installs, with an integrity hash for every package', () => {
    const lock = JSON.parse(readFileSync(LOCKFILE, 'utf8')) as Parameters<typeof lockfileProblem>[0];
    const pkg = deployPackageJson({ wranglerVersion: installedWranglerVersion() });
    expect(lockfileProblem(lock, pkg)).toBeNull();
    expect(lockfileProblem(lock, deployPackageJson({ wranglerVersion: '0.0.1' }))).toMatch(/wrangler/);
    const packages = { ...lock.packages, 'node_modules/esbuild': { version: '0.0.0' } };
    expect(lockfileProblem({ ...lock, packages }, pkg)).toMatch(/integrity/);
    // Only the public registry: no mirror or local path from the machine that generated it.
    expect(
      readFileSync(LOCKFILE, 'utf8')
        .match(/"resolved": "([a-z]+:\/\/[^/"]+)/g)
        ?.every((r) => r.endsWith('https://registry.npmjs.org')),
    ).toBe(true);
  });

  it('[DEPLOYOPS-007] the deploy-branch workflow builds without a write token and publishes from an artifact, running no dependency code with the token', () => {
    const text = readFileSync(new URL('../.github/workflows/deploy-branch.yml', import.meta.url), 'utf8');
    type Step = { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> };
    const workflow = parseYaml(text) as {
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      jobs: Record<string, { if?: string; needs?: string; permissions?: Record<string, string>; steps: Step[] }>;
    };
    expect(Object.keys(workflow.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(workflow.on.push).toEqual({ branches: ['main'] });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs).sort()).toEqual(['build', 'publish']);
    const { build, publish } = workflow.jobs as { build: (typeof workflow.jobs)[string]; publish: (typeof workflow.jobs)[string] };
    for (const job of [build, publish]) expect(job.if).toBe("github.ref == 'refs/heads/main'");

    // build: dependencies run here, with a read-only token that is not kept in the checkout.
    expect(build.permissions).toEqual({ contents: 'read' });
    expect(build.steps.find((s) => s.uses?.startsWith('actions/checkout'))?.with?.['persist-credentials']).toBe(false);
    const buildRuns = build.steps.map((s) => s.run ?? '').join('\n');
    expect(buildRuns).toContain('npm ci');
    expect(buildRuns).not.toMatch(/(^|[^p])npm (install|i )/m);
    expect(JSON.stringify(build)).not.toContain('github.token');
    const upload = build.steps.find((s) => s.uses?.startsWith('actions/upload-artifact'))!;
    expect(upload.with).toMatchObject({ 'include-hidden-files': true });
    expect(String(upload.with?.path).split('\n').filter(Boolean)).toEqual(['dist/deploy/', '!dist/deploy/.git', '!dist/deploy/**/.git']);

    // publish: the token, and nothing else: no checkout, no package manager, hooks disabled.
    expect(publish.needs).toBe('build');
    expect(publish.permissions).toEqual({ contents: 'write' });
    expect(publish.steps.some((s) => s.uses?.startsWith('actions/checkout'))).toBe(false);
    expect(publish.steps.filter((s) => s.uses).map((s) => s.uses!.split('@')[0])).toEqual(['actions/download-artifact']);
    const publishRuns = publish.steps.map((s) => s.run ?? '').join('\n');
    expect(publishRuns).not.toMatch(/\b(pnpm|npm|npx|node|yarn|bun)\b/);
    // The package is checked before git sees it: no git metadata, no dot-file outside the allowlist, no links.
    const check = publish.steps.find((s) => s.run?.includes('unexpected='))!;
    expect(publish.steps.indexOf(check)).toBeLessThan(publish.steps.findIndex((s) => s.run?.includes('push --force')));
    expect(check.run).toContain('! -path ./.dev.vars.example ! -path ./.gitignore');
    expect(check.run).toContain('-type l');
    // git: a repository outside the package, hooks and the file-system monitor off for every command.
    const push = publish.steps.find((s) => s.run?.includes('push --force'))!;
    expect(push.run).toContain('--git-dir="$repo" --work-tree="$RUNNER_TEMP/package"');
    expect(push.run).toContain('repo="$RUNNER_TEMP/deploy.git"');
    expect(push.run).toContain('-c core.hooksPath=/dev/null -c core.fsmonitor=false');
    // The token: never in a step's environment, on exactly one command line, the push.
    for (const step of publish.steps) expect(JSON.stringify(step.env ?? {})).not.toContain('token');
    const tokenLines = push.run!.split('\n').filter((l) => l.includes('github.token'));
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0]).toMatch(/push --force "\$remote" HEAD:refs\/heads\/deploy$/);
    expect(publish.steps.filter((s) => JSON.stringify(s).includes('github.token'))).toEqual([push]);
  });

  it('[DEPLOYOPS-007] the publish job refuses a package with git metadata, a stray dot-file or symbolic links, also thousands of them', () => {
    const workflow = parseYaml(readFileSync(new URL('../.github/workflows/deploy-branch.yml', import.meta.url), 'utf8')) as { jobs: { publish: { steps: { run?: string }[] } } };
    const check = workflow.jobs.publish.steps.find((s) => s.run?.includes('unexpected='))!.run!;
    // Run under pipefail as Actions does: no early-exiting reader may turn a finding into a pass.
    const runCheck = (build: (pkg: string) => void): number => {
      const temp = mkdtempSync(join(tmpdir(), 'yomorai-publish-check-'));
      try {
        const pkg = join(temp, 'package');
        mkdirSync(join(pkg, 'worker'), { recursive: true });
        for (const f of ['.dev.vars.example', '.gitignore', 'worker/index.js']) writeFileSync(join(pkg, f), '');
        build(pkg);
        return spawnSync('bash', ['-e', '-u', '-o', 'pipefail', '-c', check], { env: { ...process.env, RUNNER_TEMP: temp }, stdio: 'ignore' }).status ?? -1;
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    };
    expect(runCheck(() => {})).toBe(0);
    expect(runCheck((pkg) => mkdirSync(join(pkg, '.git')))).not.toBe(0);
    expect(runCheck((pkg) => mkdirSync(join(pkg, 'worker', '.git'), { recursive: true }))).not.toBe(0);
    expect(runCheck((pkg) => writeFileSync(join(pkg, '.npmrc'), ''))).not.toBe(0);
    expect(runCheck((pkg) => symlinkSync('index.js', join(pkg, 'worker', 'link.js')))).not.toBe(0);
    expect(
      runCheck((pkg) => {
        for (let i = 0; i < 5000; i++) symlinkSync('index.js', join(pkg, 'worker', 'l' + i));
      }),
    ).not.toBe(0);
  });
});
