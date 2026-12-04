import { reviewEvents, ReviewEventHub, startReviewResponse, type ApiHost, type CoordinatorFacade, type Identity, type ModelCalls, type ScopeUsage } from '@yomorai/api';
import { iso, randomIds, type BlobStore, type Clock, type GitHubPort, type MetadataStore, type PullRequestSnapshot } from '@yomorai/core';
import {
  deploymentKeyPolicy,
  hostedConfigIssues,
  YomoraiError,
  permissionAtLeast,
  type ConfigIssue,
  type Permission,
  type PullRequestInfo,
  type RepositoryDetail,
  type Review,
  type TestExportRequest,
  type TestExportResponse,
} from '@yomorai/schemas';
import { describeTraceLimits, exporterFromEnv, traceLimitsFromEnv, type Logger } from '@yomorai/telemetry';
import { exportCandidates } from '@yomorai/testgen';
import { CREDENTIALS_NOT_SET } from './app-credentials.ts';
import { createSuggestionCache, dashboardUrlOf, markRerun, publishReviewCheck, publishStatusComment } from './checks.ts';
import { effectiveConfig, installationKey, setupFrom } from './repo-config.ts';
import { planOf } from './plan.ts';
import type { Sessions } from './session.ts';
import { handleWebhook, type RepoAgentPort } from './webhook.ts';

/**
 * The `ApiHost` of the Cloudflare deployment. It is written against ports
 * (the agent, the ledger, GitHub, the stores), so the Worker entry point
 * only has to turn bindings into those ports.
 */

export interface WorkerHostParts {
  store: MetadataStore;
  blobs: BlobStore;
  clock: Clock;
  logger: Logger;
  sessions: Sessions;
  /** String settings and secrets of the deployment. */
  settings: Record<string, string | undefined>;
  agent(repository: string): RepoAgentPort;
  ledgerUsage(installationId: string, scopes: string[]): Promise<Record<string, ScopeUsage | null>>;
  /** A GitHub client acting as the App installation; null when the App is not configured. */
  githubFor(installationId: string): Promise<GitHubPort | null>;
  /** Which bindings exist. */
  has: { browser: boolean; ai: boolean; performance: boolean };
  /** GH-007: `DASHBOARD_URL`, or the origin this host serves (index.ts builds one host per origin). */
  dashboardUrl: string | null;
  upgradeEvents?: (request: Request, review: Review) => Promise<Response>;
  /** DASH-014: model tests from the dashboard, with the deployment's keys and the installation's ledger. */
  modelCalls?: ModelCalls;
  /** Longest time a permission answer from GitHub may be reused. At most 60 s; default 30 s. */
  permissionCacheMs?: number;
  eventPollMs?: number;
}

/**
 * GH-007: one host per environment and request origin. A deployment reachable at its workers.dev hostname and
 * a custom domain links each request's checks and comments to the origin it was reached at, unless
 * `DASHBOARD_URL` (`configured`) is set. `build` turns the environment into the host's other parts.
 */
export function hostsByOrigin<E extends object>(
  build: (env: E) => Omit<WorkerHostParts, 'dashboardUrl'>,
  configured: (env: E) => string | undefined,
): (env: E, origin: string) => { host: ApiHost; parts: WorkerHostParts } {
  const hosts = new WeakMap<E, Map<string, { host: ApiHost; parts: WorkerHostParts }>>();
  return (env, origin) => {
    let byOrigin = hosts.get(env);
    if (!byOrigin) hosts.set(env, (byOrigin = new Map()));
    let entry = byOrigin.get(origin);
    if (!entry) {
      const parts: WorkerHostParts = { ...build(env), dashboardUrl: dashboardUrlOf(configured(env), origin) };
      // A Worker has a handful of origins; the bound only guards against a route pattern that matches many hosts.
      if (byOrigin.size >= 8) byOrigin.clear();
      byOrigin.set(origin, (entry = { host: createWorkerHost(parts), parts }));
    }
    return entry;
  };
}

interface Cached<T> {
  at: number;
  value: T;
}

export function createWorkerHost(p: WorkerHostParts): ApiHost {
  const { store, clock } = p;
  const permissionTtl = Math.min(p.permissionCacheMs ?? 30_000, 60_000);
  // DEPLOYOPS-011: suggestions for unconfigured repositories, kept as long as this host lives.
  const suggestions = createSuggestionCache(() => clock.now());
  const cache = new Map<string, Cached<unknown>>();
  async function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && clock.now() - hit.at < ttl) return hit.value as T;
    const value = await load();
    if (cache.size > 2000) cache.clear();
    cache.set(key, { at: clock.now(), value });
    return value;
  }

  const installationOf = (repository: string): Promise<string | null> => store.getState(installationKey(repository));
  async function githubOf(repository: string): Promise<GitHubPort | null> {
    const installation = await installationOf(repository);
    return installation ? await p.githubFor(installation) : null;
  }

  /** Give the agent the configuration in force before it decides anything. */
  async function ensure(repository: string): Promise<{ agent: RepoAgentPort; github: GitHubPort | null; configIssues: ConfigIssue[] }> {
    const agent = p.agent(repository);
    const installation = await installationOf(repository);
    const github = installation ? await p.githubFor(installation) : null;
    let configIssues: ConfigIssue[] = [];
    if (github) {
      configIssues = await cached('setup:' + repository, 30_000, async () => {
        const effective = await effectiveConfig(github, store, repository);
        if (effective) await agent.configure(setupFrom(repository, effective, installation));
        // DEPLOY-008: a configuration this deployment cannot run starts no review, whoever asks.
        return effective ? hostedConfigIssues(effective.config) : [];
      });
    }
    return { agent, github, configIssues };
  }

  async function showCheck(github: GitHubPort | null, agent: RepoAgentPort, reviewId: string, opts: { comment?: boolean } = {}): Promise<void> {
    if (!github) return;
    try {
      const review = await agent.getReview(reviewId);
      if (review) await publishReviewCheck(github, review, { dashboardUrl: p.dashboardUrl, store });
      // GH-006: the consolidated comment follows an approval from the dashboard too.
      if (review && opts.comment) await publishStatusComment(github, review, { dashboardUrl: p.dashboardUrl });
    } catch (error) {
      p.logger.warn('check_run_not_published', { reviewId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  function coordinator(repository: string): CoordinatorFacade {
    const agent = p.agent(repository);
    return {
      getReview: (id) => agent.getReview(id),
      listReviews: (pr) => agent.listReviews(pr),
      currentReview: (pr) => agent.currentReview(pr),
      getPr: (pr) => agent.getPr(pr),
      minApproverPermission: () => agent.minApproverPermission(),
      requestReview: async (input) => (await ensure(repository)).agent.requestReview(input),
      resumeFromHumanAuth: (id, actor) => agent.resumeFromHumanAuth(id, actor),
      ...(agent.retitle ? { retitle: (pr: number, title: string) => agent.retitle!(pr, title) } : {}),
      async approve(input) {
        const e = await ensure(repository);
        const result = await e.agent.approve(input);
        if (result.ok) {
          // The same path as a comment or a check-run button: approval, then the start that validates it again (AUTHZ-007).
          const started = await e.agent.startExecution(result.reviewId, { dashboardUrl: p.dashboardUrl });
          if (!started.ok) p.logger.warn('execution_not_started', { reviewId: result.reviewId, reason: started.reason });
          await showCheck(e.github, e.agent, result.reviewId, { comment: true });
        }
        return result;
      },
      async revoke(input) {
        const e = await ensure(repository);
        const result = await e.agent.revoke(input);
        if (result.ok) await showCheck(e.github, e.agent, input.reviewId);
        return result;
      },
      async cancel(input) {
        const e = await ensure(repository);
        const result = await e.agent.cancel(input);
        if (result.ok) await showCheck(e.github, e.agent, input.reviewId);
        return result;
      },
    };
  }

  /* ----------------------------------------------------- live events */

  const hub = new ReviewEventHub();
  const seen = new Map<string, Review>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  // The agent lives in another object; a stream held by this isolate follows the review through the database mirror.
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const watched = hub.watched();
      if (watched.length === 0 && timer) {
        clearInterval(timer);
        timer = null;
        seen.clear();
      }
      for (const id of watched) {
        const next = await store.getReview(id);
        if (!next) continue;
        for (const event of reviewEvents(seen.get(id) ?? null, next, iso(clock.now()))) hub.publish(id, event);
        seen.set(id, next);
      }
    } catch (error) {
      p.logger.warn('event_poll_failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      polling = false;
    }
  };

  /* ---------------------------------------------------- integrations */

  async function integrations(repository: string): Promise<RepositoryDetail['integrations']> {
    const s = p.settings;
    const config = (await store.getConfig(repository))?.config ?? null;
    const installation = await installationOf(repository);
    const appReady = Boolean(s.GITHUB_APP_ID && s.GITHUB_APP_PRIVATE_KEY && s.GITHUB_WEBHOOK_SECRET);
    const model = (role: 'visual' | 'reasoning') => {
      const m = config?.models[role];
      if (!m) return { available: false, detail: 'No ' + role + ' model is configured for this repository.' };
      const key = m.apiKeySecret ?? (m.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : m.provider === 'workers-ai' ? 'CLOUDFLARE_API_TOKEN' : 'MODEL_API_KEY');
      if (s[key] || (m.provider === 'workers-ai' && p.has.ai)) return { available: true, detail: m.provider + ' ' + m.model + ' (configured; availability is verified when a review runs)' };
      return { available: false, detail: 'Secret ' + key + ' is not set for the ' + m.provider + ' model ' + m.model + '.' };
    };
    return [
      {
        name: 'github',
        available: appReady && installation !== null,
        detail: !appReady
          ? CREDENTIALS_NOT_SET
          : installation === null
            ? 'No webhook from this repository has been received yet, so its installation is unknown.'
            : 'GitHub App installation ' + installation + '.',
      },
      { name: 'browser', available: p.has.browser, detail: p.has.browser ? 'Cloudflare Browser Run.' : 'The Browser Run binding is missing.' },
      {
        name: 'performance',
        available: p.has.performance,
        detail: p.has.performance ? 'Performance runner configured.' : 'No performance runner is configured (container binding or PERF_RUNNER_URL, and PERF_RUNNER_TOKEN).',
      },
      { name: 'visual_model', ...model('visual') },
      { name: 'reasoning_model', ...model('reasoning') },
      { name: 'tracing', ...tracingCapability(s) },
    ];
  }

  async function exportTests(repository: string, request: TestExportRequest, identity: Identity): Promise<TestExportResponse> {
    const candidates = [];
    for (const id of request.candidateIds) {
      const candidate = await store.getTestCandidate(id);
      if (!candidate) throw new YomoraiError('not_found', 'Unknown test candidate: ' + id + '.');
      candidates.push(candidate);
    }
    const github = await githubOf(repository);
    const result = await exportCandidates({
      candidates,
      mode: request.mode,
      directory: request.directory,
      repository,
      actor: identity.login,
      ...(github ? { github } : {}),
      ...(request.branch ? { branch: request.branch } : {}),
    });
    if (result.pullRequest) for (const c of result.candidates) await store.updateTestCandidate(c.id, { state: c.state, decidedBy: c.decidedBy, decidedAt: c.decidedAt });
    if (result.audit) await store.appendAudit(result.audit);
    return {
      mode: result.mode,
      files: result.files,
      patch: result.patch,
      candidates: result.candidates,
      pullRequest: result.pullRequest ? { number: result.pullRequest.number, url: result.pullRequest.url, branch: result.pullRequest.branch } : null,
    };
  }

  return {
    // DEPLOY-008: the Worker discovers previews itself; configurations it could never verify are refused.
    hosted: true,
    // MODEL-015, DASH-013: the plan whose defaults apply to a repository that configures no models.
    modelPlan: () => planOf(p.settings),
    modelKeyPolicy: () => deploymentKeyPolicy(p.settings),
    ...(p.modelCalls ? { modelCalls: p.modelCalls } : {}),
    store,
    blobs: p.blobs,
    clock,
    ids: randomIds,
    logger: p.logger,
    authenticate: (request) => p.sessions.authenticate(request),

    // DASH-001: GitHub is asked for the caller's permission; an answer is reused for at most `permissionTtl`.
    async permissionFor(identity, repository): Promise<Permission> {
      const github = await githubOf(repository);
      if (!github) return 'none';
      return cached('permission:' + identity.login.toLowerCase() + ':' + repository.toLowerCase(), permissionTtl, () => github.getPermission(repository, identity.login));
    },

    async repositories() {
      // Filled per request by `requestScoped`; without a request there is nothing to list.
      return [];
    },

    coordinator,

    async startReview(repository, request, identity) {
      if (request.productionUrl || request.previewUrl || request.categories || request.routes || request.viewports) {
        throw new YomoraiError('invalid_input', 'This deployment discovers deployments and scope from the repository configuration; only prNumber is accepted.');
      }
      const { agent, github, configIssues } = await ensure(repository);
      if (!github) throw new YomoraiError('provider_unavailable', 'The GitHub App installation of ' + repository + ' is not known yet.', { retryable: true });
      const pr = await github.getPullRequest(repository, request.prNumber);
      if (!pr.open) throw new YomoraiError('stale_review', 'Pull request #' + request.prNumber + ' is closed.');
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
        seq: pr.updatedAtMs,
      };
      if (configIssues.length > 0) {
        throw new YomoraiError('invalid_config', 'The configuration on the default branch cannot be run by this deployment: ' + configIssues.map((i) => i.path + ': ' + i.message).join('; '));
      }
      // The API has already checked the caller for write access. AUTHZ-010: a token's reach comes from its scopes, as
      // the API maps them. Only a token with the `approve` scope approves by asking, with the permission that scope
      // stands for (the approver minimum); a token with `review` alone requests, and the review waits.
      const token = identity.via === 'token';
      const approveScope = token && (identity.tokenScopes ?? []).includes('approve');
      const permission: Permission = !token ? await github.getPermission(repository, identity.login) : approveScope ? await agent.minApproverPermission() : 'write';
      if (!permissionAtLeast(permission, 'write')) throw new YomoraiError('not_authorized', 'Requesting a review needs write permission.');
      // LIFE-019: a finished review of the head is re-run.
      const requested = await agent.requestReview({
        pr: snapshot,
        actor: identity.login,
        permission,
        trigger: 'api',
        ...(token && !approveScope ? {} : { approve: { channel: token ? 'api' : 'dashboard', required: false } }),
      });
      if (!requested.ok) {
        const refused = requested.reason === 'insufficient_permission' || requested.reason === 'forks_not_allowed';
        throw new YomoraiError(refused ? 'not_authorized' : 'stale_review', requested.message ?? 'The review could not be requested (' + requested.reason + ').', {
          details: { reason: requested.reason },
        });
      }
      if (requested.approved) {
        // The same path as every approval: the start validates it again (AUTHZ-007).
        const started = await agent.startExecution(requested.reviewId, { dashboardUrl: p.dashboardUrl });
        if (!started.ok) p.logger.warn('execution_not_started', { reviewId: requested.reviewId, reason: started.reason });
      }
      // GH-001, GH-006: the check and the consolidated comment show the new or approved review at once.
      if (requested.created || requested.approved) await showCheck(github, agent, requested.reviewId, { comment: true });
      // LIFE-019: the finished review's check says it was re-run, so two checks on one commit are not confusing.
      if (requested.rerunOf) await markRerun(github, store, agent, requested.rerunOf, requested.reviewId, p.dashboardUrl, p.logger);
      const review = await agent.getReview(requested.reviewId);
      return startReviewResponse(requested, snapshot.headSha, review?.state ?? 'pending_approval');
    },

    async ledgerUsage(scopes) {
      const empty = Object.fromEntries(scopes.map((s) => [s, null]));
      let installation = scopes.map((s) => /^installation:([^:]+):/.exec(s)?.[1]).find(Boolean) ?? null;
      if (!installation) {
        const repository = scopes.map((s) => /^repo:(.+):\d{4}-\d{2}$/.exec(s)?.[1]).find(Boolean);
        installation = repository ? await installationOf(repository) : null;
      }
      if (!installation || installation === 'unknown') return empty;
      return { ...empty, ...(await p.ledgerUsage(installation, scopes)) };
    },

    installationId: async (repository) => (await installationOf(repository)) ?? 'unknown',

    subscribe(reviewId, listener) {
      const unsubscribe = hub.subscribe(reviewId, listener);
      timer ??= setInterval(() => void poll(), p.eventPollMs ?? 2000);
      return () => {
        unsubscribe();
        if (!hub.watched().includes(reviewId)) seen.delete(reviewId);
      };
    },

    integrations,

    async repositoryInfo(repository) {
      const github = await githubOf(repository);
      if (!github) return { isOrgRepo: false, defaultBranch: null };
      const info = await cached('repo:' + repository, 60_000, () => github.getRepository(repository));
      return { isOrgRepo: info.isOrgRepo, defaultBranch: info.defaultBranch };
    },

    loadConfig: (repository) => store.getConfig(repository),

    async saveConfig(repository, loaded, author, audit) {
      await store.saveConfig(repository, loaded.version, loaded.config, author, audit);
      cache.delete('setup:' + repository);
      // Applies now; a configuration file on the default branch, if there is one, takes over at the next event.
      const installation = await installationOf(repository);
      const info = await this.repositoryInfo(repository);
      await p
        .agent(repository)
        .configure({ repository, isOrgRepo: info.isOrgRepo, policy: { triggers: loaded.config.triggers, trust: loaded.config.trust }, configVersion: loaded.version, installationId: installation });
    },

    exportTests,

    profileKey: async () => (p.settings.YOMORAI_PROFILE_KEY ? { keyHex: p.settings.YOMORAI_PROFILE_KEY, keyVersion: p.settings.YOMORAI_PROFILE_KEY_VERSION ?? 'v1' } : null),

    async pullRequest(repository, prNumber): Promise<PullRequestInfo | null> {
      const github = await githubOf(repository);
      if (!github) return null;
      return cached('pr:' + repository + '#' + prNumber, 60_000, async () => {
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
      });
    },

    async handleWebhook(rawBody, headers, opts) {
      const secret = p.settings.GITHUB_WEBHOOK_SECRET ?? '';
      return handleWebhook(
        {
          ...(opts?.verified ? { verified: opts.verified } : {}),
          secret,
          store,
          clock,
          logger: p.logger,
          dashboardUrl: p.dashboardUrl,
          plan: planOf(p.settings),
          keyPolicy: deploymentKeyPolicy(p.settings),
          suggestions,
          agent: p.agent,
          startPrecapture: async (input) => {
            const agent = p.agent(input.repository);
            if (agent.startPrecapture) await agent.startPrecapture(input);
          },
          githubFor: async (installationId) => {
            const github = await p.githubFor(installationId);
            if (!github) throw new YomoraiError('invalid_config', CREDENTIALS_NOT_SET);
            return github;
          },
        },
        rawBody,
        headers,
      );
    },

    handleAuth: (request) => p.sessions.handle(request),
    ...(p.upgradeEvents ? { upgradeEvents: p.upgradeEvents } : {}),
  };
}

/**
 * Record the installation of each repository the signed-in user can reach, so a repository is usable from the
 * dashboard before its first webhook arrives: one read for all of them, one transaction for those that changed.
 */
async function rememberInstallations(store: Pick<MetadataStore, 'getStates' | 'putStates'>, repos: readonly { repository: string; installationId: string }[]): Promise<void> {
  const known = await store.getStates(repos.map((r) => installationKey(r.repository)));
  const changed = repos.filter((r) => known.get(installationKey(r.repository)) !== r.installationId).map((r) => [installationKey(r.repository), r.installationId] as const);
  await store.putStates(changed);
}

/**
 * The host the API is built on once per host entry (index.ts). The list of repositories comes from the
 * signed-in user's own access to the App's installations, which needs their session: the identity this host's
 * `authenticate` returns for a request is the one the API passes to `repositories`, so the request is found
 * through it, and the listing is made once per request. Installations learned this way are remembered, so a
 * repository is usable from the dashboard before its first webhook arrives.
 */
export function requestScoped(host: ApiHost, p: Pick<WorkerHostParts, 'sessions' | 'store' | 'logger'>): ApiHost {
  const requests = new WeakMap<Identity, { request: Request; listed: Promise<string[]> | null }>();
  return {
    ...host,
    async authenticate(request) {
      const identity = await host.authenticate(request);
      if (identity) requests.set(identity, { request, listed: null });
      return identity;
    },
    repositories: async (identity) => {
      const entry = requests.get(identity);
      // An identity this host did not authenticate (an API token) has no session to list repositories with.
      if (!entry) return [];
      return (entry.listed ??= listRepositories(p, entry.request));
    },
  };
}

async function listRepositories(p: Pick<WorkerHostParts, 'sessions' | 'store' | 'logger'>, request: Request): Promise<string[]> {
  try {
    const repos = await p.sessions.repositories(request);
    await rememberInstallations(p.store, repos);
    return repos.map((r) => r.repository);
  } catch (error) {
    p.logger.warn('repository_listing_failed', { error: error instanceof Error ? error.name : 'error' });
    return [];
  }
}

/** LIFE-016, LIFE-017, LIFE-018: whether traces leave, with the effective sample rate and content level. */
export function tracingCapability(s: Record<string, string | undefined>): { available: boolean; detail: string } {
  const limits = traceLimitsFromEnv(s);
  const problems = limits.problems.length ? ' ' + limits.problems.join('; ') + '.' : '';
  if (exporterFromEnv(s)) return { available: true, detail: 'Trace export is configured (' + describeTraceLimits(limits) + ').' + problems };
  if (limits.content === 'none') return { available: false, detail: 'Trace export is off: YOMORAI_TRACE_CONTENT is none.' + problems };
  return { available: false, detail: 'No trace destination is configured.' + problems };
}
