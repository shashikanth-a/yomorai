/**
 * The two video sections (LAND-010). The real videos are hosted elsewhere and never enter the repository,
 * so this suite makes its own: an eight-second clip, a poster and a caption file, generated in the browser
 * (canvas and Web Audio through MediaRecorder, as VP8/Opus WebM) and served from a second origin with
 * CORS, as a media host would serve them. The clip is saved under every configured name (.mp4 and the
 * AV1 .webm included): browsers read the codec from the stream, and Playwright's Chromium cannot decode
 * H.264 on Linux, so VP8 content runs the same on a developer's Mac and a GitHub runner, with no ffmpeg.
 *
 * The site is built twice into temporary directories, once with PUBLIC_MEDIA_BASE set to the fixture
 * origin and once with it blank, about six seconds each.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import axe from 'axe-core';
import { serve } from '../scripts/serve.ts';
import { MEDIA_FILES } from '../src/lib/media.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const sizes = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
] as const;

// The clips are WebM whatever their name, and are served as what they are.
/** HTMLMediaElement.NETWORK_EMPTY: no source chosen, nothing loading. */
const HTMLMediaElement_NETWORK_EMPTY = 0;
const MEDIA_TYPES: Record<string, string> = { '.mp4': 'video/webm', '.webm': 'video/webm', '.webp': 'image/webp', '.vtt': 'text/vtt; charset=utf-8' };

/**
 * A media host: the fixture files, with CORS (the page loads them with crossorigin="anonymous").
 * `broken` makes a file fail the way a real host can: missing (404) or served without CORS.
 */
function mediaHost(dir: string): Promise<{ url: string; requests: string[]; broken: Map<string, '404' | 'no-cors'>; close(): Promise<void> }> {
  const requests: string[] = [];
  const broken = new Map<string, '404' | 'no-cors'>();
  const server: Server = createServer((req, res) => {
    const name = (req.url ?? '/').split('?')[0]!.replace(/^\/media\//, '');
    requests.push(name);
    const known = (Object.values(MEDIA_FILES) as string[]).includes(name);
    if (!known || broken.get(name) === '404') return void res.writeHead(404, { 'access-control-allow-origin': '*' }).end();
    const body = readFileSync(join(dir, name));
    const cors = broken.get(name) === 'no-cors' ? {} : { 'access-control-allow-origin': '*' };
    res.writeHead(200, { 'content-type': MEDIA_TYPES[extname(name)]!, 'content-length': body.length, ...cors }).end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/media/`, requests, broken, close: () => new Promise<void>((r) => server.close(() => r())) });
    }),
  );
}

/**
 * An eight-second WebM clip with a tone, and a WebP poster, recorded by the browser itself. Long enough that a
 * slow runner cannot reach its end between playback starting and a test reading the player's state: an ended
 * clip is paused, which reads as a failure to play.
 */
async function makeFixtures(browser: Browser, dir: string) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const { clip, poster } = await page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const g = c.getContext('2d')!;
    const draw = (t: number) => {
      g.fillStyle = '#0B0E12';
      g.fillRect(0, 0, 320, 180);
      g.fillStyle = '#FF4A1C';
      g.fillRect((t / 8) % 320, 70, 40, 40);
    };
    draw(0);
    const posterUrl = c.toDataURL('image/webp');
    const audio = new AudioContext();
    const osc = audio.createOscillator();
    const out = audio.createMediaStreamDestination();
    osc.connect(out);
    osc.start();
    const stream = new MediaStream([...c.captureStream(30).getVideoTracks(), ...out.stream.getAudioTracks()]);
    const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8,opus' });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => (rec.onstop = r));
    rec.start();
    const t0 = performance.now();
    await new Promise<void>((r) => {
      const tick = () => {
        const t = performance.now() - t0;
        draw(t);
        if (t < 8000) requestAnimationFrame(tick);
        else r();
      };
      requestAnimationFrame(tick);
    });
    rec.stop();
    await done;
    osc.stop();
    const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return { clip: btoa(bin), poster: posterUrl.split(',')[1]! };
  });
  await ctx.close();
  const vtt = 'WEBVTT\n\n00:00.000 --> 00:10.000\nA fixture caption\n';
  for (const name of Object.values(MEDIA_FILES)) {
    const ext = extname(name);
    writeFileSync(join(dir, name), ext === '.mp4' || ext === '.webm' ? Buffer.from(clip, 'base64') : ext === '.webp' ? Buffer.from(poster, 'base64') : vtt);
  }
}

/**
 * Builds the site into `outDir`. Two builds of one project at once collide (each syncs the docs into src/ and
 * writes Astro's caches), so builds from parallel workers (--repeat-each, a retry) take turns through a lock.
 */
async function build(outDir: string, mediaBase: string) {
  const lock = join(root, 'node_modules', '.videos-spec-build.lock');
  for (let waited = 0; ; waited += 200) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      // A lock older than two minutes is from a run that died; take it over.
      if (waited > 120_000) {
        rmSync(lock, { recursive: true, force: true });
        waited = 0;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    execFileSync(join(root, 'node_modules', '.bin', 'astro'), ['build', '--outDir', outDir], {
      cwd: root,
      env: { ...process.env, PUBLIC_MEDIA_BASE: mediaBase },
      stdio: 'pipe',
    });
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

test.describe('videos', () => {
  test.describe.configure({ mode: 'serial' });
  let tmp: string;
  let host: Awaited<ReturnType<typeof mediaHost>>;
  let withMedia: Awaited<ReturnType<typeof serve>>;
  let without: Awaited<ReturnType<typeof serve>>;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    tmp = mkdtempSync(join(tmpdir(), 'yomorai-landing-videos-'));
    const media = join(tmp, 'media');
    mkdirSync(media);
    await makeFixtures(browser, media);
    host = await mediaHost(media);
    await build(join(tmp, 'with'), host.url);
    await build(join(tmp, 'without'), '');
    withMedia = await serve(0, join(tmp, 'with'));
    without = await serve(0, join(tmp, 'without'));
  });

  test.afterAll(async () => {
    await withMedia?.close();
    await without?.close();
    await host?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const open = async (browser: Browser, url: string, size: { width: number; height: number }, reduced = false, saveData = false): Promise<{ ctx: BrowserContext; page: Page }> => {
    const ctx = await browser.newContext({ viewport: size, reducedMotion: reduced ? 'reduce' : 'no-preference' });
    // Save-Data, as a browser reports it (Chromium has no switch for it in a test).
    if (saveData) await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'connection', { get: () => ({ saveData: true }) }));
    const page = await ctx.newPage();
    await page.goto(url + '/');
    return { ctx, page };
  };
  /** The media files fetched since `from` (an index into host.requests). */
  const fetched = (from: number) => host.requests.slice(from);
  const isDemoFile = (n: string) => n.startsWith('yomorai-demo') && !n.endsWith('.webp');
  const state = (page: Page, sel: string) =>
    page
      .locator(sel)
      .evaluate((v: HTMLVideoElement) => ({
        paused: v.paused,
        ended: v.ended,
        muted: v.muted,
        src: v.currentSrc,
        time: v.currentTime,
        duration: v.duration,
        state: (v.parentElement as HTMLElement | null)?.dataset.state,
      }));

  test('[LAND-010] without PUBLIC_MEDIA_BASE the page renders no video section', async ({ browser }) => {
    const html = readFileSync(join(tmp, 'without', 'index.html'), 'utf8');
    expect(html).not.toContain('<video');
    expect(html).not.toContain('yomorai-explainer');
    const { ctx, page } = await open(browser, without.url, sizes[0]);
    await expect(page.locator('#explainer, #demo, video')).toHaveCount(0);
    await expect(page.getByText('Watch the video')).toHaveCount(0);
    // The page around them is whole: the hero is followed by the first chapter.
    await expect(page.locator('section.hero + section#intent')).toHaveCount(1);
    await ctx.close();
  });

  for (const s of sizes) {
    test(`[LAND-010] with a media base: both posters, every file from that base, nothing played before it is asked for (${s.width}px)`, async ({ browser }) => {
      const before = host.requests.length;
      const { ctx, page } = await open(browser, withMedia.url, s);
      await expect(page.locator('#h-explainer')).toHaveText('How it works, in 90 seconds.');
      await expect(page.locator('#explainer .lede')).toHaveText('One pull request, two real browsers, every difference accounted for.');
      await expect(page.locator('#h-demo')).toHaveText('See a review run.');
      const play = page.locator('[data-explainer-play]');
      await expect(play).toBeVisible();
      await expect(play).toContainText('Watch the video');
      // No "film" anywhere a reader or a screen reader meets it.
      const words = await page
        .locator('#explainer, #demo')
        .evaluateAll((els) => els.map((e) => e.textContent + ' ' + [...e.querySelectorAll('[aria-label]')].map((x) => x.getAttribute('aria-label')).join(' ')).join(' '));
      expect(words).not.toMatch(/film/i);
      // Every URL is under the one base, and every configured file is named.
      const urls = await page
        .locator('#explainer, #demo')
        .evaluateAll((els) =>
          els.flatMap((el) =>
            [...el.querySelectorAll('video, source, track, a[data-video-error-link]')].flatMap((x) => [...x.attributes].map((a) => a.value).filter((v) => /^(https?:)?\/\//.test(v))),
          ),
        );
      expect(new Set(urls.map((u) => u.slice(host.url.length)))).toEqual(new Set(Object.values(MEDIA_FILES)));
      for (const u of urls) expect(u!.startsWith(host.url), u!).toBe(true);
      // The explainer's poster is shown and decodes; its captions (switched on when it starts) are not fetched yet.
      const explainer = page.locator('[data-explainer-video]');
      await expect(explainer).toHaveAttribute('poster', host.url + MEDIA_FILES.explainerPoster);
      await expect(explainer.locator('track')).toHaveAttribute('kind', 'captions');
      expect(
        await explainer.evaluate(
          (v: HTMLVideoElement) =>
            new Promise((r) => {
              const i = new Image();
              i.onload = () => r(i.naturalWidth);
              i.onerror = () => r(0);
              i.src = v.poster;
            }),
        ),
      ).toBeGreaterThan(0);
      // Before anyone presses play, and with the demo far below, only the posters are fetched: no video, no captions.
      await page.waitForTimeout(800);
      expect(fetched(before).filter((n) => !n.endsWith('.webp'))).toEqual([]);
      await ctx.close();
    });

    test(`[LAND-010] "Watch the video" plays the explainer with sound and captions, ${s.width < 1200 ? '720p' : '1080p'} at ${s.width}px`, async ({ browser }) => {
      const { ctx, page } = await open(browser, withMedia.url, s);
      const before = host.requests.length;
      await page.locator('#explainer').scrollIntoViewIfNeeded();
      // From the keyboard: the play control hides, and focus moves to the player rather than falling to the page.
      await page.locator('[data-explainer-play]').focus();
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await state(page, '[data-explainer-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
      const v = await state(page, '[data-explainer-video]');
      expect(v.paused, JSON.stringify(v)).toBe(false);
      expect(v.muted).toBe(false);
      expect(v.src).toBe(host.url + (s.width < 1200 ? MEDIA_FILES.explainer720 : MEDIA_FILES.explainer1080));
      expect(await page.locator('[data-explainer-video]').evaluate((el: HTMLVideoElement) => el.textTracks[0]?.mode)).toBe('showing');
      await expect(page.locator('[data-explainer-play]')).toBeHidden();
      expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-explainer-video'))).toBe(true);
      if (s.width < 1200) expect(fetched(before).filter((n) => n.includes('1080p'))).toEqual([]);
      await ctx.close();
    });
  }

  test('[LAND-010] the only other origin the page contacts is the media base, without cookies', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: sizes[0] });
    const page = await ctx.newPage();
    const foreign: { url: string; cookie: string | undefined }[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['data:', 'blob:'].includes(u.protocol) && u.origin !== new URL(withMedia.url).origin) foreign.push({ url: r.url(), cookie: r.headers().cookie });
    });
    await page.goto(withMedia.url + '/');
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await page.locator('[data-explainer-play]').click();
    await page.waitForTimeout(1000);
    expect(foreign.length).toBeGreaterThan(0);
    for (const f of foreign) {
      expect(f.url.startsWith(host.url), f.url).toBe(true);
      expect(f.cookie).toBeUndefined();
    }
    await ctx.close();
  });

  test('[LAND-010] the demo loops silently while in view and pauses off screen', async ({ browser }) => {
    const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
    const demo = '[data-demo-video]';
    expect((await state(page, demo)).paused).toBe(true);
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await expect.poll(async () => (await state(page, demo)).time, { timeout: 10_000 }).toBeGreaterThan(0);
    let v = await state(page, demo);
    expect(v.paused).toBe(false);
    expect(v.muted).toBe(true);
    expect(v.src).toBe(host.url + MEDIA_FILES.demoLoopAv1);
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(true);
    // Back in view, it plays again.
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(false);
    // "Watch with sound" swaps in the narrated cut, with sound and captions.
    await page.locator('[data-demo-sound]').click();
    await expect.poll(async () => (await state(page, demo)).src, { timeout: 5_000 }).toBe(host.url + MEDIA_FILES.demo1080);
    await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(false);
    v = await state(page, demo);
    expect(v.muted).toBe(false);
    await expect(page.locator(`${demo} track`)).toHaveAttribute('src', host.url + MEDIA_FILES.demoCaptions);
    expect(await page.locator(demo).evaluate((el: HTMLVideoElement) => el.textTracks[0]?.mode)).toBe('showing');
    await expect(page.locator('[data-demo-sound]')).toHaveText('Back to the silent loop');
    // And back: the loop's own sources again, muted.
    await page.locator('[data-demo-sound]').click();
    await expect.poll(async () => (await state(page, demo)).src, { timeout: 5_000 }).toBe(host.url + MEDIA_FILES.demoLoopAv1);
    expect((await state(page, demo)).muted).toBe(true);
    await ctx.close();
  });

  test('[LAND-010] on a narrow screen the demo loops the 720p encode and the narrated cut is 720p', async ({ browser }) => {
    const { ctx, page } = await open(browser, withMedia.url, sizes[1]);
    const demo = '[data-demo-video]';
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await expect.poll(async () => (await state(page, demo)).src, { timeout: 10_000 }).toBe(host.url + MEDIA_FILES.demoLoop720);
    await page.locator('[data-demo-sound]').click();
    await expect.poll(async () => (await state(page, demo)).src, { timeout: 5_000 }).toBe(host.url + MEDIA_FILES.demo720);
    await ctx.close();
  });

  test("[LAND-010] while the explainer plays, its header names the chapter, not the chapter button's hidden label", async ({ browser }) => {
    const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
    await page.locator('[data-explainer-play]').click();
    await expect.poll(async () => (await state(page, '[data-explainer-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
    // The header starts with the right text in the markup; wait until playback has rewritten it.
    await expect(page.locator('[data-explainer-seek]').first()).toHaveAttribute('aria-current', 'true');
    await expect(page.locator('[data-explainer-now]')).toHaveText('01 · Promise');
    await ctx.close();
  });

  test('[LAND-010] when the explainer ends, its play control returns and takes the focus back', async ({ browser }) => {
    const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
    await page.locator('[data-explainer-play]').click();
    await expect.poll(async () => (await state(page, '[data-explainer-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.locator('[data-explainer-video]').evaluate((v: HTMLVideoElement) => v.dispatchEvent(new Event('ended')));
    await expect(page.locator('[data-explainer-play]')).toBeVisible();
    await expect(page.locator('[data-explainer-play]')).toBeFocused();
    await ctx.close();
  });

  test('[LAND-010] the demo files are fetched only as the demo nears the screen', async ({ browser }) => {
    for (const s of sizes) {
      const before = host.requests.length;
      const { ctx, page } = await open(browser, withMedia.url, s);
      await page.waitForTimeout(800);
      expect(fetched(before).filter(isDemoFile), `${s.name}, at the top`).toEqual([]);
      await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
      await expect.poll(() => fetched(before).filter(isDemoFile).length, { timeout: 10_000 }).toBeGreaterThan(0);
      await ctx.close();
    }
  });

  for (const [label, reduced, saveData] of [
    ['reduced motion', true, false],
    ['Save-Data', false, true],
  ] as const) {
    test(`[LAND-010] under ${label} nothing of the demo is fetched until the reader presses play`, async ({ browser }) => {
      const before = host.requests.length;
      const { ctx, page } = await open(browser, withMedia.url, sizes[0], reduced, saveData);
      const demo = '[data-demo-video]';
      await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
      await page.waitForTimeout(1200);
      expect(fetched(before).filter(isDemoFile)).toEqual([]);
      expect((await state(page, demo)).paused).toBe(true);
      // From the keyboard: the play control hides and focus moves to the pause control.
      await page.locator('[data-demo-play]').focus();
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(false);
      await expect(page.locator('[data-demo-play]')).toBeHidden();
      await expect(page.locator('[data-demo-pause]')).toBeFocused();
      await expect(page.locator('[data-demo-pause]')).toHaveText('Pause');
      expect(fetched(before).filter(isDemoFile).length).toBeGreaterThan(0);
      await ctx.close();
    });
  }

  test('[LAND-010] at 390px no 1080p file is ever requested', async ({ browser }) => {
    const before = host.requests.length;
    const { ctx, page } = await open(browser, withMedia.url, sizes[1]);
    await page.locator('[data-explainer-play]').click();
    await expect.poll(async () => (await state(page, '[data-explainer-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await expect.poll(async () => (await state(page, '[data-demo-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.locator('[data-demo-sound]').click();
    await expect.poll(async () => (await state(page, '[data-demo-video]')).src, { timeout: 5_000 }).toBe(host.url + MEDIA_FILES.demo720);
    await page.waitForTimeout(500);
    const files = fetched(before);
    expect(files).toEqual(expect.arrayContaining([MEDIA_FILES.explainer720, MEDIA_FILES.demoLoop720, MEDIA_FILES.demo720]));
    expect(files.filter((n) => n.includes('1080p'))).toEqual([]);
    await ctx.close();
  });

  test.describe('a file the media host cannot serve', () => {
    test.afterEach(() => host.broken.clear());
    const errorLine = (page: Page, section: string) => page.locator(`${section} [data-video-error]`);

    test('[LAND-012] a missing explainer: the poster stays, the page says so and links the file, and nothing pretends to play', async ({ browser }) => {
      host.broken.set(MEDIA_FILES.explainer1080, '404');
      const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
      const v = page.locator('[data-explainer-video]');
      await page.locator('[data-explainer-play]').focus();
      await page.keyboard.press('Enter');
      await expect(errorLine(page, '#explainer')).toBeVisible();
      await expect(errorLine(page, '#explainer')).toContainText('Video unavailable right now');
      await expect(page.locator('#explainer [data-video-error-link]')).toHaveAttribute('href', host.url + MEDIA_FILES.explainer1080);
      await expect(page.locator('#explainer [data-video-error-link]')).toBeFocused();
      await expect(page.locator('[data-explainer-play]')).toBeHidden();
      await expect(page.locator('#explainer .reel-frame')).toHaveAttribute('data-state', 'error');
      await expect(v).toHaveAttribute('poster', host.url + MEDIA_FILES.explainerPoster);
      // The file is dropped: no source, nothing loaded (so the poster shows), no controls.
      expect(
        await v.evaluate((el: HTMLVideoElement) => ({
          src: el.getAttribute('src'),
          sources: el.querySelectorAll('source').length,
          network: el.networkState,
          ready: el.readyState,
          controls: el.controls,
          paused: el.paused,
        })),
      ).toEqual({ src: null, sources: 0, network: HTMLMediaElement_NETWORK_EMPTY, ready: 0, controls: false, paused: true });
      for (const b of await page.locator('[data-explainer-seek]').all()) await expect(b).toBeDisabled();
      await ctx.close();
    });

    test('[LAND-012] a demo loop refused over CORS: the poster stays, the page says so, and the controls stand down', async ({ browser }) => {
      host.broken.set(MEDIA_FILES.demoLoopAv1, 'no-cors');
      host.broken.set(MEDIA_FILES.demoLoop1080, 'no-cors');
      const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
      const v = page.locator('[data-demo-video]');
      await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
      await expect(errorLine(page, '#demo')).toBeVisible({ timeout: 10_000 });
      const href = await page.locator('#demo [data-video-error-link]').getAttribute('href');
      expect([host.url + MEDIA_FILES.demoLoopAv1, host.url + MEDIA_FILES.demoLoop1080]).toContain(href);
      await expect(page.locator('[data-demo-play]')).toBeHidden();
      await expect(page.locator('[data-demo-pause]')).toBeDisabled();
      await expect(page.locator('[data-demo-sound]')).toBeDisabled();
      await expect(page.locator('[data-demo-sound]')).toHaveText('Watch with sound');
      await expect(page.locator('#demo .reel-frame')).toHaveAttribute('data-state', 'error');
      await expect(v).toHaveAttribute('poster', host.url + MEDIA_FILES.demoPoster);
      const dropped = () =>
        v.evaluate((el: HTMLVideoElement) => ({ src: el.getAttribute('src'), sources: el.querySelectorAll('source').length, network: el.networkState, ready: el.readyState, paused: el.paused }));
      expect(await dropped()).toEqual({ src: null, sources: 0, network: HTMLMediaElement_NETWORK_EMPTY, ready: 0, paused: true });
      // Scrolling away and back does not re-arm it.
      await page.evaluate(() => scrollTo(0, 0));
      await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      expect(await dropped()).toEqual({ src: null, sources: 0, network: HTMLMediaElement_NETWORK_EMPTY, ready: 0, paused: true });
      await ctx.close();
    });

    test('[LAND-012] a missing narrated cut: back to the silent loop, with the line linking the narrated file', async ({ browser }) => {
      host.broken.set(MEDIA_FILES.demo1080, '404');
      const { ctx, page } = await open(browser, withMedia.url, sizes[0]);
      const demo = '[data-demo-video]';
      await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
      await expect.poll(async () => (await state(page, demo)).time, { timeout: 10_000 }).toBeGreaterThan(0);
      await page.locator('[data-demo-sound]').click();
      await expect(errorLine(page, '#demo')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('#demo [data-video-error-link]')).toHaveAttribute('href', host.url + MEDIA_FILES.demo1080);
      await expect(page.locator('[data-demo-sound]')).toBeDisabled();
      await expect(page.locator('[data-demo-sound]')).toHaveText('Watch with sound');
      await expect(page.locator('[data-demo-mode]')).toHaveText('Silent loop · captioned');
      await expect(page.locator(`${demo} track`)).toHaveCount(0);
      await expect.poll(async () => (await state(page, demo)).src, { timeout: 5_000 }).toBe(host.url + MEDIA_FILES.demoLoopAv1);
      await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(false);
      const v = await state(page, demo);
      expect(v.muted).toBe(true);
      expect(await page.locator(demo).evaluate((el: HTMLVideoElement) => ({ loop: el.loop, controls: el.controls }))).toEqual({ loop: true, controls: false });
      await ctx.close();
    });
  });

  test('[LAND-010] under reduced motion the demo shows its poster and a play button, and plays only when asked', async ({ browser }) => {
    const { ctx, page } = await open(browser, withMedia.url, sizes[0], true);
    const demo = '[data-demo-video]';
    await page.locator('#demo .reel-frame').scrollIntoViewIfNeeded();
    await page.waitForTimeout(1000);
    expect((await state(page, demo)).paused).toBe(true);
    await expect(page.locator(demo)).toHaveAttribute('poster', host.url + MEDIA_FILES.demoPoster);
    const play = page.locator('[data-demo-play]');
    await expect(play).toBeVisible();
    await play.click();
    await expect.poll(async () => (await state(page, demo)).paused, { timeout: 5_000 }).toBe(false);
    expect((await state(page, demo)).muted).toBe(true);
    await ctx.close();
  });

  for (const s of sizes) {
    test(`[LAND-011] with the video sections the page does not scroll sideways at ${s.width}px`, async ({ browser }) => {
      const { ctx, page } = await open(browser, withMedia.url, s);
      await page.evaluate(async () => {
        for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight * 0.8) {
          scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 40));
        }
      });
      const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(w.scroll).toBeLessThanOrEqual(w.client);
      await ctx.close();
    });
  }

  for (const reduced of [false, true]) {
    test(`[LAND-005] axe reports no serious or critical violations in the video sections (${reduced ? 'reduced motion' : 'full motion'})`, async ({ browser }) => {
      for (const s of sizes) {
        const { ctx, page } = await open(browser, withMedia.url, s, reduced);
        await page.locator('#demo').scrollIntoViewIfNeeded();
        await page.addStyleTag({ content: '.chapter { content-visibility: visible !important; }' });
        await page.waitForFunction(
          () => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity || !(a.timeline instanceof DocumentTimeline)),
          null,
          { timeout: 10_000 },
        );
        await page.addScriptTag({ content: axe.source });
        const result = await page.evaluate(async () =>
          (window as unknown as { axe: typeof axe }).axe.run({ include: [['#explainer'], ['#demo']] }, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }),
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
          s.name,
        ).toEqual([]);
        await ctx.close();
      }
    });
  }
});
