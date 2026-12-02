import type { BlobStore, MetadataStore } from '@yomorai/core';
import { parseBuildId } from '@yomorai/deployments';
import type { BaselineCacheEntry, RepoConfig, Scenario, ViewportProfile } from '@yomorai/schemas';
import { canonicalJson, sha256Hex, utf8 } from '@yomorai/security';
import { evidenceExpiredAt, readVerified } from '@yomorai/storage';

/**
 * The production-baseline cache (STORE-006, design D8). Modelled in formal/cache/Cache.tla.
 *
 * A production execution is reused by a later review only through an exact key match on every input that
 * changes a production capture, within the time to live, for the same repository, after re-reading the
 * commit production reports now, and after verifying every evidence hash it refers to. Anything else is
 * a miss, and a failed check invalidates the entry. Evidence is never copied: the entry refers to the
 * originating review's evidence, under that evidence's own retention.
 */

export interface CacheKeyInput {
  repository: string;
  productionCommit: string;
  scenario: Pick<Scenario, 'route' | 'steps' | 'productionStopBefore' | 'viewport'>;
  viewport: ViewportProfile;
  browserVersion: string;
  /** `<profile id>@<version>`, or `none` for a public scenario. */
  authProfile: string;
  analysis: RepoConfig['analysis'];
  /** BROWSER-007, SCEN-003, SCEN-012: production's origins and guard lists decide whether a capture completes. */
  guard: {
    origins: RepoConfig['environments']['production']['origins'];
    safeRequests: RepoConfig['environments']['production']['safeRequests'];
    ignoredRequests: RepoConfig['environments']['production']['ignoredRequests'];
  };
  pass: number;
}

/** sha256 over every input that changes a production capture. */
export async function baselineCacheKey(k: CacheKeyInput): Promise<string> {
  const stepsHash = await sha256Hex(utf8(canonicalJson({ route: k.scenario.route, steps: k.scenario.steps, productionStopBefore: k.scenario.productionStopBefore })));
  const analysisHash = await sha256Hex(utf8(canonicalJson(k.analysis)));
  const guardHash = await sha256Hex(utf8(canonicalJson(k.guard)));
  return sha256Hex(
    utf8(
      canonicalJson({
        // v2: the guard lists became part of the key; entries keyed without them are never reused.
        v: 2,
        repository: k.repository,
        productionCommit: k.productionCommit,
        stepsHash,
        viewport: { name: k.scenario.viewport, profile: k.viewport },
        browserVersion: k.browserVersion,
        authProfile: k.authProfile,
        analysisHash,
        guardHash,
        pass: k.pass,
      }),
    ),
  );
}

/** The commit production reports right now through its build identifier (DEPLOY-004), or null. */
export async function productionCommitNow(fetcher: typeof fetch, productionUrl: string, buildIdPath: string | undefined): Promise<string | null> {
  if (!buildIdPath) return null;
  try {
    const res = await fetcher(new URL(buildIdPath, productionUrl).href, { redirect: 'manual', headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) return null;
    return parseBuildId(await res.text());
  } catch {
    return null;
  }
}

export type ReuseMiss =
  | 'disabled'
  | 'no_production_commit'
  | 'not_found'
  | 'invalidated'
  | 'other_repository'
  | 'expired'
  | 'production_deployed'
  | 'commit_unverifiable'
  | 'evidence_missing'
  | 'evidence_expired'
  | 'hash_mismatch';

export interface ReuseContext {
  store: Pick<MetadataStore, 'getBaselineCache' | 'invalidateBaselineCache' | 'getEvidence'>;
  blobs: BlobStore;
  fetch: typeof fetch;
  nowMs: number;
  repository: string;
  production: { url: string; sha: string | null };
  buildIdPath: string | undefined;
}

/** Look up and fully verify an entry. A failed check invalidates it, with the reason. */
export async function reuseBaseline(ctx: ReuseContext, key: string): Promise<{ hit: BaselineCacheEntry } | { miss: ReuseMiss }> {
  if (!ctx.production.sha) return { miss: 'no_production_commit' };
  const entry = await ctx.store.getBaselineCache(key);
  if (!entry) return { miss: 'not_found' };
  if (entry.invalidatedAt) return { miss: 'invalidated' };
  const invalidate = async (reason: ReuseMiss) => {
    await ctx.store.invalidateBaselineCache({ key }, reason);
    return { miss: reason } as const;
  };
  if (entry.repository !== ctx.repository) return { miss: 'other_repository' };
  if (Date.parse(entry.expiresAt) <= ctx.nowMs) return invalidate('expired');
  if (entry.productionCommit !== ctx.production.sha) return invalidate('production_deployed');
  // Production is asked again now: a deploy since discovery means the entry describes another build.
  const now = await productionCommitNow(ctx.fetch, ctx.production.url, ctx.buildIdPath);
  if (now === null) return { miss: 'commit_unverifiable' };
  if (now !== entry.productionCommit) {
    await ctx.store.invalidateBaselineCache({ repository: ctx.repository, productionCommitNot: now }, 'production_deployed');
    return { miss: 'production_deployed' };
  }
  for (const [evidenceId, sha] of Object.entries(entry.evidence)) {
    const item = await ctx.store.getEvidence(evidenceId);
    if (!item) return invalidate('evidence_missing');
    if (item.sha256 !== sha) return invalidate('hash_mismatch');
    if (evidenceExpiredAt(item) || (item.expiresAt && Date.parse(item.expiresAt) <= ctx.nowMs)) return invalidate('evidence_expired');
    try {
      await readVerified(ctx.blobs, item.sha256);
    } catch {
      return invalidate('hash_mismatch');
    }
  }
  return { hit: entry };
}

/** The entry to store for a complete production capture; null for a partial or failed one, which is never cached. */
export async function cacheEntryFor(input: {
  store: Pick<MetadataStore, 'getEvidence'>;
  key: string;
  repository: string;
  productionCommit: string;
  scenarioId: string;
  pass: number;
  originReviewId: string;
  run: { ref: { executionId: string; index: Record<string, string>; completed: boolean; navigationFailed: boolean; authChallenge: string | null }; gaps: unknown[] } & Record<string, unknown>;
  nowMs: number;
  ttlMs: number;
}): Promise<BaselineCacheEntry | null> {
  const { ref } = input.run;
  if (!ref.completed || ref.navigationFailed || ref.authChallenge || input.run.gaps.length > 0) return null;
  const evidence: Record<string, string> = {};
  let expiresMs = input.nowMs + input.ttlMs;
  for (const id of Object.values(ref.index)) {
    const item = await input.store.getEvidence(id);
    if (!item) return null;
    evidence[id] = item.sha256;
    // The entry never outlives the evidence it refers to.
    if (item.expiresAt) expiresMs = Math.min(expiresMs, Date.parse(item.expiresAt));
  }
  if (Object.keys(evidence).length === 0 || expiresMs <= input.nowMs) return null;
  const { dom: _inMemory, ...run } = input.run as Record<string, unknown>;
  return {
    key: input.key,
    repository: input.repository,
    productionCommit: input.productionCommit,
    scenarioId: input.scenarioId,
    pass: input.pass,
    originReviewId: input.originReviewId,
    originExecutionId: ref.executionId,
    createdAt: new Date(input.nowMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    run,
    evidence,
    invalidatedAt: null,
    invalidatedReason: null,
  };
}
