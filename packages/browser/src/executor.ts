/// <reference lib="dom" />
import type { Browser, BrowserContext, Locator, Page, Request, Route } from 'playwright';
import type { BrowserProvider, CapturedCheckpoint, ExecutionRequest, ExecutionResult, ImageDiffRequest, ImageDiffResult, Readiness } from '@yomorai/core';
import { diffCore, rasteriseMask } from '@yomorai/analysis-visual';
import {
  AxTree,
  DomSnapshot,
  YomoraiError,
  type AxeResult,
  type ResourceTiming,
  type AxNode,
  type FocusOrder,
  type RuntimeEvent,
  type ScenarioStep,
  type StepOutcome,
  type Target,
} from '@yomorai/schemas';
import { decideRequest, isMutating, originOf, requestLabel, restrictStorageState, wouldBeGuardedInProduction } from './guard.ts';
import { fontFaces, siteOf, type FontFaces } from './third-party.ts';
import { collectDom, collectResources, describeFocus, detectChallenge, dialogOpen, NO_MOTION_CSS, settleRender } from './page-scripts.ts';

/**
 * Runs one scenario in one environment (BROWSER-001..008, SCEN-003, SCEN-008).
 *
 * Types come from Playwright, as types only: the Cloudflare Browser Run fork
 * and local Chromium both implement this API, and the host supplies whichever
 * `launch` function it has. Nothing is exposed into the page: no bindings, no
 * functions, no credentials API (BROWSER-008).
 */

export interface PlaywrightProviderOptions {
  name: string;
  /** Open a browser. Called once; contexts are created per execution. */
  launch(): Promise<Browser>;
  /** Source of axe-core, evaluated in the page for audits. Omit to skip audits. */
  axeSource?: string;
  /** Source of the pixelmatch module, for comparing screenshots inside the browser (VISUAL-006). Omit to compare outside it. */
  pixelmatchSource?: string;
  now?: () => number;
  stepTimeoutMs?: number;
  navigationTimeoutMs?: number;
  /**
   * Browser permissions granted to every context. Only needed by tests whose
   * pages talk to other servers on the loopback interface.
   */
  permissions?: string[];
  /**
   * BROWSER-006: told when a context could not be closed after a retry, so a leaked context is visible rather than
   * silently left open. Omitted: the failure is written to stderr.
   */
  onCloseFailure?: (error: unknown) => void;
}

const GUARD_PROBE_PATH = '/__yomorai_guard_probe__';
/** BROWSER-010: the longest wait for web fonts and a layout that holds across frames, after a page is otherwise ready. */
const RENDER_SETTLE_MS = 1000;
/** CLASS-009: third-party style sheets and fonts recorded per execution (the first by URL), and hashed at most. */
const MAX_THIRD_PARTY = 50;
const MAX_THIRD_PARTY_HASHED = 400;

interface ThirdPartyFile {
  url: string;
  kind: 'stylesheet' | 'font';
  sha256: string;
  faces?: FontFaces;
}

/**
 * CLASS-009: the record of an execution's third-party files: one entry per URL and content, the first
 * `MAX_THIRD_PARTY` by URL (so the limit does not depend on the order responses completed in), with the font
 * families each serves. A style sheet serves the families of its `@font-face` rules when it holds nothing else; a
 * font serves the families a recorded font style sheet names it for.
 */
export function thirdPartyRecord(files: readonly (ThirdPartyFile | null)[]): { thirdParty: NonNullable<ResourceTiming['thirdParty']>; overLimit: number } {
  const unique = new Map<string, ThirdPartyFile>();
  for (const f of files) if (f) unique.set(f.url + '\u0000' + f.sha256, f);
  const sorted = [...unique.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  const fontFamilies = new Map<string, Set<string>>();
  for (const f of sorted) if (f.faces?.fontOnly) for (const face of f.faces.faces) for (const u of face.urls) fontFamilies.set(u, (fontFamilies.get(u) ?? new Set()).add(face.family));
  const familiesOf = (f: ThirdPartyFile): string[] => {
    const set = f.kind === 'font' ? fontFamilies.get(f.url) : f.faces?.fontOnly ? new Set(f.faces.faces.map((x) => x.family)) : undefined;
    return set
      ? [...set]
          .filter((x) => x.length <= 200)
          .sort()
          .slice(0, 20)
      : [];
  };
  const thirdParty = sorted.slice(0, MAX_THIRD_PARTY).map((f) => {
    const families = familiesOf(f);
    return { url: f.url, kind: f.kind, sha256: f.sha256, ...(families.length ? { families } : {}) };
  });
  return { thirdParty, overLimit: sorted.length - thirdParty.length };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
const iso = (ms: number) => new Date(ms).toISOString();

function locate(page: Page, t: Target): Locator {
  if ('role' in t) return page.getByRole(t.role as Parameters<Page['getByRole']>[0], { name: t.name, exact: t.exact }).first();
  if ('label' in t) return page.getByLabel(t.label).first();
  if ('testId' in t) return page.getByTestId(t.testId).first();
  if ('placeholder' in t) return page.getByPlaceholder(t.placeholder).first();
  if ('text' in t) return page.getByText(t.text).first();
  return page.locator(t.css).first();
}

function classifyError(error: unknown): { outcome: StepOutcome['outcome']; message: string } {
  const message = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);
  if (/Timeout .* exceeded|TimeoutError/i.test(String(error))) {
    if (/waiting for (locator|getBy)|to be visible|resolved to 0 elements|element\(s\) not found/i.test(String(error))) return { outcome: 'element_not_found', message };
    if (/not (enabled|visible|stable|editable)|intercepts pointer events|outside of the viewport/i.test(String(error))) return { outcome: 'not_actionable', message };
    return { outcome: 'timed_out', message };
  }
  if (/net::ERR_BLOCKED_BY_CLIENT|net::ERR_ABORTED|net::ERR_FAILED/i.test(String(error))) return { outcome: 'blocked', message };
  return { outcome: 'error', message };
}

export function createPlaywrightProvider(o: PlaywrightProviderOptions): BrowserProvider {
  const now = o.now ?? (() => Date.now());
  const stepTimeout = o.stepTimeoutMs ?? 8000;
  const navTimeout = o.navigationTimeoutMs ?? 30_000;
  let browserPromise: Promise<Browser> | null = null;
  /**
   * BROWSER-011: one browser for the provider's executions, but never a failed or closed one. A launch that
   * failed is forgotten, so the next execution launches anew; a browser that disconnected (the service
   * released it, or it crashed) is forgotten as soon as that is seen.
   */
  const browser = async (): Promise<Browser> => {
    const current = browserPromise;
    if (current) {
      const b = await current.catch(() => null);
      if (b && b.isConnected()) return b;
      if (browserPromise === current) browserPromise = null;
    }
    const opening = o.launch().then((b) => {
      b.once?.('disconnected', () => {
        if (browserPromise === opening) browserPromise = null;
      });
      return b;
    });
    browserPromise = opening;
    opening.catch(() => {
      if (browserPromise === opening) browserPromise = null;
    });
    return opening;
  };
  /**
   * Browser time is billed per browser, not per context (BROWSER-012): while N executions share the browser,
   * each is charged 1/N of the elapsed time, so the executions' charges add up to the time the browser was busy.
   */
  let active = 0;
  let lastTick = now();
  const shares = new Set<{ seconds: number }>();
  const tick = () => {
    const t = now();
    if (active > 0) for (const s of shares) s.seconds += (t - lastTick) / 1000 / active;
    lastTick = t;
  };

  /** BROWSER-006: close a context, retrying once; a context that still will not close is reported, never ignored. */
  async function closeContext(context: BrowserContext | null | undefined): Promise<void> {
    if (!context) return;
    try {
      await context.close();
    } catch {
      try {
        await context.close();
      } catch (error) {
        (o.onCloseFailure ?? ((e: unknown) => console.error('browser_context_close_failed', e instanceof Error ? e.message : String(e))))(error);
      }
    }
  }

  async function execute(req: ExecutionRequest): Promise<ExecutionResult> {
    const startedMs = now();
    const b = await browser();
    const share = { seconds: 0 };
    tick();
    active++;
    shares.add(share);
    const runtime: RuntimeEvent[] = [];
    const blocked: RuntimeEvent[] = [];
    const checkpoints: CapturedCheckpoint[] = [];
    const outcomes: StepOutcome[] = [];
    let currentStep: number | null = null;
    let firstGuardedStep: number | null = null;
    // SCEN-013: the request that made that step guarded, by method and path.
    let firstGuardedRequest: string | null = null;
    let probeBlocked = false;
    let authChallenge: ExecutionResult['authChallenge'] = null;
    let resources: ExecutionResult['resources'] = { entries: [] };
    let context: BrowserContext | null = null;
    const production = req.environment === 'production';
    const policy = { environment: req.environment, allowedOrigins: req.allowedOrigins, safeRequests: req.safeRequests, ignoredRequests: req.ignoredRequests ?? [] };
    const event = (e: Omit<RuntimeEvent, 'timestamp' | 'stepIndex'>, list = runtime) => void list.push({ ...e, message: e.message.slice(0, 1000), stepIndex: currentStep, timestamp: iso(now()) });
    const noteGuarded = (method: string, url: string) => {
      if (firstGuardedStep === null && currentStep !== null) {
        firstGuardedStep = currentStep;
        firstGuardedRequest = requestLabel(method, url);
      }
    };

    try {
      // BROWSER-006: a fresh context for this execution only. No state is shared with any other.
      const auth = req.auth ? restrictStorageState(req.auth.storageState, req.auth.origins) : undefined;
      context = await b.newContext({
        viewport: { width: req.viewport.width, height: req.viewport.height },
        deviceScaleFactor: req.viewport.deviceScaleFactor,
        isMobile: req.viewport.isMobile,
        hasTouch: req.viewport.hasTouch,
        ...(req.viewport.userAgent ? { userAgent: req.viewport.userAgent } : {}),
        locale: 'en-US',
        timezoneId: 'UTC',
        reducedMotion: 'reduce',
        // Requests handled by a service worker would bypass request interception.
        serviceWorkers: 'block',
        ...(auth ? { storageState: auth as NonNullable<Parameters<Browser['newContext']>[0]>['storageState'] } : {}),
      });
      if (o.permissions?.length) await context.grantPermissions(o.permissions);
      context.setDefaultTimeout(stepTimeout);
      context.setDefaultNavigationTimeout(navTimeout);
      await context.addInitScript(pageCall(installNoMotion, NO_MOTION_CSS));

      // SCEN-003 / BROWSER-007: every request passes the guard before it leaves the browser.
      await context.route('**/*', async (route: Route, request: Request) => {
        const url = request.url();
        const method = request.method();
        const mainNav = request.isNavigationRequest() && request.frame().parentFrame() === null;
        if (url.endsWith(GUARD_PROBE_PATH)) {
          probeBlocked = true;
          return route.abort('blockedbyclient');
        }
        const isNavigation = request.isNavigationRequest();
        const decision = decideRequest({ method, url, isMainFrameNavigation: mainNav, isNavigation }, policy);
        if (decision.action === 'block') {
          const by = decision.by;
          event(
            { type: by === 'production_guard' ? 'request_blocked' : 'navigation_blocked', message: decision.reason, url, method, blockedBy: by, ...(decision.telemetry ? { telemetry: true } : {}) },
            blocked,
          );
          // SCEN-012: telemetry is blocked and recorded, but does not mark the step as guarded.
          if (by === 'production_guard' && !decision.telemetry) noteGuarded(method, url);
          return route.abort('blockedbyclient');
        }
        if (!production && req.guardPreview && wouldBeGuardedInProduction({ method, url, isNavigation }, req.allowedOrigins, req.guardPreview)) noteGuarded(method, url);
        if (mainNav) {
          // A server redirect is not re-intercepted, so follow it by hand and check where it leads.
          try {
            const response = await route.fetch({ maxRedirects: 0 });
            const location = response.headers()['location'];
            if (response.status() >= 300 && response.status() < 400 && location) {
              const target = new URL(location, url).toString();
              const next = decideRequest({ method: 'GET', url: target, isMainFrameNavigation: true }, policy);
              if (next.action === 'block') {
                event({ type: 'navigation_blocked', message: 'redirect: ' + next.reason, url: target, method: 'GET', blockedBy: 'navigation_allowlist' }, blocked);
                return route.abort('blockedbyclient');
              }
            }
            return route.fulfill({ response });
          } catch {
            return route.continue();
          }
        }
        return route.continue();
      });

      // Production WebSockets are closed before they connect: a socket can change state like any POST.
      if (production) {
        const routeWs = (context as BrowserContext & { routeWebSocket?: BrowserContext['routeWebSocket'] }).routeWebSocket;
        if (typeof routeWs !== 'function') throw new YomoraiError('production_guard_failed', 'This browser provider cannot intercept WebSockets, so production cannot be guarded.');
        await routeWs.call(context, /.*/, (ws) => {
          const origin = originOf(ws.url().replace(/^ws/, 'http'));
          if (origin && req.allowedOrigins.includes(origin)) {
            event({ type: 'request_blocked', message: 'WebSocket to production is blocked', url: ws.url(), method: 'WEBSOCKET', blockedBy: 'websocket_guard' }, blocked);
            noteGuarded('WEBSOCKET', ws.url());
            void ws.close({ code: 1008, reason: 'blocked' });
          } else ws.connectToServer();
        });
      }

      const page = await context.newPage();
      // Requests in flight, tracked directly: the driver's "network idle" is a one-time
      // page-load event and says nothing about requests a later step triggers.
      const inflight = new Set<Request>();
      const watchers = new Set<() => void>();
      const changed = () => watchers.forEach((w) => w());
      page.on('request', (r) => (inflight.add(r), changed()));
      page.on('requestfinished', (r) => (inflight.delete(r), changed()));
      page.on('requestfailed', (r) => (inflight.delete(r), changed()));
      const readiness = req.analysis.readiness ?? { mode: 'events' as const, appSignal: false, quietMs: 150, maxWaitMs: 8000 };
      const legacy = readiness.mode === 'legacy';
      /** Earlier versions' fixed quiet window, polled every 50 ms (readiness mode `legacy`). */
      const settle = async (quietMs: number, maxMs: number): Promise<Readiness> => {
        const deadline = now() + maxMs;
        let quietSince = now();
        while (now() < deadline) {
          if (inflight.size > 0) quietSince = now();
          else if (now() - quietSince >= quietMs) return 'quiet_window';
          await page.waitForTimeout(50);
        }
        return 'timeout';
      };
      /**
       * BROWSER-010: network idle observed from request events, without polling. Idle means no request in
       * flight and none started for `quietMs`; every request event restarts that window. Resolves with
       * `timeout` when the page never goes idle within `maxMs` (a chatty page).
       */
      const networkIdle = (quietMs: number, maxMs: number): Promise<Readiness> =>
        new Promise<Readiness>((resolve) => {
          let quiet: ReturnType<typeof setTimeout> | undefined;
          const done = (r: Readiness) => {
            clearTimeout(quiet);
            clearTimeout(limit);
            watchers.delete(watch);
            resolve(r);
          };
          const watch = () => {
            clearTimeout(quiet);
            quiet = inflight.size === 0 ? setTimeout(() => done('network_idle'), quietMs) : undefined;
          };
          const limit = setTimeout(() => done('timeout'), maxMs);
          watchers.add(watch);
          watch();
        });
      /** Readiness after a step other than a navigation (which `ready()` covers). */
      const afterStep = (): Promise<Readiness> => (legacy ? settle(250, 5000) : networkIdle(readiness.quietMs, Math.min(5000, readiness.maxWaitMs)));
      let lastReadiness: Readiness | undefined;
      /**
       * BROWSER-010: navigations of the main frame, counted as they commit: a link, a form, a script or the history
       * API can lead to another page after a step, not only a navigate step. `settledAt` is the count the last
       * readiness wait covered; a page shown since then has not been awaited yet. A same-document change that keeps
       * the path and query (a hash, or `history.replaceState` of state only) shows the same page and is not counted;
       * a new document (a reload, a form posted to its own URL) is, whatever its URL.
       */
      let navigations = 0;
      let settledAt = 0;
      let shownUrl = '';
      let newDocument = false;
      const withoutHash = (u: string) => u.replace(/#.*$/, '');
      page.on('request', (r) => {
        if (r.isNavigationRequest() && r.frame() === page.mainFrame()) newDocument = true;
      });
      page.on('framenavigated', (f) => {
        if (f !== page.mainFrame()) return;
        const url = withoutHash(f.url());
        if (newDocument || url !== shownUrl) navigations++;
        newDocument = false;
        shownUrl = url;
      });
      const unsettled = () => navigations !== settledAt;
      // CLASS-009: third-party style sheets and fonts are recorded by content, so a capture can tell when the two
      // environments were served different versions of the same file (a font CDN that varies by region, say). Third
      // party is another site (registrable domain) than the environment's own: a first-party CDN never is.
      const ownSites = new Set([...req.allowedOrigins, req.baseUrl].map(siteOf).filter((x): x is string => Boolean(x)));
      const hashing: Promise<ThirdPartyFile | null>[] = [];
      let unreadable = 0;
      let unhashed = 0;
      page.on('response', (r) => {
        const type = r.request().resourceType();
        if (type !== 'stylesheet' && type !== 'font') return;
        const site = siteOf(r.url());
        if (!site || ownSites.has(site) || r.status() !== 200) return;
        // Hashing is bounded; what is past the bound is counted, as what is past the record's limit is.
        if (hashing.length >= MAX_THIRD_PARTY_HASHED) return void unhashed++;
        const url = r.url();
        hashing.push(
          r.body().then(
            async (body) => ({ url, kind: type, sha256: await sha256Hex(body), ...(type === 'stylesheet' ? { faces: fontFaces(new TextDecoder().decode(body), url) } : {}) }),
            () => (unreadable++, null),
          ),
        );
      });
      page.on('console', (m) => {
        const type = m.type();
        if (type !== 'error' && type !== 'warning') return;
        const text = m.text();
        if (/Content Security Policy|Content-Security-Policy/i.test(text)) event({ type: 'csp_violation', message: text, url: m.location().url });
        else if (/ERR_BLOCKED_BY_CLIENT/.test(text)) return;
        else event({ type: type === 'error' ? 'console_error' : 'console_warning', message: text, url: m.location().url });
      });
      page.on('pageerror', (e) =>
        event({ type: /unhandled.*rejection/i.test(e.message) ? 'unhandled_rejection' : 'page_error', message: e.message, stack: (e.stack ?? '').slice(0, 2000), url: page.url() }),
      );
      page.on('requestfailed', (r) => {
        const failure = r.failure()?.errorText ?? 'failed';
        if (/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(failure)) return;
        event({ type: 'request_failed', message: failure, url: r.url(), method: r.method() });
      });
      page.on('response', (r) => {
        if (r.status() >= 400) event({ type: 'http_error', message: 'HTTP ' + r.status(), url: r.url(), status: r.status(), method: r.request().method() });
      });

      // Fail closed: prove the guard is intercepting before production is touched.
      if (production) {
        await page.goto('about:blank');
        await page
          .evaluate(
            (u) =>
              fetch(u, { method: 'POST', mode: 'no-cors' }).then(
                () => true,
                () => false,
              ),
            req.baseUrl.replace(/\/+$/, '') + GUARD_PROBE_PATH,
          )
          .catch(() => false);
        if (!probeBlocked)
          throw new YomoraiError('production_guard_failed', 'The production request guard did not intercept a test request; the execution was aborted before production was contacted.');
      }

      const ready = async (): Promise<void> => {
        settledAt = navigations;
        await page.waitForLoadState('load', { timeout: navTimeout }).catch(() => {});
        if (legacy) {
          lastReadiness = await settle(400, 8000);
        } else if (readiness.appSignal || readiness.selector) {
          // A configured application signal or selector ends the wait as soon as it holds.
          const signalled = readiness.selector
            ? page.locator(readiness.selector).first().waitFor({ state: 'visible', timeout: readiness.maxWaitMs })
            : page.waitForFunction(() => (window as unknown as { __APP_READY__?: boolean }).__APP_READY__ === true, undefined, { timeout: readiness.maxWaitMs });
          lastReadiness = await signalled.then(
            () => 'app_signal' as const,
            () => 'timeout' as const,
          );
          return;
        } else {
          lastReadiness = await networkIdle(readiness.quietMs, readiness.maxWaitMs);
        }
        // An application may expose its own readiness flag; wait for it if it does.
        await page.waitForFunction(() => (window as unknown as { __APP_READY__?: boolean }).__APP_READY__ !== false, undefined, { timeout: 6000 }).catch(() => {});
        // Then web fonts, and a layout that holds across animation frames (a scripted entrance still running).
        await inPage(page, settleRender, Math.min(RENDER_SETTLE_MS, readiness.maxWaitMs)).catch(() => {});
      };
      const variance = req.capture === 'variance';

      const capture = async (name: string, afterStep: number, final: boolean): Promise<void> => {
        const cp: CapturedCheckpoint = { name, afterStep, screenshot: null, dom: null, axTree: null, focusOrder: null, axe: null, missing: [], ...(lastReadiness ? { readiness: lastReadiness } : {}) };
        const miss = (kind: CapturedCheckpoint['missing'][number]['kind'], error: unknown) =>
          void cp.missing.push({ kind, reason: (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200) });
        // BROWSER-010: a page shown since the last readiness wait (a step that led elsewhere) is awaited before it is captured.
        if (unsettled()) {
          await ready();
          if (lastReadiness) cp.readiness = lastReadiness;
        }
        await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        try {
          cp.dom = DomSnapshot.parse(await inPage(page, collectDom, 6000));
        } catch (error) {
          miss('dom_snapshot', error);
        }
        try {
          const max = req.analysis.visual.maxScreenshotHeight;
          const height = cp.dom?.document.height ?? 0;
          if (height > max) {
            cp.screenshot = await CAPTURE_GATE.run(() => page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide', clip: { x: 0, y: 0, width: req.viewport.width, height: max } }));
            cp.screenshotNote = 'page is ' + Math.round(height) + 'px tall; captured the first ' + max + 'px';
          } else cp.screenshot = await CAPTURE_GATE.run(() => page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide' }));
        } catch (error) {
          miss('screenshot', error);
        }
        // BROWSER-015: both leave this process's memory as soon as they are stored.
        if (req.sink) {
          const sink = req.sink;
          const meta = { checkpoint: cp.name, browserProvider: o.name, browserVersion: b.version() };
          const items: Parameters<typeof sink.put>[0][] = [];
          if (cp.screenshot) items.push({ ...meta, kind: 'screenshot', data: cp.screenshot, ...(cp.screenshotNote ? { note: cp.screenshotNote } : {}) });
          if (cp.dom) items.push({ ...meta, kind: 'dom_snapshot', data: cp.dom, ...(cp.dom.truncated ? { note: 'snapshot truncated at the node limit' } : {}) });
          if (sink.putAll) await sink.putAll(items);
          else for (const item of items) await sink.put(item);
          for (const item of items) {
            if (item.kind === 'screenshot') cp.screenshot = null;
            else cp.dom = null;
            (cp.streamed ??= []).push(item.kind);
          }
        }
        // BROWSER-013: the second production pass captures only what self-variance compares.
        if (variance) return void checkpoints.push(cp);
        try {
          const cdp = await context!.newCDPSession(page);
          const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as unknown as { nodes: Record<string, unknown>[] };
          await cdp.detach().catch(() => {});
          cp.axTree = AxTree.parse({ nodes: mapAxNodes(nodes) });
        } catch (error) {
          miss('ax_tree', error);
        }
        if (o.axeSource && req.audits?.axe !== false) {
          try {
            // Injected once per document: a later checkpoint on the same page finds it there.
            if (!(await page.evaluate('typeof window.axe === "object" && typeof window.axe.run === "function"'))) await page.evaluate(o.axeSource);
            cp.axe = (await page.evaluate(async () => {
              const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<Record<string, unknown>>; version: string } }).axe;
              const r = (await axe.run(document, { resultTypes: ['violations'] })) as {
                violations: { id: string; impact: string | null; help: string; helpUrl: string; nodes: { target: unknown[]; html: string; failureSummary?: string }[] }[];
                incomplete: unknown[];
                passes: unknown[];
              };
              return {
                engine: 'axe-core ' + axe.version,
                violations: r.violations.map((v) => ({
                  id: v.id,
                  impact: v.impact,
                  help: v.help,
                  helpUrl: v.helpUrl,
                  nodes: v.nodes.map((n) => ({ target: n.target.map(String).join(' '), html: n.html.slice(0, 300), failureSummary: (n.failureSummary ?? '').slice(0, 500) })),
                })),
                incomplete: r.incomplete.length,
                passes: r.passes.length,
              };
            })) as AxeResult;
          } catch (error) {
            miss('axe', error);
          }
        } else if (!o.axeSource) cp.missing.push({ kind: 'axe', reason: 'no accessibility audit engine configured for this provider' });
        // The focus walk moves focus, so it runs only when no further steps follow.
        if (final && req.audits?.focusOrder !== false) {
          try {
            cp.focusOrder = await walkFocus(page);
          } catch (error) {
            miss('focus_order', error);
          }
        }
        checkpoints.push(cp);
      };

      const base = req.baseUrl.replace(/\/+$/, '');
      const steps = req.scenario.steps;
      let stoppedBefore: number | null = null;
      let completed = true;
      const before = new Set(req.checkpointBefore ?? []);
      let navigated = false;

      for (let i = 0; i < steps.length; i++) {
        if (req.signal?.aborted) throw new YomoraiError('cancelled', 'The execution was cancelled.');
        const step = steps[i]!;
        if (req.stopBefore !== null && i >= req.stopBefore) {
          // SCEN-008: production runs up to, not including, the first state-changing step.
          stoppedBefore = i;
          completed = false;
          await capture('pre-step-' + i, i - 1, false);
          for (let j = i; j < steps.length; j++)
            outcomes.push({
              index: j,
              action: steps[j]!.action,
              outcome: 'not_run',
              url: page.url(),
              dialogOpen: false,
              durationMs: 0,
              message: 'not executed in production: follows a state-changing step',
            });
          break;
        }
        if (before.has(i)) await capture('pre-step-' + i, i - 1, false);
        if (production && req.scenario.removedInProduction.includes(i)) {
          outcomes.push({ index: i, action: step.action, outcome: 'not_run', url: page.url(), dialogOpen: false, durationMs: 0, message: 'removed for safety in production' });
          continue;
        }
        currentStep = i;
        const t0 = now();
        const blockedBefore = blocked.length;
        let outcome: StepOutcome['outcome'] = 'succeeded';
        let message: string | undefined;
        try {
          await runStep(page, step, base, ready, stepTimeout);
          if (step.action === 'checkpoint') await capture(step.name, i, false);
        } catch (error) {
          const c = error instanceof StepAssertionError ? { outcome: 'assertion_failed' as const, message: error.message } : classifyError(error);
          outcome = c.outcome;
          message = c.message;
        }
        // Let requests triggered by the step start, reach the guard and finish before judging it. A navigation
        // was already awaited by ready(); it is not awaited a second time (BROWSER-010), except in legacy mode.
        let stepReadiness: Readiness | undefined;
        if (step.action === 'navigate' && !legacy) stepReadiness = lastReadiness;
        else if (step.action !== 'checkpoint' && step.action !== 'assert' && step.action !== 'waitFor') {
          // BROWSER-010: a step that led to another page is awaited like a navigation, once.
          if (!unsettled()) stepReadiness = lastReadiness = await afterStep();
          if (unsettled()) {
            await ready();
            stepReadiness = lastReadiness;
          }
        }
        // SCEN-012: telemetry the guard blocked does not stop the step; anything else it blocked does (SCEN-008).
        const stopper = blocked.slice(blockedBefore).find((e) => (e.blockedBy === 'production_guard' || e.blockedBy === 'websocket_guard') && !e.telemetry);
        const guardHit = stopper !== undefined;
        if (stopper) {
          outcome = 'blocked';
          // SCEN-013: name the request (method and path, never the query) so the report can say why.
          message = 'blocked_by_production_guard: ' + requestLabel(stopper.method ?? 'GET', stopper.url);
        }
        outcomes.push({
          index: i,
          action: step.action,
          outcome,
          url: page.url(),
          dialogOpen: await inPage(page, dialogOpen).catch(() => false),
          durationMs: now() - t0,
          ...(message ? { message } : {}),
          ...(stepReadiness ? { readiness: stepReadiness } : {}),
        });
        authChallenge ??= await inPage(page, detectChallenge).catch(() => null);
        if (step.action === 'navigate' && !navigated) {
          navigated = true;
          // BROWSER-017: the caller learns whether the route opened without waiting for the rest of the execution.
          try {
            req.onNavigated?.(outcome === 'succeeded');
          } catch {
            // A failure of the caller's own callback is not the execution's.
          }
        }
        if (guardHit) {
          // The page is now in a state production data could not have produced; stop here.
          completed = false;
          for (let j = i + 1; j < steps.length; j++)
            outcomes.push({
              index: j,
              action: steps[j]!.action,
              outcome: 'not_run',
              url: page.url(),
              dialogOpen: false,
              durationMs: 0,
              message: 'not executed: an earlier step was blocked by the production guard',
            });
          break;
        }
        if (outcome !== 'succeeded' && (step.action === 'navigate' || outcome === 'error')) {
          completed = false;
          for (let j = i + 1; j < steps.length; j++)
            outcomes.push({ index: j, action: steps[j]!.action, outcome: 'not_run', url: page.url(), dialogOpen: false, durationMs: 0, message: 'not executed: an earlier step failed' });
          break;
        }
      }
      currentStep = null;
      if (stoppedBefore === null) await capture('final', steps.length - 1, true);
      if (!variance) {
        const { thirdParty, overLimit } = thirdPartyRecord(await Promise.all(hashing));
        const dropped = unreadable + unhashed + overLimit ? { thirdPartyDropped: { unreadable, overLimit: overLimit + unhashed } } : {};
        resources = { entries: await inPage(page, collectResources).catch(() => []), ...(thirdParty.length ? { thirdParty } : {}), ...dropped };
      }
      const storageState = req.captureStorageState ? await context.storageState() : undefined;

      return {
        executionId: req.executionId,
        environment: req.environment,
        scenarioId: req.scenario.id,
        browserProvider: o.name,
        browserVersion: b.version(),
        startedAt: iso(startedMs),
        endedAt: iso(now()),
        steps: { steps: outcomes, completed: completed && outcomes.every((s) => s.outcome === 'succeeded'), stoppedBefore },
        checkpoints,
        runtime,
        resources,
        blocked,
        firstGuardedStep,
        firstGuardedRequest,
        authChallenge,
        browserSeconds: (tick(), Math.max(0, share.seconds)),
        capture: variance ? 'variance' : 'full',
        ...(storageState ? { storageState } : {}),
      };
    } finally {
      // BROWSER-006: destroyed on success, failure and cancellation alike.
      await closeContext(context);
      tick();
      active--;
      shares.delete(share);
    }
  }

  /**
   * VISUAL-006: the comparison runs in a blank page of its own context, with no network: the browser
   * decodes both PNGs, and `diffCore` (the reference algorithm, serialised) compares them.
   */
  async function diffImages(req: ImageDiffRequest): Promise<ImageDiffResult> {
    // Memory: two full-page screenshots and their transfer copies are the largest objects a review holds,
    // so the comparisons of one isolate (every engine run in it) take turns (see `DIFF_GATE`).
    return DIFF_GATE.run(async () => {
      const b = await browser();
      const scratch = await b.newContext({ serviceWorkers: 'block' });
      try {
        // The images are served to the page by request interception, once each, instead of being embedded
        // in the script: embedding made several base64 copies of both screenshots in this process.
        const images: Record<string, Uint8Array> = { a: req.a, b: req.b };
        await scratch.route('**/*', (route) => {
          const m = /^https:\/\/yomorai-diff\.invalid\/(a|b)$/.exec(route.request().url());
          if (!m) return route.abort('blockedbyclient');
          const bytes = images[m[1]!]!;
          return route.fulfill({ status: 200, headers: { 'content-type': 'image/png', 'access-control-allow-origin': '*' }, body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
        });
        const page = await scratch.newPage();
        const script =
          '(async (input) => {' +
          'const pixelmatch = (() => {' +
          o.pixelmatchSource!.replace(/export\s+default\s+function\s+pixelmatch/, 'function pixelmatch') +
          '\n;return pixelmatch; })();' +
          'const __name = (f) => f;' +
          'const diffCore = ' +
          diffCore.toString() +
          ';' +
          'const rasteriseMask = ' +
          rasteriseMask.toString() +
          ';' +
          IN_PAGE_DIFF +
          '})';
        const out = (await page.evaluate(
          script +
            '(' +
            JSON.stringify({ a: 'https://yomorai-diff.invalid/a', b: 'https://yomorai-diff.invalid/b', maskBoxes: req.maskBoxes, threshold: req.threshold, scale: req.scale, mask: req.mask }) +
            ')',
        )) as Omit<ImageDiffResult, 'maskPng'> & { maskPng: string | null };
        return { ...out, maskPng: out.maskPng === null ? null : new Uint8Array(Buffer.from(out.maskPng, 'base64')) };
      } finally {
        await scratch.close().catch(() => {});
      }
    });
  }

  return {
    name: o.name,
    execute,
    ...(o.pixelmatchSource ? { diffImages } : {}),
    async close() {
      const p = browserPromise;
      browserPromise = null;
      if (p) await (await p.catch(() => null))?.close().catch(() => {});
    },
  };
}

/** Adds the motion-disabling style sheet as soon as the document exists. */
function installNoMotion(css: string): void {
  const add = () => {
    const style = document.createElement('style');
    style.setAttribute('data-yomorai', 'no-motion');
    style.textContent = css;
    (document.head ?? document.documentElement).appendChild(style);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add, { once: true });
  else add();
}

class StepAssertionError extends Error {}

/**
 * Source of a self-contained call of `fn` for evaluation in the page.
 * Bundlers may wrap named inner functions in a helper (`__name`) that exists
 * only in the bundle; the page gets its own no-op definition, so the same
 * code works however the host was built.
 */
export function pageCall<A, R>(fn: (arg: A) => R, arg?: A): string {
  return '(() => { const __name = (f) => f; return (' + fn.toString() + ')(' + (arg === undefined ? '' : JSON.stringify(arg)) + '); })()';
}

const inPage = <A, R>(page: Page, fn: (arg: A) => R, arg?: A): Promise<Awaited<R>> => page.evaluate(pageCall(fn, arg)) as Promise<Awaited<R>>;

async function runStep(page: Page, step: ScenarioStep, base: string, ready: () => Promise<void>, timeout: number): Promise<void> {
  switch (step.action) {
    case 'navigate': {
      const response = await page.goto(base + step.path, { waitUntil: 'load' });
      // SCEN-002: a document answered with an HTTP error is not the route; the route does not exist (or is broken) there.
      if (response && response.status() >= 400) throw new Error('navigation to ' + step.path + ' was answered with HTTP ' + response.status());
      await ready();
      return;
    }
    case 'waitFor':
      if (step.state === 'ready' || !step.target) return ready();
      await locate(page, step.target).waitFor({ state: step.state === 'hidden' ? 'hidden' : 'visible', timeout: step.timeoutMs ?? timeout });
      return;
    case 'scroll':
      if (step.target) await locate(page, step.target).scrollIntoViewIfNeeded();
      else await page.evaluate((to) => window.scrollTo(0, to === 'bottom' ? document.documentElement.scrollHeight : 0), step.to ?? 'bottom');
      return;
    case 'click':
    case 'submit':
      await locate(page, step.target).click();
      return;
    case 'hover':
      await locate(page, step.target).hover();
      return;
    case 'type': {
      const l = locate(page, step.target);
      if (step.clear) await l.fill(step.text);
      else await l.pressSequentially(step.text);
      return;
    }
    case 'select':
      await locate(page, step.target).selectOption(step.value);
      return;
    case 'check':
      await locate(page, step.target).setChecked(step.checked);
      return;
    case 'press':
      if (step.target) await locate(page, step.target).press(step.key);
      else await page.keyboard.press(step.key);
      return;
    case 'checkpoint':
      return;
    case 'assert': {
      const e = step.expect;
      const fail = (m: string) => {
        throw new StepAssertionError(m);
      };
      if (e.kind === 'visible')
        await locate(page, e.target)
          .waitFor({ state: 'visible', timeout })
          .catch(() => fail('expected element to be visible'));
      else if (e.kind === 'hidden')
        await locate(page, e.target)
          .waitFor({ state: 'hidden', timeout })
          .catch(() => fail('expected element to be hidden'));
      else if (e.kind === 'text') {
        const text = await locate(page, e.target)
          .innerText({ timeout })
          .catch(() => null);
        if (text === null) fail('expected element with text was not found');
        else if (!text.includes(e.contains)) fail('expected text to contain "' + e.contains.slice(0, 80) + '"');
      } else if (e.kind === 'url') {
        await page.waitForURL((u) => new RegExp(e.matches).test(u.pathname + u.search), { timeout }).catch(() => fail('expected URL to match ' + e.matches + ', got ' + new URL(page.url()).pathname));
      } else {
        const deadline = Date.now() + timeout;
        while ((await inPage(page, dialogOpen)) !== e.open) {
          if (Date.now() > deadline) fail('expected a dialog to be ' + (e.open ? 'open' : 'closed'));
          await page.waitForTimeout(100);
        }
      }
      return;
    }
  }
}

async function walkFocus(page: Page): Promise<FocusOrder> {
  const stops: FocusOrder['stops'] = [];
  const seen = new Set<string>();
  let truncated = false;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press('Tab');
    const f = await inPage(page, describeFocus);
    if (!f) {
      if (stops.length) break;
      continue;
    }
    if (seen.has(f.path)) break;
    seen.add(f.path);
    stops.push({ index: stops.length, ...f });
    if (i === 99) truncated = true;
  }
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.()).catch(() => {});
  return { stops, truncated };
}

/** Map Chrome's accessibility tree to the stored form, dropping ignored nodes. */
export function mapAxNodes(nodes: Record<string, unknown>[]): AxNode[] {
  type Raw = {
    nodeId: string;
    ignored?: boolean;
    parentId?: string;
    role?: { value?: unknown };
    name?: { value?: unknown };
    description?: { value?: unknown };
    value?: { value?: unknown };
    properties?: { name: string; value?: { value?: unknown } }[];
  };
  const raw = nodes as unknown as Raw[];
  const byId = new Map(raw.map((n) => [n.nodeId, n]));
  const SKIP_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'StaticText', 'LineBreak', 'presentation']);
  const keep = (n: Raw) => !n.ignored && !SKIP_ROLES.has(String(n.role?.value ?? ''));
  const keptParent = (n: Raw): string | null => {
    let p = n.parentId ? byId.get(n.parentId) : undefined;
    while (p && !keep(p)) p = p.parentId ? byId.get(p.parentId) : undefined;
    return p ? p.nodeId : null;
  };
  const out: AxNode[] = [];
  for (const n of raw) {
    if (!keep(n)) continue;
    const props = new Map((n.properties ?? []).map((p) => [p.name, p.value?.value]));
    const states: string[] = [];
    for (const s of ['disabled', 'expanded', 'checked', 'pressed', 'selected', 'required', 'invalid', 'hidden', 'modal', 'readonly']) {
      const v = props.get(s);
      if (v !== undefined && v !== false && v !== 'false') states.push(v === true || v === 'true' ? s : s + '=' + String(v));
    }
    const level = props.get('level');
    out.push({
      id: n.nodeId,
      parent: keptParent(n),
      role: String(n.role?.value ?? ''),
      name: String(n.name?.value ?? ''),
      description: String(n.description?.value ?? ''),
      value: String(n.value?.value ?? ''),
      focusable: props.get('focusable') === true,
      states,
      ...(typeof level === 'number' ? { level } : {}),
      domId: null,
    });
  }
  return out;
}

export { isMutating };

/** A small counting gate. */
class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/**
 * Comparisons in flight per process (per isolate on Workers, where several Durable Objects of one class may
 * share an isolate and its 128 MB). Two at once keep comparisons overlapping with capture without holding
 * more than four full-page screenshots in transfer.
 */
const DIFF_GATE = new Gate(2);
/** Full-page screenshots being transferred at once per process: each arrives as base64 several times its size. */
const CAPTURE_GATE = new Gate(3);

/**
 * Body of the in-page comparison: decode both PNGs exactly (no colour conversion, no premultiplication;
 * screenshots are opaque), build the ignore mask, run `diffCore`, and encode the mask only when asked.
 */
const IN_PAGE_DIFF = `
  const decode = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error('image ' + url + ' not served: ' + res.status);
    const bitmap = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height, { colorSpace: 'srgb' }).data;
    return { width: bitmap.width, height: bitmap.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  };
  const a = await decode(input.a);
  const b = await decode(input.b);
  const w = Math.max(a.width, b.width), h = Math.max(a.height, b.height);
  const ignore = input.maskBoxes.length ? rasteriseMask(w, h, input.maskBoxes) : null;
  const d = diffCore(a, b, ignore, { threshold: input.threshold, scale: input.scale }, pixelmatch);
  let maskPng = null;
  if (input.mask && d.diffPixels > 0) {
    const canvas = new OffscreenCanvas(d.width, d.height);
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(d.output.buffer), d.width, d.height), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    maskPng = btoa(s);
  }
  return { width: d.width, height: d.height, diffPixels: d.diffPixels, maskedPixels: d.maskedPixels, diffRatio: d.diffRatio, regions: d.regions, padded: d.padded, maskPng };
`;
