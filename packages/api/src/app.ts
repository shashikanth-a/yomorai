import { Hono, type Context } from 'hono';
import { planProfileIssues } from '@yomorai/ai';
import { stringify as toYaml } from 'yaml';
import { DEFAULT_PRICES, iso, monthKey, priceBook, readSpendView, unitPrice, validateConfig, type ApiTokenRecord, type MetadataStore } from '@yomorai/core';
import { acceptNoiseCandidate, dismissNoiseCandidate, rememberFinding, removeMemoryEntry, renewMemoryEntry, setPrecapture } from '@yomorai/engine';
import { z } from 'zod';
import {
  ApproveRequest,
  BudgetConfig,
  CancelRequest,
  ModelTestRequest,
  CreateTokenRequest,
  deploymentModelKeyIssues,
  hostedConfigIssues,
  PutAuthProfileRequest,
  PutConfigRequest,
  StartReviewRequest,
  TERMINAL_STATES,
  TestDecisionRequest,
  TestExportRequest,
  YomoraiError,
  permissionAtLeast,
  type ApiError,
  type ApiTokenView,
  type ApproveResponse,
  type AuditInput,
  AuditVerifyResponse,
  type AuthProfileView,
  type ConfigResponse,
  type CreateTokenResponse,
  type Environment,
  type ErrorCode,
  type EvidenceItem,
  type EvidenceStatus,
  type EvidenceView,
  type Finding,
  type FindingDetail,
  type IntentRecord,
  type MeResponse,
  type Meter,
  type Page,
  type Permission,
  type PullRequestInfo,
  type RepositoryDetail,
  type RepositorySummary,
  type Review,
  type ReviewState,
  type ReviewDetail,
  type ReviewEvent,
  type ReviewReport,
  type ReviewSummary,
  type TestCandidate,
  type UsageResponse,
  type ValidateConfigResponse,
  summarizeReport,
} from '@yomorai/schemas';
import { encryptBlob, profileAad, sha256Hex, toHex } from '@yomorai/security';
import { blobStatus, evidenceExpiredAt, exportReview, readVerified, reusableEvidence, reviewEvidence, type ReviewDocumentReader } from '@yomorai/storage';
import { decide } from '@yomorai/testgen';
import type { ApiHost, Identity, StoredConfig } from './host.ts';
import { endpointAddressRefusal, modelSettings, modelTestRefusal, runModelTest } from './models.ts';
import { measuredIo, ServerTiming } from './timing.ts';

/**
 * The HTTP API (packages/schemas/src/api.ts). One implementation for every
 * host: it uses Hono, `fetch` types and WebCrypto, and reaches everything else
 * through `ApiHost`.
 *
 * Rules that hold for every route:
 * - 503 `schema_out_of_date` while the database schema is behind (DEPLOYOPS-005);
 * - 401 without an identity; 404 for a repository the caller cannot read, so
 *   its existence is not revealed; 403 `not_authorized` for a mutation the
 *   caller's live permission does not allow (DASH-001);
 * - errors are `ApiError` bodies and never carry a stack trace.
 */

export interface ApiOptions {
  /** Cross-origin access is off unless origins are listed here. */
  cors?: { origins: string[] };
  /** Interval of the heartbeat on the events stream. Default 15 s. */
  heartbeatMs?: number;
  /** Largest accepted JSON request body in bytes. Default 1 MiB. */
  maxBodyBytes?: number;
}

type Level = 'read' | 'write' | 'maintainer';
type Scope = 'read' | 'review' | 'approve';
/** `scope: null` means the route is closed to API tokens (settings are managed by signed-in people only). */
interface Need {
  level: Level;
  scope: Scope | null;
}
const READ: Need = { level: 'read', scope: 'read' };
const WRITE: Need = { level: 'write', scope: 'review' };
const MAINTAIN: Need = { level: 'maintainer', scope: 'approve' };
const SETTINGS_READ: Need = { level: 'read', scope: null };
const SETTINGS: Need = { level: 'maintainer', scope: null };

interface Access {
  repository: string;
  identity: Identity;
  permission: Permission;
  /** The repository's minimum approver permission. */
  min: Permission;
  canApprove: boolean;
}

/** The store and host as one request uses them: every call is counted for its `Server-Timing` header (DASH-011). */
interface Io {
  host: ApiHost;
  store: MetadataStore;
  documents: MetadataStore & Partial<ReviewDocumentReader>;
}

type Vars = { Variables: { identity: Identity; io: Io; timing: ServerTiming } };
type Ctx = Context<Vars>;

const STATUS: Partial<Record<ErrorCode, number>> = {
  not_found: 404,
  not_authorized: 403,
  invalid_input: 422,
  invalid_config: 422,
  schema_out_of_date: 503,
  evidence_integrity_failed: 409,
  deterministic_failure_not_acceptable: 422,
  stale_review: 409,
  cancelled: 409,
  budget_exhausted: 409,
  provider_unavailable: 503,
  model_unavailable: 503,
  deployment_not_ready: 409,
  preview_not_found_for_sha: 409,
  rate_limited: 429,
};

/** An error with the HTTP status it should be answered with. */
class HttpError extends YomoraiError {
  readonly status: number;
  constructor(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, { retryable: status === 503, ...(details ? { details } : {}) });
    this.status = status;
  }
}

const notFound = (what = 'Not found.') => new HttpError(404, 'not_found', what);
const forbidden = (message: string, details?: Record<string, unknown>) => new HttpError(403, 'not_authorized', message, details);
const invalid = (message: string, details?: Record<string, unknown>) => new HttpError(422, 'invalid_input', message, details);
const conflict = (code: ErrorCode, message: string, details?: Record<string, unknown>) => new HttpError(409, code, message, details);

const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const SECRET_KEY = /^(api[-_]?key|password|passwd|passphrase|secret|client[-_]?secret|token|access[-_]?token|private[-_]?key|credentials?|storage[-_]?state|cookies?)$/i;
const CONTENT_CSP = "default-src 'none'; sandbox";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const MAX_DIFF_FILES = 20;
/** DASH-011: repositories whose permission and summary are read at the same time for `/api/me` and `/api/repos`. */
const REPOSITORY_CONCURRENCY = 6;
/** AUDIT-005: where the last walk of the audit chain is kept, and for how long it is reused. */
const AUDIT_VERIFY_KEY = 'audit:verify';
const AUDIT_VERIFY_TTL_MS = 10 * 60_000;
/** AUDIT-005: the most repositories one verification request checks the caller's permission on. */
const AUDIT_VERIFY_REPOSITORIES = 50;
/** DASH-014: model tests a minute, across every instance of the API: per repository, per actor and per installation. */
const MODEL_TESTS_PER_MINUTE = 6;
const MODEL_TESTS_PER_ACTOR_MINUTE = 10;
const MODEL_TESTS_PER_INSTALLATION_MINUTE = 20;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Keys in submitted configuration that look like secret material, with their paths. */
function secretPaths(value: unknown, path: string[] = [], out: string[] = [], depth = 0): string[] {
  if (depth > 12 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => secretPaths(v, [...path, String(i)], out, depth + 1));
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // Under `authProfiles` the keys are profile names chosen by the user, not field names.
    const isProfileName = path.length === 1 && path[0] === 'authProfiles';
    if (!isProfileName && SECRET_KEY.test(k)) out.push([...path, k].join('.'));
    else secretPaths(v, [...path, k], out, depth + 1);
  }
  return out;
}

/** `/products/:id`, `/products/[id]` and `/products/*` match `/products/mug`. */
function routeMatches(pattern: string, route: string): boolean {
  if (pattern === route) return true;
  const a = pattern.split('/').filter(Boolean);
  const b = route.split('?')[0]!.split('/').filter(Boolean);
  for (let i = 0; i < a.length; i++) {
    const seg = a[i]!;
    if (seg === '*' || seg === '**' || seg.startsWith('[...')) return true;
    if (i >= b.length) return false;
    if (seg.startsWith(':') || (seg.startsWith('[') && seg.endsWith(']'))) continue;
    if (seg !== b[i]) return false;
  }
  return a.length === b.length;
}

export function createApi(baseHost: ApiHost, options: ApiOptions = {}): Hono<Vars> {
  const app = new Hono<Vars>();
  const { blobs, clock } = baseHost;
  const corsOrigins = new Set(options.cors?.origins ?? []);
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const now = () => iso(clock.now());

  /* ------------------------------------------------- per-request access */

  app.use('*', async (c, next) => {
    const timing = new ServerTiming();
    const io = measuredIo(baseHost, timing);
    c.set('timing', timing);
    c.set('io', { ...io, documents: io.store as Io['documents'] });
    await next();
  });

  /* ------------------------------------------------------------ errors */

  const errorResponse = (c: Ctx, status: number, body: ApiError): Response => c.json(body, status as 400);

  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error.status, error.toJSON());
    if (error instanceof YomoraiError && error.code !== 'internal') {
      const status = STATUS[error.code] ?? 500;
      if (status < 500 || status === 503) return errorResponse(c, status, error.toJSON());
    }
    // The detail goes to the log; the caller gets nothing that describes the inside of the deployment.
    baseHost.logger.error('api_request_failed', {
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      error: error instanceof Error ? error.name + ': ' + error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return errorResponse(c, 500, { code: 'internal', message: 'The request could not be completed.', retryable: false });
  });

  app.notFound((c) => errorResponse(c, 404, { code: 'not_found', message: 'Not found.', retryable: false }));

  /* ----------------------------------------------- headers, CORS, CSRF */

  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    const allowed = origin !== undefined && corsOrigins.has(origin);
    if (c.req.method === 'OPTIONS' && origin !== undefined && c.req.header('access-control-request-method')) {
      if (!allowed) return errorResponse(c, 403, { code: 'not_authorized', message: 'Cross-origin requests are not allowed from this origin.', retryable: false });
      c.res = new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-credentials': 'true',
          'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, x-yomorai-client',
          'access-control-max-age': '600',
          vary: 'Origin',
        },
      });
    } else {
      await next();
    }
    // A WebSocket upgrade response must be passed on untouched.
    if (c.res.status === 101) return;
    const extra: Record<string, string> = {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': allowed ? 'cross-origin' : 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    };
    if (new URL(c.req.url).protocol === 'https:') extra['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
    if (!c.res.headers.has('content-security-policy')) extra['content-security-policy'] = API_CSP;
    if (!c.res.headers.has('cache-control')) extra['cache-control'] = 'no-store';
    // DASH-011: counts and durations of the store, GitHub and coordinator calls this request made.
    const timing = c.get('timing') as ServerTiming | undefined;
    if (timing && new URL(c.req.url).pathname.startsWith('/api/')) extra['server-timing'] = timing.header();
    if (allowed) {
      extra['access-control-allow-origin'] = origin;
      extra['access-control-allow-credentials'] = 'true';
      extra.vary = 'Origin';
    }
    let res = c.res;
    try {
      for (const [k, v] of Object.entries(extra)) res.headers.set(k, v);
    } catch {
      // Headers of some responses (redirects made by the platform) are immutable.
      res = new Response(res.body, res);
      for (const [k, v] of Object.entries(extra)) res.headers.set(k, v);
      c.res = res;
    }
  });

  /* ------------------------------------------------------------- health */

  app.get('/healthz', async (c) => {
    const schema = await c.var.io.store.schemaStatus();
    return c.json({ ok: true as const, schema });
  });

  /**
   * DEPLOYOPS-005: nothing is served or processed while the schema is behind. Migrations only move forward and a
   * release that needs a newer schema runs in a new isolate, so once the schema was found current it is not read
   * again by this instance (DASH-012); a schema found behind is read again on the next request.
   */
  let schemaCurrent = false;
  const ensureSchema = async (c: Ctx): Promise<void> => {
    if (schemaCurrent) return;
    const status = await c.var.io.store.schemaStatus();
    if (status.upToDate) schemaCurrent = true;
    else {
      throw new HttpError(503, 'schema_out_of_date', 'The database schema is at version ' + status.current + ' but this release needs ' + status.expected + '. Apply the migrations and try again.', {
        current: status.current,
        expected: status.expected,
      });
    }
  };
  app.use('/api/*', async (c, next) => {
    await ensureSchema(c);
    await next();
  });
  // Webhooks: the signature is verified first (it needs no database), so an unsigned delivery is answered 401 and
  // never learns that a migration is pending (LIFE-009, AUDIT-004); see the route below.

  /* ----------------------------------------------------- authentication */

  /** DASH-012: "last used" is kept to the hour, so a token in steady use does not write on every request. */
  const TOKEN_TOUCH_MS = 60 * 60_000;

  /** Work that need not hold up the response: handed to the platform's `waitUntil` where there is one. */
  const background = (c: Ctx, work: Promise<unknown>): Promise<unknown> => {
    let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      // No execution context outside a Worker.
    }
    if (!ctx) return work;
    ctx.waitUntil(work);
    return Promise.resolve();
  };

  async function tokenIdentity(c: Ctx): Promise<Identity | null> {
    const { store } = c.var.io;
    const header = c.req.raw.headers.get('authorization') ?? '';
    const m = /^Bearer\s+(yom_[A-Za-z0-9]{20,200})$/.exec(header.trim());
    if (!m) return null;
    const record = await store.findApiToken(await sha256Hex(m[1]!));
    if (!record || record.revokedAt) return null;
    const lastUsed = record.lastUsedAt === null ? Number.NaN : Date.parse(record.lastUsedAt);
    if (!(clock.now() - lastUsed < TOKEN_TOUCH_MS))
      await background(
        c,
        store.touchApiToken(record.id, now()).catch(() => {}),
      );
    return { login: 'token:' + record.name, avatarUrl: null, via: 'token', tokenScopes: record.scopes, tokenRepository: record.repository };
  }

  app.use('/api/*', async (c, next) => {
    const identity = (await c.var.io.host.authenticate(c.req.raw)) ?? (await tokenIdentity(c));
    if (!identity) {
      return errorResponse(c, 401, { code: 'not_authorized', message: 'Sign in, or send an API token in the Authorization header.', retryable: false });
    }
    // A cookie is sent by the browser on its own, so a state-changing request must come from this origin.
    if (identity.via === 'session' && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== new URL(c.req.url).origin && !corsOrigins.has(origin)) {
        throw forbidden('This request did not come from the dashboard.');
      }
    }
    c.set('identity', identity);
    await next();
  });

  /* ------------------------------------------------------ authorization */

  const tokenPermission = (identity: Identity, repository: string, min: Permission): Permission => {
    if (identity.tokenRepository !== repository) return 'none';
    const scopes = identity.tokenScopes ?? [];
    if (scopes.includes('approve')) return min;
    if (scopes.includes('review')) return 'write';
    return scopes.includes('read') ? 'read' : 'none';
  };

  /**
   * DASH-001: resolve the caller's permission on the repository now and check
   * it against what the route needs. Runs on every call.
   */
  async function access(c: Ctx, repository: string, need: Need): Promise<Access> {
    const { host } = c.var.io;
    const identity = c.get('identity');
    const facade = host.coordinator(repository);
    let permission: Permission;
    let min: Permission | null = null;
    if (identity.via === 'token') {
      if (identity.tokenRepository !== repository) throw notFound();
      min = await facade.minApproverPermission();
      permission = tokenPermission(identity, repository, min);
    } else {
      permission = await host.permissionFor(identity, repository);
    }
    if (!permissionAtLeast(permission, 'read')) throw notFound();
    if (identity.via === 'token') {
      if (need.scope === null) throw forbidden('API tokens cannot manage repository settings.');
      if (!(identity.tokenScopes ?? []).includes(need.scope)) throw forbidden('This API token does not have the "' + need.scope + '" scope.', { requiredScope: need.scope });
    }
    min ??= await facade.minApproverPermission();
    const required: Permission = need.level === 'maintainer' ? min : need.level;
    if (!permissionAtLeast(permission, required)) {
      throw forbidden('This action needs ' + required + ' permission on ' + repository + '; you have ' + permission + '.', { required, permission });
    }
    const canApprove = permissionAtLeast(permission, min) && (identity.via !== 'token' || (identity.tokenScopes ?? []).includes('approve'));
    return { repository, identity, permission, min, canApprove };
  }

  const repoOf = (c: Ctx): string => {
    const owner = c.req.param('owner') ?? '';
    const repo = c.req.param('repo') ?? '';
    if (!REPO_PART.test(owner) || !REPO_PART.test(repo)) throw notFound();
    return owner + '/' + repo;
  };

  async function reviewAccess(c: Ctx, need: Need): Promise<{ review: Review; access: Access }> {
    const { store, host } = c.var.io;
    const id = c.req.param('id') ?? '';
    // The row is read before the caller's permission is: a missing review answers sooner than a hidden one,
    // so response timing can tell an unknown id from one the caller may not read. Ids are random; nothing
    // in the answer itself differs (both are 404).
    const stored = await store.getReview(id);
    if (!stored) throw notFound();
    const a = await access(c, stored.target.repository, need);
    // The coordinator holds the newest copy; the store is its mirror.
    const live = await host.coordinator(a.repository).getReview(id);
    return { review: live ?? stored, access: a };
  }

  async function body<T>(
    c: Ctx,
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } },
    opts: { optional?: boolean } = {},
  ): Promise<T> {
    const text = await c.req.text();
    if (text.length > maxBody) throw new HttpError(413, 'invalid_input', 'The request body is too large.');
    let raw: unknown;
    if (text.trim() === '' && opts.optional) raw = {};
    else {
      try {
        raw = JSON.parse(text);
      } catch {
        throw invalid('The request body is not valid JSON.');
      }
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw invalid('The request body is invalid.', { issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })) });
    }
    return parsed.data;
  }

  const channelOf = (c: Ctx, identity: Identity): 'dashboard' | 'cli' | 'api' => (c.req.header('x-yomorai-client')?.toLowerCase() === 'cli' ? 'cli' : identity.via === 'token' ? 'api' : 'dashboard');

  /* -------------------------------------------------------------- views */

  const titles = new Map<string, { at: number; pr: PullRequestInfo | null }>();
  /** DASH-011: pull requests whose title one request may ask GitHub for; the rest wait for a later request. */
  const TITLE_LOOKUPS = 10;
  /** Pull-request data from the host, remembered for a few seconds so a list does not ask once per row. */
  async function pullRequest({ host }: Io, repository: string, prNumber: number): Promise<PullRequestInfo | null> {
    if (!host.pullRequest) return null;
    const key = repository + '#' + prNumber;
    const hit = titles.get(key);
    if (hit && clock.now() - hit.at < 30_000) return hit.pr;
    let pr: PullRequestInfo | null = null;
    try {
      pr = await host.pullRequest(repository, prNumber);
    } catch (error) {
      baseHost.logger.warn('pull_request_lookup_failed', { repository, prNumber, error: error instanceof Error ? error.message : String(error) });
    }
    if (titles.size > 500) titles.clear();
    titles.set(key, { at: clock.now(), pr });
    return pr;
  }

  /**
   * DASH-011: the list rows of these reviews with a constant number of store reads: one for the summaries of their
   * reports (STORE-007), whatever the number of reviews. GitHub is asked only for a review that has no stored title
   * (stored before titles were kept), once per pull request and for at most TITLE_LOOKUPS pull requests a request;
   * a title found is kept on that pull request's reviews, so it is asked for once. Rows beyond the cap show no title
   * until a later request. `report` is the report of a single review when the caller has read it already.
   */
  async function summarize(io: Io, reviews: readonly Review[], a: Access, config: StoredConfig | null, report?: ReviewReport | null): Promise<ReviewSummary[]> {
    if (reviews.length === 0) return [];
    const reports = report !== undefined ? new Map(report ? [[reviews[0]!.id, summarizeReport(report)]] : []) : await io.store.getReportSummaries(reviews.map((r) => r.id));
    const untitled = [...new Set(reviews.filter((r) => !r.prTitle && r.target.repository === a.repository).map((r) => r.target.prNumber))].slice(0, TITLE_LOOKUPS);
    const prs = new Map(await mapLimit(untitled, 6, async (n) => [n, await pullRequest(io, a.repository, n)] as const));
    const found = [...prs].filter(([, pr]) => Boolean(pr?.title));
    if (found.length > 0) {
      const c = io.host.coordinator(a.repository);
      if (c.retitle) {
        await mapLimit(found, 6, async ([n, pr]) => {
          try {
            await c.retitle!(n, pr!.title);
          } catch (error) {
            baseHost.logger.warn('title_not_kept', { repository: a.repository, prNumber: n, error: error instanceof Error ? error.message : String(error) });
          }
        });
      }
    }
    // CLI-010: a local review has no pull request; its branch and commit subject name it instead.
    const sources = io.host.reviewSources ? await io.host.reviewSources(reviews) : reviews.map(() => null);
    const selfApproval = config?.config.trust.allowSelfApproval ?? false;
    return reviews.map((review, i) => {
      const summary = reports.get(review.id) ?? null;
      const source = sources[i] ?? null;
      return {
        id: review.id,
        repository: review.target.repository,
        prNumber: review.target.prNumber,
        prTitle: review.prTitle || prs.get(review.target.prNumber)?.title || source?.subject || null,
        branch: source?.branch ?? null,
        author: review.author,
        headSha: review.target.headSha,
        baseSha: review.target.baseSha,
        state: review.state,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
        partial: review.partial,
        conclusion: summary?.conclusion ?? null,
        findings: summary ? { ...summary.findings } : null,
        evidenceCompleteness: summary ? summary.evidenceCompleteness : null,
        costUsd: summary?.costUsd ?? null,
        canApprove: review.state === 'pending_approval' && a.canApprove && (selfApproval || review.author !== a.identity.login),
      };
    });
  }

  async function repositorySummary(io: Io, a: Access): Promise<RepositorySummary> {
    const { store, host } = io;
    const config = await host.loadConfig(a.repository);
    const month = monthKey(clock.now());
    const [page, live, usage, ledger] = await Promise.all([
      store.listReviews({ repository: a.repository, limit: 1 }),
      host.coordinator(a.repository).listReviews(),
      store.usageSummary(a.repository, month),
      host.ledgerUsage(['repo:' + a.repository + ':' + month]),
    ]);
    const latest = page.items[0] ?? null;
    const scope = ledger['repo:' + a.repository + ':' + month] ?? null;
    return {
      repository: a.repository,
      configured: config !== null,
      permission: a.permission,
      lastReview: latest ? ((await summarize(io, [latest], a, config))[0] ?? null) : null,
      awaitingApproval: live.filter((r) => r.state === 'pending_approval').length,
      monthSpendUsd: scope ? scope.committedUsd + scope.reservedUsd : usage.totalUsd,
      monthBudgetUsd: config ? config.config.budgets.perRepositoryMonthlyUsd : null,
    };
  }

  async function evidenceStatus(item: EvidenceItem): Promise<EvidenceStatus> {
    if (evidenceExpiredAt(item) !== null) return 'expired';
    if (item.expiresAt !== null && Date.parse(item.expiresAt) <= clock.now()) return 'expired';
    // STORE-002, STORE-008: only content whose hash matches counts as evidence. A listing asks the store for presence
    // and the hash it attests (no bytes are read); `/content` and the export read the bytes and hash them.
    return blobStatus(blobs, item.sha256);
  }

  const evidenceView = async (item: EvidenceItem): Promise<EvidenceView> => ({
    ...item,
    status: await evidenceStatus(item),
    contentUrl: '/api/evidence/' + encodeURIComponent(item.id) + '/content',
  });

  async function intentOf({ documents }: Io, reviewId: string, report: ReviewReport | null): Promise<IntentRecord | null> {
    return (documents.getIntent ? await documents.getIntent(reviewId) : null) ?? report?.intent ?? null;
  }

  function relatedDiff(finding: Finding, intent: IntentRecord | null, pr: PullRequestInfo | null): FindingDetail['diff'] {
    if (!pr) return [];
    const impact = new Map<string, 'direct' | 'speculative'>();
    const mark = (path: string, kind: 'direct' | 'speculative') => {
      if (impact.get(path) !== 'direct') impact.set(path, kind);
    };
    const changed = new Set(pr.files.map((f) => f.path));
    if (intent) {
      for (const route of intent.affectedRoutes) {
        if (!routeMatches(route.path, finding.route)) continue;
        for (const line of route.justification) for (const path of changed) if (line.includes(path)) mark(path, route.impact);
      }
      for (const component of intent.affectedComponents) {
        if (!changed.has(component.file)) continue;
        if (component.name !== null && component.name === finding.component) mark(component.file, component.impact);
      }
    }
    // Nothing could be tied to the route or component: show the changed files, labelled as a guess.
    if (impact.size === 0) for (const path of changed) mark(path, 'speculative');
    return pr.files
      .filter((f) => impact.has(f.path))
      .slice(0, MAX_DIFF_FILES)
      .map((f) => ({ path: f.path, impact: impact.get(f.path)!, patch: f.patch ?? null }));
  }

  /** A per-review list as stored while the review ran; the finished report's copy when nothing was stored separately. */
  async function stored<T>(read: ((reviewId: string) => Promise<T[]>) | undefined, reviewId: string, fromReport: T[] | undefined): Promise<T[]> {
    const rows = read ? await read(reviewId) : [];
    return rows.length > 0 ? rows : (fromReport ?? []);
  }

  const tokenView = (t: ApiTokenRecord): ApiTokenView => ({ id: t.id, name: t.name, scopes: t.scopes, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, revokedAt: t.revokedAt });

  const configResponse = (stored: StoredConfig): ConfigResponse => ({ ...stored, yaml: toYaml(stored.config) });

  /* ----------------------------------------------------------------- me */

  /** Repositories the caller can read, checked a few at a time (DASH-011), in the order the host listed them. */
  async function readable<T>(c: Ctx, need: Need, then: (a: Access) => Promise<T>): Promise<T[]> {
    const identity = c.get('identity');
    const names = identity.via === 'token' ? [identity.tokenRepository!] : await c.var.io.host.repositories(identity);
    const rows = await mapLimit(names, REPOSITORY_CONCURRENCY, async (repository): Promise<{ value: T } | null> => {
      const a = await access(c, repository, need).catch((error) => {
        if (error instanceof HttpError && (error.status === 404 || error.status === 403)) return null;
        throw error;
      });
      return a ? { value: await then(a) } : null;
    });
    return rows.flatMap((r) => (r === null ? [] : [r.value]));
  }

  app.get('/api/me', async (c) => {
    const identity = c.get('identity');
    const need: Need = { level: 'read', scope: identity.via === 'token' ? (((identity.tokenScopes ?? [])[0] as Scope | undefined) ?? 'read') : 'read' };
    const repositories: MeResponse['repositories'] = await readable(c, need, async (a) => ({ repository: a.repository, permission: a.permission, canApprove: a.canApprove }));
    const response: MeResponse = { user: { login: identity.login, avatarUrl: identity.avatarUrl }, via: identity.via, repositories };
    return c.json(response);
  });

  /* -------------------------------------------------------- repositories */

  app.get('/api/repos', async (c) => {
    const out: RepositorySummary[] = await readable(c, READ, (a) => repositorySummary(c.var.io, a));
    return c.json(out);
  });

  app.get('/api/repos/:owner/:repo', async (c) => {
    const { host } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const [summary, info, integrations] = await Promise.all([repositorySummary(c.var.io, a), host.repositoryInfo(a.repository), host.integrations(a.repository)]);
    const detail: RepositoryDetail = { ...summary, isOrgRepo: info.isOrgRepo, defaultBranch: info.defaultBranch, minApproverPermission: a.min, integrations };
    return c.json(detail);
  });

  /* ------------------------------------------------------ configuration */

  app.get('/api/repos/:owner/:repo/config', async (c) => {
    const { host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    const stored = await host.loadConfig(a.repository);
    if (!stored) throw notFound('This repository has no configuration yet.');
    return c.json(configResponse(stored));
  });

  async function checkConfig(raw: unknown): Promise<{ ok: true; loaded: Awaited<ReturnType<typeof validateConfig>> } | { ok: false; issues: { path: string; message: string }[] }> {
    const secrets = secretPaths(raw);
    if (secrets.length > 0) {
      return {
        ok: false,
        issues: secrets.map((path) => ({ path, message: 'Secrets are not accepted in configuration. Store the value as a deployment secret and refer to it by name.' })),
      };
    }
    try {
      const loaded = await validateConfig(raw);
      // DEPLOY-008: a deployment that discovers previews itself refuses a preview it could never verify; a local
      // server does not (a local review warns instead).
      const hosted = baseHost.hosted === true ? hostedConfigIssues(loaded.config) : [];
      // MODEL-014, MODEL-015: on a deployment with a plan, profiles are checked against the plan's default models too,
      // so a setting the model in effect does not document is refused when it is saved, not when a review calls it.
      const planned = planProfileIssues(loaded.config.models, baseHost.modelPlan?.() ?? null);
      // MODEL-019: on a deployment, its own policy on where model keys go, so a refused key is refused when saved.
      const keys = deploymentModelKeyIssues(loaded.config.models, baseHost.modelKeyPolicy?.() ?? null);
      const issues = [...hosted, ...planned, ...keys];
      return issues.length > 0 ? { ok: false, issues } : { ok: true, loaded };
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'invalid_config') {
        const issues = (error.details?.issues ?? []) as { path: string; message: string }[];
        return { ok: false, issues: issues.length > 0 ? issues : [{ path: '', message: error.message }] };
      }
      throw error;
    }
  }

  app.post('/api/repos/:owner/:repo/config/validate', async (c) => {
    await access(c, repoOf(c), SETTINGS_READ);
    const { config } = await body(c, PutConfigRequest);
    const result = await checkConfig(config);
    const response: ValidateConfigResponse = result.ok ? { ok: true } : { ok: false, issues: result.issues };
    return c.json(response);
  });

  app.put('/api/repos/:owner/:repo/config', async (c) => {
    const { host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    const { config } = await body(c, PutConfigRequest);
    const result = await checkConfig(config);
    if (!result.ok) throw new HttpError(422, 'invalid_config', 'The configuration is invalid.', { issues: result.issues });
    // AUDIT-006: the host writes the record in the same transaction as the configuration.
    await host.saveConfig(a.repository, result.loaded, a.identity.login, {
      actor: { type: 'user', id: a.identity.login },
      action: 'config_changed',
      target: { repository: a.repository, subject: 'config:' + result.loaded.version },
      outcome: 'success',
      reason: 'saved_from_' + channelOf(c, a.identity),
    });
    const stored = await host.loadConfig(a.repository);
    if (!stored) throw new Error('configuration was saved but could not be read back');
    return c.json(configResponse(stored));
  });

  /* ------------------------------------------------------------ reviews */

  app.get('/api/repos/:owner/:repo/reviews', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const q = c.req.query();
    const limit = q.limit === undefined ? 25 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be a whole number from 1 to 100.');
    let prNumber: number | undefined;
    if (q.pr !== undefined) {
      prNumber = Number(q.pr);
      if (!Number.isInteger(prNumber) || prNumber < 1) throw invalid('pr must be a pull request number.');
    }
    if (q.state !== undefined && !['pending_approval', 'queued', 'running', 'awaiting_human_auth', ...TERMINAL_STATES].includes(q.state)) throw invalid('Unknown review state "' + q.state + '".');
    // DASH-012: the state is filtered by the database before the limit, so a page is never short while more remain.
    const page = await store.listReviews({
      repository: a.repository,
      ...(prNumber === undefined ? {} : { prNumber }),
      ...(q.state === undefined ? {} : { state: q.state as ReviewState }),
      limit,
      cursor: q.cursor ?? null,
    });
    const config = await host.loadConfig(a.repository);
    const response: Page<ReviewSummary> = { items: await summarize(c.var.io, page.items, a, config), nextCursor: page.nextCursor };
    return c.json(response);
  });

  app.post('/api/repos/:owner/:repo/reviews', async (c) => {
    const { host } = c.var.io;
    const a = await access(c, repoOf(c), WRITE);
    const request = await body(c, StartReviewRequest);
    return c.json(await host.startReview(a.repository, request, a.identity));
  });

  app.get('/api/reviews/:id', async (c) => {
    const { store, host, documents } = c.var.io;
    const { review, access: a } = await reviewAccess(c, READ);
    const config = await host.loadConfig(a.repository);
    const report = await store.getReport(review.id);
    let humanAuth: ReviewDetail['humanAuth'] = null;
    if (review.state === 'awaiting_human_auth') {
      humanAuth = (host.humanAuth ? await host.humanAuth(a.repository, review.id) : null) ?? {
        sessionUrl: null,
        expiresAt: iso(Date.parse(review.updatedAt) + 30 * 60_000),
        notified: [],
      };
    }
    const detail: ReviewDetail = {
      review,
      summary: (await summarize(c.var.io, [review], a, config, report))[0]!,
      report,
      deployments: await stored(documents.listDeployments?.bind(documents), review.id, report?.deployments),
      intent: await intentOf(c.var.io, review.id, report),
      scenarios: await stored(documents.listScenarios?.bind(documents), review.id, report?.scenarios),
      evidenceGaps: await stored(documents.listGaps?.bind(documents), review.id, report?.evidenceGaps),
      humanAuth,
    };
    return c.json(detail);
  });

  app.get('/api/reviews/:id/findings', async (c) => {
    const { store } = c.var.io;
    const { review } = await reviewAccess(c, READ);
    return c.json(await store.listFindings(review.id));
  });

  app.get('/api/reviews/:id/findings/:findingId', async (c) => {
    const { store } = c.var.io;
    const { review, access: a } = await reviewAccess(c, READ);
    const finding = (await store.listFindings(review.id)).find((f) => f.id === c.req.param('findingId'));
    if (!finding) throw notFound('This review has no such finding.');
    // STORE-010: production evidence may belong to the review whose capture this one reused (STORE-006).
    const view = async (ids: string[], reused: boolean): Promise<{ views: EvidenceView[]; missing: number }> => {
      const items = await mapLimit(ids, 6, (id) => store.getEvidence(id));
      const present = items.filter((i): i is EvidenceItem => i !== null && (i.reviewId === review.id || (reused && reusableEvidence(i, review))));
      return { views: await mapLimit(present, 6, evidenceView), missing: ids.length - present.length };
    };
    const [production, preview] = await Promise.all([view(finding.productionEvidence, true), view(finding.previewEvidence, false)]);
    const report = await store.getReport(review.id);
    const detail: FindingDetail = {
      finding,
      productionEvidence: production.views,
      previewEvidence: preview.views,
      diff: relatedDiff(finding, await intentOf(c.var.io, review.id, report), await pullRequest(c.var.io, a.repository, review.target.prNumber)),
      // STORE-002: a finding stands only on evidence that is still there and still matches its hash.
      supported: production.missing + preview.missing === 0 && [...production.views, ...preview.views].every((e) => e.status === 'verified'),
    };
    return c.json(detail);
  });

  app.get('/api/reviews/:id/evidence', async (c) => {
    const { store } = c.var.io;
    const { review } = await reviewAccess(c, READ);
    // STORE-010: with the production captures it reused from another review, each checked like its own.
    const items = await reviewEvidence(store, review);
    return c.json(await mapLimit(items, 6, evidenceView));
  });

  app.get('/api/reviews/:id/events', async (c) => {
    const { host } = c.var.io;
    const { review } = await reviewAccess(c, READ);
    if (c.req.header('upgrade')?.toLowerCase() === 'websocket') {
      if (!host.upgradeEvents) throw new HttpError(426, 'invalid_input', 'This deployment serves review events as a server-sent event stream only.');
      return host.upgradeEvents(c.req.raw, review);
    }
    const encoder = new TextEncoder();
    let stop = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let open = true;
        const send = (event: ReviewEvent) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'));
          } catch {
            stop();
          }
        };
        const unsubscribe = host.subscribe(review.id, send);
        const timer = setInterval(() => send({ type: 'heartbeat', at: now() }), heartbeatMs);
        stop = () => {
          if (!open) return;
          open = false;
          clearInterval(timer);
          unsubscribe();
          try {
            controller.close();
          } catch {
            // already closed by the reader
          }
        };
        c.req.raw.signal.addEventListener('abort', () => stop(), { once: true });
        // The current review first, so a client that connects late starts from the truth.
        send({ type: 'review', review });
      },
      cancel() {
        stop();
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    });
  });

  app.get('/api/reviews/:id/export', async (c) => {
    const { store } = c.var.io;
    const { review } = await reviewAccess(c, READ);
    const tar = await exportReview({ store, blobs, reviewId: review.id, now: clock.now() });
    return new Response(tar as Uint8Array<ArrayBuffer>, {
      headers: {
        'content-type': 'application/x-tar',
        'content-disposition': 'attachment; filename="yomorai-' + review.id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.tar"',
        'content-length': String(tar.byteLength),
      },
    });
  });

  const APPROVAL_STATUS: Record<string, number> = {
    pr_not_found: 404,
    sha_too_short: 422,
    insufficient_permission: 403,
    self_approval_not_allowed: 403,
    forks_not_allowed: 403,
    sha_mismatch: 409,
    pr_closed: 409,
    already_approved: 409,
    review_finished: 409,
  };

  app.post('/api/reviews/:id/approve', async (c) => {
    const { host } = c.var.io;
    // Only visibility (and, for a token, the approve scope) is checked here. Whether this caller may
    // approve is decided by the coordinator, the one validator behind every channel (AUTHZ-006),
    // which also writes the audit record when it refuses (AUTHZ-004).
    const { review, access: a } = await reviewAccess(c, { level: 'read', scope: 'approve' });
    const { sha } = await body(c, ApproveRequest);
    const named = sha.toLowerCase();
    if (TERMINAL_STATES.includes(review.state) && !review.target.headSha.startsWith(named)) {
      throw conflict('stale_review', 'Review ' + review.id + ' is ' + review.state + ' and reviewed ' + review.target.headSha + ', not ' + named + '. Approve the review of the current head instead.');
    }
    const result = await host.coordinator(a.repository).approve({
      prNumber: review.target.prNumber,
      sha: named,
      actor: a.identity.login,
      permission: a.permission,
      channel: channelOf(c, a.identity),
    });
    if (result.ok) {
      const response: ApproveResponse = { ok: true, reviewId: result.reviewId, headSha: result.approval.headSha };
      return c.json(response);
    }
    const status = APPROVAL_STATUS[result.reason] ?? 409;
    const code: ErrorCode = status === 403 ? 'not_authorized' : status === 404 ? 'not_found' : status === 422 ? 'invalid_input' : 'stale_review';
    // The body is both an `ApproveResponse` and an `ApiError`: the coordinator's reason and message, unchanged.
    return c.json({ ok: false as const, reason: result.reason, message: result.message, code, retryable: false, details: { reason: result.reason } }, status as 400);
  });

  const opFailure = (reason: string): HttpError => {
    if (reason === 'not_found') return notFound('No such review.');
    if (reason === 'insufficient_permission') return forbidden('Your permission on this repository does not allow this.', { reason });
    return conflict('stale_review', 'The review cannot do that now (' + reason + ').', { reason });
  };

  app.post('/api/reviews/:id/revoke', async (c) => {
    const { host } = c.var.io;
    const { review, access: a } = await reviewAccess(c, MAINTAIN);
    const result = await host.coordinator(a.repository).revoke({ reviewId: review.id, actor: a.identity.login, permission: a.permission });
    if (!result.ok) throw opFailure(result.reason);
    return c.json({ ok: true as const });
  });

  app.post('/api/reviews/:id/cancel', async (c) => {
    const { host } = c.var.io;
    const { review, access: a } = await reviewAccess(c, WRITE);
    const { reason } = await body(c, CancelRequest, { optional: true });
    const result = await host.coordinator(a.repository).cancel({ reviewId: review.id, reason, actor: { type: 'user', id: a.identity.login } });
    if (!result.ok) throw opFailure(result.reason);
    return c.json({ ok: true as const });
  });

  app.post('/api/reviews/:id/human-auth/complete', async (c) => {
    const { host } = c.var.io;
    const { review, access: a } = await reviewAccess(c, MAINTAIN);
    const result = await host.coordinator(a.repository).resumeFromHumanAuth(review.id, a.identity.login);
    if (!result.ok) throw opFailure(result.reason);
    return c.json({ ok: true as const });
  });

  /* ----------------------------------------------------------- evidence */

  async function evidenceAccess(c: Ctx): Promise<EvidenceItem> {
    const item = await c.var.io.store.getEvidence(c.req.param('id') ?? '');
    if (!item) throw notFound('No such evidence.');
    await access(c, item.metadata.repository, READ);
    return item;
  }

  app.get('/api/evidence/:id', async (c) => c.json(await evidenceView(await evidenceAccess(c))));

  app.get('/api/evidence/:id/content', async (c) => {
    const item = await evidenceAccess(c);
    const expiredAt = evidenceExpiredAt(item) ?? (item.expiresAt !== null && Date.parse(item.expiresAt) <= clock.now() ? item.expiresAt : null);
    if (expiredAt !== null) {
      throw new HttpError(410, 'not_found', 'This evidence passed its retention period and was removed.', { reason: 'evidence_expired', expiredAt });
    }
    let bytes: Uint8Array;
    try {
      bytes = await readVerified(blobs, item.sha256);
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'evidence_integrity_failed') {
        throw conflict('evidence_integrity_failed', 'The stored bytes of this evidence no longer match their recorded hash, so they are not served.', { evidenceId: item.id, sha256: item.sha256 });
      }
      if (error instanceof YomoraiError && error.code === 'not_found') throw notFound('The content of this evidence is missing from storage.');
      throw error;
    }
    // Captured pages are untrusted content: served as an inert download-like resource that can run nothing.
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        'content-type': item.contentType,
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, immutable, max-age=31536000',
        'x-content-type-options': 'nosniff',
        'content-security-policy': CONTENT_CSP,
        etag: '"' + item.sha256 + '"',
      },
    });
  });

  /* ---------------------------------------------------- test candidates */

  app.get('/api/repos/:owner/:repo/tests', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const q = c.req.query();
    const all = await store.listTestCandidates({ repository: a.repository, ...(q.reviewId === undefined ? {} : { reviewId: q.reviewId }) });
    return c.json(q.state === undefined ? all : all.filter((t) => t.state === q.state));
  });

  async function candidateAccess(c: Ctx, need: Need): Promise<{ candidate: TestCandidate; access: Access; review: Review }> {
    const { store } = c.var.io;
    const candidate = await store.getTestCandidate(c.req.param('id') ?? '');
    const review = candidate ? await store.getReview(candidate.reviewId) : null;
    if (!candidate || !review) throw notFound('No such test candidate.');
    return { candidate, review, access: await access(c, review.target.repository, need) };
  }

  app.get('/api/tests/:id', async (c) => c.json((await candidateAccess(c, READ)).candidate));

  app.post('/api/tests/:id/decision', async (c) => {
    const { store } = c.var.io;
    const { candidate, review, access: a } = await candidateAccess(c, MAINTAIN);
    const { decision } = await body(c, TestDecisionRequest);
    // One rule set for every surface: the test-generation package decides, the API stores and audits (TESTGEN-004).
    const result = decide(candidate, { decision, actor: a.identity.login, permission: a.permission, minPermission: a.min, now: now(), repository: a.repository });
    const record: AuditInput = { ...result.audit, target: { ...result.audit.target, prNumber: review.target.prNumber, sha: review.target.headSha } };
    if (!result.ok) {
      await store.appendAudit(record);
      if (result.code === 'not_authorized') throw forbidden(result.reason);
      throw conflict('stale_review', 'This test candidate cannot be decided: ' + result.reason + '.', { state: candidate.state });
    }
    // AUDIT-006: applied only if the candidate is still in the state decided from, together with its record.
    const applied = await store.decideTestCandidate(
      candidate.id,
      candidate.state,
      { state: result.candidate.state, decidedBy: result.candidate.decidedBy, decidedAt: result.candidate.decidedAt },
      record,
    );
    if (!applied) {
      const reason = 'another decision was recorded first';
      await store.appendAudit({ ...record, outcome: 'denied', reason });
      const latest = await store.getTestCandidate(candidate.id);
      throw conflict('stale_review', 'This test candidate cannot be decided: ' + reason + '.', { state: latest?.state ?? candidate.state });
    }
    return c.json((await store.getTestCandidate(candidate.id)) ?? candidate);
  });

  app.post('/api/repos/:owner/:repo/tests/export', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), MAINTAIN);
    const request = await body(c, TestExportRequest);
    if (request.mode === 'pull_request' && !request.branch)
      throw invalid('Exporting as a pull request needs the name of the new branch.', { issues: [{ path: 'branch', message: 'required for mode pull_request' }] });
    const owned = new Set((await store.listTestCandidates({ repository: a.repository })).map((t) => t.id));
    const foreign = request.candidateIds.filter((id) => !owned.has(id));
    if (foreign.length > 0) throw notFound('Unknown test candidate: ' + foreign[0] + '.');
    return c.json(await host.exportTests(a.repository, request, a.identity));
  });

  /* -------------------------------------------------------------- usage */

  app.get('/api/repos/:owner/:repo/usage', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const month = c.req.query('month') ?? monthKey(clock.now());
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw invalid('month must be given as YYYY-MM.');
    const config = await host.loadConfig(a.repository);
    const budgets = config?.config.budgets ?? null;
    const prices = budgets?.prices ?? DEFAULT_PRICES;
    const summary = await store.usageSummary(a.repository, month);
    const installation = await host.installationId(a.repository);
    const reviewScopes = summary.byReview.slice(0, 20).map((r) => 'review:' + r.reviewId);
    const repoScope = 'repo:' + a.repository + ':' + month;
    const installationScope = 'installation:' + installation + ':' + month;
    const ledger = await host.ledgerUsage([...reviewScopes, repoScope, installationScope]);
    const rows: UsageResponse['budgets'] = [];
    const add = (scope: string, label: string, limitUsd: number | null, fallbackCommitted: number | null) => {
      const u = ledger[scope] ?? null;
      const limit = u?.limitUsd ?? limitUsd;
      if (limit === null) return;
      const committedUsd = u?.committedUsd ?? fallbackCommitted ?? 0;
      const reservedUsd = u?.reservedUsd ?? 0;
      rows.push({
        scope,
        label,
        limitUsd: limit,
        committedUsd,
        reservedUsd,
        remainingUsd: Math.max(0, limit - committedUsd - reservedUsd),
        // DASH-006: warn from 80% of the budget, counting what is reserved as well as what is spent.
        warning: limit > 0 && committedUsd + reservedUsd >= 0.8 * limit,
      });
    };
    for (const r of summary.byReview.slice(0, 20)) add('review:' + r.reviewId, 'Review ' + r.reviewId, budgets?.perReviewUsd ?? null, r.costUsd);
    add(repoScope, 'Repository, ' + month, budgets?.perRepositoryMonthlyUsd ?? null, summary.totalUsd);
    add(installationScope, 'Installation, ' + month, budgets?.perInstallationMonthlyUsd ?? null, null);
    // DASH-012: the pull-request numbers of every review of the month in one query per 90 reviews (IN_CHUNK).
    const prNumbers = await store.reviewPrNumbers(summary.byReview.map((r) => r.reviewId));
    const reviews = summary.byReview.map((r) => ({ ...r, prNumber: prNumbers.get(r.reviewId) ?? null }));
    const response: UsageResponse = {
      repository: a.repository,
      month,
      priceTableDate: prices.date,
      totalUsd: summary.totalUsd,
      byMeter: summary.byMeter.map((m) => ({ ...m, unitPriceUsd: unitPrice(prices, m.meter as Meter, m.subject) })),
      byReview: reviews,
      budgets: rows,
      limits: budgets?.limits ?? { maxScenarios: 0, maxViewports: 0, maxPerformanceRoutes: 0, maxDurationMinutes: 0, maxDerivedPerRoute: 0, deriveOn: 'all_routes' as const },
    };
    return c.json(response);
  });

  /* -------------------------------------------------------------- audit */

  app.get('/api/repos/:owner/:repo/audit', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const q = c.req.query();
    const limit = q.limit === undefined ? 100 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('limit must be a whole number from 1 to 500.');
    const beforeSeq = q.beforeSeq === undefined ? undefined : Number(q.beforeSeq);
    if (beforeSeq !== undefined && (!Number.isInteger(beforeSeq) || beforeSeq < 1)) throw invalid('beforeSeq must be a positive whole number.');
    return c.json(await store.listAudit({ repository: a.repository, limit, ...(beforeSeq === undefined ? {} : { beforeSeq }) }));
  });

  /**
   * AUDIT-005: verifying walks the whole log of the deployment, every repository's records, so it is
   * answered only at the maintainer level on at least one repository the deployment serves: a person whose
   * live permission reaches the repository's approver threshold, or an API token with the `approve` scope
   * (which only such a person can create). The deployment has no operator role of its own. One walk is
   * reused for ten minutes by every caller, so repeated requests do not rescan the log.
   */
  app.get('/api/audit/verify', async (c) => {
    const { store, host } = c.var.io;
    const identity = c.get('identity');
    // Bounded: the first AUDIT_VERIFY_REPOSITORIES repositories the caller can see, six at a time, stopping at the
    // first where they are a maintainer.
    const names = (identity.via === 'token' ? [identity.tokenRepository!] : await host.repositories(identity)).slice(0, AUDIT_VERIFY_REPOSITORIES);
    let maintainer = false;
    for (let i = 0; i < names.length && !maintainer; i += REPOSITORY_CONCURRENCY) {
      const checked = await Promise.all(
        names.slice(i, i + REPOSITORY_CONCURRENCY).map((repository) =>
          access(c, repository, MAINTAIN).then(
            () => true,
            () => false,
          ),
        ),
      );
      maintainer = checked.includes(true);
    }
    if (!maintainer) throw forbidden('Verifying the audit log needs maintainer permission (or an API token with the "approve" scope) on a repository this deployment serves.');
    const cached = await store.getState(AUDIT_VERIFY_KEY);
    if (cached !== null) {
      try {
        // Typed boundary: a stored entry is read through its schema; one that does not match is walked again.
        const hit = AuditVerifyResponse.safeParse(JSON.parse(cached));
        const at = hit.success && hit.data.checkedAt ? Date.parse(hit.data.checkedAt) : NaN;
        if (hit.success && !('growing' in hit.data) && clock.now() - at < AUDIT_VERIFY_TTL_MS && clock.now() >= at) return c.json(hit.data);
      } catch {
        // An unreadable entry is replaced below.
      }
    }
    const result: AuditVerifyResponse = { ...(await store.verifyAudit()), checkedAt: now() };
    // AUDIT-008: a walk cut short by a growing log says nothing for the next ten minutes; it is not reused.
    if (!('growing' in result)) await store.putState(AUDIT_VERIFY_KEY, JSON.stringify(result));
    return c.json(result);
  });

  /* -------------------------------------------------------------- spend */

  /**
   * BUDGET-008: spend from the ledger, per review, repository or installation, by day and month. Every
   * answer names the price table and says that the amounts are estimates; `verified` is false when the
   * ledger fails its hash-chain check (BUDGET-006).
   */
  app.get('/api/reviews/:id/spend', async (c) => {
    const { store, host } = c.var.io;
    const { review, access: a } = await reviewAccess(c, READ);
    const config = await host.loadConfig(a.repository);
    return c.json(await readSpendView(store, { kind: 'review', id: review.id, period: null }, priceBook(config?.config.budgets.prices ?? null)));
  });

  app.get('/api/repos/:owner/:repo/spend', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const period = c.req.query('period') ?? monthKey(clock.now());
    if (!/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/.test(period)) throw invalid('period must be given as YYYY-MM or YYYY-MM-DD.');
    const scope = c.req.query('scope') ?? 'repository';
    if (scope !== 'repository' && scope !== 'installation') throw invalid('scope must be repository or installation.');
    const config = await host.loadConfig(a.repository);
    const id = scope === 'installation' ? await host.installationId(a.repository) : a.repository;
    return c.json(await readSpendView(store, { kind: scope, id, period }, priceBook(config?.config.budgets.prices ?? null)));
  });

  /* ------------------------------------------------------------- models */

  /**
   * DASH-013: the models in effect per role (configured, the plan's default, derived from the reasoning model, or
   * none), each call site's resolved profile, and the catalogue of documented models with their prices.
   */
  app.get('/api/repos/:owner/:repo/models', async (c) => {
    const { host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    const stored = await host.loadConfig(a.repository);
    return c.json(modelSettings(stored?.config ?? null, baseHost.modelPlan?.() ?? null, baseHost.modelCalls !== undefined));
  });

  /**
   * DASH-014: one tiny request to a chosen model with the deployment's own keys. Maintainers only, never API
   * tokens (it spends money); at most MODEL_TESTS_PER_MINUTE a minute per repository, counted in the store so
   * every instance shares the count; priced, reserved and recorded in the spend ledger like any model call.
   * The answer carries a stable code and a fixed message, never a key or the provider's error text.
   */
  app.post('/api/repos/:owner/:repo/models/test', async (c) => {
    const { host, store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    const request = await body(c, ModelTestRequest);
    const calls = baseHost.modelCalls;
    if (!calls) throw new HttpError(503, 'provider_unavailable', 'This deployment does not call models from the dashboard; use yomorai doctor.');
    const stored = await host.loadConfig(a.repository);
    const gateway = stored?.config.models.gateway;
    // MODEL-019: the rule every configuration meets, then this deployment's own policy on where its keys go.
    const refusal = modelTestRefusal(request.model) ?? calls.refusal?.(request.model, gateway) ?? null;
    if (refusal) throw invalid('The model cannot be tested: ' + refusal.message + '.', { issues: [{ path: 'model.' + refusal.field, message: refusal.message }] });
    const installationId = await host.installationId(a.repository);
    // Limits per actor, per installation and per repository; a slot is a row in the store, shared by every instance.
    const minute = Math.floor(clock.now() / 60_000);
    const limits = [
      { prefix: 'modeltest:actor:' + a.identity.login + ':', limit: MODEL_TESTS_PER_ACTOR_MINUTE, per: 'per person' },
      { prefix: 'modeltest:installation:' + installationId + ':', limit: MODEL_TESTS_PER_INSTALLATION_MINUTE, per: 'per installation' },
      { prefix: 'modeltest:' + a.repository + ':', limit: MODEL_TESTS_PER_MINUTE, per: 'per repository' },
    ];
    for (const l of limits) {
      let slot = false;
      for (let i = 0; i < l.limit && !slot; i++) slot = await store.claimState(l.prefix + minute + ':' + i, now());
      if (!slot) {
        throw new HttpError(429, 'rate_limited', 'At most ' + l.limit + ' model tests a minute ' + l.per + '; try again shortly.', {
          retryAfterSeconds: 60 - Math.floor((clock.now() / 1000) % 60),
        });
      }
    }
    // Slots of earlier minutes are not needed again.
    await background(c, Promise.all(limits.map((l) => store.pruneState(l.prefix, iso(clock.now() - 120_000), 50).catch(() => 0))));
    // DASH-014: no request to an address inside the host's network (SSRF), unless the host is a local run that allows it.
    const unreachable = await endpointAddressRefusal(request.model, calls);
    if (unreachable) throw invalid('The model cannot be tested: ' + unreachable + '.', { issues: [{ path: 'model.endpoint', message: unreachable }] });
    const result = await runModelTest(
      {
        calls,
        repository: a.repository,
        installationId,
        config: stored?.config ?? null,
        defaultBudgets: BudgetConfig.parse({}),
        testId: host.ids.next('mt'),
        now: () => clock.now(),
        appendSpend: (entries) => store.appendSpend(entries),
      },
      request,
    );
    baseHost.logger.info('model_test', {
      repository: a.repository,
      actor: a.identity.login,
      role: request.role,
      provider: result.provider,
      model: result.model,
      ok: result.ok,
      errorCode: result.errorCode,
      latencyMs: result.latencyMs,
    });
    return c.json(result);
  });

  /* ------------------------------------------------- repository settings */

  app.get('/api/repos/:owner/:repo/settings', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    return c.json(await store.getRepoSettings(a.repository));
  });

  /**
   * AUTHZ-008: turn the production-baseline pre-capture on or off. Maintainers only; the change and any
   * refusal are audited. When on, production is captured when the default branch deploys: before and
   * independently of any pull-request approval.
   */
  app.put('/api/repos/:owner/:repo/settings/precapture', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    const { enabled } = await body(c, z.strictObject({ enabled: z.boolean() }));
    const r = await setPrecapture({
      store,
      repository: a.repository,
      enabled,
      actor: a.identity.login,
      permission: a.permission,
      maintainer: permissionAtLeast(a.permission, a.min),
      nowIso: iso(clock.now()),
    });
    if (!r.ok) throw forbidden('Changing pre-capture needs ' + a.min + ' permission on ' + a.repository + '; you have ' + a.permission + '.', { required: a.min, permission: a.permission });
    return c.json(r.settings);
  });

  /* -------------------------------------------------------------- memory */

  const memoryActor = (a: Access) => ({ login: a.identity.login, maintainer: permissionAtLeast(a.permission, a.min) });
  const memoryErrors = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'not_authorized') throw forbidden(error.message);
      throw error;
    }
  };

  /** CLASS-014: the repository's memory: maintainer-created entries and proposed noise masks. */
  app.get('/api/repos/:owner/:repo/memory', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), READ);
    const now = iso(clock.now());
    const entries = await store.listMemoryEntries(a.repository);
    return c.json({
      entries: entries.map((e) => ({ ...e, active: !e.removedAt && e.expiresAt > now })),
      candidates: (await store.listNoiseCandidates(a.repository)).filter((x) => x.state === 'proposed'),
    });
  });

  const RememberRequest = z.union([
    z.strictObject({ reviewId: z.string().min(1), findingId: z.string().min(1), kind: z.enum(['noise_mask', 'accepted_baseline']), days: z.number().int().optional() }),
    z.strictObject({ candidateId: z.string().min(1), days: z.number().int().optional() }),
  ]);

  app.post('/api/repos/:owner/:repo/memory', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    const req = await body(c, RememberRequest);
    const id = host.ids.next('mem');
    if ('candidateId' in req)
      return c.json(
        await memoryErrors(() =>
          acceptNoiseCandidate(store, { repository: a.repository, candidateId: req.candidateId, actor: memoryActor(a), ...(req.days ? { days: req.days } : {}), nowMs: clock.now(), id }),
        ),
        201,
      );
    const review = await store.getReview(req.reviewId);
    if (!review || review.target.repository !== a.repository) throw notFound();
    const finding = (await store.listFindings(review.id)).find((f) => f.id === req.findingId);
    if (!finding) throw notFound();
    return c.json(
      await memoryErrors(() => rememberFinding(store, { repository: a.repository, finding, kind: req.kind, actor: memoryActor(a), ...(req.days ? { days: req.days } : {}), nowMs: clock.now(), id })),
      201,
    );
  });

  app.post('/api/repos/:owner/:repo/memory/:entryId/renew', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    const req = await body(c, z.strictObject({ days: z.number().int().optional() }), { optional: true });
    return c.json(
      await memoryErrors(() =>
        renewMemoryEntry(store, { repository: a.repository, id: c.req.param('entryId') ?? '', actor: memoryActor(a), ...(req.days ? { days: req.days } : {}), nowMs: clock.now() }),
      ),
    );
  });

  app.delete('/api/repos/:owner/:repo/memory/:entryId', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    return c.json(await memoryErrors(() => removeMemoryEntry(store, { repository: a.repository, id: c.req.param('entryId') ?? '', actor: memoryActor(a), nowMs: clock.now() })));
  });

  app.post('/api/repos/:owner/:repo/memory/candidates/:candidateId/dismiss', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    await memoryErrors(() => dismissNoiseCandidate(store, { repository: a.repository, candidateId: c.req.param('candidateId') ?? '', actor: memoryActor(a) }));
    return c.json({ ok: true });
  });

  /* ------------------------------------------------------ auth profiles */

  async function profileViews(store: MetadataStore, repository: string, config: StoredConfig | null): Promise<AuthProfileView[]> {
    const stored = await store.listAuthProfiles(repository);
    return Object.entries(config?.config.authProfiles ?? {}).map(([profileId, p]) => ({
      profileId,
      environment: p.environment,
      mode: p.mode,
      origins: p.origins,
      readOnly: p.readOnly,
      secretSetAt: stored.find((s) => s.profileId === profileId && s.environment === p.environment)?.updatedAt ?? null,
    }));
  }

  app.get('/api/repos/:owner/:repo/auth-profiles', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS_READ);
    return c.json(await profileViews(store, a.repository, await host.loadConfig(a.repository)));
  });

  app.put('/api/repos/:owner/:repo/auth-profiles/:environment/:profileId', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    const environment = c.req.param('environment');
    const profileId = c.req.param('profileId') ?? '';
    if (environment !== 'production' && environment !== 'preview') throw notFound();
    const config = await host.loadConfig(a.repository);
    const profile = config?.config.authProfiles[profileId];
    if (!profile || profile.environment !== environment) throw notFound('The configuration has no ' + environment + ' authentication profile named "' + profileId + '".');
    const secret = await body(c, PutAuthProfileRequest);
    if (secret.credentials === undefined && secret.storageState === undefined) {
      throw invalid('Send credentials or a storage state to store.', { issues: [{ path: '', message: 'credentials or storageState is required' }] });
    }
    const key = await host.profileKey();
    if (!key) throw new HttpError(422, 'invalid_config', 'This deployment has no profile encryption key, so it cannot store authentication profiles.');
    // AUTH-004: encrypted before it is stored, bound to this repository, environment and profile.
    const blob = await encryptBlob(key.keyHex, key.keyVersion, profileAad(a.repository, environment, profileId), JSON.stringify(secret));
    // AUDIT-006: stored together with its audit record.
    await store.putAuthProfile(
      { repository: a.repository, environment: environment as Environment, profileId, encrypted: JSON.stringify(blob), keyVersion: key.keyVersion, updatedAt: now() },
      {
        actor: { type: 'user', id: a.identity.login },
        action: 'credential_accessed',
        target: { repository: a.repository, subject: 'auth-profile:' + environment + '/' + profileId },
        outcome: 'success',
        reason: 'profile_secret_stored',
      },
    );
    const view = (await profileViews(store, a.repository, config)).find((p) => p.profileId === profileId);
    if (!view) throw new Error('authentication profile was stored but is not listed');
    return c.json(view);
  });

  /* --------------------------------------------------------- API tokens */

  app.get('/api/repos/:owner/:repo/tokens', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    return c.json((await store.listApiTokens(a.repository)).map(tokenView));
  });

  app.post('/api/repos/:owner/:repo/tokens', async (c) => {
    const { store, host } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    const request = await body(c, CreateTokenRequest);
    const secret = 'yom_' + toHex(crypto.getRandomValues(new Uint8Array(32)));
    const record: ApiTokenRecord = {
      id: host.ids.next('tok'),
      repository: a.repository,
      name: request.name,
      // Only the hash is kept; the secret exists in this response and nowhere else.
      tokenHash: await sha256Hex(secret),
      scopes: [...new Set(request.scopes)],
      createdAt: now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    // AUDIT-006: a token exists only together with the record of its creation.
    await store.putApiToken(record, {
      actor: { type: 'user', id: a.identity.login },
      action: 'api_token_created',
      target: { repository: a.repository, subject: 'token:' + record.id },
      outcome: 'success',
      reason: 'scopes:' + record.scopes.join(','),
    });
    const response: CreateTokenResponse = { token: tokenView(record), secret };
    return c.json(response, 201);
  });

  app.delete('/api/repos/:owner/:repo/tokens/:tokenId', async (c) => {
    const { store } = c.var.io;
    const a = await access(c, repoOf(c), SETTINGS);
    const tokenId = c.req.param('tokenId');
    const token = (await store.listApiTokens(a.repository)).find((t) => t.id === tokenId);
    if (!token) throw notFound('No such API token.');
    if (!token.revokedAt) {
      // AUDIT-006: revoked and audited in one transaction, and audited once even when two requests race.
      await store.revokeApiToken(token.id, now(), {
        actor: { type: 'user', id: a.identity.login },
        action: 'api_token_revoked',
        target: { repository: a.repository, subject: 'token:' + token.id },
        outcome: 'success',
        reason: 'revoked',
      });
    }
    return c.json({ ok: true as const });
  });

  /* ------------------------------------------------- webhooks, sign-in */

  app.post('/webhooks/github', async (c) => {
    const { host } = c.var.io;
    if (!host.handleWebhook) throw notFound('This deployment does not receive webhooks.');
    // The exact bytes: the signature covers them, and it is checked before anything is parsed (LIFE-009).
    const raw = new Uint8Array(await c.req.arrayBuffer());
    // DEPLOYOPS-005: the schema is checked once the signature has verified, before the delivery is handled.
    const result = await host.handleWebhook(raw, c.req.raw.headers, { verified: () => ensureSchema(c) });
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.all('/auth/*', async (c) => {
    const { host } = c.var.io;
    const response = host.handleAuth ? await host.handleAuth(c.req.raw) : null;
    if (!response) throw notFound();
    return response;
  });

  return app;
}
