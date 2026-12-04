import { PART_NAME, type ApiTokenRecord, type MetadataStore, type Page, type SpendFilter, type SpendSummary, type StoredAuthProfile, type UsageSummary } from '@yomorai/core';
import {
  AuditRecord,
  BaselineCacheEntry,
  DEFAULT_REPO_SETTINGS,
  Deployment,
  Environment,
  EvidenceGap,
  EvidenceItem,
  Finding,
  IntentRecord,
  MemoryEntry,
  NoiseCandidate,
  RepoConfig,
  RepoSettings,
  ReportSummary,
  Review,
  ReviewReport,
  StoredReportSummary,
  Scenario,
  SpendEntry,
  StageName,
  TestCandidate,
  UsageEvent,
  YomoraiError,
  summarizeReport,
  type AuditInput,
  type ChainCheck,
  type ChainStillGrowing,
  type EvidenceKind,
  type ReviewState,
  type SpendEntryInput,
} from '@yomorai/schemas';
import { canonicalJson, sha256Hex } from '@yomorai/security';
import { applyMigrations, MIGRATIONS, schemaStatus, type Migration, type SchemaStatus } from './migrations.ts';
import { EVIDENCE_EXPIRED_PREFIX } from './retention.ts';
import type { SqlDriver, SqlStatement, SqlValue } from './sql.ts';

export interface StorageClock {
  /** Milliseconds since the epoch. */
  now(): number;
}

export interface SqlMetadataStoreOptions {
  clock: StorageClock;
  /**
   * Values that must never reach the audit log (AUDIT-002, defence in depth). A function is asked at every
   * append, so values that become known after the store was built (DEPLOYOPS-010) are covered too.
   */
  secretValues?: readonly string[] | (() => readonly string[]);
  /** Migration set to apply and expect; defaults to the built-in set. */
  migrations?: readonly Migration[];
  /** Waits between attempts when another writer appended to the audit log first; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** Per-review documents that `MetadataStore` saves but does not read back; used by the export. */
export interface ReviewDocumentReader {
  listDeployments(reviewId: string): Promise<Deployment[]>;
  getIntent(reviewId: string): Promise<IntentRecord | null>;
  listScenarios(reviewId: string): Promise<Scenario[]>;
  listGaps(reviewId: string): Promise<EvidenceGap[]>;
}

/** The part of a zod schema this module relies on. */
interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } };
}

function checkWrite<T>(schema: Parser<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new YomoraiError('invalid_input', `invalid ${what}: ${result.error.message}`);
  return result.data;
}

function readDoc<T>(schema: Parser<T>, json: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new YomoraiError('internal', `stored ${what} is not valid JSON`, { cause: error });
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new YomoraiError('internal', `stored ${what} does not match its schema: ${result.error.message}`);
  return result.data;
}

/** One canonical spelling per instant, so that timestamps compare correctly as text. */
function normIso(value: string, what: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new YomoraiError('invalid_input', `invalid ${what}: expected an ISO-8601 timestamp`);
  return new Date(ms).toISOString();
}

const encodeCursor = (createdAt: string, id: string): string =>
  btoa(JSON.stringify([createdAt, id]))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(atob(cursor.replace(/-/g, '+').replace(/_/g, '/')));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string') {
      return [value[0], value[1]];
    }
  } catch {
    // fall through
  }
  throw new YomoraiError('invalid_input', 'invalid cursor');
}

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.trunc(n)));

/**
 * D1 binds at most 100 parameters to one statement. Lists that go into `IN (…)` are cut into chunks that leave
 * room for the statement's other parameters.
 */
export const IN_CHUNK = 90;

function chunks<T>(items: readonly T[], size: number = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const marks = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

/** How long an expired or invalidated baseline-cache row is kept before the retention run removes it. */
export const BASELINE_CACHE_PRUNE_MS = 24 * 60 * 60 * 1000;

/** True if `secret` occurs in any string (key or value) of `value`. */
function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === 'string') return secrets.some((s) => value.includes(s));
  if (typeof value === 'number' || typeof value === 'boolean') return secrets.includes(String(value));
  if (Array.isArray(value)) return value.some((v) => containsSecret(v, secrets));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => containsSecret(k, secrets) || containsSecret(v, secrets));
  }
  return false;
}

type ListTable = 'deployments' | 'scenarios' | 'evidence_gaps' | 'findings';

interface EvidenceRow {
  doc: string;
  expired_at: string | null;
}

interface AuditRow {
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
}

interface TokenRow {
  id: string;
  repository: string;
  name: string;
  token_hash: string;
  scopes_json: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const AUDIT_COLUMNS = 'seq, ts, actor_type, actor_id, action, target_json, outcome, reason, prev_hash, hash';
const AUDIT_APPEND_ATTEMPTS = 12;
const AUDIT_BACKOFF_CAP_MS = 250;
const AUDIT_VERIFY_PAGE = 500;
/**
 * AUDIT-008: how many times one verification walks on to a head that moved during the walk. A chain that is
 * still growing after that is reported as such, never as broken, and the walk always ends.
 */
export const CHAIN_CATCH_UP_ROUNDS = 5;
const stillGrowing = (verifiedThroughSeq: number, what: string): ChainStillGrowing => ({
  ok: false,
  growing: true,
  verifiedThroughSeq,
  reason: `the ${what} kept growing while it was verified: everything through ${verifiedThroughSeq} is intact, newer ones were not checked yet`,
});
/** D1 binds at most 100 parameters per statement: the most ids or keys one read takes. */
const MAX_SUMMARY_IDS = 100;

/**
 * The statements of a change that is audited with it (AUDIT-006). `won` is a SQL condition, with its
 * parameters, that is true exactly when the audit record of the same transaction took the head of the
 * chain; every statement must apply only when it holds (`... AND ` + won, or `WHERE ` + won).
 */
type AuditedWrites = (won: string, wonParams: readonly SqlValue[]) => SqlStatement[];
/** A change applied without an audit record: the condition is always true. */
const UNAUDITED = { sql: '1', params: [] as SqlValue[] };

const auditHash = (record: Omit<AuditRecord, 'hash'>): Promise<string> => sha256Hex(record.prevHash + canonicalJson(record));
const spendHash = (entry: Omit<SpendEntry, 'hash'>): Promise<string> => sha256Hex(entry.prevHash + canonicalJson(entry));

/**
 * Structured metadata over SQLite (STORE-001). Every record is validated with
 * its schema when written and parsed again when read.
 */
export class SqlMetadataStore implements MetadataStore, ReviewDocumentReader {
  private readonly db: SqlDriver;
  private readonly clock: StorageClock;
  private readonly secrets: () => readonly string[];
  private readonly migrations: readonly Migration[];
  private readonly sleep: (ms: number) => Promise<void>;
  /** Serialises audit appends made through this instance. */
  private auditQueue: Promise<unknown> = Promise.resolve();
  /** Serialises spend appends made through this instance. */
  private spendQueue: Promise<unknown> = Promise.resolve();

  constructor(driver: SqlDriver, options: SqlMetadataStoreOptions) {
    this.db = driver;
    this.clock = options.clock;
    const values = options.secretValues ?? [];
    this.secrets =
      typeof values === 'function'
        ? () => values().filter((s) => s.length > 0)
        : (() => {
            const fixed = values.filter((s) => s.length > 0);
            return () => fixed;
          })();
    this.migrations = options.migrations ?? MIGRATIONS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /* ------------------------------------------------------------- schema */

  migrate(): Promise<number> {
    return applyMigrations(this.db, { now: () => this.nowIso(), migrations: this.migrations });
  }

  schemaStatus(): Promise<SchemaStatus> {
    return schemaStatus(this.db, this.migrations);
  }

  /* ------------------------------------------------------------ reviews */

  async saveReview(review: Review): Promise<void> {
    const r = checkWrite(Review, review, 'review');
    await this.db.run(
      `INSERT INTO reviews (id, repository, pr_number, head_sha, state, created_at, updated_at, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET repository = excluded.repository, pr_number = excluded.pr_number, head_sha = excluded.head_sha,
         state = excluded.state, created_at = excluded.created_at, updated_at = excluded.updated_at, doc = excluded.doc`,
      [r.id, r.target.repository, r.target.prNumber, r.target.headSha, r.state, normIso(r.createdAt, 'createdAt'), normIso(r.updatedAt, 'updatedAt'), JSON.stringify(r)],
    );
  }

  async getReview(reviewId: string): Promise<Review | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM reviews WHERE id = ?', [reviewId]);
    return rows[0] ? readDoc(Review, rows[0].doc, 'review') : null;
  }

  async listReviews(filter: { repository: string; prNumber?: number; state?: ReviewState; limit?: number; cursor?: string | null }): Promise<Page<Review>> {
    const limit = clamp(filter.limit ?? 50, 1, 200);
    const where = ['repository = ?'];
    const params: SqlValue[] = [filter.repository];
    if (filter.prNumber !== undefined) {
      where.push('pr_number = ?');
      params.push(filter.prNumber);
    }
    // DASH-012: filtered before LIMIT, so a page holds `limit` reviews in that state whenever there are that many.
    if (filter.state !== undefined) {
      where.push('state = ?');
      params.push(filter.state);
    }
    if (filter.cursor) {
      const [createdAt, id] = decodeCursor(filter.cursor);
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(createdAt, createdAt, id);
    }
    const rows = await this.db.all<{ id: string; created_at: string; doc: string }>(`SELECT id, created_at, doc FROM reviews WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, [
      ...params,
      limit + 1,
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => readDoc(Review, row.doc, 'review')),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }

  async reviewPrNumbers(reviewIds: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const ids of chunks([...new Set(reviewIds)])) {
      const rows = await this.db.all<{ id: string; pr_number: number }>(`SELECT id, pr_number FROM reviews WHERE id IN (${marks(ids.length)})`, ids);
      for (const row of rows) out.set(row.id, Number(row.pr_number));
    }
    return out;
  }

  /* ----------------------------------------------------------- evidence */

  private evidenceFromRow(row: EvidenceRow): EvidenceItem {
    const item = readDoc(EvidenceItem, row.doc, 'evidence item');
    return row.expired_at ? { ...item, note: EVIDENCE_EXPIRED_PREFIX + row.expired_at } : item;
  }

  async putEvidence(item: EvidenceItem): Promise<void> {
    const insert = this.evidenceInsert(item);
    const { changes } = await this.db.run(insert.sql, insert.params);
    if (changes === 0) await this.sameEvidence(insert.item);
  }

  /** One transaction for the inserts; an id that already existed is then checked as `putEvidence` checks it. */
  async putEvidenceMany(items: readonly EvidenceItem[]): Promise<void> {
    if (items.length === 0) return;
    const inserts = items.map((item) => this.evidenceInsert(item));
    const results = await this.db.batch(inserts.map(({ sql, params }) => ({ sql, params })));
    for (const [i, insert] of inserts.entries()) if (results[i]!.changes === 0) await this.sameEvidence(insert.item);
  }

  private evidenceInsert(item: EvidenceItem): { sql: string; params: SqlValue[]; item: EvidenceItem } {
    const e = checkWrite(EvidenceItem, item, 'evidence item');
    if (e.note?.startsWith(EVIDENCE_EXPIRED_PREFIX)) {
      throw new YomoraiError('invalid_input', `evidence notes starting with "${EVIDENCE_EXPIRED_PREFIX}" are reserved`);
    }
    return {
      sql: `INSERT OR IGNORE INTO evidence
         (id, review_id, kind, environment, scenario_id, execution_id, checkpoint, attempt, sha256, bytes, expires_at, expired_at, created_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      params: [
        e.id,
        e.reviewId,
        e.kind,
        e.metadata.environment,
        e.metadata.scenarioId,
        e.metadata.executionId,
        e.metadata.checkpoint,
        e.metadata.attempt,
        e.sha256,
        e.bytes,
        e.expiresAt === null ? null : normIso(e.expiresAt, 'expiresAt'),
        this.nowIso(),
        JSON.stringify(e),
      ],
      item: e,
    };
  }

  /** STORE-003: the id exists. The same content is a retry and a no-op; anything else is refused. */
  private async sameEvidence(e: EvidenceItem): Promise<void> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM evidence WHERE id = ?', [e.id]);
    const existing = rows[0] ? readDoc(EvidenceItem, rows[0].doc, 'evidence item') : null;
    if (!existing || canonicalJson(existing) !== canonicalJson(e)) {
      throw new YomoraiError('invalid_input', `evidence ${e.id} already exists with different content; evidence is write-once`);
    }
  }

  async getEvidence(evidenceId: string): Promise<EvidenceItem | null> {
    const rows = await this.db.all<EvidenceRow>('SELECT doc, expired_at FROM evidence WHERE id = ?', [evidenceId]);
    return rows[0] ? this.evidenceFromRow(rows[0]) : null;
  }

  async getEvidenceMany(evidenceIds: readonly string[]): Promise<Map<string, EvidenceItem>> {
    const out = new Map<string, EvidenceItem>();
    for (const ids of chunks([...new Set(evidenceIds)])) {
      const rows = await this.db.all<EvidenceRow & { id: string }>(`SELECT id, doc, expired_at FROM evidence WHERE id IN (${marks(ids.length)})`, ids);
      for (const row of rows) out.set(row.id, this.evidenceFromRow(row));
    }
    return out;
  }

  async listEvidence(reviewId: string, filter: { kind?: EvidenceKind; scenarioId?: string; environment?: Environment } = {}): Promise<EvidenceItem[]> {
    const where = ['review_id = ?'];
    const params: SqlValue[] = [reviewId];
    if (filter.kind !== undefined) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.scenarioId !== undefined) {
      where.push('scenario_id = ?');
      params.push(filter.scenarioId);
    }
    if (filter.environment !== undefined) {
      where.push('environment = ?');
      params.push(filter.environment);
    }
    const rows = await this.db.all<EvidenceRow>(`SELECT doc, expired_at FROM evidence WHERE ${where.join(' AND ')} ORDER BY rowid`, params);
    return rows.map((row) => this.evidenceFromRow(row));
  }

  async listExpiredEvidence(nowIso: string, limit: number): Promise<EvidenceItem[]> {
    const rows = await this.db.all<EvidenceRow>('SELECT doc, expired_at FROM evidence WHERE expired_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at, id LIMIT ?', [
      normIso(nowIso, 'time'),
      clamp(limit, 0, 10_000),
    ]);
    return rows.map((row) => this.evidenceFromRow(row));
  }

  async markEvidenceExpired(evidenceId: string, atIso: string): Promise<void> {
    const { changes } = await this.db.run('UPDATE evidence SET expired_at = ? WHERE id = ? AND expired_at IS NULL', [normIso(atIso, 'time'), evidenceId]);
    if (changes > 0) return;
    const rows = await this.db.all('SELECT 1 AS x FROM evidence WHERE id = ?', [evidenceId]);
    if (rows.length === 0) throw new YomoraiError('not_found', `evidence ${evidenceId} does not exist`);
  }

  async markEvidenceExpiredMany(evidenceIds: readonly string[], atIso: string): Promise<void> {
    const at = normIso(atIso, 'time');
    const statements = chunks([...new Set(evidenceIds)]).map((ids) => ({ sql: `UPDATE evidence SET expired_at = ? WHERE expired_at IS NULL AND id IN (${marks(ids.length)})`, params: [at, ...ids] }));
    if (statements.length > 0) await this.db.batch(statements);
  }

  async referencedBlobs(sha256s: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const now = this.nowIso();
    for (const hashes of chunks([...new Set(sha256s)])) {
      const rows = await this.db.all<{ sha256: string }>(
        `SELECT DISTINCT sha256 FROM evidence WHERE sha256 IN (${marks(hashes.length)}) AND expired_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        [...hashes, now],
      );
      for (const row of rows) out.add(row.sha256);
    }
    return out;
  }

  /**
   * True while a row whose retention has not passed (by this store's clock)
   * and which has not been marked expired references the blob.
   */
  async blobReferenced(sha256: string): Promise<boolean> {
    const rows = await this.db.all('SELECT 1 AS x FROM evidence WHERE sha256 = ? AND expired_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1', [sha256, this.nowIso()]);
    return rows.length > 0;
  }

  /* --------------------------------------------------- review documents */

  private async replaceList<T>(table: ListTable, reviewId: string, items: readonly T[], idOf: (item: T, index: number) => string): Promise<void> {
    await this.db.batch([
      { sql: `DELETE FROM ${table} WHERE review_id = ?`, params: [reviewId] },
      ...items.map((item, i) => ({
        sql: `INSERT INTO ${table} (review_id, position, item_id, doc) VALUES (?, ?, ?, ?)`,
        params: [reviewId, i, idOf(item, i), JSON.stringify(item)],
      })),
    ]);
  }

  private async readList<T>(table: ListTable, reviewId: string, schema: Parser<T>, what: string): Promise<T[]> {
    const rows = await this.db.all<{ doc: string }>(`SELECT doc FROM ${table} WHERE review_id = ? ORDER BY position`, [reviewId]);
    return rows.map((row) => readDoc(schema, row.doc, what));
  }

  async saveDeployments(reviewId: string, deployments: Deployment[]): Promise<void> {
    const items = deployments.map((d) => checkWrite(Deployment, d, 'deployment'));
    await this.replaceList('deployments', reviewId, items, (d) => d.deploymentId);
  }

  listDeployments(reviewId: string): Promise<Deployment[]> {
    return this.readList('deployments', reviewId, Deployment, 'deployment');
  }

  async saveIntent(reviewId: string, intent: IntentRecord): Promise<void> {
    const doc = checkWrite(IntentRecord, intent, 'intent record');
    await this.db.run(
      `INSERT INTO intent_records (review_id, doc, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (review_id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
      [reviewId, JSON.stringify(doc), this.nowIso()],
    );
  }

  async getIntent(reviewId: string): Promise<IntentRecord | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM intent_records WHERE review_id = ?', [reviewId]);
    return rows[0] ? readDoc(IntentRecord, rows[0].doc, 'intent record') : null;
  }

  async saveScenarios(reviewId: string, scenarios: Scenario[]): Promise<void> {
    const items = scenarios.map((s) => checkWrite(Scenario, s, 'scenario'));
    await this.replaceList('scenarios', reviewId, items, (s) => s.id);
  }

  listScenarios(reviewId: string): Promise<Scenario[]> {
    return this.readList('scenarios', reviewId, Scenario, 'scenario');
  }

  async saveGaps(reviewId: string, gaps: EvidenceGap[]): Promise<void> {
    const items = gaps.map((g) => checkWrite(EvidenceGap, g, 'evidence gap'));
    await this.replaceList('evidence_gaps', reviewId, items, (_g, i) => String(i));
  }

  listGaps(reviewId: string): Promise<EvidenceGap[]> {
    return this.readList('evidence_gaps', reviewId, EvidenceGap, 'evidence gap');
  }

  async saveFindings(reviewId: string, findings: Finding[]): Promise<void> {
    const items = findings.map((f) => checkWrite(Finding, f, 'finding'));
    await this.replaceList('findings', reviewId, items, (f) => f.id);
  }

  listFindings(reviewId: string): Promise<Finding[]> {
    return this.readList('findings', reviewId, Finding, 'finding');
  }

  async saveReport(report: ReviewReport): Promise<void> {
    const doc = checkWrite(ReviewReport, report, 'review report');
    // STORE-007: the summary is written by the same statement as the report, so it can never describe another one.
    const summary: StoredReportSummary = { generatedAt: doc.generatedAt, summary: checkWrite(ReportSummary, summarizeReport(doc), 'report summary') };
    await this.db.run(
      `INSERT INTO reports (review_id, generated_at, doc, summary) VALUES (?, ?, ?, ?)
       ON CONFLICT (review_id) DO UPDATE SET generated_at = excluded.generated_at, doc = excluded.doc, summary = excluded.summary`,
      [doc.reviewId, doc.generatedAt, JSON.stringify(doc), JSON.stringify(summary)],
    );
  }

  async getReport(reviewId: string): Promise<ReviewReport | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM reports WHERE review_id = ?', [reviewId]);
    return rows[0] ? readDoc(ReviewReport, rows[0].doc, 'review report') : null;
  }

  /**
   * STORE-007: one query for a page of reviews. A report stored before summaries were kept is read whole once,
   * summarized with the same function as at write time, and its summary written back for the next list.
   */
  async getReportSummaries(reviewIds: readonly string[]): Promise<Map<string, ReportSummary>> {
    const ids = [...new Set(reviewIds)];
    const out = new Map<string, ReportSummary>();
    if (ids.length === 0) return out;
    if (ids.length > MAX_SUMMARY_IDS) throw new YomoraiError('invalid_input', `at most ${MAX_SUMMARY_IDS} report summaries per read`);
    // A summary counts only for the report it was made from: one written by an older release, or before the report
    // was saved again, names another generation and is made again from the report.
    const rows = await this.db.all<{ review_id: string; summary: string | null; doc: string | null }>(
      `SELECT review_id, summary, CASE WHEN summary IS NULL OR NOT json_valid(summary) OR json_extract(summary, '$.generatedAt') IS NOT generated_at THEN doc END AS doc
       FROM reports WHERE review_id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
    const backfill: SqlStatement[] = [];
    for (const row of rows) {
      if (row.doc === null && row.summary !== null) {
        out.set(row.review_id, readDoc(StoredReportSummary, row.summary, 'report summary').summary);
      } else if (row.doc !== null) {
        const report = readDoc(ReviewReport, row.doc, 'review report');
        const stored: StoredReportSummary = { generatedAt: report.generatedAt, summary: summarizeReport(report) };
        out.set(row.review_id, stored.summary);
        // Only over what was read: a report saved since (even with the same generatedAt) carries its own summary,
        // which this write must not replace, so it applies only while the summary is still the one read.
        backfill.push({
          sql: 'UPDATE reports SET summary = ? WHERE review_id = ? AND generated_at = ? AND summary IS ?',
          params: [JSON.stringify(stored), row.review_id, report.generatedAt, row.summary],
        });
      }
    }
    if (backfill.length > 0) {
      try {
        await this.db.batch(backfill);
      } catch {
        // The summaries were computed and returned; the next read computes them again.
      }
    }
    return out;
  }

  /* ---------------------------------------------------- test candidates */

  async saveTestCandidates(candidates: TestCandidate[]): Promise<void> {
    const items = candidates.map((c) => checkWrite(TestCandidate, c, 'test candidate'));
    if (items.length === 0) return;
    await this.db.batch(
      items.map((c) => ({
        sql: `INSERT INTO test_candidates (id, review_id, scenario_id, state, doc) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (id) DO UPDATE SET review_id = excluded.review_id, scenario_id = excluded.scenario_id, state = excluded.state, doc = excluded.doc`,
        params: [c.id, c.reviewId, c.scenarioId, c.state, JSON.stringify(c)],
      })),
    );
  }

  async getTestCandidate(id: string): Promise<TestCandidate | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM test_candidates WHERE id = ?', [id]);
    return rows[0] ? readDoc(TestCandidate, rows[0].doc, 'test candidate') : null;
  }

  async listTestCandidates(filter: { reviewId?: string; repository?: string }): Promise<TestCandidate[]> {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter.reviewId !== undefined) {
      where.push('review_id = ?');
      params.push(filter.reviewId);
    }
    if (filter.repository !== undefined) {
      where.push('review_id IN (SELECT id FROM reviews WHERE repository = ?)');
      params.push(filter.repository);
    }
    const rows = await this.db.all<{ doc: string }>(`SELECT doc FROM test_candidates${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid`, params);
    return rows.map((row) => readDoc(TestCandidate, row.doc, 'test candidate'));
  }

  async updateTestCandidate(id: string, patch: Pick<TestCandidate, 'state' | 'decidedBy' | 'decidedAt'>): Promise<void> {
    const current = await this.getTestCandidate(id);
    if (!current) throw new YomoraiError('not_found', `test candidate ${id} does not exist`);
    const next = checkWrite(TestCandidate, { ...current, state: patch.state, decidedBy: patch.decidedBy, decidedAt: patch.decidedAt }, 'test candidate');
    await this.db.run('UPDATE test_candidates SET state = ?, doc = ? WHERE id = ?', [next.state, JSON.stringify(next), id]);
  }

  /**
   * TESTGEN-004, AUDIT-006: record a decision only if the candidate is still in state `from`, in the same
   * transaction as its audit record. False, with nothing written, when another decision got there first.
   */
  async decideTestCandidate(id: string, from: TestCandidate['state'], patch: Pick<TestCandidate, 'state' | 'decidedBy' | 'decidedAt'>, audit: AuditInput): Promise<boolean> {
    const current = await this.getTestCandidate(id);
    if (!current) throw new YomoraiError('not_found', `test candidate ${id} does not exist`);
    if (current.state !== from) return false;
    const next = checkWrite(TestCandidate, { ...current, state: patch.state, decidedBy: patch.decidedBy, decidedAt: patch.decidedAt }, 'test candidate');
    const record = await this.appendAuditWith(
      audit,
      (won, wonParams) => [{ sql: `UPDATE test_candidates SET state = ?, doc = ? WHERE id = ? AND state = ? AND ${won}`, params: [next.state, JSON.stringify(next), id, from, ...wonParams] }],
      { sql: 'EXISTS (SELECT 1 FROM test_candidates WHERE id = ? AND state = ?)', params: [id, from] },
    );
    return record !== null;
  }

  /* -------------------------------------------------------------- usage */

  /** Idempotent per event id, so a retried stage does not count its usage twice. */
  async appendUsage(events: UsageEvent[], repository: string): Promise<void> {
    const items = events.map((e) => checkWrite(UsageEvent, e, 'usage event'));
    if (items.length === 0) return;
    await this.db.batch(
      items.map((e) => {
        const at = normIso(e.at, 'usage time');
        return {
          sql: `INSERT OR IGNORE INTO usage_events (id, review_id, repository, meter, subject, quantity, cost_usd, at, month, doc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [e.id, e.reviewId, repository, e.meter, e.subject, e.quantity, e.costUsd, at, at.slice(0, 7), JSON.stringify(e)],
        };
      }),
    );
  }

  async usageSummary(repository: string, month: string): Promise<UsageSummary> {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new YomoraiError('invalid_input', 'month must be given as YYYY-MM');
    const byMeter = await this.db.all<{ meter: string; subject: string; quantity: number; costUsd: number }>(
      `SELECT meter, subject, SUM(quantity) AS quantity, SUM(cost_usd) AS costUsd FROM usage_events
       WHERE repository = ? AND month = ? GROUP BY meter, subject ORDER BY meter, subject`,
      [repository, month],
    );
    const byReview = await this.db.all<{ reviewId: string; costUsd: number }>(
      `SELECT review_id AS reviewId, SUM(cost_usd) AS costUsd FROM usage_events
       WHERE repository = ? AND month = ? GROUP BY review_id ORDER BY review_id`,
      [repository, month],
    );
    return {
      repository,
      month,
      totalUsd: byReview.reduce((sum, r) => sum + Number(r.costUsd), 0),
      byMeter: byMeter.map((r) => ({ meter: r.meter, subject: r.subject, quantity: Number(r.quantity), costUsd: Number(r.costUsd) })),
      byReview: byReview.map((r) => ({ reviewId: r.reviewId, costUsd: Number(r.costUsd) })),
    };
  }

  /* -------------------------------------------------------------- audit */

  appendAudit(record: AuditInput): Promise<AuditRecord> {
    return this.appendAuditWith(record, () => []) as Promise<AuditRecord>;
  }

  /**
   * AUDIT-006: append `input` and apply `writes` in one transaction, so that the change and its audit
   * record take effect together or not at all. With a `guard` (a SQL condition and its parameters),
   * nothing happens unless the guard holds when the transaction runs; the answer is then null.
   */
  private appendAuditWith(input: AuditInput, writes: AuditedWrites, guard?: { sql: string; params: readonly SqlValue[] }): Promise<AuditRecord | null> {
    const result = this.auditQueue.then(() => this.appendAuditNow(input, writes, guard));
    this.auditQueue = result.catch(() => undefined);
    return result;
  }

  /** Run `writes` alone when there is no audit record, or in the audit record's transaction when there is. */
  private async writeAudited(audit: AuditInput | undefined, writes: AuditedWrites): Promise<void> {
    if (audit) await this.appendAuditWith(audit, writes);
    else await this.db.batch(writes(UNAUDITED.sql, UNAUDITED.params));
  }

  private async appendAuditNow(input: AuditInput, writes: AuditedWrites, guard?: { sql: string; params: readonly SqlValue[] }): Promise<AuditRecord | null> {
    const secrets = this.secrets();
    if (secrets.length > 0 && containsSecret(input, secrets)) {
      // AUDIT-002. The message deliberately does not echo the record.
      throw new YomoraiError('invalid_input', 'audit record rejected: it contains a secret value');
    }
    const timestamp = input.timestamp ?? this.nowIso();
    let lastError: unknown;
    for (let attempt = 0; attempt < AUDIT_APPEND_ATTEMPTS; attempt++) {
      // Another writer got in first: back off (with jitter) so that a burst from it can finish.
      if (attempt > 0) await this.sleep(Math.min(AUDIT_BACKOFF_CAP_MS, 2 ** (attempt - 1)) * (0.5 + Math.random()));
      const heads = await this.db.all<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_head WHERE id = 1');
      const head = heads[0];
      if (!head) throw new YomoraiError('internal', 'audit log is not initialised; apply migrations first');
      const draft = checkWrite(
        AuditRecord,
        { seq: Number(head.seq) + 1, timestamp, actor: input.actor, action: input.action, target: input.target, outcome: input.outcome, reason: input.reason, prevHash: head.hash, hash: '' },
        'audit record',
      );
      const { hash: _placeholder, ...body } = draft;
      const record: AuditRecord = { ...body, hash: await auditHash(body) };
      try {
        // Both statements depend on the head still being the one read above,
        // so concurrent writers cannot fork the chain: the loser retries.
        // The change itself is conditional on the same head, so it lands exactly when its record does.
        const won = 'EXISTS (SELECT 1 FROM audit_head WHERE id = 1 AND seq = ? AND hash = ?)';
        const results = await this.db.batch([
          {
            sql: 'UPDATE audit_head SET seq = ?, hash = ? WHERE id = 1 AND seq = ? AND hash = ?' + (guard ? ' AND ' + guard.sql : ''),
            params: [record.seq, record.hash, head.seq, head.hash, ...(guard?.params ?? [])],
          },
          {
            sql: `INSERT INTO audit_log (${AUDIT_COLUMNS}, repository)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM audit_head WHERE id = 1 AND seq = ? AND hash = ?)`,
            params: [
              record.seq,
              record.timestamp,
              record.actor.type,
              record.actor.id,
              record.action,
              JSON.stringify(record.target),
              record.outcome,
              record.reason,
              record.prevHash,
              record.hash,
              record.target.repository ?? null,
              record.seq,
              record.hash,
            ],
          },
          ...writes(won, [record.seq, record.hash]),
        ]);
        if (results[0]?.changes === 1 && results[1]?.changes === 1) return record;
        if (results[0]?.changes === 1 || results[1]?.changes === 1) {
          throw new YomoraiError('internal', 'audit log head and records disagree');
        }
        if (guard) {
          // Nothing applied. If the head is still the one read above, no other writer got in first: the guard failed.
          const now = (await this.db.all<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_head WHERE id = 1'))[0];
          if (now && Number(now.seq) === Number(head.seq) && now.hash === head.hash) return null;
        }
      } catch (error) {
        if (error instanceof YomoraiError) throw error;
        // A refused change (a unique key taken) is not a race with another writer: trying again cannot help. The
        // exception is the record's own sequence number: another writer appended an identical record (same input,
        // same moment, same previous hash) first, so this one's condition on the head matched theirs; the
        // transaction was rolled back and is tried again on the new head.
        if (error instanceof Error && /constraint/i.test(error.message) && !/audit_log\.seq/.test(error.message)) throw error;
        lastError = error;
      }
    }
    throw new YomoraiError('internal', 'could not append to the audit log: too many concurrent writers', { retryable: true, cause: lastError });
  }

  private static auditFromRow(row: AuditRow): AuditRecord | null {
    let target: unknown;
    try {
      target = JSON.parse(row.target_json);
    } catch {
      return null;
    }
    const parsed = AuditRecord.safeParse({
      seq: row.seq,
      timestamp: row.ts,
      actor: { type: row.actor_type, id: row.actor_id },
      action: row.action,
      target,
      outcome: row.outcome,
      reason: row.reason,
      prevHash: row.prev_hash,
      hash: row.hash,
    });
    return parsed.success ? parsed.data : null;
  }

  /** Newest first. */
  async listAudit(filter: { repository?: string; limit?: number; beforeSeq?: number }): Promise<AuditRecord[]> {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter.repository !== undefined) {
      where.push('repository = ?');
      params.push(filter.repository);
    }
    if (filter.beforeSeq !== undefined) {
      where.push('seq < ?');
      params.push(filter.beforeSeq);
    }
    const rows = await this.db.all<AuditRow>(`SELECT ${AUDIT_COLUMNS} FROM audit_log${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`, [
      ...params,
      clamp(filter.limit ?? 100, 1, 1000),
    ]);
    return rows.map((row) => {
      const record = SqlMetadataStore.auditFromRow(row);
      if (!record) throw new YomoraiError('internal', `stored audit record ${row.seq} does not match its schema`);
      return record;
    });
  }

  /**
   * AUDIT-003: recompute the whole chain and report the first modified, deleted or reordered record.
   * Records may be appended while the chain is walked. An append moves the head in the same transaction as
   * its records, so the head is read after the walk: while it names records the walk did not reach, they were
   * appended meanwhile and the walk resumes up to it; a record up to a head read earlier that the resumed walk
   * cannot find was deleted. After CHAIN_CATCH_UP_ROUNDS resumptions the log is reported as still growing.
   */
  async verifyAudit(): Promise<ChainCheck<'records'>> {
    let expectedSeq = 1;
    let prevHash = '';
    let head: { seq: number; hash: string } | undefined;
    let rounds = 0;
    // Rows the walk cannot reach: numbered below 1 (planted outside the chain). Checked before any result,
    // so a log that is still growing never hides one.
    const outsideChain = async (): Promise<ChainCheck<'records'> | null> => {
      const stray = await this.db.all<{ seq: number }>('SELECT seq FROM audit_log WHERE seq < 1 ORDER BY seq LIMIT 1');
      return stray[0] ? { ok: false, brokenAtSeq: 1, reason: `a record numbered ${Number(stray[0].seq)} is outside the chain: inserted` } : null;
    };
    for (;;) {
      const rows = await this.db.all<AuditRow & { repository: string | null }>(`SELECT ${AUDIT_COLUMNS}, repository FROM audit_log WHERE seq >= ? ORDER BY seq LIMIT ?`, [
        expectedSeq,
        AUDIT_VERIFY_PAGE,
      ]);
      for (const row of rows) {
        const seq = Number(row.seq);
        if (seq !== expectedSeq) {
          return { ok: false, brokenAtSeq: expectedSeq, reason: `record ${expectedSeq} is missing: deleted (next record found is ${seq})` };
        }
        if (row.prev_hash !== prevHash) {
          return { ok: false, brokenAtSeq: seq, reason: `record ${seq} does not link to the record before it: reordered or inserted` };
        }
        const record = SqlMetadataStore.auditFromRow(row);
        if (!record) return { ok: false, brokenAtSeq: seq, reason: `record ${seq} is not a valid audit record: modified` };
        const { hash, ...body } = record;
        if ((await auditHash(body)) !== hash) {
          return { ok: false, brokenAtSeq: seq, reason: `record ${seq} does not match its hash: modified` };
        }
        // The repository column is a copy of the hashed target, kept for filtering; a copy that
        // disagrees would hide the record from its repository's audit view.
        if ((row.repository ?? null) !== (record.target.repository ?? null)) {
          return { ok: false, brokenAtSeq: seq, reason: `record ${seq} is filed under another repository than it names: modified` };
        }
        prevHash = hash;
        expectedSeq++;
      }
      if (rows.length < AUDIT_VERIFY_PAGE) {
        if (head && Number(head.seq) > expectedSeq - 1) {
          return { ok: false, brokenAtSeq: expectedSeq, reason: `record ${expectedSeq} is missing: deleted from the end of the log` };
        }
        head = (await this.db.all<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_head WHERE id = 1'))[0];
        if (!head) return { ok: false, brokenAtSeq: expectedSeq, reason: 'the audit head is missing: deleted' };
        if (Number(head.seq) > expectedSeq - 1) {
          if (++rounds > CHAIN_CATCH_UP_ROUNDS) return (await outsideChain()) ?? stillGrowing(expectedSeq - 1, 'audit log');
          continue;
        }
        break;
      }
    }
    const stray = await outsideChain();
    if (stray) return stray;
    if (Number(head.seq) < expectedSeq - 1 || head.hash !== prevHash) {
      const at = Math.max(1, Math.min(Number(head.seq) + 1, expectedSeq - 1));
      return { ok: false, brokenAtSeq: at, reason: 'the audit head does not match the newest record: modified' };
    }
    return { ok: true, records: expectedSeq - 1 };
  }

  /* ------------------------------------------------------------- config */

  /** Config versions are immutable: saving the same version again with other content is refused. */
  async saveConfig(repository: string, version: string, config: RepoConfig, author: string, audit?: AuditInput): Promise<void> {
    const doc = checkWrite(RepoConfig, config, 'repository configuration');
    const differs = async () => {
      const existing = await this.getConfig(repository, version);
      return existing !== null && canonicalJson(existing.config) !== canonicalJson(doc);
    };
    const conflict = () => new YomoraiError('invalid_input', `configuration version ${version} already exists with different content`);
    // Refused before anything is written, so a refused save leaves no audit record behind.
    if (audit && (await differs())) throw conflict();
    const insert = (won: string, wonParams: readonly SqlValue[]): SqlStatement[] => [
      {
        sql: `INSERT OR IGNORE INTO repo_config_versions (repository, version, config_json, author, saved_at) SELECT ?, ?, ?, ?, ? WHERE ${won}`,
        params: [repository, version, JSON.stringify(doc), author, this.nowIso(), ...wonParams],
      },
    ];
    if (audit) {
      // AUDIT-006: audited only by the save that inserted the version. A save that lost a race to the same version
      // writes no record: the same content was saved by the other one (and audited there), other content is refused.
      const guard = { sql: 'NOT EXISTS (SELECT 1 FROM repo_config_versions WHERE repository = ? AND version = ?)', params: [repository, version] };
      if ((await this.appendAuditWith(audit, insert, guard)) !== null) return;
      if (await differs()) throw conflict();
      return;
    }
    const [result] = await this.db.batch(insert(UNAUDITED.sql, UNAUDITED.params));
    if ((result?.changes ?? 0) > 0) return;
    if ((await this.getConfig(repository, version)) === null || (await differs())) throw conflict();
  }

  async getConfig(repository: string, version?: string): Promise<{ version: string; config: RepoConfig; author: string; savedAt: string } | null> {
    const rows = await this.db.all<{ version: string; config_json: string; author: string; saved_at: string }>(
      version === undefined
        ? 'SELECT version, config_json, author, saved_at FROM repo_config_versions WHERE repository = ? ORDER BY seq DESC LIMIT 1'
        : 'SELECT version, config_json, author, saved_at FROM repo_config_versions WHERE repository = ? AND version = ?',
      version === undefined ? [repository] : [repository, version],
    );
    const row = rows[0];
    return row ? { version: row.version, config: readDoc(RepoConfig, row.config_json, 'repository configuration'), author: row.author, savedAt: row.saved_at } : null;
  }

  /* ------------------------------------------------------ auth profiles */

  async putAuthProfile(profile: StoredAuthProfile, audit?: AuditInput): Promise<void> {
    const environment = checkWrite(Environment, profile.environment, 'environment');
    if (!profile.repository || !profile.profileId || !profile.keyVersion) {
      throw new YomoraiError('invalid_input', 'invalid authentication profile: repository, profileId and keyVersion are required');
    }
    let blob: unknown;
    try {
      blob = JSON.parse(profile.encrypted);
    } catch {
      blob = null;
    }
    if (blob === null || typeof blob !== 'object' || Array.isArray(blob)) {
      throw new YomoraiError('invalid_input', 'invalid authentication profile: `encrypted` must be the JSON of an encrypted blob');
    }
    const updatedAt = normIso(profile.updatedAt, 'updatedAt');
    await this.writeAudited(audit, (won, wonParams) => [
      {
        sql: `INSERT INTO auth_profiles (repository, environment, profile_id, encrypted, key_version, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${won}
              ON CONFLICT (repository, environment, profile_id) DO UPDATE SET encrypted = excluded.encrypted, key_version = excluded.key_version, updated_at = excluded.updated_at`,
        params: [profile.repository, environment, profile.profileId, profile.encrypted, profile.keyVersion, updatedAt, ...wonParams],
      },
    ]);
  }

  async getAuthProfile(repository: string, environment: Environment, profileId: string): Promise<StoredAuthProfile | null> {
    const rows = await this.db.all<{ encrypted: string; key_version: string; updated_at: string }>(
      'SELECT encrypted, key_version, updated_at FROM auth_profiles WHERE repository = ? AND environment = ? AND profile_id = ?',
      [repository, environment, profileId],
    );
    const row = rows[0];
    return row ? { repository, environment, profileId, encrypted: row.encrypted, keyVersion: row.key_version, updatedAt: row.updated_at } : null;
  }

  /** Never returns the encrypted blob. */
  async listAuthProfiles(repository: string): Promise<Omit<StoredAuthProfile, 'encrypted'>[]> {
    const rows = await this.db.all<{ environment: string; profile_id: string; key_version: string; updated_at: string }>(
      'SELECT environment, profile_id, key_version, updated_at FROM auth_profiles WHERE repository = ? ORDER BY environment, profile_id',
      [repository],
    );
    return rows.map((row) => ({
      repository,
      environment: checkWrite(Environment, row.environment, 'environment'),
      profileId: row.profile_id,
      keyVersion: row.key_version,
      updatedAt: row.updated_at,
    }));
  }

  /* --------------------------------------------------------- API tokens */

  private static tokenFromRow(row: TokenRow): ApiTokenRecord {
    const scopes: unknown = JSON.parse(row.scopes_json);
    return {
      id: row.id,
      repository: row.repository,
      name: row.name,
      tokenHash: row.token_hash,
      scopes: Array.isArray(scopes) ? scopes.map(String) : [],
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
    };
  }

  async putApiToken(token: ApiTokenRecord, audit?: AuditInput): Promise<void> {
    if (!token.id || !token.repository || !token.tokenHash || !Array.isArray(token.scopes)) {
      throw new YomoraiError('invalid_input', 'invalid API token record: id, repository, tokenHash and scopes are required');
    }
    await this.writeAudited(audit, (won, wonParams) => [
      {
        sql: `INSERT INTO api_tokens (id, repository, name, token_hash, scopes_json, created_at, last_used_at, revoked_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${won}
              ON CONFLICT (id) DO UPDATE SET repository = excluded.repository, name = excluded.name, token_hash = excluded.token_hash,
                scopes_json = excluded.scopes_json, created_at = excluded.created_at, last_used_at = excluded.last_used_at, revoked_at = excluded.revoked_at`,
        params: [token.id, token.repository, token.name, token.tokenHash, JSON.stringify(token.scopes), token.createdAt, token.lastUsedAt, token.revokedAt, ...wonParams],
      },
    ]);
  }

  /** Returns revoked tokens too; the caller checks `revokedAt`. */
  async findApiToken(tokenHash: string): Promise<ApiTokenRecord | null> {
    const rows = await this.db.all<TokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', [tokenHash]);
    return rows[0] ? SqlMetadataStore.tokenFromRow(rows[0]) : null;
  }

  async listApiTokens(repository: string): Promise<ApiTokenRecord[]> {
    const rows = await this.db.all<TokenRow>('SELECT * FROM api_tokens WHERE repository = ? ORDER BY created_at, id', [repository]);
    return rows.map((row) => SqlMetadataStore.tokenFromRow(row));
  }

  /**
   * The first revocation time is kept; revoking again changes nothing. `audit` is appended in the same
   * transaction, and only by the call that revoked the token (AUDIT-006).
   */
  async revokeApiToken(id: string, atIso: string, audit?: AuditInput): Promise<void> {
    const revoke = (won: string, wonParams: readonly SqlValue[]): SqlStatement[] => [
      { sql: `UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND ${won}`, params: [atIso, id, ...wonParams] },
    ];
    if (audit) {
      if ((await this.appendAuditWith(audit, revoke, { sql: 'EXISTS (SELECT 1 FROM api_tokens WHERE id = ? AND revoked_at IS NULL)', params: [id] })) !== null) return;
    } else {
      const [result] = await this.db.batch(revoke(UNAUDITED.sql, UNAUDITED.params));
      if ((result?.changes ?? 0) > 0) return;
    }
    const rows = await this.db.all('SELECT 1 AS x FROM api_tokens WHERE id = ?', [id]);
    if (rows.length === 0) throw new YomoraiError('not_found', `API token ${id} does not exist`);
  }

  async touchApiToken(id: string, atIso: string): Promise<void> {
    await this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', [atIso, id]);
  }

  /* --------------------------------------------------------- spend ledger */

  /**
   * BUDGET-006: append priced entries, in order, to the hash-chained ledger in one transaction. Like the
   * audit log, a writer that lost a race for the head retries; the chain never forks.
   */
  appendSpend(entries: SpendEntryInput[], opts: { oncePerOp?: boolean } = {}): Promise<SpendEntry[]> {
    if (entries.length === 0) return Promise.resolve([]);
    const once = opts.oncePerOp ? entries[0]!.opId : null;
    if (once !== null && entries.some((e) => e.opId !== once)) return Promise.reject(new YomoraiError('invalid_input', 'entries appended once per operation carry one operation id'));
    const result = this.spendQueue.then(() => this.appendSpendNow(entries, once));
    this.spendQueue = result.catch(() => undefined);
    return result;
  }

  private async appendSpendNow(inputs: SpendEntryInput[], once: string | null): Promise<SpendEntry[]> {
    let lastError: unknown;
    // BUDGET-012: the head moves only while the operation has no entry; checked in the same transaction as the insert.
    const absent = once === null ? '' : ' AND NOT EXISTS (SELECT 1 FROM spend_entries WHERE op_id = ?)';
    const recorded = async () => (once === null ? [] : this.listSpend({ opId: once, limit: 100_000 }));
    for (let attempt = 0; attempt < AUDIT_APPEND_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleep(Math.min(AUDIT_BACKOFF_CAP_MS, 2 ** (attempt - 1)) * (0.5 + Math.random()));
      const already = await recorded();
      if (already.length > 0) return already;
      const head = (await this.db.all<{ seq: number; hash: string }>('SELECT seq, hash FROM spend_head WHERE id = 1'))[0];
      if (!head) throw new YomoraiError('internal', 'spend ledger is not initialised; apply migrations first');
      let seq = Number(head.seq);
      let prevHash = head.hash;
      const entries: SpendEntry[] = [];
      for (const input of inputs) {
        const { at, ...rest } = input;
        seq++;
        const draft = checkWrite(SpendEntry, { ...rest, seq, id: 'sp_' + seq, at: normIso(at ?? this.nowIso(), 'spend time'), prevHash, hash: '' }, 'spend entry');
        const { hash: _placeholder, ...body } = draft;
        const entry: SpendEntry = { ...body, hash: await spendHash(body) };
        entries.push(entry);
        prevHash = entry.hash;
      }
      const last = entries.at(-1)!;
      try {
        const results = await this.db.batch([
          { sql: 'UPDATE spend_head SET seq = ?, hash = ? WHERE id = 1 AND seq = ? AND hash = ?' + absent, params: [last.seq, last.hash, head.seq, head.hash, ...(once === null ? [] : [once])] },
          ...entries.map((e) => ({
            sql: `INSERT INTO spend_entries (seq, id, review_id, repository, installation_id, op_id, category, stage, model, cost_micros, at, day, month, doc, prev_hash, hash)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM spend_head WHERE id = 1 AND seq = ? AND hash = ?)`,
            params: [
              e.seq,
              e.id,
              e.reviewId,
              e.repository,
              e.installationId,
              e.opId,
              e.category,
              e.stage,
              e.model,
              e.costMicros,
              e.at,
              e.at.slice(0, 10),
              e.at.slice(0, 7),
              JSON.stringify(e),
              e.prevHash,
              e.hash,
              last.seq,
              last.hash,
            ],
          })),
        ]);
        if (results[0]?.changes === 1 && results.slice(1).every((r) => r.changes === 1)) return entries;
        if (results.some((r) => r.changes === 1)) throw new YomoraiError('internal', 'spend ledger head and entries disagree');
        // Nothing was written: another writer moved the head, or recorded this operation first (seen on the next attempt).
      } catch (error) {
        if (error instanceof YomoraiError) throw error;
        lastError = error;
      }
    }
    throw new YomoraiError('internal', 'could not append to the spend ledger: too many concurrent writers', { retryable: true, cause: lastError });
  }

  private spendWhere(filter: SpendFilter): { where: string[]; params: SqlValue[] } {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const add = (sql: string, v: SqlValue) => {
      where.push(sql);
      params.push(v);
    };
    if (filter.reviewId !== undefined) add('review_id = ?', filter.reviewId);
    if (filter.repository !== undefined) add('repository = ?', filter.repository);
    if (filter.installationId !== undefined) add('installation_id = ?', filter.installationId);
    if (filter.opId !== undefined) add('op_id = ?', filter.opId);
    if (filter.period !== undefined) {
      if (/^\d{4}-\d{2}$/.test(filter.period)) add('month = ?', filter.period);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(filter.period)) add('day = ?', filter.period);
      else throw new YomoraiError('invalid_input', 'period must be YYYY-MM or YYYY-MM-DD');
    }
    if (filter.afterSeq !== undefined) add('seq > ?', Math.trunc(filter.afterSeq));
    return { where, params };
  }

  /**
   * Entries in ledger order, filtered by review, repository, installation, operation or period (YYYY-MM or
   * YYYY-MM-DD). At most `limit` (default 10,000) are returned; page on with `afterSeq` set to the last one's
   * `seq`. Totals come from `spendSummary`, which is never cut short.
   */
  async listSpend(filter: SpendFilter): Promise<SpendEntry[]> {
    const { where, params } = this.spendWhere(filter);
    const rows = await this.db.all<{ doc: string }>(`SELECT doc FROM spend_entries${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY seq LIMIT ?`, [
      ...params,
      clamp(filter.limit ?? 10_000, 1, 100_000),
    ]);
    return rows.map((r) => readDoc(SpendEntry, r.doc, 'spend entry'));
  }

  /** BUDGET-010: one GROUP BY over every matching entry; the groups are folded into the totals here. */
  async spendSummary(filter: Omit<SpendFilter, 'limit' | 'afterSeq'>): Promise<SpendSummary> {
    const { where, params } = this.spendWhere({ ...filter, afterSeq: undefined });
    const rows = await this.db.all<{ category: string; model: string | null; stage: string | null; day: string; month: string; price_table: string | null; micros: number; n: number; first: number }>(
      `SELECT category, model, stage, day, month, json_extract(doc, '$.priceTableVersion') AS price_table, SUM(cost_micros) AS micros, COUNT(*) AS n, MIN(seq) AS first
       FROM spend_entries${where.length ? ' WHERE ' + where.join(' AND ') : ''} GROUP BY category, model, stage, day, month, price_table`,
      params,
    );
    const summary: SpendSummary = { totalMicros: 0, entries: 0, byCategory: {}, byModel: {}, byStage: {}, byDay: {}, byMonth: {}, priceTableVersions: [] };
    const add = (m: Record<string, number>, k: string, v: number) => void (m[k] = (m[k] ?? 0) + v);
    const versions = new Map<string, number>();
    for (const row of rows) {
      const micros = Number(row.micros);
      summary.totalMicros += micros;
      summary.entries += Number(row.n);
      add(summary.byCategory, row.category, micros);
      if (row.model) add(summary.byModel, row.model, micros);
      add(summary.byStage, row.stage ?? 'none', micros);
      add(summary.byDay, row.day, micros);
      add(summary.byMonth, row.month, micros);
      if (row.price_table !== null) versions.set(String(row.price_table), Math.min(versions.get(String(row.price_table)) ?? Infinity, Number(row.first)));
    }
    summary.priceTableVersions = [...versions].sort((a, b) => a[1] - b[1]).map(([v]) => v);
    return summary;
  }

  /**
   * BUDGET-006: recompute the whole chain; a changed, removed or inserted entry breaks it. Entries appended
   * while the chain is walked are walked as well, as in `verifyAudit`.
   */
  async verifySpend(): Promise<ChainCheck<'entries'>> {
    let expected = 1;
    let prevHash = '';
    let head: { seq: number; hash: string } | undefined;
    let rounds = 0;
    // Entries the walk cannot reach: numbered below 1 (planted outside the chain). Checked before any result,
    // so a ledger that is still growing never hides one (AUDIT-008).
    const outsideChain = async (): Promise<ChainCheck<'entries'> | null> => {
      const stray = await this.db.all<{ seq: number }>('SELECT seq FROM spend_entries WHERE seq < 1 ORDER BY seq LIMIT 1');
      return stray[0] ? { ok: false, brokenAtSeq: 1, reason: `an entry numbered ${Number(stray[0].seq)} is outside the chain: inserted` } : null;
    };
    for (;;) {
      const rows = await this.db.all<{ seq: number; doc: string; prev_hash: string; hash: string; cost_micros: number; review_id: string | null; repository: string; op_id: string }>(
        'SELECT seq, doc, prev_hash, hash, cost_micros, review_id, repository, op_id FROM spend_entries WHERE seq >= ? ORDER BY seq LIMIT ?',
        [expected, AUDIT_VERIFY_PAGE],
      );
      for (const row of rows) {
        const seq = Number(row.seq);
        if (seq !== expected) return { ok: false, brokenAtSeq: expected, reason: `entry ${expected} is missing: deleted` };
        if (row.prev_hash !== prevHash) return { ok: false, brokenAtSeq: seq, reason: `entry ${seq} does not link to the entry before it` };
        let doc: unknown;
        try {
          doc = JSON.parse(row.doc);
        } catch {
          return { ok: false, brokenAtSeq: seq, reason: `entry ${seq} is not valid JSON: modified` };
        }
        const parsed = SpendEntry.safeParse(doc);
        if (!parsed.success) return { ok: false, brokenAtSeq: seq, reason: `entry ${seq} does not match its schema: modified` };
        const { hash, ...body } = parsed.data;
        if (hash !== row.hash || (await spendHash(body)) !== hash) return { ok: false, brokenAtSeq: seq, reason: `entry ${seq} does not match its hash: modified` };
        // The queried columns are copies of the hashed document; a copy that disagrees changes totals.
        if (Number(row.cost_micros) !== body.costMicros || row.review_id !== body.reviewId || row.repository !== body.repository || row.op_id !== body.opId) {
          return { ok: false, brokenAtSeq: seq, reason: `entry ${seq} is filed with other values than it holds: modified` };
        }
        prevHash = hash;
        expected++;
      }
      if (rows.length < AUDIT_VERIFY_PAGE) {
        // Every entry up to a head read before this walk was committed before it: the walk must reach it.
        if (head && Number(head.seq) > expected - 1) return { ok: false, brokenAtSeq: expected, reason: `entry ${expected} is missing: deleted` };
        head = (await this.db.all<{ seq: number; hash: string }>('SELECT seq, hash FROM spend_head WHERE id = 1'))[0];
        if (!head) return { ok: false, brokenAtSeq: expected, reason: 'the spend head is missing: deleted' };
        // Entries appended since the walk passed their place: walk on to the head, a bounded number of times.
        if (Number(head.seq) > expected - 1) {
          if (++rounds > CHAIN_CATCH_UP_ROUNDS) return (await outsideChain()) ?? stillGrowing(expected - 1, 'spend ledger');
          continue;
        }
        break;
      }
    }
    const stray = await outsideChain();
    if (stray) return stray;
    if (Number(head.seq) !== expected - 1 || head.hash !== prevHash)
      return { ok: false, brokenAtSeq: Math.max(1, expected - 1), reason: 'the spend head does not match the newest entry: entries were removed or modified' };
    return { ok: true, entries: expected - 1 };
  }

  /* -------------------------------------------------------- baseline cache */

  async putBaselineCache(entry: BaselineCacheEntry): Promise<void> {
    const e = checkWrite(BaselineCacheEntry, entry, 'baseline cache entry');
    await this.db.run(
      `INSERT INTO baseline_cache (key, repository, production_commit, scenario_id, origin_review_id, created_at, expires_at, invalidated_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT (key) DO UPDATE SET production_commit = excluded.production_commit, scenario_id = excluded.scenario_id, origin_review_id = excluded.origin_review_id,
         created_at = excluded.created_at, expires_at = excluded.expires_at, invalidated_at = NULL, doc = excluded.doc`,
      [e.key, e.repository, e.productionCommit, e.scenarioId, e.originReviewId, normIso(e.createdAt, 'time'), normIso(e.expiresAt, 'time'), JSON.stringify(e)],
    );
  }

  async getBaselineCache(key: string): Promise<BaselineCacheEntry | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM baseline_cache WHERE key = ?', [key]);
    return rows[0] ? readDoc(BaselineCacheEntry, rows[0].doc, 'baseline cache entry') : null;
  }

  async invalidateBaselineCache(filter: { key?: string; repository?: string; productionCommitNot?: string; originReviewId?: string }, reason: string): Promise<number> {
    const where: string[] = ['invalidated_at IS NULL'];
    const params: SqlValue[] = [];
    const add = (sql: string, v: SqlValue) => {
      where.push(sql);
      params.push(v);
    };
    if (filter.key !== undefined) add('key = ?', filter.key);
    if (filter.repository !== undefined) add('repository = ?', filter.repository);
    if (filter.productionCommitNot !== undefined) add('production_commit <> ?', filter.productionCommitNot);
    if (filter.originReviewId !== undefined) add('origin_review_id = ?', filter.originReviewId);
    if (params.length === 0) throw new YomoraiError('internal', 'refusing to invalidate every cache entry of every repository');
    const at = this.nowIso();
    // One statement whatever the number of rows; the document and its column change together.
    const { changes } = await this.db.run(`UPDATE baseline_cache SET invalidated_at = ?, doc = json_set(doc, '$.invalidatedAt', ?, '$.invalidatedReason', ?) WHERE ${where.join(' AND ')}`, [
      at,
      at,
      reason,
      ...params,
    ]);
    return changes;
  }

  /** Repository deletion removes its cache entries outright (STORE-006). */
  async deleteBaselineCache(repository: string | readonly string[]): Promise<number> {
    const repositories = typeof repository === 'string' ? [repository] : [...new Set(repository)];
    const statements = chunks(repositories).map((rs) => ({ sql: `DELETE FROM baseline_cache WHERE repository IN (${marks(rs.length)})`, params: rs }));
    if (statements.length === 0) return 0;
    return (await this.db.batch(statements)).reduce((n, r) => n + r.changes, 0);
  }

  async pruneBaselineCache(beforeIso: string): Promise<number> {
    const before = normIso(beforeIso, 'time');
    const { changes } = await this.db.run('DELETE FROM baseline_cache WHERE expires_at < ? OR invalidated_at < ?', [before, before]);
    return changes;
  }

  /* ---------------------------------------------------------------- memory */

  async putMemoryEntry(entry: MemoryEntry): Promise<void> {
    const e = checkWrite(MemoryEntry, entry, 'memory entry');
    await this.db.run(
      `INSERT INTO memory_entries (id, repository, route, viewport, fingerprint, expires_at, removed_at, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at, removed_at = excluded.removed_at, doc = excluded.doc`,
      [e.id, e.repository, e.route, e.viewport, e.fingerprint, normIso(e.expiresAt, 'time'), e.removedAt ? normIso(e.removedAt, 'time') : null, JSON.stringify(e)],
    );
  }

  async getMemoryEntry(id: string): Promise<MemoryEntry | null> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM memory_entries WHERE id = ?', [id]);
    return rows[0] ? readDoc(MemoryEntry, rows[0].doc, 'memory entry') : null;
  }

  /** Entries of a repository; `activeAt` keeps only those neither removed nor expired at that time. */
  async listMemoryEntries(repository: string, opts: { activeAt?: string } = {}): Promise<MemoryEntry[]> {
    const rows = opts.activeAt
      ? await this.db.all<{ doc: string }>('SELECT doc FROM memory_entries WHERE repository = ? AND removed_at IS NULL AND expires_at > ? ORDER BY id', [repository, normIso(opts.activeAt, 'time')])
      : await this.db.all<{ doc: string }>('SELECT doc FROM memory_entries WHERE repository = ? ORDER BY id', [repository]);
    return rows.map((r) => readDoc(MemoryEntry, r.doc, 'memory entry'));
  }

  async putNoiseCandidate(candidate: NoiseCandidate): Promise<void> {
    const c = checkWrite(NoiseCandidate, candidate, 'noise candidate');
    await this.db.run(
      `INSERT INTO noise_candidates (id, repository, fingerprint, state, doc) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repository, fingerprint) DO UPDATE SET state = excluded.state, doc = excluded.doc`,
      [c.id, c.repository, c.fingerprint, c.state, JSON.stringify(c)],
    );
  }

  async listNoiseCandidates(repository: string): Promise<NoiseCandidate[]> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM noise_candidates WHERE repository = ? ORDER BY id', [repository]);
    return rows.map((r) => readDoc(NoiseCandidate, r.doc, 'noise candidate'));
  }

  /* --------------------------------------------------- repository settings */

  async getRepoSettings(repository: string): Promise<RepoSettings> {
    const rows = await this.db.all<{ doc: string }>('SELECT doc FROM repo_settings WHERE repository = ?', [repository]);
    return rows[0] ? readDoc(RepoSettings, rows[0].doc, 'repository settings') : structuredClone(DEFAULT_REPO_SETTINGS);
  }

  async putRepoSettings(repository: string, settings: RepoSettings, audit?: AuditInput): Promise<void> {
    const doc = checkWrite(RepoSettings, settings, 'repository settings');
    await this.writeAudited(audit, (won, wonParams) => [
      {
        sql: `INSERT INTO repo_settings (repository, doc, updated_at) SELECT ?, ?, ? WHERE ${won} ON CONFLICT (repository) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
        params: [repository, JSON.stringify(doc), this.nowIso(), ...wonParams],
      },
    ]);
  }

  /* --------------------------------------------- host state and stages */

  async getState(key: string): Promise<string | null> {
    const rows = await this.db.all<{ value: string }>('SELECT value FROM host_state WHERE key = ?', [key]);
    return rows[0]?.value ?? null;
  }

  async putState(key: string, value: string): Promise<void> {
    await this.db.run('INSERT INTO host_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [
      key,
      value,
      this.nowIso(),
    ]);
  }

  /** Several keys, read in chunks; a key with no value is absent from the map. */
  async getStates(keys: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const part of chunks([...new Set(keys)])) {
      const rows = await this.db.all<{ key: string; value: string }>(`SELECT key, value FROM host_state WHERE key IN (${marks(part.length)})`, part);
      for (const row of rows) out.set(row.key, row.value);
    }
    return out;
  }

  async putStates(entries: readonly (readonly [string, string])[]): Promise<void> {
    if (entries.length === 0) return;
    const at = this.nowIso();
    // Three parameters a row: 30 rows a statement, all statements in one transaction.
    const statements = chunks(entries, 30).map((rows) => ({
      sql: `INSERT INTO host_state (key, value, updated_at) VALUES ${rows.map(() => '(?, ?, ?)').join(', ')} ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      params: rows.flatMap(([key, value]) => [key, value, at]),
    }));
    await this.db.batch(statements);
  }

  /**
   * LIFE-020: write `value` under `key` only if nothing is there yet, or if what is there is `reclaim.value`
   * written before `reclaim.before` (a claim abandoned by a run that died). True when this call wrote it:
   * of two concurrent claims, exactly one wins.
   */
  async claimState(key: string, value: string, reclaim?: { value: string; before: string }): Promise<boolean> {
    const at = this.nowIso();
    const { changes } = reclaim
      ? await this.db.run(
          `INSERT INTO host_state (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE host_state.value = ? AND host_state.updated_at < ?`,
          [key, value, at, reclaim.value, normIso(reclaim.before, 'before')],
        )
      : await this.db.run('INSERT OR IGNORE INTO host_state (key, value, updated_at) VALUES (?, ?, ?)', [key, value, at]);
    return changes > 0;
  }

  async deleteState(key: string): Promise<void> {
    await this.db.run('DELETE FROM host_state WHERE key = ?', [key]);
  }

  /** LIFE-020: remove up to `limit` entries whose key starts with `prefix` and that were last written before `before`. */
  async pruneState(prefix: string, before: string, limit: number): Promise<number> {
    if (prefix.length === 0) throw new YomoraiError('invalid_input', 'pruneState needs a key prefix');
    // A range on the primary key: every key that starts with the prefix sorts between it and the prefix with its last character raised.
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const { changes } = await this.db.run('DELETE FROM host_state WHERE key IN (SELECT key FROM host_state WHERE key >= ? AND key < ? AND updated_at < ? LIMIT ?)', [
      prefix,
      end,
      normIso(before, 'before'),
      clamp(limit, 1, 10_000),
    ]);
    return changes;
  }

  /** StageResultStore (LIFE-008): the stored result of a completed stage. */
  async get(reviewId: string, stage: StageName): Promise<{ value: unknown } | null> {
    const rows = await this.db.all<{ value: string }>('SELECT value FROM stage_results WHERE review_id = ? AND stage = ?', [reviewId, stage]);
    return rows[0] ? { value: JSON.parse(rows[0].value) as unknown } : null;
  }

  /** LIFE-013: the results of several whole stages in one query. */
  async getMany(reviewId: string, stages: readonly StageName[]): Promise<Map<StageName, { value: unknown }>> {
    const out = new Map<StageName, { value: unknown }>();
    const names = [...new Set(stages)].map((stage) => checkWrite(StageName, stage, 'stage name'));
    for (const part of chunks(names)) {
      const rows = await this.db.all<{ stage: StageName; value: string }>(`SELECT stage, value FROM stage_results WHERE review_id = ? AND stage IN (${marks(part.length)})`, [reviewId, ...part]);
      for (const row of rows) out.set(row.stage, { value: JSON.parse(row.value) as unknown });
    }
    return out;
  }

  async put(reviewId: string, stage: StageName, value: unknown): Promise<void> {
    const name = checkWrite(StageName, stage, 'stage name');
    await this.db.run(
      `INSERT INTO stage_results (review_id, stage, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (review_id, stage) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [reviewId, name, JSON.stringify(value ?? null), this.nowIso()],
    );
  }

  /**
   * The finished parts of a stage (LIFE-008, BROWSER-009), kept beside stage results under
   * `<stage>#<part>`. A stage name never contains `#`, so parts and whole stages cannot collide.
   */
  async getPart(reviewId: string, stage: StageName, part: string): Promise<{ value: unknown } | null> {
    const rows = await this.db.all<{ value: string }>('SELECT value FROM stage_results WHERE review_id = ? AND stage = ?', [reviewId, checkWrite(StageName, stage, 'stage name') + '#' + part]);
    return rows[0] ? { value: JSON.parse(rows[0].value) as unknown } : null;
  }

  async putPart(reviewId: string, stage: StageName, part: string, value: unknown): Promise<void> {
    const name = checkWrite(StageName, stage, 'stage name');
    if (!PART_NAME.test(part)) throw new YomoraiError('internal', 'invalid stage part name: ' + part.slice(0, 80));
    await this.db.run(
      `INSERT INTO stage_results (review_id, stage, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (review_id, stage) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [reviewId, name + '#' + part, JSON.stringify(value ?? null), this.nowIso()],
    );
  }
}
