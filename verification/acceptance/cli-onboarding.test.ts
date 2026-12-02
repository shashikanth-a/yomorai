/**
 * CLI-008, CLI-009 and DEPLOYOPS-012 through the CLI's program, in process. Wrangler is a fake that records
 * what it was asked and what it read on stdin; nothing reaches a Cloudflare account.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, validateConfig, type BrowserProvider } from '@yomorai/core';
import { DeployValues, hostedConfigIssues } from '@yomorai/schemas';
import { classesAfter, deployConfigDrift, generateDeployConfig } from '../../apps/cli/src/deploy-config.ts';
import { ACCOUNT_ID_PLACEHOLDER } from '../../apps/cli/src/commands/init.ts';
import type { CommandResult } from '../../apps/cli/src/io.ts';
import { detectPagesProject } from '../../apps/cli/src/detect.ts';
import { runLocalReview } from '../../apps/cli/src/local.ts';
import { capturingRunner } from '../../apps/cli/src/system.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { parseJsonc } from '../../apps/cli/src/worker-config.ts';

const TEMPLATE = readFileSync(new URL('../../apps/worker/wrangler.jsonc', import.meta.url), 'utf8');
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const DB_ID = '2b0c8a4e-1d3f-4e5a-9b6c-7d8e9f0a1b2c';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Call {
  command: string;
  args: string[];
  input: string | undefined;
}

function fakeWrangler(answers: { projectList?: CommandResult } = {}) {
  const calls: Call[] = [];
  const run = async (command: string, args: string[], opts: { cwd: string; input?: string }): Promise<CommandResult> => {
    calls.push({ command, args, input: opts.input });
    if (command === 'wrangler' && args.join(' ') === 'pages project list --json') return answers.projectList ?? { code: 1, stdout: '', stderr: 'not signed in' };
    if (command === 'java') return { code: 127, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

async function cli(args: string[], o: { cwd: string; run?: ReturnType<typeof fakeWrangler>['run']; env?: Record<string, string> }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    env: { HOME: join(dir, 'home'), ...o.env },
    cwd: o.cwd,
    fetch,
    ...(o.run ? { run: o.run } : {}),
    confirm: async () => true,
  });
  return { code, stdout: out.join(''), stderr: err.join(''), all: out.join('') + err.join('') };
}

const projectList = (rows: { name: string; domains: string[] }[]): CommandResult => ({
  code: 0,
  stdout: JSON.stringify(
    rows.map((r) => ({ 'Project Name': r.name, 'Project Domains': r.domains.join(', '), 'Git Provider': 'Yes', 'Last Modified': '2 days ago' })),
    null,
    2,
  ),
  stderr: '',
});

describe('init detects the project (CLI-008)', () => {
  it('[CLI-008] a Pages site deployed with `wrangler pages deploy dist --project-name shop` gets cloudflare-pages discovery and https://*.shop.pages.dev', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-pages-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', scripts: { build: 'vite build', deploy: 'npm run build && wrangler pages deploy dist --project-name shop' } }));
    writeFileSync(join(dir, 'wrangler.toml'), `name = "shop"\naccount_id = "${ACCOUNT}"\npages_build_output_dir = "dist"\n`);
    const wrangler = fakeWrangler({
      projectList: projectList([
        { name: 'blog', domains: ['blog.pages.dev'] },
        { name: 'shop', domains: ['shop.pages.dev', 'shop.example.org', 'www.shop.example.org'] },
      ]),
    });
    const r = await cli(['init'], { cwd: dir, run: wrangler.run });
    expect(r.code, r.all).toBe(0);
    const { config } = await loadConfig(readFileSync(join(dir, 'yomorai.config.yaml'), 'utf8'));
    expect(config.environments.preview.origins).toEqual(['https://*.shop.pages.dev']);
    expect(config.environments.preview.discovery).toEqual([{ type: 'cloudflare-pages', accountId: ACCOUNT, project: 'shop' }]);
    expect(config.environments.production.origins).toEqual(['https://shop.example.org', 'https://www.shop.example.org']);
    expect(config.environments.production.discovery).toEqual([{ type: 'static', url: 'https://shop.example.org' }]);
    expect(config.trust.autoApproveAuthors).toBe('write');
    // A hosted deployment accepts it: the preview is bound to its commit by Pages, not by a build identifier.
    expect(hostedConfigIssues(config)).toEqual([]);
    // It says what it detected and where from.
    expect(r.stdout).toContain('Detected Cloudflare Pages project "shop" from package.json script "deploy".');
    expect(r.stdout).toContain('`wrangler pages project list`');
    expect(r.stdout).toContain('Cloudflare account id from wrangler.toml.');
    expect(r.stdout).toContain('CLOUDFLARE_API_TOKEN');
    expect(wrangler.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual(['wrangler pages project list --json']);
  });

  it('[CLI-008] leaves what it cannot detect as marked placeholders, and doctor names them', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-pages-'));
    // A Wrangler configuration of a Pages project, no deploy script, Wrangler not signed in.
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "Field-Notes"\npages_build_output_dir = "./build"\n');
    const r = await cli(['init', '--json'], { cwd: dir, run: fakeWrangler().run });
    expect(r.code, r.all).toBe(0);
    const text = readFileSync(join(dir, 'yomorai.config.yaml'), 'utf8');
    const { config } = await loadConfig(text);
    expect(config.environments.preview.origins).toEqual(['https://*.field-notes.pages.dev']);
    expect(config.environments.preview.discovery).toEqual([{ type: 'cloudflare-pages', accountId: ACCOUNT_ID_PLACEHOLDER, project: 'field-notes' }]);
    expect(config.environments.production.origins).toEqual(['https://app.example.com']);
    expect(text).toContain('# EDIT: your Cloudflare account id');
    expect(text).toContain('# EDIT: the origins a review may visit in production');
    expect(text).toContain('# EDIT if needed: field-notes.pages.dev is assumed from the project name');
    expect(r.stderr).toContain('Production origin not detected: Wrangler is not signed in (`wrangler login`)');
    expect(r.stderr).toContain('Cloudflare account id not detected');
    expect(JSON.parse(r.stdout)).toMatchObject({ detected: { pagesProject: { value: 'field-notes', from: 'wrangler.toml (pages_build_output_dir)' }, accountId: null, production: null } });

    const doctor = await cli(['doctor', '--json'], { cwd: dir, run: fakeWrangler().run });
    const check = (JSON.parse(doctor.stdout) as { checks: { name: string; status: string; reason: string }[] }).checks.find((c) => c.name === 'config')!;
    expect(check).toMatchObject({ status: 'warn' });
    expect(check.reason).toContain('placeholder origins');
    expect(check.reason).toContain(ACCOUNT_ID_PLACEHOLDER);
  }, 60_000);

  it('[CLI-008] without a Pages project it writes the template with the trust block, and never writes what it read unchecked into YAML', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-plain-'));
    // A project name that is not a Pages name is not detected, so it cannot reach the YAML.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { deploy: 'wrangler pages deploy dist --project-name "x\\ny: 1"' } }));
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "shop: {trust: 1}"\npages_build_output_dir = "dist"\n');
    const wrangler = fakeWrangler();
    const r = await cli(['init'], { cwd: dir, run: wrangler.run });
    expect(r.code, r.all).toBe(0);
    const { config } = await loadConfig(readFileSync(join(dir, 'yomorai.config.yaml'), 'utf8'));
    expect(config.environments.preview.discovery).toEqual([{ type: 'github-deployments' }]);
    expect(config.environments.production.origins).toEqual(['https://app.example.com']);
    expect(config.trust.autoApproveAuthors).toBe('write');
    expect(r.stdout).toContain('No Cloudflare Pages project was detected');
    expect(wrangler.calls).toEqual([]);
  });
});

describe('init asks Wrangler for the domains with a deadline (CLI-008)', () => {
  it('[CLI-008] a Wrangler that does not answer in time, or is not signed in, leaves the domains not detected and says why', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-wrangler-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { deploy: 'wrangler pages deploy dist --project-name shop' } }));
    const hanging = await detectPagesProject({ dir, env: {}, run: () => new Promise(() => {}), timeoutMs: 50 });
    expect(hanging).toMatchObject({ project: { value: 'shop' }, production: null, subdomain: null, domainsUnavailable: '`wrangler pages project list` did not answer within 0 s' });
    const signedOut = await detectPagesProject({
      dir,
      env: {},
      run: async () => ({ code: 1, stdout: '', stderr: "In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN environment variable for wrangler to work." }),
    });
    expect(signedOut!.domainsUnavailable).toContain('Wrangler is not signed in (`wrangler login`)');
    // The runner itself stops a program at the deadline.
    const slow = await capturingRunner({ env: process.env })(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: dir, timeoutMs: 200 });
    expect(slow).toMatchObject({ code: 124, stderr: 'timed out after 200 ms' });
  }, 20_000);
});

describe('init --cloudflare generates the secrets (CLI-009)', () => {
  const WORKER = 'https://yomorai.acme.workers.dev';

  it('[CLI-009] stores three generated secrets through stdin, prints none of them, and keeps the token and key in 0600 files', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-cf-'));
    const wrangler = fakeWrangler();
    const r = await cli(['init', '--cloudflare', '--run', '--yes', '--worker-url', WORKER], { cwd: dir, run: wrangler.run });
    expect(r.code, r.all).toBe(0);
    const puts = wrangler.calls.filter((c) => c.command === 'wrangler' && c.args[0] === 'secret');
    expect(puts.map((c) => c.args.join(' '))).toEqual(['secret put SETUP_TOKEN', 'secret put SESSION_SECRET', 'secret put YOMORAI_CREDENTIALS_KEY']);
    const values = puts.map((c) => c.input!.trimEnd());
    for (const v of values) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(values).size).toBe(3);
    // Never in the arguments or the output.
    for (const v of values) {
      expect(r.all).not.toContain(v);
      expect(wrangler.calls.some((c) => c.args.join(' ').includes(v))).toBe(false);
    }
    const keep = join(dir, 'home', '.config', 'yomorai', 'yomorai');
    expect(statSync(keep).mode & 0o777).toBe(0o700);
    for (const [file, value] of [
      ['setup-token', values[0]],
      ['credentials-key', values[2]],
    ] as const) {
      expect(statSync(join(keep, file)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(keep, file), 'utf8').trim()).toBe(value);
    }
    expect(r.stdout).toContain(WORKER + '/setup');
    expect(r.stdout).toMatch(/(pbcopy|xclip|Set-Clipboard).*setup-token/);
    // The order of a new installation: resources, secrets, schema, deploy, the setup page, then doctor.
    expect(wrangler.calls.map((c) => [c.command, ...c.args].slice(0, 3).join(' '))).toEqual([
      'wrangler d1 create',
      'wrangler r2 bucket',
      'wrangler secret put',
      'wrangler secret put',
      'wrangler secret put',
      'wrangler d1 migrations',
      'wrangler deploy',
      'yomorai doctor --url',
    ]);

    // Run again: the key that sealed stored credentials, and the token, are reused, never replaced.
    const again = fakeWrangler();
    expect((await cli(['init', '--cloudflare', '--yes', '--worker-url', WORKER], { cwd: dir, run: again.run })).code).toBe(0);
    const second = again.calls.filter((c) => c.args[0] === 'secret').map((c) => c.input!.trimEnd());
    expect(second[0]).toBe(values[0]);
    expect(second[2]).toBe(values[2]);
    expect(second[1]).not.toBe(values[1]);
  });

  it('[CLI-009] a dry run lists the generated secrets and the setup page, and generates nothing', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-init-cf-'));
    const wrangler = fakeWrangler();
    const r = await cli(['init', '--cloudflare', '--dry-run'], { cwd: dir, run: wrangler.run });
    expect(r.code, r.all).toBe(0);
    for (const name of ['SETUP_TOKEN', 'SESSION_SECRET', 'YOMORAI_CREDENTIALS_KEY']) expect(r.stdout).toContain('wrangler secret put ' + name + '   (value generated, on stdin)');
    expect(r.stdout).toContain('/setup and paste SETUP_TOKEN');
    expect(wrangler.calls).toEqual([]);
    expect(() => statSync(join(dir, 'home', '.config', 'yomorai'))).toThrow();
    expect((await cli(['init', '--cloudflare', '--dry-run', '--run'], { cwd: dir })).code).toBe(2);
  });
});

describe('deploy configuration (DEPLOYOPS-012)', () => {
  const values = { databaseId: DB_ID, vars: { YOMORAI_PLAN: 'paid', LANGFUSE_BASE_URL: 'https://us.cloud.langfuse.com' } };

  it('[DEPLOYOPS-012] generates the deployment configuration from the template and the values, with nothing to report', () => {
    const g = generateDeployConfig(TEMPLATE, values);
    const config = g.config as { d1_databases: { database_id: string }[]; vars: Record<string, string>; migrations: unknown };
    expect(config.d1_databases[0]!.database_id).toBe(DB_ID);
    expect(config.vars).toMatchObject({ YOMORAI_PLAN: 'paid', LANGFUSE_BASE_URL: 'https://us.cloud.langfuse.com', YOMORAI_PROFILE_KEY_VERSION: 'v1' });
    expect(config.migrations).toEqual((parseJsonc(TEMPLATE) as { migrations: unknown }).migrations);
    expect(deployConfigDrift(TEMPLATE, g.text)).toEqual([]);
    expect(g.text.startsWith('// Generated by `yomorai deploy-config`')).toBe(true);
    // No secret in the values file, and not the template's placeholder id.
    expect(DeployValues.safeParse({ ...values, vars: { GITHUB_WEBHOOK_SECRET: 'x' } }).success).toBe(false);
    expect(DeployValues.safeParse({ ...values, vars: { CLOUDFLARE_API_TOKEN: 'x' } }).success).toBe(false);
    expect(DeployValues.safeParse({ databaseId: '00000000-0000-0000-0000-000000000000' }).success).toBe(false);
  });

  it('[DEPLOYOPS-012] keeps a deployment’s own Durable Object migration history and appends a class a release adds', () => {
    // Created before the container and the batch runner existed: a different history from the template's.
    const history = [
      { tag: 'v1', new_sqlite_classes: ['RepoAgent', 'LedgerObject'] },
      { tag: 'v2', new_sqlite_classes: ['PerfRunner'] },
    ];
    const g = generateDeployConfig(TEMPLATE, { ...values, durableObjectMigrations: history });
    expect((g.config as { migrations: unknown }).migrations).toEqual([...history, { tag: 'v3', new_sqlite_classes: ['BatchRunner'] }]);
    expect(g.notes.join(' ')).toContain('BatchRunner');
    expect(deployConfigDrift(TEMPLATE, g.text)).toEqual([]);
    // With the class already applied nothing is appended, and the applied tags are never renumbered.
    const full = generateDeployConfig(TEMPLATE, { ...values, durableObjectMigrations: [...history, { tag: 'v3', new_sqlite_classes: ['BatchRunner'] }] });
    expect((full.config as { migrations: unknown[] }).migrations).toHaveLength(3);
    expect(full.notes).toEqual([]);
    expect([
      ...classesAfter([
        { tag: 'a', new_sqlite_classes: ['A'] },
        { tag: 'b', renamed_classes: [{ from: 'A', to: 'B' }] },
        { tag: 'c', deleted_classes: ['B'] },
      ]),
    ]).toEqual([]);
  });

  it('[DEPLOYOPS-012] doctor names a run_worker_first path, binding or Durable Object class the deployment lacks; deploy-config regenerates the file with it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yomorai-deploy-config-'));
    mkdirSync(join(dir, 'apps', 'worker'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'worker', 'wrangler.jsonc'), TEMPLATE);
    // A hand-made configuration from before a release added /setup, the batch runner and its migration.
    const old = structuredClone(generateDeployConfig(TEMPLATE, { ...values, durableObjectMigrations: [{ tag: 'v1', new_sqlite_classes: ['RepoAgent', 'LedgerObject', 'PerfRunner'] }] }).config) as {
      assets: { run_worker_first: string[] };
      durable_objects: { bindings: { name: string }[] };
      migrations: unknown[];
    };
    old.assets.run_worker_first = old.assets.run_worker_first.filter((p) => !p.startsWith('/setup'));
    old.durable_objects.bindings = old.durable_objects.bindings.filter((b) => b.name !== 'BATCH_RUNNER');
    old.migrations = [{ tag: 'v1', new_sqlite_classes: ['RepoAgent', 'LedgerObject', 'PerfRunner'] }];
    writeFileSync(join(dir, 'apps', 'worker', 'wrangler.deploy.jsonc'), JSON.stringify(old, null, 2));

    const drift = deployConfigDrift(TEMPLATE, JSON.stringify(old));
    expect(drift.map((d) => d.status)).toEqual(['fail', 'fail', 'fail']);
    expect(drift[0]!.message).toContain('/setup, /setup/*');
    expect(drift[1]!.message).toContain('BATCH_RUNNER');
    expect(drift[2]!.message).toContain('BatchRunner');
    expect(drift[2]!.message).toContain('"tag": "v2"');

    const doctor = await cli(['doctor', '--json'], { cwd: dir, run: fakeWrangler().run });
    const check = (JSON.parse(doctor.stdout) as { checks: { name: string; status: string; reason: string }[] }).checks.find((c) => c.name === 'deploy-config')!;
    expect(check.status).toBe('fail');
    expect(check.reason).toContain('/setup');

    // No values file yet: it is made from the hand-made file, keeping its id and migration history.
    const r = await cli(['deploy-config'], { cwd: dir });
    expect(r.code, r.all).toBe(0);
    const written = readFileSync(join(dir, 'apps', 'worker', 'wrangler.values.jsonc'), 'utf8');
    expect(statSync(join(dir, 'apps', 'worker', 'wrangler.values.jsonc')).mode & 0o777).toBe(0o600);
    expect(DeployValues.parse(parseJsonc(written))).toMatchObject({ databaseId: DB_ID, durableObjectMigrations: [{ tag: 'v1' }] });
    const regenerated = readFileSync(join(dir, 'apps', 'worker', 'wrangler.deploy.jsonc'), 'utf8');
    expect(deployConfigDrift(TEMPLATE, regenerated)).toEqual([]);
    const config = parseJsonc(regenerated) as { assets: { run_worker_first: string[] }; migrations: unknown[] };
    expect(config.assets.run_worker_first).toEqual(expect.arrayContaining(['/setup', '/setup/*']));
    expect(config.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['RepoAgent', 'LedgerObject', 'PerfRunner'] },
      { tag: 'v2', new_sqlite_classes: ['BatchRunner'] },
    ]);
    expect(r.stdout).toContain('BatchRunner');
    expect((await cli(['deploy-config', '--check'], { cwd: dir })).code).toBe(0);
    const after = await cli(['doctor', '--json'], { cwd: dir, run: fakeWrangler().run });
    expect((JSON.parse(after.stdout) as { checks: { name: string; status: string }[] }).checks.find((c) => c.name === 'deploy-config')).toMatchObject({ status: 'pass' });
  }, 60_000);
});

describe('a local review of an unverifiable preview (DEPLOY-008)', () => {
  const refusing: BrowserProvider = {
    name: 'refusing',
    async execute() {
      throw new Error('no browser in this test');
    },
    async close() {},
  };
  const SHA = 'b'.repeat(40);
  const site = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    return new Response(url.pathname === '/build-id' ? SHA : '<!doctype html><title>shop</title>');
  }) as typeof fetch;
  const review = (loaded: Awaited<ReturnType<typeof validateConfig>> | null) =>
    runLocalReview({ io: { env: {}, fetch: site }, productionUrl: 'https://app.example.com', previewUrl: 'https://preview.example.com', loaded, browser: refusing, performance: null, noModels: true });

  it('[DEPLOY-008] yomorai review warns that the preview commit is unverified without buildIdPath, and not with it', async () => {
    const blind = await review(null);
    expect(blind.notes).toContainEqual(expect.stringMatching(/^The preview's commit is unverified: environments\.preview\.readiness\.buildIdPath is not set/));
    const config = (buildIdPath: string) => ({
      version: 1,
      environments: {
        production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
        preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }], readiness: { buildIdPath } },
      },
      routes: { include: [{ path: '/', critical: true }] },
      defaultViewports: ['desktop-1440'],
    });
    const verified = await review(await validateConfig(config('/build-id')));
    expect(verified.notes.some((n) => n.includes('unverified'))).toBe(false);
    const unreadable = await review(await validateConfig(config('/missing-build-id.json')));
    expect(unreadable.notes).toContainEqual(expect.stringContaining('/missing-build-id.json did not return a commit SHA'));
  }, 60_000);
});
