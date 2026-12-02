/**
 * The onboarding slice of the Worker and the engine:
 *   DEPLOYOPS-011  an installed but unconfigured repository gets one neutral check with a suggested configuration;
 *   GH-008         the comment's screenshot crops: masked, stored as evidence, served at one-image capability URLs.
 */
import { describe, expect, it } from 'vitest';
import { decodePng, encodePng } from '@yomorai/analysis-visual';
import { loadConfig, ManualClock, type GitHubPort, type PullRequestEvent } from '@yomorai/core';
import { commentImagesFor, sensitiveBoxes, wantsCommentImages, type CommentImageDeps } from '@yomorai/engine';
import { appManifest, FakeGitHub } from '@yomorai/github';
import { publisher, renderUnconfiguredCheck, suggestConfig, UNCONFIGURED_TITLE } from '@yomorai/reporting';
import { RepoConfig, type DomSnapshot, type EvidenceItem } from '@yomorai/schemas';
import { createRedactor, sha256Hex, signWebhookBody } from '@yomorai/security';
import { MemoryBlobStore, SqlMetadataStore } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';
import { sampleFinding, sampleReport } from '../../packages/reporting/src/testing.ts';
import { sampleEvidence } from '../../packages/storage/src/testing.ts';
import { commentImageKey, commentImageUrl, serveCommentImage } from '../../apps/worker/src/comment-images.ts';
import { createSuggestionCache, publishUnconfiguredCheck } from '../../apps/worker/src/checks.ts';
import { handleWebhook, type RepoAgentPort, type WebhookContext } from '../../apps/worker/src/webhook.ts';
import { sha } from '../../packages/core/src/testing.ts';

const REPO = 'acme/shop';
const SECRET = 'webhook-secret-for-tests';
const DASHBOARD = 'https://yomorai.example.com';
const CONFIG = [
  'version: 1',
  'environments:',
  '  production:',
  '    origins: ["https://shop.example.com"]',
  '    discovery: [{ type: static, url: "https://shop.example.com" }]',
  '  preview:',
  '    origins: ["https://preview.example.com"]',
  '    discovery: [{ type: static, url: "https://preview.example.com" }]',
  '    readiness: { buildIdPath: /build-id }',
  '',
].join('\n');

/* ------------------------------------------------------- DEPLOYOPS-011 */

async function intake(github: FakeGitHub) {
  const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock: new ManualClock() });
  await store.migrate();
  const events: PullRequestEvent[] = [];
  const agent = {
    configure: async () => {},
    handlePullRequestEvent: async (event: PullRequestEvent) => (events.push(event), { outcome: 'created', reviewId: null, superseded: [], cancelled: [] }),
    getReview: async () => null,
  } as unknown as RepoAgentPort;
  const ctx: WebhookContext = { secret: SECRET, store, clock: new ManualClock(), logger: noopLogger, dashboardUrl: DASHBOARD, githubFor: () => github as GitHubPort, agent: () => agent };
  let seq = 0;
  const deliver = async (action: string, headN: number, delivery = 'd-' + ++seq) => {
    const body = JSON.stringify({
      action,
      installation: { id: 42 },
      repository: { full_name: REPO, id: 1 },
      sender: { login: 'dev-ada' },
      pull_request: {
        number: 7,
        state: action === 'closed' ? 'closed' : 'open',
        draft: false,
        updated_at: new Date(Date.UTC(2026, 10, 30, 10, 0, seq)).toISOString(),
        user: { login: 'dev-ada' },
        labels: [],
        head: { sha: sha(headN), repo: { id: 1, full_name: REPO } },
        base: { sha: sha(0), ref: 'main', repo: { id: 1, full_name: REPO } },
      },
    });
    const headers = new Headers({ 'x-github-event': 'pull_request', 'x-github-delivery': delivery, 'x-hub-signature-256': await signWebhookBody(SECRET, body) });
    return handleWebhook(ctx, new TextEncoder().encode(body), headers);
  };
  return { deliver, events };
}

function unconfigured(over: { homepage?: string | null } = {}): FakeGitHub {
  const github = new FakeGitHub().setRepository(REPO, { homepage: over.homepage === undefined ? 'https://shop.example.com/welcome' : over.homepage });
  const prod = github.addDeployment(REPO, { sha: sha(0), environment: 'Production' });
  github.addDeploymentStatus(REPO, prod.id, 'success', 'https://shop-prod.pages.dev/');
  const prev = github.addDeployment(REPO, { sha: sha(9), environment: 'Preview' });
  github.addDeploymentStatus(REPO, prev.id, 'success', 'https://abc123.shop.pages.dev/x?y=1');
  return github;
}

describe('an installed repository without configuration (DEPLOYOPS-011)', () => {
  it('[DEPLOYOPS-011] the first pull request gets one neutral check with a suggested configuration and the dashboard link, and no review', async () => {
    const github = unconfigured();
    const { deliver, events } = await intake(github);
    const res = await deliver('opened', 1);
    expect(res.body).toMatchObject({ ok: true, outcome: 'not_configured', reason: 'unconfigured_check_published' });
    expect(events).toEqual([]);
    expect(github.checkRuns).toHaveLength(1);
    const check = github.checkRuns[0]!;
    expect(check).toMatchObject({ name: 'Yomorai', headSha: sha(1), status: 'completed', conclusion: 'neutral', title: UNCONFIGURED_TITLE, externalId: 'yomorai:unconfigured' });
    expect(check.detailsUrl).toBe(DASHBOARD + '/acme/shop/settings/general');
    expect(check.summary).toContain(`[dashboard's configuration page](${DASHBOARD}/acme/shop/settings/general)`);
    expect(check.summary).toContain('never commits');
    const text = check.text!;
    // From the homepage (origin only), the Preview environment and its newest deployment's origin.
    expect(text).toContain('      - https://shop.example.com  # from the repository homepage');
    expect(text).toContain('        url: https://shop.example.com\n');
    expect(text).toContain('      - https://abc123.shop.pages.dev  # EDIT:');
    expect(text).toContain('        environment: "Preview"');
    expect(text).toContain('trust:\n  # Pull requests by authors with write permission run without a separate approval.\n  autoApproveAuthors: write');
    // Reads and one check: nothing is written to the repository, no pull request opened.
    expect(new Set(github.calls)).toEqual(new Set(['getRepository', 'getFile', 'listRecentDeployments', 'latestDeploymentStatus', 'upsertCheckRun']));
    expect(github.openedPullRequests).toEqual([]);
  });

  it('[DEPLOYOPS-011, AUTHZ-009] the whole suggestion, trust block included, is a valid configuration, with unknown values as marked placeholders', async () => {
    const empty = suggestConfig({ homepage: null, deployments: [] });
    expect(empty).toContain('https://app.example.com  # EDIT: your production origin');
    expect(empty).toContain('https://preview.example.com  # EDIT: the origin of your preview deployments');
    expect(empty).toContain('# EDIT: no deployment was found');
    expect(empty).toMatch(/^trust:$/m);
    const { config } = await loadConfig(empty);
    expect(config.environments.preview.discovery).toEqual([{ type: 'github-deployments' }]);
    expect(config.trust.autoApproveAuthors).toBe('write');
  });

  it('[DEPLOYOPS-011] reads statuses only for the deployments the suggestion uses, and reuses the suggestion for ten minutes per repository', async () => {
    const github = unconfigured();
    // Deployments the suggestion does not use: other environments, and older ones of the two it uses.
    for (let i = 0; i < 6; i++) github.addDeploymentStatus(REPO, github.addDeployment(REPO, { sha: sha(20 + i), environment: 'qa-' + i }).id, 'success', `https://qa${i}.example.com/`);
    const clock = new ManualClock();
    const cache = createSuggestionCache(() => clock.now());
    const count = (m: string) => github.calls.filter((c) => c === m).length;
    // The list is asked for without statuses (one request to GitHub, see the client contract).
    const listOptions: unknown[] = [];
    const list = github.listRecentDeployments.bind(github);
    github.listRecentDeployments = (repository, limit, options) => (listOptions.push(options), list(repository, limit, options));
    await publishUnconfiguredCheck(github, { repository: REPO, headSha: sha(1), dashboardUrl: DASHBOARD }, cache);
    // One list without statuses; one status each for Production and Preview, whose newest deployments succeeded.
    expect(count('listRecentDeployments')).toBe(1);
    expect(listOptions).toEqual([{ statuses: false }]);
    expect(count('latestDeploymentStatus')).toBe(2);
    expect(count('getRepository')).toBe(1);
    const first = github.checkRuns.at(-1)!.text;
    expect(first).toContain('https://abc123.shop.pages.dev');
    // Further events within ten minutes, also on other commits: nothing is read again, the check is the same.
    clock.advance(9 * 60_000);
    await publishUnconfiguredCheck(github, { repository: REPO, headSha: sha(2), dashboardUrl: DASHBOARD }, cache);
    expect([count('getRepository'), count('listRecentDeployments'), count('latestDeploymentStatus')]).toEqual([1, 1, 2]);
    expect(github.checkRuns.at(-1)!.text).toBe(first);
    // After ten minutes it is read again.
    clock.advance(2 * 60_000);
    await publishUnconfiguredCheck(github, { repository: REPO, headSha: sha(3), dashboardUrl: DASHBOARD }, cache);
    expect([count('getRepository'), count('listRecentDeployments'), count('latestDeploymentStatus')]).toEqual([2, 2, 4]);
    // A failed newest preview: the next older one of that environment is read, and no other environment.
    const other = unconfigured();
    const failed = other.addDeployment(REPO, { sha: sha(30), environment: 'Preview' });
    other.addDeploymentStatus(REPO, failed.id, 'failure', 'https://broken.shop.pages.dev/');
    await publishUnconfiguredCheck(
      other,
      { repository: REPO, headSha: sha(1), dashboardUrl: DASHBOARD },
      createSuggestionCache(() => 0),
    );
    expect(other.calls.filter((c) => c === 'latestDeploymentStatus')).toHaveLength(3);
    expect(other.checkRuns.at(-1)!.text).toContain('https://abc123.shop.pages.dev');
  });

  it('[DEPLOYOPS-011] is idempotent per commit: a redelivery and a later event on the same commit update the same check', async () => {
    const github = unconfigured();
    const { deliver } = await intake(github);
    await deliver('opened', 1, 'same');
    await deliver('opened', 1, 'same');
    await deliver('reopened', 1);
    await deliver('closed', 1);
    expect(github.checkRuns).toHaveLength(1);
    expect(github.checkRuns[0]!.history).toHaveLength(3);
    await deliver('synchronize', 2);
    expect(github.checkRuns.map((c) => c.headSha)).toEqual([sha(1), sha(2)]);
  });

  it('[DEPLOYOPS-011] untrusted homepage, environment names and URLs never shape the check', async () => {
    const github = new FakeGitHub().setRepository(REPO, { homepage: 'javascript:alert(1)//```\n@org/team' });
    const d = github.addDeployment(REPO, { sha: sha(0), environment: 'Preview"\n```\n@admin [x](https://evil.example)' });
    github.addDeploymentStatus(REPO, d.id, 'success', 'https://user:pw@evil.example/');
    const d2 = github.addDeployment(REPO, { sha: sha(0), environment: 'staging' });
    github.addDeploymentStatus(REPO, d2.id, 'success', 'http://staging.example.com/');
    const { deliver } = await intake(github);
    await deliver('opened', 1);
    const text = github.checkRuns[0]!.text!;
    expect(text).not.toMatch(/javascript|@org|@admin|evil|user:pw|http:\/\//);
    expect(text).toContain('https://app.example.com  # EDIT: your production origin');
    // The only accepted environment is the plain one, and its non-https URL is not used.
    expect(text).toContain('environment: "staging"');
    expect(text).toContain('https://preview.example.com  # EDIT');
    expect(text.split('```').length).toBe(3);
    const rendered = renderUnconfiguredCheck({ repository: 'acme/shop', homepage: null, deployments: [], dashboardUrl: 'javascript:alert(1)' });
    expect(rendered.configUrl).toBeNull();
    expect(rendered.summary).not.toContain('](');
  });

  it('[DEPLOYOPS-011] once the configuration is on the default branch, the next commit is reviewed as usual', async () => {
    const github = unconfigured();
    const { deliver, events } = await intake(github);
    await deliver('opened', 1);
    github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG });
    const res = await deliver('synchronize', 2);
    expect(res.body.outcome).toBe('created');
    expect(events.map((e) => e.pr.headSha)).toEqual([sha(2)]);
    expect(github.checkRuns.filter((c) => c.externalId === 'yomorai:unconfigured')).toHaveLength(1);
  });

  it('[DEPLOYOPS-011] needs no permission beyond the manifest (GH-004 unchanged)', () => {
    const manifest = appManifest({ name: 'x', url: DASHBOARD, webhookUrl: DASHBOARD + '/webhooks/github', variant: 'default' });
    expect(manifest.default_permissions).toEqual({ checks: 'write', pull_requests: 'write', issues: 'write', contents: 'read', deployments: 'read', metadata: 'read' });
  });
});

/* ---------------------------------------------------------------- GH-008 */

const SESSION_SECRET = 's'.repeat(48);
const T = Date.UTC(2026, 11, 1, 12, 0, 0);
const EXPIRES = new Date(T + 3 * 86_400_000).toISOString();

async function imageWorld() {
  const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock: new ManualClock(T) });
  await store.migrate();
  const blobs = new MemoryBlobStore();
  const put = async (id: string, kind: EvidenceItem['kind'], bytes: Uint8Array, expiresAt: string | null = EXPIRES) => {
    const sha256 = await sha256Hex(bytes);
    await blobs.put(sha256, bytes, 'image/png');
    await store.putEvidence(sampleEvidence({ id, kind, sha256, bytes: bytes.byteLength, contentType: 'image/png', expiresAt }));
    return { evidenceId: id, expiresAt: expiresAt ?? EXPIRES };
  };
  const key = await commentImageKey(SESSION_SECRET);
  const a = await put('crop-a', 'image_crop', encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(200) }));
  const b = await put('crop-b', 'image_crop', encodePng({ width: 3, height: 1, data: new Uint8Array(12).fill(90) }));
  const shot = await put('ev-shot', 'screenshot', encodePng({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 255]) }));
  const get = (url: string, now = T, k = key) => serveCommentImage(new Request(url), { key: k, store, blobs, nowMs: now });
  return { store, blobs, key, a, b, shot, get };
}

describe('comment images (GH-008)', () => {
  it('[GH-008] a capability URL serves exactly its one crop, cacheable for five minutes at most (never immutable, never past the expiry), with no cookie', async () => {
    const w = await imageWorld();
    const url = (await commentImageUrl(DASHBOARD + '/some/path', w.key, w.a))!;
    expect(url).toMatch(/^https:\/\/yomorai\.example\.com\/api\/comment-images\/crop-a\/\d+\/[A-Za-z0-9_-]{43}$/);
    expect(url).not.toContain(SESSION_SECRET);
    const res = await w.get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(decodePng(new Uint8Array(await res.arrayBuffer())).width).toBe(2);
    // Near the expiry, a cache may keep it only until then.
    expect((await w.get(url, Date.parse(EXPIRES) - 60_000)).headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('[GH-008] a wrong, altered, transplanted or expired token is the same 404', async () => {
    const w = await imageWorld();
    const url = (await commentImageUrl(DASHBOARD, w.key, w.a))!;
    const [, , , , , id, exp, mac] = url.split('/') as string[];
    const flip = mac!.slice(0, -1) + (mac!.endsWith('A') ? 'B' : 'A');
    const variants = [
      `${DASHBOARD}/api/comment-images/crop-b/${exp}/${mac}`, // another image with this token
      `${DASHBOARD}/api/comment-images/${id}/${Number(exp) + 86_400}/${mac}`, // a later expiry
      `${DASHBOARD}/api/comment-images/${id}/${exp}/${flip}`, // altered token
      `${DASHBOARD}/api/comment-images/${id}/${exp}/${mac}x`,
      `${DASHBOARD}/api/comment-images/${id}/${exp}`,
      `${DASHBOARD}/api/comment-images/../reviews/${id}/${exp}/${mac}`,
    ];
    for (const v of variants) {
      const res = await w.get(v);
      expect(res.status, v).toBe(404);
      expect(await res.text()).toBe('Not found');
    }
    expect((await w.get(url, Date.parse(EXPIRES) + 1000)).status).toBe(404);
    // A key derived from another secret does not verify it.
    expect((await w.get(url, T, await commentImageKey('t'.repeat(48)))).status).toBe(404);
    expect((await w.get(url, T, null)).status).toBe(404);
    // A valid token for evidence that is not a comment crop serves nothing.
    expect((await w.get((await commentImageUrl(DASHBOARD, w.key, w.shot))!)).status).toBe(404);
    // Removed by retention: gone, although the token is still within its time.
    await w.store.markEvidenceExpired('crop-a', new Date(T).toISOString());
    expect((await w.get(url)).status).toBe(404);
    expect(await commentImageUrl(null, w.key, w.a)).toBeNull();
    expect(await commentImageUrl('javascript:alert(1)', w.key, w.a)).toBeNull();
  });

  it('[GH-008] crops keep masked regions masked, are stored once per finding, expire with their screenshot and are left out when masks are unknown', async () => {
    const w = await imageWorld();
    const red = { width: 400, height: 300, data: new Uint8Array(400 * 300 * 4) };
    for (let i = 0; i < 400 * 300; i++) red.data.set([220, 30, 30, 255], i * 4);
    const shotBytes = encodePng(red);
    const prodShot = await sha256Hex(shotBytes);
    await w.blobs.put(prodShot, shotBytes, 'image/png');
    for (const id of ['ev-prod-1', 'ev-prev-1'])
      await w.store.putEvidence(
        sampleEvidence({ id, kind: 'screenshot', sha256: prodShot, bytes: shotBytes.byteLength, expiresAt: id === 'ev-prod-1' ? EXPIRES : new Date(T + 86_400_000).toISOString() }),
      );
    const dom: DomSnapshot = {
      url: 'https://x/',
      title: 'x',
      viewport: { width: 400, height: 300 },
      document: { width: 400, height: 300 },
      truncated: false,
      nodes: [
        {
          id: 0,
          parent: null,
          depth: 0,
          tag: 'body',
          attrs: {},
          text: '',
          box: { x: 0, y: 0, width: 400, height: 300 },
          visible: true,
          interactive: false,
          role: null,
          name: null,
          styles: {},
          path: 'body',
        },
        {
          id: 1,
          parent: 0,
          depth: 1,
          tag: 'div',
          attrs: { class: 'clock' },
          text: '12:00',
          box: { x: 110, y: 110, width: 20, height: 20 },
          visible: true,
          interactive: false,
          role: null,
          name: null,
          styles: {},
          path: 'body/div',
        },
      ],
    };
    const config = RepoConfig.parse(sampleConfig({ analysis: { visual: { masks: [{ selector: '.clock', reason: 'live clock' }] } } } as never));
    const redactor = createRedactor([]);
    let puts = 0;
    const deps = (fills: CommentImageDeps['fills'], authenticated: CommentImageDeps['authenticated'] = () => false): CommentImageDeps => ({
      reviewId: 'rev-1',
      authenticated,
      store: { getEvidence: (id) => w.store.getEvidence(id), putEvidence: async (item) => (puts++, w.store.putEvidence(item)) },
      blobs: w.blobs,
      bytesOf: async (id) => w.blobs.get((await w.store.getEvidence(id))!.sha256),
      domOf: async () => dom,
      fills,
      scaleOf: () => 1,
      fallbackExpiry: () => EXPIRES,
      nowIso: () => new Date(T).toISOString(),
    });
    const finding = sampleFinding({ category: 'visual', observation: { ...sampleFinding().observation, category: 'visual', region: { x: 100, y: 100, width: 50, height: 40 } } });
    const real = deps((d) => sensitiveBoxes(d, config, redactor));
    const [images] = await commentImagesFor([finding], real);
    expect(images).toMatchObject({ findingId: 'F-001', production: { expiresAt: EXPIRES }, preview: { expiresAt: new Date(T + 86_400_000).toISOString() } });
    const crop = (await w.store.getEvidence(images!.preview.evidenceId))!;
    expect(crop).toMatchObject({ kind: 'image_crop', contentType: 'image/png', reviewId: 'rev-1' });
    const png = decodePng((await w.blobs.get(crop.sha256))!);
    // Padding 48: the crop starts at (52, 52). The masked clock at (110, 110) is black; the rest keeps its pixels.
    const at = (x: number, y: number) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
    expect(at(110 - 52 + 5, 110 - 52 + 5)).toEqual([0, 0, 0, 255]);
    expect(at(2, 2)).toEqual([220, 30, 30, 255]);
    // Again (a retried report step): the same crops, nothing stored twice.
    expect(await commentImagesFor([finding], real)).toEqual([images]);
    expect(puts).toBe(2);
    // Masks that cannot be determined: no image at all.
    expect(
      await commentImagesFor(
        [{ ...finding, id: 'F-002' }],
        deps(() => null),
      ),
    ).toEqual([]);
    // Intended and informational findings are not shown with images.
    expect(await commentImagesFor([{ ...finding, id: 'F-003', classification: 'intended_change' }], real)).toEqual([]);
  });

  it('[GH-008] a finding from a scenario that used an authentication profile in either environment gets no crop, only links', async () => {
    const w = await imageWorld();
    const shotBytes = encodePng({ width: 4, height: 4, data: new Uint8Array(64).fill(255) });
    const shotSha = await sha256Hex(shotBytes);
    await w.blobs.put(shotSha, shotBytes, 'image/png');
    for (const id of ['ev-prod-1', 'ev-prev-1']) await w.store.putEvidence(sampleEvidence({ id, kind: 'screenshot', sha256: shotSha, bytes: shotBytes.byteLength, expiresAt: EXPIRES }));
    const dom = { nodes: [] } as unknown as DomSnapshot;
    let puts = 0;
    const asked: string[] = [];
    const deps: CommentImageDeps = {
      reviewId: 'rev-1',
      // The run of sc-account was logged in; sc-home was anonymous.
      authenticated: (id) => (asked.push(id), id !== 'sc-home'),
      store: { getEvidence: (id) => w.store.getEvidence(id), putEvidence: async (item) => (puts++, w.store.putEvidence(item)) },
      blobs: w.blobs,
      bytesOf: async (id) => w.blobs.get((await w.store.getEvidence(id))!.sha256),
      domOf: async () => dom,
      fills: () => [],
      scaleOf: () => 1,
      fallbackExpiry: () => EXPIRES,
      nowIso: () => new Date(T).toISOString(),
    };
    const base = sampleFinding({ category: 'visual', observation: { ...sampleFinding().observation, category: 'visual', region: { x: 0, y: 0, width: 1, height: 1 } } });
    const logged = { ...base, id: 'F-010', observation: { ...base.observation, scenarioId: 'sc-account' } };
    expect(await commentImagesFor([logged], deps)).toEqual([]);
    expect(puts).toBe(0);
    expect(asked).toContain('sc-account');
    // The same finding from an anonymous scenario is cropped as before.
    const anonymous = { ...base, id: 'F-011', observation: { ...base.observation, scenarioId: 'sc-home' } };
    expect(await commentImagesFor([anonymous], deps)).toHaveLength(1);
  });

  it('[GH-008] report.commentImages defaults on; off, or on a host that serves no images, the comment has links only', async () => {
    const config = RepoConfig.parse(sampleConfig());
    expect(config.report.commentImages).toBe(true);
    expect(wantsCommentImages(config, { commentImages: true })).toBe(true);
    expect(wantsCommentImages(config, {})).toBe(false);
    expect(wantsCommentImages(RepoConfig.parse(sampleConfig({ report: { commentImages: false } } as never)), { commentImages: true })).toBe(false);

    const github = new FakeGitHub();
    const report = sampleReport({ commentImages: [{ findingId: 'F-001', production: { evidenceId: 'crop-a', expiresAt: EXPIRES }, preview: { evidenceId: 'crop-b', expiresAt: EXPIRES } }] });
    const target = report.target;
    const w = await imageWorld();
    await publisher(github, { dashboardUrl: DASHBOARD, imageUrlFor: (ref) => commentImageUrl(DASHBOARD, w.key, ref) })({ report, reviewId: report.reviewId, target, partial: false });
    const body = (await github.listComments(target.repository, target.prNumber))[0]!.body;
    expect(body).toMatch(
      /\| !\[Production, desktop\]\(https:\/\/yomorai\.example\.com\/api\/comment-images\/crop-a\/\d+\/[\w-]{43}\) \| !\[Preview, desktop\]\(https:\/\/yomorai\.example\.com\/api\/comment-images\/crop-b\//,
    );
    const plain = new FakeGitHub();
    await publisher(plain, { dashboardUrl: DASHBOARD })({ report, reviewId: report.reviewId, target, partial: false });
    expect((await plain.listComments(target.repository, target.prNumber))[0]!.body).not.toContain('![');
  });
});
