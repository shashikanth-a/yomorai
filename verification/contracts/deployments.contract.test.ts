/**
 * Contract tests for deployment discovery. GitHub is the in-memory fake,
 * Cloudflare answers with recorded-shape fixtures, and the deployed sites are
 * served by a fake `fetch`. Time is a manual clock; nothing sleeps for real.
 */
import { describe, expect, it } from 'vitest';
import { ManualClock, type DeploymentCandidate, type DiscoveryContext } from '@yomorai/core';
import {
  cloudflarePagesProvider,
  cloudflareWorkersProvider,
  commentProvider,
  defaultProviders,
  discoverDeployment,
  githubDeploymentsProvider,
  parseBuildId,
  staticProvider,
  type DiscoverOptions,
  type RejectionReason,
} from '@yomorai/deployments';
import { FakeGitHub } from '@yomorai/github';
import { Deployment, RepoConfig, YomoraiError, type DiscoverySource, type Environment } from '@yomorai/schemas';
import pagesPreview from './fixtures/cloudflare/pages-deployments-preview.json';
import pagesProduction from './fixtures/cloudflare/pages-deployments-production.json';
import workersVersions from './fixtures/cloudflare/workers-versions.json';

const SHA_A = 'a'.repeat(40); // PR base
const SHA_B = 'b'.repeat(40); // PR head
const SHA_C = 'c'.repeat(40); // some other commit
const REPO = 'acme/shop';
const PREVIEW = 'https://preview.example.com';
const PRODUCTION = 'https://app.example.com';
const CF = 'https://api.cloudflare.com';
const CF_TOKEN = 'cf_test_token_value';

type Site = (url: URL, hit: number) => Response | Promise<Response>;
const text = (body: string, status = 200): Response => new Response(body, { status });
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const redirect = (location: string, status = 302): Response => new Response(null, { status, headers: { location } });

interface WorldOptions {
  environment?: Environment;
  discovery?: DiscoverySource[];
  origins?: string[];
  readiness?: { paths?: string[]; timeoutSeconds?: number; buildIdPath?: string };
  /** Responses per origin. An origin that is not listed is unreachable. */
  sites?: Record<string, Site>;
  secrets?: Record<string, string>;
  pollIntervalMs?: number;
}

function world(o: WorldOptions = {}) {
  const environment = o.environment ?? 'preview';
  const clock = new ManualClock();
  const github = new FakeGitHub().setPullRequest({ repository: REPO, number: 7, headSha: SHA_B, baseSha: SHA_A });
  const requests: { url: string; redirect: RequestInit['redirect']; authorization: string | undefined }[] = [];
  const hits = new Map<string, number>();
  const sleeps: number[] = [];
  const rejected: { candidate: DeploymentCandidate; reason: RejectionReason }[] = [];

  const own = environment === 'preview' ? PREVIEW : PRODUCTION;
  const discovery = o.discovery ?? [{ type: 'github-deployments' }];
  const other = { origins: ['https://other.example.com'], discovery: [{ type: 'static', url: 'https://other.example.com' }] };
  const mine = { origins: o.origins ?? [own], discovery, readiness: { paths: ['/'], timeoutSeconds: 60, ...o.readiness } };
  const config = RepoConfig.parse({
    version: 1,
    environments: environment === 'preview' ? { preview: mine, production: other } : { preview: other, production: mine },
  });

  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url: url.href, redirect: init?.redirect, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    const site = o.sites?.[url.origin];
    if (!site) throw new TypeError('fetch failed');
    const hit = (hits.get(url.href) ?? 0) + 1;
    hits.set(url.href, hit);
    return site(url, hit);
  }) as typeof fetch;

  const ctx: DiscoveryContext = {
    repository: REPO,
    prNumber: 7,
    headSha: SHA_B,
    baseSha: SHA_A,
    environment,
    config: config.environments[environment],
    github,
    secrets: { get: async (name) => o.secrets?.[name] ?? null },
    fetch: fetchImpl,
  };
  const opts: DiscoverOptions = {
    clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
    pollIntervalMs: o.pollIntervalMs ?? 5000,
    onRejected: (candidate, reason) => void rejected.push({ candidate, reason }),
  };
  return {
    ctx,
    opts,
    github,
    clock,
    requests,
    sleeps,
    rejected,
    run: () => discoverDeployment(ctx, opts),
    requestsTo: (origin: string) => requests.filter((r) => new URL(r.url).origin === origin),
    /** A successful GitHub deployment of `sha` at `url`. */
    deploy(sha: string, url: string, environmentName = 'Preview') {
      const d = github.addDeployment(REPO, { sha, environment: environmentName });
      github.addDeploymentStatus(REPO, d.id, 'in_progress').addDeploymentStatus(REPO, d.id, 'success', url);
      return d;
    },
  };
}

async function rejection(p: Promise<unknown>): Promise<YomoraiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(YomoraiError);
    return e as YomoraiError;
  }
  throw new Error('expected a rejection');
}

const up: Site = () => text('<!doctype html><title>shop</title>');

describe('deployment providers', () => {
  it('[DEPLOY-001] has a provider for every configured discovery source type', () => {
    expect(Object.keys(defaultProviders).sort()).toEqual(['cloudflare-pages', 'cloudflare-workers', 'comment', 'github-deployments', 'static']);
    for (const [type, provider] of Object.entries(defaultProviders)) expect(provider.type).toBe(type);
  });

  it('[DEPLOY-001] records a successful GitHub deployment of the head SHA with source github-deployment and its deployment id', async () => {
    const w = world({ sites: { [PREVIEW]: up } });
    const d = w.deploy(SHA_B, PREVIEW);
    const result = await w.run();
    expect(result).toEqual({
      deployment: {
        environment: 'preview',
        url: PREVIEW,
        provider: 'github-deployments',
        deploymentId: String(d.id),
        sha: SHA_B,
        source: 'github-deployment',
        readyAt: new Date(w.clock.now()).toISOString(),
      },
    });
    expect(Deployment.parse(result.deployment)).toEqual(result.deployment);
  });

  it('[DEPLOY-001] uses only the latest status of a GitHub deployment and honours the environment glob', async () => {
    const w = world();
    const failed = w.github.addDeployment(REPO, { sha: SHA_B, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, failed.id, 'success', PREVIEW).addDeploymentStatus(REPO, failed.id, 'inactive', PREVIEW);
    const building = w.github.addDeployment(REPO, { sha: SHA_B, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, building.id, 'in_progress');
    expect(await githubDeploymentsProvider.discover(w.ctx, { type: 'github-deployments' })).toEqual([]);

    const storybook = w.deploy(SHA_B, 'https://storybook.example.com', 'Preview – storybook');
    const web = w.deploy(SHA_B, PREVIEW, 'preview/web');
    const all = await githubDeploymentsProvider.discover(w.ctx, { type: 'github-deployments' });
    expect(all.map((c) => c.deploymentId)).toEqual([String(storybook.id), String(web.id)]);
    const filtered = await githubDeploymentsProvider.discover(w.ctx, { type: 'github-deployments', environment: 'preview/*' });
    expect(filtered).toEqual([{ url: PREVIEW, provider: 'github-deployments', deploymentId: String(web.id), sha: SHA_B, source: 'github-deployment', ready: true }]);
  });

  it('[DEPLOY-001] reads the URL from a deployment bot comment and the SHA only from the comment text', async () => {
    const w = world();
    const pattern = 'Preview URL: \\| (https://\\S+)';
    w.github.addComment(REPO, 7, { author: 'dev-ada', body: `Preview URL: | https://evil.example.net |` });
    const first = w.github.addComment(REPO, 7, { author: 'pages-bot[bot]', authorIsBot: true, body: `| Latest commit: | <code>${SHA_C}</code> |\n| Preview URL: | https://old.example.com |` });
    const second = w.github.addComment(REPO, 7, { author: 'pages-bot[bot]', authorIsBot: true, body: `| Latest commit: | <code>${SHA_B}</code> |\n| Preview URL: | ${PREVIEW} |` });
    const third = w.github.addComment(REPO, 7, { author: 'other-bot[bot]', authorIsBot: true, body: `Latest commit: bbbbbbb\nPreview URL: | ${PREVIEW}/short |` });

    // Without a configured author only bots are read; the newest comment comes first.
    expect(await commentProvider.discover(w.ctx, { type: 'comment', pattern })).toEqual([
      { url: `${PREVIEW}/short`, provider: 'comment', deploymentId: `comment-${third.id}`, sha: null, source: 'comment:other-bot[bot]', ready: true },
      { url: PREVIEW, provider: 'comment', deploymentId: `comment-${second.id}`, sha: SHA_B, source: 'comment:pages-bot[bot]', ready: true },
      { url: 'https://old.example.com', provider: 'comment', deploymentId: `comment-${first.id}`, sha: SHA_C, source: 'comment:pages-bot[bot]', ready: true },
    ]);
    const byAuthor = await commentProvider.discover(w.ctx, { type: 'comment', author: 'pages-bot', pattern });
    expect(byAuthor.map((c) => c.sha)).toEqual([SHA_B, SHA_C]);
    await expect(commentProvider.discover(w.ctx, { type: 'comment', pattern: '(' })).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('[DEPLOY-001] finds the Cloudflare Pages preview deployment whose trigger commit is the head SHA', async () => {
    const w = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(pagesPreview) } });
    const source = { type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' } as const;
    expect(await cloudflarePagesProvider.discover(w.ctx, source)).toEqual([
      {
        url: 'https://f64788e9.shop-preview.pages.dev',
        provider: 'cloudflare-pages',
        deploymentId: 'f64788e9-fccd-4d4a-a28a-cb84f88f6b01',
        sha: SHA_B,
        source: 'cloudflare-pages-api',
        ready: true,
      },
    ]);
    expect(w.requests).toEqual([{ url: `${CF}/client/v4/accounts/acc123/pages/projects/shop/deployments?env=preview&page=1`, redirect: 'manual', authorization: `Bearer ${CF_TOKEN}` }]);

    // Still building: reported, but not ready.
    const building = structuredClone(pagesPreview);
    building.result[0]!.latest_stage = { ...building.result[0]!.latest_stage, name: 'build', status: 'active' };
    const w2 = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(building) } });
    expect(await cloudflarePagesProvider.discover(w2.ctx, source)).toMatchObject([{ sha: SHA_B, ready: false }]);
  });

  it('[DEPLOY-001] follows Cloudflare Pages pagination and maps API failures without leaking the token', async () => {
    const source = { type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' } as const;
    const page1 = { ...pagesPreview, result: [pagesPreview.result[1]], result_info: { ...pagesPreview.result_info, total_pages: 2 } };
    const page2 = { ...pagesPreview, result: [pagesPreview.result[0]], result_info: { ...pagesPreview.result_info, page: 2, total_pages: 2 } };
    const paged = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: (url) => json(url.searchParams.get('page') === '2' ? page2 : page1) } });
    expect(await cloudflarePagesProvider.discover(paged.ctx, source)).toMatchObject([{ sha: SHA_B, url: 'https://f64788e9.shop-preview.pages.dev' }]);
    expect(paged.requests).toHaveLength(2);

    const failing = (site: Site | undefined, secrets: Record<string, string> = { CLOUDFLARE_API_TOKEN: CF_TOKEN }) =>
      rejection(cloudflarePagesProvider.discover(world({ secrets, sites: site ? { [CF]: site } : {} }).ctx, source));
    expect(await failing(() => json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403))).toMatchObject({ code: 'not_authorized', retryable: false });
    expect(await failing(() => json({ success: false, errors: [{ code: 971, message: 'Please wait' }] }, 429))).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(await failing(() => text('upstream error', 503))).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(await failing(() => json({ success: false, errors: [{ code: 8000007, message: 'Project not found' }] }, 404))).toMatchObject({ code: 'not_found' });
    const offline = await failing(undefined);
    expect(offline).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(offline.message + JSON.stringify(offline) + String(offline.cause ?? '')).not.toContain(CF_TOKEN);
    const noSecret = world({ sites: { [CF]: () => json(pagesPreview) } });
    expect(await rejection(cloudflarePagesProvider.discover(noSecret.ctx, source))).toMatchObject({ code: 'invalid_config' });
    expect(noSecret.requests).toEqual([]);
  });

  it('[DEPLOY-001] finds the Cloudflare Workers version tagged with the head SHA and takes its URL from the API response', async () => {
    const w = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(workersVersions) } });
    const source = { type: 'cloudflare-workers', accountId: 'acc123', script: 'shop-web' } as const;
    expect(await cloudflareWorkersProvider.discover(w.ctx, source)).toEqual([
      {
        url: 'https://18f97339-shop-web.acme.workers.dev',
        provider: 'cloudflare-workers',
        deploymentId: '18f97339-c287-4872-9bdd-e2135c07ec12',
        sha: SHA_B,
        source: 'cloudflare-workers-api',
        ready: true,
      },
    ]);
    expect(w.requests).toEqual([{ url: `${CF}/client/v4/accounts/acc123/workers/workers/shop-web/versions?page=1&per_page=100`, redirect: 'manual', authorization: `Bearer ${CF_TOKEN}` }]);

    // A version for the head SHA that lists no URL yields nothing: the workers.dev hostname is never assembled.
    const noUrl = structuredClone(workersVersions);
    noUrl.result[0]!.urls = [];
    const w2 = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(noUrl) } });
    expect(await cloudflareWorkersProvider.discover(w2.ctx, source)).toEqual([]);
    // The commit may also be named in full in the version message.
    const byMessage = structuredClone(workersVersions);
    byMessage.result[0]!.annotations = { 'workers/message': `Deploy ${SHA_B}`, 'workers/tag': 'pr-7', 'workers/triggered_by': 'version_upload' };
    const w3 = world({ secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(byMessage) } });
    expect(await cloudflareWorkersProvider.discover(w3.ctx, source)).toMatchObject([{ deploymentId: '18f97339-c287-4872-9bdd-e2135c07ec12' }]);
  });

  it('[DEPLOY-001] offers an explicitly configured URL with an unknown SHA', async () => {
    const w = world();
    expect(await staticProvider.discover(w.ctx, { type: 'static', url: PREVIEW })).toEqual([{ url: PREVIEW, provider: 'static', deploymentId: 'static', sha: null, source: 'config', ready: true }]);
  });
});

describe('preview discovery', () => {
  it('[DEPLOY-002] rejects a preview built from the previous head SHA, keeps waiting and fails with preview_not_found_for_sha', async () => {
    const w = world({ sites: { [PREVIEW]: up }, readiness: { timeoutSeconds: 60 } });
    const stale = w.deploy(SHA_C, PREVIEW);
    // The fake lists deployments by SHA like GitHub does, so hand discovery a provider that reports the stale one.
    w.opts.providers = {
      ...defaultProviders,
      'github-deployments': {
        type: 'github-deployments',
        discover: async () => [{ url: PREVIEW, provider: 'github-deployments', deploymentId: String(stale.id), sha: SHA_C, source: 'github-deployment', ready: true }],
      },
    };
    const err = await rejection(w.run());
    expect(err).toMatchObject({ code: 'preview_not_found_for_sha', retryable: false });
    expect(err.details).toMatchObject({ headSha: SHA_B, staleShas: [SHA_C] });
    // It kept waiting for the whole timeout, through the injected sleep only.
    expect(w.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000);
    expect(w.sleeps.length).toBeGreaterThan(5);
    // Reported once, not once per poll; and the stale deployment was never fetched.
    expect(w.rejected).toEqual([{ candidate: expect.objectContaining({ sha: SHA_C, deploymentId: String(stale.id) }), reason: 'stale_sha' }]);
    expect(w.requests).toEqual([]);
  });

  it('[DEPLOY-002] accepts the preview once a deployment for the head SHA appears while waiting', async () => {
    const w = world({ sites: { [PREVIEW]: up } });
    w.deploy(SHA_C, PREVIEW);
    const realSleep = w.opts.sleep;
    let head: { id: number } | null = null;
    w.opts.sleep = async (ms) => {
      await realSleep(ms);
      if (w.sleeps.length === 3) head = w.deploy(SHA_B, PREVIEW);
    };
    const result = await w.run();
    expect(result.deployment).toMatchObject({ sha: SHA_B, deploymentId: String(head!.id), url: PREVIEW });
    expect(w.sleeps).toEqual([5000, 5000, 5000]);
  });

  it('[DEPLOY-002, DEPLOY-008] accepts a static preview URL only after the build identifier confirms the head SHA', async () => {
    const source: DiscoverySource[] = [{ type: 'static', url: PREVIEW }];
    // No build identifier path: the commit can never be confirmed. That is a configuration error at once (DEPLOY-008),
    // not a wait until the readiness deadline, and the URL is never used.
    const blind = world({ discovery: source, sites: { [PREVIEW]: up } });
    const configError = await rejection(blind.run());
    expect(configError).toMatchObject({ code: 'invalid_config', retryable: false });
    expect(configError.message).toContain('readiness.buildIdPath');
    expect(configError.message).toContain('environments.preview.discovery.0');
    expect(blind.sleeps).toEqual([]);
    expect(blind.requests).toEqual([]);
    expect(blind.rejected).toEqual([]);

    // A source that may report no commit (a comment without one) is still refused per candidate as unverified.
    const unnamed = world({ discovery: [{ type: 'comment', pattern: 'Preview: (\\S+)' }], sites: { [PREVIEW]: up } });
    unnamed.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Preview: ${PREVIEW}` });
    expect(await rejection(unnamed.run())).toMatchObject({ code: 'preview_not_found_for_sha' });
    expect(unnamed.rejected).toEqual([{ candidate: expect.objectContaining({ url: PREVIEW, sha: null }), reason: 'unverified_sha' }]);
    expect(unnamed.requests).toEqual([]);

    // The site still serves the previous build, then the new one.
    const rolling = world({
      discovery: source,
      readiness: { buildIdPath: '/build.json' },
      sites: { [PREVIEW]: (url, hit) => (url.pathname === '/build.json' ? json({ sha: hit < 3 ? SHA_C : SHA_B }) : up(url, hit)) },
    });
    const result = await rolling.run();
    expect(result.deployment).toMatchObject({ url: PREVIEW, provider: 'static', source: 'config', sha: SHA_B });
    expect(rolling.sleeps).toHaveLength(2);
    expect(rolling.rejected.map((r) => r.reason)).toEqual(['build_id_mismatch']);

    // It never serves the head SHA.
    const never = world({ discovery: source, readiness: { buildIdPath: '/build.json' }, sites: { [PREVIEW]: (url, hit) => (url.pathname === '/build.json' ? text(SHA_C) : up(url, hit)) } });
    expect(await rejection(never.run())).toMatchObject({ code: 'preview_not_found_for_sha' });
  });

  it('[DEPLOY-003] fails with preview_not_found_for_sha when no provider returns a preview, without fetching or building any URL', async () => {
    const w = world({
      discovery: [{ type: 'github-deployments' }, { type: 'comment', pattern: 'Preview: (https://\\S+)' }],
      sites: { [PREVIEW]: up },
    });
    const err = await rejection(w.run());
    expect(err).toMatchObject({ code: 'preview_not_found_for_sha', retryable: false });
    expect(w.requests).toEqual([]);
    expect(w.rejected).toEqual([]);
  });

  it('[DEPLOY-003] uses the provider URL verbatim and records where it came from', async () => {
    const origin = 'https://f64788e9.shop-preview.pages.dev';
    const w = world({
      discovery: [{ type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' }],
      origins: [origin],
      secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN },
      readiness: { paths: ['/', '/checkout'] },
      sites: { [CF]: () => json(pagesPreview), [origin]: up },
    });
    const { deployment } = await w.run();
    expect(deployment).toMatchObject({ url: pagesPreview.result[0]!.url, provider: 'cloudflare-pages', source: 'cloudflare-pages-api', deploymentId: pagesPreview.result[0]!.id, sha: SHA_B });
    // Every request went either to the provider API or to the URL it returned, on the configured readiness paths.
    expect(w.requests.map((r) => r.url)).toEqual([`${CF}/client/v4/accounts/acc123/pages/projects/shop/deployments?env=preview&page=1`, `${origin}/`, `${origin}/checkout`]);
    expect(w.requests.every((r) => r.redirect === 'manual')).toBe(true);
    // The API token goes to the API only, never to the deployed site.
    expect(w.requestsTo(origin).every((r) => r.authorization === undefined)).toBe(true);
  });

  it('[DEPLOY-005] waits for readiness paths to answer 2xx, retrying 404, 5xx and network errors', async () => {
    const w = world({
      readiness: { paths: ['/', '/health'], timeoutSeconds: 120 },
      sites: {
        [PREVIEW]: (url, hit) => {
          if (url.pathname === '/') {
            if (hit === 1) throw new TypeError('ECONNRESET');
            return hit === 2 ? text('starting', 503) : up(url, hit);
          }
          return hit === 1 ? text('not yet', 404) : text('ok');
        },
      },
    });
    w.deploy(SHA_B, PREVIEW);
    const started = w.clock.now();
    const { deployment } = await w.run();
    expect(w.sleeps).toEqual([5000, 5000, 5000]);
    expect(deployment.readyAt).toBe(new Date(started + 15_000).toISOString());
    expect(w.requests.map((r) => new URL(r.url).pathname)).toEqual(['/', '/', '/', '/health', '/health']);
  });

  it('[DEPLOY-005] fails with a retryable deployment_not_ready when readiness does not succeed within the timeout', async () => {
    const w = world({ readiness: { timeoutSeconds: 30 }, sites: { [PREVIEW]: () => text('bad gateway', 502) } });
    w.deploy(SHA_B, PREVIEW);
    const err = await rejection(w.run());
    expect(err).toMatchObject({ code: 'deployment_not_ready', retryable: true });
    expect(err.details).toMatchObject({ status: 502, path: '/' });
    expect(w.sleeps.reduce((a, b) => a + b, 0)).toBe(30_000);

    // A deployment the provider reports as still building is waited for, then reported the same way.
    const building = structuredClone(pagesPreview);
    building.result[0]!.latest_stage = { ...building.result[0]!.latest_stage, name: 'build', status: 'active' };
    const w2 = world({
      discovery: [{ type: 'cloudflare-pages', accountId: 'a', project: 'shop' }],
      origins: ['https://f64788e9.shop-preview.pages.dev'],
      secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN },
      sites: { [CF]: () => json(building) },
    });
    expect(await rejection(w2.run())).toMatchObject({ code: 'deployment_not_ready', retryable: true });

    // A status that waiting will not fix is not retried.
    const w3 = world({ sites: { [PREVIEW]: () => text('forbidden', 403) } });
    w3.deploy(SHA_B, PREVIEW);
    expect(await rejection(w3.run())).toMatchObject({ code: 'deployment_not_ready', retryable: false });
    expect(w3.sleeps).toEqual([]);
  });

  it('[DEPLOY-005] fails with deployment_identity_mismatch when the preview serves a build identifier other than the head SHA', async () => {
    const serve =
      (body: Response | string): Site =>
      (url, hit) =>
        url.pathname === '/__build' ? (typeof body === 'string' ? text(body) : body.clone()) : up(url, hit);
    const w = world({ readiness: { buildIdPath: '/__build' }, sites: { [PREVIEW]: serve(`${SHA_C}\n`) } });
    w.deploy(SHA_B, PREVIEW);
    const err = await rejection(w.run());
    expect(err).toMatchObject({ code: 'deployment_identity_mismatch', retryable: false });
    expect(err.details).toMatchObject({ expected: SHA_B, actual: SHA_C });

    // A single-page app answering its index for the path is not a build identifier.
    const spa = world({ readiness: { buildIdPath: '/__build' }, sites: { [PREVIEW]: up } });
    spa.deploy(SHA_B, PREVIEW);
    expect(await rejection(spa.run())).toMatchObject({ code: 'deployment_identity_mismatch' });

    for (const body of [`${SHA_B}\n`, json({ sha: SHA_B, builtAt: '2026-11-30T09:32:00Z' }), SHA_B.toUpperCase()]) {
      const ok = world({ readiness: { buildIdPath: '/__build' }, sites: { [PREVIEW]: serve(body) } });
      ok.deploy(SHA_B, PREVIEW);
      expect((await ok.run()).deployment.sha).toBe(SHA_B);
    }
    expect(parseBuildId('{"sha": 42}')).toBeNull();
    expect(parseBuildId('{not json')).toBeNull();
    expect(parseBuildId(SHA_B.slice(0, 7))).toBeNull();
  });

  it('[DEPLOY-006] ignores a comment that advertises a preview on an origin outside the allowlist and reports the rejection', async () => {
    const w = world({ discovery: [{ type: 'comment', pattern: 'Preview: (https?://\\S+)' }], sites: { [PREVIEW]: up, 'https://evil.example.net': up } });
    const comment = w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${SHA_B}\nPreview: https://evil.example.net/login` });
    const err = await rejection(w.run());
    expect(err.code).toBe('preview_not_found_for_sha');
    expect(w.rejected).toEqual([
      {
        candidate: { url: 'https://evil.example.net/login', provider: 'comment', deploymentId: `comment-${comment.id}`, sha: SHA_B, source: 'comment:deploy-bot[bot]', ready: true },
        reason: 'origin_not_allowed',
      },
    ]);
    // Not one request was made to the advertised origin.
    expect(w.requests).toEqual([]);
  });

  it('[DEPLOY-006] matches the allowlist by exact origin, not by prefix or suffix', async () => {
    const lookalikes = [
      'https://preview.example.com.evil.net',
      'https://preview.example.com@evil.net/',
      'http://preview.example.com',
      'https://preview.example.com:8443',
      'https://xpreview.example.com',
      'not a url',
    ];
    const w = world({ discovery: [{ type: 'comment', pattern: 'Preview: (\\S.*)$' }], sites: { [PREVIEW]: up } });
    for (const url of lookalikes) w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${SHA_B}\nPreview: ${url}` });
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${SHA_B}\nPreview: ${PREVIEW}/pr-7` });
    const { deployment } = await w.run();
    expect(deployment.url).toBe(`${PREVIEW}/pr-7`);
    expect(w.rejected.map((r) => [r.candidate.url, r.reason]).sort()).toEqual(
      [...lookalikes.filter((u) => u !== 'not a url').map((u) => [u, 'origin_not_allowed']), ['not a url', 'invalid_url']].sort(),
    );
    expect(w.requests.every((r) => new URL(r.url).origin === PREVIEW)).toBe(true);
  });

  it('[DEPLOY-006] does not follow a redirect to an origin outside the allowlist', async () => {
    const w = world({ sites: { [PREVIEW]: () => redirect('https://login.example.net/sso?next=/'), 'https://login.example.net': up } });
    w.deploy(SHA_B, PREVIEW);
    const err = await rejection(w.run());
    expect(err).toMatchObject({ code: 'origin_not_allowed', retryable: false });
    expect(err.details).toMatchObject({ from: PREVIEW, to: 'https://login.example.net' });
    expect(w.requests).toEqual([{ url: `${PREVIEW}/`, redirect: 'manual', authorization: undefined }]);
    expect(w.requestsTo('https://login.example.net')).toEqual([]);

    // A redirect that stays inside the allowlist is followed by hand, still with redirect: manual.
    const inside = world({ sites: { [PREVIEW]: (url, hit) => (url.pathname === '/' ? redirect('/en/') : up(url, hit)) } });
    inside.deploy(SHA_B, PREVIEW);
    expect((await inside.run()).deployment.url).toBe(PREVIEW);
    expect(inside.requests).toEqual([
      { url: `${PREVIEW}/`, redirect: 'manual', authorization: undefined },
      { url: `${PREVIEW}/en/`, redirect: 'manual', authorization: undefined },
    ]);
  });
});

describe('preview origin patterns', () => {
  const PATTERN = 'https://*.shop-preview.pages.dev';
  const PAGES_PREVIEW = 'https://f64788e9.shop-preview.pages.dev';
  const pages = { type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' } as const;

  it('[DEPLOY-007] accepts the Cloudflare Pages deployment of the head SHA through a preview pattern', async () => {
    const w = world({ origins: [PATTERN], discovery: [pages], secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(pagesPreview), [PAGES_PREVIEW]: up } });
    const { deployment } = await w.run();
    expect(deployment).toMatchObject({ url: PAGES_PREVIEW, provider: 'cloudflare-pages', sha: SHA_B, source: 'cloudflare-pages-api' });
    expect(w.rejected).toEqual([]);
    // The pattern does not loosen the commit binding: the older deployment in the same response is never fetched.
    expect(w.requestsTo('https://0a2b9c11.shop-preview.pages.dev')).toEqual([]);
  });

  it('[DEPLOY-007, DEPLOY-002] still refuses a pattern-matched preview built from another commit', async () => {
    const stale = structuredClone(pagesPreview);
    stale.result = stale.result.filter((d) => d.deployment_trigger.metadata.commit_hash !== SHA_B);
    const w = world({ origins: [PATTERN], discovery: [pages], secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN }, sites: { [CF]: () => json(stale), 'https://0a2b9c11.shop-preview.pages.dev': up } });
    expect(await rejection(w.run())).toMatchObject({ code: 'preview_not_found_for_sha' });
    expect(w.requestsTo('https://0a2b9c11.shop-preview.pages.dev')).toEqual([]);
  });

  it('[DEPLOY-007] refuses deeper, foreign and look-alike hosts as origin_not_allowed', async () => {
    const refused = [
      'https://a.b.shop.pages.dev',
      'https://shop.pages.dev.evil.example',
      'https://evilshop.pages.dev',
      'https://shop.pages.dev',
      'https://x.shop.pages.dev.',
      'http://x.shop.pages.dev',
      'https://x.shop.pages.dev:8443',
      'https://x.shop.pages.dev@evil.example/',
      'https://*.shop.pages.dev',
      'https://-x.shop.pages.dev',
      'https://x_y.shop.pages.dev',
    ];
    const good = 'https://3f2a1b9c.shop.pages.dev';
    const w = world({ origins: ['https://*.shop.pages.dev'], discovery: [{ type: 'comment', pattern: 'Preview: (\\S.*)$' }], sites: { [good]: up } });
    for (const url of refused) w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${SHA_B}\nPreview: ${url}` });
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${SHA_B}\nPreview: ${good}` });
    const { deployment } = await w.run();
    expect(deployment.url).toBe(good);
    expect(w.rejected.map((r) => [r.candidate.url, r.reason]).sort()).toEqual(refused.map((u) => [u, 'origin_not_allowed']).sort());
    expect(w.requests.every((r) => new URL(r.url).origin === good)).toBe(true);
  });

  it('[DEPLOY-007] follows a redirect to another label of the pattern, and not to a look-alike', async () => {
    const alias = 'https://round-buttons.shop.pages.dev';
    const inside = world({
      origins: ['https://*.shop.pages.dev'],
      discovery: [{ type: 'static', url: 'https://3f2a1b9c.shop.pages.dev' }],
      readiness: { buildIdPath: '/build-id' },
      sites: { 'https://3f2a1b9c.shop.pages.dev': (url) => redirect(alias + url.pathname), [alias]: (url, hit) => (url.pathname === '/build-id' ? text(SHA_B) : up(url, hit)) },
    });
    expect((await inside.run()).deployment).toMatchObject({ url: 'https://3f2a1b9c.shop.pages.dev', sha: SHA_B });

    const outside = world({
      origins: ['https://*.shop.pages.dev'],
      discovery: [{ type: 'static', url: 'https://3f2a1b9c.shop.pages.dev' }],
      readiness: { buildIdPath: '/build-id' },
      sites: { 'https://3f2a1b9c.shop.pages.dev': () => redirect('https://evilshop.pages.dev/'), 'https://evilshop.pages.dev': up },
    });
    expect(await rejection(outside.run())).toMatchObject({ code: 'origin_not_allowed', details: { to: 'https://evilshop.pages.dev' } });
    expect(outside.requestsTo('https://evilshop.pages.dev')).toEqual([]);
  });
});

describe('production discovery', () => {
  const production = (o: WorldOptions = {}) => world({ environment: 'production', discovery: [{ type: 'static', url: PRODUCTION }], sites: { [PRODUCTION]: up }, ...o });

  it('[DEPLOY-004] records an unknown production SHA when neither the provider nor the page reports one', async () => {
    const w = production();
    expect(await w.run()).toEqual({
      deployment: { environment: 'production', url: PRODUCTION, provider: 'static', deploymentId: 'static', sha: null, source: 'config', readyAt: new Date(w.clock.now()).toISOString() },
      baseline: 'unknown',
    });
  });

  it('[DEPLOY-004] learns the production SHA from the build identifier and reports whether it is the PR base', async () => {
    const serving =
      (sha: string): Site =>
      (url, hit) =>
        url.pathname === '/version' ? text(sha) : up(url, hit);
    const same = await production({ readiness: { buildIdPath: '/version' }, sites: { [PRODUCTION]: serving(SHA_A) } }).run();
    expect(same).toMatchObject({ deployment: { sha: SHA_A }, baseline: 'matches_base' });
    // Scenario: production behind base — the production SHA differs from the PR base SHA.
    const behind = await production({ readiness: { buildIdPath: '/version' }, sites: { [PRODUCTION]: serving(SHA_C) } }).run();
    expect(behind).toMatchObject({ deployment: { sha: SHA_C, source: 'config' }, baseline: 'differs_from_base' });
    const unreadable = await production({ readiness: { buildIdPath: '/version' } }).run();
    expect(unreadable).toMatchObject({ deployment: { sha: null }, baseline: 'unknown' });
  });

  it('[DEPLOY-004] records the commit the provider reports for the current production deployment', async () => {
    // The newest production deployment is still building; the one serving traffic was built from another commit than the base.
    const w = production({
      discovery: [{ type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' }],
      secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN },
      sites: { [CF]: () => json(pagesProduction), [PRODUCTION]: up },
    });
    const result = await w.run();
    expect(result).toMatchObject({
      deployment: { url: PRODUCTION, provider: 'cloudflare-pages', deploymentId: '4e7a1b20-6c3d-4b9a-9f1e-2a5b6c7d0004', sha: SHA_C, source: 'cloudflare-pages-api' },
      baseline: 'differs_from_base',
    });
    expect(new URL(w.requests[0]!.url).searchParams.get('env')).toBe('production');

    // A GitHub production deployment of the base SHA is, by definition, the base.
    const gh = production({ discovery: [{ type: 'github-deployments', environment: 'Production' }] });
    gh.deploy(SHA_A, PRODUCTION, 'Production');
    gh.deploy(SHA_B, PREVIEW, 'Preview');
    expect(await gh.run()).toMatchObject({ deployment: { sha: SHA_A, source: 'github-deployment' }, baseline: 'matches_base' });
  });

  it('[DEPLOY-005] rejects production whose page identifier contradicts the provider, and fails fast when nothing is configured to wait for', async () => {
    const w = production({
      discovery: [{ type: 'cloudflare-pages', accountId: 'acc123', project: 'shop' }],
      secrets: { CLOUDFLARE_API_TOKEN: CF_TOKEN },
      readiness: { buildIdPath: '/version' },
      sites: { [CF]: () => json(pagesProduction), [PRODUCTION]: (url, hit) => (url.pathname === '/version' ? text(SHA_A) : up(url, hit)) },
    });
    expect(await rejection(w.run())).toMatchObject({ code: 'deployment_identity_mismatch', details: { expected: SHA_C, actual: SHA_A } });

    const none = production({ discovery: [{ type: 'github-deployments' }] });
    expect(await rejection(none.run())).toMatchObject({ code: 'not_found' });
    expect(none.sleeps).toEqual([]);
  });

  it('[DEPLOY-006] drops a production candidate outside the production allowlist and reports it', async () => {
    const w = production({ discovery: [{ type: 'github-deployments' }, { type: 'static', url: PRODUCTION }] });
    w.deploy(SHA_A, 'https://staging.example.org', 'Production');
    const result = await w.run();
    expect(result.deployment).toMatchObject({ url: PRODUCTION, provider: 'static' });
    expect(w.rejected).toMatchObject([{ candidate: { url: 'https://staging.example.org', sha: SHA_A }, reason: 'origin_not_allowed' }]);
    expect(w.requestsTo('https://staging.example.org')).toEqual([]);
  });
});
