import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SequentialIds, type BrowserProvider } from '@yomorai/core';
import { persistExecution } from '@yomorai/browser';
import { createRedactor } from '@yomorai/security';
import { MemoryBlobStore } from '@yomorai/storage';
import type { EvidenceItem } from '@yomorai/schemas';
import { pageOf } from '@yomorai/analysis-dom';
import { thirdPartyDiffers } from '@yomorai/analysis-visual';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { analysis, request, scenario, serveVariant, type SampleServer } from './sample.ts';

/**
 * BROWSER-010: readiness from observable signals, and BROWSER-013: the lighter second production pass,
 * on a real browser against pages built to give each signal.
 */

const PAGES: Record<string, string> = {
  // Raises the application's readiness signal 80 ms after load, while a request stays open for 3 s.
  '/signal': `<h1>signal</h1><script>
    window.addEventListener('load', () => { fetch('/hold?ms=3000'); setTimeout(() => { document.body.insertAdjacentHTML('beforeend', '<p id="ready">ready</p>'); window.__APP_READY__ = true; }, 80); });
  </script>`,
  // Loads its content with a request that starts after load and takes 300 ms.
  '/idle': `<h1>idle</h1><script>
    window.addEventListener('load', () => setTimeout(() => fetch('/hold?ms=300').then(() => document.body.insertAdjacentHTML('beforeend', '<p id="loaded">loaded</p>')), 20));
  </script>`,
  // Never stops talking to the server.
  '/chatty': `<h1>chatty</h1><script>setInterval(() => fetch('/hold?ms=60'), 40);</script>`,
  // Styled by a font provider on another origin (CDN_PAGE below), as a page using a hosted font service is.
  '/hosted-font': `<link rel="stylesheet" href="{CDN}/css2?family=Display&key=k-123"><h1>hosted font</h1>`,
};

let server: Server;
let cdn: Server;
let cdnUrl = '';
/** The style sheets the font provider answers with, in turn: a provider that serves one version, then another. */
let cdnServed = 0;
let site: SampleServer;
let browser: BrowserProvider;
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/hold') return void setTimeout(() => res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'), Number(url.searchParams.get('ms') ?? 0));
    const page = PAGES[url.pathname];
    if (!page) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>t</title><body>' + page.replace('{CDN}', cdnUrl) + '</body>');
  });
  cdn = createServer((_req, res) => {
    const version = ++cdnServed;
    res.writeHead(200, { 'content-type': 'text/css', 'access-control-allow-origin': '*' }).end('/* v' + version + ' */ h1 { letter-spacing: ' + version / 100 + 'px; }');
  });
  await new Promise<void>((resolve) => cdn.listen(0, '127.0.0.1', resolve));
  cdnUrl = 'http://127.0.0.1:' + (cdn.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port } as SampleServer;
  browser = localChromiumProvider();
  // The provider starts Chromium on its first execution; the timings below measure readiness waits, not that start.
  await browser.execute(visit('/idle'));
});
afterAll(async () => {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => cdn.close(() => resolve()));
});

const visit = (path: string, readiness: Partial<typeof analysis.readiness> = {}, over: Parameters<typeof request>[3] = {}) =>
  request(site, 'preview', scenario('r' + path.slice(1), path, []), { analysis: { ...analysis, readiness: { ...analysis.readiness, ...readiness } }, ...over });
const domHas = (r: Awaited<ReturnType<BrowserProvider['execute']>>, id: string) => r.checkpoints.at(-1)!.dom!.nodes.some((n) => n.attrs.id === id);

describe('readiness', () => {
  it('[BROWSER-010] a configured application signal ends the wait as soon as it holds, without a quiet window, and is recorded', async () => {
    const t0 = Date.now();
    const r = await browser.execute(visit('/signal', { appSignal: true }));
    expect(domHas(r, 'ready')).toBe(true);
    expect(r.steps.steps[0]).toMatchObject({ action: 'navigate', outcome: 'succeeded', readiness: 'app_signal' });
    expect(r.checkpoints.at(-1)!.readiness).toBe('app_signal');
    // The request held open for 3 s was not waited for.
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it('[BROWSER-010] without a signal, network idle is observed from request events: content loaded after load is captured', async () => {
    const r = await browser.execute(visit('/idle'));
    expect(domHas(r, 'loaded')).toBe(true);
    expect(r.steps.steps[0]).toMatchObject({ readiness: 'network_idle' });
  });

  it('[BROWSER-010] a page that never becomes network-idle is captured after the maximum wait, recorded as timeout', async () => {
    const t0 = Date.now();
    const r = await browser.execute(visit('/chatty', { maxWaitMs: 1000 }));
    const took = Date.now() - t0;
    expect(r.steps.steps[0]).toMatchObject({ outcome: 'succeeded', readiness: 'timeout' });
    expect(r.checkpoints).toHaveLength(1);
    expect(took).toBeGreaterThanOrEqual(1000);
    expect(took).toBeLessThan(6000);
  });
});

describe('third-party style sheets', () => {
  // The font provider is another server on the loopback interface.
  let hosted: BrowserProvider;
  beforeAll(() => {
    hosted = localChromiumProvider({ permissions: ['local-network-access'] });
  });
  afterAll(async () => {
    await hosted?.close();
  });

  it('[CLASS-009] are recorded by content, so two captures served different versions of one URL can be told apart', async () => {
    const first = await hosted.execute(visit('/hosted-font'));
    const second = await hosted.execute(visit('/hosted-font'));
    const [a, b] = [first.resources.thirdParty ?? [], second.resources.thirdParty ?? []];
    expect(a.map((r) => [r.url, r.kind])).toEqual([[cdnUrl + '/css2?family=Display&key=k-123', 'stylesheet']]);
    expect(b[0]!.sha256).not.toBe(a[0]!.sha256);
    // Named by host and path only: the query can carry a key.
    expect(thirdPartyDiffers(a, b)).toEqual([new URL(cdnUrl).host + '/css2']);
    // The page's own origin is not third party, and one version served twice is no difference.
    expect(thirdPartyDiffers(a, a)).toEqual([]);
    expect((await browser.execute(visit('/idle'))).resources.thirdParty).toBeUndefined();
  });
});

describe('a step that leads to another page', () => {
  // The storefront's journal: its link leaves through a 300 ms scripted exit transition; the page it opens slides a
  // panel in over 700 ms and adds its notes 400 ms after load, raising the readiness flag only then.
  let shop: SampleServer;
  beforeAll(async () => {
    shop = await serveVariant('baseline', 'c'.repeat(40));
  }, 180_000);
  afterAll(async () => {
    await shop?.close();
  });

  it('[BROWSER-010, CLASS-022] the page a link opens is awaited like a navigation: captured settled, and on that page', async () => {
    const s = scenario('nav-journal', '/journal/index.html', [
      { action: 'click', target: { role: 'link', name: 'Read the autumn notes', exact: true } },
      { action: 'assert', expect: { kind: 'url', matches: '^/journal/autumn\\.html$' } },
    ]);
    const r = await browser.execute(request(shop, 'preview', s));
    expect(r.steps.completed).toBe(true);
    const dom = r.checkpoints.at(-1)!.dom!;
    // Recorded on the page shown (CLASS-022), not the page the scenario started on.
    expect(new URL(dom.url).pathname).toBe('/journal/autumn.html');
    expect(pageOf(s.route, dom)).toBe('/journal/autumn.html');
    // The destination's readiness flag was awaited: its late content is there.
    expect(dom.nodes.some((n) => n.attrs.id === 'notes')).toBe(true);
    // And its scripted entrance had finished: the panel is at rest, 240 px in from the body's 48 px padding.
    expect(dom.nodes.find((n) => n.attrs.id === 'panel')?.box?.x).toBe(288);
  });
});

describe('second production pass', () => {
  it('[BROWSER-013] pass two captures screenshots and DOM snapshots only: no accessibility, focus or timing evidence', async () => {
    const run = async (capture: 'full' | 'variance') => {
      const result = await browser.execute(visit('/idle', {}, { environment: 'production', capture, audits: { axe: true, focusOrder: capture === 'full' } }));
      const items: EvidenceItem[] = [];
      const persisted = await persistExecution({
        result,
        provenance: {
          reviewId: 'rev-1',
          repository: 'acme/shop',
          prNumber: 1,
          commitSha: 'a'.repeat(40),
          deploymentId: 'd-1',
          route: '/idle',
          viewport: 'desktop-1440',
          pass: capture === 'full' ? 1 : 2,
          attempt: 1,
        },
        blobs: new MemoryBlobStore(),
        store: { putEvidence: async (e) => void items.push(e) },
        ids: new SequentialIds(),
        redactor: createRedactor([]),
        expiresAt: () => null,
      });
      return { kinds: new Set(items.map((e) => e.kind)), gaps: persisted.gaps };
    };
    const second = await run('variance');
    expect(second.kinds).toEqual(new Set(['screenshot', 'dom_snapshot', 'runtime_events', 'step_outcomes']));
    expect(second.gaps).toEqual([]);
    const first = await run('full');
    for (const kind of ['ax_tree', 'axe', 'resource_timing']) expect(first.kinds.has(kind as never)).toBe(true);
  });
});
