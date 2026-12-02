/**
 * Deployment discovery (DEPLOY-002..006): find the deployment of one
 * environment, bind it to the right commit, and prove it is serving.
 *
 * All waiting goes through the injected clock and sleep, so a durable host
 * can replace them and tests run without timers.
 */
import { hostedConfigIssues, originAllowed, YomoraiError, type Deployment } from '@yomorai/schemas';
import type { Clock, DeploymentCandidate, DeploymentProvider, DiscoveryContext } from '@yomorai/core';
import { defaultProviders } from './providers.ts';

export type RejectionReason =
  /** DEPLOY-006, DEPLOY-007: the URL's origin is neither an allowlisted origin nor matched by a preview pattern. */
  | 'origin_not_allowed'
  | 'invalid_url'
  /** DEPLOY-002: the provider says the deployment was built from another commit. */
  | 'stale_sha'
  /** DEPLOY-002: no commit is known and no build identifier path is configured to learn it. */
  | 'unverified_sha'
  /** DEPLOY-002/005: the page's build identifier is not the expected commit (yet). */
  | 'build_id_mismatch';

export type Baseline = 'matches_base' | 'differs_from_base' | 'unknown';

export interface DiscoverOptions {
  clock: Clock;
  sleep: (ms: number) => Promise<void>;
  /** Pause between polls. Default 5000. */
  pollIntervalMs?: number;
  /** Called once per rejected candidate and reason; the caller writes the audit record. */
  onRejected?: (candidate: DeploymentCandidate, reason: RejectionReason) => void;
  /** Providers by discovery source type. Defaults to the built-in set. */
  providers?: Record<string, DeploymentProvider>;
}

export interface DiscoveryResult {
  deployment: Deployment;
  /** Production only (DEPLOY-004): how the production commit relates to the PR base. */
  baseline?: Baseline;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const MAX_REDIRECTS = 5;
const BUILD_ID_MAX_CHARS = 4096;

/** The page's build identifier is not the expected commit, and nothing else vouches for the candidate. */
class Unconfirmed extends Error {}

const discard = async (res: Response): Promise<void> => {
  try {
    await res.body?.cancel();
  } catch {
    /* nothing to release */
  }
};

/** Plain-text SHA or JSON `{"sha": "..."}`; null when the body is neither. */
export function parseBuildId(body: string): string | null {
  const text = body.slice(0, BUILD_ID_MAX_CHARS).trim();
  let value: unknown = text;
  if (text.startsWith('{')) {
    try {
      value = (JSON.parse(text) as { sha?: unknown } | null)?.sha;
    } catch {
      return null;
    }
  }
  return typeof value === 'string' && FULL_SHA.test(value.trim().toLowerCase()) ? value.trim().toLowerCase() : null;
}

export async function discoverDeployment(ctx: DiscoveryContext, opts: DiscoverOptions): Promise<DiscoveryResult> {
  const { clock, sleep } = opts;
  const providers = opts.providers ?? defaultProviders;
  const readiness = ctx.config.readiness;
  const allowed = (origin: string): boolean => originAllowed(origin, ctx.config.origins);
  const preview = ctx.environment === 'preview';
  if (!FULL_SHA.test(ctx.headSha) || !FULL_SHA.test(ctx.baseSha)) throw new YomoraiError('invalid_input', 'head and base must be full 40-character commit SHAs');
  // DEPLOY-008: a preview that can never be bound to the head SHA is a configuration error now, not after the deadline.
  const unverifiable = preview ? hostedConfigIssues({ environments: { preview: ctx.config } }) : [];
  if (unverifiable.length > 0) {
    throw new YomoraiError('invalid_config', 'Configuration cannot verify the preview: ' + unverifiable.map((i) => i.path + ': ' + i.message).join('; '), {
      details: { issues: unverifiable },
    });
  }

  const timeoutMs = readiness.timeoutSeconds * 1000;
  const pollMs = Math.max(1, opts.pollIntervalMs ?? 5000);
  const deadline = clock.now() + timeoutMs;
  // Bounds the loops even if the injected clock never advances.
  let pollsLeft = Math.ceil(timeoutMs / pollMs) + 2;
  const timedOut = (): boolean => clock.now() >= deadline || pollsLeft <= 0;
  const pause = async (): Promise<void> => {
    pollsLeft--;
    await sleep(Math.max(1, Math.min(pollMs, deadline - clock.now())));
  };

  const reported = new Set<string>();
  const reject = (c: DeploymentCandidate, reason: RejectionReason): void => {
    const key = `${reason}\n${c.provider}\n${c.deploymentId}\n${c.url}`;
    if (reported.has(key)) return;
    reported.add(key);
    opts.onRejected?.(c, reason);
  };

  /**
   * GET with redirects handled by hand: a redirect is followed only to an
   * allowlisted origin (DEPLOY-006). Returns null on a network error.
   */
  async function get(start: URL): Promise<Response | null> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await ctx.fetch(url.href, { method: 'GET', redirect: 'manual', headers: { accept: '*/*' } });
      } catch {
        return null;
      }
      if (res.type === 'opaqueredirect') {
        await discard(res);
        throw new YomoraiError('origin_not_allowed', 'the deployment answered with a redirect whose target cannot be inspected', { details: { from: url.origin } });
      }
      if (res.status < 300 || res.status >= 400 || res.status === 304) return res;
      const location = res.headers.get('location');
      await discard(res);
      let next: URL;
      try {
        next = new URL(location ?? '', url);
      } catch {
        return new Response(null, { status: 502 });
      }
      if (!location) return new Response(null, { status: 502 });
      if (!allowed(next.origin)) {
        throw new YomoraiError('origin_not_allowed', `the deployment redirects to ${next.origin}, which is outside the ${ctx.environment} origin allowlist; the redirect was not followed`, {
          details: { from: url.origin, to: next.origin, environment: ctx.environment },
        });
      }
      url = next;
    }
    return new Response(null, { status: 502 });
  }

  /** Poll until HTTP 2xx. 404, 5xx, throttling and network errors are retried until the deadline. */
  async function waitFor(url: URL, what: string): Promise<Response> {
    for (;;) {
      const res = await get(url);
      if (res && res.status >= 200 && res.status < 300) return res;
      const status = res?.status ?? null;
      if (res) await discard(res);
      const transient = status === null || status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!transient) {
        throw new YomoraiError('deployment_not_ready', `${what} answered ${status} at ${url.pathname}`, { retryable: false, details: { status, path: url.pathname, environment: ctx.environment } });
      }
      if (timedOut()) {
        throw new YomoraiError('deployment_not_ready', `${what} was not ready within ${readiness.timeoutSeconds}s (${url.pathname}: ${status ?? 'network error'})`, {
          retryable: true,
          details: { status, path: url.pathname, environment: ctx.environment },
        });
      }
      await pause();
    }
  }

  /** DEPLOY-005, then the commit binding. Returns the accepted deployment. */
  async function verify(c: DeploymentCandidate, base: URL): Promise<DiscoveryResult> {
    const what = `the ${ctx.environment} deployment`;
    for (const path of readiness.paths) await discard(await waitFor(new URL(path, base), what));

    const providerSha = c.sha !== null && FULL_SHA.test(c.sha) ? c.sha : null;
    let sha = providerSha;
    if (readiness.buildIdPath !== undefined) {
      const served = parseBuildId(await (await waitFor(new URL(readiness.buildIdPath, base), `the build identifier of ${what}`)).text());
      const expected = preview ? ctx.headSha : providerSha;
      if (expected !== null && served !== expected) {
        // A candidate nobody vouched for may simply still be serving the previous build.
        if (preview && providerSha === null) throw new Unconfirmed();
        throw new YomoraiError('deployment_identity_mismatch', `${what} serves build ${served ?? '(unreadable)'} but ${expected} was expected`, {
          details: { expected, actual: served, environment: ctx.environment, url: base.origin },
        });
      }
      sha = served ?? providerSha;
    }
    const deployment: Deployment = {
      environment: ctx.environment,
      url: c.url,
      provider: c.provider,
      deploymentId: c.deploymentId,
      sha: preview ? ctx.headSha : sha,
      source: c.source,
      readyAt: new Date(clock.now()).toISOString(),
    };
    if (preview) return { deployment };
    return { deployment, baseline: sha === null ? 'unknown' : sha === ctx.baseSha ? 'matches_base' : 'differs_from_base' };
  }

  let sawUnready = false;
  const staleShas = new Set<string>();
  for (;;) {
    const candidates: DeploymentCandidate[] = [];
    let providerError: YomoraiError | null = null;
    for (const source of ctx.config.discovery) {
      const provider = providers[source.type];
      if (!provider) throw new YomoraiError('invalid_config', `no deployment provider for discovery source "${source.type}"`);
      try {
        candidates.push(...(await provider.discover(ctx, source)));
      } catch (err) {
        const e = err instanceof YomoraiError ? err : new YomoraiError('provider_unavailable', `deployment provider "${source.type}" failed`, { retryable: true, cause: err });
        // A permanent failure outranks a transient one when deciding what to report.
        if (providerError === null || (providerError.retryable && !e.retryable)) providerError = e;
      }
    }

    const eligible: { candidate: DeploymentCandidate; base: URL }[] = [];
    for (const c of candidates) {
      let base: URL;
      try {
        base = new URL(c.url);
      } catch {
        reject(c, 'invalid_url');
        continue;
      }
      if (!allowed(base.origin)) {
        reject(c, 'origin_not_allowed');
        continue;
      }
      if (preview && c.sha !== null && c.sha !== ctx.headSha) {
        staleShas.add(c.sha);
        reject(c, 'stale_sha');
        continue;
      }
      if (preview && c.sha === null && readiness.buildIdPath === undefined) {
        reject(c, 'unverified_sha');
        continue;
      }
      if (!c.ready) {
        sawUnready = true;
        continue;
      }
      eligible.push({ candidate: c, base });
    }
    // Candidates whose commit the provider reports are tried before ones that need the build identifier.
    eligible.sort((a, b) => Number(a.candidate.sha === null) - Number(b.candidate.sha === null));

    for (const { candidate, base } of eligible) {
      try {
        return await verify(candidate, base);
      } catch (err) {
        if (!(err instanceof Unconfirmed)) throw err;
        reject(candidate, 'build_id_mismatch');
      }
    }

    if (providerError && !providerError.retryable) throw providerError;
    // Production is already deployed: with nothing to wait for, do not wait.
    const nothingPending = !preview && !providerError && !sawUnready;
    if (nothingPending || timedOut()) {
      if (providerError) throw providerError;
      if (sawUnready) {
        throw new YomoraiError('deployment_not_ready', `the ${ctx.environment} deployment did not finish within ${readiness.timeoutSeconds}s`, {
          retryable: true,
          details: { environment: ctx.environment },
        });
      }
      if (preview) {
        throw new YomoraiError('preview_not_found_for_sha', `no preview deployment built from ${ctx.headSha} was found within ${readiness.timeoutSeconds}s`, {
          details: { headSha: ctx.headSha, staleShas: [...staleShas], rejected: reported.size },
        });
      }
      throw new YomoraiError('not_found', 'no production deployment was found from the configured discovery sources', { details: { rejected: reported.size } });
    }
    await pause();
  }
}
