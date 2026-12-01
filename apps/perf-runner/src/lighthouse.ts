/**
 * Lighthouse on a local Chromium (PERF-001, PERF-002, PERF-005).
 *
 * This provider is separate from the scenario browser: it launches its own
 * headless Chrome, one fresh process per run, and is named in every
 * measurement it returns.
 *
 * Settings are fixed per form factor so that production and preview are always
 * measured identically:
 *
 * | Form factor | Screen                | CPU          | Network (simulated)                 |
 * | ----------- | --------------------- | ------------ | ----------------------------------- |
 * | desktop     | 1350 x 940, scale 1   | no slowdown  | 40 ms RTT, 10 Mbit/s ("dense 4G")   |
 * | mobile      | 412 x 823, scale 1.75 | 4x slowdown  | 150 ms RTT, 1.6 Mbit/s ("slow 4G")  |
 *
 * The values are Lighthouse's own desktop and mobile presets, read from the
 * installed package. `settingsKey` is a hash of the resolved values, the mode
 * and the Lighthouse version; two measurements compare only if it is equal
 * (PERF-004).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, type LaunchedChrome } from 'chrome-launcher';
import lighthouse, { startFlow, type Config, type Result } from 'lighthouse';
import * as constants from 'lighthouse/core/config/constants.js';
import type { PerformanceProvider } from '@yomorai/core';
import type { PerfMeasurement, PerfMetricName, PerfRun, ScenarioStep, Target } from '@yomorai/schemas';

const require = createRequire(import.meta.url);

export type FormFactor = 'desktop' | 'mobile';
export type MeasureInput = Parameters<PerformanceProvider['measure']>[0];
type PuppeteerPage = NonNullable<Parameters<typeof startFlow>[0]>;

/**
 * Chrome flags used for every run. On Linux, `--no-sandbox` as well: Playwright launches the same Chromium that
 * way, and Ubuntu 24.04 and later refuse the sandbox's user namespaces to unprivileged processes, so Chrome would
 * not start at all (chrome-launcher: "waiting for dynamic debugging port"). Measurement is of pages the review is
 * already loading in that Chromium.
 */
export const DEFAULT_CHROME_FLAGS = ['--headless=new', '--disable-dev-shm-usage', '--no-first-run', '--disable-extensions', '--mute-audio', ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];

/** Upper bound for one run, including Chrome start-up. A run that exceeds it is recorded as failed. */
export const RUN_TIMEOUT_MS = 150_000;

const METRIC_NAMES: PerfMetricName[] = ['lcp', 'cls', 'inp', 'fcp', 'tbt', 'speedIndex', 'transferBytes', 'requestCount', 'jsBytes', 'imageBytes'];
const NO_METRICS = (): Record<PerfMetricName, number | null> => Object.fromEntries(METRIC_NAMES.map((m) => [m, null])) as Record<PerfMetricName, number | null>;

export function lighthouseVersion(): string {
  return (require('lighthouse/package.json') as { version: string }).version;
}

/** The exact Lighthouse settings for a form factor. */
export function lighthouseSettings(formFactor: FormFactor) {
  const desktop = formFactor === 'desktop';
  return {
    formFactor,
    throttlingMethod: 'simulate' as const,
    throttling: { ...(desktop ? constants.throttling.desktopDense4G : constants.throttling.mobileSlow4G) },
    screenEmulation: { ...constants.screenEmulationMetrics[formFactor] },
    emulatedUserAgent: constants.userAgents[formFactor],
    onlyCategories: ['performance'],
    maxWaitForFcp: 30_000,
    maxWaitForLoad: 45_000,
    disableFullPageScreenshot: true,
    locale: 'en-US' as const,
  };
}

export function lighthouseConfig(formFactor: FormFactor): Config {
  return { extends: 'lighthouse:default', settings: lighthouseSettings(formFactor) };
}

const canonical = (value: unknown): string =>
  value === null || typeof value !== 'object'
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? '[' + value.map(canonical).join(',') + ']'
      : '{' +
        Object.keys(value)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k]))
          .join(',') +
        '}';

/**
 * PERF-004: identifies the measurement conditions. `mode` is part of the key
 * because a navigation followed by a timespan is not the same procedure as a
 * navigation alone.
 */
export function settingsKey(formFactor: FormFactor, mode: 'navigation' | 'navigation+timespan' = 'navigation'): string {
  const material = canonical({ lighthouse: lighthouseVersion(), mode, settings: lighthouseSettings(formFactor) });
  return 'lh-' + createHash('sha256').update(material).digest('hex').slice(0, 20);
}

/* ---------------------------------------------------------------- results */

type Audits = Result['audits'];

const numeric = (audits: Audits, id: string): number | null => {
  const v = audits[id]?.numericValue;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

function items(audits: Audits, id: string): Record<string, unknown>[] | null {
  const details = audits[id]?.details as { items?: unknown } | undefined;
  return Array.isArray(details?.items) ? (details.items as Record<string, unknown>[]) : null;
}

/** Byte and request totals from the resource-summary audit, or from network-requests when it is absent. */
function resources(audits: Audits): Pick<Record<PerfMetricName, number | null>, 'transferBytes' | 'requestCount' | 'jsBytes' | 'imageBytes'> & { requestsByType: Record<string, number> } {
  const requestsByType: Record<string, number> = {};
  const summary = items(audits, 'resource-summary');
  if (summary && summary.some((i) => i.resourceType === 'total')) {
    const row = (type: string) => summary.find((i) => i.resourceType === type);
    const size = (type: string) => (typeof row(type)?.transferSize === 'number' ? (row(type)!.transferSize as number) : 0);
    for (const i of summary) {
      if (typeof i.resourceType === 'string' && i.resourceType !== 'total' && typeof i.requestCount === 'number' && i.requestCount > 0) requestsByType[i.resourceType] = i.requestCount;
    }
    return {
      transferBytes: size('total'),
      requestCount: typeof row('total')?.requestCount === 'number' ? (row('total')!.requestCount as number) : null,
      jsBytes: size('script'),
      imageBytes: size('image'),
      requestsByType,
    };
  }
  const requests = items(audits, 'network-requests');
  if (!requests) return { transferBytes: null, requestCount: null, jsBytes: null, imageBytes: null, requestsByType };
  let transferBytes = 0;
  let jsBytes = 0;
  let imageBytes = 0;
  for (const r of requests) {
    const bytes = typeof r.transferSize === 'number' ? r.transferSize : 0;
    const type = typeof r.resourceType === 'string' ? r.resourceType.toLowerCase() : 'other';
    requestsByType[type] = (requestsByType[type] ?? 0) + 1;
    transferBytes += bytes;
    if (type === 'script') jsBytes += bytes;
    if (type === 'image') imageBytes += bytes;
  }
  return { transferBytes, requestCount: requests.length, jsBytes, imageBytes, requestsByType };
}

export const failedRun = (index: number, error: unknown): PerfRun => ({
  index,
  ok: false,
  error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
  metrics: NO_METRICS(),
  requestsByType: {},
});

/**
 * One Lighthouse result as a run. A metric Lighthouse did not produce stays
 * null; nothing is derived or estimated. `inp` is whatever the caller measured
 * in a timespan, or null (PERF-002).
 */
export function runFromResult(index: number, lhr: Result | undefined, inp: number | null = null, note?: string): PerfRun {
  if (!lhr) return failedRun(index, 'Lighthouse returned no result');
  if (lhr.runtimeError) return failedRun(index, lhr.runtimeError.code + ': ' + lhr.runtimeError.message);
  const { requestsByType, ...bytes } = resources(lhr.audits);
  return {
    index,
    ok: true,
    ...(note ? { error: note.slice(0, 500) } : {}),
    metrics: {
      lcp: numeric(lhr.audits, 'largest-contentful-paint'),
      cls: numeric(lhr.audits, 'cumulative-layout-shift'),
      inp,
      fcp: numeric(lhr.audits, 'first-contentful-paint'),
      tbt: numeric(lhr.audits, 'total-blocking-time'),
      speedIndex: numeric(lhr.audits, 'speed-index'),
      ...bytes,
    },
    requestsByType,
  };
}

/* ----------------------------------------------------------- interactions */

interface PuppeteerLocator {
  setTimeout(ms: number): PuppeteerLocator;
  click(): Promise<void>;
  hover(): Promise<void>;
  fill(value: string): Promise<void>;
  scroll(options?: { scrollTop?: number }): Promise<void>;
  wait(): Promise<void>;
  waitHandle(): Promise<{ focus(): Promise<void>; evaluate<T>(fn: (el: Element) => T): Promise<T>; dispose(): Promise<void> }>;
}
/** The part of a Puppeteer page the interaction steps use. */
export interface InteractionPage {
  goto(url: string, options?: { waitUntil?: 'load' }): Promise<unknown>;
  locator(selector: string): PuppeteerLocator;
  waitForSelector(selector: string, options: { hidden: boolean; timeout: number }): Promise<unknown>;
  waitForNetworkIdle(options: { idleTime: number; timeout: number }): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  keyboard: { press(key: string): Promise<void> };
}

const quoted = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const ariaName = (s: string) => s.replace(/\\/g, '\\\\').replace(/([()[\]])/g, '\\$1');

/** Scenario targets as Puppeteer selectors: accessible role and name first, CSS last. */
export function selectorFor(t: Target): string {
  if ('role' in t) return '::-p-aria(' + (t.name ? ariaName(t.name) : '') + '[role="' + quoted(t.role) + '"])';
  if ('label' in t) return '::-p-aria(' + ariaName(t.label) + ')';
  if ('testId' in t) return '[data-testid="' + quoted(t.testId) + '"]';
  if ('placeholder' in t) return '[placeholder="' + quoted(t.placeholder) + '"]';
  if ('text' in t) return '::-p-text(' + ariaName(t.text) + ')';
  return t.css;
}

const STEP_TIMEOUT_MS = 8000;

/** Performs the interaction inside a timespan. Assertions and checkpoints do not interact and are skipped. */
export async function performSteps(page: InteractionPage, steps: ScenarioStep[], origin: string): Promise<void> {
  const at = (t: Target) => page.locator(selectorFor(t)).setTimeout(STEP_TIMEOUT_MS);
  for (const step of steps) {
    switch (step.action) {
      case 'navigate':
        await page.goto(origin + step.path, { waitUntil: 'load' });
        break;
      case 'click':
      case 'submit':
        await at(step.target).click();
        break;
      case 'hover':
        await at(step.target).hover();
        break;
      case 'type':
        await at(step.target).fill(step.text);
        break;
      case 'select':
        await at(step.target).fill(step.value);
        break;
      case 'check': {
        const handle = await at(step.target).waitHandle();
        const checked = await handle.evaluate((el) => (el as HTMLInputElement).checked === true);
        await handle.dispose();
        if (checked !== step.checked) await at(step.target).click();
        break;
      }
      case 'press':
        if (step.target) {
          const handle = await at(step.target).waitHandle();
          await handle.focus();
          await handle.dispose();
        }
        await page.keyboard.press(step.key);
        break;
      case 'scroll':
        if (step.target) await at(step.target).scroll();
        else await page.evaluate('window.scrollTo(0, ' + (step.to === 'top' ? '0' : 'document.documentElement.scrollHeight') + ')');
        break;
      case 'waitFor':
        if (!step.target || step.state === 'ready') await page.waitForNetworkIdle({ idleTime: 500, timeout: step.timeoutMs ?? STEP_TIMEOUT_MS }).catch(() => {});
        else if (step.state === 'hidden') await page.waitForSelector(selectorFor(step.target), { hidden: true, timeout: step.timeoutMs ?? STEP_TIMEOUT_MS });
        else await at(step.target).wait();
        break;
      case 'assert':
      case 'checkpoint':
        break;
    }
  }
  // Let the frame that follows the last interaction be presented and recorded.
  await new Promise((r) => setTimeout(r, 600));
}

/* ------------------------------------------------------------------- runs */

export interface PuppeteerBrowser {
  newPage(): Promise<PuppeteerPage & { close(): Promise<void> }>;
  disconnect(): Promise<void>;
}
interface PuppeteerModule {
  connect(options: { browserURL?: string; browserWSEndpoint?: string; headers?: Record<string, string>; defaultViewport: null; protocolTimeout?: number }): Promise<PuppeteerBrowser>;
}

/**
 * The Puppeteer build Lighthouse itself depends on. It is resolved from
 * Lighthouse's own location so that both always use the same version.
 */
export async function loadPuppeteer(): Promise<PuppeteerModule> {
  const fromLighthouse = createRequire(require.resolve('lighthouse'));
  const mod = (await import(pathToFileURL(fromLighthouse.resolve('puppeteer-core')).href)) as { default?: PuppeteerModule } & PuppeteerModule;
  return mod.default ?? mod;
}

/**
 * Navigation metrics, then INP from a timespan around the given steps. If the
 * interaction cannot be performed or produces no INP, the navigation metrics
 * are kept, `inp` stays null and the reason is noted on the run.
 */
export async function measureWithInteraction(page: PuppeteerPage, url: string, formFactor: FormFactor, steps: ScenarioStep[], index: number): Promise<PerfRun> {
  const flow = await startFlow(page, { config: lighthouseConfig(formFactor) });
  await flow.navigate(url);
  let note: string | undefined;
  await flow.startTimespan();
  try {
    await performSteps(page as unknown as InteractionPage, steps, new URL(url).origin);
  } catch (error) {
    note = 'inp_not_measured: the interaction could not be performed (' + (error instanceof Error ? error.message.split('\n')[0] : String(error)) + ')';
  }
  await flow.endTimespan();
  const result = await flow.createFlowResult();
  const navigation = result.steps[0]?.lhr;
  const timespan = result.steps[1]?.lhr;
  const inp = note || !timespan || timespan.runtimeError ? null : numeric(timespan.audits, 'interaction-to-next-paint');
  if (inp === null && !note) note = 'inp_not_measured: the timespan recorded no interaction';
  return runFromResult(index, navigation, inp, note);
}

export interface LighthouseProviderOptions {
  /** Chrome or Chromium executable. Default: the Chromium installed for Playwright. */
  chromePath?: string;
  /** Provider name recorded in every measurement (PERF-005). */
  name?: string;
  /** Extra Chrome flags, e.g. `--no-sandbox` inside a container. */
  chromeFlags?: string[];
}

async function defaultChromePath(): Promise<string> {
  const { chromium } = await import('playwright');
  return chromium.executablePath();
}

function withDeadline<T>(work: Promise<T>, ms: number, signal: AbortSignal | undefined, onStop: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (reason: string) => {
      onStop();
      reject(new Error(reason));
    };
    const timer = setTimeout(() => stop('the run did not finish within ' + Math.round(ms / 1000) + ' s'), ms);
    const onAbort = () => stop('the measurement was cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Every Chrome this process launched and has not stopped. chrome-launcher
 * starts Chrome detached (its own process group), so Chrome outlives a
 * process that exits without stopping it; it stops its instances on SIGINT
 * and SIGTERM only. These are stopped however this process ends.
 *
 * Each gets its profile in a directory of its own under this process's
 * temporary directory (chrome-launcher's default ignores TMPDIR on macOS),
 * so a test run can recognise a Chrome it started (verification/browser-scope.ts).
 */
const live = new Map<LaunchedChrome, string>();
function stopGroup(chrome: LaunchedChrome): void {
  const profile = live.get(chrome);
  live.delete(chrome);
  try {
    chrome.kill();
  } catch {
    // already gone
  }
  try {
    process.kill(-chrome.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  try {
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // the profile is under the temporary directory, which is cleaned anyway
  }
}
process.on('exit', () => {
  for (const chrome of [...live.keys()]) stopGroup(chrome);
});

export function lighthousePerformanceProvider(opts: LighthouseProviderOptions = {}): PerformanceProvider {
  const name = opts.name ?? 'lighthouse-local-chromium';
  let chromePath: Promise<string> | null = null;

  async function once(input: MeasureInput, index: number): Promise<PerfRun> {
    let chrome: LaunchedChrome | null = null;
    let browser: PuppeteerBrowser | null = null;
    // Once stopped (finished, timed out or cancelled), a Chrome that is still starting is stopped as soon as it is up.
    let stopped = false;
    const kill = () => {
      stopped = true;
      if (chrome) stopGroup(chrome);
      chrome = null;
    };
    try {
      const work = (async () => {
        // A fresh Chrome with a fresh profile for every run: nothing is cached between runs.
        const path = await (chromePath ??= opts.chromePath ? Promise.resolve(opts.chromePath) : defaultChromePath());
        const userDataDir = mkdtempSync(join(tmpdir(), 'yomorai-lighthouse-'));
        let launched: LaunchedChrome;
        try {
          launched = await launch({ chromePath: path, chromeFlags: [...DEFAULT_CHROME_FLAGS, ...(opts.chromeFlags ?? [])], userDataDir, logLevel: 'silent' });
        } catch (error) {
          rmSync(userDataDir, { recursive: true, force: true });
          throw error;
        }
        live.set(launched, userDataDir);
        if (stopped) {
          stopGroup(launched);
          throw new Error('the run was stopped while Chrome was starting');
        }
        chrome = launched;
        if (input.interaction?.length) {
          browser = await (await loadPuppeteer()).connect({ browserURL: 'http://127.0.0.1:' + launched.port, defaultViewport: null });
          return measureWithInteraction(await browser.newPage(), input.url, input.formFactor, input.interaction, index);
        }
        const result = await lighthouse(input.url, { port: launched.port, output: 'json', logLevel: 'silent' }, lighthouseConfig(input.formFactor));
        return runFromResult(index, result?.lhr);
      })();
      return await withDeadline(work, RUN_TIMEOUT_MS, input.signal, kill);
    } catch (error) {
      // Recorded as it happened: no retry and no substitute value.
      return failedRun(index, error);
    } finally {
      await (browser as PuppeteerBrowser | null)?.disconnect().catch(() => {});
      kill();
    }
  }

  return {
    name,
    async measure(input) {
      const runs: PerfRun[] = [];
      for (let i = 0; i < input.runs; i++) {
        runs.push(input.signal?.aborted ? failedRun(i, 'the measurement was cancelled') : await once(input, i));
      }
      return {
        provider: name,
        lighthouseVersion: lighthouseVersion(),
        settingsKey: settingsKey(input.formFactor, input.interaction?.length ? 'navigation+timespan' : 'navigation'),
        formFactor: input.formFactor,
        runs,
      } satisfies PerfMeasurement;
    },
  };
}
