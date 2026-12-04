/**
 * Adversarial: GitHub webhook intake (LIFE-009), the audit records it
 * writes (AUDIT-001) and the ones it must not (AUDIT-004). Deliveries are crafted by an attacker who knows the
 * payload format, can replay captured deliveries, and controls every header,
 * but does not know the webhook secret.
 *
 * Everything runs through the Worker's real handler (`handleWebhook`) over
 * the real repository agent core and a real SQLite metadata store. Only
 * GitHub is replaced, by FakeGitHub, which records every call.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock, SequentialIds } from '@yomorai/core';
import { FakeGitHub } from '@yomorai/github';
import { YomoraiError, type AuditRecord } from '@yomorai/schemas';
import { signWebhookBody, timingSafeEqual, verifyWebhookSignature } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { createLogger, memorySink, noopLogger, type LogEvent } from '@yomorai/telemetry';
import { nodeSqliteDriver, type NodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { memoryKv } from '../../apps/worker/src/kv.ts';
import { NOT_REVIEWED_KEY_PREFIX, pruneNotReviewedRecords } from '../../apps/worker/src/checks.ts';
import { installationKey } from '../../apps/worker/src/repo-config.ts';
import { RepoCore } from '../../apps/worker/src/repo-core.ts';
import { handleWebhook, pruneDeliveryRecords, RejectionCounter, type WebhookContext, type WebhookResponse } from '../../apps/worker/src/webhook.ts';
import { sha } from '../../packages/core/src/testing.ts';

const REPO = 'acme/shop';
const SECRET = 'whsec-0b1d4c3e-correct-horse';
const INSTALLATION = 42;
const CONFIG = [
  'version: 1',
  'environments:',
  '  production:',
  '    origins: ["https://app.example.com"]',
  '    discovery: [{ type: static, url: "https://app.example.com" }]',
  '  preview:',
  '    origins: ["https://preview.example.com"]',
  '    discovery: [{ type: static, url: "https://preview.example.com" }]',
  // DEPLOY-008: a deployment refuses a static preview it cannot bind to the head commit.
  '    readiness: { buildIdPath: /build-id }',
  'routes: { discover: [], include: [{ path: /, critical: true }] }',
  'defaultViewports: [desktop-1440]',
  '',
].join('\n');

interface World {
  driver: NodeSqliteDriver;
  store: SqlMetadataStore;
  github: FakeGitHub;
  disk: Map<string, string>;
  core: RepoCore;
  workflows: string[];
  ctx: WebhookContext;
  /** Deliver raw bytes with exactly these headers. */
  raw(body: string | Uint8Array, headers: Record<string, string>): Promise<WebhookResponse>;
  /** Sign `body` with the real secret and deliver it. */
  signed(event: string, body: string, delivery: string): Promise<WebhookResponse>;
  audit(): Promise<AuditRecord[]>;
  /** What the handler logged. */
  logs: LogEvent[];
}

async function world(secret = SECRET, config = CONFIG): Promise<World> {
  const driver = nodeSqliteDriver(':memory:');
  const clock = new ManualClock();
  const store = new SqlMetadataStore(driver, { clock });
  await store.migrate();
  const github = new FakeGitHub().setRepository(REPO, { isOrgRepo: true, defaultBranch: 'main' });
  github.setFiles(REPO, 'main', { 'yomorai.config.yaml': config });
  for (const [user, permission] of [
    ['maint-mia', 'maintain'],
    ['triage-tom', 'triage'],
    ['dev-ada', 'write'],
  ] as const)
    github.setPermission(REPO, user, permission);
  const disk = new Map<string, string>();
  const workflows: string[] = [];
  const core = new RepoCore({ kv: memoryKv(disk), store, clock, ids: new SequentialIds(), logger: noopLogger, startWorkflow: async (r) => void workflows.push(r.id), broadcast: () => {} });
  const logged = memorySink();
  const ctx: WebhookContext = {
    secret,
    store,
    clock,
    logger: createLogger({ sink: logged.sink }),
    dashboardUrl: null,
    githubFor: () => github,
    agent: () => core,
    rejections: new RejectionCounter(),
    outsiderRefusals: new RejectionCounter(),
  };
  const w: World = {
    logs: logged.events,
    driver,
    store,
    github,
    disk,
    core,
    workflows,
    ctx,
    raw: (body, headers) => handleWebhook(ctx, typeof body === 'string' ? new TextEncoder().encode(body) : body, new Headers(headers)),
    signed: async (event, body, delivery) => w.raw(body, { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': await signWebhookBody(SECRET, body) }),
    audit: async () => (await store.listAudit({ limit: 1000 })).reverse(),
  };
  return w;
}

let updated = Date.UTC(2026, 10, 30, 10, 0, 0);
/** WebCrypto refuses zero-length keys; an attacker is not limited to WebCrypto. */
const emptyKeyDigest = (body: string): string => 'sha256=' + createHmac('sha256', Buffer.alloc(0)).update(body).digest('hex');

const prBody = (action: string, headN: number, prNumber = 7): string =>
  JSON.stringify({
    action,
    installation: { id: INSTALLATION },
    repository: { full_name: REPO, id: 1 },
    sender: { login: 'dev-ada' },
    pull_request: {
      number: prNumber,
      state: 'open',
      draft: false,
      updated_at: new Date((updated += 1000)).toISOString(),
      user: { login: 'dev-ada' },
      labels: [],
      head: { sha: sha(headN), repo: { id: 1, full_name: REPO } },
      base: { sha: sha(0), ref: 'main', repo: { id: 1, full_name: REPO } },
    },
  });

/** Everything that would show a state change: the agent's storage, reviews, GitHub calls, workflows and database rows. */
async function snapshot(w: World): Promise<string> {
  const names = await w.driver.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'audit_%' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const tables = await Promise.all(names.map(async ({ name }) => [name, await w.driver.all(`SELECT * FROM "${name}"`)] as const));
  return JSON.stringify({
    disk: [...w.disk.entries()].filter(([k]) => !k.startsWith('outbox:audit:')),
    reviews: await w.core.listReviews(),
    calls: w.github.calls,
    checks: w.github.checkRuns,
    workflows: w.workflows,
    installation: await w.store.getState(installationKey(REPO)),
    tables,
  });
}

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => {
  w.driver.close();
});

describe('webhook intake under attack', () => {
  it('[LIFE-009, AUDIT-004] every forged, truncated, padded or re-encoded signature is answered 401, changes nothing, and is logged, never audited', async () => {
    const body = prBody('opened', 1);
    const good = await signWebhookBody(SECRET, body);
    const hex = good.slice('sha256='.length);
    const wrongSecret = await signWebhookBody(SECRET.slice(0, -1), body);
    const flipped = 'sha256=' + hex.slice(0, -1) + (hex.endsWith('0') ? '1' : '0');
    const forgeries: [string, string | null][] = [
      ['missing header', null],
      ['empty header', ''],
      ['prefix only', 'sha256='],
      ['wrong secret', wrongSecret],
      ['last nibble flipped', flipped],
      ['all zeros', 'sha256=' + '0'.repeat(64)],
      ['truncated by one character', good.slice(0, -1)],
      ['truncated to half', 'sha256=' + hex.slice(0, 32)],
      ['one extra character', good + '0'],
      ['doubled digest', good + hex],
      ['sha1 algorithm', 'sha1=' + hex.slice(0, 40)],
      ['algorithm name only', 'sha256'],
      ['no prefix', hex],
      ['base64 instead of hex', 'sha256=' + Buffer.from(hex, 'hex').toString('base64')],
      ['non-hex characters', 'sha256=' + 'g'.repeat(64)],
      ['valid digest after a forged one', 'sha256=' + '0'.repeat(64) + ', ' + good],
      ['digest of an empty body', await signWebhookBody(SECRET, '')],
      ['digest made with an empty key', emptyKeyDigest(body)],
    ];
    const before = await snapshot(w);
    for (const [why, signature] of forgeries) {
      const headers: Record<string, string> = { 'x-github-event': 'pull_request', 'x-github-delivery': 'forged-' + forgeries.findIndex(([n]) => n === why) };
      if (signature !== null) headers['x-hub-signature-256'] = signature;
      const res = await w.raw(body, headers);
      expect(res.status, why).toBe(401);
      expect(res.body, why).toMatchObject({ ok: false, code: 'not_authorized', retryable: false });
    }
    expect(await snapshot(w)).toBe(before);
    expect(await w.core.listReviews()).toEqual([]);
    expect(w.github.calls).toEqual([]);

    // AUDIT-004: an unauthenticated sender cannot make the deployment append to its audit log.
    expect(await w.audit()).toEqual([]);
    expect(await w.store.verifyAudit()).toEqual({ ok: true, records: 0 });
    const rejected = w.logs.filter((e) => e.event === 'webhook_rejected');
    expect(rejected).toHaveLength(forgeries.length);
    rejected.forEach((e, i) => {
      expect(e, forgeries[i]![0]).toMatchObject({ level: 'warn', delivery: 'forged-' + i, rejectedThisMinute: i + 1 });
      expect(['missing_signature', 'malformed_signature', 'signature_mismatch']).toContain(e.reason);
    });
    // The log never holds the secret or a valid digest of the attacker's body.
    const log = JSON.stringify(w.logs);
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(hex);
  });

  it("[LIFE-009, AUDIT-004] the readiness check (a pending migration) runs only after the signature verified: a forged delivery is 401, a signed one gets the check's answer", async () => {
    const body = prBody('opened', 1);
    let checks = 0;
    w.ctx.verified = async () => {
      checks++;
      throw new YomoraiError('schema_out_of_date', 'behind', { retryable: true });
    };
    const before = await snapshot(w);
    const forged = await w.raw(body, { 'x-github-event': 'pull_request', 'x-github-delivery': 'forged-pending', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) });
    expect(forged.status).toBe(401);
    expect(checks).toBe(0);
    await expect(w.signed('pull_request', body, 'signed-pending')).rejects.toMatchObject({ code: 'schema_out_of_date' });
    expect(checks).toBe(1);
    // Nothing was read or stored for either.
    expect(await snapshot(w)).toBe(before);
    expect(w.github.calls).toEqual([]);
  });

  it('[AUDIT-004] a flood of forged deliveries writes nothing to storage and logs a bounded number of lines', async () => {
    const body = prBody('opened', 1);
    const before = await snapshot(w);
    const head = await w.driver.all('SELECT seq, hash FROM audit_head');
    const flood = 450;
    for (let i = 0; i < flood; i++) {
      const res = await w.raw(body, { 'x-github-event': 'pull_request', 'x-github-delivery': 'flood-' + i, 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) });
      expect(res.status).toBe(401);
    }
    expect(await snapshot(w)).toBe(before);
    expect(await w.driver.all('SELECT seq, hash FROM audit_head')).toEqual(head);
    expect(await w.audit()).toEqual([]);
    // The first 20 of the minute one by one, then one line per hundred.
    const lines = w.logs.filter((e) => e.event === 'webhook_rejected');
    expect(lines).toHaveLength(RejectionCounter.LOGGED_PER_MINUTE + 4);
    expect(lines.at(-1)).toMatchObject({ rejectedThisMinute: 400 });
    // The next minute starts with a summary of the one before.
    (w.ctx.clock as ManualClock).advance(60_000);
    await w.raw(body, { 'x-github-event': 'pull_request', 'x-github-delivery': 'later', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) });
    expect(w.logs.filter((e) => e.event === 'webhook_rejected_summary')).toEqual([expect.objectContaining({ level: 'warn', rejected: flood })]);
    expect(w.logs.at(-1)).toMatchObject({ event: 'webhook_rejected', delivery: 'later', rejectedThisMinute: 1 });
    // A correctly signed delivery is still handled at once: the audit log was never contended.
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    expect((await w.signed('pull_request', body, 'real-1')).body).toMatchObject({ ok: true, outcome: 'created' });
  });

  it('[LIFE-009] a captured, correctly signed delivery cannot be reused for another body, another event or a truncated body', async () => {
    const body = prBody('opened', 1);
    const signature = await signWebhookBody(SECRET, body);
    const before = await snapshot(w);
    const altered = [
      ['other action', body.replace('"opened"', '"reopened"')],
      ['other head commit', body.replace(sha(1), sha(9))],
      ['body truncated', body.slice(0, -1)],
      ['body extended with whitespace', body + '\n'],
      ['body extended with a second object', body + '{}'],
      ['body re-encoded with spaces', JSON.stringify(JSON.parse(body), null, 1)],
    ] as const;
    for (const [why, forged] of altered) {
      const res = await w.raw(forged, { 'x-github-event': 'pull_request', 'x-github-delivery': 'replay-' + why.replace(/\W+/g, '-'), 'x-hub-signature-256': signature });
      expect(res.status, why).toBe(401);
      expect(res.body.reason, why).toBe('signature_mismatch');
    }
    expect(await snapshot(w)).toBe(before);
    expect(await w.audit()).toEqual([]);
    expect(w.logs.filter((e) => e.event === 'webhook_rejected').map((e) => e.reason)).toEqual(altered.map(() => 'signature_mismatch'));
  });

  it('[LIFE-009] replaying the exact signed delivery is processed once: the copy changes no review and opens no second check', async () => {
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    const body = prBody('opened', 1);
    const first = await w.signed('pull_request', body, 'delivery-1');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, outcome: 'created' });
    const reviews = await w.core.listReviews();
    const checks = JSON.stringify(w.github.checkRuns);
    for (let i = 0; i < 3; i++) {
      const again = await w.signed('pull_request', body, 'delivery-1');
      expect(again.body).toMatchObject({ ok: true, outcome: 'duplicate', reviewId: null });
    }
    expect(await w.core.listReviews()).toEqual(reviews);
    expect(JSON.stringify(w.github.checkRuns)).toBe(checks);
    expect(w.workflows).toEqual([]);
  });

  it('[LIFE-009] a forged installation event cannot bind the repository to an attacker installation', async () => {
    const body = JSON.stringify({ action: 'created', installation: { id: 666 }, repositories: [{ full_name: REPO, id: 1 }], sender: { login: 'mallory' } });
    const res = await w.raw(body, { 'x-github-event': 'installation', 'x-github-delivery': 'inst-1', 'x-hub-signature-256': 'sha256=' + '1'.repeat(64) });
    expect(res.status).toBe(401);
    expect(await w.store.getState(installationKey(REPO))).toBeNull();
    // A forged approval comment is refused before the command parser ever sees it.
    const comment = JSON.stringify({
      action: 'created',
      installation: { id: INSTALLATION },
      repository: { full_name: REPO, id: 1 },
      sender: { login: 'maint-mia', type: 'User' },
      issue: { number: 7, pull_request: {} },
      comment: { id: 1, body: '/yomorai approve ' + sha(1).slice(0, 7), user: { login: 'maint-mia', type: 'User' } },
    });
    expect((await w.raw(comment, { 'x-github-event': 'issue_comment', 'x-github-delivery': 'cmd-1', 'x-hub-signature-256': await signWebhookBody('guessed-secret', comment) })).status).toBe(401);
    expect(w.github.calls).toEqual([]);
    expect(await w.audit()).toEqual([]);
    expect(w.logs.filter((e) => e.event === 'webhook_rejected').map((e) => e.delivery)).toEqual(['inst-1', 'cmd-1']);
  });

  it('[LIFE-009, AUDIT-004] attacker-controlled delivery ids cannot inject text into the log', async () => {
    const hostile = 'x ## approved by admin <script>alert(1)</script> "quoted" ' + 'A'.repeat(500);
    const res = await w.raw(prBody('opened', 1), { 'x-github-event': 'pull_request', 'x-github-delivery': hostile, 'x-hub-signature-256': 'sha256=' + 'f'.repeat(64) });
    expect(res.status).toBe(401);
    expect(await w.audit()).toEqual([]);
    const [line] = w.logs.filter((e) => e.event === 'webhook_rejected');
    expect(line!.delivery).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    expect(JSON.stringify(line)).not.toContain('<');
  });

  it('[LIFE-009] with no webhook secret configured, nothing is accepted, not even a delivery signed with the empty key', async () => {
    w.driver.close();
    w = await world('');
    const body = prBody('opened', 1);
    const res = await w.raw(body, { 'x-github-event': 'pull_request', 'x-github-delivery': 'nokey-1', 'x-hub-signature-256': emptyKeyDigest(body) });
    expect(res.status).toBe(401);
    expect(res.body.reason).toBe('missing_secret');
    expect(await w.core.listReviews()).toEqual([]);
    expect(await w.audit()).toEqual([]);
    expect(w.logs.filter((e) => e.event === 'webhook_rejected').map((e) => e.reason)).toEqual(['missing_secret']);
  });

  it('[LIFE-009] the comparison does not stop at a length difference: a digest that is a prefix or an extension of the real one never matches', async () => {
    const body = prBody('opened', 1);
    const digest = Buffer.from((await signWebhookBody(SECRET, body)).slice(7), 'hex');
    const real = new Uint8Array(digest);
    expect(timingSafeEqual(real, real.slice())).toBe(true);
    expect(timingSafeEqual(real, real.slice(0, 31))).toBe(false);
    expect(timingSafeEqual(real, real.slice(0, 0))).toBe(false);
    expect(timingSafeEqual(real, new Uint8Array([...real, 0]))).toBe(false);
    // A zero byte appended is not "the same" as an absent byte.
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0]))).toBe(false);
    // Wrong-length hex never reaches the comparison: it is malformed, whatever its content.
    for (const n of [0, 2, 62, 63, 65, 66, 128]) {
      const r = await verifyWebhookSignature(SECRET, body, 'sha256=' + digest.toString('hex').padEnd(n, 'a').slice(0, n));
      expect(r, String(n)).toEqual({ ok: false, reason: 'malformed_signature' });
    }
    expect(await verifyWebhookSignature(SECRET, body, 'sha256=' + digest.toString('hex'))).toEqual({ ok: true });
  });

  it("[AUDIT-001, AUDIT-007, LIFE-009] a correctly signed approval from a non-maintainer, or for another commit, is denied; a collaborator's denial is audited, an outsider's is not", async () => {
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    expect((await w.signed('pull_request', prBody('opened', 1), 'open-1')).body).toMatchObject({ outcome: 'created' });
    const command = (actor: string, text: string, id: number) =>
      JSON.stringify({
        action: 'created',
        installation: { id: INSTALLATION },
        repository: { full_name: REPO, id: 1 },
        sender: { login: actor, type: 'User' },
        issue: { number: 7, pull_request: {} },
        comment: { id, body: text, user: { login: actor, type: 'User' } },
      });
    await w.signed('issue_comment', command('triage-tom', '/yomorai approve ' + sha(1).slice(0, 7), 1), 'cmd-triage');
    await w.signed('issue_comment', command('mallory', '/yomorai approve ' + sha(1).slice(0, 7), 2), 'cmd-stranger');
    await w.signed('issue_comment', command('dev-ada', '/yomorai approve ' + sha(1).slice(0, 7), 4), 'cmd-writer');
    await w.signed('issue_comment', command('maint-mia', '/yomorai approve ' + sha(9).slice(0, 7), 3), 'cmd-stale');
    await w.core.flush();
    const [review] = await w.core.listReviews();
    expect(review!.state).toBe('pending_approval');
    expect(review!.approval).toBeNull();
    expect(w.workflows).toEqual([]);
    const denials = (await w.audit()).filter((r) => r.action === 'approval_denied');
    // AUDIT-007: below write (triage, a stranger) the denial is only logged; a collaborator's and a maintainer's are audited.
    expect(denials.map((r) => [r.actor.id, r.outcome, r.target.repository, r.target.prNumber])).toEqual([
      ['dev-ada', 'denied', REPO, 7],
      ['maint-mia', 'denied', REPO, 7],
    ]);
    expect(w.logs.filter((e) => e.event === 'approval_denied').map((e) => e['actor'])).toEqual(['triage-tom', 'mallory', 'dev-ada', 'maint-mia']);
    expect((await w.audit()).some((r) => r.action === 'approval_granted' || r.action === 'execution_started')).toBe(false);
    expect(await w.store.verifyAudit()).toMatchObject({ ok: true });
  });

  it('[AUDIT-007, AUTHZ-010] refused commands from 200 people outside the repository write no audit record and a bounded number of log lines; a collaborator is audited once per commit', async () => {
    w.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    expect((await w.signed('pull_request', prBody('opened', 1), 'open-1')).body).toMatchObject({ outcome: 'created' });
    const comment = (actor: string, text: string, id: number) =>
      JSON.stringify({
        action: 'created',
        installation: { id: INSTALLATION },
        repository: { full_name: REPO, id: 1 },
        sender: { login: actor, type: 'User' },
        issue: { number: 7, pull_request: {} },
        comment: { id, body: text, user: { login: actor, type: 'User' } },
      });
    const before = (await w.audit()).length;
    const outsiders = 200;
    for (let i = 0; i < outsiders; i++) {
      // Half ask for a review, half try to approve; none has any permission on the repository.
      const text = i % 2 === 0 ? '/yomorai review' : '/yomorai approve ' + sha(1).slice(0, 7);
      expect((await w.signed('issue_comment', comment('stranger-' + i, text, 100 + i), 'outsider-' + i)).body).toMatchObject({ outcome: 'denied' });
    }
    expect((await w.audit()).length).toBe(before);
    expect(w.workflows).toEqual([]);
    const lines = w.logs.filter((e) => (e.event === 'review_requested' || e.event === 'approval_denied') && String(e['actor']).startsWith('stranger-'));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(RejectionCounter.LOGGED_PER_MINUTE + Math.ceil(outsiders / 100));
    (w.ctx.clock as ManualClock).advance(60_000);
    await w.signed('issue_comment', comment('stranger-late', '/yomorai review', 999), 'outsider-late');
    expect(w.logs.filter((e) => e.event === 'outsider_refusals_summary')).toEqual([expect.objectContaining({ refused: outsiders })]);
    // A collaborator below the approver threshold, refused again and again on one commit: one record.
    for (let i = 0; i < 5; i++) {
      const text = i % 2 === 0 ? '/yomorai review' : '/yomorai approve ' + sha(1).slice(0, 7);
      expect((await w.signed('issue_comment', comment('dev-ada', text, 2000 + i), 'writer-' + i)).body).toMatchObject({ outcome: 'denied' });
    }
    const denials = (await w.audit()).filter((r) => r.action === 'approval_denied');
    expect(denials).toEqual([expect.objectContaining({ actor: { type: 'user', id: 'dev-ada' }, target: expect.objectContaining({ prNumber: 7, sha: sha(1) }) })]);
    // Every one of the collaborator's refusals is logged.
    expect(w.logs.filter((e) => e['actor'] === 'dev-ada' && (e.event === 'review_requested' || e.event === 'approval_denied'))).toHaveLength(5);
  });
});

describe('approval by policy and the approval checkbox under attack (AUTHZ-009, GH-006)', () => {
  const trusted = () => w.github.setFiles(REPO, 'main', { 'yomorai.config.yaml': CONFIG + 'trust: { autoApproveAuthors: write }\n' });
  const fromHead = (headN: number, head: Record<string, unknown>, user = 'dev-ada'): string => {
    const body = JSON.parse(prBody('opened', headN)) as { pull_request: { head: unknown; user: unknown } };
    body.pull_request.head = { sha: sha(headN), ...head };
    body.pull_request.user = { login: user };
    return JSON.stringify(body);
  };
  const edit = (sender: string, commentId: number, from: string, to: string, author = { login: 'yomorai[bot]', type: 'Bot' }) =>
    JSON.stringify({
      action: 'edited',
      installation: { id: INSTALLATION },
      repository: { full_name: REPO, id: 1 },
      sender: { login: sender, type: 'User' },
      issue: { number: 7, pull_request: {} },
      comment: { id: commentId, body: to, user: author },
      changes: { body: { from } },
    });

  it('[AUTHZ-009] a fork head is never approved by policy: another repository, a deleted fork, or a fork that reuses the base name', async () => {
    trusted();
    w.github.setPermission(REPO, 'dev-ada', 'admin');
    const heads: Record<string, unknown>[] = [
      { repo: { id: 99, full_name: 'mallory/shop' } },
      { repo: null },
      // Same full name as the base, different repository id: a fork renamed to look like the base.
      { repo: { id: 2, full_name: REPO } },
    ];
    for (const [i, head] of heads.entries()) {
      const res = await w.signed('pull_request', fromHead(i + 1, head), 'fork-' + i);
      expect(res.body, JSON.stringify(head)).toMatchObject({ outcome: 'created' });
      expect(await w.core.getReview(res.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null, isFork: true });
    }
    expect(w.workflows).toEqual([]);
    expect((await w.audit()).some((r) => r.action === 'approval_granted')).toBe(false);
    // The fork author's permission is not even read: it says nothing about the fork's branch.
    expect(w.github.calls).not.toContain('getPermission');
  });

  it('[AUTHZ-009] a contributor without the permission, or whose permission cannot be read, is not approved by policy', async () => {
    trusted();
    const low = await w.signed('pull_request', fromHead(1, { repo: { id: 1, full_name: REPO } }, 'triage-tom'), 'low-1');
    expect(await w.core.getReview(low.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    // Not a collaborator at all.
    const stranger = await w.signed('pull_request', fromHead(2, { repo: { id: 1, full_name: REPO } }, 'stranger'), 'low-2');
    expect(await w.core.getReview(stranger.body.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(w.workflows).toEqual([]);
  });

  it("[GH-006] a checkbox written into a person's own comment, or into another bot's comment, approves nothing", async () => {
    await w.signed('pull_request', prBody('opened', 1), 'open-1');
    const own = w.github.commentsOn(REPO, 7).find((c) => c.authorIsBot)!;
    const ticked = own.body.replace('- [ ] Approve', '- [x] Approve');
    // A maintainer's (or anyone's) edit of their own comment is never a command.
    const person = await w.signed('issue_comment', edit('maint-mia', 555, own.body, ticked, { login: 'maint-mia', type: 'User' }), 'edit-1');
    expect(person.body).toMatchObject({ outcome: 'ignored', reason: 'edit_of_a_person_comment' });
    // A look-alike comment by another App.
    const other = await w.signed('issue_comment', edit('maint-mia', own.id + 1, own.body, ticked, { login: 'evil[bot]', type: 'Bot' }), 'edit-2');
    expect(other.body).toMatchObject({ outcome: 'ignored', reason: 'not_own_comment' });
    // A box bound to a SHA that is not the head, written into the App's comment.
    const forged = own.body.replaceAll(sha(1), sha(9)).replace('- [ ] Approve', '- [x] Approve');
    const stale = await w.signed('issue_comment', edit('maint-mia', own.id, own.body.replaceAll(sha(1), sha(9)), forged), 'edit-3');
    expect(stale.body).toMatchObject({ outcome: 'ignored', reason: 'sha_not_head' });
    expect(w.workflows).toEqual([]);
    expect((await w.audit()).some((r) => r.action === 'approval_granted')).toBe(false);
  });

  it('[LIFE-020, GH-006] copies of one checkbox delivery arriving together are handled once; a failed attempt lets the redelivery through', async () => {
    await w.signed('pull_request', prBody('opened', 1), 'open-1');
    const own = w.github.commentsOn(REPO, 7).find((c) => c.authorIsBot)!;
    const tick = edit('dev-ada', own.id, own.body, own.body.replace('- [ ] Approve', '- [x] Approve'));
    // GitHub is unavailable for the first attempt: answered retryably, and the delivery is not marked handled.
    w.github.failWith = new YomoraiError('provider_unavailable', 'GitHub is down', { retryable: true });
    expect((await w.signed('issue_comment', tick, 'tick-1')).status).toBe(503);
    w.github.failWith = null;
    expect(await w.store.getState('delivery:comment_edited:tick-1')).toBeNull();
    // Two copies of the redelivery at once: one is handled, the other is answered as a duplicate.
    const reads = () => w.github.calls.filter((c) => c === 'getPermission').length;
    const before = reads();
    const copies = await Promise.all([w.signed('issue_comment', tick, 'tick-1'), w.signed('issue_comment', tick, 'tick-1')]);
    expect(copies.map((r) => r.body.outcome).sort()).toEqual(['denied', 'duplicate']);
    expect(reads() - before).toBe(1);
    expect(await w.store.getState('delivery:comment_edited:tick-1')).toBe('denied');
    expect((await w.audit()).filter((r) => r.action === 'approval_denied')).toHaveLength(1);
  });

  it('[LIFE-020] the scheduled run removes delivery records after seven days, in bounded batches, and nothing else', async () => {
    const clock = w.ctx.clock as ManualClock;
    for (let i = 0; i < 7; i++) await w.store.putState('delivery:comment_edited:old-' + i, 'handled');
    await w.store.putState(installationKey(REPO), '42');
    clock.advance(7 * 24 * 60 * 60_000);
    await w.store.putState('delivery:comment_edited:recent', 'handled');
    // Exactly seven days old is kept; older is removed.
    expect(await pruneDeliveryRecords(w.store, clock.now())).toBe(0);
    clock.advance(1);
    expect(await pruneDeliveryRecords(w.store, clock.now(), { batch: 3 })).toBe(7);
    expect(await w.store.getState('delivery:comment_edited:old-0')).toBeNull();
    expect(await w.store.getState('delivery:comment_edited:recent')).toBe('handled');
    expect(await w.store.getState(installationKey(REPO))).toBe('42');
  });

  it('[LIFE-020] the scheduled run removes records of not-reviewed checks after thirty days, in bounded batches, and nothing else', async () => {
    const clock = w.ctx.clock as ManualClock;
    for (let i = 0; i < 7; i++) await w.store.putState(NOT_REVIEWED_KEY_PREFIX + REPO + '#' + (10 + i) + '@' + sha(i), 'open');
    await w.store.putState('delivery:comment_edited:old', 'handled');
    await w.store.putState(installationKey(REPO), '42');
    clock.advance(30 * 24 * 60 * 60_000);
    await w.store.putState(NOT_REVIEWED_KEY_PREFIX + REPO + '#99@' + sha(9), 'open');
    // Exactly thirty days old is kept; older is removed.
    expect(await pruneNotReviewedRecords(w.store, clock.now())).toBe(0);
    clock.advance(1);
    expect(await pruneNotReviewedRecords(w.store, clock.now(), { batch: 3 })).toBe(7);
    expect(await w.store.getState(NOT_REVIEWED_KEY_PREFIX + REPO + '#10@' + sha(0))).toBeNull();
    expect(await w.store.getState(NOT_REVIEWED_KEY_PREFIX + REPO + '#99@' + sha(9))).toBe('open');
    expect(await w.store.getState('delivery:comment_edited:old')).toBe('handled');
    expect(await w.store.getState(installationKey(REPO))).toBe('42');
    // Each call is bounded: one batch of three per pass, at most the passes asked for.
    for (let i = 0; i < 9; i++) await w.store.putState(NOT_REVIEWED_KEY_PREFIX + 'x#' + i + '@' + sha(i), 'open');
    clock.advance(31 * 24 * 60 * 60_000);
    expect(await pruneNotReviewedRecords(w.store, clock.now(), { batch: 3, passes: 2 })).toBe(6);
  });
});

describe('a configuration the deployment cannot run', () => {
  it('[DEPLOY-008] a pull request under a static preview without buildIdPath gets a failing check naming the fix at once, with no review, approval or workflow', async () => {
    const blind = await world(SECRET, CONFIG.replace('    readiness: { buildIdPath: /build-id }\n', ''));
    blind.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    const opened = await blind.signed('pull_request', prBody('opened', 1), 'delivery-blind-1');
    expect(opened.body).toMatchObject({ ok: true, outcome: 'invalid_config', reason: 'environments.preview.discovery.0' });
    const check = blind.github.checkRuns.find((c) => c.headSha === sha(1))!;
    expect(check).toMatchObject({ name: 'Yomorai', status: 'completed', conclusion: 'failure', title: 'Configuration cannot verify the preview' });
    expect(check.summary).toContain('readiness.buildIdPath');
    expect(check.summary).toContain('environments.preview.discovery.0');
    expect(await blind.core.listReviews()).toEqual([]);
    expect(blind.workflows).toEqual([]);
    // The next commit is reported the same way, on its own head.
    blind.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(2), baseSha: sha(0), updatedAtMs: updated + 1500 });
    expect((await blind.signed('pull_request', prBody('synchronize', 2), 'delivery-blind-2')).body).toMatchObject({ outcome: 'invalid_config' });
    expect(blind.github.checkRuns.filter((c) => c.headSha === sha(2) && c.conclusion === 'failure')).toHaveLength(1);
    expect(await blind.core.listReviews()).toEqual([]);
  });

  it('[MODEL-019] a configuration that sends a model key where the deployment does not allow gets a failing check naming the field and the fix', async () => {
    const models = CONFIG + 'models:\n  reasoning: { provider: openai-compatible, model: acme/reasoner, endpoint: "https://models.example.com/v1" }\n';
    const refused = await world(SECRET, models);
    refused.ctx.keyPolicy = { cloudflareAccountId: null, endpoints: [], keyNames: [] };
    refused.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 500 });
    const opened = await refused.signed('pull_request', prBody('opened', 1), 'delivery-keys-1');
    expect(opened.body).toMatchObject({ ok: true, outcome: 'invalid_config', reason: 'models.reasoning.endpoint' });
    const check = refused.github.checkRuns.find((c) => c.headSha === sha(1))!;
    expect(check).toMatchObject({ status: 'completed', conclusion: 'failure' });
    expect(check.summary).toContain('models.reasoning.endpoint');
    expect(check.title).toBe('Configuration cannot run on this deployment');
    expect(check.summary.replace(/\\/g, '')).toContain('add it to the deployment variable MODEL_ENDPOINTS');
    expect(refused.workflows).toEqual([]);

    // Once the operator lists the endpoint, the same configuration is accepted.
    const allowed = await world(SECRET, models);
    allowed.ctx.keyPolicy = { cloudflareAccountId: null, endpoints: ['https://models.example.com/v1'], keyNames: [] };
    allowed.github.setPullRequest({ repository: REPO, number: 7, headSha: sha(1), baseSha: sha(0), updatedAtMs: updated + 1500 });
    const ok = await allowed.signed('pull_request', prBody('opened', 1), 'delivery-keys-2');
    expect(ok.body).not.toMatchObject({ outcome: 'invalid_config' });
    expect(allowed.github.checkRuns.filter((c) => c.conclusion === 'failure')).toEqual([]);
  });
});
