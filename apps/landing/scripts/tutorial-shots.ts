/**
 * Screenshots for the tutorial (docs/tutorial.md, images in docs/tutorial/), taken from a running `yomorai serve` with at least one review:
 *
 *   yomorai serve --json            # in a project with a review; prints the dashboard link
 *   pnpm --filter @yomorai/landing exec tsx scripts/tutorial-shots.ts '<dashboard link>'
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';

const link = process.argv[2];
if (!link) throw new Error('usage: tutorial-shots.ts <dashboard link printed by yomorai serve>');
const out = fileURLToPath(new URL('../../../docs/tutorial/', import.meta.url));
/** The local actor is `local:<OS account>`; published screenshots show a neutral name instead. */
const redact = (page: Page) =>
  page.evaluate(() => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (/^\s*local:[^\s]+\s*$/.test(n.nodeValue ?? '')) n.nodeValue = 'local:you';
  });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  await page.goto(link);
  await page.getByRole('heading', { name: 'Repositories' }).waitFor();
  await page.getByRole('link', { name: 'Open' }).first().click();
  await page.waitForLoadState('networkidle');
  await redact(page);
  await page.screenshot({ path: join(out, 'dashboard-reviews.png') });
  await page
    .getByRole('link', { name: /Pull request/ })
    .first()
    .click();
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  await redact(page);
  await page.screenshot({ path: join(out, 'dashboard-review.png') });
} finally {
  await browser.close();
}
process.stdout.write('wrote ' + out + '\n');
