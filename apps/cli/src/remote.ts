import {
  ApiError,
  AuditVerifyResponse,
  SpendView,
  TERMINAL_STATES,
  YomoraiError,
  type ApproveResponse,
  type ErrorCode,
  type EvidenceView,
  type Finding,
  type FindingDetail,
  type MeResponse,
  type Page,
  type Review,
  type ReviewDetail,
  type ReviewEvent,
  type ReviewSummary,
  type StartReviewRequest,
  type StartReviewResponse,
  type TestCandidate,
  type TestExportRequest,
  type TestExportResponse,
  type MemoryEntry,
  type NoiseCandidate,
} from '@yomorai/schemas';
import type { Io } from './io.ts';
import { readProject, storedToken } from './project.ts';

/**
 * A typed client of the deployment API (packages/schemas/src/api.ts), used by
 * the CLI's remote mode (CLI-003) and by the MCP server's remote backend.
 * The token is sent only in the Authorization header and never appears in an
 * error message.
 */

export interface RemoteClientOptions {
  baseUrl: string;
  token: string | null;
  fetch: typeof fetch;
  /** Sent as `X-Yomorai-Client`. */
  client?: 'cli' | 'mcp';
}

export interface HealthResponse {
  ok: boolean;
  schema: { current: number | string | null; expected: number | string | null; upToDate: boolean };
}

const STATUS_CODES: Record<number, ErrorCode> = { 401: 'not_authorized', 403: 'not_authorized', 404: 'not_found', 409: 'stale_review', 410: 'not_found', 422: 'invalid_input' };

const repoPath = (repository: string): string => {
  const [owner, name] = repository.split('/');
  if (!owner || !name) throw new YomoraiError('invalid_input', 'Expected a repository as owner/name, got "' + repository + '".');
  return '/api/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(name);
};
const seg = (s: string): string => encodeURIComponent(s);

/** Turn a failed response into the error the API described (or the closest stable code for its status). */
export async function errorFromResponse(res: Response): Promise<YomoraiError> {
  let body: unknown = null;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = null;
  }
  const parsed = ApiError.safeParse(body);
  if (parsed.success) return new YomoraiError(parsed.data.code, parsed.data.message, { retryable: parsed.data.retryable, ...(parsed.data.details ? { details: parsed.data.details } : {}) });
  const message =
    body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string' ? (body as { message: string }).message : 'The deployment answered HTTP ' + res.status + '.';
  if (res.status === 401) return new YomoraiError('not_authorized', 'The deployment did not accept the API token (HTTP 401). ' + message);
  const code = STATUS_CODES[res.status] ?? (res.status >= 500 ? 'provider_unavailable' : 'internal');
  return new YomoraiError(code, message, { retryable: res.status >= 500 || res.status === 429 });
}

export class RemoteClient {
  readonly baseUrl: string;
  private readonly token: string | null;
  private readonly doFetch: typeof fetch;
  private readonly client: string;

  constructor(o: RemoteClientOptions) {
    let url: URL;
    try {
      url = new URL(o.baseUrl);
    } catch {
      throw new YomoraiError('invalid_config', 'Not a valid deployment URL: ' + o.baseUrl);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new YomoraiError('invalid_config', 'The deployment URL must be http(s).');
    this.baseUrl = (url.origin + url.pathname).replace(/\/+$/, '');
    this.token = o.token;
    this.doFetch = o.fetch;
    this.client = o.client ?? 'cli';
  }

  private async request(method: string, path: string, opts: { body?: unknown; accept?: string; signal?: AbortSignal } = {}): Promise<Response> {
    const headers: Record<string, string> = { accept: opts.accept ?? 'application/json', 'x-yomorai-client': this.client };
    if (this.token) headers.authorization = 'Bearer ' + this.token;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.doFetch(this.baseUrl + path, { method, headers, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }), ...(opts.signal ? { signal: opts.signal } : {}) });
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      // The cause may quote request details; only its message class is kept.
      throw new YomoraiError('provider_unavailable', 'Could not reach the deployment at ' + this.baseUrl + ' (' + (error instanceof Error ? error.name : 'network error') + ').', { retryable: true });
    }
    if (!res.ok) throw await errorFromResponse(res);
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body === undefined ? {} : { body });
    try {
      return (await res.json()) as T;
    } catch {
      throw new YomoraiError('provider_unavailable', 'The deployment returned a response that is not JSON for ' + method + ' ' + path + '.');
    }
  }

  /** Typed boundary: a response whose shape decides an exit code is read through its schema. */
  private async parsed<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, method: string, path: string): Promise<T> {
    const parsed = schema.safeParse(await this.json<unknown>(method, path));
    if (!parsed.success) throw new YomoraiError('provider_unavailable', 'The deployment returned a response this client cannot read for ' + method + ' ' + path + '.');
    return parsed.data;
  }

  health(): Promise<HealthResponse> {
    return this.json('GET', '/healthz');
  }
  me(): Promise<MeResponse> {
    return this.json('GET', '/api/me');
  }
  startReview(repository: string, body: StartReviewRequest): Promise<StartReviewResponse> {
    return this.json('POST', repoPath(repository) + '/reviews', body);
  }
  listReviews(repository: string, query: { pr?: number; state?: Review['state']; limit?: number } = {}): Promise<Page<ReviewSummary>> {
    const q = new URLSearchParams();
    if (query.pr !== undefined) q.set('pr', String(query.pr));
    if (query.state) q.set('state', query.state);
    if (query.limit) q.set('limit', String(query.limit));
    const qs = q.toString();
    return this.json('GET', repoPath(repository) + '/reviews' + (qs ? '?' + qs : ''));
  }
  getReview(reviewId: string): Promise<ReviewDetail> {
    return this.json('GET', '/api/reviews/' + seg(reviewId));
  }
  /** BUDGET-008 */
  reviewSpend(reviewId: string): Promise<SpendView> {
    return this.parsed(SpendView, 'GET', '/api/reviews/' + seg(reviewId) + '/spend');
  }
  spend(repository: string, query: { period?: string; scope?: 'repository' | 'installation' } = {}): Promise<SpendView> {
    const q = new URLSearchParams();
    if (query.period) q.set('period', query.period);
    if (query.scope) q.set('scope', query.scope);
    const qs = q.toString();
    return this.parsed(SpendView, 'GET', repoPath(repository) + '/spend' + (qs ? '?' + qs : ''));
  }
  /** CLASS-014 */
  memory(repository: string): Promise<{ entries: (MemoryEntry & { active: boolean })[]; candidates: NoiseCandidate[] }> {
    return this.json('GET', repoPath(repository) + '/memory');
  }
  remember(repository: string, body: { reviewId: string; findingId: string; kind: MemoryEntry['kind']; days?: number } | { candidateId: string; days?: number }): Promise<MemoryEntry> {
    return this.json('POST', repoPath(repository) + '/memory', body);
  }
  renewMemory(repository: string, entryId: string, days?: number): Promise<MemoryEntry> {
    return this.json('POST', repoPath(repository) + '/memory/' + seg(entryId) + '/renew', days ? { days } : {});
  }
  removeMemory(repository: string, entryId: string): Promise<MemoryEntry> {
    return this.json('DELETE', repoPath(repository) + '/memory/' + seg(entryId));
  }
  findings(reviewId: string): Promise<Finding[]> {
    return this.json('GET', '/api/reviews/' + seg(reviewId) + '/findings');
  }
  finding(reviewId: string, findingId: string): Promise<FindingDetail> {
    return this.json('GET', '/api/reviews/' + seg(reviewId) + '/findings/' + seg(findingId));
  }
  evidence(reviewId: string): Promise<EvidenceView[]> {
    return this.json('GET', '/api/reviews/' + seg(reviewId) + '/evidence');
  }
  evidenceItem(evidenceId: string): Promise<EvidenceView> {
    return this.json('GET', '/api/evidence/' + seg(evidenceId));
  }
  async evidenceContent(evidenceId: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const res = await this.request('GET', '/api/evidence/' + seg(evidenceId) + '/content', { accept: '*/*' });
    return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
  }
  async exportReview(reviewId: string): Promise<Uint8Array> {
    const res = await this.request('GET', '/api/reviews/' + seg(reviewId) + '/export', { accept: 'application/x-tar' });
    return new Uint8Array(await res.arrayBuffer());
  }
  approve(reviewId: string, sha: string): Promise<ApproveResponse> {
    return this.json('POST', '/api/reviews/' + seg(reviewId) + '/approve', { sha });
  }
  tests(repository: string, query: { reviewId?: string; state?: TestCandidate['state'] } = {}): Promise<TestCandidate[]> {
    const q = new URLSearchParams();
    if (query.reviewId) q.set('reviewId', query.reviewId);
    if (query.state) q.set('state', query.state);
    const qs = q.toString();
    return this.json('GET', repoPath(repository) + '/tests' + (qs ? '?' + qs : ''));
  }
  exportTests(repository: string, body: Omit<TestExportRequest, 'directory'> & { directory?: string }): Promise<TestExportResponse> {
    return this.json('POST', repoPath(repository) + '/tests/export', body);
  }
  auditVerify(): Promise<AuditVerifyResponse> {
    return this.parsed(AuditVerifyResponse, 'GET', '/api/audit/verify');
  }

  /** The review's server-sent events, until the stream ends. */
  async *events(reviewId: string, signal?: AbortSignal): AsyncGenerator<ReviewEvent> {
    const res = await this.request('GET', '/api/reviews/' + seg(reviewId) + '/events', { accept: 'text/event-stream', ...(signal ? { signal } : {}) });
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const blocks = buffer.replace(/\r\n/g, '\n').split('\n\n');
        buffer = done ? '' : (blocks.pop() ?? '');
        for (const block of blocks) {
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue;
          try {
            const event = JSON.parse(data) as ReviewEvent;
            if (event && typeof event === 'object' && typeof event.type === 'string') yield event;
          } catch {
            // A frame that is not JSON carries nothing this client can use.
          }
        }
        if (done) return;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  /**
   * Follow a review until it stops moving: a terminal state, or a state that
   * waits for a person (`pending_approval`, `awaiting_human_auth`). Uses the
   * event stream and falls back to polling when the stream is unavailable.
   */
  async followReview(reviewId: string, opts: { onEvent?: (event: ReviewEvent) => void; pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<ReviewDetail> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const settled = (state: Review['state']) => TERMINAL_STATES.includes(state) || state === 'pending_approval' || state === 'awaiting_human_auth';
    const deadline = Date.now() + (opts.timeoutMs ?? 45 * 60_000);
    let detail = await this.getReview(reviewId);
    let streamWorks = true;
    while (!settled(detail.review.state)) {
      if (Date.now() > deadline) throw new YomoraiError('duration_limit', 'Stopped waiting for review ' + reviewId + '; it is still ' + detail.review.state + '.', { retryable: true });
      if (streamWorks) {
        try {
          for await (const event of this.events(reviewId)) {
            opts.onEvent?.(event);
            if (event.type === 'review' && settled(event.review.state)) break;
          }
        } catch (error) {
          if (error instanceof YomoraiError && (error.code === 'not_authorized' || error.code === 'not_found')) throw error;
          streamWorks = false;
        }
      }
      detail = await this.getReview(reviewId);
      if (!settled(detail.review.state)) await sleep(opts.pollMs ?? 2000);
    }
    return detail;
  }
}

export interface RemoteSettings {
  url?: string;
  token?: string;
}

/**
 * Resolve the deployment and token: `--url`, then `YOMORAI_URL`, then the
 * project file; `--token`, then `YOMORAI_TOKEN`, then the credentials file.
 */
export function resolveRemote(io: Pick<Io, 'env' | 'cwd' | 'fetch' | 'home'>, settings: RemoteSettings = {}, client: 'cli' | 'mcp' = 'cli'): RemoteClient {
  const baseUrl = settings.url ?? io.env.YOMORAI_URL ?? readProject(io).url;
  if (!baseUrl) {
    throw new YomoraiError('invalid_config', 'No deployment is configured. Pass --url, set YOMORAI_URL, or run `yomorai connect --repo owner/name --url <deployment>`.');
  }
  const token = settings.token ?? io.env.YOMORAI_TOKEN ?? storedToken(io, baseUrl);
  if (!token) throw new YomoraiError('not_authorized', 'No API token for ' + baseUrl + '. Set YOMORAI_TOKEN or run `yomorai connect --url ' + baseUrl + ' --token <token>`.');
  return new RemoteClient({ baseUrl, token, fetch: io.fetch, client });
}
