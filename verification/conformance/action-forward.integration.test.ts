/**
 * The GitHub Action in forward mode against the deployment's real API
 * (DEPLOYOPS-004): the action's entry point, the API application, the
 * Worker's API host and repository agent, over SQLite and FakeGitHub. Only
 * the HTTP hop between the runner and the deployment is in-process.
 */
import { describe, expect, it } from 'vitest';
import { createApi } from '@yomorai/api';
import { ManualClock, SequentialIds } from '@yomorai/core';
import { FakeGitHub } from '@yomorai/github';
import { CHECK_NAME } from '@yomorai/reporting';
import { sha256Hex } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { noopLogger } from '@yomorai/telemetry';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';
import type { ActionIo } from '../../apps/github-action/src/io.ts';
import { run } from '../../apps/github-action/src/run.ts';
import { createWorkerHost } from '../../apps/worker/src/host.ts';
import { memoryKv } from '../../apps/worker/src/kv.ts';
import { installationKey } from '../../apps/worker/src/repo-config.ts';
import { RepoCore } from '../../apps/worker/src/repo-core.ts';
import type { Sessions } from '../../apps/worker/src/session.ts';
import { sha } from '../../packages/core/src/testing.ts';

const REPO = 'acme/shop';
const DEPLOYMENT = 'https://yomorai.example.com';
const CONFIG = [
  'version: 1',
  'environments:',
  '  production:',
  '    origins: ["https://app.example.com"]',
  '    discovery: [{ type: static, url: "https://app.example.com" }]',
  '  preview:',
  '    origins: ["https://preview.example.com"]',
  '    discovery: [{ type: static, url: "https://preview.example.com" }]',
  // DEPLOY-008: a hosted deployment runs a static preview only when it can verify its commit.
  '    readiness: { buildIdPath: /build-id }',
  'routes: { discover: [], include: [{ path: /, critical: true }] }',
  'defaultViewports: [desktop-1440]',
  '',
].join('\n');

async function deployment() {
  const clock = new ManualClock();
  const driver = nodeSqliteDriver(':memory:');
  const store = new SqlMetadataStore(driver, { clock });
  await store.migrate();
  const github = new FakeGitHub().setRepository(REPO, { isOrgRepo: true, defaultBranch: 'main' });
  github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG });
  github.setPermission(REPO, 'maint-mia', 'maintain');
  await store.putState(installationKey(REPO), '42');
  const workflows: string[] = [];
  const agent = new RepoCore({ kv: memoryKv(new Map()), store, clock, ids: new SequentialIds(), logger: noopLogger, startWorkflow: async (r) => void workflows.push(r.id), broadcast: () => {} });
  // No browser session: the runner authenticates with an API token only.
  const sessions = { authenticate: async () => null } as unknown as Sessions;
  const host = createWorkerHost({
    store,
    blobs: { put: async () => ({ created: true }), get: async () => null, has: async () => false, delete: async () => {} },
    clock,
    logger: noopLogger,
    sessions,
    settings: {},
    agent: () => agent,
    ledgerUsage: async () => ({}),
    githubFor: async () => github,
    has: { browser: true, ai: false, performance: false },
    dashboardUrl: DEPLOYMENT,
  });
  const api = createApi(host);
  const token = async (scopes: ('read' | 'review' | 'approve')[]) => {
    const secret = 'yom_' + 'c'.repeat(32) + scopes.join('');
    await store.putApiToken({
      id: 'tok_' + scopes.join('_'),
      repository: REPO,
      name: 'ci-' + scopes.join('-'),
      tokenHash: await sha256Hex(secret),
      scopes,
      createdAt: new Date(clock.now()).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    });
    return secret;
  };
  return { store, github, agent, workflows, api, token, driver };
}

function actionIo(env: Record<string, string>, event: unknown, api: { fetch(r: Request): Response | Promise<Response> }) {
  const lines: string[] = [];
  const files: Record<string, string> = { '/event.json': JSON.stringify(event) };
  const requests: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  const io: ActionIo = {
    env: { GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '/event.json', GITHUB_OUTPUT: '/output', GITHUB_STEP_SUMMARY: '/summary', ...env },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(String(input), init);
      requests.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.clone().text() });
      return api.fetch(request);
    }) as typeof fetch,
    log: (line) => void lines.push(line),
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error('no such file ' + path);
      return text;
    },
    appendFile: (path, text) => void (files[path] = (files[path] ?? '') + text),
  };
  return { io, lines, files, requests };
}

const forkEvent = { number: 12, pull_request: { number: 12, head: { repo: { full_name: 'stranger/shop', fork: true } } } };
const noCli = async () => {
  throw new Error('the CLI must not run in forward mode');
};

describe('the action forwarding a fork pull request to the deployment', () => {
  it('[DEPLOYOPS-004] the deployment creates a review that waits for approval; nothing runs, and the action reports pending_approval', async () => {
    const d = await deployment();
    d.github.setPullRequest({ repository: REPO, number: 12, headSha: sha(1), baseSha: sha(0), title: 'Fix typo', author: 'stranger', isFork: true, open: true, updatedAtMs: Date.UTC(2026, 10, 30) });
    const secret = await d.token(['review']);
    const a = actionIo({ YOMORAI_INPUT_URL: DEPLOYMENT, YOMORAI_INPUT_TOKEN: secret }, forkEvent, d.api);

    const result = await run(a.io, noCli);
    expect(result.exitCode).toBe(0);
    expect(result.outputs.conclusion).toBe('pending_approval');
    expect(result.message).toContain('Nothing runs until a maintainer approves the head commit');
    // One request, carrying the pull request number and nothing that came from the pull request.
    expect(a.requests).toHaveLength(1);
    expect(a.requests[0]).toMatchObject({ method: 'POST', url: DEPLOYMENT + '/api/repos/' + REPO + '/reviews' });
    expect(JSON.parse(a.requests[0]!.body)).toEqual({ prNumber: 12 });

    const review = (await d.agent.getReview(result.outputs['review-id']))!;
    expect(review).toMatchObject({ state: 'pending_approval', approval: null, target: { headSha: sha(1) } });
    expect(d.workflows).toEqual([]);
    // The approval flow takes over: an action_required check on the head commit.
    const checks = d.github.checkRuns.filter((c) => c.headSha === sha(1) && c.name === CHECK_NAME);
    expect(checks.at(-1)).toMatchObject({ conclusion: 'action_required' });
    // The configuration in force is the default branch's; nothing was read from the fork's head.
    expect(await d.store.getConfig(REPO)).toMatchObject({ author: 'default-branch' });
    expect(a.files['/output']).toBe('review-id=' + review.id + '\nconclusion=pending_approval\n');
    expect(a.files['/output']! + (a.files['/summary'] ?? '')).not.toContain(secret);
    d.driver.close?.();
  });

  it('[DEPLOYOPS-004] the token the workflow holds cannot approve its own review; only a maintainer can, and only then does execution start', async () => {
    const d = await deployment();
    d.github.setPullRequest({ repository: REPO, number: 12, headSha: sha(1), baseSha: sha(0), title: 'Fix typo', author: 'stranger', isFork: true, open: true, updatedAtMs: Date.UTC(2026, 10, 30) });
    const secret = await d.token(['review']);
    const a = actionIo({ YOMORAI_INPUT_URL: DEPLOYMENT, YOMORAI_INPUT_TOKEN: secret }, forkEvent, d.api);
    const reviewId = (await run(a.io, noCli)).outputs['review-id'];

    // PR-controlled code holding the workflow's token tries to approve.
    const attempt = await d.api.fetch(
      new Request(DEPLOYMENT + '/api/reviews/' + reviewId + '/approve', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
        body: JSON.stringify({ sha: sha(1) }),
      }),
    );
    expect(attempt.status).toBe(403);
    expect((await d.agent.getReview(reviewId))!.state).toBe('pending_approval');
    expect(d.workflows).toEqual([]);

    // A maintainer approves the exact commit; the review starts once.
    const approved = await d.agent.approve({ prNumber: 12, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel: 'comment' });
    expect(approved.ok).toBe(true);
    expect((await d.agent.startExecution(reviewId)).ok).toBe(true);
    expect(d.workflows).toEqual([reviewId]);
    d.driver.close?.();
  });
});
