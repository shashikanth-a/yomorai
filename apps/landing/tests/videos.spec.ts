/**
 * The two video sections (LAND-010). The real videos are hosted elsewhere and never enter the repository,
 * so this suite makes its own: a two-second clip, a poster and a caption file, generated in the browser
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
const MEDIA_TYPES: Record<string, string> = { '.mp4': 'video/webm', '.webm': 'video/webm', '.webp': 'image/webp', '.vtt': 'text/vtt; charset=utf-8' };

/** A media host: the fixture files, with CORS (the page loads them with crossorigin="anonymous"). */
function mediaHost(dir: string): Promise<{ url: string; requests: string[]; close(): Promise<void> }> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const name = (req.url ?? '/').split('?')[0]!.replace(/^\/media\//, '');
    requests.push(name);
    const known = (Object.values(MEDIA_FILES) as string[]).includes(name);
    if (!known) return void res.writeHead(404, { 'access-control-allow-origin': '*' }).end();
    const body = readFileSync(join(dir, name));
    res.writeHead(200, { 'content-type': MEDIA_TYPES[extname(name)]!, 'content-length': body.length, 'access-control-allow-origin': '*' }).end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/media/`, requests, close: () => new Promise<void>((r) => server.close(() => r())) });
    }),
  );
}

/** A two-second WebM clip with a tone, and a WebP poster, recorded by the browser itself. */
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
        if (t < 2000) requestAnimationFrame(tick);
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

function build(outDir: string, mediaBase: string) {
  execFileSync(join(root, 'node_modules', '.bin', 'astro'), ['build', '--outDir', outDir], {
    cwd: root,
    env: { ...process.env, PUBLIC_MEDIA_BASE: mediaBase },
    stdio: 'pipe',
  });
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
    build(join(tmp, 'with'), host.url);
    build(join(tmp, 'without'), '');
    withMedia = await serve(0, join(tmp, 'with'));
    without = await serve(0, join(tmp, 'without'));
  });

  test.afterAll(async () => {
    await withMedia?.close();
    await without?.close();
    await host?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const open = async (browser: Browser, url: string, size: { width: number; height: number }, reduced = false): Promise<{ ctx: BrowserContext; page: Page }> => {
    const ctx = await browser.newContext({ viewport: size, reducedMotion: reduced ? 'reduce' : 'no-preference' });
    const page = await ctx.newPage();
    await page.goto(url + '/');
    return { ctx, page };
  };
  const state = (page: Page, sel: string) => page.locator(sel).evaluate((v: HTMLVideoElement) => ({ paused: v.paused, muted: v.muted, src: v.currentSrc, time: v.currentTime }));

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
      // Every URL is under the one base.
      const urls = await page
        .locator('#explainer video, #demo video')
        .evaluateAll((vs) =>
          vs.flatMap((v) =>
            [
              v.getAttribute('poster'),
              v.getAttribute('src'),
              (v as HTMLElement).dataset.full,
              (v as HTMLElement).dataset.fullNarrow,
              (v as HTMLElement).dataset.captions,
              ...[...v.querySelectorAll('source, track')].map((x) => x.getAttribute('src')),
            ].filter(Boolean),
          ),
        );
      expect(urls.length).toBe(11);
      for (const u of urls) expect(u!.startsWith(host.url), u!).toBe(true);
      // The explainer's poster is shown and decodes; captions are on by default.
      const explainer = page.locator('[data-explainer-video]');
      await expect(explainer).toHaveAttribute('poster', host.url + MEDIA_FILES.explainerPoster);
      await expect(explainer.locator('track[default]')).toHaveAttribute('kind', 'captions');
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
      // Before anyone presses play, the explainer's video file is not fetched.
      await page.waitForTimeout(500);
      expect(host.requests.slice(before).filter((n) => n.startsWith('yomorai-explainer-') && n.endsWith('.mp4'))).toEqual([]);
      await ctx.close();
    });

    test(`[LAND-010] "Watch the video" plays the explainer with sound and captions, ${s.width < 1200 ? '720p' : '1080p'} at ${s.width}px`, async ({ browser }) => {
      const { ctx, page } = await open(browser, withMedia.url, s);
      await page.locator('#explainer').scrollIntoViewIfNeeded();
      await page.locator('[data-explainer-play]').click();
      await expect.poll(async () => (await state(page, '[data-explainer-video]')).time, { timeout: 10_000 }).toBeGreaterThan(0);
      const v = await state(page, '[data-explainer-video]');
      expect(v.paused).toBe(false);
      expect(v.muted).toBe(false);
      expect(v.src).toBe(host.url + (s.width < 1200 ? MEDIA_FILES.explainer720 : MEDIA_FILES.explainer1080));
      expect(await page.locator('[data-explainer-video]').evaluate((el: HTMLVideoElement) => el.textTracks[0]?.mode)).toBe('showing');
      await expect(page.locator('[data-explainer-play]')).toBeHidden();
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
