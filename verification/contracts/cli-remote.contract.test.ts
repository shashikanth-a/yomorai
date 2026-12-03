/** The CLI's remote mode against a server that answers with the API contract's shapes. */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { YomoraiError } from '@yomorai/schemas';
import { verifyExport, writeTar } from '@yomorai/storage';
import { sha256Hex } from '@yomorai/security';
import { runCli, type Io } from '../../apps/cli/src/program.ts';
import { RemoteClient, resolveRemote } from '../../apps/cli/src/remote.ts';
import { fakeReview, startFakeDeployment, type FakeDeployment } from '../../apps/cli/src/testing.ts';

const TOKEN = 'yom_live_3f9c1e7a5b2d4c6e8f0a1b3c';
const root = mkdtempSync(join(tmpdir(), 'yomorai-remote-'));
let api: FakeDeployment;

async function cli(args: string[], env: Record<string, string | undefined> = {}, over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    env: { HOME: join(root, 'home'), YOMORAI_URL: api.url, YOMORAI_TOKEN: TOKEN, ...env },
    cwd: root,
    fetch,
    ...over,
  });
  return { code, stdout: out.join(''), stderr: err.join(''), all: out.join('') + err.join('') };
}

beforeAll(async () => {
  api = await startFakeDeployment({ token: TOKEN, permission: 'write' });
});
afterAll(async () => {
  await api.close();
  rmSync(root, { recursive: true, force: true });
});

describe('remote mode', () => {
  it('[CLI-003] status --remote shows the state the API returns, sent with the bearer token and the client header', async () => {
    api.reviews.set('rev_a', { review: fakeReview('rev_a', 'running', { partial: false }), findings: [] });
    const human = await cli(['status', 'rev_a', '--remote']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('State: running');
    const json = JSON.parse((await cli(['status', 'rev_a', '--remote', '--json'])).stdout);
    expect(json).toMatchObject({ mode: 'remote', reviewId: 'rev_a', state: 'running' });
    expect(json.review).toEqual(api.reviews.get('rev_a')!.review);
    const request = api.requests.findLast((r) => r.path === '/api/reviews/rev_a')!;
    expect(request.authorization).toBe('Bearer ' + TOKEN);
    expect(request.client).toBe('cli');

    api.reviews.set('rev_a', {
      review: fakeReview('rev_a', 'failed', { failure: { code: 'deployment_not_ready', message: 'preview never became ready', stage: 'discover_deployments' } }),
      findings: [],
    });
    expect((await cli(['status', 'rev_a', '--remote'])).stdout).toMatch(/State: failed[\s\S]*discover_deployments/);
  });

  it('[CLI-003, CLI-004] review --remote submits the review, follows its events to a terminal state and exits by the result', async () => {
    api.plan = { startState: 'queued', then: ['running', 'succeeded'] };
    const ok = await cli(['review', '--remote', '--repo', 'acme/shop', '--pr', '7', '--categories', 'visual', '--routes', '/pricing', '--json']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ mode: 'remote', state: 'succeeded', exitCode: 0 });
    expect(ok.stderr).toContain('[execute_preview] running');
    expect(api.requests.findLast((r) => r.method === 'POST')!.body).toEqual({ prNumber: 7, categories: ['visual'], routes: ['/pricing'] });

    api.plan = { startState: 'queued', then: ['running', 'budget_exhausted'] };
    expect((await cli(['review', '--remote', '--repo', 'acme/shop', '--pr', '7'])).code).toBe(3);

    // A review that needs approval is not waited for: nothing runs until a maintainer approves it.
    api.plan = { startState: 'pending_approval', then: [] };
    const pending = await cli(['review', '--remote', '--repo', 'acme/shop', '--pr', '8']);
    expect(pending.code).toBe(3);
    expect(pending.stdout).toContain('waiting for approval');
  });

  it('[CLI-004] API errors map to exit codes: authorization and unknown things are 2', async () => {
    const unknown = await cli(['status', 'rev_missing', '--remote']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('[not_found]');
    const denied = await cli(['status', 'rev_a', '--remote'], { YOMORAI_TOKEN: 'yom_wrong_token_000000000000' });
    expect(denied.code).toBe(2);
    expect(denied.stderr).toContain('[not_authorized]');
    const json = await cli(['findings', 'rev_missing', '--remote', '--json']);
    expect(JSON.parse(json.stdout)).toEqual({ error: { code: 'not_found', message: 'Review rev_missing does not exist.', retryable: false } });
    expect((await cli(['status', 'rev_a', '--remote'], { YOMORAI_TOKEN: undefined })).code).toBe(2);
    expect((await cli(['status', 'rev_a', '--remote'], { YOMORAI_URL: undefined })).code).toBe(2);
    const forbidden = await cli(['approve', 'rev_a', '--sha', 'b'.repeat(40), '--remote']);
    expect(forbidden.code).toBe(2);
    expect(forbidden.stderr).toContain('maintain');
    // The deployment cannot be reached at all: not a configuration error.
    const down = await cli(['status', 'rev_a', '--remote'], { YOMORAI_URL: 'http://127.0.0.1:9' });
    expect(down.code).toBe(3);
    expect(down.stderr).toContain('[provider_unavailable]');
  });

  it('[CLI-003] the client turns ApiError bodies into YomoraiError with the same code and retryability', async () => {
    const client = new RemoteClient({ baseUrl: api.url, token: TOKEN, fetch });
    await expect(client.getReview('nope')).rejects.toMatchObject({ name: 'YomoraiError', code: 'not_found', retryable: false });
    await expect(client.startReview('other/repo', { prNumber: 1 })).rejects.toBeInstanceOf(YomoraiError);
    const busy = new RemoteClient({
      baseUrl: 'https://deployment.test',
      token: TOKEN,
      fetch: (async () => new Response(JSON.stringify({ code: 'schema_out_of_date', message: 'apply migrations', retryable: true }), { status: 503 })) as typeof fetch,
    });
    await expect(busy.me()).rejects.toMatchObject({ code: 'schema_out_of_date', retryable: true });
    const html = new RemoteClient({ baseUrl: 'https://deployment.test', token: TOKEN, fetch: (async () => new Response('<html>bad gateway</html>', { status: 502 })) as typeof fetch });
    await expect(html.me()).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect((await client.health()).schema.upToDate).toBe(true);
    expect((await client.me()).via).toBe('token');
  });

  it('[CLI-003, AUDIT-003] audit verify --remote reports the break position the API returns', async () => {
    expect((await cli(['audit', 'verify', '--remote'])).code).toBe(0);
    api.auditBrokenAt = 5;
    const broken = await cli(['audit', 'verify', '--remote']);
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain('BROKEN at record 5');
    api.auditBrokenAt = null;
  });

  it('[CLI-003, AUDIT-008] audit verify and spend --remote read the answer through its schema: a malformed one is an error, never a pass', async () => {
    const answering = (body: unknown) =>
      new RemoteClient({ baseUrl: 'https://deployment.test', token: TOKEN, fetch: (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch });
    for (const bad of [{ ok: true }, { ok: false, growing: true }, { ok: 'yes', records: 3 }]) {
      await expect(answering(bad).auditVerify(), JSON.stringify(bad)).rejects.toMatchObject({ code: 'provider_unavailable' });
    }
    await expect(answering({ verified: true }).reviewSpend('rev_a')).rejects.toMatchObject({ code: 'provider_unavailable' });
    await expect(answering({ verified: true }).spend('acme/shop')).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(await answering({ ok: true, records: 3, checkedAt: '2026-11-30T10:00:00.000Z' }).auditVerify()).toEqual({ ok: true, records: 3, checkedAt: '2026-11-30T10:00:00.000Z' });
  });

  it('[CLI-003, STORE-005] evidence export --remote downloads the archive and verifies it', async () => {
    const doc = new TextEncoder().encode('{"id":"rev_a"}\n');
    const manifest = {
      formatVersion: 1,
      reviewId: 'rev_a',
      generatedAt: '2026-11-30T10:00:00.000Z',
      files: [{ path: 'review.json', sha256: await sha256Hex(doc), bytes: doc.byteLength, kind: 'review', evidenceId: null }],
    };
    api.exportBytes = writeTar([
      { path: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
      { path: 'review.json', bytes: doc },
    ]);
    const file = join(root, 'remote.tar');
    const r = await cli(['evidence', 'export', 'rev_a', '--out', file, '--remote']);
    expect(r.code).toBe(0);
    expect((await verifyExport(new Uint8Array(readFileSync(file)))).ok).toBe(true);
    api.exportBytes = writeTar([
      { path: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
      { path: 'review.json', bytes: new TextEncoder().encode('{"id":"rev_b"}\n') },
    ]);
    const bad = await cli(['evidence', 'export', 'rev_a', '--out', file, '--remote']);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('hash_mismatch');
  });

  it('[CLI-003] connect verifies the token against /api/me, stores it with 0600 permissions and never prints it', async () => {
    const cwd = join(root, 'linked');
    const home = join(root, 'home-connect');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(cwd, { recursive: true });
    const io = { cwd, home };
    const env = { YOMORAI_URL: undefined, YOMORAI_TOKEN: undefined, HOME: home };
    const rejected = await cli(['connect', '--repo', 'acme/shop', '--url', api.url, '--token', 'yom_not_the_token_1234567890'], env, io);
    expect(rejected.code).toBe(2);
    expect(rejected.all).not.toContain('yom_not_the_token_1234567890');
    expect((await cli(['connect', '--repo', 'other/repo', '--url', api.url, '--token', TOKEN], env, io)).code).toBe(2);

    const ok = await cli(['connect', '--repo', 'acme/shop', '--url', api.url, '--token', TOKEN], env, io);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('Token verified');
    expect(ok.all).not.toContain(TOKEN);
    const credentials = join(home, '.config', 'yomorai', 'credentials.json');
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cwd, '.yomorai', 'project.json'), 'utf8'))).toEqual({ repository: 'acme/shop', url: api.url });

    // The stored link and token are now enough: no flags, no environment.
    api.reviews.set('rev_a', { review: fakeReview('rev_a', 'succeeded'), findings: [] });
    const status = await cli(['status', 'rev_a', '--remote'], env, io);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain('State: succeeded');
    expect(resolveRemote({ env: { HOME: home }, cwd, fetch, home }).baseUrl).toBe(api.url);
  });

  it('[CLI-003] the token never appears in output, including errors and --json', async () => {
    const runs = [
      await cli(['status', 'rev_a', '--remote', '--json']),
      await cli(['status', 'rev_missing', '--remote']),
      await cli(['review', '--remote', '--repo', 'other/repo', '--pr', '1']),
      await cli(['status', 'rev_a', '--remote', '--url', 'http://127.0.0.1:9']),
      await cli(['doctor', '--json'], { TEST: '1' }, { run: async () => ({ code: 1, stdout: '', stderr: '' }) }),
    ];
    for (const r of runs) expect(r.all).not.toContain(TOKEN);
    const doctor = JSON.parse(runs[4]!.stdout) as { checks: { name: string; status: string; reason: string }[] };
    expect(doctor.checks.find((c) => c.name === 'deployment')).toMatchObject({ status: 'pass' });
    api.schemaUpToDate = false;
    const behind = JSON.parse((await cli(['doctor', '--json'], {}, { run: async () => ({ code: 1, stdout: '', stderr: '' }) })).stdout) as {
      ok: boolean;
      checks: { name: string; status: string; reason: string }[];
    };
    expect(behind.ok).toBe(false);
    expect(behind.checks.find((c) => c.name === 'deployment')).toMatchObject({ status: 'fail' });
    api.schemaUpToDate = true;
    // `doctor` launches a real Chromium (twice here) and loads Lighthouse; the default 5 s budget is for tests that do neither.
  }, 60_000);
});
