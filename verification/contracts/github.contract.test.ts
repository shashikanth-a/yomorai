/**
 * Contract tests for the GitHub client, App authentication, webhook intake and
 * the App manifest. Responses are recorded-shape fixtures served by a fake
 * `fetch`; nothing here touches the network.
 */
import { describe, expect, it } from 'vitest';
import { ManualClock } from '@yomorai/core';
import { CHECK_OUTPUT_MAX, COMMENT_BODY_MAX, FakeGitHub, appManifest, base64UrlEncode, createAppAuth, createGitHubClient, parseCommand, parseWebhook, receiveWebhook } from '@yomorai/github';
import { YomoraiError } from '@yomorai/schemas';
import { escapeMarkdown, signWebhookBody } from '@yomorai/security';
import checkRun from './fixtures/github/check-run.json';
import permission from './fixtures/github/collaborator-permission.json';
import contentsFile from './fixtures/github/contents-file.json';
import deploymentStatuses from './fixtures/github/deployment-statuses.json';
import deployments from './fixtures/github/deployments.json';
import secondaryRateLimit from './fixtures/github/error-secondary-rate-limit.json';
import gitTree from './fixtures/github/git-tree.json';
import installationToken from './fixtures/github/installation-token.json';
import commentCreated from './fixtures/github/issue-comment-created.json';
import issueComments from './fixtures/github/issue-comments.json';
import filesPage1 from './fixtures/github/pull-files-page1.json';
import filesPage2 from './fixtures/github/pull-files-page2.json';
import pullRequest from './fixtures/github/pull-request.json';
import repository from './fixtures/github/repository.json';
import hookCheckRun from './fixtures/github/webhook-check-run-requested-action.json';
import hookCheckRunRerequested from './fixtures/github/webhook-check-run-rerequested.json';
import hookCheckSuiteRerequested from './fixtures/github/webhook-check-suite-rerequested.json';
import hookDeploymentStatus from './fixtures/github/webhook-deployment-status.json';
import hookInstallation from './fixtures/github/webhook-installation-created.json';
import hookComment from './fixtures/github/webhook-issue-comment-created.json';
import hookPullRequest from './fixtures/github/webhook-pull-request-opened.json';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const API = 'https://api.github.com';
const REPO = 'acme/shop';

/* ------------------------------------------------------------- fake fetch */

interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}
type Handler = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const notFound = (): Response => json({ message: 'Not Found', documentation_url: 'https://docs.github.com/rest' }, 404);

/** Routes are `"METHOD /path"` (query ignored) or a predicate; the last registered match wins. */
function fakeGitHub() {
  const calls: Call[] = [];
  const routes: { test: (c: Call) => boolean; handler: Handler }[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const call: Call = {
      method: init?.method ?? 'GET',
      url,
      path: u.pathname,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    if (u.origin !== API) throw new Error(`unexpected origin ${u.origin}`);
    const route = [...routes].reverse().find((r) => r.test(call));
    return route ? route.handler(call) : notFound();
  }) as typeof fetch;
  return {
    calls,
    fetch: fetchImpl,
    on(spec: string, handler: Handler | object) {
      const [method, path] = spec.split(' ') as [string, string];
      routes.push({ test: (c) => c.method === method && c.path === path, handler: typeof handler === 'function' ? (handler as Handler) : () => json(handler) });
    },
    count: (method: string, path?: string | RegExp) => calls.filter((c) => c.method === method && (path === undefined || (typeof path === 'string' ? c.path === path : path.test(c.path)))).length,
  };
}

const staticAuth = { getToken: async () => 'ghs_test_token' };
const client = (gh: ReturnType<typeof fakeGitHub>) => createGitHubClient({ auth: staticAuth, fetch: gh.fetch, app: { slug: 'yomorai' } });

async function rejection(p: Promise<unknown>): Promise<YomoraiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(YomoraiError);
    return e as YomoraiError;
  }
  throw new Error('expected a rejection');
}

/* ------------------------------------------------------------- key helpers */

const toPem = (label: string, der: Uint8Array): string => {
  let bin = '';
  for (const b of der) bin += String.fromCharCode(b);
  return `-----BEGIN ${label}-----\n${btoa(bin).replace(/(.{64})/g, '$1\n')}\n-----END ${label}-----\n`;
};

/** Read one DER element header at `at`: returns the content offset and length. */
function derHeader(bytes: Uint8Array, at: number): { start: number; length: number } {
  const first = bytes[at + 1]!;
  if (first < 0x80) return { start: at + 2, length: first };
  let length = 0;
  for (let i = 0; i < (first & 0x7f); i++) length = length * 256 + bytes[at + 2 + i]!;
  return { start: at + 2 + (first & 0x7f), length };
}

/** PrivateKeyInfo ::= SEQUENCE { version, algorithm, OCTET STRING privateKey } -> the inner PKCS#1 key. */
function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
  const outer = derHeader(pkcs8, 0);
  const version = derHeader(pkcs8, outer.start);
  const algorithm = derHeader(pkcs8, version.start + version.length);
  const key = derHeader(pkcs8, algorithm.start + algorithm.length);
  return pkcs8.slice(key.start, key.start + key.length);
}

async function generateKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return { publicKey: pair.publicKey, pkcs8Pem: toPem('PRIVATE KEY', pkcs8), pkcs1Pem: toPem('RSA PRIVATE KEY', pkcs8ToPkcs1(pkcs8)) };
}

const fromBase64Url = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/* ------------------------------------------------------------------- tests */

describe('GitHub App authentication', () => {
  it('[GH-003] signs an RS256 JWT that verifies with the matching public key, from PKCS#8 and PKCS#1 PEM', async () => {
    const keys = await generateKeys();
    const clock = new ManualClock();
    for (const privateKeyPem of [keys.pkcs8Pem, keys.pkcs1Pem]) {
      const auth = createAppAuth({ appId: 4002, privateKeyPem, installationId: 61000001, fetch: fakeGitHub().fetch, clock });
      const jwt = await auth.createJwt();
      const [header, payload, signature] = jwt.split('.') as [string, string, string];
      expect(JSON.parse(new TextDecoder().decode(fromBase64Url(header)))).toEqual({ alg: 'RS256', typ: 'JWT' });
      const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as { iat: number; exp: number; iss: string };
      const nowSec = Math.floor(clock.now() / 1000);
      expect(claims.iss).toBe('4002');
      expect(claims.iat).toBeLessThanOrEqual(nowSec);
      expect(claims.exp - nowSec).toBeGreaterThan(0);
      expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
      const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', keys.publicKey, fromBase64Url(signature), new TextEncoder().encode(`${header}.${payload}`));
      expect(ok).toBe(true);
      expect(base64UrlEncode(fromBase64Url(signature))).toBe(signature);
    }
  });

  it('[GH-003] exchanges the JWT for an installation token, reuses it from the cache and refreshes it before expiry', async () => {
    const keys = await generateKeys();
    const clock = new ManualClock(Date.parse('2026-11-30T10:00:00Z'));
    const gh = fakeGitHub();
    let issued = 0;
    gh.on('POST /app/installations/61000001/access_tokens', () => {
      issued++;
      return json({ ...installationToken, token: `ghs_token_${issued}`, expires_at: new Date(clock.now() + 3_600_000).toISOString() }, 201);
    });
    const auth = createAppAuth({ appId: '4002', privateKeyPem: keys.pkcs1Pem, installationId: '61000001', fetch: gh.fetch, clock });

    expect(await Promise.all([auth.getToken(), auth.getToken()])).toEqual(['ghs_token_1', 'ghs_token_1']);
    clock.advance(50 * 60_000);
    expect(await auth.getToken()).toBe('ghs_token_1');
    expect(issued).toBe(1);
    expect(gh.calls[0]!.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(gh.calls[0]!.headers['x-github-api-version']).toBe('2022-11-28');

    clock.advance(6 * 60_000); // 56 minutes in: inside the five-minute refresh window
    expect(await auth.getToken()).toBe('ghs_token_2');
    auth.invalidate();
    expect(await auth.getToken()).toBe('ghs_token_3');
  });

  it('[GH-003] never puts the private key or a token into an error', async () => {
    const keys = await generateKeys();
    const clock = new ManualClock();
    const gh = fakeGitHub();
    gh.on('POST /app/installations/1/access_tokens', () => json({ message: 'Bad credentials' }, 401));
    const denied = await rejection(createAppAuth({ appId: 1, privateKeyPem: keys.pkcs8Pem, installationId: 1, fetch: gh.fetch, clock }).getToken());
    expect(denied.code).toBe('not_authorized');
    const jwt = gh.calls[0]!.headers.authorization!.slice('Bearer '.length);
    expect(JSON.stringify(denied) + denied.message).not.toContain(jwt);

    const garbage = '-----BEGIN RSA PRIVATE KEY-----\nc2VjcmV0LWtleS1tYXRlcmlhbA==\n-----END RSA PRIVATE KEY-----';
    const bad = await rejection(createAppAuth({ appId: 1, privateKeyPem: garbage, installationId: 1, fetch: gh.fetch, clock }).getToken());
    expect(bad.code).toBe('invalid_config');
    expect(bad.message + JSON.stringify(bad) + String(bad.cause ?? '')).not.toContain('c2VjcmV0');

    const down = createAppAuth({
      appId: 1,
      privateKeyPem: keys.pkcs8Pem,
      installationId: 1,
      clock,
      fetch: (async () => {
        throw new TypeError('socket hang up');
      }) as typeof fetch,
    });
    expect(await rejection(down.getToken())).toMatchObject({ code: 'provider_unavailable', retryable: true });
  });
});

describe('GitHub REST client', () => {
  it('[LIFE-010] reads a pull request with every changed file across pages', async () => {
    const gh = fakeGitHub();
    gh.on('GET /repos/acme/shop/pulls/7', pullRequest);
    gh.on('GET /repos/acme/shop/pulls/7/files', (c) =>
      new URL(c.url).searchParams.get('page') === '2'
        ? json(filesPage2)
        : json(filesPage1, 200, { link: `<${API}/repos/acme/shop/pulls/7/files?per_page=100&page=2>; rel="next", <${API}/repos/acme/shop/pulls/7/files?per_page=100&page=2>; rel="last"` }),
    );
    const pr = await client(gh).getPullRequest(REPO, 7);

    expect(pr).toMatchObject({
      repository: REPO,
      number: 7,
      title: 'Round the primary button',
      author: 'dev-ada',
      baseRef: 'main',
      baseSha: SHA_A,
      headSha: SHA_B,
      isFork: false,
      isDraft: false,
      labels: ['frontend', 'needs-review'],
      open: true,
      updatedAtMs: Date.parse('2026-11-30T09:30:00Z'),
    });
    expect(pr.files.map((f) => [f.path, f.status])).toEqual([
      ['apps/web/src/components/Button.tsx', 'modified'],
      ['apps/web/src/routes/checkout.tsx', 'renamed'],
      ['apps/web/public/logo.png', 'added'],
      ['docs/old.md', 'removed'],
    ]);
    expect(pr.files[1]!.previousPath).toBe('apps/web/src/routes/pay.tsx');
    expect(pr.files[0]!.patch).toContain('borderRadius: 8');
    expect(gh.count('GET', '/repos/acme/shop/pulls/7/files')).toBe(2);
    const first = gh.calls[0]!;
    expect(first.headers).toMatchObject({ authorization: 'Bearer ghs_test_token', 'x-github-api-version': '2022-11-28', accept: 'application/vnd.github+json' });
  });

  it('[CLASS-023] reads one page of commit messages beside the pull request, clipped, and reads none when GitHub cannot list them', async () => {
    const gh = fakeGitHub();
    gh.on('GET /repos/acme/shop/pulls/7', pullRequest);
    gh.on('GET /repos/acme/shop/pulls/7/files', filesPage2);
    let listing = true;
    gh.on('GET /repos/acme/shop/pulls/7/commits', () =>
      listing ? json([{ commit: { message: 'Make the pay button teal' } }, { commit: { message: 'x'.repeat(3000) } }]) : json({ message: 'Server Error' }, 500),
    );
    const pr = await client(gh).getPullRequest(REPO, 7);
    expect(pr.commitMessages).toEqual(['Make the pay button teal', 'x'.repeat(2000)]);
    expect(gh.count('GET', '/repos/acme/shop/pulls/7/commits')).toBe(1);
    listing = false;
    const without = await client(gh).getPullRequest(REPO, 7);
    expect(without.commitMessages).toBeUndefined();
    expect(without.title).toBe('Round the primary button');
  });

  it('[LIFE-010] detects a pull request from a fork, and treats a deleted head repository as a fork', async () => {
    const gh = fakeGitHub();
    gh.on('GET /repos/acme/shop/pulls/7/files', []);
    const fork = structuredClone(pullRequest);
    fork.head.repo = { ...fork.head.repo, id: 9100, full_name: 'mallory/shop', fork: true };
    gh.on('GET /repos/acme/shop/pulls/7', fork);
    expect((await client(gh).getPullRequest(REPO, 7)).isFork).toBe(true);
    gh.on('GET /repos/acme/shop/pulls/7', { ...pullRequest, head: { ...pullRequest.head, repo: null } });
    expect((await client(gh).getPullRequest(REPO, 7)).isFork).toBe(true);
  });

  it('[GH-003] maps rate limits, server errors and network failures to retryable provider_unavailable, and 401/403/404 to stable codes', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop', () => json(secondaryRateLimit, 403, { 'retry-after': '60' }));
    const secondary = await rejection(c.getRepository(REPO));
    expect(secondary).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(secondary.details).toMatchObject({ status: 403, retryAfterSeconds: 60 });

    gh.on('GET /repos/acme/shop', () => json({ message: 'API rate limit exceeded for installation ID 61000001.' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795000000' }));
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'provider_unavailable', retryable: true });
    gh.on('GET /repos/acme/shop', () => json({ message: 'Too Many Requests' }, 429));
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'provider_unavailable', retryable: true });
    gh.on('GET /repos/acme/shop', () => new Response('<html>Bad Gateway</html>', { status: 502 }));
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'provider_unavailable', retryable: true });

    gh.on('GET /repos/acme/shop', () => json({ message: 'Resource not accessible by integration' }, 403));
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'not_authorized', retryable: false });
    gh.on('GET /repos/acme/shop', () => json({ message: 'Bad credentials' }, 401));
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'not_authorized', retryable: false });
    gh.on('GET /repos/acme/shop', notFound);
    expect(await rejection(c.getRepository(REPO))).toMatchObject({ code: 'not_found', retryable: false });

    const offline = createGitHubClient({
      auth: staticAuth,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    const net = await rejection(offline.getRepository(REPO));
    expect(net).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(net.message + JSON.stringify(net)).not.toContain('ghs_test_token');
    expect(await rejection(c.getRepository('acme/../../user'))).toMatchObject({ code: 'invalid_input' });
  });

  it('[AUTHZ-004] reports the real repository role and never rounds it up', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop/collaborators/maint-grace/permission', permission);
    gh.on('GET /repos/acme/shop/collaborators/triager/permission', { ...permission, permission: 'read', role_name: 'triage' });
    gh.on('GET /repos/acme/shop/collaborators/custom/permission', { ...permission, permission: 'write', role_name: 'release-manager' });
    gh.on('GET /repos/acme/shop/collaborators/legacy/permission', { permission: 'admin' });
    gh.on('GET /repos/acme/shop/collaborators/odd/permission', { permission: 'superuser', role_name: 'owner' });
    gh.on('GET /repos/acme/shop', repository);

    // GitHub's legacy field says "write" for a maintainer; role_name carries the truth.
    expect(await c.getPermission(REPO, 'maint-grace')).toBe('maintain');
    // Scenario: approval by insufficient permission — a triage user is seen as triage, below any allowed minimum.
    expect(await c.getPermission(REPO, 'triager')).toBe('triage');
    expect(await c.getPermission(REPO, 'custom')).toBe('write');
    expect(await c.getPermission(REPO, 'legacy')).toBe('admin');
    expect(await c.getPermission(REPO, 'odd')).toBe('none');
    expect(await c.getPermission(REPO, 'stranger')).toBe('none');
    expect(await c.getRepository(REPO)).toEqual({ defaultBranch: 'main', isOrgRepo: true, private: false, homepage: null });
  });

  it('[GH-003] reads file content and the recursive tree, and refuses a truncated tree', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop/contents/.github/yomorai.yml', contentsFile);
    gh.on(`GET /repos/acme/shop/git/trees/${SHA_B}`, gitTree);
    gh.on('GET /repos/acme/shop/contents/apps', [{ type: 'dir', name: 'web', path: 'apps/web' }]);

    expect(await c.getFile(REPO, '.github/yomorai.yml', SHA_B)).toBe('version: 1\n# café — non-ASCII survives\ntriggers: {}\n');
    expect(new URL(gh.calls[0]!.url).searchParams.get('ref')).toBe(SHA_B);
    expect(await c.getFile(REPO, 'missing.txt', SHA_B)).toBeNull();
    expect(await c.getFile(REPO, 'apps', SHA_B)).toBeNull();
    expect(await c.listFiles(REPO, SHA_B)).toEqual(['.github/yomorai.yml', 'apps/web/src/components/Button.tsx', 'apps/web/src/routes/checkout.tsx']);

    gh.on(`GET /repos/acme/shop/git/trees/${SHA_B}`, { ...gitTree, truncated: true });
    const truncated = await rejection(c.listFiles(REPO, SHA_B));
    expect(truncated.retryable).toBe(false);
    expect(truncated.details).toMatchObject({ reason: 'tree_truncated' });
  });

  it('[DEPLOY-001] lists the deployments of a commit with their statuses and the PR comments', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop/deployments', deployments);
    gh.on('GET /repos/acme/shop/deployments/880002/statuses', deploymentStatuses);
    gh.on('GET /repos/acme/shop/issues/7/comments', issueComments);

    expect(await c.listDeployments(REPO, SHA_B)).toEqual([
      {
        id: 880002,
        sha: SHA_B,
        environment: 'Preview',
        createdAt: '2026-11-30T09:31:00Z',
        statuses: [
          { state: 'success', environmentUrl: 'https://preview.example.com', createdAt: '2026-11-30T09:33:00Z' },
          { state: 'in_progress', environmentUrl: null, createdAt: '2026-11-30T09:31:30Z' },
        ],
      },
    ]);
    expect(new URL(gh.calls[0]!.url).searchParams.get('sha')).toBe(SHA_B);
    const comments = await c.listComments(REPO, 7);
    expect(comments.map((x) => [x.id, x.author, x.authorIsBot])).toEqual([
      [700001, 'dev-ada', false],
      [700002, 'cloudflare-workers-and-pages[bot]', true],
    ]);
  });

  it('[DEPLOYOPS-011] reads the newest deployments of any commit with only their latest status, and the homepage', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop/deployments', deployments);
    gh.on('GET /repos/acme/shop/deployments/880002/statuses', deploymentStatuses);
    gh.on('GET /repos/acme/shop', { ...repository, homepage: 'https://shop.example.com' });
    expect(await c.listRecentDeployments(REPO, 5)).toEqual([
      {
        id: 880002,
        sha: SHA_B,
        environment: 'Preview',
        createdAt: '2026-11-30T09:31:00Z',
        statuses: [{ state: 'success', environmentUrl: 'https://preview.example.com', createdAt: '2026-11-30T09:33:00Z' }],
      },
    ]);
    const list = new URL(gh.calls[0]!.url);
    expect(list.searchParams.get('sha')).toBeNull();
    expect(list.searchParams.get('per_page')).toBe('5');
    expect(new URL(gh.calls[1]!.url).searchParams.get('per_page')).toBe('1');
    expect((await c.getRepository(REPO)).homepage).toBe('https://shop.example.com');
    // Without statuses: one request; a status is then read for one deployment at a time.
    const before = gh.calls.length;
    expect((await c.listRecentDeployments(REPO, 5, { statuses: false })).map((d) => [d.id, d.statuses])).toEqual([[880002, []]]);
    expect(gh.calls.length).toBe(before + 1);
    expect(await c.latestDeploymentStatus(REPO, 880002)).toEqual({ state: 'success', environmentUrl: 'https://preview.example.com', createdAt: '2026-11-30T09:33:00Z' });
    expect(gh.calls.length).toBe(before + 2);
    expect(new URL(gh.calls.at(-1)!.url).searchParams.get('per_page')).toBe('1');
  });

  it('[GH-001] creates the check run, then updates the same one for the same external id', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    const existing: unknown[] = [];
    gh.on(`GET /repos/acme/shop/commits/${SHA_B}/check-runs`, () => json({ total_count: existing.length, check_runs: existing }));
    gh.on('POST /repos/acme/shop/check-runs', (call) => {
      const created = { ...checkRun, ...(call.body as object) };
      existing.push(created);
      return json(created, 201);
    });
    gh.on('PATCH /repos/acme/shop/check-runs/4400001', (call) => json({ ...checkRun, ...(call.body as object) }));
    const input = {
      repository: REPO,
      headSha: SHA_B,
      name: 'Yomorai',
      externalId: 'rev_1',
      detailsUrl: 'https://yomorai.example.com/reviews/rev_1',
      title: 'Review queued',
      summary: 'Waiting for the preview deployment.',
    };

    expect(await c.upsertCheckRun({ ...input, status: 'queued' })).toBe(4400001);
    expect(await c.upsertCheckRun({ ...input, status: 'in_progress', title: 'Review running' })).toBe(4400001);
    // Scenario: confirmed regression — the check concludes `failure` with a summary linking to the dashboard.
    const summary = '1 high-severity confirmed regression. [Open the review](https://yomorai.example.com/reviews/rev_1)';
    expect(await c.upsertCheckRun({ ...input, status: 'completed', conclusion: 'failure', title: '1 regression', summary })).toBe(4400001);

    expect(gh.count('POST', '/repos/acme/shop/check-runs')).toBe(1);
    expect(gh.count('PATCH', '/repos/acme/shop/check-runs/4400001')).toBe(2);
    const created = gh.calls.find((x) => x.method === 'POST')!.body as Record<string, unknown>;
    expect(created).toMatchObject({ name: 'Yomorai', head_sha: SHA_B, status: 'queued', external_id: 'rev_1', details_url: input.detailsUrl });
    const lookup = new URL(gh.calls[0]!.url).searchParams;
    expect(lookup.get('check_name')).toBe('Yomorai');
    const last = gh.calls.filter((x) => x.method === 'PATCH').at(-1)!.body as { status: string; conclusion: string; output: { summary: string }; head_sha?: string };
    expect(last).toMatchObject({ status: 'completed', conclusion: 'failure' });
    expect(last.output.summary).toContain('https://yomorai.example.com/reviews/rev_1');
    expect(last.head_sha).toBeUndefined();

    // A different external id on the same commit is a different check run.
    await c.upsertCheckRun({ ...input, externalId: 'rev_2', status: 'queued' });
    expect(gh.count('POST', '/repos/acme/shop/check-runs')).toBe(2);
  });

  it('[GH-001] truncates output to the documented limits with a visible marker and sends at most three actions', async () => {
    const gh = fakeGitHub();
    gh.on(`GET /repos/acme/shop/commits/${SHA_B}/check-runs`, { total_count: 0, check_runs: [] });
    gh.on('POST /repos/acme/shop/check-runs', checkRun);
    const action = (n: number) => ({ label: `Approve this commit now ${n}`, description: 'Approve the review of this exact commit SHA', identifier: `approve-${n}` });
    await client(gh).upsertCheckRun({
      repository: REPO,
      headSha: SHA_B,
      name: 'Yomorai',
      externalId: 'rev_1',
      status: 'completed',
      conclusion: 'action_required',
      title: 'Approval needed',
      summary: 'x'.repeat(CHECK_OUTPUT_MAX + 500),
      text: '```\n' + 'y'.repeat(CHECK_OUTPUT_MAX + 500),
      actions: [action(1), action(2), action(3), action(4)],
    });
    const sent = gh.calls.find((x) => x.method === 'POST')!.body as { output: { summary: string; text: string }; actions: { label: string; description: string; identifier: string }[] };
    expect(sent.output.summary.length).toBeLessThanOrEqual(CHECK_OUTPUT_MAX);
    expect(sent.output.summary.endsWith('…truncated')).toBe(true);
    expect(sent.output.text.length).toBeLessThanOrEqual(CHECK_OUTPUT_MAX);
    expect(sent.output.text).toMatch(/\n```\n\n…truncated$/);
    expect(sent.actions.map((a) => a.identifier)).toEqual(['approve-1', 'approve-2', 'approve-3']);
    expect(sent.actions.every((a) => a.label.length <= 20 && a.description.length <= 40)).toBe(true);

    const c = client(gh);
    const base = { repository: REPO, headSha: SHA_B, name: 'Yomorai', externalId: 'rev_1', title: 't', summary: 's' };
    expect(await rejection(c.upsertCheckRun({ ...base, status: 'completed' }))).toMatchObject({ code: 'invalid_input' });
    expect(await rejection(c.upsertCheckRun({ ...base, status: 'queued', actions: [{ label: 'a', description: 'b', identifier: 'x'.repeat(21) }] }))).toMatchObject({ code: 'invalid_input' });
  });

  it('[GH-002] creates the consolidated comment once and edits it in place for the next review', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    const stored: { id: number; body: string; user: unknown; performed_via_github_app: unknown }[] = structuredClone(issueComments);
    gh.on('GET /repos/acme/shop/issues/7/comments', () => json(stored));
    gh.on('POST /repos/acme/shop/issues/7/comments', (call) => {
      const created = { ...commentCreated, body: (call.body as { body: string }).body };
      stored.push(created);
      return json(created, 201);
    });
    gh.on('PATCH /repos/acme/shop/issues/comments/700010', (call) => {
      stored.find((x) => x.id === 700010)!.body = (call.body as { body: string }).body;
      return json(commentCreated);
    });

    expect(await c.upsertComment(REPO, 7, 'review', `Reviewed \`${SHA_A.slice(0, 7)}\`: no findings.`)).toBe(700010);
    // Scenario: second review updates comment — edited, not duplicated, and names the new SHA.
    expect(await c.upsertComment(REPO, 7, 'review', `Reviewed \`${SHA_B.slice(0, 7)}\`: 1 finding.`)).toBe(700010);

    expect(gh.count('POST', '/repos/acme/shop/issues/7/comments')).toBe(1);
    expect(gh.count('PATCH', /\/issues\/comments\//)).toBe(1);
    // The contributor's comment that quotes the marker (700001) was never touched.
    expect(gh.count('PATCH', '/repos/acme/shop/issues/comments/700001')).toBe(0);
    const ours = stored.filter((x) => x.body.includes('<!-- yomorai:review -->') && (x.user as { type: string }).type === 'Bot');
    expect(ours).toHaveLength(1);
    expect(ours[0]!.body).toContain(SHA_B.slice(0, 7));
    expect(ours[0]!.body.endsWith('<!-- yomorai:review -->')).toBe(true);
    expect(await rejection(c.upsertComment(REPO, 7, 'x --> <script>', 'body'))).toMatchObject({ code: 'invalid_input' });
  });

  it('[GH-002] truncates an over-long comment without losing the marker or leaving a code block open', async () => {
    const gh = fakeGitHub();
    gh.on('GET /repos/acme/shop/issues/7/comments', []);
    gh.on('POST /repos/acme/shop/issues/7/comments', commentCreated);
    await client(gh).upsertComment(REPO, 7, 'review', '# Findings\n\n```json\n' + '{"k": "v"}\n'.repeat(8000));
    const body = (gh.calls.find((x) => x.method === 'POST')!.body as { body: string }).body;
    expect(body.length).toBeLessThanOrEqual(COMMENT_BODY_MAX);
    expect(body).toMatch(/\n```\n\n…truncated\n\n<!-- yomorai:review -->$/);
  });

  it('[GH-003] publishes untrusted page text as inert escaped text with no mention', async () => {
    const gh = fakeGitHub();
    gh.on('GET /repos/acme/shop/issues/7/comments', []);
    gh.on('POST /repos/acme/shop/issues/7/comments', commentCreated);
    const pageTitle = '@org/team <img src=x onerror=alert(1)>';
    await client(gh).upsertComment(REPO, 7, 'review', `Page title: ${escapeMarkdown(pageTitle)}`);
    const body = (gh.calls.find((x) => x.method === 'POST')!.body as { body: string }).body;
    expect(body).not.toContain('<img');
    expect(body).not.toContain('@org/team');
    expect(body).toContain('&lt;img');
    // The only HTML in the body is the marker the client appended itself.
    expect(body.match(/<[^>]*>/g)).toEqual(['<!-- yomorai:review -->']);
  });

  it('[TESTGEN-004] opens a pull request by adding files on a new branch and never updates an existing ref', async () => {
    const gh = fakeGitHub();
    const c = client(gh);
    gh.on('GET /repos/acme/shop/git/ref/heads/main', { ref: 'refs/heads/main', object: { type: 'commit', sha: SHA_A } });
    gh.on(`GET /repos/acme/shop/git/commits/${SHA_A}`, { sha: SHA_A, tree: { sha: '8'.repeat(40) } });
    let blobs = 0;
    gh.on('POST /repos/acme/shop/git/blobs', () => json({ sha: String(++blobs).repeat(40) }, 201));
    gh.on('POST /repos/acme/shop/git/trees', () => json({ sha: '9'.repeat(40) }, 201));
    gh.on('POST /repos/acme/shop/git/commits', () => json({ sha: SHA_C }, 201));
    gh.on('POST /repos/acme/shop/git/refs', () => json({ ref: 'refs/heads/yomorai/tests-rev_1', object: { sha: SHA_C } }, 201));
    gh.on('POST /repos/acme/shop/pulls', () => json({ number: 12, html_url: 'https://github.com/acme/shop/pull/12' }, 201));
    const input = {
      repository: REPO,
      baseBranch: 'main',
      newBranch: 'yomorai/tests-rev_1',
      title: 'Add regression tests',
      body: 'Exported candidates.',
      files: [
        { path: 'tests/checkout.spec.ts', content: 'test("a", () => {});\n' },
        { path: 'tests/cart.spec.ts', content: 'test("b", () => {});\n' },
      ],
    };

    expect(await c.openPullRequestWithFiles(input)).toEqual({ number: 12, url: 'https://github.com/acme/shop/pull/12' });
    const post = (path: string) => gh.calls.find((x) => x.method === 'POST' && x.path === path)!.body;
    expect(post('/repos/acme/shop/git/trees')).toEqual({
      base_tree: '8'.repeat(40),
      tree: [
        { path: 'tests/checkout.spec.ts', mode: '100644', type: 'blob', sha: '1'.repeat(40) },
        { path: 'tests/cart.spec.ts', mode: '100644', type: 'blob', sha: '2'.repeat(40) },
      ],
    });
    expect(post('/repos/acme/shop/git/commits')).toMatchObject({ tree: '9'.repeat(40), parents: [SHA_A] });
    expect(post('/repos/acme/shop/git/refs')).toEqual({ ref: 'refs/heads/yomorai/tests-rev_1', sha: SHA_C });
    expect(post('/repos/acme/shop/pulls')).toMatchObject({ head: 'yomorai/tests-rev_1', base: 'main', title: 'Add regression tests' });
    // No request ever updates or deletes a ref, and nothing writes file contents onto a branch directly.
    expect(gh.calls.filter((x) => ['PATCH', 'PUT', 'DELETE'].includes(x.method))).toEqual([]);
    expect(gh.calls.filter((x) => x.method === 'POST' && x.path.endsWith('/git/refs'))).toHaveLength(1);

    const before = gh.calls.length;
    expect(await rejection(c.openPullRequestWithFiles({ ...input, newBranch: 'main' }))).toMatchObject({ code: 'invalid_input' });
    expect(await rejection(c.openPullRequestWithFiles({ ...input, files: [{ path: '../outside.ts', content: '' }] }))).toMatchObject({ code: 'invalid_input' });
    expect(gh.calls.length).toBe(before);

    // The branch already exists: nothing is written.
    gh.on('GET /repos/acme/shop/git/ref/heads/release', { ref: 'refs/heads/release', object: { type: 'commit', sha: SHA_B } });
    expect(await rejection(c.openPullRequestWithFiles({ ...input, newBranch: 'release' }))).toMatchObject({ code: 'invalid_input' });
    expect(gh.calls.slice(before).every((x) => x.method === 'GET')).toBe(true);

    // The branch appears between the check and the write: GitHub refuses to create the ref and nothing is forced.
    gh.on('POST /repos/acme/shop/git/refs', () => json({ message: 'Reference already exists' }, 422));
    expect(await rejection(c.openPullRequestWithFiles({ ...input, newBranch: 'yomorai/tests-rev_2' }))).toMatchObject({ code: 'invalid_input' });
    expect(gh.count('POST', '/repos/acme/shop/pulls')).toBe(1);
    expect(gh.calls.filter((x) => ['PATCH', 'PUT', 'DELETE'].includes(x.method))).toEqual([]);
  });
});

describe('GitHub App manifest', () => {
  it('[GH-004] the default manifest requests exactly the minimal permissions and no contents write', () => {
    const input = { name: 'Yomorai', url: 'https://yomorai.example.com', webhookUrl: 'https://yomorai.example.com/webhooks/github' };
    const manifest = appManifest({ ...input, variant: 'default' });
    expect(manifest.default_permissions).toEqual({
      checks: 'write',
      pull_requests: 'write',
      issues: 'write',
      contents: 'read',
      deployments: 'read',
      metadata: 'read',
    });
    // GH-010: check_suite carries GitHub's Re-run of every check of a commit.
    expect([...manifest.default_events].sort()).toEqual(['check_run', 'check_suite', 'deployment_status', 'issue_comment', 'pull_request']);
    expect(manifest.hook_attributes).toEqual({ url: input.webhookUrl, active: true });
    expect(manifest).toMatchObject({ name: 'Yomorai', url: input.url, public: false });

    const exportVariant = appManifest({ ...input, variant: 'test-export' });
    expect(exportVariant.default_permissions).toEqual({ ...manifest.default_permissions, contents: 'write' });
    expect({ ...exportVariant, default_permissions: null }).toEqual({ ...manifest, default_permissions: null });
  });
});

describe('webhook intake', () => {
  const secret = 'whsec_contract_test';
  const deliver = async (eventName: string, payload: unknown, over: Record<string, string | undefined> = {}) => {
    const rawBody = JSON.stringify(payload);
    return receiveWebhook({
      secret,
      rawBody,
      headers: { 'X-GitHub-Event': eventName, 'X-GitHub-Delivery': 'd-1', 'X-Hub-Signature-256': await signWebhookBody(secret, rawBody), ...over },
    });
  };

  it('[LIFE-009] rejects a forged delivery with 401 before the body is parsed', async () => {
    const rawBody = JSON.stringify(hookPullRequest);
    const forged = await receiveWebhook({
      secret,
      rawBody,
      headers: new Headers({ 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': await signWebhookBody('another-secret', rawBody) }),
    });
    expect(forged).toEqual({ ok: false, status: 401, reason: 'signature_mismatch' });
    expect(await deliver('pull_request', hookPullRequest, { 'X-Hub-Signature-256': undefined })).toEqual({ ok: false, status: 401, reason: 'missing_signature' });
    expect(await deliver('pull_request', hookPullRequest, { 'X-Hub-Signature-256': 'sha1=abc' })).toEqual({ ok: false, status: 401, reason: 'malformed_signature' });

    // A body that is not JSON is still answered 401, not 400: the signature is checked before any parsing.
    const junk = '{"action": "opened", ';
    expect(await receiveWebhook({ secret, rawBody: junk, headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-2', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).toMatchObject(
      { status: 401 },
    );
    expect(
      await receiveWebhook({ secret, rawBody: junk, headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-2', 'x-hub-signature-256': await signWebhookBody(secret, junk) } }),
    ).toEqual({ ok: false, status: 400, reason: 'invalid_json' });
    // A tampered body no longer matches its signature.
    const signature = await signWebhookBody(secret, rawBody);
    expect(
      await receiveWebhook({ secret, rawBody: rawBody.replace('dev-ada', 'maint-grace'), headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-3', 'x-hub-signature-256': signature } }),
    ).toMatchObject({ status: 401 });
    expect(await receiveWebhook({ secret: '', rawBody, headers: { 'x-hub-signature-256': signature } })).toMatchObject({ status: 401, reason: 'missing_secret' });
  });

  it('[LIFE-009] accepts a correctly signed delivery, given as text or bytes', async () => {
    const ok = await deliver('pull_request', hookPullRequest);
    expect(ok).toMatchObject({ ok: true, status: 200, eventName: 'pull_request', deliveryId: 'd-1', event: { kind: 'pull_request' } });
    const bytes = new TextEncoder().encode(JSON.stringify(hookPullRequest));
    const fromBytes = await receiveWebhook({
      secret,
      rawBody: bytes,
      headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-9', 'x-hub-signature-256': await signWebhookBody(secret, bytes) },
    });
    expect(fromBytes).toMatchObject({ ok: true, deliveryId: 'd-9' });
    expect(await deliver('pull_request', hookPullRequest, { 'X-GitHub-Delivery': undefined })).toEqual({ ok: false, status: 400, reason: 'missing_event_headers' });
  });

  it('[LIFE-010] turns pull_request deliveries into coordinator events with seq, labels, draft and fork state', () => {
    const opened = parseWebhook('pull_request', 'd-1', hookPullRequest);
    expect(opened).toEqual({
      kind: 'pull_request',
      repository: REPO,
      installationId: 61000001,
      sender: 'dev-ada',
      open: true,
      event: {
        deliveryId: 'd-1',
        action: 'opened',
        pr: {
          number: 7,
          headSha: SHA_B,
          baseSha: SHA_A,
          baseRef: 'main',
          author: 'dev-ada',
          title: 'Round the primary button $(curl evil.example) `id`',
          isFork: false,
          isDraft: false,
          labels: ['frontend'],
          seq: Date.parse('2026-11-30T09:00:00Z'),
        },
      },
    });

    const variant = (action: string, change: (p: typeof hookPullRequest) => void = () => {}) => {
      const p = structuredClone(hookPullRequest);
      p.action = action;
      change(p);
      return parseWebhook('pull_request', 'd-2', p);
    };
    for (const action of ['reopened', 'ready_for_review', 'synchronize', 'closed', 'edited', 'labeled', 'unlabeled', 'converted_to_draft']) {
      expect(variant(action)).toMatchObject({ kind: 'pull_request', event: { action } });
    }
    // Scenario: draft PR — the draft flag reaches the trigger evaluation.
    expect(
      variant('opened', (p) => {
        p.pull_request.draft = true;
      }),
    ).toMatchObject({ event: { pr: { isDraft: true } } });
    expect(
      variant('synchronize', (p) => {
        p.pull_request.updated_at = '2026-11-30T09:10:00Z';
      }),
    ).toMatchObject({ event: { pr: { seq: Date.parse('2026-11-30T09:10:00Z') } } });
    expect(
      variant('opened', (p) => {
        p.pull_request.head.repo = { ...p.pull_request.head.repo, id: 9100, full_name: 'mallory/shop', fork: true };
      }),
    ).toMatchObject({ event: { pr: { isFork: true } } });
    expect(
      variant('opened', (p) => {
        (p.pull_request.head as { repo: unknown }).repo = null;
      }),
    ).toMatchObject({ event: { pr: { isFork: true } } });

    expect(variant('assigned')).toEqual({ kind: 'ignored', reason: 'pull_request_action_not_handled' });
    expect(
      variant('opened', (p) => {
        p.pull_request.head.sha = 'not-a-sha';
      }),
    ).toEqual({ kind: 'ignored', reason: 'malformed_payload' });
    expect(
      variant('opened', (p) => {
        p.pull_request.updated_at = 'yesterday';
      }),
    ).toEqual({ kind: 'ignored', reason: 'malformed_payload' });
    expect(parseWebhook('pull_request', 'd-3', 'not an object')).toEqual({ kind: 'ignored', reason: 'malformed_payload' });
    expect(parseWebhook('push', 'd-4', { repository: { full_name: REPO } })).toEqual({ kind: 'ignored', reason: 'event_not_handled' });
  });

  const comment = (body: string, change: (p: typeof hookComment) => void = () => {}) => {
    const p = structuredClone(hookComment);
    p.comment.body = body;
    change(p);
    return parseWebhook('issue_comment', 'd-5', p);
  };

  it('[DASH-011] a pull_request delivery carries the title as data, and a delivery without one carries none', () => {
    const renamed = structuredClone(hookPullRequest);
    renamed.action = 'edited';
    renamed.pull_request.title = 'Rounder buttons';
    const parsed = parseWebhook('pull_request', 'd-5', renamed);
    expect(parsed).toMatchObject({ kind: 'pull_request', event: { action: 'edited', pr: { number: 7, title: 'Rounder buttons' } } });
    const untitled = structuredClone(hookPullRequest) as unknown as { pull_request: Record<string, unknown> };
    delete untitled.pull_request.title;
    const none = parseWebhook('pull_request', 'd-6', untitled);
    expect(none.kind === 'pull_request' && 'title' in none.event.pr).toBe(false);
  });
  it('[AUTHZ-006] parses the approve command naming the SHA from a PR comment', () => {
    expect(parseWebhook('issue_comment', 'd-5', hookComment)).toEqual({
      kind: 'command',
      repository: REPO,
      installationId: 61000001,
      deliveryId: 'd-5',
      prNumber: 7,
      command: 'approve',
      sha: SHA_B,
      actor: 'maint-grace',
      commentId: 700020,
    });
    expect(comment('\n\n   /yomorai approve BBBBBBB  \r\nthanks!')).toMatchObject({ kind: 'command', command: 'approve', sha: 'bbbbbbb' });
    expect(comment('/yomorai revoke')).toMatchObject({ kind: 'command', command: 'revoke', sha: null });
    expect(comment('/yomorai cancel')).toMatchObject({ kind: 'command', command: 'cancel', sha: null });
  });

  it('[LIFE-010] parses the /yomorai review command as a review trigger', () => {
    expect(comment('/yomorai review')).toMatchObject({ kind: 'command', command: 'review', sha: null, prNumber: 7, actor: 'maint-grace' });
  });

  it('[AUTHZ-006] ignores malformed commands, commands by bots, edits and comments on plain issues', () => {
    const notCommand = { kind: 'ignored', reason: 'not_a_command' };
    for (const body of [
      '/yomorai approve', // no SHA
      '/yomorai approve bbbbbb', // six characters
      `/yomorai approve ${'b'.repeat(41)}`,
      '/yomorai approve zzzzzzz',
      `/yomorai approve ${SHA_B} && rm -rf /`,
      `/yomorai approve ${SHA_B} ${SHA_A}`,
      '/yomorai review now',
      '/yomorai cancel; echo pwned',
      `/yomorai revoke ${SHA_B}`,
      '/yomorai deploy',
      '/yomorai',
      '/Yomorai review',
      'please /yomorai review',
      `Looks good\n/yomorai approve ${SHA_B}`, // not the first non-blank line
      `> /yomorai approve ${SHA_B}`,
      '',
    ])
      expect(comment(body), body).toEqual(notCommand);

    expect(
      comment(`/yomorai approve ${SHA_B}`, (p) => {
        p.comment.user = { ...p.comment.user, login: 'helper[bot]', type: 'Bot' };
      }),
    ).toEqual({ kind: 'ignored', reason: 'comment_by_bot' });
    expect(
      comment(`/yomorai approve ${SHA_B}`, (p) => {
        p.action = 'edited';
      }),
    ).toEqual({ kind: 'ignored', reason: 'edit_of_a_person_comment' });
    expect(
      comment(`/yomorai approve ${SHA_B}`, (p) => {
        delete (p.issue as { pull_request?: unknown }).pull_request;
      }),
    ).toEqual({ kind: 'ignored', reason: 'comment_not_on_pull_request' });
    expect(parseCommand('/yomorai\tapprove\t' + SHA_B)).toEqual({ command: 'approve', sha: SHA_B });
  });

  it('[GH-006] parses an edit by a person of a bot comment as data; edits by bots and of unchanged bodies are ignored', () => {
    type Payload = { action: string; comment: { body: string; user: unknown }; sender: unknown; changes?: unknown; issue: { pull_request?: unknown } };
    const payload = (over: (p: Payload) => void = () => {}) => {
      const p = structuredClone(hookComment) as unknown as Payload;
      p.action = 'edited';
      p.comment.body = '- [x] Approve';
      p.comment.user = { login: 'yomorai[bot]', type: 'Bot' };
      p.sender = { login: 'maint-grace', type: 'User' };
      p.changes = { body: { from: '- [ ] Approve' } };
      over(p);
      return parseWebhook('issue_comment', 'd-9', p);
    };
    expect(payload()).toMatchObject({ kind: 'comment_edited', repository: REPO, prNumber: 7, actor: 'maint-grace', body: '- [x] Approve', previousBody: '- [ ] Approve' });
    expect(payload((p) => (p.sender = { login: 'yomorai[bot]', type: 'Bot' }))).toEqual({ kind: 'ignored', reason: 'edit_by_bot' });
    expect(payload((p) => delete p.changes)).toEqual({ kind: 'ignored', reason: 'comment_body_unchanged' });
    expect(payload((p) => delete p.issue.pull_request)).toEqual({ kind: 'ignored', reason: 'comment_not_on_pull_request' });
  });

  it('[AUTHZ-006] parses a check run action as an approval channel', () => {
    expect(parseWebhook('check_run', 'd-6', hookCheckRun)).toEqual({
      kind: 'check_run_action',
      repository: REPO,
      installationId: 61000001,
      deliveryId: 'd-6',
      identifier: 'approve',
      headSha: SHA_B,
      checkRunId: 4400001,
      externalId: 'rev_1',
      prNumbers: [7],
      actor: 'maint-grace',
    });
    expect(parseWebhook('check_run', 'd-6', { ...hookCheckRun, action: 'completed' })).toEqual({ kind: 'ignored', reason: 'check_run_action_not_handled' });
    expect(parseWebhook('check_run', 'd-6', { ...hookCheckRun, requested_action: {} })).toEqual({ kind: 'ignored', reason: 'malformed_payload' });
  });

  it("[GH-010, LIFE-019] parses GitHub's Re-run of a check run and of a check suite, with who pressed it", () => {
    const common = { kind: 'rerun_requested', repository: REPO, installationId: 61000001, headSha: SHA_B, prNumbers: [7], actor: 'maint-grace' };
    expect(parseWebhook('check_run', 'd-10', hookCheckRunRerequested)).toEqual({ ...common, source: 'check_run', deliveryId: 'd-10', checkName: 'Yomorai', externalId: 'yomorai:rev_1' });
    expect(parseWebhook('check_suite', 'd-11', hookCheckSuiteRerequested)).toEqual({ ...common, source: 'check_suite', deliveryId: 'd-11', checkName: '', externalId: '' });
    // A fork's head: GitHub lists no pull requests.
    expect(parseWebhook('check_suite', 'd-12', { ...hookCheckSuiteRerequested, check_suite: { ...hookCheckSuiteRerequested.check_suite, pull_requests: [] } })).toMatchObject({ prNumbers: [] });
    expect(parseWebhook('check_suite', 'd-13', { ...hookCheckSuiteRerequested, action: 'completed' })).toEqual({ kind: 'ignored', reason: 'check_suite_action_not_handled' });
    expect(parseWebhook('check_suite', 'd-14', { ...hookCheckSuiteRerequested, action: 'requested' })).toEqual({ kind: 'ignored', reason: 'check_suite_action_not_handled' });
    expect(parseWebhook('check_run', 'd-15', { ...hookCheckRunRerequested, sender: { login: 'ci[bot]', type: 'Bot' } })).toEqual({ kind: 'ignored', reason: 'rerun_by_bot' });
    expect(parseWebhook('check_run', 'd-16', { ...hookCheckRunRerequested, check_run: { ...hookCheckRunRerequested.check_run, head_sha: 'nope' } })).toEqual({
      kind: 'ignored',
      reason: 'malformed_payload',
    });
  });

  it('[DEPLOY-001] parses a deployment_status delivery with its SHA, state, environment URL and deployment id', () => {
    // Scenario: GitHub deployment status — success for the head SHA with an environment URL.
    expect(parseWebhook('deployment_status', 'd-7', hookDeploymentStatus)).toEqual({
      kind: 'deployment_status',
      repository: REPO,
      installationId: 61000001,
      deliveryId: 'd-7',
      deploymentId: 880002,
      sha: SHA_B,
      environment: 'Preview',
      state: 'success',
      environmentUrl: 'https://preview.example.com',
      // AUTHZ-008: the deployment's ref, for the pre-capture decision.
      ref: 'round-buttons',
    });
    expect(parseWebhook('installation', 'd-8', hookInstallation)).toEqual({
      kind: 'installation',
      deliveryId: 'd-8',
      action: 'created',
      installationId: 61000001,
      account: 'acme',
      repositories: ['acme/shop', 'acme/docs'],
    });
  });
});

describe('FakeGitHub', () => {
  it('[GH-002] keeps one comment per marker and records check runs like the real client', async () => {
    const gh = new FakeGitHub().setPullRequest({ repository: REPO, number: 7, headSha: SHA_B, baseSha: SHA_A }).setPermission(REPO, 'Maint-Grace', 'maintain');
    gh.addComment(REPO, 7, { body: 'user text <!-- yomorai:review -->' });
    const first = await gh.upsertComment(REPO, 7, 'review', 'one');
    expect(await gh.upsertComment(REPO, 7, 'review', 'two')).toBe(first);
    expect(gh.commentsOn(REPO, 7).filter((c) => c.authorIsBot)).toHaveLength(1);
    expect(gh.commentsOn(REPO, 7).find((c) => c.id === first)!.body).toBe('two\n\n<!-- yomorai:review -->');

    const run = { repository: REPO, headSha: SHA_B, name: 'Yomorai', externalId: 'rev_1', title: 't', summary: 's' };
    const id = await gh.upsertCheckRun({ ...run, status: 'queued' });
    expect(await gh.upsertCheckRun({ ...run, status: 'completed', conclusion: 'success' })).toBe(id);
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]!.history.map((h) => h.status)).toEqual(['queued', 'completed']);
    expect(await gh.getPermission(REPO, 'maint-grace')).toBe('maintain');
    expect(await gh.getPermission(REPO, 'nobody')).toBe('none');
    expect((await gh.getPullRequest(REPO, 7)).headSha).toBe(SHA_B);
    await expect(gh.getPullRequest(REPO, 99)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('[TESTGEN-004] refuses to write to an existing branch', async () => {
    const gh = new FakeGitHub().setPullRequest({ repository: REPO, number: 7, headSha: SHA_B, baseSha: SHA_A }).setFiles(REPO, 'main', { 'README.md': '# shop\n' });
    const input = { repository: REPO, baseBranch: 'main', newBranch: 'yomorai/tests', title: 'Add tests', body: '', files: [{ path: 'tests/a.spec.ts', content: 'a' }] };
    const opened = await gh.openPullRequestWithFiles(input);
    expect(gh.openedPullRequests).toMatchObject([{ number: opened.number, newBranch: 'yomorai/tests' }]);
    expect(await gh.listFiles(REPO, 'yomorai/tests')).toEqual(['README.md', 'tests/a.spec.ts']);
    expect(await gh.listFiles(REPO, 'main')).toEqual(['README.md']);
    await expect(gh.openPullRequestWithFiles(input)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(gh.openPullRequestWithFiles({ ...input, newBranch: 'main' })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(gh.openedPullRequests).toHaveLength(1);
  });
});

describe('comment enrichment after the verdict', () => {
  it('[GH-005, LIFE-015] the verdict completes the check run and says descriptions are coming; the enrichment updates only the comment, in place', async () => {
    const { publisher } = await import('@yomorai/reporting');
    const { sampleReport, sampleFinding } = await import('../../packages/reporting/src/testing.ts');
    const github = new FakeGitHub();
    const publish = publisher(github);
    const target = { repository: 'acme/shop', prNumber: 7, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
    const finding = sampleFinding();
    const verdict = sampleReport({ target, findings: [{ ...finding, assessment: null }], pendingDescriptions: true });
    await publish({ report: verdict, reviewId: verdict.reviewId, target, partial: verdict.partial });
    const description = 'The submit button is drawn underneath the promotional banner.';
    const enriched = {
      ...verdict,
      pendingDescriptions: undefined,
      findings: [{ ...finding, assessment: { explanation: '', model: 'vision-model', promptVersion: 'visual-v1', visualDescription: description } }],
    };
    await publish({ report: enriched, reviewId: verdict.reviewId, target, partial: enriched.partial, enrichment: true });
    expect(github.calls.filter((c) => c === 'upsertCheckRun')).toHaveLength(1);
    expect(github.checkRuns).toHaveLength(1);
    expect(github.checkRuns[0]).toMatchObject({ status: 'completed' });
    const comments = await github.listComments('acme/shop', 7);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(description);
    expect(comments[0]!.body).not.toContain('AI visual descriptions are being added');
  });
});

describe('what reaches GitHub reads cleanly', () => {
  it('[GH-011] the published comment and check run of the live trial pass the comment hygiene check', async () => {
    const { publisher } = await import('@yomorai/reporting');
    const { commentProblems, stringsOf } = await import('../../packages/reporting/src/testing.ts');
    const { heroNoteLegacyReport, HERO_NOTE_DASHBOARD } = await import('../acceptance/hero-note-legacy.ts');
    const report = heroNoteLegacyReport();
    const github = new FakeGitHub();
    await publisher(github, { dashboardUrl: HERO_NOTE_DASHBOARD })({ report, reviewId: report.reviewId, target: report.target, partial: false });
    const sources = stringsOf(report);
    const [comment] = await github.listComments(report.target.repository, report.target.prNumber);
    expect(commentProblems(comment!.body, { dashboard: true, sources })).toEqual([]);
    const check = github.checkRuns[0]!;
    for (const text of [check.title, check.summary, check.text ?? '']) expect(commentProblems(text, { dashboard: true, sources })).toEqual([]);
    expect(check.title).toBe('Looks as intended');
  });
});
