/**
 * Adversarial: the audit log (AUDIT-001, AUDIT-003, AUDIT-006).
 *
 * The attacker has write access to the database file (a stolen backup that is
 * restored, a compromised operator) and tries to remove, alter, reorder or
 * forge audit records. The log lives in a real SQLite file written by the
 * real metadata store; detection is judged by the real `yomorai audit verify`
 * command reading that file. Credential access is audited through the real
 * authentication-profile resolver over the same store.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAuthResolver, saveProfileSecret } from '@yomorai/auth-profiles';
import { ManualClock, type BrowserProvider } from '@yomorai/core';
import { RepoConfig, type AuditInput } from '@yomorai/schemas';
import { canonicalJson, generateKeyHex, sha256Hex } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { sampleCandidate } from '../../packages/storage/src/testing.ts';

const RECORDS = 8;
let dir: string;
let file: string;

/** Appends `n` ordinary records through the real store, then closes it. */
async function seed(n = RECORDS): Promise<void> {
  const driver = nodeSqliteDriver(file);
  const clock = {
    t: Date.UTC(2026, 10, 30, 10),
    now() {
      return this.t++;
    },
  };
  const store = new SqlMetadataStore(driver, { clock });
  await store.migrate();
  for (let i = 1; i <= n; i++) {
    await store.appendAudit({
      actor: { type: i % 2 ? 'user' : 'system', id: i % 2 ? 'maint-mia' : 'orchestrator' },
      action: i % 2 ? 'approval_granted' : 'execution_started',
      target: { repository: i % 3 ? 'acme/shop' : 'acme/other', prNumber: i, sha: String(i).repeat(40).slice(0, 40), reviewId: 'rev_' + i },
      outcome: 'success',
      reason: 'record ' + i,
    });
  }
  driver.close?.();
}

/** Opens the file the way an attacker would: plain SQLite, triggers dropped. */
function tamper(fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(file);
  db.exec('DROP TRIGGER IF EXISTS audit_no_update');
  db.exec('DROP TRIGGER IF EXISTS audit_no_delete');
  fn(db);
  db.close();
}

async function verify(): Promise<{ code: number; result: { ok: boolean; records?: number; brokenAtSeq?: number; reason?: string }; text: string }> {
  const out: string[] = [];
  const io = {
    stdout: { write: (s: string) => void out.push(s) },
    stderr: { write: () => {} },
    env: { HOME: join(dir, 'home') },
    cwd: dir,
    fetch,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    confirm: async () => false,
  };
  const code = await runCli(['audit', 'verify', '--json', '--data-dir', dir], io);
  const textOut: string[] = [];
  await runCli(['audit', 'verify', '--data-dir', dir], { ...io, stdout: { write: (s: string) => void textOut.push(s) } });
  return { code, result: JSON.parse(out.join('')) as { ok: boolean; records?: number; brokenAtSeq?: number; reason?: string }, text: textOut.join('') };
}

type Row = {
  seq: number;
  ts: string;
  actor_type: string;
  actor_id: string;
  action: string;
  target_json: string;
  outcome: string;
  reason: string;
  prev_hash: string;
  hash: string;
  repository: string | null;
};
const rows = (db: DatabaseSync): Row[] => db.prepare('SELECT * FROM audit_log ORDER BY seq').all() as unknown as Row[];
const recordOf = (r: Row) => ({
  seq: r.seq,
  timestamp: r.ts,
  actor: { type: r.actor_type, id: r.actor_id },
  action: r.action,
  target: JSON.parse(r.target_json) as unknown,
  outcome: r.outcome,
  reason: r.reason,
  prevHash: r.prev_hash,
});
/** The attacker knows the hash function (it is in the source) and recomputes it for the record it changes. */
const rehash = async (r: Row): Promise<string> => sha256Hex(r.prev_hash + canonicalJson(recordOf(r)));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yomorai-audit-adv-'));
  file = join(dir, 'yomorai.sqlite');
  await seed();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('audit chain under attack', () => {
  it('[AUDIT-003] an untouched log verifies, and the append-only triggers refuse UPDATE and DELETE through SQL', async () => {
    expect(await verify()).toMatchObject({ code: 0, result: { ok: true, records: RECORDS } });
    const db = new DatabaseSync(file);
    expect(() => db.prepare("UPDATE audit_log SET reason = 'x' WHERE seq = 2").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM audit_log WHERE seq = 2').run()).toThrow(/append-only/);
    db.close();
    expect((await verify()).result).toEqual({ ok: true, records: RECORDS });
  });

  it('[AUDIT-003] a deleted record is reported as a chain break at its position, wherever it was', async () => {
    for (const seq of [1, 4, RECORDS]) {
      rmSync(file);
      await seed();
      tamper((db) => db.prepare('DELETE FROM audit_log WHERE seq = ?').run(seq));
      const r = await verify();
      expect(r.code, 'deleted ' + seq).toBe(1);
      expect(r.result, 'deleted ' + seq).toMatchObject({ ok: false, brokenAtSeq: seq });
      expect(r.text).toContain('BROKEN at record ' + seq);
    }
  });

  it('[AUDIT-003] deleting a record and renumbering the rest to close the gap is still detected', async () => {
    tamper((db) => {
      db.prepare('DELETE FROM audit_log WHERE seq = 3').run();
      for (let s = 4; s <= RECORDS; s++) db.prepare('UPDATE audit_log SET seq = ? WHERE seq = ?').run(s - 1, s);
    });
    expect((await verify()).result).toMatchObject({ ok: false, brokenAtSeq: 3 });
  });

  it('[AUDIT-003] every kind of in-place modification of a field is detected at that record', async () => {
    const edits: [string, string, unknown][] = [
      ['reason', 'reason', 'nothing happened'],
      ['actor', 'actor_id', 'someone-else'],
      ['actor type', 'actor_type', 'system'],
      ['action', 'action', 'approval_denied'],
      ['outcome', 'outcome', 'denied'],
      ['timestamp', 'ts', '2020-01-01T00:00:00.000Z'],
      ['target', 'target_json', JSON.stringify({ repository: 'acme/shop', prNumber: 999 })],
      ['target made unreadable', 'target_json', '{not json'],
      ['action outside the schema', 'action', 'approval_granted_by_root'],
    ];
    for (const [why, column, value] of edits) {
      rmSync(file);
      await seed();
      tamper((db) => db.prepare(`UPDATE audit_log SET ${column} = ? WHERE seq = 5`).run(value as string));
      const r = await verify();
      expect(r.code, why).toBe(1);
      expect(r.result, why).toMatchObject({ ok: false, brokenAtSeq: 5 });
      expect(r.result.reason, why).toMatch(/modified/);
    }
  });

  it('[AUDIT-003] a modified record whose own hash the attacker recomputed breaks the link from the next record', async () => {
    const db = new DatabaseSync(file);
    const row = rows(db).find((r) => r.seq === 4)!;
    db.close();
    const forgedHash = await rehash({ ...row, reason: 'rewritten' });
    expect(forgedHash).not.toBe(row.hash);
    tamper((db) => db.prepare("UPDATE audit_log SET reason = 'rewritten', hash = ? WHERE seq = 4").run(forgedHash));
    expect((await verify()).result).toMatchObject({ ok: false, brokenAtSeq: 5 });
  });

  it('[AUDIT-003] two records swapped, contents or positions, are reported as reordered', async () => {
    tamper((db) => {
      const all = rows(db);
      const [a, b] = [all.find((r) => r.seq === 3)!, all.find((r) => r.seq === 6)!];
      db.prepare('UPDATE audit_log SET seq = -1 WHERE seq = 3').run();
      db.prepare('UPDATE audit_log SET seq = 3 WHERE seq = 6').run();
      db.prepare('UPDATE audit_log SET seq = 6 WHERE seq = -1').run();
      expect(a.hash).not.toBe(b.hash);
    });
    const r = await verify();
    expect(r.result).toMatchObject({ ok: false, brokenAtSeq: 3 });
    expect(r.result.reason).toMatch(/reordered|modified/);
  });

  it('[AUDIT-003] a forged record inserted into the middle, with a correct hash over its own content, is detected', async () => {
    tamper((db) => {
      for (let s = RECORDS; s >= 5; s--) db.prepare('UPDATE audit_log SET seq = ? WHERE seq = ?').run(s + 1, s);
    });
    const prev = await (async () => {
      const db = new DatabaseSync(file);
      const r = rows(db).find((x) => x.seq === 4)!;
      db.close();
      return r;
    })();
    const forged: Row = { ...prev, seq: 5, actor_id: 'maint-mia', action: 'approval_granted', reason: 'forged approval', prev_hash: prev.hash, hash: '' };
    forged.hash = await rehash(forged);
    tamper((db) =>
      db
        .prepare('INSERT INTO audit_log (seq, ts, actor_type, actor_id, action, repository, target_json, outcome, reason, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(forged.seq, forged.ts, forged.actor_type, forged.actor_id, forged.action, forged.repository, forged.target_json, forged.outcome, forged.reason, forged.prev_hash, forged.hash),
    );
    // The forged record links correctly to record 4, so the break shows where the original record 5 (now 6) no longer links.
    expect((await verify()).result).toMatchObject({ ok: false, brokenAtSeq: 6 });
  });

  it('[AUDIT-003] records removed from the end of the log are detected through the pinned head', async () => {
    tamper((db) => db.prepare('DELETE FROM audit_log WHERE seq >= ?').run(RECORDS - 1));
    expect((await verify()).result).toMatchObject({ ok: false, brokenAtSeq: RECORDS - 1 });
    rmSync(file);
    await seed();
    tamper((db) => db.prepare('DELETE FROM audit_log').run());
    expect((await verify()).result).toMatchObject({ ok: false, brokenAtSeq: 1 });
  });

  it('[AUDIT-003] a head that no longer matches the newest record, or is missing, is detected', async () => {
    tamper((db) => db.prepare("UPDATE audit_head SET hash = '" + 'a'.repeat(64) + "'").run());
    expect((await verify()).result).toMatchObject({ ok: false });
    rmSync(file);
    await seed();
    tamper((db) => db.prepare('DELETE FROM audit_head').run());
    expect((await verify()).result).toMatchObject({ ok: false, reason: expect.stringMatching(/head/) });
  });

  it('[AUDIT-003] a record planted outside the chain numbering (seq 0 or negative) is detected, not skipped', async () => {
    for (const seq of [0, -5]) {
      rmSync(file);
      await seed();
      tamper((db) => {
        const first = rows(db)[0]!;
        db.prepare('INSERT INTO audit_log (seq, ts, actor_type, actor_id, action, repository, target_json, outcome, reason, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
          seq,
          first.ts,
          'user',
          'mallory',
          'approval_granted',
          'acme/shop',
          first.target_json,
          'success',
          'planted',
          '',
          first.hash,
        );
      });
      const r = await verify();
      expect(r.code, 'seq ' + seq).toBe(1);
      expect(r.result.ok, 'seq ' + seq).toBe(false);
    }
  });

  it('[AUDIT-003] moving a record out of its repository (the indexed column the dashboard filters by) is detected', async () => {
    tamper((db) => db.prepare("UPDATE audit_log SET repository = 'acme/elsewhere' WHERE seq = 2").run());
    const r = await verify();
    expect(r.code).toBe(1);
    expect(r.result).toMatchObject({ ok: false, brokenAtSeq: 2 });
  });
});

/* ------------------------------------------------- credential access */

const REPO = 'acme/shop';
const PREVIEW = 'https://preview.example.com';
const COOKIE = 'sess-91c7e0a4d2-secret';
const PASSWORD = 'tr0ub4dor-and-3';
const KEY = generateKeyHex();

const noBrowser: BrowserProvider = {
  name: 'unused',
  execute: async () => {
    throw new Error('no browser is needed to load a stored state');
  },
  close: async () => {},
};

async function credentialWorld() {
  const driver = nodeSqliteDriver(file);
  const clock = new ManualClock();
  const secrets = [COOKIE, PASSWORD];
  const store = new SqlMetadataStore(driver, { clock, secretValues: secrets });
  await store.migrate();
  const config = RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: [PREVIEW], discovery: [{ type: 'github-deployments' }] },
    },
    // The login flow is never run here: a stored browser state is used when one exists.
    authProfiles: {
      shopper: {
        mode: 'authenticated',
        environment: 'preview',
        origins: [PREVIEW],
        login: { path: '/login', steps: [{ action: 'click', target: { role: 'button', name: 'Sign in' } }], success: '#account' },
      },
    },
  });
  const resolver = createAuthResolver({
    config,
    store,
    clock,
    browser: noBrowser,
    analysis: config.analysis,
    secrets: { get: async (name) => (name === 'YOMORAI_PROFILE_KEY' ? KEY : null) },
    coordinator: { awaitHumanAuth: async () => ({ ok: true }) },
    audit: (record: AuditInput) => store.appendAudit(record).then(() => {}),
    sleep: () => new Promise(() => {}),
  });
  const save = (repository: string, profileId = 'shopper') =>
    saveProfileSecret({
      store,
      keyHex: KEY,
      keyVersion: 'k1',
      repository,
      environment: 'preview',
      profileId,
      clock,
      payload: { credentials: { password: PASSWORD }, storageState: { cookies: [{ name: 'session', value: COOKIE, domain: 'preview.example.com', path: '/' }], origins: [] } },
    });
  const ask = (reviewId: string, executionId: string) => ({ reviewId, executionId, repository: REPO, environment: 'preview' as const, profileId: 'shopper', baseUrl: PREVIEW });
  return { driver, store, resolver, save, ask };
}

describe('credential access under attack', () => {
  beforeEach(() => rmSync(file, { force: true }));

  it('[AUDIT-001] every load of a profile, successful or not, is audited with profile, review, execution and actor, and never with the secret', async () => {
    const w = await credentialWorld();
    await w.save(REPO);
    await w.resolver.stateFor(w.ask('rev_1', 'ex_1'));

    // Attack 1: flip one bit of the stored ciphertext.
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT encrypted FROM auth_profiles WHERE repository = ? AND profile_id = 'shopper'").get(REPO) as { encrypted: string };
    const blob = JSON.parse(row.encrypted) as { ciphertext: string };
    const flippedFirst = (parseInt(blob.ciphertext.slice(0, 2), 16) ^ 1).toString(16).padStart(2, '0');
    blob.ciphertext = flippedFirst + blob.ciphertext.slice(2);
    db.prepare("UPDATE auth_profiles SET encrypted = ? WHERE repository = ? AND profile_id = 'shopper'").run(JSON.stringify(blob), REPO);
    db.close();
    await expect(w.resolver.stateFor(w.ask('rev_2', 'ex_2'))).rejects.toMatchObject({ code: 'invalid_config' });

    // Attack 2: copy another repository's (valid) profile row over this one.
    await w.save('acme/other');
    const db2 = new DatabaseSync(file);
    const other = db2.prepare("SELECT encrypted FROM auth_profiles WHERE repository = 'acme/other'").get() as { encrypted: string };
    db2.prepare('UPDATE auth_profiles SET encrypted = ? WHERE repository = ?').run(other.encrypted, REPO);
    db2.close();
    await expect(w.resolver.stateFor(w.ask('rev_3', 'ex_3'))).rejects.toMatchObject({ code: 'invalid_config' });

    const audit = (await w.store.listAudit({ limit: 100 })).reverse().filter((r) => r.action === 'credential_accessed');
    expect(audit.map((r) => [r.outcome, r.target.reviewId, r.target.executionId, r.target.subject, r.actor.id])).toEqual([
      ['success', 'rev_1', 'ex_1', 'auth-profile:shopper:preview', 'auth-profiles'],
      ['failure', 'rev_2', 'ex_2', 'auth-profile:shopper:preview', 'auth-profiles'],
      ['failure', 'rev_3', 'ex_3', 'auth-profile:shopper:preview', 'auth-profiles'],
    ]);
    const text = JSON.stringify(await w.store.listAudit({ limit: 100 }));
    for (const secret of [COOKIE, PASSWORD, KEY]) expect(text).not.toContain(secret);
    expect(await w.store.verifyAudit()).toMatchObject({ ok: true });
    w.driver.close?.();
  });

  it('[AUDIT-001] an audit record that would carry a secret is refused, not written with the secret in it', async () => {
    const w = await credentialWorld();
    const before = await w.store.verifyAudit();
    for (const smuggled of [{ reason: 'login with ' + PASSWORD }, { target: { subject: 'cookie=' + COOKIE } }]) {
      await expect(
        w.store.appendAudit({ actor: { type: 'system', id: 'auth-profiles' }, action: 'credential_accessed', target: {}, outcome: 'success', reason: 'x', ...smuggled }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(await w.store.verifyAudit()).toEqual(before);
    w.driver.close?.();
  });
});

describe('changes and their audit records (AUDIT-006)', () => {
  /** The real store over the seeded file, as two API isolates would each hold one. */
  const open = () => {
    const driver = nodeSqliteDriver(file);
    const clock = new ManualClock();
    return { driver, store: new SqlMetadataStore(driver, { clock, sleep: async () => undefined }) };
  };

  it('[AUDIT-006] a maintainer racing decisions from many sessions records one decision and one success, never a decision without its record', async () => {
    const a = open();
    const b = open();
    await a.store.saveTestCandidates([sampleCandidate({ reviewId: 'rev_1' })]);
    const before = (await a.store.verifyAudit()) as { records: number };
    const record = (state: 'approved' | 'rejected'): AuditInput => ({
      actor: { type: 'user', id: 'maint-mia' },
      action: state === 'approved' ? 'test_candidate_approved' : 'test_candidate_rejected',
      target: { repository: 'acme/shop', subject: 'tc-1' },
      outcome: 'success',
      reason: 'candidate ' + state,
    });
    const tries = Array.from({ length: 12 }, (_x, i) => {
      const state = i % 2 ? 'approved' : 'rejected';
      return (i % 3 ? a : b).store.decideTestCandidate('tc-1', 'proposed', { state, decidedBy: 'maint-mia', decidedAt: '2026-11-30T10:00:00.000Z' }, record(state));
    });
    expect((await Promise.all(tries)).filter(Boolean)).toHaveLength(1);
    const decided = (await a.store.getTestCandidate('tc-1'))!;
    const added = (await a.store.listAudit({ limit: 100 })).filter((r) => r.target.subject === 'tc-1');
    expect(added).toHaveLength(1);
    expect(added[0]!.reason).toBe('candidate ' + decided.state);
    expect(await a.store.verifyAudit()).toEqual({ ok: true, records: before.records + 1 });
    a.driver.close?.();
    b.driver.close?.();
  });

  it('[AUDIT-006] a token minted or a profile stored while the audit log refuses appends does not exist afterwards', async () => {
    const w = open();
    const db = new DatabaseSync(file);
    db.exec("CREATE TRIGGER audit_down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const token = {
      id: 'tok-x',
      repository: 'acme/shop',
      name: 'backdoor',
      tokenHash: 'f'.repeat(64),
      scopes: ['read', 'approve'],
      createdAt: '2026-11-30T10:00:00.000Z',
      lastUsedAt: null,
      revokedAt: null,
    };
    const audit = (action: AuditInput['action']): AuditInput => ({ actor: { type: 'user', id: 'maint-mia' }, action, target: { repository: 'acme/shop' }, outcome: 'success', reason: 'x' });
    await expect(w.store.putApiToken(token, audit('api_token_created'))).rejects.toThrow();
    await expect(
      w.store.putAuthProfile(
        { repository: 'acme/shop', environment: 'preview', profileId: 'p', encrypted: '{"v":1}', keyVersion: 'v1', updatedAt: '2026-11-30T10:00:00.000Z' },
        audit('credential_accessed'),
      ),
    ).rejects.toThrow();
    db.exec('DROP TRIGGER audit_down');
    db.close();
    expect(await w.store.findApiToken('f'.repeat(64))).toBeNull();
    expect(await w.store.listAuthProfiles('acme/shop')).toEqual([]);
    expect((await verify()).result).toEqual({ ok: true, records: RECORDS });
    w.driver.close?.();
  });
});
