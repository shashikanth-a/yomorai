import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { NO_TOKEN_FORK } from '../../apps/github-action/src/forward.ts';
import type { ActionIo } from '../../apps/github-action/src/io.ts';
import { interpret, reviewArguments } from '../../apps/github-action/src/local.ts';
import { lintWorkflow } from '../../apps/github-action/src/lint-workflow.ts';
import { twinOfRootAction } from '../../scripts/action-twin.ts';
import { run } from '../../apps/github-action/src/run.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(root + path, 'utf8');

const UNSAFE_TARGET_CHECKOUT = `
on: pull_request_target
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - run: echo checked out
        env:
          DEPLOY_KEY: \${{ secrets.DEPLOY_KEY }}
`;

const UNSAFE_BUILD_WITH_SECRETS = `
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      NPM_TOKEN: \${{ secrets.NPM_TOKEN }}
    steps:
      - uses: actions/checkout@v5
        with:
          ref: refs/pull/\${{ github.event.number }}/head
      - run: npm ci
      - run: npm run build
`;

const UNSAFE_ACTION_IN_TARGET = `
on:
  pull_request_target:
    types: [opened, synchronize]
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: acme/yomorai/apps/github-action@0123456789abcdef0123456789abcdef01234567
        with:
          url: https://yomorai.example.com
          token: \${{ secrets.YOMORAI_TOKEN }}
`;

interface Captured {
  io: ActionIo;
  lines: string[];
  files: Record<string, string>;
  calls: { url: string; init: RequestInit | undefined }[];
}

function fakeIo(env: Record<string, string | undefined>, event: unknown, respond?: (url: string, init: RequestInit | undefined) => Response): Captured {
  const lines: string[] = [];
  const files: Record<string, string> = { '/event.json': JSON.stringify(event) };
  const calls: Captured['calls'] = [];
  const io: ActionIo = {
    env: { GITHUB_REPOSITORY: 'acme/shop', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '/event.json', GITHUB_OUTPUT: '/output', GITHUB_STEP_SUMMARY: '/summary', ...env },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (!respond) throw new Error('unexpected network call to ' + url);
      return respond(url, init);
    }) as typeof fetch,
    log: (line) => void lines.push(line),
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error('no such file ' + path);
      return text;
    },
    appendFile: (path, text) => void (files[path] = (files[path] ?? '') + text),
  };
  return { io, lines, files, calls };
}

const forkEvent = { number: 12, pull_request: { number: 12, head: { repo: { full_name: 'stranger/shop' } } } };
const sameRepoEvent = { number: 12, pull_request: { number: 12, head: { repo: { full_name: 'acme/shop' } } } };
const noCli = async () => {
  throw new Error('the CLI must not run in forward mode');
};

describe('GitHub Action', () => {
  it('[DEPLOYOPS-004] the example workflow passes the workflow checker', () => {
    expect(lintWorkflow(read('examples/workflows/yomorai.yml'))).toEqual([]);
  });

  it('[DEPLOYOPS-004] the example workflow triggers on pull_request only and pins the action to a full commit', () => {
    const workflow = parse(read('examples/workflows/yomorai.yml')) as { on: Record<string, unknown>; jobs: Record<string, { steps: { uses?: string }[] }> };
    expect(Object.keys(workflow.on)).toEqual(['pull_request']);
    const uses = Object.values(workflow.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter((u): u is string => Boolean(u)));
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });

  it('[DEPLOYOPS-004] pull_request_target with a checkout of the head in a job holding secrets is rejected', () => {
    const v = lintWorkflow(UNSAFE_TARGET_CHECKOUT);
    expect(v.map((x) => x.rule)).toContain('pull-request-target-head-checkout');
    expect(v.find((x) => x.rule === 'pull-request-target-head-checkout')).toMatchObject({ job: 'test', step: 0 });
  });

  it('[DEPLOYOPS-004] a checkout of the head followed by install and build in a job with secrets is rejected', () => {
    const v = lintWorkflow(UNSAFE_BUILD_WITH_SECRETS);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ rule: 'head-code-executed-with-secrets', job: 'build', step: 1 });
  });

  it('[DEPLOYOPS-004] the Yomorai action given secrets in a pull_request_target workflow is rejected', () => {
    const v = lintWorkflow(UNSAFE_ACTION_IN_TARGET);
    expect(v.map((x) => x.rule)).toEqual(['yomorai-action-in-pull-request-target']);
  });

  it("[DEPLOYOPS-004] the root form of the action is recognised too, and a repository's own `uses: ./` is not taken for it", () => {
    const root = UNSAFE_ACTION_IN_TARGET.replace('acme/yomorai/apps/github-action@', 'acme/yomorai@');
    expect(lintWorkflow(root).map((x) => x.rule)).toEqual(['yomorai-action-in-pull-request-target']);
    expect(lintWorkflow(UNSAFE_ACTION_IN_TARGET.replace(/uses: acme\/yomorai\/apps\/github-action@\w+/, 'uses: ./')).map((x) => x.rule)).not.toContain('yomorai-action-in-pull-request-target');
  });

  it('[DEPLOYOPS-004] apps/github-action/action.yml is the root action.yml with its paths one level down', () => {
    expect(read('apps/github-action/action.yml')).toBe(twinOfRootAction(read('action.yml')));
  });

  it('[DEPLOYOPS-004] a pull_request workflow that checks out the head but holds no secrets is not flagged', () => {
    const safe = UNSAFE_BUILD_WITH_SECRETS.replace(/ {4}env:\n {6}NPM_TOKEN: .*\n/, '');
    expect(safe).not.toContain('secrets.');
    expect(lintWorkflow(safe)).toEqual([]);
  });

  it('[DEPLOYOPS-004] action.yml refuses pull_request_target and its local mode checks out only the default branch', () => {
    const action = parse(read('action.yml')) as { runs: { using: string; steps: { if?: string; uses?: string; with?: Record<string, unknown>; run?: string }[] } };
    expect(action.runs.using).toBe('composite');
    const guard = action.runs.steps[0]!;
    expect(guard.if).toBe("github.event_name == 'pull_request_target'");
    expect(guard.run).toContain('exit 1');
    const checkouts = action.runs.steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]!.with).toMatchObject({ ref: '${{ github.event.repository.default_branch }}', 'persist-credentials': false });
    expect(JSON.stringify(action)).not.toMatch(/pull_request\.head|head_ref|refs\/pull/);
  });

  it('[DEPLOYOPS-004] forward mode on a fork pull request without a token exits neutrally, says how to start the review, and makes no network call', async () => {
    const c = fakeIo({ YOMORAI_INPUT_URL: 'https://yomorai.example.com', YOMORAI_INPUT_TOKEN: '' }, forkEvent);
    const result = await run(c.io, noCli);
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toEqual({ 'review-id': '', conclusion: 'skipped' });
    expect(result.message).toBe(NO_TOKEN_FORK);
    expect(c.lines.join('\n')).toContain('/yomorai review');
    expect(c.calls).toEqual([]);
    expect(c.files['/output']).toBe('review-id=\nconclusion=skipped\n');
  });

  it('[DEPLOYOPS-004] forward mode with a token sends only the pull request number, with the token as a bearer header', async () => {
    const c = fakeIo({ YOMORAI_INPUT_URL: 'https://yomorai.example.com/', YOMORAI_INPUT_TOKEN: 'yt_test_token_value' }, sameRepoEvent, () =>
      Response.json({ reviewId: 'rev_1', created: true, state: 'pending_approval' }),
    );
    const result = await run(c.io, noCli);
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toEqual({ 'review-id': 'rev_1', conclusion: 'pending_approval' });
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]!.url).toBe('https://yomorai.example.com/api/repos/acme/shop/reviews');
    expect(c.calls[0]!.init?.method).toBe('POST');
    expect(JSON.parse(String(c.calls[0]!.init?.body))).toEqual({ prNumber: 12 });
    expect((c.calls[0]!.init?.headers as Record<string, string>).authorization).toBe('Bearer yt_test_token_value');
    expect(result.message).toContain('approves');
    // The token is masked in the log and never written to an output or the summary.
    expect(c.lines).toContain('::add-mask::yt_test_token_value');
    expect(c.files['/output'] + c.files['/summary']!).not.toContain('yt_test_token_value');
  });

  it('[DEPLOYOPS-004] the scripts refuse to run on pull_request_target, before reading any input', async () => {
    const c = fakeIo({ GITHUB_EVENT_NAME: 'pull_request_target', YOMORAI_INPUT_TOKEN: 'yt_test_token_value', YOMORAI_INPUT_URL: 'https://yomorai.example.com' }, sameRepoEvent);
    const result = await run(c.io, noCli);
    expect(result.exitCode).toBe(1);
    expect(c.calls).toEqual([]);
  });

  it('[DEPLOYOPS-004] local mode passes only deployed URLs and the default-branch configuration to the CLI', async () => {
    const c = fakeIo(
      {
        YOMORAI_INPUT_MODE: 'local',
        YOMORAI_INPUT_PRODUCTION_URL: 'https://app.example.com',
        YOMORAI_INPUT_PREVIEW_URL: 'https://preview.example.com/',
        YOMORAI_INPUT_ROUTES: '/,/pricing',
        YOMORAI_INPUT_CONFIG_FILE: '/work/.yomorai-default-branch/yomorai.config.yaml',
      },
      sameRepoEvent,
    );
    const seen: string[][] = [];
    const result = await run(c.io, async (args) => {
      seen.push(args);
      return { code: 1, stdout: JSON.stringify({ reviewId: 'rev_local', failOn: 'high', findings: [{ classification: 'confirmed_regression' }], failingFindingIds: ['F-1'] }) };
    });
    expect(seen).toEqual([
      [
        'review',
        '--production',
        'https://app.example.com',
        '--preview',
        'https://preview.example.com',
        '--json',
        '--routes',
        '/,/pricing',
        '--config',
        '/work/.yomorai-default-branch/yomorai.config.yaml',
        '--no-models',
      ],
    ]);
    expect(result).toMatchObject({ exitCode: 1, outputs: { 'review-id': 'rev_local', conclusion: 'failure' } });
    expect(c.calls).toEqual([]);
  });

  it('[DEPLOYOPS-004] local mode maps CLI exit codes to the step result according to fail-on', () => {
    expect(interpret({ code: 0, stdout: '{"reviewId":"r","conclusion":"success"}' }, { failOn: 'findings' }).exitCode).toBe(0);
    expect(interpret({ code: 1, stdout: '{}' }, { failOn: 'never' }).exitCode).toBe(0);
    expect(interpret({ code: 3, stdout: '{}' }, { failOn: 'findings' })).toMatchObject({ exitCode: 0, outputs: { conclusion: 'incomplete' } });
    expect(interpret({ code: 3, stdout: '{}' }, { failOn: 'incomplete' }).exitCode).toBe(1);
    expect(interpret({ code: 2, stdout: '{}' }, { failOn: 'never' })).toMatchObject({ exitCode: 1, outputs: { conclusion: 'error' } });
  });

  it('[DEPLOYOPS-004, CLI-007] a review that finished but compared nothing says so, with its reasons, safe for the log', () => {
    const stdout = JSON.stringify({ reviewId: 'r', status: 'succeeded', partial: true, partialReasons: ['2 scenario(s) did not run in both environments', '::error::injected\nline'] });
    const r = interpret({ code: 3, stdout }, { failOn: 'findings' });
    expect(r).toMatchObject({ exitCode: 0, outputs: { conclusion: 'incomplete' } });
    expect(r.message).toContain('compared no page in both environments');
    expect(r.message).toContain('2 scenario(s) did not run in both environments');
    expect(r.message).not.toContain('::');
    expect(r.message).not.toContain('\n');
    expect(r.message).not.toContain('did not finish');
  });

  it('[DEPLOYOPS-004] local mode refuses URLs with credentials and non-https URLs', () => {
    const c = fakeIo({}, sameRepoEvent);
    const base = { mode: 'local' as const, url: '', token: '', prNumber: null, categories: '', routes: '', viewports: '', configFile: '', models: false, failOn: 'findings' as const };
    expect(() => reviewArguments(c.io, { ...base, productionUrl: 'https://user:pw@app.example.com', previewUrl: 'https://p.example.com' })).toThrow(/credentials/);
    expect(() => reviewArguments(c.io, { ...base, productionUrl: 'http://app.example.com', previewUrl: 'https://p.example.com' })).toThrow(/https/);
  });
});
