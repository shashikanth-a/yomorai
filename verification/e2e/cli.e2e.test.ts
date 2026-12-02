/**
 * The command-line interface, run in-process against locally served variants
 * of the sample application. One route and no models keep the file short.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLocalEngine } from '@yomorai/adapters-node';
import { loadConfig } from '@yomorai/core';
import { Finding, type PullRequestInfo } from '@yomorai/schemas';
import { verifyExport } from '@yomorai/storage';
import { normalizeFindings } from '../../apps/cli/src/parity.ts';
import { runCli, type Io } from '../../apps/cli/src/program.ts';
import { SHA_BASE, SHA_HEAD } from './review.ts';
import { serveVariant, type SampleServer } from './sample.ts';

const ROUTE = '/products';
const root = mkdtempSync(join(tmpdir(), 'yomorai-cli-'));
let production: SampleServer;
let regression: SampleServer;
let noise: SampleServer;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  commands: string[];
}

async function cli(args: string[], over: Partial<Io> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const commands: string[] = [];
  const code = await runCli(args, {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    env: { HOME: join(root, 'home') },
    cwd: root,
    fetch,
    run: async (command, a) => {
      commands.push([command, ...a].join(' '));
      return { code: 0, stdout: '', stderr: '' };
    },
    confirm: async () => false,
    ...over,
  });
  return { code, stdout: out.join(''), stderr: err.join(''), commands };
}

const configYaml = (productionUrl: string, previewUrl: string, extra = ''): string => `version: 1
environments:
  production:
    origins: ['${new URL(productionUrl).origin}']
    discovery: [{ type: static, url: '${productionUrl}' }]
    readiness: { buildIdPath: /build-id }
  preview:
    origins: ['${new URL(previewUrl).origin}']
    discovery: [{ type: static, url: '${previewUrl}' }]
    readiness: { buildIdPath: /build-id }
routes:
  framework: react-router
  include: [{ path: ${ROUTE}, critical: true }]
defaultViewports: [desktop-1440]
${extra}`;

function project(name: string, yaml: string): { cwd: string; config: string; data: string } {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'yomorai.config.yaml'), yaml);
  return { cwd, config: join(cwd, 'yomorai.config.yaml'), data: join(cwd, '.yomorai', 'data') };
}

const reviewArgs = (preview: SampleServer, extra: string[] = []): string[] => [
  'review',
  '--production',
  production.url,
  '--preview',
  preview.url,
  '--routes',
  ROUTE,
  '--no-models',
  '--json',
  ...extra,
];

let reg: { cwd: string; config: string; data: string };
let regRun: Run;
let regJson: {
  reviewId: string;
  status: string;
  exitCode: number;
  findings: unknown[];
  categories: Record<string, { status: string }>;
  intent: { source: string; uncertainty: string };
  notes: string[];
  allowlisted: unknown[];
};

beforeAll(async () => {
  [production, regression, noise] = await Promise.all([serveVariant('baseline', SHA_BASE), serveVariant('functional-regression', SHA_HEAD), serveVariant('noise-only', 'c'.repeat(40))]);
  reg = project('regression', configYaml(production.url, regression.url));
  regRun = await cli(reviewArgs(regression), { cwd: reg.cwd });
  regJson = JSON.parse(regRun.stdout);
});

afterAll(async () => {
  await Promise.all([production?.close(), regression?.close(), noise?.close()]);
  rmSync(root, { recursive: true, force: true });
});

describe('yomorai review (local)', () => {
  it('[CLI-002, CLI-004] exits 1 when a regression at or above the threshold is found, with stage progress on stderr', () => {
    expect(regRun.code).toBe(1);
    expect(regJson.status).toBe('succeeded');
    expect(regJson.exitCode).toBe(1);
    expect(regRun.stderr).toContain('[execute_preview] running');
    expect(regRun.stderr).toContain('[report] succeeded');
    // No pull request was read: intent is unknown and said to be.
    expect(regJson.intent).toEqual({ source: 'none', uncertainty: 'high' });
    expect(regJson.notes.join('\n')).toMatch(/intent of this change is unknown/);
  });

  it('[CLI-001] findings --json validates against the published Finding schema and contains the broken modal', async () => {
    const r = await cli(['findings', regJson.reviewId, '--json'], { cwd: reg.cwd });
    expect(r.code).toBe(0);
    const findings = z.array(Finding).parse(JSON.parse(r.stdout));
    expect(findings.some((f) => f.observation.kind === 'broken_modal' && f.classification === 'confirmed_regression' && f.route === ROUTE)).toBe(true);
    const filtered = await cli(['findings', regJson.reviewId, '--json', '--classification', 'confirmed_regression'], { cwd: reg.cwd });
    const only = z.array(Finding).parse(JSON.parse(filtered.stdout));
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((f) => f.classification === 'confirmed_regression')).toBe(true);
    const human = await cli(['status', regJson.reviewId], { cwd: reg.cwd });
    expect(human.stdout).toContain('State: succeeded');
  });

  it('[CLI-001] every command answers --help', async () => {
    for (const command of [['init'], ['connect'], ['doctor'], ['review'], ['status'], ['findings'], ['evidence', 'export'], ['tests', 'generate'], ['approve'], ['audit', 'verify'], ['serve']]) {
      const r = await cli([...command, '--help']);
      expect(r.code, command.join(' ')).toBe(0);
      expect(r.stdout, command.join(' ')).toContain('Usage: yomorai ' + command.join(' '));
      expect(r.stdout, command.join(' ')).toContain('--json');
    }
  });

  it('[CLI-005] the CLI and the engine called directly produce equal findings for the same inputs', async () => {
    const { config } = await loadConfig(configYaml(production.url, regression.url));
    const engine = await createLocalEngine({ repository: 'local/review', config, configVersion: 'parity' });
    const pr: PullRequestInfo = {
      repository: 'local/review',
      number: 0,
      title: '',
      body: '',
      labels: [],
      author: 'unknown',
      baseRef: 'unknown',
      baseSha: SHA_BASE,
      headSha: SHA_HEAD,
      isFork: false,
      isDraft: false,
      files: [],
    };
    const deployment = (environment: 'production' | 'preview', s: SampleServer, sha: string) => ({
      environment,
      url: s.url,
      provider: 'static',
      deploymentId: 'direct-' + environment,
      sha,
      source: 'test',
      readyAt: null,
    });
    try {
      const direct = await engine.review({
        pr,
        deployments: { production: deployment('production', production, SHA_BASE), preview: deployment('preview', regression, SHA_HEAD) },
        files: {},
        only: { routes: [ROUTE] },
      });
      expect(direct.status).toBe('succeeded');
      const viaCli = z.array(Finding).parse(regJson.findings);
      expect(viaCli.length).toBeGreaterThan(0);
      // Each host captured its own evidence from live pages, so what merely varied between loads is left out.
      const a = normalizeFindings(viaCli, { comparable: true });
      const b = normalizeFindings(direct.report!.findings, { comparable: true });
      expect(a.length).toBeGreaterThan(0);
      expect(a).toEqual(b);
      expect(JSON.stringify(a)).not.toMatch(/\b(ev|rev|ex)_[0-9a-z]{8,}\b/);
    } finally {
      await engine.close();
    }
  });

  it('[CLI-004] exits 0 when only noise differs', async () => {
    const p = project('noise', configYaml(production.url, noise.url));
    const r = await cli(reviewArgs(noise), { cwd: p.cwd });
    const json = JSON.parse(r.stdout);
    expect(json.status).toBe('succeeded');
    expect(json.failingFindingIds).toEqual([]);
    expect(r.code).toBe(0);
  });

  it('[CLI-002] --categories visual runs only visual analysis and reports the others as not_requested', async () => {
    // No configuration file here: the origins are added to the allowlists for this run, and the output says so.
    const cwd = join(root, 'visual-only');
    mkdirSync(cwd, { recursive: true });
    const r = await cli(reviewArgs(regression, ['--categories', 'visual', '--viewports', 'desktop-1440']), { cwd });
    const json = JSON.parse(r.stdout);
    expect(json.status).toBe('succeeded');
    expect(json.categories.visual.status).not.toBe('not_requested');
    for (const c of ['dom', 'accessibility', 'functional', 'performance', 'runtime']) expect(json.categories[c].status, c).toBe('not_requested');
    expect(
      z
        .array(Finding)
        .parse(json.findings)
        .every((f) => f.category === 'visual'),
    ).toBe(true);
    expect(json.allowlisted).toHaveLength(2);
    expect(json.notes.join('\n')).toContain('origin allowlist for this run');
  });

  it('[CLI-004] an unreachable preview exits 3 and names the failing stage', async () => {
    const p = project('unreachable', configYaml(production.url, 'http://127.0.0.1:9'));
    const r = await cli(['review', '--production', production.url, '--preview', 'http://127.0.0.1:9', '--routes', ROUTE, '--no-models'], { cwd: p.cwd });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('at stage discover_deployments');
    expect(r.stderr).toContain('[discover_deployments] failed deployment_not_ready');
    const json = await cli(['review', '--production', production.url, '--preview', 'http://127.0.0.1:9', '--no-models', '--json'], { cwd: p.cwd });
    expect(JSON.parse(json.stdout)).toMatchObject({ status: 'failed', failedStage: 'discover_deployments', exitCode: 3 });
  });

  it('[CLI-004] an invalid configuration exits 2', async () => {
    const p = project('invalid', 'version: 1\nenvironments:\n  production:\n    origins: [not-an-origin]\n');
    const r = await cli(reviewArgs(regression), { cwd: p.cwd });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('invalid_config');
    expect((await cli(['review', '--production', production.url, '--preview', regression.url, '--categories', 'smell'], { cwd: p.cwd })).code).toBe(2);
    expect((await cli(['review', '--preview', regression.url])).code).toBe(2);
  });
});

describe('local state', () => {
  it('[STORE-005] evidence export writes an archive whose hashes verify, and a corrupted archive is detected', async () => {
    const tar = join(reg.cwd, 'out', 'review.tar');
    const r = await cli(['evidence', 'export', regJson.reviewId, '--out', tar, '--json'], { cwd: reg.cwd });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ verified: true, mismatches: [] });
    const bytes = new Uint8Array(readFileSync(tar));
    const check = await verifyExport(bytes);
    expect(check.ok).toBe(true);
    expect(check.manifest!.files.some((f) => f.kind === 'screenshot')).toBe(true);

    // Flip one byte inside the last file's content.
    const damaged = bytes.slice();
    const at = damaged.length - 1024 - 512 - 16;
    damaged[at] = damaged[at]! ^ 0xff;
    const bad = join(reg.cwd, 'out', 'damaged.tar');
    writeFileSync(bad, damaged);
    expect((await verifyExport(damaged)).ok).toBe(false);
    const verify = await cli(['evidence', 'verify', bad], { cwd: reg.cwd });
    expect(verify.code).toBe(1);
    expect(verify.stdout).toMatch(/hash_mismatch|size_mismatch|archive_unreadable/);
    expect((await cli(['evidence', 'export', 'rev_unknown', '--out', tar], { cwd: reg.cwd })).code).toBe(2);
  });

  it('[AUDIT-003] audit verify passes, and reports the position of the break after a record is altered in the database', async () => {
    const ok = await cli(['audit', 'verify', '--json'], { cwd: reg.cwd });
    expect(ok.code).toBe(0);
    const verified = JSON.parse(ok.stdout) as { ok: boolean; records: number };
    expect(verified.ok).toBe(true);
    expect(verified.records).toBeGreaterThanOrEqual(2);

    const db = new DatabaseSync(join(reg.data, 'yomorai.sqlite'));
    db.exec('DROP TRIGGER audit_no_update');
    db.prepare('UPDATE audit_log SET reason = ? WHERE seq = 2').run('rewritten after the fact');
    db.close();
    const broken = await cli(['audit', 'verify'], { cwd: reg.cwd });
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain('BROKEN at record 2');
    expect(JSON.parse((await cli(['audit', 'verify', '--json'], { cwd: reg.cwd })).stdout)).toMatchObject({ ok: false, brokenAtSeq: 2 });
  });
});

describe('yomorai init and doctor', () => {
  it('[CLI-001] init writes a configuration that loadConfig accepts, and does not overwrite it', async () => {
    const cwd = join(root, 'init');
    mkdirSync(cwd, { recursive: true });
    const r = await cli(['init', '--repo', 'acme/shop'], { cwd });
    expect(r.code).toBe(0);
    const { config } = await loadConfig(readFileSync(join(cwd, 'yomorai.config.yaml'), 'utf8'));
    expect(config.environments.production.origins).toEqual(['https://app.example.com']);
    expect(config.defaultViewports).toEqual(['desktop-1440', 'mobile-390']);
    expect(JSON.parse(readFileSync(join(cwd, '.yomorai', 'project.json'), 'utf8'))).toEqual({ repository: 'acme/shop' });
    expect((await cli(['init'], { cwd })).code).toBe(2);
    expect((await cli(['init', '--force'], { cwd })).code).toBe(0);
  });

  it('[DEPLOYOPS-002] init --cloudflare --dry-run lists every provisioning step and runs nothing', async () => {
    const cwd = join(root, 'cloudflare');
    mkdirSync(cwd, { recursive: true });
    const r = await cli(['init', '--cloudflare', '--dry-run'], { cwd });
    expect(r.code).toBe(0);
    expect(r.commands).toEqual([]);
    for (const expected of [
      'GitHub App manifest',
      '"hook_attributes"',
      'wrangler d1 create yomorai',
      'wrangler r2 bucket create yomorai-evidence',
      'wrangler secret put SETUP_TOKEN',
      'wrangler secret put SESSION_SECRET',
      'wrangler secret put YOMORAI_CREDENTIALS_KEY',
      '/setup and paste SETUP_TOKEN',
      'wrangler d1 migrations apply yomorai --remote',
      'wrangler deploy',
      'Workflows, Durable Objects, Browser Run and Workers AI',
      'yomorai doctor',
    ]) {
      expect(r.stdout, expected).toContain(expected);
    }
    // A dry run writes nothing either.
    expect(() => readFileSync(join(cwd, 'yomorai.config.yaml'))).toThrow();

    // Without --dry-run every step that creates a resource is confirmed first; declining runs only the final check.
    const asked: string[] = [];
    const declined = await cli(['init', '--cloudflare', '--worker-url', 'https://yomorai.example.workers.dev'], { cwd, confirm: async (q) => (asked.push(q), false) });
    expect(declined.code).toBe(0);
    // d1, r2, the three generated secrets, migrations and deploy.
    expect(asked.length).toBe(7);
    expect(declined.commands).toEqual(['yomorai doctor --url https://yomorai.example.workers.dev']);
    expect(JSON.parse(readFileSync(join(cwd, '.yomorai', 'github-app-manifest.json'), 'utf8')).hook_attributes.url).toBe('https://yomorai.example.workers.dev/webhooks/github');
  });

  it('[MODEL-002, CLI-001] doctor --json reports each check and fails on a configured model the provider does not list', async () => {
    const models = 'models:\n  reasoning:\n    provider: openai-compatible\n    endpoint: https://models.test/v1\n    model: missing-model-9\n    apiKeySecret: TEST_MODEL_KEY\n';
    const p = project('doctor', configYaml(production.url, regression.url, models));
    const requested: string[] = [];
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://models.test/')) return fetch(input, init);
      requested.push(url);
      return new Response(JSON.stringify({ data: [{ id: 'another-model' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const r = await cli(['doctor', '--json'], { cwd: p.cwd, fetch: fakeFetch, env: { HOME: join(root, 'home'), TEST_MODEL_KEY: 'key-that-must-not-appear-1234' } });
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout) as { ok: boolean; checks: { name: string; status: string; reason: string }[] };
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => c.name)).toEqual([
      'node',
      'config',
      'chromium',
      'lighthouse',
      'model:visual',
      'model:reasoning',
      'price:reasoning',
      'price:linker',
      'model:profiles',
      'tracing:limits',
      'tracing',
      'deployment',
      'java',
      'tla-tools',
    ]);
    for (const c of report.checks) {
      expect(['pass', 'warn', 'fail']).toContain(c.status);
      expect(c.reason.length).toBeGreaterThan(0);
    }
    const model = report.checks.find((c) => c.name === 'model:reasoning')!;
    expect(model.status).toBe('fail');
    expect(model.reason).toContain('missing-model-9');
    expect(requested).toEqual(['https://models.test/v1/models']);
    expect(report.checks.find((c) => c.name === 'chromium')!.status).toBe('pass');
    expect(report.checks.find((c) => c.name === 'config')!.status).toBe('pass');
    expect(r.stdout + r.stderr).not.toContain('key-that-must-not-appear-1234');
  });
});
