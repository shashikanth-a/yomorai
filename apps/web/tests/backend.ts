/**
 * Starts real Yomorai backends for the dashboard tests and prints how to reach
 * them as one line of JSON.
 *
 * Each backend is a local engine that has run (or can run) a complete review
 * of a sample-application variant in real Chromium, served by the same HTTP
 * API the Worker serves, with the built dashboard as its static files. Nothing
 * here is mocked: the dashboard under test shows what these engines produced.
 *
 *   tsx --tsconfig tsconfig.json apps/web/tests/backend.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Finding, PullRequestInfo, RepoConfigInput, SpendEntryInput } from '@yomorai/schemas';
import type { BrowserProvider, ModelProvider } from '@yomorai/core';
import { YomoraiError } from '@yomorai/schemas';
import { localChromiumProvider } from '../../../packages/adapters-node/src/browser.ts';
import { createLocalEngine, type LocalEngine } from '../../../packages/adapters-node/src/local.ts';
import { startLocalServer, type LocalServer } from '../../../packages/adapters-node/src/server.ts';
import { observationFingerprint, rememberFinding, removeMemoryEntry } from '../../../packages/engine/src/memory.ts';
import { fixtureModel } from '../../../verification/e2e/fixture-model.ts';
import { reviewVariant, sampleConfig, SHA_BASE, SHA_HEAD } from '../../../verification/e2e/review.ts';
import { serveVariant } from '../../../verification/e2e/sample.ts';

const staticDir = fileURLToPath(new URL('../dist', import.meta.url));
const variantsDir = fileURLToPath(new URL('../../../fixtures/variants/', import.meta.url));

export interface BackendInfo {
  url: string;
  token: string;
  repository: string;
  reviewId: string | null;
  prNumber: number | null;
}
export interface BackendManifest {
  control: string;
  /** What was seeded beyond the reviews themselves (CLASS-014 memory, BUDGET-008 spend). */
  seeded: Seeded;
  backends: Record<'functional' | 'a11y' | 'visual' | 'tests' | 'empty' | 'live' | 'local' | 'reused' | 'models', BackendInfo>;
}

interface Running {
  info: BackendInfo;
  engine: LocalEngine;
  server: LocalServer;
  close: () => Promise<void>;
}

async function reviewed(variant: string, route: string, config: Partial<RepoConfigInput> = {}): Promise<Running> {
  const r = await reviewVariant(variant, { models: { reasoning: fixtureModel(variant) }, tests: true, only: { routes: [route] }, config });
  const server = await startLocalServer({ engine: r.engine, staticDir, port: 0, resolvePullRequest: async (n) => (n === r.pr.number ? r.pr : null) });
  return {
    info: { url: server.url, token: server.token, repository: r.pr.repository, reviewId: r.outcome.reviewId, prNumber: r.pr.number },
    engine: r.engine,
    server,
    close: async () => {
      await server.close();
      await r.close();
    },
  };
}

/**
 * STORE-006, STORE-010: a pull request pushed twice while production stays at one commit. The second review
 * reuses the first one's production capture and runs only the preview; this backend shows the second.
 */
async function reusedBaseline(variant: string, route: string): Promise<Running> {
  const r = await reviewVariant(variant, { models: { reasoning: fixtureModel(variant) }, only: { routes: [route] } });
  const pr: PullRequestInfo = { ...r.pr, headSha: 'd'.repeat(40) };
  const deployment = (environment: 'production' | 'preview', url: string, sha: string) => ({
    environment,
    url,
    provider: 'static',
    deploymentId: environment + '-' + variant,
    sha,
    source: 'test',
    readyAt: null,
  });
  const second = await r.engine.review({
    pr,
    deployments: { production: deployment('production', r.production.url, SHA_BASE), preview: deployment('preview', r.preview.url, SHA_HEAD) },
    files: r.tree,
    only: { routes: [route] },
  });
  if (second.status !== 'succeeded') throw new Error('the second review did not finish: ' + second.reason);
  const reused = second.report!.scenarios.some((s) => s.notes.some((n) => n.includes('production reused from review ' + r.outcome.reviewId)));
  if (!reused) throw new Error("the second review did not reuse the first one's production capture");
  const server = await startLocalServer({ engine: r.engine, staticDir, port: 0, resolvePullRequest: async (n) => (n === pr.number ? pr : null) });
  return {
    info: { url: server.url, token: server.token, repository: pr.repository, reviewId: second.reviewId, prNumber: pr.number },
    engine: r.engine,
    server,
    close: async () => {
      await server.close();
      await r.close();
    },
  };
}

/** A configured repository that has never been reviewed. */
async function empty(): Promise<Running> {
  const repository = 'larkspur/shop';
  const engine = await createLocalEngine({
    repository,
    configVersion: 'test',
    actor: 'local:reviewer',
    config: sampleConfig({ production: 'http://127.0.0.1:9', preview: 'http://127.0.0.1:9' }),
  });
  const server = await startLocalServer({ engine, staticDir, port: 0 });
  return { info: { url: server.url, token: server.token, repository, reviewId: null, prNumber: null }, engine, server, close: async () => void (await Promise.all([server.close(), engine.close()])) };
}

/**
 * CLI-010: a data directory as `yomorai serve` finds it after an upgrade: one review recorded under `local/review`
 * by an earlier version, and one named after git (acme/shop, branch hero-note, the head commit's subject and
 * author). The second stops at its first browser step; what it is called is what this backend shows.
 */
async function local(): Promise<Running> {
  const dataDir = mkdtempSync(join(tmpdir(), 'yomorai-web-local-'));
  const config = sampleConfig({ production: 'http://127.0.0.1:9', preview: 'http://127.0.0.1:9' });
  const unavailable: BrowserProvider = {
    name: 'unavailable',
    execute: async () => {
      throw new Error('no browser for this backend');
    },
    close: async () => {},
  };
  const legacy = await createLocalEngine({ repository: 'local/review', config, configVersion: 'test', dataDir, browser: unavailable, actor: 'local:reviewer' });
  legacy.coordinator.requestReview({
    pr: { number: 0, headSha: SHA_BASE, baseSha: SHA_BASE, baseRef: 'unknown', author: 'unknown', isFork: false, isDraft: false, labels: [], seq: 1 },
    actor: 'local:reviewer',
    permission: 'admin',
    trigger: 'cli',
  });
  await legacy.close();
  const repository = 'acme/shop';
  const engine = await createLocalEngine({ repository, config, configVersion: 'test', dataDir, browser: unavailable, actor: 'local:reviewer' });
  const deployment = (environment: 'production' | 'preview', sha: string | null) => ({
    environment,
    url: 'http://127.0.0.1:9/',
    provider: 'static',
    deploymentId: 'local-' + environment,
    sha,
    source: 'test',
    readyAt: null,
  });
  const outcome = await engine.review({
    pr: { repository, number: 0, title: '', body: '', labels: [], author: 'Ada Lovelace', baseRef: 'unknown', baseSha: SHA_BASE, headSha: SHA_HEAD, isFork: false, isDraft: false, files: [] },
    deployments: { production: deployment('production', SHA_BASE), preview: deployment('preview', SHA_HEAD) },
    source: { branch: 'hero-note', subject: 'Add a note to the hero' },
  });
  const server = await startLocalServer({ engine, staticDir, port: 0, readOnlyRepositories: ['local/review'] });
  return {
    info: { url: server.url, token: server.token, repository, reviewId: outcome.reviewId, prNumber: 0 },
    engine,
    server,
    close: async () => {
      await server.close();
      await engine.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** DASH-013, DASH-014: the value of the one model key the models backend holds; no response may contain it. */
const MODEL_KEY = 'sk-test-yomorai-model-key-0123456789abcdef';

/**
 * DASH-013, DASH-014: a configured repository with no models on a deployment with the `paid` plan. Model tests
 * reach a scripted provider: a model whose id contains `broken` answers 401 (with the key in the provider's
 * error text, which must never reach a response); any other answers `{"ok": true}`.
 */
async function models(): Promise<Running> {
  const repository = 'larkspur/shop';
  const engine = await createLocalEngine({
    repository,
    configVersion: 'test',
    actor: 'local:reviewer',
    config: sampleConfig({ production: 'http://127.0.0.1:9', preview: 'http://127.0.0.1:9' }),
    secrets: { get: async (name) => (name === 'ACME_API_KEY' ? MODEL_KEY : null) },
  });
  const server = await startLocalServer({
    engine,
    staticDir,
    port: 0,
    plan: 'paid',
    modelProvider: async (ref): Promise<ModelProvider> => ({
      provider: ref.provider,
      model: ref.model,
      probe: async () => ({ reachable: true, modelFound: true, imageInput: true, jsonOutput: true, detail: '' }),
      complete: async () => {
        await new Promise((r) => setTimeout(r, 20));
        if (ref.model.includes('broken')) throw new YomoraiError('model_unavailable', 'HTTP 401 from the provider: invalid key ' + MODEL_KEY);
        return { text: '{"ok": true}', model: ref.model, usage: { inputTokens: 42, outputTokens: 7 }, finishReason: 'stop' };
      },
    }),
  });
  return { info: { url: server.url, token: server.token, repository, reviewId: null, prNumber: null }, engine, server, close: async () => void (await Promise.all([server.close(), engine.close()])) };
}

/** A repository with no reviews yet, able to run one when asked through the API. */
async function live(variant: string, route: string): Promise<Running> {
  const repository = 'larkspur/shop';
  const [production, preview] = await Promise.all([serveVariant('baseline', SHA_BASE), serveVariant(variant, SHA_HEAD)]);
  const meta = JSON.parse(readFileSync(variantsDir + variant + '/pr.json', 'utf8')) as { number: number; title: string; body: string; labels: string[]; author: string };
  const pr: PullRequestInfo = {
    repository,
    number: meta.number,
    title: meta.title,
    body: meta.body,
    labels: meta.labels,
    author: meta.author,
    baseRef: 'main',
    baseSha: SHA_BASE,
    headSha: SHA_HEAD,
    isFork: false,
    isDraft: false,
    files: [],
  };
  // DASH-003 watches a review's stages change on an open page. Each browser execution waits a second first, so the
  // review cannot finish before the page has loaded (on a fast runner it did, and there was nothing left to see).
  const chromium = localChromiumProvider();
  let closed = false;
  const paced: BrowserProvider = {
    ...chromium,
    execute: async (request) => {
      await new Promise((r) => setTimeout(r, 1000));
      // A review still running when the backend closes must not relaunch the browser it just closed.
      if (closed) throw new Error('the test backend is closed');
      return chromium.execute(request);
    },
  };
  const engine = await createLocalEngine({
    repository,
    configVersion: 'test',
    actor: 'local:reviewer',
    models: { reasoning: fixtureModel(variant) },
    browser: paced,
    config: sampleConfig({ production: production.url, preview: preview.url }, { routes: { framework: 'react-router', include: [{ path: route, critical: true }] } }),
  });
  const server = await startLocalServer({ engine, staticDir, port: 0, resolvePullRequest: async (n) => (n === pr.number ? pr : null) });
  return {
    info: { url: server.url, token: server.token, repository, reviewId: null, prNumber: pr.number },
    engine,
    server,
    close: async () => {
      closed = true;
      await Promise.all([server.close(), engine.close(), production.close(), preview.close(), chromium.close()]);
    },
  };
}

/**
 * DASH-006: a maintainer lowers the monthly budget below 125% of what the
 * review really spent, so spend crosses 80% of it. The configuration is saved
 * as the API would save it; the ledger takes a scope's new limit at its next
 * reservation, which is made here for nothing and released at once.
 */
async function lowerBudget(r: Running): Promise<void> {
  const { engine } = r;
  const month = new Date(engine.deps.clock.now()).toISOString().slice(0, 7);
  const scope = 'repo:' + r.info.repository + ':' + month;
  const spent = engine.ledger.usage(scope)?.committedUsd ?? 0;
  const limitUsd = Math.max(0.0001, Math.round((spent / 0.85) * 1e6) / 1e6);
  const stored = (await engine.store.getConfig(r.info.repository))!;
  const config = { ...stored.config, budgets: { ...stored.config.budgets, perRepositoryMonthlyUsd: limitUsd } };
  await engine.store.saveConfig(r.info.repository, 'test-budget', config, 'local:reviewer');
  const opId = 'budget-change-' + month;
  engine.ledger.reserve({ opId, reviewId: 'budget-change', amountUsd: 0, scopes: [{ scope, limitUsd }] });
  engine.ledger.releaseAll('budget-change');
}

export interface Seeded {
  /** Memory of the visual backend: an active accepted difference by ana, an expired mask by ben, a removed entry, three proposals. */
  memory: { active: string; expired: string; removed: string; candidates: [string, string, string] };
  /** The live backend remembers the visual review's order-summary shift, so its review reports the match. */
  liveMatch: { entryId: string; createdBy: string; findingKind: string; summaryIncludes: string };
  /** Spend of another repository in the visual backend's installation, and of the repository in the previous month. */
  spend: { otherRepository: string; otherMicros: number; previousMonth: string; previousMonthMicros: number };
  /** DASH-014: the model key the models backend holds; it must appear in no response. */
  modelKey: string;
}

const DAY_MS = 86_400_000;
const isOrderSummaryShift = (f: Finding) => f.observation.kind === 'layout_shift' && f.observation.summary.includes('Order summary');

/**
 * CLASS-014: what a repository remembers, created the way maintainers create it (the same engine actions
 * the API calls, each audited), at earlier times so that one entry has expired. Proposals are recorded as
 * the history scan records them; each names a real finding of the review.
 */
async function seedMemory(visual: Running, live: Running): Promise<Pick<Seeded, 'memory' | 'liveMatch'>> {
  const { store } = visual.engine;
  const repository = visual.info.repository;
  const reviewId = visual.info.reviewId!;
  const now = visual.engine.deps.clock.now();
  const findings = await store.listFindings(reviewId);
  const target = findings.find(isOrderSummaryShift);
  if (!target) throw new Error('the visual review has no order-summary layout shift to remember');
  // Distinct fingerprints of findings that are not deterministic failures, other than the one tests remember.
  const soft: { finding: Finding; fingerprint: string }[] = [];
  for (const f of findings) {
    if (f.observation.deterministicFailure || f === target) continue;
    const fingerprint = await observationFingerprint(f.observation);
    if (!soft.some((x) => x.fingerprint === fingerprint)) soft.push({ finding: f, fingerprint });
  }
  if (soft.length < 2) throw new Error('the visual review has ' + soft.length + ' rememberable findings besides the order summary; 2 are needed');
  const maintainer = (login: string) => ({ login, maintainer: true });
  const active = await rememberFinding(store, {
    repository,
    finding: soft[0]!.finding,
    kind: 'accepted_baseline',
    actor: maintainer('ana'),
    days: 30,
    nowMs: now - 2 * DAY_MS,
    id: 'mem_ana_accepted',
  });
  const expired = await rememberFinding(store, { repository, finding: soft[0]!.finding, kind: 'noise_mask', actor: maintainer('ben'), days: 30, nowMs: now - 45 * DAY_MS, id: 'mem_ben_expired' });
  const removed = await rememberFinding(store, { repository, finding: soft[1]!.finding, kind: 'noise_mask', actor: maintainer('ana'), days: 60, nowMs: now - 10 * DAY_MS, id: 'mem_ana_removed' });
  await removeMemoryEntry(store, { repository, id: removed.id, actor: maintainer('cy'), nowMs: now - 3 * DAY_MS });
  const candidates: string[] = [];
  for (const [i, s] of [soft[0]!, soft[1]!, { finding: target, fingerprint: await observationFingerprint(target.observation) }].entries()) {
    const f = s.finding;
    const id = 'nc_' + (i + 1) + '_' + s.fingerprint.slice(0, 8);
    await store.putNoiseCandidate({
      id,
      repository,
      route: f.route,
      viewport: f.viewport,
      fingerprint: s.fingerprint,
      description: 'region varying by itself: ' + f.observation.kind + ' on ' + f.route + ' (' + f.viewport + ')',
      seenIn: 5,
      outOf: 6,
      reviewIds: [reviewId],
      proposedAt: new Date(now - DAY_MS).toISOString(),
      state: 'proposed',
    });
    candidates.push(id);
  }
  // The live backend reviews the same variant and route, so the same observation recurs there.
  const liveEntry = await rememberFinding(live.engine.store, {
    repository: live.info.repository,
    finding: target,
    kind: 'accepted_baseline',
    actor: maintainer('ana'),
    days: 30,
    nowMs: live.engine.deps.clock.now(),
    id: 'mem_ana_order_summary',
  });
  return {
    memory: { active: active.id, expired: expired.id, removed: removed.id, candidates: [candidates[0]!, candidates[1]!, candidates[2]!] },
    liveMatch: { entryId: liveEntry.id, createdBy: 'ana', findingKind: 'layout_shift', summaryIncludes: 'Order summary' },
  };
}

/**
 * BUDGET-008: the visual review's own ledger entries are real; to these are added what an installation
 * with a second repository and a previous month would hold: evidence storage of another repository this
 * month, and of this repository last month, priced at the same table.
 */
async function seedSpend(visual: Running): Promise<Seeded['spend']> {
  const { store } = visual.engine;
  const own = await store.listSpend({ reviewId: visual.info.reviewId! });
  if (own.length === 0) throw new Error('the visual review wrote no spend entries');
  const { installationId, priceTableVersion } = own[0]!;
  const now = new Date(visual.engine.deps.clock.now());
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 12, 9, 30));
  const storage = (repository: string, bytes: number, costMicros: number, at: Date, opId: string): SpendEntryInput => ({
    reviewId: null,
    repository,
    installationId,
    opId,
    category: 'storage',
    stage: null,
    purpose: 'storage_bytes',
    provider: 'local',
    model: null,
    effort: null,
    tokens: null,
    quantity: { unit: 'bytes', amount: bytes },
    latencyMs: null,
    status: 'ok',
    cached: false,
    costMicros,
    priceTableVersion,
    profile: null,
    at: at.toISOString(),
  });
  const otherRepository = 'larkspur/blog';
  await store.appendSpend([storage(otherRepository, 48_000_000, 1_250, now, 'seed-storage-blog'), storage(visual.info.repository, 12_500_000, 340, previous, 'seed-storage-previous')]);
  return { otherRepository, otherMicros: 1_250, previousMonth: previous.toISOString().slice(0, 7), previousMonthMicros: 340 };
}

type BlobMap = Map<string, { bytes: Uint8Array; contentType: string }>;
const blobsOf = (engine: LocalEngine): BlobMap => (engine.deps.blobs as unknown as { objects: BlobMap }).objects;

async function main(): Promise<void> {
  const [functional, a11y, visual, tests, none, running, named, reused, modelSettings] = await Promise.all([
    reviewed('functional-regression', '/products'),
    reviewed('a11y-regression', '/products'),
    reviewed('visual-regression', '/checkout'),
    // An intended change only: its verified scenarios become test candidates (TESTGEN).
    reviewed('intended-visual', '/products'),
    empty(),
    live('visual-regression', '/checkout'),
    local(),
    reusedBaseline('functional-regression', '/products'),
    models(),
  ]);
  await lowerBudget(a11y);
  const seeded: Seeded = { ...(await seedMemory(visual, running)), spend: await seedSpend(visual), modelKey: MODEL_KEY };
  const all = { functional, a11y, visual, tests, empty: none, live: running, local: named, reused, models: modelSettings };
  const saved = new Map<string, Uint8Array>();

  // Test control: corrupt or restore the stored bytes of one evidence item (STORE-002).
  const control = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const target = all[url.searchParams.get('backend') as keyof typeof all];
    const sha = url.searchParams.get('sha256') ?? '';
    const done = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || !target) return done(404, { ok: false });
    // BUDGET-006: someone with database access changes, then restores, the filed cost of the first ledger
    // entry, getting past the append-only trigger the way such a person would; the hash chain breaks.
    if (url.pathname === '/spend/tamper' || url.pathname === '/spend/restore') {
      const db = (target.engine.store as unknown as { db: { run: (sql: string, params?: unknown[]) => Promise<{ changes: number }> } }).db;
      const sign = url.pathname === '/spend/tamper' ? '+' : '-';
      void (async () => {
        await db.run('DROP TRIGGER IF EXISTS spend_no_update');
        try {
          return await db.run('UPDATE spend_entries SET cost_micros = cost_micros ' + sign + ' 1000 WHERE seq = 1');
        } finally {
          await db.run("CREATE TRIGGER spend_no_update BEFORE UPDATE ON spend_entries BEGIN SELECT RAISE(ABORT, 'the spend ledger is append-only'); END");
        }
      })().then(
        (r) => done(r.changes === 1 ? 200 : 404, { ok: r.changes === 1 }),
        (e: unknown) => done(500, { ok: false, reason: String(e) }),
      );
      return;
    }
    const blobs = blobsOf(target.engine);
    const object = blobs.get(sha);
    if (!object) return done(404, { ok: false, reason: 'no such blob' });
    if (url.pathname === '/corrupt') {
      // Copies, not views: the stored bytes may be a Buffer, whose slice() shares memory.
      if (!saved.has(sha)) saved.set(sha, Uint8Array.from(object.bytes));
      const bytes = Uint8Array.from(object.bytes);
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
      blobs.set(sha, { ...object, bytes });
      return done(200, { ok: true });
    }
    if (url.pathname === '/restore') {
      const original = saved.get(sha);
      if (original) blobs.set(sha, { ...object, bytes: original });
      saved.delete(sha);
      return done(200, { ok: true });
    }
    return done(404, { ok: false });
  });
  await new Promise<void>((ok) => control.listen(0, '127.0.0.1', ok));

  const manifest: BackendManifest = {
    control: 'http://127.0.0.1:' + (control.address() as AddressInfo).port,
    seeded,
    backends: {
      functional: functional.info,
      a11y: a11y.info,
      visual: visual.info,
      tests: tests.info,
      empty: none.info,
      live: running.info,
      local: named.info,
      reused: reused.info,
      models: modelSettings.info,
    },
  };
  process.stdout.write(JSON.stringify(manifest) + '\n');

  const stop = async () => {
    control.close();
    await Promise.allSettled(Object.values(all).map((b) => b.close()));
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
