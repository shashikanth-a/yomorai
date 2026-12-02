/**
 * CLI-010 through the published entry point: `yomorai review` in a clone of acme/shop on branch hero-note records
 * the review under acme/shop with the branch, the head commit's subject and author, and `yomorai serve` lists it
 * so, beside a review an earlier version stored as `local/review`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MeResponse, Page, ReviewSummary } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { sampleConfig, SHA_BASE } from '../e2e/review.ts';
import { serveVariant, type SampleServer } from '../e2e/sample.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yomorai-local-names-'));
const env = {
  PATH: process.env.PATH ?? '',
  HOME: join(dir, 'home'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Ada Lovelace',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada Lovelace',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
  ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
let site: SampleServer;

beforeAll(async () => {
  site = await serveVariant('baseline', SHA_BASE);
  git('init', '--quiet', '--initial-branch=hero-note');
  git('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  writeFileSync(join(dir, 'README.md'), 'shop\n');
  git('add', 'README.md');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'Add a note to the hero');
}, 240_000);

afterAll(async () => {
  await site?.close();
  rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [join(root, 'apps/cli/src/bin.ts'), ...args], { cwd: dir, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

describe('a local review in a clone (CLI-010)', () => {
  it('[CLI-010] is recorded under the remote repository with the branch, commit subject and author, and served beside an older local/review review', async () => {
    const dataDir = join(dir, '.yomorai', 'data');
    // A review stored by an earlier version: under local/review, #0, by unknown.
    const legacy = await createLocalEngine({ repository: 'local/review', config: sampleConfig({ production: site.url, preview: site.url }), configVersion: 'old', dataDir });
    legacy.coordinator.requestReview({
      pr: { number: 0, headSha: SHA_BASE, baseSha: SHA_BASE, baseRef: 'unknown', author: 'unknown', isFork: false, isDraft: false, labels: [], seq: 1 },
      actor: 'local:ada',
      permission: 'admin',
      trigger: 'cli',
    });
    await legacy.close();

    const run = await cli(['review', '--production', site.url, '--preview', site.url, '--routes', '/', '--categories', 'dom', '--viewports', 'desktop-1440', '--no-models', '--json']);
    const out = JSON.parse(run.stdout) as { reviewId: string; repository: string; branch: string | null; commit: { author: string | null; subject: string | null } };
    expect(out, run.stderr).toMatchObject({ repository: 'acme/shop', branch: 'hero-note', commit: { author: 'Ada Lovelace', subject: 'Add a note to the hero' } });

    const status = await cli(['status', out.reviewId]);
    expect(status.stdout).toContain('Review ' + out.reviewId + ' · acme/shop @ ');
    expect(status.stdout).not.toContain('local/review');

    await cli(['init']);
    const child = spawn('node', [join(root, 'apps/cli/src/bin.ts'), 'serve', '--port', '0', '--json'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let text = '';
      let err = '';
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      const info = await new Promise<{ url: string; token: string }>((done, reject) => {
        const timer = setTimeout(() => reject(new Error('serve printed nothing within 60 s: ' + err)), 60_000);
        child.on('exit', (code) => reject(new Error(`serve exited (${code}): ${err}`)));
        child.stdout.on('data', (b: Buffer) => {
          text += b.toString();
          try {
            done(JSON.parse(text));
            clearTimeout(timer);
          } catch {}
        });
      });
      const get = async <T>(path: string) => (await (await fetch(info.url + path, { headers: { authorization: 'Bearer ' + info.token } })).json()) as T;
      expect((await get<MeResponse>('/api/me')).repositories.map((r) => [r.repository, r.permission])).toEqual([
        ['acme/shop', 'admin'],
        ['local/review', 'read'],
      ]);
      const [summary] = (await get<Page<ReviewSummary>>('/api/repos/acme/shop/reviews')).items;
      expect(summary).toMatchObject({ id: out.reviewId, repository: 'acme/shop', prNumber: 0, prTitle: 'Add a note to the hero', branch: 'hero-note', author: 'Ada Lovelace' });
      expect((await get<Page<ReviewSummary>>('/api/repos/local/review/reviews')).items).toHaveLength(1);
    } finally {
      child.kill();
    }
  }, 240_000);
});
