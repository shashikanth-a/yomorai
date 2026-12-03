import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodePng } from '@yomorai/analysis-visual';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import { PRODUCTION_PASS_GAP_MS } from '@yomorai/engine';
import { RepoConfig, type DomNode, type DomSnapshot, type PullRequestInfo, type ReviewReport } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';

/**
 * The execution pool (BROWSER-009) and streaming comparison (VISUAL-006) over a scripted browser whose
 * executions finish after generated delays, so every run completes in a different order.
 *
 *   - at most N executions are in flight, each in its own (scripted) context;
 *   - no production run of a scenario starts before its own preview has finished (SCEN-008), and pass 2
 *     starts only after pass 1 has finished or at least PRODUCTION_PASS_GAP_MS after pass 1 started (BROWSER-017);
 *   - a scenario derived from a page starts only after its source visit (SCEN-007);
 *   - the report, byte for byte (finding ids, order, evidence ids), is the same with a pool of 1 and a
 *     pool of 6, whatever the completion order.
 */

const ROUTES = ['/a', '/b', '/c'];
const SHA_PROD = 'a'.repeat(40);
const SHA_PREV = 'b'.repeat(40);
const AT = '2026-11-30T10:00:00.000Z';

const png = (seed: number) => {
  const width = 24,
    height = 16;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([(seed * 37 + (i % width) * 3) & 255, (seed * 11) & 255, 120, 255], i * 4);
  return encodePng({ width, height, data });
};
const SHOTS = { same: png(1), changed: png(2) };

function node(id: number, parent: number | null, tag: string, extra: Partial<DomNode> = {}): DomNode {
  return {
    id,
    parent,
    depth: parent === null ? 0 : 1,
    tag,
    attrs: {},
    text: '',
    box: { x: 0, y: id * 20, width: 200, height: 18 },
    visible: true,
    interactive: false,
    role: null,
    name: null,
    styles: {},
    path: 'html>' + tag + ':' + id,
    ...extra,
  };
}

/** A page with a form, a disclosure button, a select and links: enough to derive scenarios from. */
function page(route: string, environment: string): DomSnapshot {
  const heading = environment === 'preview' && route === '/c' ? 'Totals (new)' : 'Totals';
  const nodes: DomNode[] = [
    node(0, null, 'body'),
    node(1, 0, 'h1', { text: heading, role: 'heading', name: heading }),
    node(2, 0, 'form', { name: 'Newsletter' }),
    node(3, 2, 'input', { attrs: { type: 'email', id: 'email' }, interactive: true, role: 'textbox', name: 'Email' }),
    node(4, 2, 'button', { attrs: { type: 'submit' }, interactive: true, role: 'button', name: 'Subscribe' }),
    node(5, 0, 'button', { attrs: { 'aria-expanded': 'false' }, interactive: true, role: 'button', name: 'Open filters' }),
    node(6, 0, 'select', { attrs: { id: 'sort' }, interactive: true, role: 'combobox', name: 'Sort' }),
    node(7, 6, 'option', { attrs: { value: 'name' }, text: 'Name' }),
    node(8, 6, 'option', { attrs: { value: 'price' }, text: 'Price' }),
    ...ROUTES.filter((r) => r !== route).map((r, i) => node(9 + i, 0, 'a', { attrs: { href: r }, interactive: true, role: 'link', name: 'Go to ' + r })),
  ];
  return { url: 'http://x' + route, title: 'Shop', viewport: { width: 1440, height: 900 }, document: { width: 1440, height: 900 }, nodes, truncated: false };
}

interface Trace {
  peak: number;
  violations: string[];
  contexts: number;
  /** When each execution (scenario:environment:pass) started and finished, in wall-clock milliseconds. */
  spans?: Map<string, { start: number; end: number | null }>;
}

/** A timer may fire up to a millisecond early as Date.now() sees it; nothing else is allowed for. */
const TIMER_SLACK_MS = 2;

/** Every execution finishes after a delay drawn from `delays`, keyed by what it runs, so orders differ between runs. */
function scriptedBrowser(delays: number[], trace: Trace): BrowserProvider {
  let inFlight = 0;
  const finished = new Set<string>();
  const started = new Set<string>();
  const spans = (trace.spans ??= new Map());
  const key = (r: ExecutionRequest, pass: number) => r.scenario.id + ':' + r.environment + ':' + pass;
  return {
    name: 'scripted',
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      const pass = req.capture === 'variance' ? 2 : started.has(key(req, 1)) && req.environment === 'production' ? 2 : 1;
      if (req.environment === 'production' && !finished.has(req.scenario.id + ':preview:1')) trace.violations.push('production before preview: ' + req.scenario.id);
      const first = spans.get(req.scenario.id + ':production:1');
      if (pass === 2 && !finished.has(req.scenario.id + ':production:1') && (!first || Date.now() - first.start < PRODUCTION_PASS_GAP_MS - TIMER_SLACK_MS))
        trace.violations.push('pass 2 too soon after pass 1: ' + req.scenario.id);
      if (req.scenario.steps.length > 1 && !finished.has(visitOf(req.scenario.route, req.scenario.viewport) + ':preview:1')) trace.violations.push('derived before its visit: ' + req.scenario.id);
      started.add(key(req, pass));
      spans.set(key(req, pass), { start: Date.now(), end: null });
      // The scripted page opens at once (BROWSER-017); what it returns follows after the delay.
      req.onNavigated?.(true);
      inFlight++;
      trace.contexts++;
      trace.peak = Math.max(trace.peak, inFlight);
      try {
        const k = key(req, pass);
        let h = 0;
        for (let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
        await new Promise((resolve) => setTimeout(resolve, delays[h % delays.length]));
        const dom = page(req.scenario.route, req.environment);
        const steps = req.scenario.steps.map((s, index) => ({
          index,
          action: s.action,
          outcome: (req.stopBefore !== null && index >= req.stopBefore ? 'not_run' : 'succeeded') as 'succeeded',
          url: req.baseUrl + req.scenario.route,
          dialogOpen: false,
          durationMs: 5,
        }));
        const screenshot = req.environment === 'preview' && req.scenario.route === '/b' ? SHOTS.changed : SHOTS.same;
        const checkpoints = [
          ...req.scenario.steps.flatMap((s, i) => (s.action === 'checkpoint' ? [{ name: s.name, afterStep: i }] : [])),
          { name: 'final', afterStep: req.scenario.steps.length - 1 },
        ].map((c) => ({
          ...c,
          screenshot,
          dom,
          axTree: req.capture === 'variance' ? null : { nodes: [] },
          focusOrder: null,
          axe: null,
          missing: [],
        }));
        const runtime =
          req.environment === 'preview' && req.scenario.route === '/c'
            ? [{ type: 'page_error' as const, message: 'TypeError: totals is undefined', url: req.baseUrl + '/c', stepIndex: 0, timestamp: AT }]
            : [];
        return {
          executionId: req.executionId,
          environment: req.environment,
          scenarioId: req.scenario.id,
          browserProvider: 'scripted',
          browserVersion: '1.0',
          startedAt: AT,
          endedAt: AT,
          steps: { steps, completed: true, stoppedBefore: null },
          checkpoints,
          runtime,
          resources: { entries: [] },
          blocked: [],
          firstGuardedStep: null,
          authChallenge: null,
          browserSeconds: 1,
          capture: req.capture ?? 'full',
        };
      } finally {
        inFlight--;
        finished.add(key(req, pass));
        spans.get(key(req, pass))!.end = Date.now();
      }
    },
    async close() {},
  };
}
const visitOf = (route: string, viewport: string) => 'sc-visit-' + route.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '-' + viewport;

const pr: PullRequestInfo = {
  repository: 'acme/shop',
  number: 3,
  title: 'Tidy totals',
  body: 'No visible change intended.',
  labels: [],
  author: 'dev-ada',
  baseRef: 'main',
  baseSha: SHA_PROD,
  headSha: SHA_PREV,
  isFork: false,
  isDraft: false,
  files: [],
};

async function review(
  pool: number,
  delays: number[],
  limits: { maxScenarios: number },
  watch?: (engine: Awaited<ReturnType<typeof createLocalEngine>>) => void,
  browser?: BrowserProvider,
  shape: { routes: string[]; viewports: string[] } = { routes: ROUTES, viewports: ['desktop-1440', 'mobile-390'] },
): Promise<{ report: ReviewReport; trace: Trace }> {
  const trace: Trace = { peak: 0, violations: [], contexts: 0 };
  const config = RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
    },
    routes: { framework: 'none', discover: [], include: shape.routes.map((path) => ({ path, critical: true })) },
    defaultViewports: shape.viewports,
    budgets: { limits: { maxScenarios: limits.maxScenarios, maxConcurrentExecutions: pool } },
  });
  const engine = await createLocalEngine({
    repository: 'acme/shop',
    config,
    configVersion: 'test',
    browser: browser ?? scriptedBrowser(delays, trace),
    clock: new ManualClock(),
    ids: new SequentialIds(),
    actor: 'local:test',
  });
  watch?.(engine);
  try {
    const deployment = (environment: 'production' | 'preview', url: string, sha: string) => ({
      environment,
      url,
      provider: 'static',
      deploymentId: environment + '-1',
      sha,
      source: 'test',
      readyAt: null,
    });
    const outcome = await engine.review({
      pr,
      deployments: { production: deployment('production', 'https://app.example.com', SHA_PROD), preview: deployment('preview', 'https://preview.example.com', SHA_PREV) },
    });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    return { report: outcome.report!, trace };
  } finally {
    await engine.close();
  }
}

const delayLists = fc.array(fc.integer({ min: 0, max: 12 }), { minLength: 5, maxLength: 12 });

describe('execution pool', () => {
  it('[BROWSER-009, SCEN-007, SCEN-008, VISUAL-006] a pool of 1 and a pool of 6 give byte-identical reports in any completion order, with at most N in flight and every dependency kept', async () => {
    let reference: string | null = null;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(1, 6), delayLists, async (pool, delays) => {
        const { report, trace } = await review(pool, delays, { maxScenarios: 25 });
        expect(trace.violations).toEqual([]);
        expect(trace.peak).toBeLessThanOrEqual(pool);
        if (pool === 1) expect(trace.peak).toBe(1);
        const bytes = JSON.stringify(report);
        reference ??= bytes;
        expect(bytes).toBe(reference);
      }),
      { numRuns: 12 },
    );
    const { report } = await review(6, [0], { maxScenarios: 25 });
    // The scripted pages produce findings (a changed heading, an introduced runtime error, a pixel change),
    // derived scenarios within the per-route limit, and routes compared in both environments.
    expect(report.findings.length).toBeGreaterThan(0);
    expect(report.findings.some((f) => f.category === 'runtime' && f.route === '/c')).toBe(true);
    expect(report.findings.some((f) => f.category === 'visual' && f.route === '/b' && f.productionEvidence.length > 0)).toBe(true);
    expect(report.scenarios.filter((s) => s.status === 'per_route_limit').length).toBeGreaterThan(0);
    expect(report.scenarios.filter((s) => s.sources.some((x) => x.startsWith('discovered_')) && s.status === 'compared').length).toBe(ROUTES.length * 2 * 2);
  });

  it('[BROWSER-009, SCEN-005, SCEN-010] when derived scenarios do not all fit, which ones run is decided by priority after every visit, not by completion order', async () => {
    let reference: string | null = null;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(1, 6), delayLists, async (pool, delays) => {
        const { report, trace } = await review(pool, delays, { maxScenarios: 9 });
        expect(trace.violations).toEqual([]);
        expect(trace.peak).toBeLessThanOrEqual(pool);
        const bytes = JSON.stringify(report);
        reference ??= bytes;
        expect(bytes).toBe(reference);
        // Six visits leave room for three of the twelve derived scenarios; the other nine are listed as left out.
        expect(report.scenarios.filter((s) => s.status === 'skipped_limit')).toHaveLength(9);
      }),
      { numRuns: 8 },
    );
  });

  it('[BROWSER-009, SCEN-010] when derived scenarios do not all fit, those that run whatever the other visits find start before a slow visit has been seen', async () => {
    const events: string[] = [];
    const trace: Trace = { peak: 0, violations: [], contexts: 0 };
    const inner = scriptedBrowser([0], trace);
    // Previews of route /c are slow; everything else is quick.
    const slow: BrowserProvider = {
      name: 'scripted',
      execute: async (r) => {
        events.push('start ' + r.scenario.id + ':' + r.environment);
        if (r.scenario.route === '/c' && r.environment === 'preview' && r.scenario.steps.length === 1) await new Promise((resolve) => setTimeout(resolve, 150));
        const out = await inner.execute(r);
        events.push('end ' + r.scenario.id + ':' + r.environment);
        return out;
      },
      close: async () => {},
    };
    // Six visits find two each, room for 11 of the 12: one visit's best is chosen whatever the other five find.
    const { report } = await review(6, [0], { maxScenarios: 17 }, undefined, slow);
    expect(trace.violations).toEqual([]);
    expect(report.scenarios.filter((s) => s.status === 'skipped_limit')).toHaveLength(1);
    const lastVisitC = events.map((e, i) => (e.startsWith('end sc-visit-c') && e.endsWith(':preview') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const firstDerived = events.findIndex((e) => e.startsWith('start ') && e.endsWith(':preview') && !e.startsWith('start sc-visit-'));
    expect(lastVisitC).toBeGreaterThanOrEqual(0);
    expect(firstDerived).toBeGreaterThanOrEqual(0);
    expect(firstDerived).toBeLessThan(lastVisitC);
  });

  it('[VISUAL-006] a scenario is compared as soon as its executions have landed, before a slower scenario has finished', async () => {
    const events: string[] = [];
    const inner = scriptedBrowser([0], { peak: 0, violations: [], contexts: 0 });
    // Every execution of route /c is slow; the others are quick.
    const slow: BrowserProvider = {
      name: 'scripted',
      execute: async (r) => {
        if (r.scenario.route === '/c') await new Promise((resolve) => setTimeout(resolve, 150));
        const out = await inner.execute(r);
        if (r.scenario.route === '/c') events.push('finished ' + r.scenario.id + ':' + r.environment);
        return out;
      },
      close: async () => {},
    };
    await review(
      4,
      [0],
      { maxScenarios: 25 },
      (engine) => {
        const put = engine.store.putPart.bind(engine.store);
        engine.store.putPart = async (reviewId, stage, part, value) => {
          if (stage === 'compare') events.push('compared ' + part);
          return put(reviewId, stage, part, value);
        };
      },
      slow,
    );
    const firstA = events.indexOf('compared scenario:sc-visit-a-desktop-1440');
    const lastC = events.map((e, i) => (e.startsWith('finished sc-visit-c') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(firstA).toBeGreaterThanOrEqual(0);
    expect(firstA).toBeLessThan(lastC);
  });
});

describe('production passes overlap (BROWSER-017)', () => {
  const ONE = { routes: ['/a'], viewports: ['desktop-1440'] };
  /** Spans of one scenario's executions, by environment and pass. */
  const of = (trace: Trace, id: string) => ({
    preview: trace.spans!.get(id + ':preview:1')!,
    first: trace.spans!.get(id + ':production:1')!,
    second: trace.spans!.get(id + ':production:2'),
  });
  /** Production cannot open the route: its navigation fails at once, and the execution ends as late as the inner browser decides. */
  const routeMissingInProduction = (inner: BrowserProvider): BrowserProvider => ({
    name: 'scripted',
    async execute(req) {
      const out = await inner.execute(req.environment === 'production' ? { ...req, onNavigated: () => req.onNavigated?.(false) } : req);
      if (req.environment !== 'production') return out;
      const steps = out.steps.steps.map((s, i) => (i === 0 ? { ...s, outcome: 'error' as const, message: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' } : { ...s, outcome: 'not_run' as const }));
      return { ...out, steps: { ...out.steps, steps, completed: false } };
    },
    close: async () => {},
  });

  it('[BROWSER-017, CLASS-010, BROWSER-009, SCEN-008] each execution taking 1.5 s: pass 2 starts the gap after pass 1 started and overlaps it, production still waits for its preview (a click included), and the report is byte-identical to the sequential order', async () => {
    const D = 1500;
    // The sequential order: one slot and instant executions, so every pass 2 follows its pass 1.
    const sequential = await review(1, [0], { maxScenarios: 2 }, undefined, undefined, ONE);
    const trace: Trace = { peak: 0, violations: [], contexts: 0 };
    const { report } = await review(6, [D], { maxScenarios: 2 }, undefined, scriptedBrowser([D], trace), ONE);
    expect(trace.violations).toEqual([]);
    expect(JSON.stringify(report)).toBe(JSON.stringify(sequential.report));
    const compared = report.scenarios.filter((s) => s.status === 'compared');
    // The visit, and a scenario derived from its page that clicks or submits (production must wait for its preview).
    expect(compared.map((s) => s.steps.length > 1)).toEqual(expect.arrayContaining([false, true]));
    expect(compared.some((s) => s.steps.some((x) => x.action === 'click' || x.action === 'submit' || x.action === 'select'))).toBe(true);
    for (const s of compared) {
      const { preview, first, second } = of(trace, s.id);
      expect(second, s.id).toBeDefined();
      // SCEN-008: production starts only once its preview has finished.
      expect(first.start).toBeGreaterThanOrEqual(preview.end!);
      // CLASS-010: pass 2's captures follow pass 1's start by at least the gap...
      expect(second!.start - first.start).toBeGreaterThanOrEqual(PRODUCTION_PASS_GAP_MS - TIMER_SLACK_MS);
      // ...and it no longer waits for pass 1 to finish: two executions of the scenario at once.
      expect(second!.start).toBeLessThan(first.end!);
    }
  }, 30_000);

  it('[BROWSER-017, CLASS-010] a pass 1 shorter than the gap is followed by pass 2 at once, as before: the gap never delays a review', async () => {
    const trace: Trace = { peak: 0, violations: [], contexts: 0 };
    const { report } = await review(6, [40], { maxScenarios: 2 }, undefined, scriptedBrowser([40], trace), ONE);
    expect(trace.violations).toEqual([]);
    for (const s of report.scenarios.filter((x) => x.status === 'compared')) {
      const { first, second } = of(trace, s.id);
      expect(second!.start).toBeGreaterThanOrEqual(first.end!);
      expect(second!.start - first.end!).toBeLessThan(PRODUCTION_PASS_GAP_MS / 2);
    }
  });

  it('[BROWSER-017, SCEN-002] no pass 2 starts beside a pass 1 that could not open the route: the report, cost included, equals the sequential one', async () => {
    const D = 1500;
    const sequential = await review(1, [0], { maxScenarios: 2 }, undefined, routeMissingInProduction(scriptedBrowser([0], { peak: 0, violations: [], contexts: 0 })), ONE);
    const trace: Trace = { peak: 0, violations: [], contexts: 0 };
    const { report } = await review(6, [D], { maxScenarios: 2 }, undefined, routeMissingInProduction(scriptedBrowser([D], trace)), ONE);
    expect(trace.violations).toEqual([]);
    expect(JSON.stringify(report)).toBe(JSON.stringify(sequential.report));
    const visit = report.scenarios.find((s) => s.steps.length === 1)!;
    expect(visit.status).toBe('preview_only');
    // Pass 1 ran well past the gap, and production was tried once.
    const { first, second } = of(trace, visit.id);
    expect(first.end! - first.start).toBeGreaterThanOrEqual(D - TIMER_SLACK_MS);
    expect(second).toBeUndefined();
  }, 30_000);

  it('[BROWSER-017] a browser that does not report its navigation keeps pass 2 after pass 1', async () => {
    const D = 1500;
    const trace: Trace = { peak: 0, violations: [], contexts: 0 };
    const inner = scriptedBrowser([D], trace);
    const silent: BrowserProvider = {
      name: 'scripted',
      execute: ({ onNavigated: _unreported, ...req }) => inner.execute(req),
      close: async () => {},
    };
    const sequential = await review(1, [0], { maxScenarios: 2 }, undefined, undefined, ONE);
    const { report } = await review(6, [D], { maxScenarios: 2 }, undefined, silent, ONE);
    expect(trace.violations).toEqual([]);
    expect(JSON.stringify(report)).toBe(JSON.stringify(sequential.report));
    const compared = report.scenarios.filter((s) => s.status === 'compared');
    expect(compared.length).toBeGreaterThan(0);
    for (const s of compared) {
      const { first, second } = of(trace, s.id);
      expect(second!.start).toBeGreaterThanOrEqual(first.end!);
    }
  }, 30_000);
});
