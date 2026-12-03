import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodePng } from '@yomorai/analysis-visual';
import { ManualClock, randomIds, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import { RepoConfig, type DomSnapshot, type PullRequestInfo, type RepoConfigInput } from '@yomorai/schemas';
import { PRODUCTION_PASS_GAP_MS, reuseBaseline } from '@yomorai/engine';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';

/**
 * STORE-006 (critical): a production capture is reused only on an exact key match, within the time to
 * live, while production still reports the same commit, for the same repository, with every evidence
 * hash verified. Each invalidation rule is tried against the real pipeline: a re-push must re-execute
 * production whenever any rule says so.
 */

const AT = Date.parse('2026-11-30T10:00:00.000Z');
const PROD_A = 'a'.repeat(40);
const PROD_C = 'c'.repeat(40);
const png = encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(180) });
const dom: DomSnapshot = {
  url: 'http://x/',
  title: 'Shop',
  viewport: { width: 1440, height: 900 },
  document: { width: 1440, height: 900 },
  nodes: [
    {
      id: 0,
      parent: null,
      depth: 0,
      tag: 'body',
      attrs: {},
      text: 'Shop',
      box: { x: 0, y: 0, width: 100, height: 100 },
      visible: true,
      interactive: false,
      role: null,
      name: null,
      styles: {},
      path: 'html>body',
    },
  ],
  truncated: false,
};

interface World {
  engine: Awaited<ReturnType<typeof createLocalEngine>>;
  clock: ManualClock;
  executed: { environment: string; scenario: string }[];
  /** What production's build identifier says right now. */
  serving: { sha: string };
  browserVersion: { v: string };
  /** Make the next production capture of this world partial (a checkpoint without a screenshot). */
  partial: { next: boolean };
  /** Production renders differently from this generation on (new pixels, new evidence bytes). */
  generation: { n: number };
  /** How long each production execution takes, in wall-clock milliseconds. */
  slow: { ms: number };
}

const shot = (seed: number) => encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(seed) });

function scriptedBrowser(w: Pick<World, 'executed' | 'browserVersion' | 'partial' | 'generation' | 'slow'>): BrowserProvider {
  return {
    name: 'scripted',
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      w.executed.push({ environment: req.environment, scenario: req.scenario.id });
      const partial = req.environment === 'production' && w.partial.next;
      if (partial) w.partial.next = false;
      req.onNavigated?.(true);
      if (req.environment === 'production' && w.slow.ms > 0) await new Promise((resolve) => setTimeout(resolve, w.slow.ms));
      return {
        executionId: req.executionId,
        environment: req.environment,
        scenarioId: req.scenario.id,
        browserProvider: 'scripted',
        browserVersion: w.browserVersion.v,
        startedAt: '2026-11-30T10:00:00.000Z',
        endedAt: '2026-11-30T10:00:01.000Z',
        steps: {
          steps: req.scenario.steps.map((s, index) => ({ index, action: s.action, outcome: 'succeeded' as const, url: req.baseUrl + '/', dialogOpen: false, durationMs: 1 })),
          completed: true,
          stoppedBefore: null,
        },
        checkpoints: [
          {
            name: 'final',
            afterStep: req.scenario.steps.length - 1,
            screenshot: partial ? null : req.environment === 'preview' ? png : shot(100 + w.generation.n),
            ...(partial ? { screenshotNote: 'capture failed' } : {}),
            dom,
            axTree: { nodes: [] },
            focusOrder: null,
            axe: null,
            missing: partial ? [{ kind: 'screenshot', reason: 'capture failed' }] : [],
          },
        ],
        runtime: [],
        resources: { entries: [] },
        blocked: [],
        firstGuardedStep: null,
        authChallenge: null,
        browserSeconds: 1,
        capture: req.capture ?? 'full',
      };
    },
    async close() {},
  };
}

const configOf = (over: Partial<RepoConfigInput> = {}) =>
  RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }], readiness: { buildIdPath: '/build-id' } },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }], readiness: { buildIdPath: '/build-id' } },
    },
    routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true }] },
    defaultViewports: ['desktop-1440'],
    ...over,
  });

async function world(config = configOf(), dataDir?: string, configVersion = 'test'): Promise<World> {
  const clock = new ManualClock(AT);
  const w = { clock, executed: [], serving: { sha: PROD_A }, browserVersion: { v: '131.0' }, partial: { next: false }, generation: { n: 0 }, slow: { ms: 0 } } as unknown as World;
  w.engine = await createLocalEngine({
    repository: 'acme/shop',
    config,
    configVersion,
    browser: scriptedBrowser(w),
    clock,
    ids: dataDir ? randomIds : new SequentialIds(),
    actor: 'local:test',
    ...(dataDir ? { dataDir } : {}),
  });
  // Production answers its build identifier with whatever it serves now.
  w.engine.deps.fetch = (async (input: Parameters<typeof fetch>[0]) => new Response(String(input).endsWith('/build-id') ? w.serving.sha : 'ok')) as typeof fetch;
  return w;
}

let head = 0;
async function push(w: World, opts: { production?: string; repository?: string } = {}) {
  head++;
  const headSha = head.toString(16).padStart(40, 'b');
  const repository = opts.repository ?? 'acme/shop';
  const pr: PullRequestInfo = {
    repository,
    number: 5,
    title: 'Copy change',
    body: 'Tweaks the footer copy.',
    labels: [],
    author: 'dev-ada',
    baseRef: 'main',
    baseSha: PROD_A,
    headSha,
    isFork: false,
    isDraft: false,
    files: [],
  };
  w.executed.length = 0;
  const outcome = await w.engine.review({
    pr,
    deployments: {
      production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: opts.production ?? PROD_A, source: 'test', readyAt: null },
      preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v' + head, sha: headSha, source: 'test', readyAt: null },
    },
  });
  expect(outcome.status, outcome.reason).toBe('succeeded');
  const production = w.executed.filter((e) => e.environment === 'production').length;
  return { outcome, production, reused: outcome.report!.scenarios.filter((s) => s.notes.some((n) => n.startsWith('production reused from review'))) };
}

describe('production-baseline cache: invalidation (adversarial)', () => {
  it('[STORE-006] a re-push with unchanged production reuses the capture and names where it came from; preview runs anew', async () => {
    const w = await world();
    const first = await push(w);
    expect(first.production).toBe(2);
    const second = await push(w);
    expect(second.production).toBe(0);
    expect(w.executed.filter((e) => e.environment === 'preview').length).toBe(1);
    expect(second.reused.length).toBe(1);
    expect(second.reused[0]!.notes.join(' ')).toContain('production reused from review ' + first.outcome.reviewId);
    // The reuse is audited with the originating execution.
    const audit = await w.engine.store.listAudit({ repository: 'acme/shop', limit: 100 });
    expect(audit.some((a) => a.action === 'production_baseline_reused' && a.target.reviewId === second.outcome.reviewId && a.target.subject?.includes(first.outcome.reviewId))).toBe(true);
    // The findings are the same as a fresh capture's.
    expect(second.outcome.report!.findings.map((f) => f.observation.kind)).toEqual(first.outcome.report!.findings.map((f) => f.observation.kind));
  });

  it('[STORE-006] production deployed in between: a different reported commit means no reuse', async () => {
    const w = await world();
    await push(w);
    // Discovery still says A, but production now serves C: the re-read at reuse time catches it.
    w.serving.sha = PROD_C;
    expect((await push(w)).production).toBe(2);
    // Production discovered at the new commit does not match the old entry's key, so it is captured anew...
    expect((await push(w, { production: PROD_C })).production).toBe(2);
    // ...and that capture is what the next push reuses.
    expect((await push(w, { production: PROD_C })).production).toBe(0);
  });

  it('[STORE-006] a deploy during the capture is never filed under the commit discovered before it', async () => {
    const w = await world();
    // Discovery said A, but production already serves C while it is captured.
    w.serving.sha = PROD_C;
    await push(w);
    w.serving.sha = PROD_A;
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] a changed masking configuration changes the key and nothing is reused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yomorai-cache-'));
    try {
      const w = await world(configOf(), dir);
      await push(w);
      expect((await push(w)).production).toBe(0);
      await w.engine.close();
      // The same repository and data, with one more mask configured.
      const changed = await world(configOf({ analysis: { visual: { masks: [{ selector: '.carousel', reason: 'rotates' }] } } }), dir, 'test-2');
      // A minute later, well within the time to live.
      changed.clock.advance(60_000);
      expect((await push(changed)).production).toBe(2);
      await changed.engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[STORE-006, SCEN-012] a changed production guard list (origins, safeRequests, ignoredRequests) changes the key and nothing is reused', async () => {
    const base = configOf().environments.production;
    const variants = [
      { ...base, origins: [...base.origins, 'https://cdn.example.com'] },
      { ...base, safeRequests: [{ method: 'POST', url: 'https://app.example.com/api/search*', reason: 'read-only' }] },
      { ...base, ignoredRequests: [{ method: 'POST', url: 'https://app.example.com/api/telemetry*', reason: 'analytics' }] },
    ];
    for (const [i, production] of variants.entries()) {
      const dir = mkdtempSync(join(tmpdir(), 'yomorai-cache-'));
      try {
        const w = await world(configOf(), dir);
        await push(w);
        expect((await push(w)).production).toBe(0);
        await w.engine.close();
        const changed = await world(configOf({ environments: { ...configOf().environments, production } as RepoConfigInput['environments'] }), dir, 'test-' + (i + 2));
        changed.clock.advance(60_000);
        expect((await push(changed)).production, JSON.stringify(production)).toBe(2);
        await changed.engine.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('[STORE-006] a different browser version changes the key', async () => {
    const w = await world();
    await push(w);
    w.browserVersion.v = '132.0';
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] the time to live is honoured', async () => {
    const w = await world();
    await push(w);
    w.clock.advance(31 * 60_000);
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006, BROWSER-017] passes that overlap are still remembered as a pair, and a re-push reuses both', async () => {
    const w = await world();
    // Pass 1 takes longer than the gap after which pass 2 starts, so the two run at the same time.
    w.slow.ms = PRODUCTION_PASS_GAP_MS + 500;
    const first = await push(w);
    expect(first.production).toBe(2);
    w.slow.ms = 0;
    const second = await push(w);
    expect(second.production).toBe(0);
    expect(second.reused.length).toBe(1);
  }, 20_000);

  it('[STORE-006, BROWSER-017] a pass 2 that overlapped a partial pass 1 is not remembered on its own', async () => {
    const w = await world();
    w.slow.ms = PRODUCTION_PASS_GAP_MS + 500;
    // Pass 1 starts first, so it is the partial capture; pass 2, started while pass 1 still runs, is complete.
    w.partial.next = true;
    await push(w);
    const rows = await (w.engine.store as unknown as { db: { all<T>(sql: string): Promise<T[]> } }).db.all<{ n: number }>('SELECT COUNT(*) AS n FROM baseline_cache WHERE invalidated_at IS NULL');
    expect(rows[0]!.n).toBe(0);
  }, 20_000);

  it('[STORE-006] a partial capture is never cached and replaces what the key held', async () => {
    const w = await world();
    w.partial.next = true;
    await push(w);
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] tampered evidence fails its hash check: the entry is invalidated and production runs again', async () => {
    const w = await world();
    const first = await push(w);
    const shots = await w.engine.store.listEvidence(first.outcome.reviewId, { kind: 'screenshot', environment: 'production' });
    expect(shots.length).toBeGreaterThan(0);
    // Overwrite the stored bytes behind the store's back.
    const objects = (w.engine.deps.blobs as unknown as { objects: Map<string, { bytes: Uint8Array; contentType: string }> }).objects;
    const stored = objects.get(shots[0]!.sha256)!;
    objects.set(shots[0]!.sha256, { ...stored, bytes: new Uint8Array([1, 2, 3]) });
    // A fresh capture renders new bytes, so it does not land on the tampered object.
    w.generation.n = 1;
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] expired evidence ends reuse on the evidence schedule', async () => {
    const w = await world(configOf({ retention: { screenshotsDays: 1, domDays: 1 } }));
    await push(w);
    w.clock.advance(20 * 60_000);
    // The entry is still within its 30 minutes, but its evidence has been expired by retention.
    const first = (await w.engine.store.listReviews({ repository: 'acme/shop' })).items.at(-1)!.id;
    for (const e of await w.engine.store.listEvidence(first, { environment: 'production' })) await w.engine.store.markEvidenceExpired(e.id, new Date(w.clock.now()).toISOString());
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] deleting a repository removes its entries', async () => {
    const w = await world();
    await push(w);
    expect(await w.engine.store.deleteBaselineCache('acme/shop')).toBeGreaterThan(0);
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] an entry is never reused for another repository, even under its exact key', async () => {
    const w = await world();
    await push(w);
    const [row] = await (w.engine.store as unknown as { db: { all<T>(sql: string): Promise<T[]> } }).db.all<{ key: string }>('SELECT key FROM baseline_cache WHERE invalidated_at IS NULL LIMIT 1');
    const ctx = {
      store: w.engine.store,
      blobs: w.engine.deps.blobs,
      fetch: w.engine.deps.fetch,
      nowMs: w.clock.now(),
      production: { url: 'https://app.example.com', sha: PROD_A },
      buildIdPath: '/build-id',
    };
    expect(await reuseBaseline({ ...ctx, repository: 'other/shop' }, row!.key)).toEqual({ miss: 'other_repository' });
    expect('hit' in (await reuseBaseline({ ...ctx, repository: 'acme/shop' }, row!.key))).toBe(true);
  });

  it('[STORE-006] without a build identifier production cannot be re-read, so nothing is reused', async () => {
    const config = configOf();
    delete (config.environments.production.readiness as { buildIdPath?: string }).buildIdPath;
    const w = await world(config);
    await push(w);
    expect((await push(w)).production).toBe(2);
  });

  it('[STORE-006] a time to live of zero turns reuse off', async () => {
    const w = await world(configOf({ cache: { productionTtlMinutes: 0 } }));
    await push(w);
    expect((await push(w)).production).toBe(2);
  });
});
