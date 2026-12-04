/**
 * The CLI as a separate process and against the real deployment API
 * (deployment.ts), and the same engine hosted by the orchestrator on the
 * Cloudflare storage adapters.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Finding, SPEND_NOTICE, SpendView, RepoConfig, type Deployment, type PullRequestInfo } from '@yomorai/schemas';
import { runCli } from '../../apps/cli/src/program.ts';
import { runLocalReview, type LocalReviewResult } from '../../apps/cli/src/local.ts';
import { normalizeFindings } from '../../apps/cli/src/parity.ts';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { SHA_BASE, SHA_HEAD } from '../e2e/review.ts';
import { serveVariant, type SampleServer } from '../e2e/sample.ts';
import { startDeployment, type TestDeployment } from './deployment.ts';
import { recordingProvider, replayingProvider, reviewThroughOrchestrator } from './parity-harness.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'yomorai-cli-contract-'));
let baseline: SampleServer;
let regression: SampleServer;
const closers: (() => Promise<unknown>)[] = [];

/** Runs the published `yomorai` entry point in its own process. */
function cliProcess(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Node, as users run it: the entry point loads the sources through tsx (the test runner may be Bun).
    const child = spawn('node', [join(root, 'apps/cli/src/bin.ts'), ...args], { cwd: tmp, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function cliInProcess(args: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, env: { HOME: join(tmp, 'home'), ...env }, cwd: tmp, fetch });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

beforeAll(async () => {
  [baseline, regression] = await Promise.all([serveVariant('baseline', SHA_BASE), serveVariant('functional-regression', SHA_HEAD)]);
}, 240_000);

afterAll(async () => {
  for (const close of closers.reverse()) await close().catch(() => {});
  await Promise.all([baseline?.close(), regression?.close()]);
  rmSync(tmp, { recursive: true, force: true });
});

describe('the CLI process', () => {
  it('[CLI-002] review --categories visual in its own process runs only visual analysis and reports the rest as not_requested', async () => {
    const r = await cliProcess([
      'review',
      '--production',
      baseline.url,
      '--preview',
      regression.url,
      '--routes',
      '/products',
      '--viewports',
      'desktop-1440',
      '--categories',
      'visual',
      '--no-models',
      '--json',
      '--data-dir',
      join(tmp, 'data'),
    ]);
    const json = JSON.parse(r.stdout) as { status: string; categories: Record<string, { status: string }>; findings: unknown[] };
    expect(json.status, r.stderr).toBe('succeeded');
    expect(json.categories.visual!.status).not.toBe('not_requested');
    for (const c of ['dom', 'accessibility', 'functional', 'performance', 'runtime']) expect(json.categories[c]!.status, c).toBe('not_requested');
    const findings = z.array(Finding).parse(json.findings);
    expect(findings.every((f) => f.category === 'visual')).toBe(true);
    // The broken modal is a functional finding; it was not looked for.
    expect(findings.some((f) => f.observation.kind === 'broken_modal')).toBe(false);
    expect([0, 1]).toContain(r.code);
  }, 300_000);

  it('[BUDGET-008] when yomorai review finishes it prints the total, per category and per model, with the price table date and the estimate notice; spend reads it back', async () => {
    const dataDir = join(tmp, 'data-spend');
    const r = await cliProcess([
      'review',
      '--production',
      baseline.url,
      '--preview',
      regression.url,
      '--routes',
      '/products',
      '--viewports',
      'desktop-1440',
      '--categories',
      'visual',
      '--no-models',
      '--data-dir',
      dataDir,
    ]);
    expect([0, 1], r.stderr).toContain(r.code);
    expect(r.stdout).toMatch(/Cost \(review rev_[^)]*\): \$\d/);
    expect(r.stdout).toMatch(/by category: .*browser \$/);
    expect(r.stdout).toContain('Price table 2026-12-04.1 (2026-12-04)');
    expect(r.stdout).toContain(SPEND_NOTICE);
    const id = /Review (rev_[A-Za-z0-9_-]+)/.exec(r.stdout)![1]!;
    const json = await cliProcess(['spend', id, '--json', '--data-dir', dataDir]);
    expect(json.code, json.stderr).toBe(0);
    expect(SpendView.parse(JSON.parse(json.stdout))).toMatchObject({ scope: { kind: 'review', id }, verified: true, notice: SPEND_NOTICE });
  }, 300_000);

  it('[CLI-001] every command of the process answers --help, naming its machine-readable --json output', async () => {
    for (const command of [['init'], ['connect'], ['doctor'], ['review'], ['status'], ['findings'], ['evidence', 'export'], ['tests', 'generate'], ['approve'], ['audit', 'verify']]) {
      const r = await cliProcess([...command, '--help']);
      expect(r.code, command.join(' ')).toBe(0);
      expect(r.stdout, command.join(' ')).toContain('Usage: yomorai ' + command.join(' '));
      expect(r.stdout, command.join(' ')).toContain('--json');
    }
  }, 120_000);
});

describe('remote mode against the deployment API', () => {
  let d: TestDeployment;
  let token: string;
  let reviewId: string;
  beforeAll(async () => {
    const browser = localChromiumProvider();
    const config = RepoConfig.parse({
      version: 1,
      environments: {
        production: { origins: [new URL(baseline.url).origin], discovery: [{ type: 'static', url: baseline.url }] },
        preview: { origins: [new URL(regression.url).origin], discovery: [{ type: 'static', url: regression.url }] },
      },
      routes: { discover: [], include: [{ path: '/products', critical: true }] },
      defaultViewports: ['desktop-1440'],
    });
    const pr: PullRequestInfo = {
      repository: 'acme/shop',
      number: 12,
      title: 'Filters',
      body: '',
      labels: [],
      author: 'dev-ada',
      baseRef: 'main',
      baseSha: SHA_BASE,
      headSha: SHA_HEAD,
      isFork: false,
      isDraft: false,
      files: [],
    };
    const dep = (environment: 'production' | 'preview', url: string, sha: string): Deployment => ({
      environment,
      url,
      provider: 'static',
      deploymentId: environment,
      sha,
      source: 'configured',
      readyAt: null,
    });
    d = await startDeployment({
      repository: 'acme/shop',
      config,
      browser,
      pulls: [pr],
      deployments: () => ({ production: dep('production', baseline.url, SHA_BASE), preview: dep('preview', regression.url, SHA_HEAD) }),
      permissions: { 'maint-mia': 'admin' },
    });
    closers.push(
      () => d.close(),
      () => browser.close(),
    );
    token = await d.token('maint-mia', ['read', 'review']);
    const started = await cliInProcess(['review', '--remote', '--repo', 'acme/shop', '--pr', '12', '--json'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token });
    reviewId = (JSON.parse(started.stdout) as { reviewId: string }).reviewId;
    expect((await d.as('maint-mia', 'POST', '/api/reviews/' + reviewId + '/approve', { sha: SHA_HEAD })).status).toBe(200);
    await d.idle();
  }, 300_000);

  it('[CLI-001] findings <id> --remote --json validates against the published Finding schema and matches the API', async () => {
    const r = await cliProcess(['findings', reviewId, '--remote', '--json'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token });
    expect(r.code, r.stderr).toBe(0);
    const findings = z.array(Finding).parse(JSON.parse(r.stdout));
    expect(findings.some((f) => f.observation.kind === 'broken_modal' && f.classification === 'confirmed_regression')).toBe(true);
    const fromApi = (await (await d.as('maint-mia', 'GET', '/api/reviews/' + reviewId + '/findings')).json()) as Finding[];
    expect(findings).toEqual(fromApi);
    const status = await cliProcess(['status', reviewId, '--remote', '--json'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token });
    expect(JSON.parse(status.stdout)).toMatchObject({ mode: 'remote', reviewId, state: 'succeeded' });
  }, 60_000);

  it("[BUDGET-008] spend <id> --remote and spend --remote show the API's view, with the price table date and the estimate notice", async () => {
    const r = await cliProcess(['spend', reviewId, '--remote', '--json'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token });
    expect(r.code, r.stderr).toBe(0);
    const view = SpendView.parse(JSON.parse(r.stdout));
    const fromApi = SpendView.parse(await (await d.as('maint-mia', 'GET', '/api/reviews/' + reviewId + '/spend')).json());
    expect(view).toEqual(fromApi);
    expect(view.totals.byCategory.browser).toBeGreaterThan(0);
    expect(view.notice).toBe(SPEND_NOTICE);
    const text = await cliProcess(['spend', reviewId, '--remote'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token });
    expect(text.stdout).toContain('Price table ' + view.priceTable.version + ' (' + view.priceTable.date + ')');
    expect(text.stdout).toContain(SPEND_NOTICE);
    const repo = SpendView.parse(JSON.parse((await cliProcess(['spend', '--remote', '--repo', 'acme/shop', '--json'], { YOMORAI_URL: d.url, YOMORAI_TOKEN: token })).stdout));
    expect(repo.scope).toMatchObject({ kind: 'repository', id: 'acme/shop' });
    expect(repo.totals.totalMicros).toBeGreaterThanOrEqual(view.totals.totalMicros);
  }, 60_000);
});

describe('one engine on the Cloudflare storage adapters', () => {
  it('[CLI-005] identical evidence reviewed by the CLI and by the orchestrator on D1 and R2 adapters gives equal findings', async () => {
    const recorder = recordingProvider(localChromiumProvider());
    closers.push(() => recorder.close());
    let config!: RepoConfig;
    let deployments!: { production: Deployment; preview: Deployment };
    const cli: LocalReviewResult = await runLocalReview({
      io: { env: {}, fetch },
      productionUrl: baseline.url,
      previewUrl: regression.url,
      loaded: null,
      scope: { routes: ['/products'], viewports: ['desktop-1440'] },
      noModels: true,
      performance: null,
      browser: recorder,
      withEngine: async (engine, id) => {
        config = (await engine.store.getConfig(engine.coordinator.snapshot().repository))!.config;
        const all = await engine.store.listDeployments(id);
        deployments = { production: all.find((x) => x.environment === 'production')!, preview: all.find((x) => x.environment === 'preview')! };
      },
    });
    expect(cli.status, cli.reason ?? '').toBe('succeeded');
    const t = cli.review!.target;
    const pr: PullRequestInfo = {
      repository: t.repository,
      number: t.prNumber,
      title: '',
      body: '',
      labels: [],
      author: 'unknown',
      baseRef: 'unknown',
      baseSha: t.baseSha,
      headSha: t.headSha,
      isFork: false,
      isDraft: false,
      files: [],
    };
    const run = await reviewThroughOrchestrator({
      config,
      pr,
      deployments,
      browser: replayingProvider(recorder.name, recorder.recorded),
      only: { routes: ['/products'], viewports: ['desktop-1440'] },
      storage: 'cloudflare',
    });
    expect(run.outcome.status, run.outcome.reason).toBe('succeeded');
    const a = normalizeFindings(cli.findings);
    expect(a.length).toBeGreaterThan(0);
    expect(normalizeFindings(run.outcome.report!.findings)).toEqual(a);
    // The orchestrator stored what it decided, on the D1 adapter, and published one result.
    expect(normalizeFindings(await run.store.listFindings(run.outcome.report!.reviewId))).toEqual(a);
    expect(run.github.checkRuns.filter((c) => c.status === 'completed' && c.headSha === t.headSha)).toHaveLength(1);
  }, 300_000);
});
