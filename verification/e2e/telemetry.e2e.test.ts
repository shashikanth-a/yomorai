/**
 * SCEN-012 / SCEN-013 in a real browser: a production page whose scripts send telemetry on load, the way
 * Cloudflare Web Analytics does (an xhr POST to the site's own /cdn-cgi/rum), plus a fetch to an `ignoredRequests`
 * path. The guard blocks both (neither reaches the server) without stopping the visit. A beacon, and a form that
 * posts to a listed path, still stop their step, and the blocking request is named.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { request, scenario, type SampleServer } from './sample.ts';

const PAGE = `<!doctype html><html><head><title>Shop</title></head><body>
<h1>Shop</h1><p id="status">loading</p>
<form id="order" method="post" action="/api/orders"><button type="submit">Place order</button></form>
<form id="subscribe" method="post" action="/api/telemetry/subscribe"><button type="submit">Subscribe</button></form>
<script>
  // Cloudflare Web Analytics sends an xhr POST to the site's own origin.
  const x = new XMLHttpRequest(); x.open('POST', '/cdn-cgi/rum?'); x.send('{"t":1}');
  if (location.search === '?beacon') navigator.sendBeacon('/beacon', 'b');
  fetch('/api/telemetry/v1', { method: 'POST', body: 'e' }).catch(() => {});
  document.getElementById('status').textContent = 'ready';
</script></body></html>`;

function telemetrySite(): Promise<SampleServer & { server: Server }> {
  const log: { method: string; path: string }[] = [];
  const server = createServer((req, res) => {
    log.push({ method: req.method ?? 'GET', path: (req.url ?? '/').split('?')[0]! });
    if (req.method !== 'GET') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        url: 'http://127.0.0.1:' + port,
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
        requests: () => [...log],
        reset: () => void log.splice(0),
      });
    }),
  );
}

let provider: BrowserProvider;
let site: Awaited<ReturnType<typeof telemetrySite>>;
const ignoredRequests = (url: string) => [{ method: 'POST' as const, url: url + '/api/telemetry*', reason: 'our analytics' }];
const posted = () => site.requests().filter((r) => r.method !== 'GET');

beforeAll(async () => {
  provider = localChromiumProvider();
  site = await telemetrySite();
}, 60_000);
afterAll(async () => {
  await site?.close();
  await provider?.close();
});

describe('telemetry in production (SCEN-012)', () => {
  it('[SCEN-012, SCEN-003] Cloudflare Web Analytics and an ignoredRequests fetch are blocked and recorded, and the visit still succeeds', async () => {
    site.reset();
    const r = await provider.execute(request(site, 'production', scenario('home', '/', []), { ignoredRequests: ignoredRequests(site.url) }));
    expect(posted()).toEqual([]);
    expect(r.steps.steps[0]).toMatchObject({ action: 'navigate', outcome: 'succeeded' });
    expect(r.steps.completed).toBe(true);
    expect(r.firstGuardedStep).toBeNull();
    const paths = r.blocked.map((e) => new URL(e.url).pathname).sort();
    expect(paths).toEqual(['/api/telemetry/v1', '/cdn-cgi/rum']);
    for (const e of r.blocked) expect(e, e.url).toMatchObject({ type: 'request_blocked', blockedBy: 'production_guard', telemetry: true });
  }, 60_000);

  it('[SCEN-012, SCEN-008, SCEN-013] a form post on the same page still stops its step, and the step names the request', async () => {
    site.reset();
    const r = await provider.execute(
      request(site, 'production', scenario('order', '/', [{ action: 'click', target: { role: 'button', name: 'Place order' } }]), { ignoredRequests: ignoredRequests(site.url) }),
    );
    expect(posted()).toEqual([]);
    expect(r.steps.steps[0]).toMatchObject({ action: 'navigate', outcome: 'succeeded' });
    expect(r.steps.steps[1]).toMatchObject({ action: 'click', outcome: 'blocked', message: 'blocked_by_production_guard: POST /api/orders' });
    expect(r.firstGuardedStep).toBe(1);
    expect(r.steps.completed).toBe(false);
  }, 60_000);

  it('[SCEN-012, SCEN-008, SCEN-013] a beacon is not telemetry: it stops the visit, named', async () => {
    site.reset();
    const r = await provider.execute(request(site, 'production', scenario('beacon', '/?beacon', []), { ignoredRequests: ignoredRequests(site.url) }));
    expect(posted()).toEqual([]);
    expect(r.steps.steps[0]).toMatchObject({ action: 'navigate', outcome: 'blocked', message: 'blocked_by_production_guard: POST /beacon' });
  }, 60_000);

  it('[SCEN-012, SCEN-008] a form posting to an ignoredRequests path is a navigation, never telemetry: it stops its step', async () => {
    site.reset();
    const r = await provider.execute(
      request(site, 'production', scenario('subscribe', '/', [{ action: 'click', target: { role: 'button', name: 'Subscribe' } }]), { ignoredRequests: ignoredRequests(site.url) }),
    );
    expect(posted()).toEqual([]);
    expect(r.steps.steps[1]).toMatchObject({ action: 'click', outcome: 'blocked', message: 'blocked_by_production_guard: POST /api/telemetry/subscribe' });
  }, 60_000);

  it('[SCEN-012, SCEN-008] the preview run does not predict a production stop for telemetry, but does for the form post', async () => {
    const guardPreview = {
      productionOrigin: 'https://app.example.com',
      safeRequests: [],
      ignoredRequests: [{ method: 'POST' as const, url: 'https://app.example.com/api/telemetry*', reason: 'our analytics' }],
    };
    const visit = await provider.execute(request(site, 'preview', scenario('home', '/', []), { guardPreview }));
    expect(visit.firstGuardedStep).toBeNull();
    const order = await provider.execute(request(site, 'preview', scenario('order', '/', [{ action: 'click', target: { role: 'button', name: 'Place order' } }]), { guardPreview }));
    expect(order.firstGuardedStep).toBe(1);
  }, 60_000);

  it("[SCEN-012] without ignoredRequests, the site's own telemetry fetch is not telemetry: it stops the visit as before, named", async () => {
    site.reset();
    const r = await provider.execute(request(site, 'production', scenario('home', '/', [])));
    expect(posted()).toEqual([]);
    expect(r.steps.steps[0]).toMatchObject({ action: 'navigate', outcome: 'blocked', message: 'blocked_by_production_guard: POST /api/telemetry/v1' });
  }, 60_000);
});

describe('the CLI on a site whose production visit is blocked (SCEN-013, CLI-004)', () => {
  it('[SCEN-013, CLI-004] the report names the blocked request, says exit code 3, and the process exits 3', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yomorai-telemetry-'));
    try {
      const out: string[] = [];
      const err: string[] = [];
      // No ignoredRequests: the site's own POST /api/telemetry/v1 stops every production visit, so nothing is compared.
      const code = await runCli(['review', '--production', site.url, '--preview', site.url, '--routes', '/', '--viewports', 'desktop-1440', '--no-models'], {
        stdout: { write: (t) => void out.push(t) },
        stderr: { write: (t) => void err.push(t) },
        env: { HOME: join(dir, 'home') },
        cwd: dir,
        fetch,
      });
      const text = out.join('');
      // Preview predicted the stop (SCEN-008), so the note on the guarded step names the request.
      expect(text).toContain('step 1 changes state (POST /api/telemetry/v1 seen in preview; production would block it)');
      expect(text).toContain('Exit code: 3');
      expect(code).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
