/** Runs a full local review of one sample-application variant against the baseline. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserProvider, ModelProvider, PerformanceProvider } from '@yomorai/core';
import type { Publisher, ReviewOutcome } from '@yomorai/engine';
import { RepoConfig, type ChangedFile, type PullRequestInfo, type RepoConfigInput, type Category } from '@yomorai/schemas';
import type { Logger, Tracer } from '@yomorai/telemetry';
import { createLocalEngine, type LocalEngine } from '../../packages/adapters-node/src/local.ts';
import { serveVariant, type SampleServer } from './sample.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const appSrc = join(root, 'apps', 'sample-app');
const variantsDir = join(root, 'fixtures', 'variants');
export const SHA_BASE = 'a'.repeat(40);
export const SHA_HEAD = 'b'.repeat(40);

function readTree(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && name !== 'dist') readTree(p, base, out);
    } else if (/\.(tsx?|jsx?|css|json|md|html)$/.test(name)) out[relative(base, p).split('\\').join('/')] = readFileSync(p, 'utf8');
  }
  return out;
}

/** A minimal line diff, enough for the patch text a pull request carries. */
function patchOf(before: string | undefined, after: string): string {
  const a = new Set((before ?? '').split('\n'));
  const b = new Set(after.split('\n'));
  return [
    ...(before ?? '')
      .split('\n')
      .filter((l) => !b.has(l))
      .map((l) => '-' + l),
    ...after
      .split('\n')
      .filter((l) => !a.has(l))
      .map((l) => '+' + l),
  ].join('\n');
}

export interface VariantReview {
  outcome: ReviewOutcome & { reviewId: string };
  engine: LocalEngine;
  production: SampleServer;
  preview: SampleServer;
  pr: PullRequestInfo;
  /** The source tree the review read: the base application with the variant's overlay. */
  tree: Record<string, string>;
  expected: { findings: { category: string; kind: string; route: string; classification: string }[]; noOtherFindingsAbove?: string };
  close(): Promise<void>;
}

export function sampleConfig(servers: { production: string; preview: string }, over: Partial<RepoConfigInput> = {}): RepoConfig {
  return RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: [new URL(servers.production).origin], discovery: [{ type: 'static', url: servers.production }], readiness: { buildIdPath: '/build-id' } },
      preview: { origins: [new URL(servers.preview).origin], discovery: [{ type: 'static', url: servers.preview }], readiness: { buildIdPath: '/build-id' } },
    },
    routes: { framework: 'react-router', include: [{ path: '/products/stoneware-mug' }] },
    defaultViewports: ['desktop-1440'],
    ...over,
  });
}

export async function reviewVariant(
  name: string,
  opts: {
    browser?: BrowserProvider;
    models?: { visual?: ModelProvider | null; reasoning?: ModelProvider | null } | ((pr: PullRequestInfo) => { visual?: ModelProvider | null; reasoning?: ModelProvider | null });
    performance?: PerformanceProvider | null;
    config?: Partial<RepoConfigInput>;
    only?: { categories?: Category[]; routes?: string[]; viewports?: string[] };
    logger?: Logger;
    tracer?: Tracer;
    /** Generate test candidates from verified scenarios. */
    tests?: boolean;
    /** Commit ids for the two builds; defaults to SHA_BASE / SHA_HEAD. */
    shas?: { base: string; head: string };
    /** Receives every publication of the report (PERF-006: interim and final). */
    publish?: Publisher;
  } = {},
): Promise<VariantReview> {
  const shaBase = opts.shas?.base ?? SHA_BASE,
    shaHead = opts.shas?.head ?? SHA_HEAD;
  const [production, preview] = await Promise.all([serveVariant('baseline', shaBase), serveVariant(name, shaHead)]);
  const base = readTree(appSrc);
  const overlay = readTree(join(variantsDir, name, 'overlay'));
  const meta = JSON.parse(readFileSync(join(variantsDir, name, 'pr.json'), 'utf8')) as { number: number; title: string; body: string; labels: string[]; author: string };
  const files: ChangedFile[] = Object.entries(overlay).map(([path, content]) => {
    const patch = patchOf(base[path], content);
    return {
      path,
      status: base[path] === undefined ? 'added' : 'modified',
      additions: patch.split('\n').filter((l) => l.startsWith('+')).length,
      deletions: patch.split('\n').filter((l) => l.startsWith('-')).length,
      patch,
    };
  });
  const pr: PullRequestInfo = {
    repository: 'larkspur/shop',
    number: meta.number,
    title: meta.title,
    body: meta.body,
    labels: meta.labels,
    author: meta.author,
    baseRef: 'main',
    baseSha: shaBase,
    headSha: shaHead,
    isFork: false,
    isDraft: false,
    files,
  };
  const config = sampleConfig({ production: production.url, preview: preview.url }, opts.config);
  const models = typeof opts.models === 'function' ? opts.models(pr) : opts.models;
  const engine = await createLocalEngine({
    repository: pr.repository,
    config,
    configVersion: 'test',
    actor: 'local:reviewer',
    ...(opts.browser ? { browser: opts.browser } : {}),
    ...(models ? { models } : {}),
    ...(opts.performance !== undefined ? { performance: opts.performance } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.tracer ? { tracer: opts.tracer } : {}),
    ...(opts.tests ? { tests: true } : {}),
    ...(opts.publish ? { publish: opts.publish } : {}),
  });
  const deployment = (environment: 'production' | 'preview', s: SampleServer, sha: string) => ({
    environment,
    url: s.url,
    provider: 'static',
    deploymentId: environment + '-' + name,
    sha,
    source: 'test',
    readyAt: null,
  });
  const tree = { ...base, ...overlay };
  const outcome = await engine.review({
    pr,
    deployments: { production: deployment('production', production, shaBase), preview: deployment('preview', preview, shaHead) },
    files: tree,
    ...(opts.only ? { only: opts.only } : {}),
  });
  const expected = JSON.parse(readFileSync(join(variantsDir, name, 'expected.json'), 'utf8')) as VariantReview['expected'];
  return { outcome, engine, production, preview, pr, tree, expected, close: async () => void (await Promise.all([engine.close(), production.close(), preview.close()])) };
}
