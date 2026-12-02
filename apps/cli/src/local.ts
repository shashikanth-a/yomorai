import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createLocalEngine, FileBlobStore, nodeSqliteDriver, type LocalEngine } from '@yomorai/adapters-node';
import { providerForRole, withPlanDefaults } from '@yomorai/ai';
import {
  priceBook,
  readSpendView,
  targetKey,
  validateConfig,
  type BlobStore,
  type BrowserProvider,
  type LoadedConfig,
  type ModelProvider,
  type PerformanceProvider,
  type SecretStore,
} from '@yomorai/core';
import type { EngineDeps } from '@yomorai/engine';
import { createGitHubClient } from '@yomorai/github';
import {
  BUILTIN_VIEWPORTS,
  Category,
  Origin,
  originAllowed,
  Sha,
  YomoraiError,
  type Deployment,
  type Environment,
  type Finding,
  type PullRequestInfo,
  type RepoConfig,
  type Review,
  type ReviewReport,
  type StageName,
} from '@yomorai/schemas';
import type { SpendView } from '@yomorai/schemas';
import { sha256Hex } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { createTracer, exporterFromEnv, scoreExporterFromEnv, traceLimitsFromEnv } from '@yomorai/telemetry';
import type { Io } from './io.ts';
import { loadLighthouse, loadTestGen } from './optional.ts';

/**
 * Local mode, shared by the CLI and the MCP server: the same engine,
 * coordinator, budget ledger and production guard as a deployment, with
 * SQLite and an evidence folder in the data directory (CLI-005).
 */

export const DATABASE_FILE = 'yomorai.sqlite';
/** Where local reviews were recorded before CLI-010 named them after the repository; still read, never written. */
export const LOCAL_REPOSITORY = 'local/review';

export interface LocalState {
  store: SqlMetadataStore;
  blobs: BlobStore;
  close(): void;
}

/** Open an existing data directory for reading. */
export async function openLocalState(dataDir: string): Promise<LocalState> {
  const file = join(dataDir, DATABASE_FILE);
  if (!existsSync(file)) throw new YomoraiError('not_found', 'No local reviews found in ' + dataDir + '. Run `yomorai review` first, or pass --data-dir.');
  const driver = nodeSqliteDriver(file);
  const store = new SqlMetadataStore(driver, { clock: { now: () => Date.now() }, secretValues: [] });
  await store.migrate();
  return { store, blobs: new FileBlobStore(join(dataDir, 'evidence')), close: () => driver.close() };
}

export async function requireReview(state: LocalState, reviewId: string): Promise<Review> {
  const review = await state.store.getReview(reviewId);
  if (!review) throw new YomoraiError('not_found', 'Review ' + reviewId + ' does not exist in the local data directory.');
  return review;
}

/* ------------------------------------------------------------------ inputs */

export interface ReviewScope {
  categories?: Category[];
  routes?: string[];
  viewports?: string[];
}

export const list = (value: string | undefined): string[] | undefined => {
  const items = value
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items && items.length ? [...new Set(items)] : undefined;
};

export function parseScope(input: { categories?: string[]; routes?: string[]; viewports?: string[] }, config: RepoConfig | null): ReviewScope {
  const scope: ReviewScope = {};
  if (input.categories) {
    scope.categories = input.categories.map((c) => {
      const parsed = Category.safeParse(c);
      if (!parsed.success) throw new YomoraiError('invalid_input', 'Unknown category "' + c + '". Categories: ' + Category.options.join(', ') + '.');
      return parsed.data;
    });
  }
  if (input.routes) {
    for (const r of input.routes) if (!r.startsWith('/')) throw new YomoraiError('invalid_input', 'Routes are paths that start with "/", got "' + r + '".');
    scope.routes = input.routes;
  }
  if (input.viewports) {
    const known = new Set([...Object.keys(BUILTIN_VIEWPORTS), ...Object.keys(config?.viewports ?? {})]);
    for (const v of input.viewports) if (!known.has(v)) throw new YomoraiError('invalid_input', 'Unknown viewport "' + v + '". Viewports: ' + [...known].join(', ') + '.');
    scope.viewports = input.viewports;
  }
  return scope;
}

export function httpUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new YomoraiError('invalid_input', 'The ' + what + ' URL is not a valid URL: ' + value);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new YomoraiError('invalid_input', 'The ' + what + ' URL must be http or https.');
  if (url.username || url.password) throw new YomoraiError('invalid_input', 'The ' + what + ' URL must not contain credentials.');
  if (!Origin.safeParse(url.origin).success) {
    throw new YomoraiError('invalid_input', 'The ' + what + ' URL must be https (http is accepted for localhost and 127.0.0.1 only): ' + url.origin);
  }
  return url;
}

/**
 * The configuration for one run: the loaded file (or a minimal built-in one),
 * with the origins of the two given URLs added to the allowlists and any
 * requested route that is not configured added to the route list.
 */
export async function configForRun(input: {
  loaded: LoadedConfig | null;
  production: URL;
  preview: URL;
  scope: ReviewScope;
}): Promise<{ loaded: LoadedConfig; allowlisted: { environment: Environment; origin: string }[]; addedRoutes: string[]; builtIn: boolean }> {
  const allowlisted: { environment: Environment; origin: string }[] = [];
  const addedRoutes: string[] = [];
  let raw: Record<string, unknown>;
  if (input.loaded) {
    const config = structuredClone(input.loaded.config);
    for (const [environment, url] of [
      ['production', input.production],
      ['preview', input.preview],
    ] as const) {
      if (!originAllowed(url.origin, config.environments[environment].origins)) {
        config.environments[environment].origins.push(url.origin);
        allowlisted.push({ environment, origin: url.origin });
      }
    }
    // A route named on the command line is visited whether or not the change is known to affect it.
    for (const path of input.scope.routes ?? []) {
      const existing = config.routes.include.find((r) => r.path === path);
      if (existing) existing.critical = true;
      else {
        config.routes.include.push({ path, critical: true, performance: false, requires: [] });
        addedRoutes.push(path);
      }
    }
    raw = config as unknown as Record<string, unknown>;
  } else {
    const routes = input.scope.routes ?? ['/'];
    addedRoutes.push(...routes);
    allowlisted.push({ environment: 'production', origin: input.production.origin }, { environment: 'preview', origin: input.preview.origin });
    raw = {
      version: 1,
      environments: {
        production: { origins: [input.production.origin], discovery: [{ type: 'static', url: input.production.href }] },
        preview: { origins: [input.preview.origin], discovery: [{ type: 'static', url: input.preview.href }] },
      },
      routes: { include: routes.map((path) => ({ path, critical: true })) },
      defaultViewports: input.scope.viewports ?? ['desktop-1440'],
    };
  }
  return { loaded: await validateConfig(JSON.parse(JSON.stringify(raw))), allowlisted, addedRoutes, builtIn: !input.loaded };
}

/* ------------------------------------------------------------- deployments */

const base = (url: URL): string => (url.origin + url.pathname).replace(/\/+$/, '');

async function fetchWithTimeout(doFetch: typeof fetch, url: string, ms = 15_000): Promise<Response> {
  return doFetch(url, { redirect: 'follow', signal: AbortSignal.timeout(ms) });
}

/**
 * Build the deployment record for a given URL: check that it answers on the
 * configured readiness paths and read the deployed commit when the
 * configuration names a build-id path. An unreachable deployment fails the
 * discovery stage with `deployment_not_ready`.
 */
export async function describeDeployment(input: { environment: Environment; url: URL; config: RepoConfig; fetch: typeof fetch }): Promise<Deployment> {
  const { environment, url, config } = input;
  const readiness = config.environments[environment].readiness;
  for (const path of readiness.paths) {
    let status = 0;
    try {
      const res = await fetchWithTimeout(input.fetch, base(url) + path);
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch {
      status = 0;
    }
    if (status === 0 || status >= 400) {
      throw new YomoraiError(
        'deployment_not_ready',
        'The ' + environment + ' deployment at ' + url.origin + ' did not answer on ' + path + (status ? ' (HTTP ' + status + ')' : ' (no response)') + '.',
        { retryable: true, details: { stage: 'discover_deployments', environment } },
      );
    }
  }
  let sha: string | null = null;
  if (readiness.buildIdPath) {
    try {
      const res = await fetchWithTimeout(input.fetch, base(url) + readiness.buildIdPath);
      if (res.ok) {
        const text = (await res.text()).trim();
        let candidate = text;
        if (text.startsWith('{')) candidate = String((JSON.parse(text) as { sha?: unknown }).sha ?? '');
        if (Sha.safeParse(candidate).success) sha = candidate;
      }
    } catch {
      sha = null;
    }
  }
  return {
    environment,
    url: base(url),
    provider: 'static',
    deploymentId: 'local-' + environment + '-' + (sha ? sha.slice(0, 12) : url.host.replace(/[^A-Za-z0-9.-]/g, '-')),
    sha,
    source: 'command line',
    readyAt: null,
  };
}

/* -------------------------------------------------------------- the review */

export interface StageEvent {
  stage: StageName;
  status: 'running' | 'succeeded' | 'skipped' | 'failed';
  message?: string;
  errorCode?: string;
}

export interface LocalReviewParams {
  io: Pick<Io, 'env' | 'fetch'>;
  productionUrl: string;
  previewUrl: string;
  /** The repository's configuration, or null to use the minimal built-in one. */
  loaded: LoadedConfig | null;
  repository?: string;
  /**
   * CLI-010: what git reports in the working directory. Its repository names the review when `repository` is
   * not given; the branch, head commit subject and author name a review that has no pull request.
   */
  git?: { repository: string; branch: string | null; subject: string | null; author: string | null };
  /** Omit to keep everything in memory. */
  dataDir?: string;
  prNumber?: number;
  scope?: { categories?: string[]; routes?: string[]; viewports?: string[] };
  noModels?: boolean;
  trace?: boolean;
  actor?: string;
  onStage?: (event: StageEvent) => void;
  /** Called once the review exists, before its first stage runs. */
  onReviewCreated?: (reviewId: string) => void;
  /** Test seams. */
  browser?: BrowserProvider;
  models?: { visual?: ModelProvider | null; reasoning?: ModelProvider | null };
  performance?: PerformanceProvider | null;
  /** Called with the engine before it is closed, e.g. to read evidence. */
  withEngine?: (engine: LocalEngine, reviewId: string) => Promise<void>;
}

export interface LocalReviewResult {
  reviewId: string | null;
  repository: string;
  status: 'succeeded' | 'stopped' | 'failed';
  reason: string | null;
  failedStage: string | null;
  errorCode: string | null;
  review: Review | null;
  report: ReviewReport | null;
  findings: Finding[];
  /** Origins added to the allowlists for this run only. */
  allowlisted: { environment: Environment; origin: string }[];
  intentSource: 'github' | 'none';
  /** What was and was not used, and why. */
  notes: string[];
  configVersion: string;
  /** BUDGET-008: the review's spend from the ledger. */
  spend: SpendView | null;
}

const SOURCE_FILE = /\.(tsx?|jsx?|mjs|cjs|css|scss|vue|svelte|astro|mdx?|html|json)$/;
const SKIPPED_DIR = /(^|\/)(node_modules|dist|build|\.next|coverage|vendor)\//;
const MAX_SOURCE_FILES = 300;

async function loadPullRequest(input: {
  repository: string;
  prNumber: number;
  token: string;
  io: Pick<Io, 'env' | 'fetch'>;
  notes: string[];
}): Promise<{ pr: PullRequestInfo; files: Record<string, string> }> {
  const github = createGitHubClient({ auth: { getToken: async () => input.token }, fetch: input.io.fetch, ...(input.io.env.GITHUB_API_URL ? { apiBaseUrl: input.io.env.GITHUB_API_URL } : {}) });
  const { updatedAtMs: _updated, open: _open, ...pr } = await github.getPullRequest(input.repository, input.prNumber);
  const files: Record<string, string> = {};
  try {
    const paths = (await github.listFiles(input.repository, pr.headSha)).filter((p) => SOURCE_FILE.test(p) && !SKIPPED_DIR.test(p));
    const changed = new Set(pr.files.map((f) => f.path));
    // Changed files first, so a large repository still has what the diff touches.
    const wanted = [...paths.filter((p) => changed.has(p)), ...paths.filter((p) => !changed.has(p))].slice(0, MAX_SOURCE_FILES);
    if (paths.length > wanted.length)
      input.notes.push('Read ' + wanted.length + ' of ' + paths.length + ' source files from GitHub for impact analysis; routes reached only through the rest may be missed.');
    for (let i = 0; i < wanted.length; i += 8) {
      await Promise.all(
        wanted.slice(i, i + 8).map(async (path) => {
          const content = await github.getFile(input.repository, path, pr.headSha);
          if (content !== null) files[path] = content;
        }),
      );
    }
  } catch (error) {
    input.notes.push('Source files could not be read from GitHub (' + (error instanceof YomoraiError ? error.code : 'error') + '); impact analysis uses the diff only.');
  }
  return { pr, files };
}

const MODEL_KEY = (role: { provider: string; apiKeySecret?: string | undefined }): string =>
  role.apiKeySecret ?? (role.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : role.provider === 'workers-ai' ? 'CLOUDFLARE_API_TOKEN' : 'MODEL_API_KEY');

export const envSecrets = (env: Record<string, string | undefined>): SecretStore => ({ get: async (name) => env[name] ?? null });

/** The model providers the configuration asks for, built only when their secrets are present. Nothing is substituted. */
export async function modelsFromConfig(
  config: RepoConfig,
  io: Pick<Io, 'env' | 'fetch'>,
  notes: string[],
): Promise<{ models: { visual: ModelProvider | null; reasoning: ModelProvider | null; linker: ModelProvider | null }; secretValues: string[] }> {
  const models: { visual: ModelProvider | null; reasoning: ModelProvider | null; linker: ModelProvider | null } = { visual: null, reasoning: null, linker: null };
  const secretValues: string[] = [];
  // CLASS-020: a local review has no plan, so the linker is `models.linker`, else the reasoning model.
  const configured = withPlanDefaults(config.models, null);
  for (const name of ['visual', 'reasoning', 'linker'] as const) {
    const role = configured[name];
    if (!role) {
      // CLASS-020: the linker is optional; its absence only means no model proposes intent links.
      if (name !== 'linker') notes.push('No ' + name + ' model is configured.');
      continue;
    }
    const key = MODEL_KEY(role);
    const value = io.env[key];
    if (!value) {
      notes.push('The ' + name + ' model "' + role.model + '" was not used: ' + key + ' is not set in the environment.');
      continue;
    }
    secretValues.push(value);
    try {
      models[name] = await providerForRole(role, { secrets: envSecrets(io.env), fetch: io.fetch, ...(io.env.CLOUDFLARE_ACCOUNT_ID ? { cloudflareAccountId: io.env.CLOUDFLARE_ACCOUNT_ID } : {}) });
    } catch (error) {
      notes.push('The ' + name + ' model "' + role.model + '" was not used: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  return { models, secretValues };
}

const pseudoSha = async (text: string): Promise<string> => (await sha256Hex(text)).slice(0, 40);

export async function runLocalReview(p: LocalReviewParams): Promise<LocalReviewResult> {
  const notes: string[] = [];
  const production = httpUrl(p.productionUrl, 'production');
  const preview = httpUrl(p.previewUrl, 'preview');
  const scope = parseScope(p.scope ?? {}, p.loaded?.config ?? null);
  const run = await configForRun({ loaded: p.loaded, production, preview, scope });
  const { config, version } = run.loaded;
  if (Object.keys(config.authProfiles).length) notes.push('Authentication profiles are not used by local reviews from the command line; scenarios that need a signed-in session run without one.');
  if (run.builtIn) notes.push('No configuration file was found; a minimal built-in configuration was used (routes: ' + run.addedRoutes.join(', ') + ').');
  else if (run.addedRoutes.length) notes.push('Added for this run, not in the configuration: route ' + run.addedRoutes.join(', ') + '.');
  for (const a of run.allowlisted) notes.push('Added ' + a.origin + ' to the ' + a.environment + ' origin allowlist for this run.');

  const result: LocalReviewResult = {
    reviewId: null,
    repository: p.repository ?? p.git?.repository ?? LOCAL_REPOSITORY,
    status: 'failed',
    reason: null,
    failedStage: null,
    errorCode: null,
    review: null,
    report: null,
    findings: [],
    allowlisted: run.allowlisted,
    intentSource: 'none',
    notes,
    configVersion: version,
    spend: null,
  };

  // Discovery: both deployments must answer before anything is created.
  p.onStage?.({ stage: 'discover_deployments', status: 'running' });
  let deployments: { production: Deployment; preview: Deployment };
  try {
    deployments = {
      production: await describeDeployment({ environment: 'production', url: production, config, fetch: p.io.fetch }),
      preview: await describeDeployment({ environment: 'preview', url: preview, config, fetch: p.io.fetch }),
    };
  } catch (error) {
    if (!(error instanceof YomoraiError) || error.code !== 'deployment_not_ready') throw error;
    p.onStage?.({ stage: 'discover_deployments', status: 'failed', errorCode: error.code, message: error.message });
    return { ...result, reason: error.code + ': ' + error.message, failedStage: 'discover_deployments', errorCode: error.code };
  }
  // DEPLOY-008: a local review accepts the preview URL it is given, but says when nothing confirms its commit.
  if (deployments.preview.sha === null) {
    const buildIdPath = config.environments.preview.readiness.buildIdPath;
    notes.push(
      buildIdPath === undefined
        ? "The preview's commit is unverified: environments.preview.readiness.buildIdPath is not set, so nothing confirms which commit the preview serves. A hosted deployment refuses a static preview without it."
        : "The preview's commit is unverified: " + buildIdPath + ' did not return a commit SHA.',
    );
  }

  // Intent: from GitHub when a pull request and a token are given; otherwise it is unknown and said to be.
  let pr: PullRequestInfo;
  let files: Record<string, string> = {};
  const token = p.io.env.GITHUB_TOKEN;
  if (p.prNumber !== undefined && token && p.repository) {
    const loaded = await loadPullRequest({ repository: p.repository, prNumber: p.prNumber, token, io: p.io, notes });
    pr = loaded.pr;
    files = loaded.files;
    result.intentSource = 'github';
    if (deployments.preview.sha && deployments.preview.sha !== pr.headSha)
      notes.push('The preview reports commit ' + deployments.preview.sha.slice(0, 12) + ', which is not the pull request head ' + pr.headSha.slice(0, 12) + '.');
  } else {
    if (p.prNumber !== undefined)
      notes.push(!token ? 'GITHUB_TOKEN is not set, so pull request #' + p.prNumber + ' was not read.' : 'No repository is known (pass --repo), so pull request #' + p.prNumber + ' was not read.');
    notes.push('The intent of this change is unknown: no pull request was read. Differences cannot be matched to an intended change.');
    const nonce = String(Date.now()) + ':' + Math.random();
    pr = {
      repository: result.repository,
      number: p.prNumber ?? 0,
      title: '',
      body: '',
      labels: [],
      // The head commit's author when git names one (CLI-010), else unknown; never the person running the
      // review (`local:<user>`), since the coordinator refuses self-approval.
      author: p.git?.author && !p.git.author.startsWith('local:') ? p.git.author : 'unknown',
      baseRef: 'unknown',
      baseSha: deployments.production.sha ?? (await pseudoSha('base:' + production.href + ':' + nonce)),
      headSha: deployments.preview.sha ?? (await pseudoSha('head:' + preview.href + ':' + nonce)),
      isFork: false,
      isDraft: false,
      files: [],
    };
  }

  const picked = p.models
    ? { models: { visual: p.models.visual ?? null, reasoning: p.models.reasoning ?? null }, secretValues: [] as string[] }
    : p.noModels
      ? null
      : await modelsFromConfig(config, p.io, notes);
  if (p.noModels && !p.models) notes.push('Models were not used (--no-models): findings rest on deterministic analysis only.');
  let performance: PerformanceProvider | null = p.performance ?? null;
  if (p.performance === undefined && (!scope.categories || scope.categories.includes('performance'))) {
    const lighthouse = await loadLighthouse();
    performance = lighthouse.provider;
    if (!performance) notes.push('Performance was not measured: ' + lighthouse.detail + '.');
  }
  const exporter = p.trace ? exporterFromEnv(p.io.env, p.io.fetch) : null;
  const limits = traceLimitsFromEnv(p.io.env);
  if (p.trace) for (const problem of limits.problems) notes.push(problem + '.');
  if (p.trace && !exporter)
    notes.push(
      limits.content === 'none'
        ? '--trace was given but YOMORAI_TRACE_CONTENT is none, so nothing is exported.'
        : '--trace was given but no trace destination is configured (LANGFUSE_* or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).',
    );
  const tracer = exporter ? createTracer({ exporter, onError: (e) => void notes.push('Trace export failed: ' + (e instanceof Error ? e.message : String(e))) }) : undefined;

  const testgen = await loadTestGen();
  const engine = await createLocalEngine({
    repository: result.repository,
    config,
    configVersion: version,
    ...(p.dataDir ? { dataDir: p.dataDir } : {}),
    ...(picked ? { models: picked.models, secretValues: picked.secretValues } : {}),
    performance,
    secrets: envSecrets(p.io.env),
    ...(p.browser ? { browser: p.browser } : {}),
    ...(tracer ? { tracer } : {}),
    ...(p.actor ? { actor: p.actor } : {}),
  });
  // VERIFY-013: with --trace and Langfuse configured, the review's scores go to its trace as well.
  if (p.trace) engine.deps.scores = scoreExporterFromEnv(p.io.env, p.io.fetch);
  try {
    if (testgen.createTestGenerator) {
      try {
        const generate = testgen.createTestGenerator({ store: engine.store, blobs: engine.deps.blobs, browser: engine.deps.browser, clock: engine.deps.clock, ids: engine.deps.ids, config });
        if (generate) engine.deps.generateTests = generate;
      } catch {
        notes.push('Test candidates were not generated: the test generator could not be created.');
      }
    }
    // One review exists per pull request and commit. A second local run of the same commit gets its own run identifier.
    if (engine.coordinator.snapshot().byTarget[targetKey(pr.number, pr.headSha)]) {
      const previous = engine.coordinator.snapshot().byTarget[targetKey(pr.number, pr.headSha)]!;
      const runSha = await pseudoSha('rerun:' + pr.headSha + ':' + Date.now() + ':' + Math.random());
      notes.push('Commit ' + pr.headSha.slice(0, 12) + ' was already reviewed here (' + previous + '); this run is recorded under the local run identifier ' + runSha.slice(0, 12) + '.');
      pr = { ...pr, headSha: runSha };
    }
    if (p.onStage || p.onReviewCreated) {
      const inner = engine.deps.coordinator;
      const onStage = p.onStage ?? (() => {});
      let announced = false;
      const observed: EngineDeps['coordinator'] = {
        ...inner,
        stageStarted: async (id, stage) => {
          if (!announced) {
            announced = true;
            p.onReviewCreated?.(id);
          }
          const r = await inner.stageStarted(id, stage);
          if (r.run && stage !== 'discover_deployments') onStage({ stage, status: 'running' });
          return r;
        },
        stageFinished: async (id, stage, outcome) => {
          const r = await inner.stageFinished(id, stage, outcome);
          onStage({ stage, status: outcome.status, ...('message' in outcome ? { message: outcome.message } : {}), ...('errorCode' in outcome ? { errorCode: outcome.errorCode } : {}) });
          return r;
        },
      };
      engine.deps.coordinator = observed;
    }
    const source = p.git && (p.git.branch || p.git.subject) ? { branch: p.git.branch, subject: p.git.subject } : null;
    const outcome = await engine.review({ pr, deployments, files, ...(Object.keys(scope).length ? { only: scope } : {}), ...(source ? { source } : {}) });
    const review = engine.coordinator.getReview(outcome.reviewId);
    const failedStage = review?.failure?.stage ?? review?.stages.find((s) => s.status === 'failed')?.stage ?? null;
    if (p.withEngine) await p.withEngine(engine, outcome.reviewId);
    await tracer?.flush();
    const spend = await readSpendView(engine.store, { kind: 'review', id: outcome.reviewId, period: null }, priceBook(config.budgets.prices ?? null));
    return {
      ...result,
      spend,
      reviewId: outcome.reviewId,
      status: outcome.status === 'paused' ? 'stopped' : outcome.status,
      reason: outcome.reason ?? null,
      failedStage: outcome.status === 'succeeded' ? null : failedStage,
      errorCode: review?.failure?.code ?? null,
      review,
      report: outcome.report,
      findings: outcome.report?.findings ?? [],
    };
  } finally {
    await engine.close();
  }
}

/** CLI-004: findings that fail a review are regressions or unintended changes at or above the threshold. */
export function failingFindings(findings: Finding[], failOn: RepoConfig['report']['failOn']): Finding[] {
  const order = ['info', 'low', 'medium', 'high', 'critical'];
  return findings.filter((f) => order.indexOf(f.severity) >= order.indexOf(failOn) && (f.classification === 'confirmed_regression' || f.classification === 'unintended_change'));
}
