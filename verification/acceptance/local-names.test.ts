/**
 * CLI-010: a local review is named after the repository, branch and head commit git reports, not
 * `local/review`, `#0` and `unknown`; reviews stored under `local/review` by earlier versions stay readable.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import type { MeResponse, Page, ReviewSummary } from '@yomorai/schemas';
import { readGit, repositoryFromDirectory, repositoryFromRemote, type GitRunner } from '../../apps/cli/src/git.ts';
import { LOCAL_REPOSITORY, runLocalReview } from '../../apps/cli/src/local.ts';
import { statusText } from '../../apps/cli/src/render.ts';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { startLocalServer } from '../../packages/adapters-node/src/server.ts';
import { renderText } from '../../packages/reporting/src/text.ts';
import { renderHtml } from '../../packages/reporting/src/html.ts';
import { sampleReport } from '../../packages/reporting/src/testing.ts';
import { sampleConfig, SHA_BASE, SHA_HEAD } from '../e2e/review.ts';

const tmp = mkdtempSync(join(tmpdir(), 'yomorai-local-names-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Runs git in a test repository with a fixed identity and no user or system configuration. */
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Ada Lovelace',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada Lovelace',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();

function repo(name: string, opts: { remote?: string; commit?: string; branch?: string } = {}): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '--initial-branch=' + (opts.branch ?? 'main'));
  if (opts.remote) git(dir, 'remote', 'add', 'origin', opts.remote);
  if (opts.commit) {
    writeFileSync(join(dir, 'index.html'), '<h1>shop</h1>');
    git(dir, 'add', 'index.html');
    git(dir, 'commit', '--quiet', '--no-gpg-sign', '-m', opts.commit, '-m', 'A body that is not the subject.');
  }
  return dir;
}

describe('the repository a local review is named after (CLI-010)', () => {
  it('[CLI-010] owner/name from https, ssh, git and scp-like remotes, on GitHub and other hosts; never the credentials', () => {
    const cases: [string, string][] = [
      ['https://github.com/acme/shop', 'acme/shop'],
      ['https://github.com/acme/shop.git', 'acme/shop'],
      ['https://github.com/acme/shop/', 'acme/shop'],
      ['https://x-access-token:ghs_secret123@github.com/acme/shop.git', 'acme/shop'],
      ['http://git.internal.example/acme/shop.git', 'acme/shop'],
      ['ssh://git@github.com/acme/shop.git', 'acme/shop'],
      ['ssh://git@github.example.com:2222/acme/shop.git', 'acme/shop'],
      ['git://github.com/acme/shop.git', 'acme/shop'],
      ['git@github.com:acme/shop.git', 'acme/shop'],
      ['github.com:acme/shop', 'acme/shop'],
      ['git@gitlab.com:group/sub-group/shop.git', 'sub-group/shop'],
      ['https://bitbucket.org/Acme_Team/my.shop.git', 'Acme_Team/my.shop'],
    ];
    for (const [remote, expected] of cases) {
      const named = repositoryFromRemote(remote);
      expect(named, remote).toBe(expected);
      expect(named).not.toContain('secret');
    }
  });

  it('[CLI-010] a local path, a file URL, a Windows path or a URL without owner and name is not a repository name', () => {
    for (const remote of [
      '/srv/git/shop.git',
      '../shop',
      'file:///srv/git/acme/shop.git',
      'C:\\repos\\acme\\shop',
      'https://github.com/shop',
      'https://github.com/',
      'not a url',
      'git@github.com:acme/sh op.git',
      'https://github.com/acme/..',
    ]) {
      expect(repositoryFromRemote(remote), remote).toBeNull();
    }
  });

  it('[CLI-010] a clone of acme/shop on branch hero-note: the repository, branch, and head commit author and subject', async () => {
    const dir = repo('clone', { remote: 'git@github.com:acme/shop.git', commit: 'Add a note to the hero', branch: 'hero-note' });
    expect(await readGit(dir)).toEqual({ repository: 'acme/shop', repositoryFrom: 'remote', branch: 'hero-note', author: 'Ada Lovelace', subject: 'Add a note to the hero' });
    // From a subdirectory the repository is the same; beside other remotes, origin is the one.
    mkdirSync(join(dir, 'src'));
    git(dir, 'remote', 'add', 'upstream', 'https://github.com/upstream-org/shop.git');
    expect((await readGit(join(dir, 'src'))).repository).toBe('acme/shop');
  });

  it('[CLI-010] without a remote, the directory name: local/<directory>', async () => {
    const dir = repo('My Shop!', { commit: 'First' });
    expect(await readGit(dir)).toEqual({ repository: 'local/My-Shop', repositoryFrom: 'directory', branch: 'main', author: 'Ada Lovelace', subject: 'First' });
    expect(repositoryFromDirectory('/home/ada/shop')).toBe('local/shop');
    expect(repositoryFromDirectory('/')).toBe('local/review');
  });

  it('[CLI-010] on a detached HEAD there is no branch; before the first commit no subject or author', async () => {
    const dir = repo('detached', { remote: 'https://github.com/acme/shop.git', commit: 'Pin the hero' });
    git(dir, 'checkout', '--quiet', '--detach', 'HEAD');
    expect(await readGit(dir)).toMatchObject({ repository: 'acme/shop', branch: null, subject: 'Pin the hero', author: 'Ada Lovelace' });
    const empty = repo('unborn', { remote: 'https://github.com/acme/shop.git' });
    expect(await readGit(empty)).toEqual({ repository: 'acme/shop', repositoryFrom: 'remote', branch: 'main', author: null, subject: null });
  });

  it('[CLI-010] without git, or outside a repository: the directory name and nothing else', async () => {
    const none: GitRunner = async () => null;
    expect(await readGit('/home/ada/shop', none)).toEqual({ repository: 'local/shop', repositoryFrom: 'directory', branch: null, author: null, subject: null });
    const outside = join(tmp, 'plain');
    mkdirSync(outside);
    // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temporary directory.
    process.env.GIT_CEILING_DIRECTORIES = tmp;
    try {
      expect(await readGit(outside)).toEqual({ repository: 'local/plain', repositoryFrom: 'directory', branch: null, author: null, subject: null });
    } finally {
      delete process.env.GIT_CEILING_DIRECTORIES;
    }
  });

  it('[CLI-010] git runs with fixed arguments; without origin the only other remote is used, and what git prints is kept to one line', async () => {
    const calls: string[][] = [];
    const fake: GitRunner = async (args) => {
      calls.push(args);
      const key = args.join(' ');
      if (key === 'remote') return 'upstream';
      if (key === 'remote get-url upstream') return 'git@github.com:acme/shop.git';
      if (key.startsWith('log ')) return 'Ada\u001b[31m Lovelace\u0000Fix\nthe\tcart';
      if (key.startsWith('symbolic-ref')) return 'cart-fix';
      return null;
    };
    expect(await readGit('/x/y', fake)).toEqual({ repository: 'acme/shop', repositoryFrom: 'remote', branch: 'cart-fix', author: 'Ada [31m Lovelace', subject: 'Fix the cart' });
    for (const args of calls) expect(args.every((a) => !a.includes(' ') || a.startsWith('--format='))).toBe(true);
  });
});

describe('local reviews in the reports and the dashboard (CLI-010)', () => {
  const browser: BrowserProvider = {
    name: 'unavailable',
    execute: async () => {
      throw new Error('no browser in this test');
    },
    close: async () => {},
  };
  let site: Server;
  let origin: string;
  beforeAll(async () => {
    site = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>shop</title><h1>shop</h1>'));
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
    origin = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => site.close(() => r())));

  it('[CLI-010] the text and HTML reports of a local review name the repository without #0', async () => {
    const report = sampleReport();
    const local = { ...report, target: { ...report.target, repository: 'acme/shop', prNumber: 0 } };
    const text = renderText(local);
    expect(text).toContain('acme/shop  commit');
    expect(text).not.toContain('#0');
    expect(renderHtml(local)).toContain('acme/shop · commit');
    expect(renderText(report)).toContain(report.target.repository + '#' + report.target.prNumber);
    expect(renderHtml(report)).toContain(report.target.repository + ' #' + report.target.prNumber);
  });

  it('[CLI-010] a local review records the commit author, and the dashboard lists it under acme/shop with its branch and subject; a stored local/review review is still listed', async () => {
    const dataDir = join(tmp, 'data');
    const config = sampleConfig({ production: origin, preview: origin });
    // A review stored by an earlier version, under local/review.
    const legacy = await createLocalEngine({ repository: LOCAL_REPOSITORY, config, configVersion: 'v1', dataDir, browser, actor: 'local:ada' });
    const old = legacy.coordinator.requestReview({
      pr: { number: 0, headSha: SHA_HEAD, baseSha: SHA_BASE, baseRef: 'unknown', author: 'unknown', isFork: false, isDraft: false, labels: [], seq: 1 },
      actor: 'local:ada',
      permission: 'admin',
      trigger: 'cli',
    });
    expect(old.ok).toBe(true);
    await legacy.close();

    const result = await runLocalReview({
      io: { env: {}, fetch },
      productionUrl: origin,
      previewUrl: origin,
      loaded: { config, version: 'v1' } as never,
      git: { repository: 'acme/shop', branch: 'hero-note', subject: 'Add a note to the hero', author: 'Ada Lovelace' },
      dataDir,
      noModels: true,
      performance: null,
      browser,
      actor: 'local:ada',
    });
    expect(result.repository).toBe('acme/shop');
    expect(result.reviewId).not.toBeNull();
    expect(result.review).toMatchObject({ author: 'Ada Lovelace', target: { repository: 'acme/shop', prNumber: 0 } });
    expect(statusText(result.review!, null, [])).toContain('acme/shop @ ');
    expect(statusText(result.review!, null, [])).not.toContain('#0');

    // The person running the review is never recorded as its author: the coordinator refuses self-approval.
    const self = await runLocalReview({
      io: { env: {}, fetch },
      productionUrl: origin,
      previewUrl: origin,
      loaded: { config, version: 'v1' } as never,
      git: { repository: 'acme/shop', branch: null, subject: null, author: 'local:ada' },
      dataDir,
      noModels: true,
      performance: null,
      browser,
      actor: 'local:ada',
    });
    expect(self.review?.author).toBe('unknown');

    const engine = await createLocalEngine({ repository: 'acme/shop', config, configVersion: 'v1', dataDir, browser, actor: 'local:ada' });
    const server = await startLocalServer({ engine, port: 0, actor: 'local:ada', readOnlyRepositories: [LOCAL_REPOSITORY] });
    try {
      const get = async <T>(path: string, init: RequestInit = {}) => {
        const res = await fetch(server.url + path, { ...init, headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json' } });
        return { status: res.status, body: (await res.json()) as T };
      };
      const me = (await get<MeResponse>('/api/me')).body;
      expect(me.repositories).toEqual([
        { repository: 'acme/shop', permission: 'admin', canApprove: true },
        { repository: LOCAL_REPOSITORY, permission: 'read', canApprove: false },
      ]);
      const listed = (await get<Page<ReviewSummary>>('/api/repos/acme/shop/reviews')).body.items;
      const named = listed.find((s) => s.id === result.reviewId)!;
      expect(named).toMatchObject({ repository: 'acme/shop', prNumber: 0, prTitle: 'Add a note to the hero', branch: 'hero-note', author: 'Ada Lovelace' });
      expect(listed.find((s) => s.id === self.reviewId)).toMatchObject({ prTitle: null, branch: null, author: 'unknown' });

      const older = (await get<Page<ReviewSummary>>('/api/repos/local/review/reviews')).body.items;
      expect(older.map((s) => s.id)).toEqual([old.ok ? old.reviewId : '']);
      expect(older[0]).toMatchObject({ repository: LOCAL_REPOSITORY, prTitle: null, branch: null });
      expect((await get('/api/reviews/' + older[0]!.id)).status).toBe(200);
      // Read-only: nothing is approved, cancelled or started there.
      expect((await get('/api/reviews/' + older[0]!.id + '/approve', { method: 'POST', body: JSON.stringify({ sha: SHA_HEAD }) })).status).toBe(403);
      expect((await get('/api/reviews/' + older[0]!.id + '/cancel', { method: 'POST', body: '{}' })).status).toBe(403);
      expect((await get('/api/repos/local/review/reviews', { method: 'POST', body: JSON.stringify({ prNumber: 1 }) })).status).toBe(403);
    } finally {
      await server.close();
      await engine.close();
    }

    // Without it, the older repository is not served.
    const plain = await createLocalEngine({ repository: 'acme/shop', config, configVersion: 'v1', dataDir, browser });
    const bare = await startLocalServer({ engine: plain, port: 0 });
    try {
      expect((await fetch(bare.url + '/api/repos/local/review/reviews', { headers: { authorization: 'Bearer ' + bare.token } })).status).toBe(404);
    } finally {
      await bare.close();
      await plain.close();
    }
    expect(basename(dataDir)).toBe('data');
  }, 120_000);
});
