import type { Environment, RepoConfig } from '@yomorai/schemas';
import { matchesUrlGlob } from '@yomorai/security';

/**
 * Request policy for a browser execution (SCEN-003, BROWSER-007). Pure, so the
 * rules can be tested exhaustively without a browser.
 */

export type SafeRequests = RepoConfig['environments'][Environment]['safeRequests'];

export interface GuardRequest {
  method: string;
  url: string;
  /** True for a top-level document navigation. */
  isMainFrameNavigation: boolean;
  /** True for any document navigation (top-level or a frame), a form submission included. */
  isNavigation?: boolean;
}

export interface GuardPolicy {
  environment: Environment;
  /** Origins of the environment under review. */
  allowedOrigins: string[];
  safeRequests: SafeRequests;
  /** SCEN-012: the environment's own telemetry, blocked like any guarded request but not stopping its step. */
  ignoredRequests?: SafeRequests;
}

/** `telemetry`: SCEN-012, a blocked request that cannot change what the page shows; it does not stop its step. */
export type GuardDecision = { action: 'allow' } | { action: 'block'; by: 'production_guard' | 'navigation_allowlist'; reason: string; telemetry?: true };

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);

export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

export const isMutating = (method: string): boolean => !READ_ONLY.has(method.toUpperCase());

export function isSafeListed(method: string, url: string, safeRequests: SafeRequests): boolean {
  return safeRequests.some((s) => s.method === method.toUpperCase() && matchesUrlGlob(s.url, url));
}

/**
 * SCEN-012: a guarded request treated as telemetry: still blocked and recorded, never sent, but it does not stop
 * the step that sent it.
 * - `/cdn-cgi/rum` on a production origin: Cloudflare Web Analytics. On sites Cloudflare serves, `/cdn-cgi/` is
 *   answered at Cloudflare's edge; the rule applies on every production origin, Cloudflare or not.
 * - The environment's `ignoredRequests`: the site owner declares that these requests do not change what a later
 *   step shows.
 * A navigation (top-level or a frame, a form submission included) is never telemetry: its response replaces the
 * page. Beacons are not telemetry by default either: a beacon can change server state a later step shows.
 */
export function isTelemetry(request: { method: string; url: string; isNavigation?: boolean }, ignoredRequests: SafeRequests = []): boolean {
  if (request.isNavigation) return false;
  try {
    if (new URL(request.url).pathname === '/cdn-cgi/rum') return true;
  } catch {
    return false;
  }
  return isSafeListed(request.method, request.url, ignoredRequests);
}

/** A request named for a report: method and path, never the query (it can carry tokens). */
export function requestLabel(method: string, url: string): string {
  try {
    return method.toUpperCase() + ' ' + new URL(url).pathname;
  } catch {
    return method.toUpperCase() + ' ' + url.split('?')[0];
  }
}

export function decideRequest(request: GuardRequest, policy: GuardPolicy): GuardDecision {
  const origin = originOf(request.url);

  // BROWSER-007: top-level navigation stays inside the environment's allowlist.
  if (request.isMainFrameNavigation) {
    if (request.url === 'about:blank') return { action: 'allow' };
    if (!origin || !policy.allowedOrigins.includes(origin)) {
      return { action: 'block', by: 'navigation_allowlist', reason: 'top-level navigation to ' + (origin ?? 'a non-http URL') + ' is outside the origin allowlist' };
    }
  }

  // SCEN-003: production is read-only. A request that could change state is
  // stopped before it leaves the browser unless its exact method and URL
  // pattern were declared safe.
  if (policy.environment === 'production' && isMutating(request.method) && origin !== null && policy.allowedOrigins.includes(origin)) {
    if (!isSafeListed(request.method, request.url, policy.safeRequests)) {
      // SCEN-012: telemetry is blocked too (never sent), only marked so that it does not stop its step.
      if (isTelemetry(request, policy.ignoredRequests)) {
        return { action: 'block', by: 'production_guard', reason: request.method.toUpperCase() + ' to production blocked: telemetry, which does not change the page', telemetry: true };
      }
      return { action: 'block', by: 'production_guard', reason: request.method.toUpperCase() + ' to production is not on the safe-request allowlist' };
    }
  }
  return { action: 'allow' };
}

/**
 * SCEN-008: would production guard this request? Used while running preview,
 * where nothing is blocked, to learn which step production must stop before.
 */
export function wouldBeGuardedInProduction(
  request: { method: string; url: string; isNavigation?: boolean },
  previewOrigins: string[],
  production: { productionOrigin: string; safeRequests: SafeRequests; ignoredRequests?: SafeRequests },
): boolean {
  const origin = originOf(request.url);
  if (!origin || !previewOrigins.includes(origin) || !isMutating(request.method)) return false;
  const mirrored = production.productionOrigin + request.url.slice(origin.length);
  if (isSafeListed(request.method, mirrored, production.safeRequests)) return false;
  // SCEN-012: production would block telemetry without stopping the step, so it predicts no stop.
  return !isTelemetry({ method: request.method, url: mirrored, ...(request.isNavigation ? { isNavigation: true } : {}) }, production.ignoredRequests);
}

/** AUTH-006: keep only the cookies and storage that belong to the declared origins. */
export function restrictStorageState(state: unknown, origins: string[]): { cookies: Record<string, unknown>[]; origins: { origin: string; localStorage: unknown[] }[] } {
  const hosts = origins.map((o) => new URL(o).hostname);
  const s = (state ?? {}) as { cookies?: Record<string, unknown>[]; origins?: { origin: string; localStorage: unknown[] }[] };
  const cookieAllowed = (domain: unknown) => {
    if (typeof domain !== 'string') return false;
    const d = domain.replace(/^\./, '');
    // A cookie for a parent domain would also be sent to sibling hosts; require an exact host match.
    return hosts.includes(d);
  };
  return {
    cookies: (s.cookies ?? []).filter((c) => cookieAllowed(c.domain)),
    origins: (s.origins ?? []).filter((o) => origins.includes(o.origin)),
  };
}
