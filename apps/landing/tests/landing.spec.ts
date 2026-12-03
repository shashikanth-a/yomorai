import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import axe from 'axe-core';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const repoRoot = join(root, '..', '..');
const provenance = JSON.parse(readFileSync(join(root, 'src', 'data', 'provenance.json'), 'utf8')) as {
  review: { id: string; baseSha: string; headSha: string; pr: { number: number; title: string } };
  otherReviews: { reviewId: string; pr: { number: number; title: string } }[];
  evidence: { file: string; sha256: string }[];
};
const html = readFileSync(join(dist, 'index.html'), 'utf8');

const sizes = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
] as const;

async function scrollThrough(page: Page) {
  await page.evaluate(async () => {
    const step = innerHeight * 0.8;
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
    }
  });
}

test.describe('first viewport', () => {
  for (const s of sizes) {
    test(`[LAND-002] headline, one-line explanation and primary CTA are visible without scrolling at ${s.width}×${s.height}`, async ({ page }) => {
      await page.setViewportSize(s);
      await page.goto('/');
      const inView = async (sel: string) => {
        const box = await page.locator(sel).first().boundingBox();
        expect(box, sel).not.toBeNull();
        expect(box!.y, sel).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height, sel).toBeLessThanOrEqual(s.height);
      };
      await expect(page.locator('h1')).toHaveText('Know what your pull request actually changed.');
      await inView('h1');
      await inView('.hero .sub');
      await inView('.hero .cta-row .btn.primary');
      await expect(page.locator('.hero .cta-row .btn.primary')).toHaveText(/Self-host it/);
    });
  }
});

test.describe('width', () => {
  for (const s of sizes) {
    test(`[LAND-011] the page does not scroll sideways at ${s.width}px`, async ({ page }) => {
      await page.setViewportSize(s);
      await page.goto('/');
      // Every chapter laid out and painted on the way down: a decoration wider than its chapter shows up here.
      await scrollThrough(page);
      const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(w.scroll).toBeLessThanOrEqual(w.client);
    });
  }
});

test('[LAND-001] the page covers the required content', async ({ page }) => {
  await page.goto('/');
  const text = (await page.evaluate(() => [...document.querySelectorAll('header, main, footer')].map((e) => e.textContent).join(' '))).replace(/\s+/g, ' ');
  const must: [string, RegExp][] = [
    ['value proposition', /reports only what the PR didn't mean to change/],
    ['how a review works', /INTENT.*CAPTURE.*COMPARE.*CLASSIFY.*REPORT/i],
    ['capabilities', /layout shift.*removed control.*lost accessible name.*broken navigation.*LCP.*new console error/],
    ['a real review', new RegExp(provenance.review.id)],
    ['evidence', /Provenance manifest/],
    ['architecture', /Worker.*Workflow.*Browser Run.*D1.*R2/],
    ['security and privacy model', /Approval is bound to the exact commit.*Production is read-only by enforcement.*Credentials never reach a model or a log/],
    ['bring your own infrastructure', /There is no Yomorai server\. There is nothing to sign up for\./],
    ['open source', /MIT/],
    ['quick start', /npx yomorai install-browser.*npx yomorai review --production.*npx yomorai init/],
    ['agents', /"command": "npx",\s*"args": \[\s*"-y",\s*"yomorai",\s*"mcp"\s*\]/],
    ['install CTA', /Set up Yomorai in this project\. Read .*agent-setup\.md.*Self-host on Cloudflare.*Start with the Action/],
  ];
  for (const [what, re] of must) expect(text, what).toMatch(re);
  // Every documentation link opens a page of the site's docs, and every link into the repository a file that exists.
  const repo = (await page.locator('header a.wide', { hasText: 'GitHub' }).first().getAttribute('href'))!;
  expect(repo).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
  const docLinks = [...new Set(await page.locator('a[href^="/docs/"], a[href^="/tutorial/"]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute('href')!.split('#')[0]!)))];
  expect(docLinks.length).toBeGreaterThan(5);
  for (const href of docLinks) expect((await page.request.get(href)).status(), href).toBe(200);
  const repoLinks = await page.locator(`a[href^="${repo}/blob/main/"], a[href^="${repo}/tree/main/"]`).evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
  for (const href of repoLinks) expect(existsSync(join(repoRoot, href.replace(/^.*\/(blob|tree)\/main\//, ''))), href).toBe(true);
  expect(await page.locator('#start details').count()).toBeGreaterThanOrEqual(6);
  await expect(page.locator('#report .md h3').first()).toBeAttached();
});

test('[LAND-007] the page carries its canonical address, a link preview, structured data, and files for crawlers and agents', async ({ page, request }) => {
  await page.goto('/');
  const meta = (sel: string) => page.locator(sel).first().getAttribute('content');
  const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
  expect(canonical).toMatch(/^https:\/\/[^/]+\/$/);
  expect(await meta('meta[property="og:url"]')).toBe(canonical);
  expect(await meta('meta[property="og:image"]')).toBe(canonical + 'og.png');
  expect(await meta('meta[name="twitter:card"]')).toBe('summary_large_image');
  for (const sel of ['meta[property="og:title"]', 'meta[property="og:description"]', 'meta[property="og:image:alt"]', 'meta[name="twitter:image"]']) expect(await meta(sel), sel).toBeTruthy();
  const data = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!) as Record<string, unknown>;
  expect(data).toMatchObject({ '@type': 'SoftwareApplication', name: 'Yomorai', url: canonical });
  // The preview image is 1200×630, and every discovery file is served.
  const og = await request.get('/og.png');
  expect(og.status()).toBe(200);
  const png = await og.body();
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  for (const path of ['/robots.txt', '/sitemap-index.xml', '/sitemap-0.xml', '/llms.txt', '/.well-known/security.txt']) expect((await request.get(path)).status(), path).toBe(200);
  // Every absolute address in them is this build's site, never another domain.
  expect(await (await request.get('/robots.txt')).text()).toContain('Sitemap: ' + canonical + 'sitemap-index.xml');
  expect(await (await request.get('/sitemap-index.xml')).text()).toContain(canonical + 'sitemap-0.xml');
  expect(await (await request.get('/sitemap-0.xml')).text()).toContain('<loc>' + canonical + '</loc>');
  expect(await (await request.get('/.well-known/security.txt')).text()).toContain('Canonical: ' + canonical + '.well-known/security.txt');
});

test('[LAND-004] the header navigation never overlaps the chapter ticker', async ({ page }) => {
  for (const width of [900, 1000, 1100, 1280, 1440]) {
    await page.setViewportSize({ width, height: 600 });
    await page.goto('/');
    const gap = await page.evaluate(() => {
      const ticker = Math.max(...[...document.querySelectorAll('.site-head nav a, .site-head nav span, .ticks')].map((e) => e.getBoundingClientRect().right));
      return document.querySelector('.head-nav')!.getBoundingClientRect().left - ticker;
    });
    expect(gap, `space at ${width}px`).toBeGreaterThanOrEqual(8);
  }
});

test('[LAND-006] the hero buttons lay out the same before and after the web fonts load (no layout shift)', async ({ browser }) => {
  // Lighthouse's phone is 412 px wide; side by side, whether the buttons fit depended on the font in use.
  const boxes = async (block: boolean) => {
    const page = await browser.newPage({ viewport: { width: 412, height: 823 }, isMobile: true });
    if (block) await page.route('**/*.woff2', (r) => r.abort());
    await page.goto('/');
    const out = await page.locator('.cta-row .btn').evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y), Math.round(r.width)];
      }),
    );
    await page.close();
    return out;
  };
  expect(await boxes(true)).toEqual(await boxes(false));
});

test('[LAND-008] the tutorial lists every chapter, loads its images, links home, and loads nothing from another origin', async ({ page, baseURL }) => {
  const outside: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) outside.push(r.url());
  });
  await page.goto('/tutorial/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Tutorial');
  const chapters = await page.locator('.sl-markdown-content h2').allTextContents();
  expect(chapters.length).toBeGreaterThanOrEqual(10);
  // The contents list names every chapter.
  const toc = await page.locator('starlight-toc a').allTextContents();
  for (const c of chapters) expect(toc.map((t) => t.trim())).toContain(c.trim());
  for (const img of await page.locator('.sl-markdown-content img').all()) {
    // Lazily loaded: in view first.
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), { message: (await img.getAttribute('src')) ?? '' }).toBe(true);
    expect(await img.getAttribute('alt')).toBeTruthy();
  }
  expect(outside).toEqual([]);
  // The contents list follows the reader.
  // A chapter is current once its heading reaches the top of the window, at any window height.
  for (const height of [600, 900, 1300]) {
    await page.setViewportSize({ width: 1280, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('[id="5-open-the-dashboard"]').evaluate((h) => window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 8));
    await expect(page.locator('starlight-toc a[aria-current="true"]'), `at ${height}px`).toHaveText(/Open the dashboard/);
  }
  // The landing page, the sitemap and llms.txt link to it.
  const tutorial = new URL('/tutorial/', (await page.locator('link[rel="canonical"]').getAttribute('href')) ?? baseURL).href;
  expect(await (await page.request.get('/sitemap-0.xml')).text()).toContain('<loc>' + tutorial + '</loc>');
  expect(await (await page.request.get('/llms.txt')).text()).toContain(tutorial);
  await page.goto('/');
  await expect(page.locator('a[href="/tutorial/"]').first()).toBeAttached();
});

test('[LAND-008] the tutorial has no serious or critical accessibility violation', async ({ page }) => {
  await page.goto('/tutorial/');
  await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(() => (window as unknown as { axe: typeof axe }).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }));
  const serious = result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map(
      (v) =>
        `${v.id}: ${v.nodes
          .map((n) => n.target.join(' '))
          .slice(0, 3)
          .join(', ')}`,
    );
  expect(serious).toEqual([]);
});

test.describe('install paths', () => {
  test('[LAND-009] the setup prompt points at the agent instructions this site serves, as Markdown with its own addresses', async ({ page, request }) => {
    await page.goto('/');
    const canonical = (await page.locator('link[rel="canonical"]').getAttribute('href'))!;
    const prompt = `Set up Yomorai in this project. Read ${canonical}agent-setup.md and follow it.`;
    // In the hero and in the install section, with a copy button carrying the whole prompt.
    expect(await page.locator(`.agent-chip [data-copy]`).getAttribute('data-copy')).toBe(prompt);
    expect(await page.locator(`#panel-agent [data-copy="${prompt}"]`).count()).toBe(1);
    const md = await request.get('/agent-setup.md');
    expect(md.status()).toBe(200);
    expect(md.headers()['content-type']).toContain('text/markdown');
    const text = await md.text();
    expect(text.startsWith('# Set up Yomorai')).toBe(true);
    expect(text).toContain('npx -y yomorai init');
    // What the first agent trial found missing: the default branch, reachable addresses, and the evidence folder.
    expect(text).toContain('default branch');
    expect(text).toContain('.yomorai/data/');
    expect(text).toMatch(/secret or API key without their yes/);
    expect(text).toMatch(/GitHub's runners\s+can\s+reach/);
    expect(text).toMatch(/\*\*Ask\*\*/);
    expect(text).toContain(canonical + 'docs/configuration/');
  });

  test('[LAND-009] every install path is offered, each snippet copyable, the one-click links match the README', async ({ page }) => {
    await page.goto('/');
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    const agent = page.locator('#panel-agent');
    for (const name of ['Add to VS Code', 'Add to Cursor']) {
      const href = (await agent.getByRole('link', { name }).getAttribute('href'))!;
      expect(readme, name).toContain(href);
    }
    expect(await agent.getByRole('link', { name: 'Open in Cursor' }).getAttribute('href')).toMatch(/^cursor:\/\/anysphere\.cursor-deeplink\/prompt\?text=Set%20up%20Yomorai/);
    for (const [panel, needle] of [
      ['#panel-agent', '"mcpServers"'],
      ['#panel-terminal', 'npx yomorai install-browser'],
      ['#panel-pr', 'uses: shashikanth-a/yomorai@'],
      ['#panel-pr', 'docker run --rm ghcr.io/shashikanth-a/yomorai'],
    ] as const) {
      const copies = await page.locator(`${panel} [data-copy]`).evaluateAll((bs) => bs.map((b) => (b as HTMLElement).dataset.copy ?? ''));
      expect(
        copies.some((c) => c.includes(needle)),
        `${panel}: ${needle}`,
      ).toBe(true);
    }
    await expect(page.locator('#panel-team a[href="/docs/self-hosting/"]')).toHaveCount(1);
  });

  test('[LAND-009] "Self-host it" opens the team panel and brings it on screen, every time', async ({ page }) => {
    await page.goto('/');
    const hero = page.locator('.cta-row a', { hasText: 'Self-host it' });
    for (let round = 0; round < 2; round++) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await hero.click();
      await expect(page.locator('#tab-team')).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#panel-team')).toBeInViewport();
      // Switch away; the second click has the same hash in the address and must still work.
      await page.locator('#tab-agent').click();
    }
  });

  test('[LAND-009] the install tabs work from the keyboard, and every panel shows without JavaScript', async ({ page, browser }) => {
    await page.goto('/');
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(4);
    await tabs.first().focus();
    for (const [key, id] of [
      ['ArrowRight', 'terminal'],
      ['ArrowRight', 'pr'],
      ['End', 'team'],
      ['ArrowRight', 'agent'],
      ['ArrowLeft', 'team'],
      ['Home', 'agent'],
    ] as const) {
      await page.keyboard.press(key);
      await expect(page.locator(`#tab-${id}`)).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator(`#tab-${id}`)).toBeFocused();
      for (const other of ['agent', 'terminal', 'pr', 'team']) await expect(page.locator(`#panel-${other}`)).toBeVisible({ visible: other === id });
    }
    const noScript = await browser.newContext({ javaScriptEnabled: false });
    const plain = await noScript.newPage();
    await plain.goto(page.url());
    for (const id of ['agent', 'terminal', 'pr', 'team']) await expect(plain.locator(`#panel-${id}`)).toBeVisible();
    await expect(plain.getByRole('tablist')).toBeHidden();
    await noScript.close();
  });
});

test('[LAND-003] every review id, SHA and PR title on the page resolves to the provenance manifest', async ({ page }) => {
  await page.goto('/');
  const text = await page.locator('body').innerText();
  const ids = new Set([provenance.review.id, ...provenance.otherReviews.map((r) => r.reviewId)]);
  for (const m of text.matchAll(/rev_[0-9a-z]+/g)) expect(ids.has(m[0]), m[0]).toBe(true);
  const shas = [provenance.review.baseSha, provenance.review.headSha];
  for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
    if (/^\d+$/.test(m[0])) continue;
    expect(
      shas.some((s) => s.startsWith(m[0])),
      m[0],
    ).toBe(true);
  }
  const titles = new Set([provenance.review.pr.title, ...provenance.otherReviews.map((r) => r.pr.title)]);
  for (const m of text.matchAll(/PR #(\d+) “([^”]+)”/g)) expect(titles.has(m[2]!), m[0]).toBe(true);
  for (const e of provenance.evidence) expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
  const res = await page.request.get('/evidence/provenance.json');
  expect(res.ok()).toBe(true);
});

test('[LAND-003] no unresolved placeholder reaches the built output', () => {
  const visible = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  for (const bad of ['<n>', '<sha7>', '<x>', '<id>', '<title>', '&lt;n&gt;', '&lt;sha7&gt;', 'undefined', 'NaN', '[object Object]', 'TODO', 'lorem']) {
    const body = bad === '<title>' ? visible.replace(/<title>[^<]+<\/title>/, '') : visible;
    expect(body.includes(bad), bad).toBe(false);
  }
});

test.describe('set pieces by keyboard, with equivalents', () => {
  test('[LAND-005] hero scan: a text equivalent, and the scan line is a real input', async ({ page }) => {
    await page.goto('/');
    const frame = page.locator('[data-scan] [data-frame]');
    await expect(frame).toHaveAttribute('role', 'img');
    await expect(frame).toHaveAttribute('aria-label', /production and preview captures/);
    await expect(frame).toHaveAttribute('aria-label', /F-004/);
    await expect(page.locator('#gl')).toHaveAttribute('aria-hidden', 'true');
    await page.waitForFunction(() => document.querySelector('[data-scan]')?.hasAttribute('data-ready'));
    const range = page.locator('#scan-x');
    await range.focus();
    await page.keyboard.press('End');
    // With the line at the far edge every difference has been scanned: all tags are lit.
    await expect.poll(() => page.locator('.stag.on').count()).toBe(await page.locator('.stag').count());
    await page.keyboard.press('Home');
    await expect.poll(() => page.locator('.stag.on').count()).toBe(0);
  });

  test('[LAND-005] capture: rail buttons, findings and the table view work from the keyboard', async ({ page }) => {
    await page.goto('/?gl=force'); // the live capture (its rail), also on a runner without a GPU
    const dom = page.locator('.rail-btn[data-jump="dom"]');
    await dom.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.rail-item[data-plate="dom"]')).toHaveAttribute('data-on', 'true');
    const diff = page.locator('.diff-btn').first();
    await diff.focus();
    await expect(page.locator('#readout')).toContainText((await diff.getAttribute('data-diff')) ?? 'F-');
    await page.locator('.rail [data-view-toggle]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#capture-table table').first()).toBeVisible();
    await expect(page.locator('#capture-table tbody th', { hasText: 'Accessibility tree' })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator('#capture-table')).toBeHidden();
  });

  test('[LAND-005] tolerance lens: lens position and tolerance are real inputs', async ({ page }) => {
    await page.goto('/');
    await page.locator('#compare').scrollIntoViewIfNeeded();
    const x = page.locator('#lens-x');
    await expect(x).toBeAttached({ timeout: 15_000 });
    const regions = page.locator('.ctl .l', { hasText: 'Regions above tolerance' }).locator('.v');
    await expect(regions).not.toHaveText('…', { timeout: 15_000 });
    const before = await x.inputValue();
    await page.locator('.lens-ring').focus();
    await page.keyboard.press('ArrowRight');
    await expect(x).not.toHaveValue(before);
    await expect(x).toHaveAttribute('aria-valuetext', /lens over .*percent of pixels differ/);
    const pixels = page.locator('.ctl .l', { hasText: 'Pixels above tolerance' }).locator('.v');
    const tol = page.locator('#lens-tol');
    await tol.focus();
    await page.keyboard.press('Home');
    await expect(tol).toHaveValue('0.01');
    await page.waitForTimeout(300);
    const n0 = Number(await regions.innerText());
    const p0 = parseFloat(await pixels.innerText());
    await page.keyboard.press('End');
    await expect(tol).toHaveValue('0.6');
    // A higher tolerance admits fewer pixels; the region counter is recomputed from the same mask.
    await expect.poll(async () => parseFloat(await pixels.innerText())).toBeLessThan(p0);
    expect(Number.isInteger(Number(await regions.innerText())) && n0 > 0).toBe(true);
    await page.locator('input[name="lens-mode"][value="sbs"]').check();
    await expect(page.locator('.sbs figure')).toHaveCount(2);
  });

  test('[LAND-005] trays: every pin is a button that names its finding', async ({ page }) => {
    await page.goto('/');
    const pin = page.locator('[data-pin-id]').first();
    await pin.focus();
    await page.keyboard.press('Enter');
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-pin-detail]')).toContainText((await pin.getAttribute('data-pin-id')) ?? 'F-');
  });

  test('[LAND-005] account boundary: the six steps are buttons, with a text path', async ({ page }) => {
    await page.goto('/');
    const step = page.locator('[data-step="1"]');
    await step.focus();
    await page.keyboard.press('Enter');
    await expect(step).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('[data-step-note]')).toContainText('Approval gate');
    await expect(page.locator('.path-list li')).toHaveCount(6);
  });
});

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });
  for (const s of sizes) {
    test(`[LAND-005] at ${s.width}px nothing moves on scroll and every plate is present as a still`, async ({ page }) => {
      await page.setViewportSize(s);
      const scene: string[] = [];
      page.on('request', (r) => {
        if (/scene\.[\w-]+\.js/.test(r.url())) scene.push(r.url());
      });
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'stills');
      const positions = async () =>
        page.evaluate(() => [...document.querySelectorAll('.pin-btn, .rail-item, .reveal, .tag3d, .capture-stills img')].map((e) => getComputedStyle(e).transform + '|' + getComputedStyle(e).opacity));
      const a = await positions();
      await scrollThrough(page);
      const b = await positions();
      expect(b).toEqual(a);
      expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(scene).toEqual([]);
      await expect(page.locator('.capture-stills figure')).toHaveCount(6);
      await expect(page.locator('.capture-stills figure img').first()).toBeVisible();
      for (const name of ['Pixels', 'DOM', 'Accessibility tree', 'Performance', 'Where they disagree', 'Pinned'])
        await expect(page.locator('.capture-stills h3', { hasText: name }).first()).toBeAttached();
      // The hero scan is still there, parked, with its findings lit.
      await expect(page.locator('.stag.on').first()).toBeVisible();
      await expect(page.locator('.sbs figure'))
        .toHaveCount(2, { timeout: 15_000 })
        .catch(async () => {
          await page.locator('#compare').scrollIntoViewIfNeeded();
          await expect(page.locator('.sbs figure')).toHaveCount(2);
        });
    });
  }
});

test('[LAND-004] no request leaves the origin and no cookie is set', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['data:', 'blob:'].includes(u.protocol) && u.origin !== origin) foreign.push(r.url());
  });
  await page.goto('/');
  await scrollThrough(page);
  await page.waitForTimeout(1500);
  expect(foreign).toEqual([]);
  expect(await page.context().cookies()).toEqual([]);
});

for (const reduced of [false, true]) {
  test(`[LAND-005] axe reports no serious or critical violations (${reduced ? 'reduced motion' : 'full motion'})`, async ({ browser, baseURL }) => {
    for (const s of sizes) {
      const ctx = await browser.newContext({ viewport: s, reducedMotion: reduced ? 'reduce' : 'no-preference', baseURL });
      const page = await ctx.newPage();
      await page.goto('/');
      await scrollThrough(page);
      await page.evaluate(() => scrollTo(0, 0));
      // Let one-shot settles (tray pins, line reveals) finish before measuring.
      // The hero sweep repeats forever and the depth animations follow the scroll: only finite, time-based ones must settle.
      await page.waitForFunction(
        () => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity || !(a.timeline instanceof DocumentTimeline)),
        null,
        { timeout: 10_000 },
      );
      // Lay out every chapter so axe measures real colours and sizes.
      await page.addStyleTag({ content: '.chapter { content-visibility: visible !important; }' });
      await page.addScriptTag({ content: axe.source });
      const result = await page.evaluate(async () =>
        (window as unknown as { axe: typeof axe }).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }),
      );
      const bad = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(
        bad.map(
          (v) =>
            `${v.id} (${v.impact}): ${v.nodes
              .slice(0, 3)
              .map((n) => n.target.join(' '))
              .join(', ')}`,
        ),
        `${s.name}`,
      ).toEqual([]);
      await ctx.close();
    }
  });
}

test('[LAND-005] colour tokens meet the contrast ratios in the design table', () => {
  const css = readFileSync(join(root, 'src', 'styles', 'global.css'), 'utf8');
  const token = (name: string) => {
    const m = new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(css);
    expect(m, name).not.toBeNull();
    return m![1]!;
  };
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x! + 0.05) / (y! + 0.05);
  };
  const night = token('night'),
    raised = token('night-3');
  // Revision 2 table (docs/design/landing.md §R2.3): every text colour on the stage and on its most raised surface.
  const pairs: [string, number][] = [
    ['bone', 17.1],
    ['bone-muted', 7.95],
    ['faint', 5.3],
    ['signal', 5.93],
    ['intended', 11.97],
    ['caution', 10.72],
    ['ambient', 7.69],
    ['dom', 6.24],
    ['ax', 14.42],
    ['beam', 16.71],
  ];
  for (const [name, spec] of pairs) {
    const r = ratio(token(name), night);
    expect(r, name).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(name), raised), name + ' on night-3').toBeGreaterThanOrEqual(4.5);
    expect(Math.abs(r - spec), `${name}: ${r.toFixed(2)} vs ${spec}`).toBeLessThan(0.35);
  }
  for (const banned of [/#[89a-f][0-9a-f]00[89a-f][0-9a-f]\b/i, /purple|violet/i]) expect(css).not.toMatch(banned);
});

test.describe('scenes', { tag: '@timing' }, () => {
  test('[LAND-006] the shared WebGL canvas draws the capture scene and holds its frame rate', async ({ page }) => {
    await page.goto('/?gl=force'); // the scenes, also on a runner without a GPU
    await page.evaluate('(() => { const el = document.querySelector("[data-pin]"); scrollTo(0, el.getBoundingClientRect().top + scrollY - 56); })()');
    await expect(page.locator('html')).toHaveAttribute('data-gl', 'on', { timeout: 30_000 });
    expect(await page.locator('canvas#gl').count()).toBe(1);
    expect(await page.locator('canvas').count()).toBeLessThanOrEqual(10); // one WebGL canvas; the rest are 2D (hero scan layers, lens)
    const renderer = String(
      await page.evaluate(
        '(() => { const c = document.createElement("canvas").getContext("webgl2"); const d = c && c.getExtension("WEBGL_debug_renderer_info"); return d ? c.getParameter(d.UNMASKED_RENDERER_WEBGL) : "unknown"; })()',
      ),
    );
    await page.evaluate('(() => { const el = document.querySelector("[data-pin]"); scrollTo(0, el.getBoundingClientRect().top + scrollY - 56 + 0.8 * (el.offsetHeight - innerHeight + 56)); })()');
    await page.waitForTimeout(1500);
    const box = (await page.locator('[data-stage="capture"]').boundingBox())!;
    const { PNG } = await import('pngjs');
    const png = PNG.sync.read(await page.screenshot({ clip: box }));
    const seen = new Set<number>();
    for (let i = 0; i < png.data.length; i += 4 * 97) seen.add((png.data[i]! >> 4) * 256 + (png.data[i + 1]! >> 4) * 16 + (png.data[i + 2]! >> 4));
    expect(seen.size, 'distinct colours in the scene').toBeGreaterThan(40);
    const fps = (await page.evaluate(`(async () => {
      const el = document.querySelector('[data-pin]'); const top = el.getBoundingClientRect().top + scrollY - 56; const span = el.offsetHeight - innerHeight + 56;
      // 180 frames, or 8 s when frames are slow (software GL draws about 2 a second): enough for a median either way.
      const times = []; let i = 0; const N = 180; let t0 = 0;
      await new Promise((done) => { function tick(t) { t0 ||= t; times.push(t); scrollTo(0, top + span * (0.05 + 0.9 * (i++ / N))); if (i < N && t - t0 < 8000) requestAnimationFrame(tick); else done(); } requestAnimationFrame(tick); });
      const d = times.slice(1).map((t, k) => t - times[k]).sort((a, b) => a - b);
      return { median: 1000 / d[Math.floor(d.length / 2)], p95: 1000 / d[Math.floor(d.length * 0.95)] };
    })()`)) as { median: number; p95: number };
    const line = `median ${fps.median.toFixed(1)} fps · 95th percentile ${fps.p95.toFixed(1)} fps · ${renderer}`;
    test.info().annotations.push({ type: 'frame rate', description: line });
    console.warn('[frame rate] ' + line);
    if (/swiftshader/i.test(renderer)) test.info().annotations.push({ type: 'note', description: 'software rasteriser: frame rate recorded, not judged' });
    else expect(fps.median).toBeGreaterThanOrEqual(55);
  });

  test('[LAND-006] capture: the timeline follows the scroll continuously, and the rail with it', async ({ page }) => {
    await page.goto('/?gl=force'); // the scenes, also on a runner without a GPU
    await page.evaluate('(() => { const el = document.querySelector("[data-pin]"); scrollTo(0, el.getBoundingClientRect().top + scrollY - 56); })()');
    await expect(page.locator('html')).toHaveAttribute('data-gl', 'on', { timeout: 30_000 });
    const samples: { s: number; p: number; k: string; cam: string; top: number }[] = [];
    for (let i = 0; i < 10; i++) {
      const s = 0.03 + (0.94 * i) / 9;
      await page.evaluate(
        `(() => { const el = document.querySelector("[data-pin]"); const hd = document.querySelector(".site-head").offsetHeight; const top = el.getBoundingClientRect().top + scrollY - hd; scrollTo(0, top + ${s} * (el.offsetHeight - (innerHeight - hd))); })()`,
      );
      // The timeline eases towards the scroll position: wait until the scroll trigger has taken this scroll (its
      // target is at s), then until the timeline has arrived there. A fixed wait was too short on a runner rendering
      // without a GPU; a timeline that does not follow the scroll still fails here, by timing out.
      await expect
        .poll(() => page.evaluate(`(() => { const y = window.__yomorai; const t = y.scrollProgress(); return Math.abs(t - ${s}) < 0.01 && Math.abs(y.progress() - t) < 0.002; })()`), {
          timeout: 15_000,
          message: `the timeline reaches the scroll position ${s.toFixed(2)}`,
        })
        .toBe(true);
      samples.push(
        (await page.evaluate(
          `(() => { const y = window.__yomorai; const c = y.capture.camera.position; return { s: ${s}, p: y.progress(), k: document.querySelector('.rail-item[data-on="true"]').dataset.key, cam: c.x.toFixed(3) + ',' + c.y.toFixed(3) + ',' + c.z.toFixed(3), top: document.querySelector('[data-stage="capture"]').getBoundingClientRect().top }; })()`,
        )) as { s: number; p: number; k: string; cam: string; top: number },
      );
    }
    test.info().annotations.push({ type: 'samples', description: samples.map((x) => `${x.s.toFixed(2)}→${x.p.toFixed(3)} ${x.k}`).join(' · ') });
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1]!,
        b = samples[i]!;
      // Strictly increasing and proportional: each step of scroll advances the timeline by the same amount (±15% of the range).
      expect(b.p, `p at ${b.s}`).toBeGreaterThan(a.p);
      expect(Math.abs(b.p - a.p - (b.s - a.s)), `step ${a.s.toFixed(2)}→${b.s.toFixed(2)}`).toBeLessThan(0.15 * (b.s - a.s) + 0.01);
      // And the picture moves on every step: no plateau.
      expect(b.cam, `camera at ${b.s}`).not.toBe(a.cam);
      // While the stage itself stays pinned in place.
      expect(Math.abs(b.top - samples[0]!.top), `stage top at ${b.s}`).toBeLessThanOrEqual(1);
    }
    // The rail is driven by the same value: its active step is the phase that contains p.
    const { PHASES } = await import('../src/scripts/timeline.ts');
    for (const x of samples) expect(x.k, `rail at p ${x.p.toFixed(3)}`).toBe((PHASES.find((ph) => x.p < ph.to) ?? PHASES[PHASES.length - 1]!).key);
  });
});

test.describe('scenes while scrolling', { tag: '@timing' }, () => {
  // Real wheel input, top to bottom and back, the way a reader scrolls: at every step the one WebGL canvas
  // may only be visible inside the chapter whose stage owns it, and never over another chapter's text.
  const check = `(() => {
    const c = document.querySelector('#gl');
    const owner = c ? c.closest('section[data-chapter]') : null;
    const shown = !!c && document.documentElement.dataset.gl === 'on' && getComputedStyle(c).display !== 'none' && Number(getComputedStyle(c).opacity) > 0;
    let vis = null;
    if (shown) {
      // The part of the canvas a reader can see: its box, clipped by every ancestor that clips.
      let r = c.getBoundingClientRect(); let l = r.left, t = r.top, rr = r.right, b = r.bottom;
      for (let e = c.parentElement; e && e !== document.body; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || cs.clipPath !== 'none') { const q = e.getBoundingClientRect(); l = Math.max(l, q.left); t = Math.max(t, q.top); rr = Math.min(rr, q.right); b = Math.min(b, q.bottom); }
      }
      l = Math.max(l, 0); t = Math.max(t, 0); rr = Math.min(rr, innerWidth); b = Math.min(b, innerHeight);
      if (rr > l && b > t) vis = { l, t, r: rr, b };
    }
    const bad = [];
    // The canvas ignores the pointer; let hit-testing see it for the duration of the check.
    const pe = c ? c.style.pointerEvents : '';
    if (c) c.style.pointerEvents = 'auto';
    for (const sec of document.querySelectorAll('main section[data-chapter]')) {
      if (sec === owner) continue;
      for (const el of sec.querySelectorAll('.ch-head h2, .ch-head p, .ch-head .lede')) {
        const q = el.getBoundingClientRect();
        if (q.width === 0 || q.bottom <= 0 || q.top >= innerHeight) continue;
        if (vis && q.left < vis.r && q.right > vis.l && q.top < vis.b && q.bottom > vis.t) bad.push(sec.id + ': canvas box over "' + el.textContent.trim().slice(0, 30) + '"');
        const hit = document.elementFromPoint(q.left + q.width / 2, Math.min(innerHeight - 1, Math.max(0, q.top + q.height / 2)));
        if (hit && hit.tagName === 'CANVAS' && !sec.contains(hit)) bad.push(sec.id + ': canvas at the centre of "' + el.textContent.trim().slice(0, 30) + '"');
      }
    }
    if (c) c.style.pointerEvents = pe;
    return { y: Math.round(scrollY), vis: !!vis, bad };
  })()`;
  for (const v of [
    { width: 1840, height: 1150 },
    { width: 1280, height: 720 },
  ]) {
    test(`[LAND-005] no 3D stage overlaps another chapter while scrolling (${v.width}×${v.height})`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize(v);
      await page.goto('/?gl=force'); // the scenes, also on a runner without a GPU
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'live');
      await page.mouse.move(v.width / 2, v.height / 2);
      const problems: string[] = [];
      let drawn = 0,
        steps = 0;
      for (const dir of [1, -1]) {
        let still = 0;
        for (let i = 0; i < 2000 && still < 12; i++) {
          const before = await page.evaluate(() => scrollY);
          await page.mouse.wheel(0, dir * 120);
          await page.waitForTimeout(16);
          const r = (await page.evaluate(check)) as { y: number; vis: boolean; bad: string[] };
          steps++;
          if (r.vis) drawn++;
          for (const b of r.bad) problems.push(`y ${r.y}: ${b}`);
          still = Math.abs(r.y - before) < 1 ? still + 1 : 0;
        }
        const end = await page.evaluate(() => [scrollY, document.documentElement.scrollHeight - innerHeight]);
        if (dir > 0) expect(end[0], 'reached the bottom by wheel').toBeGreaterThanOrEqual(end[1]! - 2);
        else expect(end[0], 'back at the top by wheel').toBeLessThanOrEqual(2);
      }
      test.info().annotations.push({ type: 'steps', description: `${steps} wheel steps, canvas visible on ${drawn}` });
      expect(drawn, 'the scenes ran while scrolling').toBeGreaterThan(10);
      expect(problems).toEqual([]);
    });
  }
});

test('[LAND-006] Lighthouse mobile on the production build meets the budget (LCP ≤ 2.0 s, CLS ≤ 0.02, TBT ≤ 200 ms)', { tag: '@timing' }, async ({ baseURL }) => {
  test.setTimeout(180_000);
  const { measure, BUDGET } = await import('../scripts/lighthouse.ts');
  const r = await measure(baseURL!);
  const line = `LCP ${r.lcpMs} ms · CLS ${r.cls} · TBT ${r.tbtMs} ms · performance ${r.performance} · LCP element ${r.lcpElement}${r.gpu ? '' : ' · software GL'}`;
  test.info().annotations.push({ type: 'lighthouse', description: line });
  console.warn('[lighthouse] ' + line);
  expect(r.lcpElement).toContain('h1');
  expect.soft(r.lcpMs).toBeLessThanOrEqual(BUDGET.lcpMs);
  expect.soft(r.cls).toBeLessThanOrEqual(BUDGET.cls);
  // Blocking time depends on the GPU: phones have one, CI runners do not, and software GL raster the page's canvases on
  // the main thread. Without a GPU it is recorded, not judged, as the frame rate is.
  if (r.gpu) expect.soft(r.tbtMs).toBeLessThanOrEqual(BUDGET.tbtMs);
  else test.info().annotations.push({ type: 'note', description: 'software GL: total blocking time recorded, not judged' });
});
