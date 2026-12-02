/**
 * DEPLOYOPS-008 in a real browser: the setup page's own forms pass its cross-site check. Requests built by hand
 * carried a proper Origin; Chrome sends `Origin: null` when the page's referrer policy is `no-referrer`, so the token
 * form was refused on a real deployment. This drives the page as a person does.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { createLogger, memorySink } from '@yomorai/telemetry';
import { SqlMetadataStore } from '@yomorai/storage';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';
import { handleSetup, type SetupDeps } from '../../apps/worker/src/setup.ts';

const TOKEN = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';

let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  const driver = nodeSqliteDriver(':memory:');
  await new SqlMetadataStore(driver, { clock: { now: () => Date.now() } }).migrate();
  const deps: SetupDeps = {
    settings: { SETUP_TOKEN: TOKEN, YOMORAI_CREDENTIALS_KEY: 'ab'.repeat(32), SESSION_SECRET: 's'.repeat(40) },
    driver,
    configured: async () => false,
    schemaUpToDate: async () => true,
    fetch: (async () => new Response('not used', { status: 500 })) as typeof fetch,
    now: () => Date.now(),
    logger: createLogger({ sink: memorySink().sink }),
  };
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const request = new Request(base + (req.url ?? '/'), { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const response = await handleSetup(request, deps);
    const out: Record<string, string> = {};
    response.headers.forEach((v, k) => (out[k] = v));
    res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  // localhost: a secure context over http, so the page's Secure cookie is kept as on https.
  base = 'http://localhost:' + (server.address() as { port: number }).port;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
});

describe('the setup page in a browser (DEPLOYOPS-008)', () => {
  it('[DEPLOYOPS-008] the token form and the App form, submitted from the page, are accepted', async () => {
    const page = await browser.newPage();
    const posts: { url: string; status: number }[] = [];
    page.on('response', (r) => void (r.request().method() === 'POST' && posts.push({ url: new URL(r.url()).pathname, status: r.status() })));
    // GitHub is never contacted: the App form's target is answered here.
    await page.route('https://github.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>GitHub</h1>' }));

    await page.goto(base + '/setup');
    await page.fill('#token', TOKEN);
    await page.click('button[type=submit]');
    await expect.poll(() => page.locator('h1').textContent()).toBe('Create the GitHub App');
    expect(posts[0]).toEqual({ url: '/setup', status: 303 });

    await page.click('button[type=submit]');
    await expect.poll(() => posts.find((p) => p.url === '/setup/app')?.status).toBe(200);
    expect(await page.content()).not.toContain('must be sent from this page');
    await page.close();
  }, 60_000);
});

describe('the setup token field (DEPLOYOPS-008)', () => {
  /** The field's border and focus ring colours, and the page's error colour, as the browser computes them. */
  const look = (page: Page) =>
    page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('#token')!;
      const probe = document.createElement('span');
      probe.style.color = 'var(--signal)';
      document.body.append(probe);
      const signal = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(input);
      return { border: style.borderTopColor, outline: style.outlineColor, signal, focused: document.activeElement === input, invalid: input.getAttribute('aria-invalid') };
    });

  it("[DEPLOYOPS-008] the setup page's token field shows no error before anything is typed, even focused; after a token the server refuses it does", async () => {
    const page = await browser.newPage();
    await page.goto(base + '/setup');
    const first = await look(page);
    expect(first.focused).toBe(true);
    expect(first.invalid).toBeNull();
    expect(first.border).not.toBe(first.signal);
    expect(first.outline).not.toBe(first.signal);
    expect(await page.locator('[role=alert]').count()).toBe(0);

    // A wrong token of the right length passes the browser's own checks and is refused by the server.
    await page.fill('#token', 'f'.repeat(64));
    await page.click('button[type=submit]');
    await expect.poll(() => page.locator('[role=alert]').count()).toBe(1);
    const refused = await look(page);
    expect(refused.invalid).toBe('true');
    expect(refused.border).toBe(refused.signal);
    expect(await page.locator('#token').getAttribute('aria-describedby')).toBe('token-error');
    await page.close();
  }, 60_000);
});
