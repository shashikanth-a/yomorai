import { launch } from '@cloudflare/playwright';
import axeSource from './generated/axe.min.txt';
import { browserRunProvider } from '@yomorai/adapters-cloudflare';
import { BUILTIN_VIEWPORTS, RepoConfig, type Scenario } from '@yomorai/schemas';
import { sha256Hex, timingSafeEqual, utf8 } from '@yomorai/security';
import { readVerified } from '@yomorai/storage';
import { traceLimitsFromEnv } from '@yomorai/telemetry';
import { settingsOf, type Env } from './env.ts';
import { tracingCapability } from './host.ts';
import { evidenceOf, storeOf } from './platform.ts';

/**
 * Deep health check (DEPLOYOPS-002): proves, from inside the deployment, that
 * the pieces that cannot be exercised anywhere else work — the database
 * schema, write-once evidence storage, and a real remote browser.
 *
 * Protected by the SELFTEST_TOKEN secret; answers 404 when that secret is not
 * set, so a deployment that does not opt in exposes nothing. It writes one
 * small evidence object and opens one browser on this deployment's own
 * /healthz/page (or on `?url=<https origin>`); it reads no customer data.
 */

/** The page the browser check opens: static, the same for every deployment, whatever its configuration. */
export function selfTestPage(): Response {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Yomorai self-test</title></head><body><main><h1>Yomorai self-test</h1><p>This page exists so that the deep health check has something to open.</p></main></body></html>',
    {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  );
}

interface Check {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

async function timed(name: string, fn: () => Promise<string>): Promise<Check> {
  const t0 = Date.now();
  try {
    return { name, ok: true, ms: Date.now() - t0 + 0, detail: await fn() };
  } catch (error) {
    return { name, ok: false, ms: Date.now() - t0, detail: error instanceof Error ? error.message.split('\n')[0]!.slice(0, 300) : String(error) };
  }
}

/** Null when the request carries the self-test token; otherwise the answer (404 when no token is set). */
export function selfTestRefusal(request: Request, env: Pick<Env, 'SELFTEST_TOKEN'>): Response | null {
  const expected = env.SELFTEST_TOKEN;
  if (!expected) return new Response('Not found', { status: 404 });
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!timingSafeEqual(utf8(given), utf8(expected))) return Response.json({ code: 'not_authorized', message: 'A valid self-test token is required.', retryable: false }, { status: 401 });
  return null;
}

/** The deep health check. The caller has checked the self-test token (index.ts, `selfTestRefusal`, the one place). */
export async function handleSelfTest(request: Request, env: Env): Promise<Response> {
  const checks: Check[] = [];

  checks.push(
    await timed('database schema', async () => {
      const s = await storeOf(env).schemaStatus();
      if (!s.upToDate) throw new Error('schema version ' + s.current + ', expected ' + s.expected);
      return 'version ' + s.current + ' (expected ' + s.expected + ')';
    }),
  );

  checks.push(
    await timed('evidence storage, write-once', async () => {
      const blobs = evidenceOf(env);
      const bytes = utf8('yomorai self-test ' + new Date().toISOString().slice(0, 10));
      const hash = await sha256Hex(bytes);
      const first = await blobs.put(hash, bytes, 'text/plain');
      const second = await blobs.put(hash, bytes, 'text/plain');
      if (second.created) throw new Error('a second write of the same object was accepted');
      const back = await readVerified(blobs, hash);
      if ((await sha256Hex(back)) !== hash) throw new Error('read-back hash mismatch');
      return (first.created ? 'created' : 'already present') + '; second write refused; read back and verified';
    }),
  );

  checks.push(
    await timed('remote browser (Browser Run)', async () => {
      const browser = browserRunProvider(env.BROWSER as never, { launch: launch as never, axeSource });
      const requested = new URL(request.url).searchParams.get('url');
      const target = requested ? new URL(requested) : null;
      if (target && target.protocol !== 'https:') throw new Error('url must be an https origin');
      const origin = target ? target.origin : new URL(request.url).origin;
      const path = target ? '/' : '/healthz/page';
      const analysis = RepoConfig.parse({
        version: 1,
        environments: {
          production: { origins: [origin], discovery: [{ type: 'static', url: origin }] },
          preview: { origins: [origin], discovery: [{ type: 'static', url: origin }] },
        },
      }).analysis;
      const scenario: Scenario = {
        id: 'selftest',
        name: 'self-test',
        route: path,
        viewport: 'desktop-1440',
        authProfile: null,
        sources: ['configured'],
        impact: 'configured',
        priority: 0,
        requires: [],
        steps: [{ action: 'navigate', path }],
        removedInProduction: [],
        productionStopBefore: null,
        status: 'planned',
        notes: [],
      };
      try {
        // Production mode: the request guard must prove itself before the page is opened.
        const r = await browser.execute({
          executionId: 'selftest',
          environment: 'production',
          baseUrl: origin,
          scenario,
          viewport: BUILTIN_VIEWPORTS['desktop-1440']!,
          viewportName: 'desktop-1440',
          allowedOrigins: [origin],
          safeRequests: [],
          analysis,
          stopBefore: null,
          auth: null,
          audits: { axe: true, focusOrder: false },
        });
        const cp = r.checkpoints.at(-1);
        if (!r.steps.completed) throw new Error('navigation did not complete: ' + JSON.stringify(r.steps.steps[0]));
        return (
          origin +
          path +
          ': ' +
          r.browserProvider +
          ' ' +
          r.browserVersion +
          '; screenshot ' +
          (cp?.screenshot?.byteLength ?? 0) +
          ' bytes; DOM ' +
          (cp?.dom?.nodes.length ?? 0) +
          ' nodes; accessibility tree ' +
          (cp?.axTree?.nodes.length ?? 0) +
          ' nodes; axe ' +
          (cp?.axe ? 'ran' : 'did not run') +
          '; missing: ' +
          (cp?.missing.map((m) => m.kind + ' (' + m.reason + ')').join(', ') || 'none')
        );
      } finally {
        await browser.close();
      }
    }),
  );

  // LIFE-016, LIFE-017, LIFE-018: the effective trace sample rate and content level; an invalid setting fails the check.
  checks.push(
    await timed('trace export', async () => {
      const settings = settingsOf(env);
      const t = tracingCapability(settings);
      if (traceLimitsFromEnv(settings).problems.length) throw new Error(t.detail);
      return t.detail;
    }),
  );

  const ok = checks.every((c) => c.ok);
  return Response.json({ ok, checks }, { status: ok ? 200 : 500 });
}
