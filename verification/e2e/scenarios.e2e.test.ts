/**
 * Scenario planning end to end: real reviews of the sample application by the
 * real engine in local Chromium, checked through what the engine stored and
 * what the report says.
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import { renderComment, scenarioStatusLabel } from '@yomorai/reporting';
import { ReviewReport, Scenario, type PullRequestInfo, type RepoConfigInput } from '@yomorai/schemas';
import { createLocalEngine, type LocalEngine } from '../../packages/adapters-node/src/local.ts';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { SHA_BASE, SHA_HEAD, sampleConfig } from './review.ts';
import { mutating, serveVariant, type SampleServer } from './sample.ts';

/**
 * Production as an older deployment on a host without a single-page fallback:
 * it predates the pricing page, so a request for that document is answered 404.
 * Everything else is the baseline build, unchanged.
 */
async function withoutRoute(upstream: SampleServer, missing: string): Promise<{ url: string; close(): Promise<void> }> {
  const target = new URL(upstream.url);
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === missing) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Not found</title><h1>Not found</h1>');
      return;
    }
    const forward = httpRequest({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    forward.on('error', () => res.writeHead(502).end());
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
}

const pr: PullRequestInfo = {
  repository: 'larkspur/shop',
  number: 31,
  title: 'Add a pricing page',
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

/** The comment as read: Markdown escapes removed. */
const unescaped = (markdown: string) => markdown.replace(/\\(.)/g, '$1');

/**
 * The comment's "not compared" row for one status: one line per reason,
 * `- **<status label>**: <page>, <page> — <reason>`, each page its name and route.
 */
function statusRow(comment: string, status: string): string {
  const prefix = '- **' + scenarioStatusLabel(status) + '**: ';
  const rows = comment.split('\n').filter((l) => l.startsWith(prefix));
  expect(rows, status).toHaveLength(1);
  return rows[0]!.slice(prefix.length);
}

let browser: BrowserProvider;
let baseline: SampleServer;
let preview: SampleServer;
let production: { url: string; close(): Promise<void> };
const engines: LocalEngine[] = [];

async function review(config: Partial<RepoConfigInput>, only?: { categories?: ('functional' | 'visual')[] }) {
  const engine = await createLocalEngine({
    repository: pr.repository,
    config: sampleConfig({ production: production.url, preview: preview.url }, config),
    configVersion: 'scenarios',
    actor: 'local:reviewer',
    browser,
  });
  engines.push(engine);
  const deployment = (environment: 'production' | 'preview', url: string, sha: string) => ({
    environment,
    url,
    provider: 'static',
    deploymentId: environment + '-scenarios',
    sha,
    source: 'test',
    readyAt: null,
  });
  const outcome = await engine.review({
    pr,
    deployments: { production: deployment('production', production.url, SHA_BASE), preview: deployment('preview', preview.url, SHA_HEAD) },
    files: {},
    ...(only ? { only } : {}),
  });
  expect(outcome.status, outcome.reason).toBe('succeeded');
  const report = ReviewReport.parse(outcome.report);
  const stored = (await engine.store.listScenarios(outcome.reviewId)).map((s) => Scenario.parse(s));
  const evidence = await engine.store.listEvidence(outcome.reviewId);
  return { engine, outcome, report, stored, evidence };
}

beforeAll(async () => {
  browser = localChromiumProvider();
  [baseline, preview] = await Promise.all([serveVariant('baseline', SHA_BASE), serveVariant('baseline', SHA_HEAD)]);
  production = await withoutRoute(baseline, '/pricing');
});

afterAll(async () => {
  await Promise.all(engines.map((e) => e.close()));
  await browser?.close();
  await Promise.all([production?.close(), baseline?.close(), preview?.close()]);
});

describe('environment equivalence and preconditions', () => {
  let r: Awaited<ReturnType<typeof review>>;
  beforeAll(async () => {
    baseline.reset();
    r = await review({
      routes: { discover: [], include: [] },
      environments: {
        production: { origins: [new URL(production.url).origin], discovery: [{ type: 'static', url: production.url }] },
        preview: { origins: [new URL(preview.url).origin], discovery: [{ type: 'static', url: preview.url }], readiness: { buildIdPath: '/build-id' }, seedSets: ['demo-orders'] },
      },
      scenarios: [
        { id: 'home', route: '/', steps: [{ action: 'navigate', path: '/' }] },
        { id: 'pricing', route: '/pricing', steps: [{ action: 'navigate', path: '/pricing' }] },
        {
          id: 'order-history',
          name: 'Order history',
          route: '/products',
          requires: ['demo-orders'],
          steps: [
            { action: 'navigate', path: '/products' },
            { action: 'click', target: { role: 'button', name: 'Open filters' } },
          ],
        },
      ],
    });
  }, 300_000);

  it('[SCEN-002] a route production does not serve is run in preview only and reported without a comparison claim', () => {
    const pricing = r.stored.find((s) => s.route === '/pricing' && s.sources.includes('configured'))!;
    expect(pricing.status).toBe('preview_only');
    const ofPricing = r.evidence.filter((e) => e.metadata.scenarioId === pricing.id);
    // It did run in preview, and production was tried once: the navigation failed and nothing more was attempted there.
    expect(ofPricing.some((e) => e.metadata.environment === 'preview' && e.kind === 'screenshot')).toBe(true);
    const prodSteps = ofPricing.filter((e) => e.metadata.environment === 'production' && e.kind === 'step_outcomes');
    expect(prodSteps.map((e) => e.metadata.pass)).toEqual([1]);
    // No finding about the route rests on production evidence: nothing claims a comparison.
    const onPricing = r.report.findings.filter((f) => f.route === '/pricing');
    expect(onPricing.every((f) => f.productionEvidence.length === 0)).toBe(true);
    expect(r.report.scenarios.find((s) => s.id === pricing.id)!.status).toBe('preview_only');
    const comment = unescaped(renderComment(r.report));
    // Its row: the status label, the scenario by name and route, and why production was not compared.
    const row = statusRow(comment, 'preview_only');
    expect(row).toContain('pricing (`/pricing`)');
    expect(row).toMatch(/ — the route could not be opened in production \(navigation to \/pricing was answered with HTTP 404\)/);
  });

  it('[SCEN-002] scenarios that ran in both environments ran the same definition with the same viewport and browser', () => {
    const compared = r.stored.filter((s) => s.status === 'compared');
    expect(compared.length).toBeGreaterThan(0);
    for (const s of compared) {
      const steps = r.evidence.filter((e) => e.metadata.scenarioId === s.id && e.kind === 'step_outcomes');
      const envs = new Set(steps.map((e) => e.metadata.environment));
      expect(envs, s.id).toEqual(new Set(['production', 'preview']));
      expect(new Set(steps.map((e) => e.metadata.viewport)), s.id).toEqual(new Set([s.viewport]));
      expect(new Set(steps.map((e) => e.metadata.browserVersion)).size, s.id).toBe(1);
      // The origin is the only difference.
      expect(new Set(steps.map((e) => e.metadata.route)), s.id).toEqual(new Set([s.route]));
    }
  });

  it('[SCEN-009] a scenario needing a seed set production does not declare runs in preview only and is reported precondition_unavailable', () => {
    const orders = r.stored.find((s) => s.name === 'Order history')!;
    expect(orders.requires).toEqual(['demo-orders']);
    expect(orders.status).toBe('precondition_unavailable');
    const ofOrders = r.evidence.filter((e) => e.metadata.scenarioId === orders.id);
    expect(ofOrders.some((e) => e.metadata.environment === 'preview')).toBe(true);
    expect(ofOrders.filter((e) => e.metadata.environment === 'production')).toEqual([]);
    const row = statusRow(unescaped(renderComment(r.report)), 'precondition_unavailable');
    expect(row).toContain('Order history (`/products`)');
    expect(row).toContain(' — production does not provide seed set demo-orders');
    // Nothing was created, changed or deleted in production to satisfy it.
    expect(mutating(baseline)).toEqual([]);
  });
});

describe('priorities and the scenario limit', () => {
  const config: Partial<RepoConfigInput> = {
    routes: { discover: [], include: [] },
    budgets: { limits: { maxScenarios: 3, maxViewports: 1, maxPerformanceRoutes: 0, maxDurationMinutes: 30 } },
    scenarios: [
      { id: 'home', route: '/', critical: false, steps: [{ action: 'navigate', path: '/' }] },
      { id: 'products', route: '/products', critical: true, steps: [{ action: 'navigate', path: '/products' }] },
      { id: 'contact', route: '/contact', critical: false, steps: [{ action: 'navigate', path: '/contact' }] },
      { id: 'search', route: '/search', critical: true, steps: [{ action: 'navigate', path: '/search' }] },
      { id: 'checkout', route: '/checkout', critical: false, steps: [{ action: 'navigate', path: '/checkout' }] },
    ],
  };
  let first: Awaited<ReturnType<typeof review>>;
  let second: Awaited<ReturnType<typeof review>>;
  beforeAll(async () => {
    first = await review(config, { categories: ['functional'] });
    second = await review(config, { categories: ['functional'] });
  }, 400_000);

  it('[SCEN-005] at most the limit runs, highest priority first, and the report lists every omitted scenario', () => {
    const ran = first.stored.filter((s) => s.status !== 'skipped_limit');
    const omitted = first.stored.filter((s) => s.status === 'skipped_limit');
    expect(ran).toHaveLength(3);
    expect(omitted.length).toBeGreaterThanOrEqual(2);
    // The critical configured scenarios rank above the others and both ran.
    expect(ran.map((s) => s.name)).toEqual(expect.arrayContaining(['products', 'search']));
    const lowestRun = Math.min(...ran.map((s) => s.priority));
    for (const o of omitted) expect(o.priority, o.name).toBeLessThanOrEqual(lowestRun);
    // Omitted scenarios were never executed.
    const executed = new Set(first.evidence.map((e) => e.metadata.scenarioId));
    for (const o of omitted) expect(executed.has(o.id), o.name).toBe(false);
    for (const s of ran) expect(executed.has(s.id), s.name).toBe(true);
    // The report carries each omitted scenario, named, as left out by the limit.
    const reported = first.report.scenarios.filter((s) => s.status === 'skipped_limit');
    expect(new Set(reported.map((s) => s.id))).toEqual(new Set(omitted.map((s) => s.id)));
    const comment = unescaped(renderComment(first.report));
    // One row for the limit, naming every omitted scenario with its route, and none cut off as "and N more".
    const row = statusRow(comment, 'skipped_limit');
    for (const o of omitted) expect(row, o.name).toContain(o.name.includes(o.route) ? '`' + o.route + '`' : o.name + ' (`' + o.route + '`)');
    expect(row).not.toMatch(/ and \d+ more/);
  });

  it('[SCEN-001] planned scenarios validate against the schema, carry their origin, and keep stable ids for the same input', () => {
    for (const s of [...first.stored, ...second.stored]) {
      expect(Scenario.parse(s)).toEqual(s);
      expect(s.sources.length, s.id).toBeGreaterThan(0);
      expect(s.steps[0]!.action, s.id).toBe('navigate');
    }
    expect(
      first.stored
        .filter((s) => s.sources.includes('configured'))
        .map((s) => s.name)
        .sort(),
    ).toEqual(['checkout', 'contact', 'home', 'products', 'search']);
    const ids = (x: typeof first) => x.stored.map((s) => s.id + ' ' + s.route + ' ' + s.viewport + ' ' + s.status).sort();
    expect(ids(second)).toEqual(ids(first));
    expect(first.outcome.reviewId).not.toBe(second.outcome.reviewId);
  });
});
