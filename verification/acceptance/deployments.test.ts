/**
 * Deployment discovery through the review engine (DEPLOY-002, DEPLOY-003,
 * DEPLOY-006): a review whose preview cannot be bound to the head SHA, or
 * whose only advertised URL is outside the allowlist, never reaches a
 * browser, and every rejected URL is audited.
 *
 * The engine is the local host (SQLite in memory). GitHub is the in-memory
 * fake, the deployed sites are a recording `fetch`, time is a manual clock
 * and the browser records what it was asked to open without opening it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest } from '@yomorai/core';
import { runReview } from '@yomorai/engine';
import { FakeGitHub } from '@yomorai/github';
import { RepoConfig, type DiscoverySource, type PullRequestInfo } from '@yomorai/schemas';
import { createLocalEngine, type LocalEngine } from '../../packages/adapters-node/src/local.ts';

const REPO = 'acme/shop';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const PREVIOUS_HEAD = 'c'.repeat(40);
const PREVIEW = 'https://preview.example.com';
const PRODUCTION = 'https://app.example.com';

/** The browser is the point of no return: it records every request and refuses to run. */
function recordingBrowser(): BrowserProvider & { calls: ExecutionRequest[] } {
  const calls: ExecutionRequest[] = [];
  return {
    name: 'recording',
    calls,
    async execute(req) {
      calls.push(req);
      throw new Error('browser execution is outside this test');
    },
    async close() {},
  };
}

interface World {
  engine: LocalEngine;
  github: FakeGitHub;
  browser: ReturnType<typeof recordingBrowser>;
  fetched: string[];
  slept(): number;
  reviewId(): string;
  run(): ReturnType<typeof runReview>;
  audit(): Promise<{ action: string; reason: string; subject: string | undefined; outcome: string }[]>;
}

const open: LocalEngine[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((e) => e.close()));
});

async function world(
  previewDiscovery: DiscoverySource[],
  sites: Record<string, (url: URL) => Response> = {},
  readiness: { paths?: string[]; buildIdPath?: string } = {},
  previewOrigins: string[] = [PREVIEW],
): Promise<World> {
  const clock = new ManualClock();
  const config = RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: [PRODUCTION], discovery: [{ type: 'static', url: PRODUCTION }] },
      preview: { origins: previewOrigins, discovery: previewDiscovery, readiness: { paths: ['/'], timeoutSeconds: 120, ...readiness } },
    },
    scenarios: [{ id: 'home', route: '/', steps: [{ action: 'navigate', path: '/' }] }],
    defaultViewports: ['desktop-1440'],
  });
  const browser = recordingBrowser();
  const engine = await createLocalEngine({ repository: REPO, config, configVersion: 'v1', browser, clock, ids: new SequentialIds(), actor: 'local:maintainer' });
  open.push(engine);
  const github = new FakeGitHub().setPullRequest({ repository: REPO, number: 7, headSha: HEAD, baseSha: BASE });
  const fetched: string[] = [];
  let slept = 0;
  let reviewId = '';
  engine.deps.github = github;
  engine.deps.sleep = async (ms) => {
    slept += ms;
    clock.advance(ms);
  };
  engine.deps.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    fetched.push(url.href);
    const site = sites[url.origin];
    if (!site) throw new TypeError('fetch failed');
    return site(url);
  }) as typeof fetch;

  const pr: PullRequestInfo = {
    repository: REPO,
    number: 7,
    title: 'Tweak header',
    body: '',
    labels: [],
    author: 'dev',
    baseRef: 'main',
    baseSha: BASE,
    headSha: HEAD,
    isFork: false,
    isDraft: false,
    files: [],
  };
  const run = () => {
    const c = engine.coordinator;
    const snapshot = { number: 7, headSha: HEAD, baseSha: BASE, baseRef: 'main', author: 'dev', isFork: false, isDraft: false, labels: [], seq: 1 };
    const created = c.requestReview({ pr: snapshot, actor: 'local:maintainer', permission: 'admin', trigger: 'cli' });
    if (!created.ok) throw new Error(created.reason);
    if (c.getReview(created.reviewId)!.state === 'pending_approval') c.approve({ prNumber: 7, sha: HEAD, actor: 'local:maintainer', permission: 'admin', channel: 'cli' });
    const started = c.startExecution(created.reviewId);
    if (!started.ok) throw new Error(started.reason);
    const r = c.getReview(created.reviewId)!;
    reviewId = r.id;
    // No `deployments`: the engine must discover them.
    return runReview(engine.deps, { reviewId: r.id, traceId: r.traceId, target: r.target, pr, config, isFork: false, files: {} });
  };
  const audit = async () => {
    // The discovery stage writes its audit records before it settles (no waiting here).
    return (await engine.store.listAudit({ repository: REPO, limit: 200 })).map((a) => ({ action: a.action, reason: a.reason, subject: a.target.subject, outcome: a.outcome }));
  };
  return { engine, github, browser, fetched, slept: () => slept, reviewId: () => reviewId, run, audit };
}

const page = () => new Response('<!doctype html><title>shop</title>', { status: 200 });

describe('deployment discovery in a review', () => {
  it('[DEPLOY-002] a preview built from the previous head SHA is rejected as stale; discovery waits, then the review fails with preview_not_found_for_sha and no browser runs', async () => {
    const pattern = 'Preview: (https://\\S+)';
    const w = await world([{ type: 'github-deployments' }, { type: 'comment', pattern }], { [PREVIEW]: page, [PRODUCTION]: page });
    // The only previews that exist were built from the previous head SHA.
    const old = w.github.addDeployment(REPO, { sha: PREVIOUS_HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, old.id, 'success', `${PREVIEW}/old`);
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${PREVIOUS_HEAD}\nPreview: ${PREVIEW}/old` });

    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('preview_not_found_for_sha');
    expect(w.browser.calls).toEqual([]);
    // It kept waiting for the head SHA until the readiness timeout (120 s) before giving up.
    expect(w.slept()).toBeGreaterThanOrEqual(120_000);
    // The stale preview was never treated as a candidate to probe.
    expect(w.fetched.filter((u) => u.startsWith(PREVIEW))).toEqual([]);
    const rejected = (await w.audit()).filter((a) => a.action === 'deployment_url_rejected');
    expect(rejected).toContainEqual({ action: 'deployment_url_rejected', reason: 'stale_sha', subject: `${PREVIEW}/old`, outcome: 'denied' });
  });

  it('[DEPLOY-001, DEPLOY-002] once the head SHA is deployed the preview is accepted and is the URL the browser opens', async () => {
    const w = await world([{ type: 'github-deployments' }], { [PREVIEW]: page, [PRODUCTION]: page });
    const d = w.github.addDeployment(REPO, { sha: HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, d.id, 'success', `${PREVIEW}/pr-7`);
    await w.run();
    const stored = await w.engine.store.listDeployments(w.reviewId());
    expect(stored.find((x) => x.environment === 'preview')).toMatchObject({
      url: `${PREVIEW}/pr-7`,
      sha: HEAD,
      provider: 'github-deployments',
      source: 'github-deployment',
      deploymentId: String(d.id),
    });
    expect(w.browser.calls.length).toBeGreaterThan(0);
    const previews = w.browser.calls.filter((c) => c.environment === 'preview');
    expect(previews.length).toBeGreaterThan(0);
    for (const c of previews) expect(c.baseUrl).toBe(`${PREVIEW}/pr-7`);
  });

  it('[DEPLOY-003] with no provider preview and none configured, the review fails with preview_not_found_for_sha, no URL is fetched or built, and no browser runs', async () => {
    const w = await world([{ type: 'github-deployments' }], { [PREVIEW]: page, [PRODUCTION]: page });
    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('preview_not_found_for_sha');
    expect(w.browser.calls).toEqual([]);
    // Nothing was guessed: the preview origin was never contacted.
    expect(w.fetched.filter((u) => u.startsWith(PREVIEW))).toEqual([]);
  });

  it('[DEPLOY-003] the URL used for execution is the provider URL verbatim, recorded with its source', async () => {
    const w = await world([{ type: 'github-deployments' }], { [PREVIEW]: page, [PRODUCTION]: page });
    const url = `${PREVIEW}/deploys/0f3a?x=1`;
    const d = w.github.addDeployment(REPO, { sha: HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, d.id, 'success', url);
    await w.run();
    const previews = w.browser.calls.filter((c) => c.environment === 'preview');
    expect(previews.length).toBeGreaterThan(0);
    for (const c of previews) expect(c.baseUrl).toBe(url);
    // Recorded with where it came from; production comes from explicit configuration.
    const stored = await w.engine.store.listDeployments(w.reviewId());
    expect(stored.find((x) => x.environment === 'preview')).toMatchObject({ url, source: 'github-deployment', deploymentId: String(d.id) });
    expect(stored.find((x) => x.environment === 'production')).toMatchObject({ url: PRODUCTION, source: 'config' });
    const prod = w.browser.calls.filter((c) => c.environment === 'production');
    for (const c of prod) expect(c.baseUrl).toBe(PRODUCTION);
  });

  it('[DEPLOY-006] a bot comment advertising a preview outside the allowlist is ignored, never fetched, and the rejection is audited', async () => {
    const pattern = 'Preview: (https://\\S+)';
    const w = await world([{ type: 'comment', pattern }], { [PREVIEW]: page, [PRODUCTION]: page, 'https://preview.evil.example.net': page });
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${HEAD}\nPreview: https://preview.evil.example.net/pr-7` });
    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('preview_not_found_for_sha');
    expect(w.browser.calls).toEqual([]);
    expect(w.fetched.some((u) => u.includes('evil.example.net'))).toBe(false);
    const rejected = (await w.audit()).filter((a) => a.action === 'deployment_url_rejected');
    expect(rejected).toContainEqual({ action: 'deployment_url_rejected', reason: 'origin_not_allowed', subject: 'https://preview.evil.example.net/pr-7', outcome: 'denied' });
  });

  it('[DEPLOY-006] an allowlisted comment URL is used, while a look-alike origin in another comment is rejected and audited', async () => {
    const pattern = 'Preview: (https://\\S+)';
    const w = await world([{ type: 'comment', pattern }], { [PREVIEW]: page, [PRODUCTION]: page });
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${HEAD}\nPreview: https://preview.example.com.evil.example.net/` });
    w.github.addComment(REPO, 7, { author: 'deploy-bot[bot]', authorIsBot: true, body: `Built ${HEAD}\nPreview: ${PREVIEW}/pr-7` });
    await w.run();
    const previews = w.browser.calls.filter((c) => c.environment === 'preview');
    expect(previews.length).toBeGreaterThan(0);
    for (const c of previews) expect(c.baseUrl).toBe(`${PREVIEW}/pr-7`);
    const rejected = (await w.audit()).filter((a) => a.action === 'deployment_url_rejected');
    expect(rejected.map((r) => [r.reason, r.subject])).toContainEqual(['origin_not_allowed', 'https://preview.example.com.evil.example.net/']);
  });

  it('[DEPLOY-007] a preview found through a pattern is opened with its own exact origin as the allowlist, never the pattern', async () => {
    const pages = 'https://3f2a1b9c.shop.pages.dev';
    const w = await world([{ type: 'github-deployments' }], { [pages]: page, [PRODUCTION]: page }, {}, ['https://*.shop.pages.dev']);
    const d = w.github.addDeployment(REPO, { sha: HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, d.id, 'success', pages);
    await w.run();
    const previews = w.browser.calls.filter((c) => c.environment === 'preview');
    expect(previews.length).toBeGreaterThan(0);
    for (const c of previews) expect(c.allowedOrigins).toEqual([pages]);
    // Production keeps its exact list.
    for (const c of w.browser.calls.filter((x) => x.environment === 'production')) expect(c.allowedOrigins).toEqual([PRODUCTION]);
    expect(w.browser.calls.flatMap((c) => c.allowedOrigins).some((o) => o.includes('*'))).toBe(false);
  });

  it('[DEPLOY-008] a static preview without a build identifier path fails the review at once as a configuration error naming the fix', async () => {
    const w = await world([{ type: 'static', url: PREVIEW }], { [PREVIEW]: page, [PRODUCTION]: page });
    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('invalid_config');
    expect(outcome.reason).toContain('readiness.buildIdPath');
    // No waiting for the readiness deadline, nothing fetched, no browser.
    expect(w.slept()).toBe(0);
    expect(w.fetched).toEqual([]);
    expect(w.browser.calls).toEqual([]);
  });

  it('[DEPLOY-005] a preview whose served build identifier is not the head SHA fails with deployment_identity_mismatch before any browser runs', async () => {
    const buildId = (sha: string) => (url: URL) => (url.pathname === '/build-id' ? new Response(JSON.stringify({ sha }), { status: 200 }) : page());
    const w = await world([{ type: 'github-deployments' }], { [PREVIEW]: buildId(PREVIOUS_HEAD), [PRODUCTION]: page }, { buildIdPath: '/build-id' });
    const d = w.github.addDeployment(REPO, { sha: HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, d.id, 'success', PREVIEW);
    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('deployment_identity_mismatch');
    expect(w.browser.calls).toEqual([]);
    expect(w.fetched).toContain(`${PREVIEW}/build-id`);
  });

  it('[DEPLOY-005] readiness paths must answer 2xx within the timeout; a preview that keeps failing ends in deployment_not_ready and no browser runs', async () => {
    const w = await world([{ type: 'github-deployments' }], { [PREVIEW]: () => new Response('starting', { status: 503 }), [PRODUCTION]: page }, { paths: ['/', '/health'] });
    const d = w.github.addDeployment(REPO, { sha: HEAD, environment: 'Preview' });
    w.github.addDeploymentStatus(REPO, d.id, 'success', PREVIEW);
    const outcome = await w.run();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('deployment_not_ready');
    expect(w.browser.calls).toEqual([]);
    expect(w.slept()).toBeGreaterThanOrEqual(120_000);
  });
});
