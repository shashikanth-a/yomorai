/**
 * A small HTTP server that answers with the shapes of the deployment API
 * contract (packages/schemas/src/api.ts). For tests of the remote client; it
 * runs no review.
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Review, StartReviewRequest, type ApiError, type Finding, type ReviewDetail, type ReviewState, type ReviewSummary } from '@yomorai/schemas';

export interface FakeDeployment {
  url: string;
  token: string;
  /** Every request received, with the headers the contract cares about. */
  requests: { method: string; path: string; authorization: string | null; client: string | null; body: unknown }[];
  reviews: Map<string, { review: Review; findings: Finding[] }>;
  /** The state a newly started review is given, and the states it then moves through on the event stream. */
  plan: { startState: ReviewState; then: ReviewState[] };
  auditBrokenAt: number | null;
  schemaUpToDate: boolean;
  exportBytes: Uint8Array;
  close(): Promise<void>;
}

export const fakeReview = (id: string, state: ReviewState, over: Partial<Review> = {}): Review =>
  Review.parse({
    id,
    target: { repository: 'acme/shop', prNumber: 7, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
    state,
    trigger: 'api',
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    stages: [],
    approval: null,
    configVersion: 'v1',
    traceId: '0'.repeat(32),
    author: 'dev-ada',
    ...over,
  });

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function startFakeDeployment(opts: { token?: string; permission?: 'read' | 'write' | 'maintain' } = {}): Promise<FakeDeployment> {
  const token = opts.token ?? 'yom_test_' + 'x'.repeat(24);
  const state: Omit<FakeDeployment, 'url' | 'close'> = {
    token,
    requests: [],
    reviews: new Map(),
    plan: { startState: 'queued', then: ['running', 'succeeded'] },
    auditBrokenAt: null,
    schemaUpToDate: true,
    exportBytes: new Uint8Array(),
  };
  let n = 0;
  const summary = (r: Review, findings: Finding[]): ReviewSummary => ({
    id: r.id,
    repository: r.target.repository,
    prNumber: r.target.prNumber,
    prTitle: null,
    branch: null,
    author: r.author,
    headSha: r.target.headSha,
    baseSha: r.target.baseSha,
    state: r.state,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    partial: r.partial,
    conclusion: null,
    findings: null,
    evidenceCompleteness: null,
    costUsd: null,
    canApprove: r.state === 'pending_approval' && findings.length === 0,
  });
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://local');
      const body = await readBody(req);
      const authorization = req.headers.authorization ?? null;
      state.requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, authorization, client: (req.headers['x-yomorai-client'] as string | undefined) ?? null, body });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const fail = (status: number, code: ApiError['code'], message: string, retryable = false) => json(status, { code, message, retryable } satisfies ApiError);
      if (url.pathname === '/healthz') return json(200, { ok: true, schema: { current: state.schemaUpToDate ? 3 : 2, expected: 3, upToDate: state.schemaUpToDate } });
      if (authorization !== 'Bearer ' + token) return fail(401, 'not_authorized', 'A valid API token is required.');
      const p = url.pathname;
      let m: RegExpExecArray | null;
      if (p === '/api/me')
        return json(200, {
          user: { login: 'token:ci', avatarUrl: null },
          via: 'token',
          repositories: [{ repository: 'acme/shop', permission: opts.permission ?? 'write', canApprove: opts.permission === 'maintain' }],
        });
      if (p === '/api/audit/verify')
        return json(
          200,
          state.auditBrokenAt === null ? { ok: true, records: 12 } : { ok: false, brokenAtSeq: state.auditBrokenAt, reason: 'record ' + state.auditBrokenAt + ' does not match its hash: modified' },
        );
      if ((m = /^\/api\/repos\/([^/]+)\/([^/]+)\/reviews$/.exec(p))) {
        const repository = decodeURIComponent(m[1]!) + '/' + decodeURIComponent(m[2]!);
        if (repository !== 'acme/shop') return fail(404, 'not_found', 'Repository ' + repository + ' is not installed.');
        if (req.method === 'GET')
          return json(200, {
            items: [...state.reviews.values()].filter((r) => !url.searchParams.get('pr') || String(r.review.target.prNumber) === url.searchParams.get('pr')).map((r) => summary(r.review, r.findings)),
            nextCursor: null,
          });
        const parsed = StartReviewRequest.safeParse(body);
        if (!parsed.success) return fail(422, 'invalid_input', 'The request body is not a valid StartReviewRequest.');
        if (opts.permission === 'read') return fail(403, 'not_authorized', 'The token does not have the review scope.');
        const review = fakeReview('rev_remote' + ++n, state.plan.startState, { target: { repository, prNumber: parsed.data.prNumber, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) } });
        state.reviews.set(review.id, { review, findings: [] });
        return json(200, { reviewId: review.id, created: true, state: review.state });
      }
      if ((m = /^\/api\/reviews\/([^/]+)(\/[a-z-]+)?$/.exec(p))) {
        const entry = state.reviews.get(decodeURIComponent(m[1]!));
        if (!entry) return fail(404, 'not_found', 'Review ' + decodeURIComponent(m[1]!) + ' does not exist.');
        const sub = m[2] ?? '';
        if (sub === '') {
          const detail: ReviewDetail = {
            review: entry.review,
            summary: summary(entry.review, entry.findings),
            report: null,
            deployments: [],
            intent: null,
            scenarios: [],
            evidenceGaps: [],
            humanAuth: null,
          };
          return json(200, detail);
        }
        if (sub === '/findings') return json(200, entry.findings);
        if (sub === '/evidence') return json(200, []);
        if (sub === '/export') {
          res.writeHead(200, { 'content-type': 'application/x-tar' });
          return void res.end(Buffer.from(state.exportBytes));
        }
        if (sub === '/approve' && req.method === 'POST') {
          if (opts.permission !== 'maintain') return fail(403, 'not_authorized', 'Approving a review needs maintain permission.');
          const sha = (body as { sha?: string } | undefined)?.sha ?? '';
          if (!entry.review.target.headSha.startsWith(sha)) return json(200, { ok: false, reason: 'sha_mismatch', message: 'The pull request head is no longer ' + sha + '.' });
          entry.review = { ...entry.review, state: 'queued' };
          return json(200, { ok: true, reviewId: entry.review.id, headSha: entry.review.target.headSha });
        }
        if (sub === '/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ type: 'heartbeat', at: '2026-11-30T10:00:01.000Z' }) + '\n\n');
          // A review that waits for a person does not move by itself.
          const waiting = entry.review.state === 'pending_approval' || entry.review.state === 'awaiting_human_auth';
          for (const next of waiting ? [] : state.plan.then) {
            entry.review = { ...entry.review, state: next };
            if (next === 'running')
              res.write(
                'data: ' +
                  JSON.stringify({ type: 'stage', reviewId: entry.review.id, stage: 'execute_preview', status: 'running', attempt: 1, at: '2026-11-30T10:00:02.000Z', errorCode: null }) +
                  '\n\n',
              );
            res.write('data: ' + JSON.stringify({ type: 'review', review: entry.review }) + '\n\n');
          }
          return void res.end();
        }
      }
      return fail(404, 'not_found', 'No such route: ' + p);
    })().catch(() => {
      res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return Object.assign(state, { url, close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) });
}
