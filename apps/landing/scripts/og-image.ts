/**
 * Renders public/og.png, the 1200×630 image shown when a link to the site is shared, from the site's own fonts,
 * colours, mark and one of its review stills. Run after changing any of those:
 *
 *   pnpm --filter @yomorai/landing exec tsx scripts/og-image.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const pub = join(root, 'public');
const dataUrl = (file: string, type: string) => `data:${type};base64,${readFileSync(join(pub, file)).toString('base64')}`;

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: 'Instrument Serif'; src: url('${dataUrl('fonts/instrument-serif-regular.woff2', 'font/woff2')}') format('woff2'); }
@font-face { font-family: 'Instrument Serif'; font-style: italic; src: url('${dataUrl('fonts/instrument-serif-italic.woff2', 'font/woff2')}') format('woff2'); }
@font-face { font-family: 'Geist'; src: url('${dataUrl('fonts/geist-var.woff2', 'font/woff2')}') format('woff2'); font-weight: 100 900; }
@font-face { font-family: 'Geist Mono'; src: url('${dataUrl('fonts/geist-mono-var.woff2', 'font/woff2')}') format('woff2'); font-weight: 100 900; }
* { margin: 0; box-sizing: border-box; }
body { width: 1200px; height: 630px; background: #07090B; color: #E8EDF2; font-family: 'Geist', sans-serif; overflow: hidden; position: relative; }
.grid { position: absolute; inset: 0; background-image: linear-gradient(#1C232B 1px, transparent 1px), linear-gradient(90deg, #1C232B 1px, transparent 1px); background-size: 60px 60px; opacity: .35; }
.shot { position: absolute; right: -40px; top: 70px; width: 600px; border-radius: 14px; box-shadow: 0 0 0 1px #2A343E, 0 30px 80px -20px #000; transform: perspective(1400px) rotateY(-14deg) rotateX(4deg); opacity: .95; }
.fade { position: absolute; inset: 0; background: linear-gradient(90deg, #07090B 38%, rgba(7,9,11,.75) 58%, rgba(7,9,11,0) 85%); }
.copy { position: absolute; left: 72px; top: 76px; width: 640px; }
.mark { display: flex; align-items: center; gap: 14px; font-size: 26px; letter-spacing: .01em; }
.mark img { width: 40px; height: 40px; }
h1 { margin-top: 44px; font-family: 'Instrument Serif', serif; font-weight: 400; font-size: 72px; line-height: .98; letter-spacing: -.01em; }
h1 em { color: #34E39A; }
p { margin-top: 24px; font-size: 22px; line-height: 1.4; color: #9AA7B4; max-width: 560px; }
.foot { position: absolute; left: 72px; bottom: 46px; font-family: 'Geist Mono', monospace; font-size: 20px; color: #9AA7B4; display: flex; gap: 28px; }
.foot b { color: #FF4A1C; font-weight: 500; }
</style></head><body>
<div class="grid"></div>
<img class="shot" src="${dataUrl('stills/cap-disagree.jpg', 'image/jpeg')}">
<div class="fade"></div>
<div class="copy">
  <div class="mark"><img src="${dataUrl('brand/mark-on-dark.svg', 'image/svg+xml')}">yomorai</div>
  <h1>Know what your pull request <em>actually</em> changed.</h1>
  <p>Production and the preview, side by side in real browsers. Intended changes told from regressions, with the evidence.</p>
</div>
<div class="foot"><span><b>$</b> npx yomorai review</span><span>MIT · self-hosted</span></div>
</body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(pub, 'og.png'), type: 'png' });
} finally {
  await browser.close();
}
process.stdout.write('wrote public/og.png\n');
