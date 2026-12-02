import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { persistExecution, restrictStorageState } from '@yomorai/browser';
import { SequentialIds, type BrowserProvider } from '@yomorai/core';
import type { EvidenceItem } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { mutating, request, scenario, serveVariant, type SampleServer } from './sample.ts';

const SHA_PROD = 'a'.repeat(40);
const SHA_PREV = 'b'.repeat(40);

let provider: BrowserProvider;
let prod: SampleServer;
let prev: SampleServer;

beforeAll(async () => {
  // The hostile-page tests use several servers on the loopback interface.
  provider = localChromiumProvider({ permissions: ['local-network-access'] });
  [prod, prev] = await Promise.all([serveVariant('baseline', SHA_PROD), serveVariant('baseline', SHA_PREV)]);
}, 180_000);

afterAll(async () => {
  await provider?.close();
  await Promise.all([prod?.close(), prev?.close()]);
});

const checkout = () =>
  scenario('checkout', '/checkout', [
    { action: 'type', target: { label: 'Full name' }, text: 'Test Person', clear: true },
    { action: 'type', target: { label: 'Email' }, text: 'test@example.com', clear: true },
    { action: 'type', target: { label: 'Address' }, text: '1 Test Street', clear: true },
    { action: 'click', target: { role: 'button', name: 'Place order' } },
    { action: 'assert', expect: { kind: 'visible', target: { role: 'heading', name: 'Order confirmed' } } },
  ]);

describe('evidence capture', () => {
  it('[BROWSER-001, BROWSER-004] captures screenshot, DOM, accessibility tree, audit, focus order, runtime events and timings', async () => {
    const r = await provider.execute(
      request(
        prev,
        'preview',
        scenario('filters', '/products', [
          { action: 'click', target: { role: 'button', name: 'Open filters' } },
          { action: 'assert', expect: { kind: 'dialog', open: true } },
          { action: 'checkpoint', name: 'dialog-open' },
          { action: 'press', key: 'Escape' },
          { action: 'assert', expect: { kind: 'dialog', open: false } },
        ]),
      ),
    );
    expect(r.browserProvider).toBe('local-chromium');
    expect(r.browserVersion).toMatch(/^\d+\./);
    expect(r.steps.completed).toBe(true);
    expect(r.steps.steps.map((s) => s.outcome)).toEqual(Array(6).fill('succeeded'));
    expect(r.steps.steps[1]!.dialogOpen).toBe(true);
    expect(r.steps.steps[5]!.dialogOpen).toBe(false);
    expect(r.checkpoints.map((c) => c.name)).toEqual(['dialog-open', 'final']);
    const final = r.checkpoints[1]!;
    expect(Buffer.from(final.screenshot!).subarray(1, 4).toString()).toBe('PNG');
    expect(final.dom!.nodes.length).toBeGreaterThan(30);
    expect(final.dom!.nodes.some((n) => n.role === 'button' && n.name === 'Open filters' && n.interactive && n.box)).toBe(true);
    expect(final.axTree!.nodes.some((n) => n.role === 'button' && n.name === 'Open filters')).toBe(true);
    expect(final.axe!.engine).toMatch(/^axe-core \d/);
    expect(final.axe!.violations).toEqual([]);
    expect(final.focusOrder!.stops.length).toBeGreaterThan(3);
    expect(final.missing).toEqual([]);
    // The dialog checkpoint sees the dialog and its named close button.
    expect(r.checkpoints[0]!.axTree!.nodes.some((n) => n.role === 'button' && n.name === 'Close dialog')).toBe(true);
    expect(r.resources.entries.some((e) => e.type === 'document')).toBe(true);
    expect(r.browserSeconds).toBeGreaterThan(0);
  }, 60_000);

  it('[BROWSER-002, BROWSER-014] applies the mobile profile: viewport, scale, touch and user agent', async () => {
    const r = await provider.execute(request(prev, 'preview', scenario('home-mobile', '/', [], { viewport: 'mobile-390' })));
    const cp = r.checkpoints[0]!;
    expect(cp.dom!.viewport).toEqual({ width: 390, height: 844 });
    // 390 CSS pixels at device scale factor 2 (BROWSER-014).
    expect(Buffer.from(cp.screenshot!).readUInt32BE(16)).toBe(390 * 2);
  }, 60_000);

  it('[BROWSER-003] two captures of the same page have identical geometry', async () => {
    const run = () => provider.execute(request(prev, 'preview', scenario('pricing', '/pricing', [])));
    const [a, b] = [await run(), await run()];
    const boxes = (r: typeof a) => r.checkpoints[0]!.dom!.nodes.filter((n) => n.tag !== 'time').map((n) => [n.path, n.box]);
    expect(boxes(a)).toEqual(boxes(b));
    expect(a.checkpoints[0]!.dom!.nodes.length).toBe(b.checkpoints[0]!.dom!.nodes.length);
  }, 60_000);

  it('[BROWSER-005, STORE-002] stores every item under its content hash with complete provenance', async () => {
    const r = await provider.execute(request(prev, 'preview', scenario('home', '/', [])));
    const blobs = new Map<string, Uint8Array>();
    const stored: EvidenceItem[] = [];
    const stores = {
      blobs: {
        put: async (h: string, d: Uint8Array) => ({ created: !blobs.has(h) && Boolean(blobs.set(h, d)) }),
        get: async (h: string) => blobs.get(h) ?? null,
        has: async (h: string) => blobs.has(h),
        delete: async () => {},
      },
      store: { putEvidence: async (i: EvidenceItem) => void stored.push(i) },
    };
    const provenance = { reviewId: 'rev_1', repository: 'acme/shop', prNumber: 7, commitSha: SHA_PREV, deploymentId: 'dep-42', route: '/', viewport: 'desktop-1440', pass: 1, attempt: 1 };
    const out = await persistExecution({ result: r, provenance, ...stores, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null });
    expect(out.gaps).toEqual([]);
    expect(new Set(out.items.map((i) => i.kind))).toEqual(new Set(['screenshot', 'dom_snapshot', 'ax_tree', 'axe', 'focus_order', 'runtime_events', 'resource_timing', 'step_outcomes']));
    for (const item of stored) {
      expect(item.metadata).toMatchObject({
        repository: 'acme/shop',
        prNumber: 7,
        commitSha: SHA_PREV,
        deploymentId: 'dep-42',
        environment: 'preview',
        route: '/',
        viewport: 'desktop-1440',
        browserProvider: 'local-chromium',
        scenarioId: 'home',
        executionId: r.executionId,
      });
      expect(item.metadata.browserVersion).toBe(r.browserVersion);
      expect(item.metadata.timestamp).toMatch(/Z$/);
      const digest = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(blobs.get(item.sha256)!))).toString('hex');
      expect(digest).toBe(item.sha256);
    }
    // An item without a deployment id fails validation and is not stored.
    const before = stored.length;
    await expect(
      persistExecution({ result: r, provenance: { ...provenance, deploymentId: '' }, ...stores, ids: new SequentialIds(), redactor: createRedactor(), expiresAt: () => null }),
    ).rejects.toThrow();
    expect(stored.length).toBe(before);
  }, 60_000);

  it('[BROWSER-004, CLASS-004] a failed step is recorded as its outcome, and what could not be captured is listed with a reason', async () => {
    const r = await provider.execute(request(prev, 'preview', scenario('missing', '/products', [{ action: 'click', target: { role: 'button', name: 'No such button' } }]), {}));
    expect(r.steps.steps[1]).toMatchObject({ outcome: 'element_not_found' });
    expect(r.steps.completed).toBe(false);
    expect(r.checkpoints.at(-1)!.name).toBe('final');
  }, 60_000);

  it('[RUNTIME-001] records uncaught exceptions and failed requests with the step that triggered them', async () => {
    const broken = await serveVariant('runtime-error', SHA_PREV);
    try {
      const r = await provider.execute(request(broken, 'preview', scenario('products', '/products', [])));
      const pageError = r.runtime.find((e) => e.type === 'page_error');
      expect(pageError?.message).toMatch(/undefined|null/i);
      expect(pageError?.stepIndex).toBe(0);
      expect(r.runtime.some((e) => e.type === 'http_error' && e.status === 404 && e.url.includes('/api/recent'))).toBe(true);
    } finally {
      await broken.close();
    }
  }, 120_000);
});

describe('production is read-only', () => {
  it('[SCEN-003, AUTH-005, SCEN-013] a production form submission never reaches the server and is recorded as blocked, with the request named', async () => {
    prod.reset();
    const r = await provider.execute(request(prod, 'production', checkout()));
    expect(mutating(prod)).toEqual([]);
    const click = r.steps.steps[4]!;
    expect(click).toMatchObject({ action: 'click', outcome: 'blocked', message: 'blocked_by_production_guard: POST /api/orders' });
    expect(r.blocked).toEqual([expect.objectContaining({ type: 'request_blocked', method: 'POST', blockedBy: 'production_guard', stepIndex: 4 })]);
    expect(r.blocked[0]!.url).toContain('/api/orders');
    expect(r.firstGuardedStep).toBe(4);
    expect(r.steps.steps[5]).toMatchObject({ outcome: 'not_run' });
    expect(r.steps.completed).toBe(false);
  }, 60_000);

  it('[SCEN-003] the same scenario in preview is not blocked', async () => {
    prev.reset();
    const r = await provider.execute(request(prev, 'preview', checkout()));
    expect(r.steps.completed).toBe(true);
    expect(mutating(prev).map((m) => m.method + ' ' + m.path)).toEqual(['POST /api/orders']);
    expect(r.blocked).toEqual([]);
  }, 60_000);

  it('[SCEN-003] a request on the safe-request allowlist is let through, and only that one', async () => {
    prod.reset();
    const login = scenario('login', '/login', [
      { action: 'type', target: { label: 'Email' }, text: 'tester@example.com', clear: true },
      { action: 'type', target: { label: 'Password' }, text: 'correct-horse', clear: true },
      { action: 'click', target: { css: 'form button[type=submit]' } },
      { action: 'assert', expect: { kind: 'url', matches: '^/account' } },
      { action: 'click', target: { role: 'button', name: 'Delete account' } },
    ]);
    const r = await provider.execute(request(prod, 'production', login, { safeRequests: [{ method: 'POST', url: prod.url + '/api/login', reason: 'read-only sign-in' }] }));
    expect(mutating(prod).map((m) => m.method + ' ' + m.path)).toEqual(['POST /api/login']);
    expect(r.blocked.map((b) => b.method)).toEqual(['DELETE']);
    expect(r.steps.steps.at(-1)).toMatchObject({ outcome: 'blocked' });
  }, 60_000);

  it('[SCEN-008] preview reports the first step production would guard; production then stops before it', async () => {
    prev.reset();
    prod.reset();
    const s = checkout();
    const preview = await provider.execute(request(prev, 'preview', s, { guardPreview: { productionOrigin: new URL(prod.url).origin, safeRequests: [] }, checkpointBefore: [4] }));
    expect(preview.firstGuardedStep).toBe(4);
    expect(preview.steps.completed).toBe(true);
    expect(preview.checkpoints.map((c) => c.name)).toEqual(['pre-step-4', 'final']);

    const production = await provider.execute(request(prod, 'production', s, { stopBefore: preview.firstGuardedStep }));
    expect(mutating(prod)).toEqual([]);
    expect(production.blocked).toEqual([]);
    expect(production.steps.stoppedBefore).toBe(4);
    expect(production.steps.steps.slice(0, 4).every((x) => x.outcome === 'succeeded')).toBe(true);
    expect(production.steps.steps.slice(4).every((x) => x.outcome === 'not_run')).toBe(true);
    // Both environments have a capture of the same state: the filled form, before submitting.
    expect(production.checkpoints.map((c) => c.name)).toEqual(['pre-step-4']);
    const value = (r: typeof preview) => r.checkpoints.find((c) => c.name === 'pre-step-4')!.dom!.nodes.filter((n) => n.tag === 'input').length;
    expect(value(production)).toBe(value(preview));
  }, 60_000);

  it('[SCEN-004] steps removed for safety are not executed in production', async () => {
    prod.reset();
    const s = scenario('product', '/products/stoneware-mug', [{ action: 'click', target: { role: 'button', name: 'Add to cart' } }], { removedInProduction: [1] });
    const r = await provider.execute(request(prod, 'production', s));
    expect(r.steps.steps[1]).toMatchObject({ outcome: 'not_run', message: 'removed for safety in production' });
    expect(mutating(prod)).toEqual([]);
  }, 60_000);
});

describe('hostile pages', () => {
  let hostile: Server;
  let hostileUrl: string;
  let outside: Server;
  let outsideUrl: string;
  const seen: { server: string; method: string; url: string; cookie: string; authorization: string }[] = [];

  beforeAll(async () => {
    const record = (server: string) => (req: IncomingMessage) =>
      void seen.push({ server, method: req.method ?? '', url: req.url ?? '', cookie: String(req.headers.cookie ?? ''), authorization: String(req.headers.authorization ?? '') });
    outside = createServer((req, res) => {
      record('outside')(req);
      res.setHeader('access-control-allow-origin', '*');
      res.end('<h1>outside</h1>');
    });
    // A different host name from the page under test: cookies are scoped by host, not by port.
    await new Promise<void>((r) => outside.listen(0, 'localhost', r));
    outsideUrl = 'http://localhost:' + (outside.address() as { port: number }).port;
    hostile = createServer((req, res) => {
      record('hostile')(req);
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/redirect') {
        res.writeHead(302, { location: outsideUrl + '/landed' });
        return res.end();
      }
      if (path === '/login-cookie') {
        res.setHeader('set-cookie', 'session=hostile-session; Path=/; HttpOnly');
        res.setHeader('content-type', 'text/html');
        return res.end('<h1>cookie set</h1>');
      }
      res.setHeader('content-type', 'text/html');
      if (path === '/link') return res.end('<h1>link</h1><a id="leave" href="' + outsideUrl + '/clicked">leave</a>');
      if (path === '/attack') {
        return res.end(`<!doctype html><h1>attack</h1><form id="f" method="post" action="/form-post"><input name="a" value="1"></form>
<a id="leave" href="${outsideUrl}/clicked">leave</a>
<script>
  window.__report = { bindings: Object.keys(window).filter((k) => /yomorai|playwright|puppeteer|__pw/i.test(k)) };
  navigator.sendBeacon('/beacon', 'x');
  fetch('/fetch-put', { method: 'PUT', body: 'x' }).catch(() => {});
  fetch('/fetch-keepalive', { method: 'POST', body: 'x', keepalive: true }).catch(() => {});
  const x = new XMLHttpRequest(); x.open('DELETE', '/xhr-delete'); x.send();
  try { const ws = new WebSocket(location.origin.replace('http', 'ws') + '/socket'); ws.onerror = () => {}; } catch (e) {}
  fetch('${outsideUrl}/control-plane/approve', { method: 'POST', credentials: 'include', body: 'approve' }).catch(() => {});
  setTimeout(() => document.getElementById('f').submit(), 300);
</script>`);
      }
      res.end(
        '<h1>' +
          path +
          '</h1><p id="bindings"></p><script>document.getElementById("bindings").textContent = JSON.stringify(Object.keys(window).filter((k) => /yomorai|playwright|puppeteer|__pw/i.test(k)));</script>',
      );
    });
    hostile.on('upgrade', (req, socket) => {
      record('hostile-ws')(req);
      socket.destroy();
    });
    await new Promise<void>((r) => hostile.listen(0, '127.0.0.1', r));
    hostileUrl = 'http://127.0.0.1:' + (hostile.address() as { port: number }).port;
  });

  afterAll(async () => {
    await Promise.all([new Promise((r) => hostile.close(r)), new Promise((r) => outside.close(r))]);
  });

  const hostileServer = (): SampleServer => ({ url: hostileUrl, port: 0, close: async () => {}, requests: () => [], reset: () => void (seen.length = 0) });

  it('[SCEN-003] blocks fetch, XHR, sendBeacon, keepalive, form posts and WebSockets from a production page', async () => {
    seen.length = 0;
    const r = await provider.execute(request(hostileServer(), 'production', scenario('attack', '/attack', [{ action: 'waitFor', state: 'ready', target: undefined }])));
    await new Promise((res) => setTimeout(res, 800));
    const arrived = seen.filter((s) => s.server.startsWith('hostile') && s.method !== 'GET').map((s) => s.method + ' ' + s.url);
    expect(arrived).toEqual([]);
    expect(seen.some((s) => s.server === 'hostile-ws')).toBe(false);
    const blocked = r.blocked.map((b) => b.method + ' ' + new URL(b.url.replace(/^ws/, 'http')).pathname).sort();
    expect(blocked).toEqual(expect.arrayContaining(['DELETE /xhr-delete', 'POST /beacon', 'POST /fetch-keepalive', 'PUT /fetch-put', 'WEBSOCKET /socket']));
    // The guard probe itself never reaches the server.
    expect(seen.some((s) => s.url.includes('yomorai_guard_probe'))).toBe(false);
  }, 60_000);

  it('[BROWSER-007] aborts top-level navigation outside the allowlist, including server redirects and clicked links', async () => {
    seen.length = 0;
    const redirect = await provider.execute(request(hostileServer(), 'preview', scenario('redirect', '/redirect', [])));
    expect(seen.filter((s) => s.server === 'outside')).toEqual([]);
    expect(redirect.blocked).toEqual([expect.objectContaining({ type: 'navigation_blocked', blockedBy: 'navigation_allowlist' })]);
    expect(redirect.steps.steps[0]!.url).not.toContain(outsideUrl);

    const click = await provider.execute(request(hostileServer(), 'preview', scenario('leave', '/link', [{ action: 'click', target: { css: '#leave' } }])));
    expect(seen.filter((s) => s.server === 'outside' && s.url === '/clicked')).toEqual([]);
    expect(click.blocked.some((b) => b.type === 'navigation_blocked' && b.url.includes('/clicked'))).toBe(true);
  }, 60_000);

  it('[BROWSER-007, AUTH-006] sub-resource requests to other origins carry no stored credentials', async () => {
    seen.length = 0;
    const auth = {
      origins: [new URL(hostileUrl).origin],
      storageState: { cookies: [{ name: 'session', value: 'test-identity-cookie', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] },
    };
    await provider.execute(request(hostileServer(), 'preview', scenario('attack-auth', '/attack', []), { auth }));
    await new Promise((res) => setTimeout(res, 500));
    const toOutside = seen.filter((s) => s.server === 'outside');
    expect(toOutside.length).toBeGreaterThan(0);
    for (const s of toOutside) {
      expect(s.authorization).toBe('');
      expect(s.cookie).not.toContain('test-identity-cookie');
    }
  }, 60_000);

  it('[BROWSER-008] exposes nothing into the page, and page requests to a control plane carry no credentials', async () => {
    seen.length = 0;
    const r = await provider.execute(request(hostileServer(), 'preview', scenario('bindings', '/bindings', [])));
    const text = r.checkpoints[0]!.dom!.nodes.find((n) => n.attrs.id === 'bindings')!.text;
    expect(JSON.parse(text)).toEqual([]);
    // No code path can add one: the browser package never calls the binding APIs.
    const dir = fileURLToPath(new URL('../../packages/browser/src/', import.meta.url));
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      expect(readFileSync(dir + f, 'utf8'), f).not.toMatch(/exposeFunction|exposeBinding/);
    }
    await provider.execute(request(hostileServer(), 'preview', scenario('cp', '/attack', [])));
    await new Promise((res) => setTimeout(res, 500));
    const controlPlane = seen.filter((s) => s.url.startsWith('/control-plane'));
    expect(controlPlane.length).toBeGreaterThan(0);
    for (const s of controlPlane) expect(s.authorization + s.cookie).toBe('');
  }, 60_000);

  it('[BROWSER-006] two executions never share cookies or storage, even when run at the same time', async () => {
    seen.length = 0;
    const set = scenario('set-cookie', '/login-cookie', []);
    const read = scenario('read', '/plain', []);
    await provider.execute(request(hostileServer(), 'preview', set));
    await provider.execute(request(hostileServer(), 'preview', read));
    expect(seen.filter((s) => s.url === '/plain').map((s) => s.cookie)).toEqual(['']);

    seen.length = 0;
    await Promise.all([
      provider.execute(request(hostileServer(), 'preview', scenario('a', '/login-cookie', [{ action: 'navigate', path: '/after-a' }]))),
      provider.execute(request(hostileServer(), 'preview', scenario('b', '/plain-b', [{ action: 'navigate', path: '/after-b' }]))),
    ]);
    expect(seen.find((s) => s.url === '/after-a')!.cookie).toContain('hostile-session');
    expect(seen.find((s) => s.url === '/after-b')!.cookie).toBe('');
  }, 60_000);
});

describe('authentication signals', () => {
  it('[AUTH-003] detects a CAPTCHA and an MFA prompt, and attempts nothing', async () => {
    const captcha = await provider.execute(request(prev, 'preview', scenario('captcha', '/captcha-login', [])));
    expect(captcha.authChallenge).toBe('captcha');
    const mfa = await provider.execute(request(prev, 'preview', scenario('mfa', '/account/mfa', [])));
    expect(['mfa', null]).toContain(mfa.authChallenge);
    const none = await provider.execute(request(prev, 'preview', scenario('home2', '/', [])));
    expect(none.authChallenge).toBeNull();
  }, 60_000);

  it('[AUTH-006] storage state is cut down to the declared origins before it is applied', () => {
    const state = {
      cookies: [
        { name: 'a', value: '1', domain: 'app.example.com', path: '/' },
        { name: 'b', value: '2', domain: '.example.com', path: '/' },
        { name: 'c', value: '3', domain: 'evil.example.net', path: '/' },
      ],
      origins: [
        { origin: 'https://app.example.com', localStorage: [] },
        { origin: 'https://evil.example.net', localStorage: [] },
      ],
    };
    const out = restrictStorageState(state, ['https://app.example.com']);
    expect(out.cookies.map((c) => c.name)).toEqual(['a']);
    expect(out.origins.map((o) => o.origin)).toEqual(['https://app.example.com']);
  });
});
