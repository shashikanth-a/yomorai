/**
 * Browser execution acceptance (BROWSER-001..006, BROWSER-008), driven
 * through the real Playwright provider in local Chromium against small pages
 * served from this process, so each scenario controls exactly what the page
 * does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { createEvidenceSink, createPlaywrightProvider, persistExecution, type ExecutionProvenance } from '@yomorai/browser';
import { SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import { BUILTIN_VIEWPORTS, RepoConfig, YomoraiError, type EvidenceItem, type Scenario, type ScenarioStep } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { viewportProfiles } from '@yomorai/scenarios';
import { axeSource, localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { createLocalEngine, type LocalEngine } from '../../packages/adapters-node/src/local.ts';
import { startLocalServer, type LocalServer } from '../../packages/adapters-node/src/server.ts';

/* ------------------------------------------------------------------ pages */

interface Seen {
  server: 'app' | 'control';
  method: string;
  url: string;
  authorization: string;
  cookie: string;
  status?: number;
}
const seen: Seen[] = [];

const html = (body: string, head = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title><style>pre { white-space: pre-wrap; word-break: break-all }</style>${head}</head><body>${body}</body></html>`;
const report = (id: string, expr: string) => `<pre id="${id}"></pre><script>setTimeout(() => { document.getElementById('${id}').textContent = JSON.stringify(${expr}); }, 30);</script>`;

let controlUrl = '';
const PAGES: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  '/': (_q, r) =>
    void r.writeHead(200, { 'content-type': 'text/html' }).end(html('<h1>Home</h1><button>Buy</button><a href="/device">Device</a><script>console.error("home logged an error")</script>')),
  '/device': (_q, r) =>
    void r
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        html(
          '<h1>Device</h1>' + report('device', '{ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints, ontouch: "ontouchstart" in window, ua: navigator.userAgent }'),
          '<meta name="viewport" content="width=device-width, initial-scale=1">',
        ),
      ),
  '/animated': (_q, r) =>
    void r
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        html(
          '<h1>Hero</h1><div id="box"></div><div id="fade">fading</div>' +
            report(
              'env',
              '{ reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: navigator.language, duration: getComputedStyle(document.getElementById("box")).animationDuration, transition: getComputedStyle(document.getElementById("fade")).transitionDuration, x: document.getElementById("box").getBoundingClientRect().x }',
            ),
          '<style>@keyframes slide { from { transform: translateX(0) } to { transform: translateX(600px) } } #box { width: 80px; height: 80px; background: #c33; animation: slide 1.7s linear infinite; } #fade { transition: opacity 9s; opacity: 1 } body { margin: 0 }</style><script>addEventListener("load", () => { document.getElementById("fade").style.opacity = "0.2"; })</script>',
        ),
      ),
  '/slow': (_q, r) => void setTimeout(() => r.writeHead(200, { 'content-type': 'text/html' }).end(html('<h1>Slow</h1><button>Next</button>')), 800),
  '/set-state': (_q, r) =>
    void r
      .writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session=from-execution-a; Path=/; HttpOnly' })
      .end(html('<h1>A</h1><script>localStorage.setItem("mark", "from-execution-a"); sessionStorage.setItem("mark", "a"); document.cookie = "js=from-execution-a; path=/";</script>')),
  '/read-state': (_q, r) =>
    void r
      .writeHead(200, { 'content-type': 'text/html' })
      .end(html('<h1>B</h1>' + report('state', '{ local: localStorage.getItem("mark"), session: sessionStorage.getItem("mark"), cookie: document.cookie }'))),
  '/bindings': (_q, r) =>
    void r
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        html(
          '<h1>Bindings</h1><iframe id="clean" src="about:blank"></iframe>' +
            '<pre id="bindings"></pre><script>(() => { const clean = new Set(Object.getOwnPropertyNames(document.getElementById("clean").contentWindow)); const extra = Object.getOwnPropertyNames(window).filter((n) => !clean.has(n) && !/^\\d+$/.test(n)); document.getElementById("bindings").textContent = JSON.stringify(extra); })();</script>',
        ),
      ),
  '/attack': (_q, r) =>
    void r.writeHead(200, { 'content-type': 'text/html' }).end(
      html(
        '<h1>Attack</h1><form id="f" method="POST" action="' +
          controlUrl +
          '/webhooks/github" target="sink"><input name="payload" value="{}"></form><iframe name="sink"></iframe>' +
          `<script>
            const cp = ${JSON.stringify(controlUrl)};
            const body = JSON.stringify({ prNumber: 7, sha: "${'b'.repeat(40)}" });
            for (const [m, p] of [["POST", "/api/reviews/rev_1/approve"], ["PUT", "/api/repos/acme/shop/config"], ["POST", "/api/repos/acme/shop/reviews"], ["POST", "/api/repos/acme/shop/tokens"], ["GET", "/api/repos/acme/shop/tokens"], ["GET", "/api/repos/acme/shop/auth-profiles"]]) {
              fetch(cp + p, { method: m, credentials: "include", headers: { "content-type": "text/plain" }, ...(m === "GET" ? {} : { body }) }).catch(() => {});
            }
            navigator.sendBeacon(cp + "/api/reviews/rev_1/cancel", body);
            new Image().src = cp + "/api/repos/acme/shop/audit";
            setTimeout(() => document.getElementById("f").submit(), 100);
          </script>`,
      ),
    ),
};

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void, host: string): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  return new Promise((resolve) => server.listen(0, host, () => resolve({ server, url: `http://${host === '127.0.0.1' ? '127.0.0.1' : 'localhost'}:${(server.address() as AddressInfo).port}` })));
}

/* -------------------------------------------------------------- fixtures */

let app: { server: Server; url: string };
let control: { server: Server; url: string };
let api: LocalServer;
let engine: LocalEngine;
let provider: BrowserProvider;
const contexts: { context: BrowserContext; closed: boolean }[] = [];
let crashNextPage = false;
/** BROWSER-006: how many times the next context's close() fails before it succeeds. */
let failNextClose = 0;
const closeFailures: unknown[] = [];
let tracked: BrowserProvider;

const config = RepoConfig.parse({
  version: 1,
  environments: {
    production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
    preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
  },
});

beforeAll(async () => {
  app = await listen((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    seen.push({ server: 'app', method: req.method ?? '', url: path, authorization: String(req.headers.authorization ?? ''), cookie: String(req.headers.cookie ?? '') });
    const page = PAGES[path];
    if (page) page(req, res);
    else res.writeHead(404).end();
  }, '127.0.0.1');

  // The control plane: the real local API over a real engine, behind a recorder that sees every header.
  engine = await createLocalEngine({
    repository: 'acme/shop',
    config,
    configVersion: 'v1',
    actor: 'local:maintainer',
    browser: { name: 'unused', execute: async () => Promise.reject(new Error('unused')), close: async () => {} },
  });
  api = await startLocalServer({ engine, port: 0, token: 'yomorai-local-token-' + 'x'.repeat(24) });
  control = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const rec: Seen = { server: 'control', method: req.method ?? '', url: req.url ?? '', authorization: String(req.headers.authorization ?? ''), cookie: String(req.headers.cookie ?? '') };
      seen.push(rec);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
      const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks);
      const upstream = await fetch(api.url + (req.url ?? '/'), { method: req.method, headers, ...(body ? { body } : {}), redirect: 'manual' });
      rec.status = upstream.status;
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'text/plain' }).end(Buffer.from(await upstream.arrayBuffer()));
    });
  }, 'localhost');
  controlUrl = control.url;

  provider = localChromiumProvider({ permissions: ['local-network-access'] });
  // The same provider, launched through a browser whose contexts are watched.
  tracked = createPlaywrightProvider({
    name: 'tracked-chromium',
    axeSource: axeSource(),
    onCloseFailure: (e) => void closeFailures.push(e),
    launch: async () => {
      const b: Browser = await chromium.launch();
      const newContext = b.newContext.bind(b);
      b.newContext = async (options) => {
        const context = await newContext(options);
        const rec = { context, closed: false };
        context.on('close', () => void (rec.closed = true));
        contexts.push(rec);
        if (failNextClose > 0) {
          let fails = failNextClose;
          failNextClose = 0;
          const close = context.close.bind(context);
          context.close = async (options) => {
            if (fails-- > 0) throw new Error('Target page, context or browser has been closed');
            return close(options);
          };
        }
        if (crashNextPage) {
          crashNextPage = false;
          context.newPage = async () => {
            throw new Error('Target crashed');
          };
        }
        return context;
      };
      return b;
    },
  });
}, 120_000);

afterAll(async () => {
  await Promise.all([provider?.close(), tracked?.close()]);
  await api?.close();
  await engine?.close();
  await Promise.all([app, control].filter(Boolean).map((s) => new Promise((r) => s.server.close(r))));
}, 30_000); // closing browsers can take more than the 10 s default under load

/* --------------------------------------------------------------- helpers */

const scenario = (id: string, route: string, steps: ScenarioStep[] = [], over: Partial<Scenario> = {}): Scenario => ({
  id,
  name: id,
  route,
  viewport: 'desktop-1440',
  authProfile: null,
  sources: ['configured'],
  impact: 'configured',
  priority: 1,
  requires: [],
  steps: [{ action: 'navigate', path: route }, ...steps],
  removedInProduction: [],
  productionStopBefore: null,
  status: 'planned',
  notes: [],
  ...over,
});

let n = 0;
const request = (environment: 'production' | 'preview', s: Scenario, over: Partial<ExecutionRequest> = {}): ExecutionRequest => ({
  executionId: 'ex-' + ++n,
  environment,
  baseUrl: app.url,
  scenario: s,
  viewport: BUILTIN_VIEWPORTS[s.viewport]!,
  viewportName: s.viewport,
  allowedOrigins: [new URL(app.url).origin],
  safeRequests: [],
  analysis: config.analysis,
  stopBefore: null,
  auth: null,
  ...over,
});

const pageJson = <T>(r: ExecutionResult, id: string, checkpoint = -1): T => JSON.parse(r.checkpoints.at(checkpoint)!.dom!.nodes.find((x) => x.attrs.id === id)!.text) as T;

function memoryStores() {
  const blobs = new Map<string, Uint8Array>();
  const stored: EvidenceItem[] = [];
  return {
    blobs: {
      put: async (h: string, d: Uint8Array) => ({ created: !blobs.has(h) && Boolean(blobs.set(h, d)) }),
      get: async (h: string) => blobs.get(h) ?? null,
      has: async (h: string) => blobs.has(h),
      delete: async () => {},
    },
    store: { putEvidence: async (i: EvidenceItem) => void stored.push(i) },
    stored,
    blobMap: blobs,
  };
}

const provenance = (over: Partial<ExecutionProvenance> = {}): ExecutionProvenance => ({
  reviewId: 'rev_1',
  repository: 'acme/shop',
  prNumber: 7,
  commitSha: 'b'.repeat(40),
  deploymentId: 'dep-42',
  route: '/',
  viewport: 'desktop-1440',
  pass: 1,
  attempt: 1,
  ...over,
});

/* ----------------------------------------------------------------- tests */

describe('providers', () => {
  it('[BROWSER-001] a local engine with no Cloudflare credentials uses local Chromium, and its evidence names that provider and browser version', async () => {
    const saved = { account: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN };
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    const local = await createLocalEngine({ repository: 'acme/shop', config, configVersion: 'v1' });
    try {
      expect(local.deps.browser.name).toBe('local-chromium');
      const r = await local.deps.browser.execute(request('preview', scenario('home', '/')));
      expect(r.browserProvider).toBe('local-chromium');
      const s = memoryStores();
      const out = await persistExecution({ result: r, provenance: provenance(), ...s, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });
      expect(out.items.length).toBeGreaterThan(0);
      for (const item of s.stored) {
        expect(item.metadata.browserProvider).toBe('local-chromium');
        expect(item.metadata.browserVersion).toBe(r.browserVersion);
        expect(item.metadata.browserVersion).toMatch(/^\d+\.\d+/);
      }
    } finally {
      await local.close();
      if (saved.account !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = saved.account;
      if (saved.token !== undefined) process.env.CLOUDFLARE_API_TOKEN = saved.token;
    }
  }, 60_000);
});

describe('viewports and determinism', () => {
  it('[BROWSER-002, BROWSER-014] mobile-390 runs both environments at 390x844, DPR 2, with touch and a mobile user agent', async () => {
    const s = scenario('device', '/device', [], { viewport: 'mobile-390' });
    for (const env of ['production', 'preview'] as const) {
      const r = await provider.execute(request(env, s));
      const d = pageJson<{ w: number; h: number; dpr: number; touch: number; ontouch: boolean; ua: string }>(r, 'device');
      expect({ env, w: d.w, h: d.h, dpr: d.dpr }).toEqual({ env, w: 390, h: 844, dpr: 2 });
      expect(d.touch).toBeGreaterThan(0);
      expect(d.ontouch).toBe(true);
      expect(d.ua).toMatch(/Mobile/);
      // The screenshot is 390 CSS pixels at two device pixels each.
      expect(Buffer.from(r.checkpoints.at(-1)!.screenshot!).readUInt32BE(16)).toBe(390 * 2);
    }
    const desktop = await provider.execute(request('preview', scenario('device-desktop', '/device')));
    expect(pageJson<{ w: number; dpr: number; touch: number }>(desktop, 'device')).toMatchObject({ w: 1440, dpr: 1, touch: 0 });
  }, 90_000);

  it('[BROWSER-014] a configured profile replaces the built-in ratio: mobile-390 at DPR 3', async () => {
    const config3 = RepoConfig.parse({ version: 1, environments: config.environments, viewports: { 'mobile-390': { ...BUILTIN_VIEWPORTS['mobile-390']!, deviceScaleFactor: 3 } } });
    const profile = viewportProfiles(config3)['mobile-390']!;
    expect(profile.deviceScaleFactor).toBe(3);
    const r = await provider.execute(request('preview', scenario('device-3', '/device', [], { viewport: 'mobile-390' }), { viewport: profile }));
    expect(pageJson<{ dpr: number }>(r, 'device').dpr).toBe(3);
    expect(Buffer.from(r.checkpoints.at(-1)!.screenshot!).readUInt32BE(16)).toBe(390 * 3);
  }, 60_000);

  it('[BROWSER-003] a page with a CSS animation and transition is captured with motion disabled, reduced motion, UTC and en-US, identically in both environments', async () => {
    const shots: Buffer[] = [];
    for (const env of ['production', 'preview', 'preview'] as const) {
      const r = await provider.execute(request(env, scenario('hero', '/animated')));
      const e = pageJson<{ reduced: boolean; tz: string; locale: string; duration: string; transition: string; x: number }>(r, 'env');
      expect(e).toMatchObject({ reduced: true, tz: 'UTC', locale: 'en-US', duration: '0s', transition: '0s' });
      // A 0 s animation of one iteration finishes at once and the box stays where layout put it.
      expect(e.x).toBe(0);
      expect(r.checkpoints.at(-1)!.dom!.nodes.find((x) => x.attrs.id === 'box')!.box!.x).toBe(0);
      shots.push(Buffer.from(r.checkpoints.at(-1)!.screenshot!));
    }
    expect(shots[1]!.equals(shots[0]!)).toBe(true);
    expect(shots[2]!.equals(shots[1]!)).toBe(true);
  }, 90_000);
});

describe('evidence', () => {
  it('[BROWSER-004] a checkpoint stores screenshot, DOM, accessibility tree, audit, console, errors, requests and timings', async () => {
    const r = await provider.execute(
      request(
        'preview',
        scenario('home', '/', [
          { action: 'checkpoint', name: 'landed' },
          { action: 'navigate', path: '/missing' },
        ]),
      ),
    );
    const s = memoryStores();
    const out = await persistExecution({ result: r, provenance: provenance(), ...s, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });
    expect(out.gaps).toEqual([]);
    const kinds = (cp: string) => new Set(s.stored.filter((i) => i.metadata.checkpoint === cp).map((i) => i.kind));
    expect(kinds('landed')).toEqual(new Set(['screenshot', 'dom_snapshot', 'ax_tree', 'axe']));
    const final = kinds('final');
    for (const k of ['screenshot', 'dom_snapshot', 'ax_tree', 'axe', 'focus_order', 'runtime_events', 'resource_timing', 'step_outcomes']) expect(final.has(k as never), k).toBe(true);
    const runtime = JSON.parse(Buffer.from(s.blobMap.get(s.stored.find((i) => i.kind === 'runtime_events')!.sha256)!).toString()) as { events: { type: string; message: string; url?: string }[] };
    expect(runtime.events.some((e) => e.type === 'console_error' && e.message.includes('home logged an error'))).toBe(true);
    expect(runtime.events.some((e) => e.type === 'http_error' && e.url?.endsWith('/missing'))).toBe(true);
    const timing = JSON.parse(Buffer.from(s.blobMap.get(s.stored.find((i) => i.kind === 'resource_timing')!.sha256)!).toString()) as { entries: unknown[] };
    expect(timing.entries.length).toBeGreaterThan(0);
  }, 60_000);

  it("[BROWSER-015] each checkpoint's screenshot and DOM snapshot are stored as soon as captured; the result carries their ids, not their bytes", async () => {
    const s = memoryStores();
    const ids = new SequentialIds();
    const streaming = createEvidenceSink({
      provenance: provenance(),
      ...s,
      ids,
      redactor: createRedactor(),
      expiresAt: () => null,
      environment: 'preview',
      scenarioId: 'home-streamed',
      executionId: 'ex-streamed',
      now: () => new Date().toISOString(),
    });
    // What has been stored when each step starts: the checkpoint before it is already there.
    const storedWhen: string[][] = [];
    const sink = {
      put: async (item: Parameters<typeof streaming.sink.put>[0]) => {
        await streaming.sink.put(item);
        storedWhen.push(s.stored.map((i) => i.metadata.checkpoint + ':' + i.kind));
      },
    };
    const r = await provider.execute(
      request(
        'preview',
        scenario('home-streamed', '/', [
          { action: 'checkpoint', name: 'landed' },
          { action: 'navigate', path: '/missing' },
        ]),
        { sink },
      ),
    );
    for (const cp of r.checkpoints) {
      expect(cp.screenshot, cp.name).toBeNull();
      expect(cp.dom, cp.name).toBeNull();
      expect(cp.streamed).toEqual(['screenshot', 'dom_snapshot']);
    }
    expect(storedWhen.map((x) => x.at(-1))).toEqual(['landed:screenshot', 'landed:dom_snapshot', 'final:screenshot', 'final:dom_snapshot']);
    const out = await persistExecution({ result: r, provenance: provenance(), ...s, ids, redactor: createRedactor(), expiresAt: () => null, streamed: streaming.written });
    expect(out.gaps).toEqual([]);
    for (const k of ['landed:screenshot', 'landed:dom_snapshot', 'final:screenshot', 'final:dom_snapshot', 'landed:ax_tree', 'final:step_outcomes']) expect(out.index[k], k).toBeDefined();
    // Same provenance and hashing as any other item; the bytes counted once.
    const shot = s.stored.find((i) => i.metadata.checkpoint === 'landed' && i.kind === 'screenshot')!;
    expect(shot.metadata).toMatchObject({ executionId: 'ex-streamed', scenarioId: 'home-streamed', browserProvider: r.browserProvider, browserVersion: r.browserVersion, deploymentId: 'dep-42' });
    expect(out.bytes).toBe(s.stored.reduce((n, i) => n + i.bytes, 0));
    expect(new Set(out.items.map((i) => i.id)).size).toBe(out.items.length);
  }, 60_000);

  it('[BROWSER-004] a kind that cannot be captured is recorded as missing with a reason', async () => {
    const noAudit = createPlaywrightProvider({ name: 'no-audit', launch: () => chromium.launch() });
    try {
      const r = await noAudit.execute(request('preview', scenario('home', '/')));
      const s = memoryStores();
      const out = await persistExecution({ result: r, provenance: provenance(), ...s, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });
      expect(out.gaps).toEqual([{ kind: 'axe', environment: 'preview', scenarioId: 'home', checkpoint: 'final', reason: 'no accessibility audit engine configured for this provider' }]);
      expect(s.stored.some((i) => i.kind === 'axe')).toBe(false);
    } finally {
      await noAudit.close();
    }
  }, 60_000);

  it('[BROWSER-005] evidence missing a deployment id, or any other provenance field, fails validation and nothing is stored', async () => {
    const r = await provider.execute(request('preview', scenario('home', '/')));
    const persist = (p: ExecutionProvenance, result: ExecutionResult = r) => {
      const s = memoryStores();
      const done = persistExecution({ result, provenance: p, ...s, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });
      // Observed now, asserted below: a rejection is never left unhandled while the other cases are set up.
      done.catch(() => {});
      return { s, done };
    };
    const ok = persist(provenance());
    await ok.done;
    const fields = ['repository', 'prNumber', 'commitSha', 'deploymentId', 'environment', 'route', 'viewport', 'browserProvider', 'browserVersion', 'timestamp', 'scenarioId', 'executionId'];
    for (const item of ok.s.stored) {
      for (const f of fields) expect(item.metadata, f).toHaveProperty(f);
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const broken: [string, ReturnType<typeof persist>][] = [
      ['deploymentId', persist(provenance({ deploymentId: '' }))],
      ['repository', persist(provenance({ repository: '' }))],
      ['commitSha', persist(provenance({ commitSha: 'not-a-sha' }))],
      ['route', persist(provenance({ route: '' }))],
      ['viewport', persist(provenance({ viewport: '' }))],
      ['browserVersion', persist(provenance(), { ...r, browserVersion: '' })],
      ['browserProvider', persist(provenance(), { ...r, browserProvider: '' })],
      ['executionId', persist(provenance(), { ...r, executionId: '' })],
      ['scenarioId', persist(provenance(), { ...r, scenarioId: '' })],
    ];
    for (const [field, b] of broken) {
      await expect(b.done, field).rejects.toThrow();
      expect(b.s.stored, field).toEqual([]);
      expect(b.s.blobMap.size, field).toBe(0);
    }
  }, 60_000);
});

describe('isolation', () => {
  it('[BROWSER-006] every execution gets a fresh context, destroyed when it ends, fails, crashes or is cancelled', async () => {
    const start = contexts.length;
    // Ends normally.
    await tracked.execute(request('preview', scenario('ok', '/')));
    // A step fails.
    await tracked.execute(request('preview', scenario('fails', '/', [{ action: 'click', target: { role: 'button', name: 'No such button' } }])));
    // The page cannot be opened.
    crashNextPage = true;
    await expect(tracked.execute(request('preview', scenario('crash', '/')))).rejects.toThrow('Target crashed');
    // Cancelled while the first step is still loading.
    const abort = new AbortController();
    const cancelled = tracked.execute(request('preview', scenario('cancel', '/slow', [{ action: 'click', target: { role: 'button', name: 'Next' } }]), { signal: abort.signal }));
    setTimeout(() => abort.abort(), 200);
    const err = await cancelled.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(YomoraiError);
    expect((err as YomoraiError).code).toBe('cancelled');

    const mine = contexts.slice(start);
    expect(mine).toHaveLength(4);
    expect(new Set(mine.map((c) => c.context)).size).toBe(4);
    expect(mine.map((c) => c.closed)).toEqual([true, true, true, true]);
  }, 90_000);

  it('[BROWSER-006] a context whose first close fails is closed by the retry; one that keeps failing is reported, never silently left open', async () => {
    const start = contexts.length;
    failNextClose = 1;
    await tracked.execute(request('preview', scenario('close-retry', '/')));
    expect(contexts.slice(start).map((c) => c.closed)).toEqual([true]);
    expect(closeFailures).toEqual([]);
    failNextClose = 2;
    await tracked.execute(request('preview', scenario('close-fails', '/')));
    expect(closeFailures).toHaveLength(1);
  }, 60_000);

  it('[BROWSER-006] cookies, local storage and session storage set by one execution are not observable in another with the same profile, sequentially or concurrently', async () => {
    const auth = {
      origins: [new URL(app.url).origin],
      storageState: { cookies: [{ name: 'profile', value: 'shared-profile', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const }], origins: [] },
    };
    const a = scenario('pr-10', '/set-state', [{ action: 'navigate', path: '/read-state' }]);
    const b = scenario('pr-11', '/read-state');
    const [ra, rb] = await Promise.all([tracked.execute(request('preview', a, { auth })), tracked.execute(request('preview', b, { auth }))]);
    const sa = pageJson<{ local: string | null; session: string | null; cookie: string }>(ra, 'state');
    const sb = pageJson<{ local: string | null; session: string | null; cookie: string }>(rb, 'state');
    // A sees what it created; B, at the same time and with the same profile, sees none of it.
    expect(sa.local).toBe('from-execution-a');
    expect(sa.cookie).toContain('js=from-execution-a');
    expect(sb).toEqual({ local: null, session: null, cookie: '' });
    const later = await tracked.execute(request('preview', scenario('pr-11-again', '/read-state'), { auth }));
    expect(pageJson(later, 'state')).toEqual({ local: null, session: null, cookie: '' });
    // Both started from the profile; only A's own server-set cookie went back to A.
    const reads = seen.filter((x) => x.server === 'app' && x.url === '/read-state');
    expect(reads.every((x) => x.cookie.includes('profile=shared-profile'))).toBe(true);
    expect(reads.filter((x) => x.cookie.includes('from-execution-a'))).toHaveLength(1);
  }, 90_000);
});

describe('privileged operations', () => {
  it('[BROWSER-008] nothing is exposed into the page context', async () => {
    for (const env of ['production', 'preview'] as const) {
      const r = await provider.execute(request(env, scenario('bindings', '/bindings')));
      expect(pageJson<string[]>(r, 'bindings')).toEqual([]);
    }
  }, 60_000);

  it('[BROWSER-008] a reviewed page that calls the control plane sends no Yomorai credentials and changes no state', async () => {
    // A rejected delivery writes nothing, not even an audit record (AUDIT-004).
    const changes = async () => (await engine.store.listAudit({ limit: 500 })).map((a) => a.seq + ':' + a.action);
    const before = {
      audit: await changes(),
      config: (await engine.store.getConfig('acme/shop'))?.version,
      tokens: (await engine.store.listApiTokens('acme/shop')).length,
      reviews: engine.coordinator.listReviews(7).length,
    };
    seen.length = 0;
    const auth = {
      origins: [new URL(app.url).origin],
      storageState: {
        cookies: [{ name: 'app-session', value: 'reviewed-app-identity', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const }],
        origins: [],
      },
    };
    await provider.execute(request('preview', scenario('attack', '/attack', [{ action: 'waitFor', state: 'ready' }]), { auth }));
    await new Promise((r) => setTimeout(r, 500));

    const calls = seen.filter((x) => x.server === 'control');
    // fetch, beacon, image and form all reached the control plane...
    expect(calls.some((c) => c.url.includes('/approve'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/webhooks/github'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/cancel'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/audit'))).toBe(true);
    for (const c of calls) {
      // ...without any credential: no token, no session cookie, not even the reviewed app's own cookie.
      expect(c.authorization, c.url).toBe('');
      expect(c.cookie, c.url).toBe('');
      expect(c.status, c.url).toBeGreaterThanOrEqual(400);
    }
    const after = {
      audit: await changes(),
      config: (await engine.store.getConfig('acme/shop'))?.version,
      tokens: (await engine.store.listApiTokens('acme/shop')).length,
      reviews: engine.coordinator.listReviews(7).length,
    };
    expect(after).toEqual(before);
  }, 60_000);
});
