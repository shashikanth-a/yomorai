import { handleSelfTest, selfTestPage, selfTestRefusal } from './selftest.ts';
import { checkModel, DEFAULT_CHECK_MODELS } from './selftest-models.ts';
import { parseSelfTestRequest, selfTestReviewStatus, SelfTestError, startSelfTestReview, type SelfTestAgent } from './selftest-review.ts';
import { getAgentByName, routeAgentRequest } from 'agents';
import { createApi } from '@yomorai/api';
import { YomoraiError } from '@yomorai/schemas';
import { settingsOf, type Env } from './env.ts';
import { hostsByOrigin, requestScoped, type WorkerHostParts } from './host.ts';
import { BatchRunner } from './engine-ports.ts';
import { LedgerObject } from './ledger.ts';
import { PerfRunner } from './perf-container.ts';
import { runRetention } from './retention-run.ts';
import { d1Driver } from '@yomorai/adapters-cloudflare';
import { agentName, appEnvOf, appEnvOrBase, clock, forgetStoredApp, evidenceOf, githubOf, inputsOf, loggerOf, storeOf } from './platform.ts';
import { modelCallsOf } from './model-provider.ts';
import { handleSetup, isSetupPath, type SetupDeps } from './setup.ts';
import { COMMENT_IMAGE_PATH, commentImageKey, serveCommentImage } from './comment-images.ts';
import { appInSecrets, configurationFailure } from './app-credentials.ts';
import { RepoAgent } from './repo-agent.ts';
import { createSessions } from './session.ts';
import { pruneNotReviewedRecords } from './checks.ts';
import { pruneDeliveryRecords, type RepoAgentPort } from './webhook.ts';
import { ReviewWorkflow } from './workflow.ts';
import { locationHintOf, placedStub, placedWorkflow, placementCheck, probeHere, probeRunnerName, stubOptions, type AgentPlacement, type ProbeInstanceStatus, type ProbeReport } from './placement.ts';
import { PlacementProbeWorkflow, probeDepsOf, probeInstanceOptions } from './placement-probe.ts';

/**
 * The Worker: the HTTP API and webhook intake (`createApi` over a Cloudflare
 * `ApiHost`), the dashboard's static assets, and the nightly retention run.
 * The Durable Object and Workflow classes are exported for the runtime.
 */
export { BatchRunner, LedgerObject, PerfRunner, PlacementProbeWorkflow, RepoAgent, ReviewWorkflow };

type AgentStub = Awaited<ReturnType<typeof getAgentByName<Env, RepoAgent>>>;

/** The repository's agent as a port. Each call resolves the stub, which is cheap and never stale. */
function agentPort(env: Env, repository: string): RepoAgentPort {
  let stub: Promise<AgentStub> | null = null;
  // DEPLOYOPS-014: a repository's agent is created near D1 (the hint is ignored for an agent that exists).
  const agent = () => (stub ??= stubOptions(env).then((options) => getAgentByName<Env, RepoAgent>(env.REPO_AGENT, agentName(repository), options)));
  // RPC results arrive as plain data; the casts only undo the stub's wrapper types.
  const call = async <T>(fn: (a: AgentStub) => unknown): Promise<T> => (await fn(await agent())) as T;
  return {
    configure: (setup) => call((a) => a.configure(setup)),
    getReview: (id) => call((a) => a.getReview(id)),
    listReviews: (pr) => call((a) => a.listReviews(pr)),
    currentReview: (pr) => call((a) => a.currentReview(pr)),
    getPr: (pr) => call((a) => a.getPr(pr)),
    minApproverPermission: () => call((a) => a.minApproverPermission()),
    handlePullRequestEvent: (event) => call((a) => a.handlePullRequestEvent(event)),
    approve: (input) => call((a) => a.approve(input)),
    revoke: (input) => call((a) => a.revoke(input)),
    cancel: (input) => call((a) => a.cancelReview(input)),
    requestReview: (input) => call((a) => a.requestReview(input)),
    resumeFromHumanAuth: (id, actor) => call((a) => a.resumeFromHumanAuth(id, actor)),
    retitle: (pr, title) => call((a) => a.retitle(pr, title)),
    startExecution: (id, options) => call((a) => a.startExecution(id, options)),
  };
}

/** The repository agent as the operator self-test uses it (selftest-review.ts). */
function selfTestAgent(env: Env, repository: string): SelfTestAgent {
  const agent = async () => getAgentByName<Env, RepoAgent>(env.REPO_AGENT, agentName(repository), await stubOptions(env));
  const call = async <T>(fn: (a: AgentStub) => unknown): Promise<T> => (await fn(await agent())) as T;
  return {
    configure: (setup) => call((a) => a.configure(setup)),
    requestReview: (input) => call((a) => a.requestReview(input)),
    approve: (input) => call((a) => a.approve(input)),
    getReview: (id) => call((a) => a.getReview(id)),
    startExecution: (id, options) => call((a) => a.startExecution(id, options)),
  };
}

/**
 * The operator self-test review and model check (selftest-review.ts, selftest-models.ts), behind
 * SELFTEST_TOKEN like /healthz/deep:
 *   POST /healthz/review         start a review of two origins with a supplied pull request
 *   GET  /healthz/review/<id>    its state, stage timings, findings and spend
 *   POST /healthz/models         live parameter check of the default Workers AI models
 */
async function handleSelfTestRoutes(request: Request, env: Env, path: string): Promise<Response> {
  // The token was checked by `fetch` before anything else (the one place).
  const fail = (status: number, message: string) => Response.json({ code: status === 404 ? 'not_found' : 'invalid_input', message, retryable: false }, { status });
  if (path === '/healthz/review' && request.method === 'POST') {
    const parsed = parseSelfTestRequest(await request.json().catch(() => null));
    if (!parsed.ok) return fail(400, parsed.message);
    try {
      const started = await startSelfTestReview({ agent: (repository) => selfTestAgent(env, repository), inputs: inputsOf(env), fetch: (input, init) => fetch(input, init), clock }, parsed.value);
      return Response.json(started, { status: 202 });
    } catch (error) {
      if (error instanceof SelfTestError) return fail(error.status, error.message);
      throw error;
    }
  }
  const id = /^\/healthz\/review\/([A-Za-z0-9_-]{1,80})$/.exec(path)?.[1];
  if (id && request.method === 'GET') {
    const status = await selfTestReviewStatus({ store: storeOf(env), agent: (repository) => selfTestAgent(env, repository) }, id);
    return status ? Response.json(status) : fail(404, 'No self-test review ' + id + '.');
  }
  if (path === '/healthz/models' && request.method === 'POST') {
    if (!env.AI) return fail(400, 'This deployment has no Workers AI binding.');
    const body = (await request.json().catch(() => ({}))) as { models?: unknown };
    const models = Array.isArray(body.models) && body.models.every((m) => typeof m === 'string' && m.startsWith('@cf/')) ? (body.models as string[]).slice(0, 8) : DEFAULT_CHECK_MODELS;
    const results = [];
    for (const model of models) results.push(await checkModel(env.AI, model));
    return Response.json({ checkedAt: new Date().toISOString(), results });
  }
  return fail(404, 'Unknown self-test route.');
}

/**
 * DEPLOYOPS-013: GET /healthz/placement[?repository=owner/name], behind SELFTEST_TOKEN like /healthz/deep. Where the
 * Worker, a Workflow step and each Durable Object class run, and their round trips to D1 and R2 (placement.ts).
 */
async function handlePlacement(request: Request, env: Env): Promise<Response> {
  const repository = new URL(request.url).searchParams.get('repository');
  const probeWorkflow = env.PLACEMENT_PROBE ? placedWorkflow(env.PLACEMENT_PROBE, env) : null;
  const r = await placementCheck(
    {
      hint: () => locationHintOf(env),
      here: () => probeHere(probeDepsOf(env)),
      // One object per hint, created with it and reused by later checks: it shows where the hint places new objects
      // without leaving an object behind per check. It stores nothing.
      batchRunner: async (hint) => {
        if (!env.BATCH_RUNNER) throw new Error('this deployment has no BATCH_RUNNER binding');
        const ns = env.BATCH_RUNNER;
        const runner = ns.get(ns.idFromName(probeRunnerName(hint)), hint ? { locationHint: hint } : {}) as unknown as { placementProbe(): Promise<ProbeReport> };
        return runner.placementProbe();
      },
      startWorkflow: async () => {
        if (!probeWorkflow) throw new Error('this deployment has no PLACEMENT_PROBE Workflow binding');
        return ((await probeWorkflow.create(probeInstanceOptions())) as { id: string }).id;
      },
      workflowStatus: async (id) => {
        if (!env.PLACEMENT_PROBE) throw new Error('this deployment has no PLACEMENT_PROBE Workflow binding');
        return (await (await env.PLACEMENT_PROBE.get(id)).status()) as ProbeInstanceStatus;
      },
      deleteWorkflow: async (id) => {
        const binding = env.PLACEMENT_PROBE as (Workflow & { deleteBatch?: (ids: string[]) => Promise<unknown> }) | undefined;
        if (typeof binding?.deleteBatch === 'function') await binding.deleteBatch([id]);
      },
      repositoryKnown: async (name) => (await storeOf(env).listReviews({ repository: name, limit: 1 })).items.length > 0,
      agent: async (name) => {
        const agent = (await getAgentByName<Env, RepoAgent>(env.REPO_AGENT, agentName(name), await stubOptions(env))) as unknown as { placementProbe(): Promise<AgentPlacement> };
        return agent.placementProbe();
      },
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    repository,
  );
  return Response.json(r.body, { status: r.status, headers: { 'cache-control': 'no-store' } });
}

function partsOf(env: Env): Omit<WorkerHostParts, 'dashboardUrl'> {
  const logger = loggerOf(env, { component: 'api' });
  const settings = settingsOf(env);
  for (const name of ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'SESSION_SECRET'] as const) {
    // Unauthenticated answers say only what is missing, never where the setup page is (DEPLOYOPS-008).
    if (!env[name]) throw new YomoraiError('invalid_config', 'Secret ' + name + ' is not set; the dashboard sign-in needs it.');
  }
  return {
    store: storeOf(env),
    blobs: evidenceOf(env),
    clock,
    logger,
    settings,
    sessions: createSessions({
      clientId: env.GITHUB_CLIENT_ID!,
      clientSecret: env.GITHUB_CLIENT_SECRET!,
      sessionSecret: env.SESSION_SECRET!,
      fetch: (input, init) => fetch(input, init),
      now: () => clock.now(),
      logger,
    }),
    agent: (repository) => agentPort(env, repository),
    ledgerUsage: async (installationId, scopes) => (await placedStub(env, env.LEDGER, installationId)).usage(scopes) as Promise<Awaited<ReturnType<WorkerHostParts['ledgerUsage']>>>,
    githubFor: (installationId) => githubOf(env, installationId),
    has: { browser: Boolean(env.BROWSER), ai: Boolean(env.AI), performance: Boolean(env.PERF_RUNNER_TOKEN && (env.PERF_RUNNER_URL || env.PERF_RUNNER)) },
    // The whole environment (model keys are read from it), with the options ledgers are first created with.
    modelCalls: modelCallsOf({ ...env, ledgerOptions: () => stubOptions(env) }, settings),
    // The caller was authorized by the API; the socket then receives this repository's review and stage events.
    // https://developers.cloudflare.com/agents/api-reference/routing/
    upgradeEvents: async (request, review) => {
      const url = new URL(request.url);
      url.pathname = '/agents/repo-agent/' + encodeURIComponent(agentName(review.target.repository));
      return (await routeAgentRequest(new Request(url, request), env, await stubOptions(env))) ?? new Response(null, { status: 404 });
    },
  };
}

/** The setup page's ports (setup.ts, DEPLOYOPS-008). */
function setupDepsOf(env: Env): SetupDeps {
  const store = storeOf(env);
  return {
    settings: settingsOf(env),
    driver: d1Driver(env.DB),
    schemaUpToDate: async () => (await store.schemaStatus()).upToDate,
    fetch: (input, init) => fetch(input, init),
    now: () => clock.now(),
    logger: loggerOf(env, { component: 'setup' }),
    audit: (record) => store.appendAudit(record),
    // The resolver production uses: secrets, then the stored record.
    configured: async () => appInSecrets((await appEnvOf(env)) as unknown as Record<string, unknown>),
    onStored: () => forgetStoredApp(env),
  };
}

/** GH-007: links use DASHBOARD_URL, or else the origin this request reached the deployment at. */
const hostOf = hostsByOrigin(partsOf, (env: Env) => env.DASHBOARD_URL);

const API_PATH = /^\/(api|webhooks|auth)(\/|$)/;

/** L1: one API per host entry (environment and origin), built on first use and kept as long as the entry. */
const apis = new WeakMap<object, ReturnType<typeof createApi>>();
function apiOf(entry: ReturnType<typeof hostOf>, env: Env): ReturnType<typeof createApi> {
  let api = apis.get(entry);
  if (!api) {
    const cors = (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    api = createApi(requestScoped(entry.host, entry.parts), cors.length ? { cors: { origins: cors } } : {});
    apis.set(entry, api);
  }
  return api;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz/page') return selfTestPage();
    if (
      url.pathname === '/healthz/deep' ||
      url.pathname === '/healthz/placement' ||
      url.pathname === '/healthz/models' ||
      url.pathname === '/healthz/review' ||
      url.pathname.startsWith('/healthz/review/')
    ) {
      // The token first: an unauthenticated request reads nothing from the database.
      const refused = selfTestRefusal(request, env);
      if (refused) return refused;
      // DEPLOYOPS-010: then the stored App credentials, so the loggers and stores built below redact them.
      const derived = await appEnvOrBase(env);
      if (url.pathname === '/healthz/placement') return request.method === 'GET' ? handlePlacement(request, derived) : new Response(null, { status: 405, headers: { allow: 'GET' } });
      return url.pathname === '/healthz/deep' ? handleSelfTest(request, derived) : handleSelfTestRoutes(request, derived, url.pathname);
    }
    if (isSetupPath(url.pathname)) return handleSetup(request, setupDepsOf(env));
    // GH-008: comment images answer to their capability token alone; no session and no App credentials are read.
    if (url.pathname.startsWith(COMMENT_IMAGE_PATH))
      return serveCommentImage(request, { key: await commentImageKey(env.SESSION_SECRET), store: storeOf(env), blobs: evidenceOf(env), nowMs: clock.now() });
    if (url.pathname === '/healthz' || API_PATH.test(url.pathname)) {
      let entry: ReturnType<typeof hostOf>;
      try {
        // The App's credentials come from secrets or, once the setup page has run, from the database (DEPLOYOPS-010).
        entry = hostOf(await appEnvOf(env), url.origin);
      } catch (error) {
        // Not configured and schema behind keep their codes; a failed database read is transient and retryable.
        const failure = configurationFailure(error);
        // The health check always answers: it reports what is missing instead of failing.
        if (url.pathname === '/healthz') {
          const schema = await storeOf(env)
            .schemaStatus()
            .catch(() => null);
          return Response.json({ ok: false, configured: false, code: failure.code, reason: failure.message, retryable: failure.retryable, schema }, { status: 503 });
        }
        return Response.json(failure, { status: 503, headers: failure.retryable ? { 'retry-after': '5' } : {} });
      }
      return apiOf(entry, env).fetch(request, env, ctx);
    }
    // Everything else is the dashboard: static files with a single-page-app fallback (see `assets` in wrangler.jsonc).
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },

  /**
   * STORE-004: the retention run. Evidence past its retention period is removed and the removal is audited.
   * LIFE-020: records of handled webhook deliveries older than seven days, and of not-reviewed checks older than
   * thirty days, are removed too.
   */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const run = async () => {
      // DEPLOYOPS-010: read the stored App credentials first, so this logger and store redact them.
      const derived = await appEnvOrBase(env);
      const logger = loggerOf(derived, { component: 'retention' });
      const store = storeOf(derived);
      if (!(await store.schemaStatus()).upToDate) {
        logger.warn('retention_skipped', { reason: 'schema_out_of_date' });
        return;
      }
      const retention = await runRetention({ store, blobs: evidenceOf(env), now: clock.now() });
      // LIFE-020: delivery records older than a week are no longer needed to recognise a redelivery.
      const deliveryRecords = await pruneDeliveryRecords(store, clock.now());
      // LIFE-020: records of not-reviewed checks of commits nobody reviewed within thirty days.
      const notReviewedRecords = await pruneNotReviewedRecords(store, clock.now());
      logger.info('retention_run', { ...retention, deliveryRecords, notReviewedRecords });
    };
    ctx.waitUntil(run());
  },
} satisfies ExportedHandler<Env>;
