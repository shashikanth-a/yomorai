/**
 * Lighthouse (mobile preset: mid-tier device, simulated slow 4G) against the built site,
 * checked against the budget in docs/design/landing.md §5. Writes src/data/lighthouse.json,
 * which the footer reads at the next build ("this page's own results").
 *
 *   pnpm --filter @yomorai/landing lighthouse
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from 'chrome-launcher';
import lighthouse from 'lighthouse';
import { chromium } from 'playwright';
import { serve } from './serve.ts';

export const BUDGET = { lcpMs: 2000, cls: 0.02, tbtMs: 200 };
export interface PageResults {
  date: string;
  lcpMs: number;
  cls: number;
  tbtMs: number;
  performance: number;
  lcpElement: string;
  source: string;
  /** Measured with a hardware GPU (false: software GL, on a machine without one). */
  gpu: boolean;
}

export async function measure(url?: string): Promise<PageResults> {
  const server = url ? null : await serve();
  // The real GPU where there is one (macOS: ANGLE on Metal), as the Playwright config does; a phone has a GPU.
  // LIGHTHOUSE_GL=swiftshader forces software GL.
  const gpu = process.platform === 'darwin' && process.env.LIGHTHOUSE_GL !== 'swiftshader';
  const gl = gpu ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  // A profile under this process's temporary directory, so a test run can recognise this Chrome (verification/browser-scope.ts).
  const userDataDir = mkdtempSync(join(tmpdir(), 'yomorai-lighthouse-'));
  const chrome = await launch({
    chromePath: chromium.executablePath(),
    chromeFlags: ['--headless=new', '--no-first-run', ...gl, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    userDataDir,
    logLevel: 'silent',
  });
  // chrome-launcher starts Chrome detached (its own process group): stop the group however this process ends.
  const stop = () => {
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  process.once('exit', stop);
  try {
    const run = await lighthouse((url ?? server!.url) + '/', { port: chrome.port, onlyCategories: ['performance'], output: 'json', logLevel: 'silent' });
    const a = run!.lhr.audits;
    const nodes: { nodeLabel?: string; snippet?: string; selector?: string }[] = [];
    const walk = (v: unknown) => {
      if (!v || typeof v !== 'object') return;
      const o = v as Record<string, unknown>;
      if (o.type === 'node') nodes.push(o as never);
      for (const x of Object.values(o)) walk(x);
    };
    walk(a['lcp-breakdown-insight']?.details);
    walk(a['largest-contentful-paint-element']?.details);
    const el = nodes[0] ? `${nodes[0].selector ?? nodes[0].snippet} "${nodes[0].nodeLabel ?? ''}"` : 'unknown';
    return {
      date: new Date().toISOString(),
      lcpMs: Math.round(a['largest-contentful-paint']!.numericValue!),
      cls: Math.round(a['cumulative-layout-shift']!.numericValue! * 1000) / 1000,
      tbtMs: Math.round(a['total-blocking-time']!.numericValue!),
      performance: Math.round((run!.lhr.categories.performance!.score ?? 0) * 100),
      lcpElement: el,
      source: `Lighthouse ${run!.lhr.lighthouseVersion}, mobile preset, local build`,
      gpu,
    };
  } finally {
    chrome.kill();
    stop();
    process.off('exit', stop);
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
    await server?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = await measure();
  writeFileSync(join(fileURLToPath(new URL('..', import.meta.url)), 'src', 'data', 'lighthouse.json'), JSON.stringify(r, null, 1));
  const ok = r.lcpMs <= BUDGET.lcpMs && r.cls <= BUDGET.cls && r.tbtMs <= BUDGET.tbtMs;
  console.warn(`LCP ${r.lcpMs} ms (≤ ${BUDGET.lcpMs}) · CLS ${r.cls} (≤ ${BUDGET.cls}) · TBT ${r.tbtMs} ms (≤ ${BUDGET.tbtMs}) · performance ${r.performance} · LCP element ${r.lcpElement}`);
  console.warn(ok ? 'budget: pass' : 'budget: FAIL');
  process.exit(ok ? 0 : 1);
}
