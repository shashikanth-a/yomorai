import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import type { PullRequestInfo } from '@yomorai/schemas';
import { blobStatus, reviewEvidence } from '@yomorai/storage';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { sampleConfig, SHA_BASE } from './review.ts';
import { serveVariant, type SampleServer } from './sample.ts';

/**
 * STORE-006 end to end: two pushes of one pull request against the real sample application in Chromium.
 * The second push reuses production's capture (production still reports the same commit through its
 * build identifier) and runs only the preview anew; the findings are unchanged.
 */

let browser: BrowserProvider;
let production: SampleServer;
const previews: SampleServer[] = [];
beforeAll(async () => {
  browser = localChromiumProvider();
  production = await serveVariant('baseline', SHA_BASE);
});
afterAll(async () => {
  for (const p of previews) await p.close();
  await production?.close();
  await browser?.close();
});

describe('production-baseline cache, end to end', () => {
  it('[STORE-006, STORE-010] a re-push with unchanged production reuses production, runs the preview again and lists the reused evidence', async () => {
    const executed: string[] = [];
    const counting: BrowserProvider = { name: browser.name, execute: (r) => (executed.push(r.environment), browser.execute(r)), close: async () => {} };
    const heads = ['b'.repeat(40), 'd'.repeat(40)];
    const preview = await serveVariant('runtime-error', heads[0]!);
    previews.push(preview);
    const config = sampleConfig({ production: production.url, preview: preview.url }, { routes: { framework: 'react-router', include: [{ path: '/products', critical: true }] } });
    const engine = await createLocalEngine({ repository: 'larkspur/shop', config, configVersion: 'test', browser: counting, actor: 'local:reviewer' });
    const review = async (headSha: string) => {
      executed.length = 0;
      const pr: PullRequestInfo = {
        repository: 'larkspur/shop',
        number: 12,
        title: 'Products page',
        body: 'Refactors the product list.',
        labels: [],
        author: 'dev-ada',
        baseRef: 'main',
        baseSha: SHA_BASE,
        headSha,
        isFork: false,
        isDraft: false,
        files: [],
      };
      const outcome = await engine.review({
        pr,
        deployments: {
          production: { environment: 'production', url: production.url, provider: 'static', deploymentId: 'prod', sha: SHA_BASE, source: 'test', readyAt: null },
          preview: { environment: 'preview', url: preview.url, provider: 'static', deploymentId: 'prev-' + headSha.slice(0, 7), sha: heads[0]!, source: 'test', readyAt: null },
        },
        only: { routes: ['/products'], categories: ['runtime', 'visual', 'dom'] },
      });
      expect(outcome.status, outcome.reason).toBe('succeeded');
      return { outcome, production: executed.filter((e) => e === 'production').length, preview: executed.filter((e) => e === 'preview').length };
    };
    const first = await review(heads[0]!);
    expect(first.production).toBeGreaterThan(0);
    const second = await review(heads[1]!);
    expect(second.production).toBe(0);
    expect(second.preview).toBe(first.preview);
    const reused = second.outcome.report!.scenarios.filter((s) => s.notes.some((n) => n.includes('production reused from review ' + first.outcome.reviewId)));
    expect(reused.length).toBeGreaterThan(0);
    // The conclusions are the same. Dynamic page content that changed in the time between the two captures
    // can only add environmental differences (masked dynamic regions), never a regression.
    const kinds = (r: typeof first) =>
      r.outcome
        .report!.findings.filter((f) => f.classification !== 'environmental_difference')
        .map((f) => f.category + ':' + f.observation.kind + ':' + f.classification)
        .sort();
    expect(kinds(second)).toEqual(kinds(first));
    expect(second.outcome.report!.conclusion).toBe(first.outcome.report!.conclusion);
    // STORE-010: the second review's own rows hold no production capture; read with the reuse, every
    // production item its findings cite is there, belongs to the first review and verifies against its blob.
    const secondReview = (await engine.store.getReview(second.outcome.reviewId))!;
    expect((await engine.store.listEvidence(secondReview.id, { environment: 'production' })).length).toBe(0);
    const listed = new Map((await reviewEvidence(engine.store, secondReview)).map((e) => [e.id, e]));
    const cited = second.outcome.report!.findings.flatMap((f) => f.productionEvidence);
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) {
      const item = listed.get(id);
      expect(item?.reviewId, id).toBe(first.outcome.reviewId);
      expect(await blobStatus(engine.deps.blobs, item!.sha256)).toBe('verified');
    }
    await engine.close();
  }, 300_000);
});
