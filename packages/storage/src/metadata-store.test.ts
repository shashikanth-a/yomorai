import { beforeEach, describe, expect, it } from 'vitest';
import { RepoConfig, summarizeReport, YomoraiError } from '@yomorai/schemas';
import { canonicalJson, sha256Hex } from '@yomorai/security';
import { nodeSqliteDriver, type NodeSqliteDriver } from '../../adapters-node/src/storage/sqlite.ts';
import { sampleConfig } from '../../schemas/src/testing.ts';
import { SqlMetadataStore } from './metadata-store.ts';
import type { SqlDriver } from './sql.ts';
import { sampleCandidate, sampleEvidence, sampleFinding, sampleReport, sampleReview, T0, T0_MS } from './testing.ts';

const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'no error',
    (e: unknown) => (e instanceof YomoraiError ? e.code : String(e)),
  );
const iso = (ms: number): string => new Date(ms).toISOString();

describe('SqlMetadataStore', () => {
  let driver: NodeSqliteDriver;
  let clock: { t: number; now(): number };
  let store: SqlMetadataStore;

  beforeEach(async () => {
    driver = nodeSqliteDriver(':memory:');
    clock = {
      t: T0_MS,
      now() {
        return this.t;
      },
    };
    store = new SqlMetadataStore(driver, { clock });
    await store.migrate();
  });

  it('[STORE-001] configuration versions are immutable and the newest one is the default', async () => {
    const v1 = RepoConfig.parse(sampleConfig());
    const v2 = RepoConfig.parse(sampleConfig({ retention: { screenshotsDays: 7, domDays: 30, performanceDays: 90, modelIoDays: 14, auditDays: 365 } }));
    expect(await store.getConfig('acme/shop')).toBeNull();
    await store.saveConfig('acme/shop', 'cfg-1', v1, 'maint-mia');
    clock.t += 1000;
    await store.saveConfig('acme/shop', 'cfg-2', v2, 'dev-ada');
    await store.saveConfig('acme/shop', 'cfg-1', v1, 'maint-mia'); // same content: accepted, changes nothing
    expect(await codeOf(store.saveConfig('acme/shop', 'cfg-1', v2, 'dev-ada'))).toBe('invalid_input');
    expect(await store.getConfig('acme/shop')).toEqual({ version: 'cfg-2', config: v2, author: 'dev-ada', savedAt: iso(T0_MS + 1000) });
    expect(await store.getConfig('acme/shop', 'cfg-1')).toEqual({ version: 'cfg-1', config: v1, author: 'maint-mia', savedAt: T0 });
    expect(await store.getConfig('acme/shop', 'cfg-9')).toBeNull();
    expect(await store.getConfig('acme/other')).toBeNull();
    expect(await codeOf(store.saveConfig('acme/shop', 'cfg-3', { version: 1 } as never, 'x'))).toBe('invalid_input');
  });

  it('[STORE-001] authentication profiles are stored encrypted and listed without the blob', async () => {
    const profile = { repository: 'acme/shop', environment: 'preview' as const, profileId: 'member', encrypted: '{"v":1,"iv":"aa","ct":"bb"}', keyVersion: 'k1', updatedAt: T0 };
    await store.putAuthProfile(profile);
    await store.putAuthProfile({ ...profile, environment: 'production', profileId: 'viewer' });
    await store.putAuthProfile({ ...profile, encrypted: '{"v":1,"iv":"cc","ct":"dd"}', keyVersion: 'k2' });
    expect(await store.getAuthProfile('acme/shop', 'preview', 'member')).toEqual({ ...profile, encrypted: '{"v":1,"iv":"cc","ct":"dd"}', keyVersion: 'k2' });
    expect(await store.getAuthProfile('acme/shop', 'production', 'member')).toBeNull();
    const listed = await store.listAuthProfiles('acme/shop');
    expect(listed).toEqual([
      { repository: 'acme/shop', environment: 'preview', profileId: 'member', keyVersion: 'k2', updatedAt: T0 },
      { repository: 'acme/shop', environment: 'production', profileId: 'viewer', keyVersion: 'k1', updatedAt: T0 },
    ]);
    // Plaintext storage state is refused.
    expect(await codeOf(store.putAuthProfile({ ...profile, encrypted: 'session=abc123' }))).toBe('invalid_input');
    expect(await codeOf(store.putAuthProfile({ ...profile, environment: 'staging' as never }))).toBe('invalid_input');
  });

  it('[STORE-001] API tokens are found by hash, touched and revoked once', async () => {
    const token = { id: 'tok-1', repository: 'acme/shop', name: 'ci', tokenHash: 'h'.repeat(64), scopes: ['reviews:read'], createdAt: T0, lastUsedAt: null, revokedAt: null };
    await store.putApiToken(token);
    await store.putApiToken({ ...token, id: 'tok-2', tokenHash: 'g'.repeat(64), name: 'laptop' });
    expect(await store.findApiToken(token.tokenHash)).toEqual(token);
    expect(await store.findApiToken('unknown')).toBeNull();
    await store.touchApiToken('tok-1', iso(T0_MS + 1000));
    await store.revokeApiToken('tok-1', iso(T0_MS + 2000));
    await store.revokeApiToken('tok-1', iso(T0_MS + 9000));
    expect(await store.findApiToken(token.tokenHash)).toEqual({ ...token, lastUsedAt: iso(T0_MS + 1000), revokedAt: iso(T0_MS + 2000) });
    expect((await store.listApiTokens('acme/shop')).map((t) => t.id)).toEqual(['tok-1', 'tok-2']);
    expect(await store.listApiTokens('acme/other')).toEqual([]);
    expect(await codeOf(store.revokeApiToken('tok-9', T0))).toBe('not_found');
    // Two tokens can never share a hash.
    await expect(store.putApiToken({ ...token, id: 'tok-3' })).rejects.toThrow();
  });

  it('[STORE-001] a test candidate decision updates state, decider and time only', async () => {
    await store.saveReview(sampleReview());
    await store.saveTestCandidates([sampleCandidate(), sampleCandidate({ id: 'tc-2', reviewId: 'rev-2' })]);
    await store.updateTestCandidate('tc-1', { state: 'approved', decidedBy: 'maint-mia', decidedAt: T0 });
    expect(await store.getTestCandidate('tc-1')).toEqual(sampleCandidate({ state: 'approved', decidedBy: 'maint-mia', decidedAt: T0 }));
    expect((await store.listTestCandidates({ reviewId: 'rev-2' })).map((c) => c.id)).toEqual(['tc-2']);
    expect((await store.listTestCandidates({})).map((c) => c.id)).toEqual(['tc-1', 'tc-2']);
    expect(await codeOf(store.updateTestCandidate('tc-9', { state: 'rejected', decidedBy: 'x', decidedAt: T0 }))).toBe('not_found');
    expect(await codeOf(store.updateTestCandidate('tc-1', { state: 'bogus' as never, decidedBy: 'x', decidedAt: T0 }))).toBe('invalid_input');
  });

  it('[STORE-003] the reserved expiry note cannot be written by a caller', async () => {
    expect(await codeOf(store.putEvidence(sampleEvidence({ note: 'evidence_expired:2026-01-01T00:00:00.000Z' })))).toBe('invalid_input');
    expect(await store.getEvidence('ev-1')).toBeNull();
  });

  it('[STORE-004] expiry times written with and without milliseconds are compared as instants', async () => {
    await store.putEvidence(sampleEvidence({ id: 'ev-a', expiresAt: '2026-12-01T00:00:00Z' }));
    await store.putEvidence(sampleEvidence({ id: 'ev-b', expiresAt: '2026-12-01T00:00:00.500Z' }));
    expect((await store.listExpiredEvidence('2026-12-01T00:00:00.100Z', 10)).map((e) => e.id)).toEqual(['ev-a']);
    expect((await store.listExpiredEvidence('2026-12-01T00:00:01Z', 10)).map((e) => e.id)).toEqual(['ev-a', 'ev-b']);
    expect((await store.getEvidence('ev-a'))?.expiresAt).toBe('2026-12-01T00:00:00Z');
  });

  it('[AUDIT-003] the hash is sha256(prevHash + canonical JSON of the record without its hash)', async () => {
    const input = {
      actor: { type: 'github_app' as const, id: 'yomorai' },
      action: 'result_published' as const,
      target: { repository: 'acme/shop', prNumber: 7 },
      outcome: 'success' as const,
      reason: 'check_run_updated',
    };
    const first = await store.appendAudit(input);
    const second = await store.appendAudit(input);
    const { hash: h1, ...body1 } = first;
    const { hash: h2, ...body2 } = second;
    expect(h1).toBe(await sha256Hex('' + canonicalJson(body1)));
    expect(h2).toBe(await sha256Hex(h1 + canonicalJson(body2)));
    expect(body2).toEqual({ seq: 2, timestamp: T0, ...input, prevHash: h1 });
  });

  it('[AUDIT-003] a long log verifies across pages and a late break is still found', async () => {
    for (let i = 0; i < 1010; i++)
      await store.appendAudit({ actor: { type: 'system', id: 'orchestrator' }, action: 'execution_started', target: { reviewId: `rev-${i}` }, outcome: 'success', reason: 'started' });
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 1010 });
    await driver.run('DROP TRIGGER audit_no_delete');
    await driver.run('DELETE FROM audit_log WHERE seq = 1005');
    expect(await store.verifyAudit()).toMatchObject({ ok: false, brokenAtSeq: 1005 });
  });

  it('[AUDIT-003] a writer that loses the race re-reads the head, waits and appends after the winner', async () => {
    const waits: number[] = [];
    // Another process appends between this store's read of the head and its write, twice.
    let interference = 2;
    const other = new SqlMetadataStore(driver, { clock });
    const racing: SqlDriver = {
      run: (sql, params) => driver.run(sql, params),
      all: (sql, params) => driver.all(sql, params),
      batch: async (statements) => {
        if (interference > 0 && statements.some((s) => s.sql.includes('audit_head'))) {
          interference--;
          await other.appendAudit({ actor: { type: 'system', id: 'other' }, action: 'execution_started', target: {}, outcome: 'success', reason: 'other' });
        }
        return driver.batch(statements);
      },
    };
    const slow = new SqlMetadataStore(racing, { clock, sleep: async (ms) => void waits.push(ms) });
    const record = await slow.appendAudit({ actor: { type: 'system', id: 'slow' }, action: 'execution_started', target: {}, outcome: 'success', reason: 'slow' });
    expect(record.seq).toBe(3);
    expect(waits).toHaveLength(2);
    expect(await store.verifyAudit()).toEqual({ ok: true, records: 3 });
    expect((await store.listAudit({})).map((r) => r.actor.id)).toEqual(['slow', 'other', 'other']);
  });

  it('[AUDIT-003] appending fails with a retryable error instead of forking the chain when contention never ends', async () => {
    const other = new SqlMetadataStore(driver, { clock });
    const racing: SqlDriver = {
      run: (sql, params) => driver.run(sql, params),
      all: (sql, params) => driver.all(sql, params),
      batch: async (statements) => {
        await other.appendAudit({ actor: { type: 'system', id: 'other' }, action: 'execution_started', target: {}, outcome: 'success', reason: 'other' });
        return driver.batch(statements);
      },
    };
    const starved = new SqlMetadataStore(racing, { clock, sleep: async () => undefined });
    const error = await starved.appendAudit({ actor: { type: 'system', id: 'starved' }, action: 'execution_started', target: {}, outcome: 'success', reason: 'x' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'internal', retryable: true });
    const verified = await store.verifyAudit();
    expect(verified.ok).toBe(true);
    expect((await store.listAudit({ limit: 1000 })).every((r) => r.actor.id === 'other')).toBe(true);
  });

  it('[AUDIT-002] an audit record cannot be appended before the schema exists', async () => {
    const empty = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock });
    await expect(empty.appendAudit({ actor: { type: 'system', id: 'x' }, action: 'config_changed', target: {}, outcome: 'success', reason: 'x' })).rejects.toThrow();
  });
  it('[STORE-007] a report is stored with its summary, and a page of summaries is one query', async () => {
    const findings = [
      sampleFinding({ id: 'F-1', classification: 'confirmed_regression', evidenceCompleteness: 0.5 }),
      sampleFinding({ id: 'F-2', classification: 'confirmed_regression', evidenceCompleteness: 1 }),
      sampleFinding({ id: 'F-3', classification: 'inconclusive', evidenceCompleteness: 0.25 }),
    ];
    const reports = [
      sampleReport({ reviewId: 'rev-1', findings, conclusion: 'failure', costUsd: 0.125 }),
      sampleReport({ reviewId: 'rev-2', findings: [], evidenceGaps: [], conclusion: 'success', costUsd: null }),
    ];
    for (const r of reports) await store.saveReport(r);
    // Written by the statement that wrote the report.
    const stored = await driver.all<{ review_id: string; summary: string | null }>('SELECT review_id, summary FROM reports ORDER BY review_id');
    expect(stored.map((r) => [r.review_id, JSON.parse(r.summary ?? 'null')])).toEqual(reports.map((r) => [r.reviewId, { generatedAt: r.generatedAt, summary: summarizeReport(r) }]));
    const statements: string[] = [];
    const all = driver.all.bind(driver);
    driver.all = async (sql, params) => {
      statements.push(sql);
      return all(sql, params);
    };
    const summaries = await store.getReportSummaries(['rev-1', 'rev-2', 'rev-none', 'rev-1']);
    expect(statements).toHaveLength(1);
    expect([...summaries.keys()].sort()).toEqual(['rev-1', 'rev-2']);
    expect(summaries.get('rev-1')).toEqual(summarizeReport(reports[0]!));
    expect(summaries.get('rev-1')).toEqual({
      conclusion: 'failure',
      findings: { intended_change: 0, confirmed_regression: 2, unintended_change: 0, environmental_difference: 0, inconclusive: 1 },
      evidenceCompleteness: (0.5 + 1 + 0.25) / 3,
      costUsd: 0.125,
    });
    expect(summaries.get('rev-2')).toEqual({ conclusion: 'success', findings: summarizeReport(reports[1]!).findings, evidenceCompleteness: 1, costUsd: null });
    expect(await store.getReportSummaries([])).toEqual(new Map());
    expect(await codeOf(store.getReportSummaries(Array.from({ length: 101 }, (_, i) => 'rev-' + i)))).toBe('invalid_input');
  });

  it('[STORE-007] a report stored without a summary, or with one made from another generation, is summarized from the report and stored', async () => {
    const report = sampleReport({ reviewId: 'rev-old', findings: [sampleFinding({ classification: 'intended_change' })], evidenceGaps: [] });
    await store.saveReport(report);
    // As a release before schema version 4 left it, and as an older release saving the report again leaves it.
    await driver.run('UPDATE reports SET summary = NULL WHERE review_id = ?', ['rev-old']);
    expect((await store.getReportSummaries(['rev-old'])).get('rev-old')).toEqual(summarizeReport(report));
    const [row] = await driver.all<{ summary: string | null }>('SELECT summary FROM reports WHERE review_id = ?', ['rev-old']);
    expect(JSON.parse(row!.summary!)).toEqual({ generatedAt: report.generatedAt, summary: summarizeReport(report) });

    const regenerated = sampleReport({ ...report, generatedAt: iso(T0_MS + 60_000), findings: [sampleFinding({ classification: 'confirmed_regression' })] });
    await driver.run('UPDATE reports SET doc = ?, generated_at = ? WHERE review_id = ?', [JSON.stringify(regenerated), regenerated.generatedAt, 'rev-old']);
    expect((await store.getReportSummaries(['rev-old'])).get('rev-old')).toEqual(summarizeReport(regenerated));
    await driver.run("UPDATE reports SET summary = '{not json' WHERE review_id = ?", ['rev-old']);
    expect((await store.getReportSummaries(['rev-old'])).get('rev-old')).toEqual(summarizeReport(regenerated));

    // Written back: the next read takes the summary and not the report.
    const docs: (string | null)[] = [];
    const all = driver.all.bind(driver);
    driver.all = async <T>(sql: string, params?: readonly (string | number | null)[]) => {
      const rows = await all<T>(sql, params);
      for (const r of rows as { doc?: string | null }[]) docs.push(r.doc ?? null);
      return rows;
    };
    expect((await store.getReportSummaries(['rev-old'])).get('rev-old')).toEqual(summarizeReport(regenerated));
    expect(docs).toEqual([null]);
  });

  it('[STORE-007] the write-back of a summary never replaces one a concurrent save stored for a report with the same generatedAt', async () => {
    const report = sampleReport({ reviewId: 'rev-race', findings: [sampleFinding({ classification: 'intended_change' })], evidenceGaps: [] });
    await store.saveReport(report);
    await driver.run('UPDATE reports SET summary = NULL WHERE review_id = ?', ['rev-race']);
    // Between the read and the write-back, the report is saved again with the same generatedAt and other findings.
    const newer = sampleReport({ ...report, findings: [sampleFinding({ classification: 'confirmed_regression' })], conclusion: 'failure' });
    const batch = driver.batch.bind(driver);
    let raced = false;
    driver.batch = async (statements) => {
      if (!raced && statements.some((st) => st.sql.startsWith('UPDATE reports SET summary'))) {
        raced = true;
        await store.saveReport(newer);
      }
      return batch(statements);
    };
    // The reader returns what it read.
    expect((await store.getReportSummaries(['rev-race'])).get('rev-race')).toEqual(summarizeReport(report));
    expect(raced).toBe(true);
    driver.batch = batch;
    const [row] = await driver.all<{ summary: string | null }>('SELECT summary FROM reports WHERE review_id = ?', ['rev-race']);
    expect(JSON.parse(row!.summary!)).toEqual({ generatedAt: newer.generatedAt, summary: summarizeReport(newer) });
    expect((await store.getReportSummaries(['rev-race'])).get('rev-race')).toEqual(summarizeReport(newer));
  });
  it('[VISUAL-007, STORE-002] evidence rows of several ids come from one query, missing ids absent, rows as getEvidence gives them', async () => {
    await store.putEvidence(sampleEvidence({ id: 'ev-1' }));
    await store.putEvidence(sampleEvidence({ id: 'ev-2', kind: 'dom_snapshot' }));
    await store.markEvidenceExpired('ev-2', '2026-11-01T00:00:00.000Z');
    const statements: string[] = [];
    const all = driver.all.bind(driver);
    driver.all = async (sql, params) => {
      statements.push(sql);
      return all(sql, params);
    };
    const rows = await store.getEvidenceMany(['ev-2', 'ev-1', 'ev-none', 'ev-1']);
    expect(statements).toHaveLength(1);
    expect([...rows.keys()].sort()).toEqual(['ev-1', 'ev-2']);
    expect(rows.get('ev-1')).toEqual(await store.getEvidence('ev-1'));
    expect(rows.get('ev-2')).toEqual(await store.getEvidence('ev-2'));
  });

  it('[LIFE-013, LIFE-008] the results of several whole stages come from one query, parts and other reviews left out', async () => {
    await store.put('rev-1', 'discover_deployments', { a: 1 });
    await store.put('rev-1', 'compare', { observations: [] });
    await store.putPart('rev-1', 'compare', 'sc-1', { part: true });
    await store.put('rev-2', 'plan_scenarios', { other: true });
    const statements: string[] = [];
    const all = driver.all.bind(driver);
    driver.all = async (sql, params) => {
      statements.push(sql);
      return all(sql, params);
    };
    const got = await store.getMany('rev-1', ['discover_deployments', 'plan_scenarios', 'compare']);
    expect(statements).toHaveLength(1);
    expect(Object.fromEntries(got)).toEqual({ discover_deployments: { value: { a: 1 } }, compare: { value: { observations: [] } } });
  });
});
