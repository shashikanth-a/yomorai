import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFile, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { userInfo } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { serve } from '@hono/node-server';
import { providerForRole } from '@yomorai/ai';
import { createApi, reviewEvents, ReviewEventHub, startReviewResponse, type ApiHost, type ApiOptions, type CoordinatorFacade, type Identity, type ModelCalls } from '@yomorai/api';
import type { ModelProvider } from '@yomorai/core';
import { iso, type PullRequestSnapshot } from '@yomorai/core';
import {
  TERMINAL_STATES,
  YomoraiError,
  type Deployment,
  type PullRequestInfo,
  type RepoConfig,
  type Review,
  type StartReviewRequest,
  type StartReviewResponse,
  type TestExportRequest,
  type TestExportResponse,
} from '@yomorai/schemas';
import { exportCandidates } from '@yomorai/testgen';
import { readLocalSources, type LocalEngine } from './local.ts';

/**
 * The HTTP API on this machine, over a `LocalEngine` (`yomorai serve`). It
 * serves one repository to one person: every API request must carry the
 * server's token, and whoever holds it acts as the local user with `admin`
 * permission. The server listens on the loopback interface unless told
 * otherwise.
 */

export interface LocalServerOptions {
  engine: LocalEngine;
  /** Default 4319; pass 0 for any free port. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** Bearer token required on every API request; generated when omitted. */
  token?: string;
  /** Directory of the built dashboard, served with a single-page-app fallback. */
  staticDir?: string;
  /** Where pull-request data comes from when the engine has no GitHub client. */
  resolvePullRequest?: (prNumber: number) => Promise<PullRequestInfo | null>;
  /** Name recorded for the local user. Defaults to `local:<os user>`. */
  actor?: string;
  api?: ApiOptions;
  /** How often the coordinator is polled for changes while someone is listening. Default 250 ms. */
  pollMs?: number;
  /**
   * CLI-010: repositories whose reviews this data directory holds from before local reviews were named after
   * the repository (`local/review`). Those that have stored reviews are listed beside the served repository,
   * read-only: their reviews stay readable, nothing new runs under them.
   */
  readOnlyRepositories?: string[];
  /** MODEL-015, DASH-013: the plan whose default models apply to a repository that configures none. Default: none. */
  plan?: 'free' | 'paid' | null;
  /**
   * DASH-014: how a model test reaches a model. Default: the provider for the reference with the engine's secrets
   * (the environment of `yomorai serve`) and `CLOUDFLARE_ACCOUNT_ID` for Workers AI.
   */
  modelProvider?: ModelCalls['provider'];
  /**
   * DASH-014: whether a model test may call an endpoint on a private, loopback or link-local address (a model
   * served on this machine or its network). Default: only while the server listens on loopback, so no one but
   * this machine's user can make it call such an address.
   */
  privateModelEndpoints?: boolean;
}

export interface LocalServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

const COOKIE = 'yomorai_local';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const cookieOf = (request: Request, name: string): string | null => {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
};

function staticUrl(config: RepoConfig, environment: 'production' | 'preview'): string | null {
  for (const source of config.environments[environment].discovery) if (source.type === 'static') return source.url;
  return null;
}

export async function startLocalServer(o: LocalServerOptions): Promise<LocalServer> {
  const { engine } = o;
  const hostname = o.host ?? '127.0.0.1';
  const token = o.token ?? randomBytes(24).toString('hex');
  const repository = engine.coordinator.snapshot().repository;
  const actor = o.actor ?? 'local:' + (userInfo().username || 'user');
  const { clock } = engine.deps;
  const hub = new ReviewEventHub();
  const running = new Map<string, Promise<void>>();

  /* ------------------------------------------------- live review events */

  const seen = new Map<string, Review>();
  let poller: ReturnType<typeof setInterval> | null = null;
  const poll = () => {
    const watched = hub.watched();
    if (watched.length === 0) {
      if (poller) clearInterval(poller);
      poller = null;
      seen.clear();
      return;
    }
    for (const id of watched) {
      const next = engine.coordinator.getReview(id);
      if (!next) continue;
      for (const event of reviewEvents(seen.get(id) ?? null, next, iso(clock.now()))) hub.publish(id, event);
      seen.set(id, next);
    }
  };

  /* -------------------------------------------------------- coordinator */

  const facade: CoordinatorFacade = {
    getReview: async (id) => engine.coordinator.getReview(id),
    listReviews: async (prNumber) => engine.coordinator.listReviews(prNumber),
    currentReview: async (prNumber) => engine.coordinator.currentReview(prNumber),
    getPr: async (prNumber) => engine.coordinator.getPr(prNumber),
    minApproverPermission: async () => engine.coordinator.minApproverPermission(),
    approve: async (input) => engine.coordinator.approve(input),
    revoke: async (input) => engine.coordinator.revoke(input),
    cancel: async (input) => engine.coordinator.cancel(input),
    requestReview: async (input) => engine.coordinator.requestReview(input),
    resumeFromHumanAuth: async (id, who) => engine.coordinator.resumeFromHumanAuth(id, who),
    retitle: async (pr, title) => void engine.coordinator.backfillTitle(pr, title),
  };
  const only = (name: string): void => {
    if (name !== repository) throw new YomoraiError('not_found', 'This server serves ' + repository + ' only.');
  };

  // CLI-010: earlier repositories with stored reviews, served read-only from the store.
  const archived: string[] = [];
  for (const name of o.readOnlyRepositories ?? []) {
    if (name !== repository && !archived.includes(name) && (await engine.store.listReviews({ repository: name, limit: 1 })).items.length > 0) archived.push(name);
  }
  const readOnly = (name: string): CoordinatorFacade => {
    const refused = { ok: false as const, reason: 'read_only' };
    return {
      getReview: async (id) => {
        const review = await engine.store.getReview(id);
        return review && review.target.repository === name ? review : null;
      },
      listReviews: async (prNumber) => (await engine.store.listReviews({ repository: name, ...(prNumber === undefined ? {} : { prNumber }), limit: 100 })).items,
      currentReview: async () => null,
      getPr: async () => null,
      minApproverPermission: async () => 'admin',
      approve: async () => ({ ok: false, reason: 'insufficient_permission', message: name + ' is kept read-only on this server.' }),
      revoke: async () => refused,
      cancel: async () => refused,
      requestReview: async () => refused,
      resumeFromHumanAuth: async () => refused,
    };
  };

  async function pullRequestFor(prNumber: number): Promise<PullRequestInfo | null> {
    if (o.resolvePullRequest) return o.resolvePullRequest(prNumber);
    const github = engine.deps.github;
    if (github) {
      const pr = await github.getPullRequest(repository, prNumber);
      return {
        repository,
        number: pr.number,
        title: pr.title,
        body: pr.body,
        labels: pr.labels,
        author: pr.author,
        baseRef: pr.baseRef,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        isFork: pr.isFork,
        isDraft: pr.isDraft,
        files: await github.listChangedFiles(repository, prNumber),
      };
    }
    // A pull request this engine has reviewed before: its commits are known, its text is not.
    const known = engine.coordinator.getPr(prNumber);
    if (!known) return null;
    return {
      repository,
      number: prNumber,
      title: '',
      body: '',
      labels: known.labels,
      author: known.author,
      baseRef: known.baseRef,
      baseSha: known.baseSha,
      headSha: known.headSha,
      isFork: known.isFork,
      isDraft: known.isDraft,
      files: [],
    };
  }

  async function startReview(name: string, request: StartReviewRequest): Promise<StartReviewResponse> {
    only(name);
    const pr = await pullRequestFor(request.prNumber);
    if (!pr) {
      throw new YomoraiError(
        'invalid_input',
        'This server has no data for pull request #' + request.prNumber + '. Start it with a source of pull request data, or run the review once from the command line.',
      );
    }
    const config = (await engine.store.getConfig(repository))?.config;
    const productionUrl = request.productionUrl ?? (config ? staticUrl(config, 'production') : null);
    const previewUrl = request.previewUrl ?? (config ? staticUrl(config, 'preview') : null);
    if (!productionUrl || !previewUrl) {
      throw new YomoraiError('invalid_input', 'A local review needs the production and preview URLs: send productionUrl and previewUrl, or configure static discovery for both environments.');
    }
    const deployment = (environment: 'production' | 'preview', url: string): Deployment => ({
      environment,
      url,
      provider: 'static',
      deploymentId: 'local-' + environment,
      sha: environment === 'preview' ? pr.headSha : null,
      source: 'api:start_review',
      readyAt: null,
    });
    const snapshot: PullRequestSnapshot = {
      number: pr.number,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      baseRef: pr.baseRef,
      author: pr.author,
      ...(pr.title ? { title: pr.title } : {}),
      isFork: pr.isFork,
      isDraft: pr.isDraft,
      labels: pr.labels,
      seq: clock.now(),
    };
    const requested = engine.coordinator.requestReview({ pr: snapshot, actor, permission: 'admin', trigger: 'api' });
    if (!requested.ok) throw new YomoraiError('stale_review', 'The review could not be created: ' + requested.reason + '.');
    const reviewId = requested.reviewId;
    const state = engine.coordinator.getReview(reviewId)!.state;
    if (!TERMINAL_STATES.includes(state) && !running.has(reviewId)) {
      const only_ = {
        ...(request.categories ? { categories: request.categories } : {}),
        ...(request.routes ? { routes: request.routes } : {}),
        ...(request.viewports ? { viewports: request.viewports } : {}),
      };
      // The review runs in the background; progress reaches clients through the events stream.
      const run = engine
        .review({ pr, deployments: { production: deployment('production', productionUrl), preview: deployment('preview', previewUrl) }, ...(Object.keys(only_).length ? { only: only_ } : {}) })
        .then(
          () => {},
          (error: unknown) => engine.deps.logger.error('local_review_failed', { reviewId, error: error instanceof Error ? error.message : String(error) }),
        )
        .finally(() => {
          running.delete(reviewId);
          poll();
        });
      running.set(reviewId, run);
    }
    return startReviewResponse(requested, pr.headSha, engine.coordinator.getReview(reviewId)!.state);
  }

  /** Files and patches come straight from the approved candidates; a pull request needs the engine's GitHub client. */
  async function exportTests(name: string, request: TestExportRequest, identity: Identity): Promise<TestExportResponse> {
    only(name);
    const candidates = [];
    for (const id of request.candidateIds) {
      const candidate = await engine.store.getTestCandidate(id);
      if (!candidate) throw new YomoraiError('not_found', 'Unknown test candidate: ' + id + '.');
      candidates.push(candidate);
    }
    const result = await exportCandidates({
      candidates,
      mode: request.mode,
      directory: request.directory,
      repository,
      actor: identity.login,
      ...(engine.deps.github ? { github: engine.deps.github } : {}),
      ...(request.branch ? { branch: request.branch } : {}),
    });
    if (result.pullRequest) {
      for (const c of result.candidates) await engine.store.updateTestCandidate(c.id, { state: c.state, decidedBy: c.decidedBy, decidedAt: c.decidedAt });
    }
    if (result.audit) await engine.store.appendAudit(result.audit);
    return {
      mode: result.mode,
      files: result.files,
      patch: result.patch,
      pullRequest: result.pullRequest ? { number: result.pullRequest.number, url: result.pullRequest.url, branch: result.pullRequest.branch } : null,
      candidates: result.candidates,
    };
  }

  const host: ApiHost = {
    store: engine.store,
    blobs: engine.deps.blobs,
    clock,
    ids: engine.deps.ids,
    logger: engine.deps.logger,
    async authenticate(request) {
      const header = request.headers.get('authorization') ?? '';
      const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : cookieOf(request, COOKIE);
      return presented && same(presented, token) ? { login: actor, avatarUrl: null, via: 'local' } : null;
    },
    permissionFor: async (_identity, name) => (name === repository ? 'admin' : archived.includes(name) ? 'read' : 'none'),
    repositories: async () => [repository, ...archived],
    coordinator: (name) => {
      if (archived.includes(name)) return readOnly(name);
      only(name);
      return facade;
    },
    startReview: (name, request) => startReview(name, request),
    ledgerUsage: async (scopes) => Object.fromEntries(scopes.map((s) => [s, engine.ledger.usage(s)])),
    installationId: async () => engine.deps.installationId,
    subscribe(reviewId, listener) {
      const current = engine.coordinator.getReview(reviewId);
      if (current && !seen.has(reviewId)) seen.set(reviewId, current);
      const unsubscribe = hub.subscribe(reviewId, listener);
      poller ??= setInterval(poll, o.pollMs ?? 250);
      return () => {
        unsubscribe();
        if (!hub.watched().includes(reviewId)) seen.delete(reviewId);
      };
    },
    integrations: async () => {
      const d = engine.deps;
      const model = (m: typeof d.models.visual, role: string) => (m ? { available: true, detail: m.provider + ' ' + m.model } : { available: false, detail: 'No ' + role + ' model is configured.' });
      return [
        {
          name: 'github',
          ...(d.github ? { available: true, detail: 'GitHub client configured.' } : { available: false, detail: 'The local server has no GitHub App; results are not published to pull requests.' }),
        },
        { name: 'browser', available: true, detail: d.browser.name },
        { name: 'performance', ...(d.performance ? { available: true, detail: d.performance.name } : { available: false, detail: 'No performance runner is configured.' }) },
        { name: 'visual_model', ...model(d.models.visual, 'visual') },
        { name: 'reasoning_model', ...model(d.models.reasoning, 'reasoning') },
        { name: 'tracing', ...(d.tracer?.enabled ? { available: true, detail: 'Trace export is configured.' } : { available: false, detail: 'No trace destination is configured.' }) },
      ];
    },
    repositoryInfo: async () => ({ isOrgRepo: engine.coordinator.snapshot().isOrgRepo, defaultBranch: null }),
    loadConfig: (name) => (name === repository || archived.includes(name) ? engine.store.getConfig(name) : Promise.resolve(null)),
    async saveConfig(name, loaded, author, audit) {
      only(name);
      await engine.store.saveConfig(repository, loaded.version, loaded.config, author, audit);
      engine.coordinator.setPolicy({ triggers: loaded.config.triggers, trust: loaded.config.trust }, loaded.version);
    },
    exportTests,
    profileKey: async () => {
      const keyHex = await engine.deps.secrets.get('YOMORAI_PROFILE_KEY');
      return keyHex ? { keyHex, keyVersion: (await engine.deps.secrets.get('YOMORAI_PROFILE_KEY_VERSION')) ?? 'v1' } : null;
    },
    pullRequest: (name, prNumber) => (name === repository ? pullRequestFor(prNumber) : Promise.resolve(null)),
    reviewSources: (reviews) =>
      readLocalSources(
        engine.store,
        reviews.map((r) => r.id),
      ),
  };

  // DASH-014: model tests from the dashboard, with this machine's keys and the engine's ledger.
  const secrets = engine.deps.secrets;
  const defaultProvider: ModelCalls['provider'] = async (ref, gateway): Promise<ModelProvider> => {
    const accountId = await secrets.get('CLOUDFLARE_ACCOUNT_ID');
    return providerForRole(ref, { secrets, fetch: engine.deps.fetch, ...(accountId ? { cloudflareAccountId: accountId } : {}), ...(gateway ? { gateway } : {}) });
  };
  host.modelPlan = () => o.plan ?? null;
  const loopback = hostname === 'localhost' || hostname === '::1' || /^127\./.test(hostname);
  host.modelCalls = {
    provider: o.modelProvider ?? defaultProvider,
    privateEndpoints: o.privateModelEndpoints ?? loopback,
    resolveHost: async (name) => (await lookup(name, { all: true })).map((a) => a.address),
    reserve: async (_installation, input) => engine.ledger.reserve(input),
    settle: async (_installation, opId, usd) => void engine.ledger.settle(opId, usd),
  };

  const api = createApi(host, o.api);
  const root = o.staticDir ? resolve(o.staticDir) : null;

  async function fileResponse(path: string): Promise<Response | null> {
    try {
      if (!(await stat(path)).isFile()) return null;
      const immutable = /[.-][0-9a-f]{8,}\./i.test(path);
      return new Response(new Uint8Array(await readFile(path)), {
        headers: {
          'content-type': MIME[extname(path).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
        },
      });
    } catch {
      return null;
    }
  }

  async function serveStatic(request: Request, url: URL): Promise<Response | null> {
    if (!root || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
    // Opening the printed link (`/?token=…`) stores the token in a cookie for the dashboard, then drops it from the address bar.
    const presented = url.searchParams.get('token');
    if (presented !== null) {
      if (!same(presented, token)) return new Response('Invalid token.', { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      return new Response(null, { status: 302, headers: { location: url.pathname, 'set-cookie': COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict', 'cache-control': 'no-store' } });
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    const target = normalize(join(root, pathname));
    if (target !== root && !target.startsWith(root + sep)) return null;
    return (await fileResponse(target === root ? join(root, 'index.html') : target)) ?? (extname(pathname) === '' ? fileResponse(join(root, 'index.html')) : null);
  }

  const fetchHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const isApi = url.pathname === '/healthz' || /^\/(api|webhooks|auth)(\/|$)/.test(url.pathname);
    if (!isApi) {
      const response = await serveStatic(request, url);
      if (response) return response;
    }
    return api.fetch(request);
  };

  const server = serve({ fetch: fetchHandler, port: o.port ?? 4319, hostname });
  await new Promise<void>((done, fail) => {
    server.once('listening', () => done());
    server.once('error', fail);
  });
  const address = server.address() as AddressInfo;
  const shown = hostname.includes(':') ? '[' + hostname + ']' : hostname;

  return {
    url: 'http://' + shown + ':' + address.port,
    token,
    async close() {
      if (poller) clearInterval(poller);
      poller = null;
      await new Promise<void>((done) => {
        server.close(() => done());
        // Open event streams would keep the server from closing.
        (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
      await Promise.allSettled([...running.values()]);
    },
  };
}
