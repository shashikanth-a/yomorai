import { describe, expect, it } from 'vitest';
import { ManualClock, SequentialIds, type BrowserProvider, type GitHubPort } from '@yomorai/core';
import type { EngineDeps } from '@yomorai/engine';
import { publisher } from '@yomorai/reporting';
import { RepoConfig, TestCandidate, type PullRequestInfo, type Scenario } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { tokenBrowser } from '../contracts/image-redaction-harness.ts';
import { classifier } from './scripted-review.ts';

/**
 * TESTGEN-005: test candidates never change the verdict, so they are generated after it is published. The
 * pull request's check run and comment do not wait for them and are not published again for them; the
 * candidates are stored and counted afterwards, and a failure to generate them leaves the verdict standing.
 */

const pr: PullRequestInfo = {
  repository: 'acme/shop',
  number: 3,
  title: 'Account page',
  body: 'Tidies the account page.',
  labels: [],
  author: 'dev-ada',
  baseRef: 'main',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  isFork: false,
  isDraft: false,
  files: [],
};
const deployments = {
  production: { environment: 'production' as const, url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: 'a'.repeat(40), source: 'test', readyAt: null },
  preview: { environment: 'preview' as const, url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
};
const config = () =>
  RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
    },
    routes: { framework: 'none', discover: [], include: [{ path: '/account', critical: true }] },
    defaultViewports: ['desktop-1440'],
    analysis: { visual: { dynamicDetectors: false } },
    cache: { productionTtlMinutes: 0 },
  });

/** Both environments render what production renders: nothing differs, so every compared run is verified (TESTGEN-001). */
function unchangedBrowser(): BrowserProvider {
  const inner = tokenBrowser();
  return { name: 'scripted', execute: async (req) => ({ ...(await inner.execute({ ...req, environment: 'production' })), environment: req.environment }), close: async () => {} };
}

function fakeGitHub() {
  const calls: { kind: 'check' | 'comment'; status?: string; conclusion?: string; body?: string }[] = [];
  const github = {
    upsertCheckRun: async (c: { status: string; conclusion?: string }) => (calls.push({ kind: 'check', status: c.status, ...(c.conclusion ? { conclusion: c.conclusion } : {}) }), 1),
    upsertComment: async (_repo: string, _pr: number, _marker: string, body: string) => (calls.push({ kind: 'comment', body }), 1),
  } as unknown as GitHubPort;
  return { github, calls };
}

const candidateOf = (reviewId: string, s: Scenario): TestCandidate =>
  TestCandidate.parse({
    id: 'tc_' + s.id,
    reviewId,
    scenarioId: s.id,
    name: 'keeps ' + s.route,
    route: s.route,
    preconditions: { viewport: s.viewport, authProfile: null, seedSets: [] },
    steps: s.steps,
    expectedOutcome: 'The page renders as observed.',
    preservedBehaviour: 'The page renders as observed.',
    evidenceRefs: ['ev_1'],
    code: "test('keeps', async () => {});",
    selfCheck: { status: 'passed', message: '' },
    state: 'proposed',
  });

type Generate = NonNullable<EngineDeps['generateTests']>;

async function setup(opts: { browser?: BrowserProvider; generate?: (engine: Awaited<ReturnType<typeof createLocalEngine>>) => Generate } = {}) {
  const { github, calls } = fakeGitHub();
  const publish = publisher(github);
  const events: string[] = [];
  const holder: { engine?: Awaited<ReturnType<typeof createLocalEngine>> } = {};
  const engine = await createLocalEngine({
    repository: 'acme/shop',
    config: config(),
    configVersion: 'test',
    browser: opts.browser ?? tokenBrowser(),
    models: { visual: null, reasoning: classifier().model },
    clock: new ManualClock(),
    ids: new SequentialIds(),
    actor: 'local:test',
    ...(opts.generate ? { generateTests: (ctx: Parameters<Generate>[0]) => opts.generate!(holder.engine!)(ctx) } : {}),
    publish: async (input) => {
      await publish(input);
      events.push(input.enrichment ? 'enrichment' : input.interim ? 'interim' : 'verdict');
    },
  });
  holder.engine = engine;
  return { engine, calls, events };
}

describe('test candidates after the verdict', () => {
  it('[TESTGEN-005, TESTGEN-001, LIFE-015] the verdict and its completed check run are published before test candidates are generated; they are stored and counted afterwards, with no further publication', async () => {
    let atGeneration: { checks: { status?: string }[]; comments: number; state: string | undefined } | null = null;
    let given: string[] = [];
    const { engine, calls, events } = await setup({
      browser: unchangedBrowser(),
      generate:
        (e) =>
        async ({ input, runs }) => {
          events.push('generate');
          atGeneration = {
            checks: calls.filter((c) => c.kind === 'check').map((c) => ({ ...(c.status ? { status: c.status } : {}) })),
            comments: calls.filter((c) => c.kind === 'comment').length,
            state: e.coordinator.getReview(input.reviewId)?.state,
          };
          given = runs.map((r) => r.scenario.route);
          await e.store.saveTestCandidates(runs.map((r) => candidateOf(input.reviewId, r.scenario)));
          return runs.length;
        },
    });
    const outcome = await engine.review({ pr, deployments, only: { categories: ['visual'] } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    // The verdict went out first; the generator ran while the review was still running.
    expect(events).toEqual(['verdict', 'generate']);
    expect(atGeneration).toEqual({ checks: [{ status: 'completed' }], comments: 1, state: 'running' });
    // TESTGEN-001: the verified run was given to the generator; its candidate is stored and counted.
    expect(given).toEqual(['/account']);
    expect(await engine.store.listTestCandidates({ reviewId: outcome.reviewId })).toHaveLength(1);
    expect((await engine.store.getReport(outcome.reviewId))!.testCandidates).toBe(1);
    expect(outcome.report!.testCandidates).toBe(1);
    // Neither the check run nor the comment was published again for the count.
    expect(calls.map((c) => c.kind)).toEqual(['check', 'comment']);
    const review = engine.coordinator.getReview(outcome.reviewId)!;
    expect(review.state).toBe('succeeded');
    // The stage comes after the publication, in the record as in time.
    expect(review.stages.slice(-2).map((s) => [s.stage, s.status])).toEqual([
      ['publish', 'succeeded'],
      ['generate_tests', 'succeeded'],
    ]);
    await engine.close();
  });

  it('[TESTGEN-005, LIFE-015] the published check run and comment are the same with a test generator and without one', async () => {
    const published = async (generate?: (engine: Awaited<ReturnType<typeof createLocalEngine>>) => Generate) => {
      const { engine, calls } = await setup({ browser: unchangedBrowser(), ...(generate ? { generate } : {}) });
      const outcome = await engine.review({ pr, deployments, only: { categories: ['visual'] } });
      expect(outcome.status, outcome.reason).toBe('succeeded');
      await engine.close();
      return { calls, conclusion: outcome.report!.conclusion };
    };
    const withTests = await published((e) => async ({ input, runs }) => {
      await e.store.saveTestCandidates(runs.map((r) => candidateOf(input.reviewId, r.scenario)));
      return runs.length;
    });
    const without = await published();
    expect(withTests.calls.map((c) => c.kind)).toEqual(['check', 'comment']);
    expect(withTests.calls).toEqual(without.calls);
    expect(withTests.conclusion).toBe(without.conclusion);
  });

  it('[TESTGEN-005, LIFE-015] a failing test generator leaves the published verdict standing: the review completes, nothing is published again, and the failure is recorded on the stage', async () => {
    const { engine, calls, events } = await setup({
      generate: () => async () => {
        events.push('generate');
        throw new Error('the self-check browser is gone');
      },
    });
    const outcome = await engine.review({ pr, deployments, only: { categories: ['visual'] } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    expect(events).toEqual(['verdict', 'generate']);
    expect(calls.map((c) => c.kind)).toEqual(['check', 'comment']);
    expect(calls[0]).toMatchObject({ status: 'completed' });
    const report = (await engine.store.getReport(outcome.reviewId))!;
    expect(report.conclusion).toBe(calls[0]!.conclusion);
    expect(report.testCandidates).toBe(0);
    const review = engine.coordinator.getReview(outcome.reviewId)!;
    expect(review.state).toBe('succeeded');
    expect(review.failure).toBeNull();
    expect(review.stages.find((s) => s.stage === 'generate_tests')).toMatchObject({
      status: 'failed',
      errorCode: 'internal',
      message: expect.stringContaining('test candidates were not generated'),
    });
    await engine.close();
  });
});
