import { planProfileIssues, withPlanDefaults, type AccountPlan } from '@yomorai/ai';
import { createAuthResolver } from '@yomorai/auth-profiles';
import type { WorkersAiBindingLike } from '@yomorai/adapters-cloudflare';
import {
  formatIssues,
  randomIds,
  type BlobStore,
  type BrowserProvider,
  type Clock,
  type GitHubPort,
  type IdGenerator,
  type MetadataStore,
  type ModelProvider,
  type PerformanceProvider,
  type SecretStore,
} from '@yomorai/core';
import { runReview, type EngineCoordinator, type EngineDeps, type LedgerPort, type ReviewInput, type ReviewOutcome } from '@yomorai/engine';
import { publisher } from '@yomorai/reporting';
import {
  deploymentKeyPolicy,
  deploymentModelKeyIssues,
  RepoConfig,
  YomoraiError,
  type CommentImageRef,
  type DeploymentKeyPolicy,
  type ErrorCode,
  type ModelRole,
  type PullRequestInfo,
  type Review,
  type Scenario,
  type StageName,
} from '@yomorai/schemas';
import { discoverDeployment } from '@yomorai/deployments';
import { createRedactor } from '@yomorai/security';
import { putVerified, readVerified } from '@yomorai/storage';
import { createTracer, exporterFromEnv, Metrics, scoreExporterFromEnv, traceLimitsFromEnv, type Logger } from '@yomorai/telemetry';
import { createTestGenerator } from '@yomorai/testgen';
import { configurationFailure, CREDENTIALS_NOT_SET, rememberRedactedValues } from './app-credentials.ts';
import { deploymentModelProvider, modelKeyValues } from './model-provider.ts';
import { planOf } from './plan.ts';
import { effectiveConfig } from './repo-config.ts';
import type { ProbeAnswer } from './review-steps.ts';

/**
 * What the review workflow does, without the Workflows runtime around it.
 *
 * `prepareReview` gathers everything a review needs from GitHub and stores it
 * as one object; `runPrepared` hands it to the engine. Both are safe to run
 * again: preparing produces the same object for the same commit, and the
 * engine keeps each stage's result in the database, so a second run resumes
 * at the first unfinished stage (LIFE-008).
 */

/* ------------------------------------------------------------- inputs */

export interface SourceLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const SOURCE_LIMITS: SourceLimits = { maxFiles: 400, maxFileBytes: 256 * 1024, maxTotalBytes: 4 * 1024 * 1024 };

const SOURCE_FILE = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|mdx)$/i;
const NEVER = /(^|\/)(node_modules|dist|build|out|coverage|vendor|\.next|\.nuxt|\.svelte-kit|\.git|__snapshots__)\//;
const TEST_FILE = /(\.(test|spec|stories)\.[a-z]+$)|(^|\/)(__tests__|tests?|e2e|cypress)\//i;
const MANIFEST = /(^|\/)package\.json$/;

/**
 * The application source at the head commit that impact analysis reads:
 * source files under the configured application directory, changed files
 * first, bounded in number and size. Content is data for static analysis
 * only; nothing from the pull request is ever executed.
 */
export async function collectSourceFiles(
  github: GitHubPort,
  repository: string,
  headSha: string,
  config: RepoConfig,
  changedPaths: string[],
  limits: SourceLimits = SOURCE_LIMITS,
): Promise<{ files: Record<string, string>; truncated: boolean }> {
  const appDir = config.routes.appDir.replace(/^\.\/?/, '').replace(/\/+$/, '');
  const inApp = (path: string) => appDir === '' || path === appDir || path.startsWith(appDir + '/');
  const wanted = (path: string) => !NEVER.test('/' + path) && ((SOURCE_FILE.test(path) && !TEST_FILE.test(path) && inApp(path)) || (MANIFEST.test(path) && (inApp(path) || !path.includes('/'))));
  const all = (await github.listFiles(repository, headSha)).filter(wanted);
  const changed = new Set(changedPaths);
  // Changed files matter most; then shorter paths, which tend to be routes and entry points.
  all.sort((a, b) => Number(changed.has(b)) - Number(changed.has(a)) || a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  const chosen = all.slice(0, limits.maxFiles);
  const files: Record<string, string> = {};
  let total = 0;
  let truncated = all.length > chosen.length;
  let next = 0;
  const worker = async () => {
    while (next < chosen.length) {
      const path = chosen[next++]!;
      const text = await github.getFile(repository, path, headSha);
      if (text === null) continue;
      if (text.length > limits.maxFileBytes || total + text.length > limits.maxTotalBytes) {
        truncated = true;
        continue;
      }
      total += text.length;
      files[path] = text;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return { files, truncated };
}

export interface PrepareContext {
  github: GitHubPort;
  /** MODEL-015: the deployment's plan (`YOMORAI_PLAN`), whose default models the configuration's profiles must suit. */
  plan?: AccountPlan | null;
  /** MODEL-019: where the deployment's model keys may go; a configuration that sends one elsewhere stops the review. */
  keyPolicy?: DeploymentKeyPolicy | null;
  store: Pick<MetadataStore, 'getConfig' | 'saveConfig'>;
  /** Where the prepared input is kept between workflow steps. Not the evidence store. */
  inputs: BlobStore;
  logger: Logger;
  limits?: SourceLimits;
}

export type Prepared = { ok: true; inputKey: string; maxDurationMinutes: number } | { ok: false; code: 'invalid_config' | 'stale_review'; message: string };

/** Gather configuration (default branch), the pull request, its changed files and the head commit's source. */
export async function prepareReview(ctx: PrepareContext, review: Review): Promise<Prepared> {
  const { repository, prNumber, headSha } = review.target;
  const effective = await effectiveConfig(ctx.github, ctx.store, repository);
  if (!effective) return { ok: false, code: 'invalid_config', message: 'The repository has no Yomorai configuration on its default branch or in the dashboard.' };
  // MODEL-014, MODEL-015: a profile the plan's default model does not document stops the review before anything runs.
  const planned = [...planProfileIssues(effective.config.models, ctx.plan ?? null), ...deploymentModelKeyIssues(effective.config.models, ctx.keyPolicy ?? null)];
  if (planned.length > 0) return { ok: false, code: 'invalid_config', message: 'Configuration is invalid: ' + formatIssues(planned) };
  const info = await ctx.github.getPullRequest(repository, prNumber);
  const changed = await ctx.github.listChangedFiles(repository, prNumber);
  const pr: PullRequestInfo = {
    repository,
    number: info.number,
    title: info.title,
    body: info.body,
    labels: info.labels,
    author: info.author,
    baseRef: info.baseRef,
    // The review is bound to its target; if the head has moved the coordinator stops the review at the next checkpoint.
    baseSha: review.target.baseSha,
    headSha,
    isFork: info.isFork,
    isDraft: info.isDraft,
    files: changed,
  };
  const source = await collectSourceFiles(
    ctx.github,
    repository,
    headSha,
    effective.config,
    changed.map((f) => f.path),
    ctx.limits,
  );
  if (source.truncated) ctx.logger.warn('source_files_truncated', { reviewId: review.id, files: Object.keys(source.files).length });
  const input: ReviewInput = { reviewId: review.id, traceId: review.traceId, target: review.target, pr, config: effective.config, isFork: review.isFork, files: source.files };
  const stored = await putVerified(ctx.inputs, new TextEncoder().encode(JSON.stringify(input)), 'application/json');
  return { ok: true, inputKey: stored.sha256, maxDurationMinutes: effective.config.budgets.limits.maxDurationMinutes };
}

export async function loadPrepared(inputs: BlobStore, inputKey: string): Promise<ReviewInput> {
  const raw = JSON.parse(new TextDecoder().decode(await readVerified(inputs, inputKey))) as ReviewInput;
  return { ...raw, config: RepoConfig.parse(raw.config) };
}

/* ---------------------------------------------------------------- deps */

/** Names of the secrets whose values are removed from logs, traces, evidence and model input. */
export const SECRET_NAMES = [
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_CLIENT_SECRET',
  'SESSION_SECRET',
  'YOMORAI_PROFILE_KEY',
  'DEEPSEEK_API_KEY',
  'MODEL_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_PUBLIC_KEY',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'PERF_RUNNER_TOKEN',
  // DEPLOYOPS-008, DEPLOYOPS-010: the setup page's token and the key of the stored App credentials.
  'SETUP_TOKEN',
  'YOMORAI_CREDENTIALS_KEY',
] as const;

/**
 * DEPLOYOPS-010: the one resolver of the App's GitHub client in a review run. The credentials may now come from
 * D1 (the setup page's stored record), so resolving can fail; every failure becomes a `YomoraiError` here, through
 * the same mapping the API uses (`configurationFailure`): a database that cannot be read is `provider_unavailable`
 * (retryable), a record that does not decrypt is `invalid_config` (permanent). Missing credentials are `null`, as
 * on main. Steps resolve the client eagerly, once, as main did.
 */
export async function githubClient(resolve: () => Promise<GitHubPort | null>): Promise<GitHubPort | null> {
  try {
    return await resolve();
  } catch (error) {
    const failure = configurationFailure(error);
    throw new YomoraiError(failure.code, failure.message, { retryable: failure.retryable, cause: error });
  }
}

/**
 * The client for a step that decides itself what a credential problem means (`prepare`, `precapture`, the
 * deployment probe, `finish`): a permanent failure is returned for the step to answer as main answers missing
 * credentials; anything else is thrown, so the step retries it.
 */
export async function stepGithub(resolve: () => Promise<GitHubPort | null>): Promise<{ github: GitHubPort | null } | { failure: { code: ErrorCode; message: string } }> {
  try {
    return { github: await githubClient(resolve) };
  } catch (error) {
    if (isPermanent(error)) return { failure: { code: (error as YomoraiError).code, message: (error as YomoraiError).message } };
    throw error;
  }
}

/**
 * A step's ports with the GitHub client resolved first (eagerly, once): ports built after the resolution carry
 * stored credentials read by it in their `secretValues`, even in an isolate that had read nothing before. Permanent
 * failures, of the resolution or of `run`, become `wrap(error)`; anything else is thrown for the step to retry.
 */
export async function withResolvedGithub<P, T>(
  resolve: () => Promise<GitHubPort | null>,
  build: (github: GitHubPort | null) => { ports: P; done: () => Promise<void> },
  run: (ports: P) => Promise<T>,
  wrap: (error: YomoraiError) => Error,
): Promise<T> {
  const github = await permanentlyFailing(() => githubClient(resolve), wrap);
  const { ports, done } = build(github);
  try {
    return await permanentlyFailing(() => run(ports), wrap);
  } finally {
    await done();
  }
}

/** The resolver a step is given: `githubClient` over the deployment's credentials, or no client for a self-test. */
export type ResolveGithub = () => Promise<GitHubPort | null>;

export { CREDENTIALS_NOT_SET };

/**
 * `prepare`: missing credentials and a permanent credential problem are answered `invalid_config`, so `fail` and
 * `finish` run; a transient problem is thrown, so the step retries. `run` gets the resolved client.
 */
export async function prepareStep(resolve: ResolveGithub, run: (github: GitHubPort) => Promise<Prepared>): Promise<Prepared> {
  const resolved = await stepGithub(resolve);
  if ('failure' in resolved) return { ok: false, code: 'invalid_config', message: resolved.failure.message };
  if (!resolved.github) return { ok: false, code: 'invalid_config', message: CREDENTIALS_NOT_SET };
  return run(resolved.github);
}

/**
 * `precapture`: missing credentials and a permanent credential problem fail the pre-capture with their reason; a
 * transient problem is thrown, so the step retries. `run` gets the client, resolved once for the whole step.
 */
export async function precaptureStep<R>(resolve: ResolveGithub, run: (github: GitHubPort) => Promise<R>): Promise<R | { status: 'failed'; reason: string }> {
  const resolved = await stepGithub(resolve);
  if ('failure' in resolved) return { status: 'failed', reason: resolved.failure.message };
  if (!resolved.github) return { status: 'failed', reason: CREDENTIALS_NOT_SET };
  return run(resolved.github);
}

export type { ProbeAnswer };

/** How long the durable wait sleeps between two deployment probes. */
export const PROBE_RETRY_MS = 10_000;

/**
 * The deployment probe. Missing credentials or a permanent credential problem probe without a client, as main
 * probes without credentials (logged as `probe_without_client`). A transient one is "not ready yet": the durable wait
 * polls again after PROBE_RETRY_MS and the next poll resolves the client afresh, until the readiness `deadline`
 * (`readinessDeadlineOf`). Any error that is not a YomoraiError counts as transient (a driver error cannot be told
 * from a bug), bounded by that deadline.
 */
export async function probeStep(resolve: ResolveGithub, logger: Logger, probe: (github: GitHubPort | null) => Promise<ProbeAnswer>, deadline: () => Promise<number>): Promise<ProbeAnswer> {
  let github: GitHubPort | null;
  try {
    github = await githubClient(resolve);
  } catch (error) {
    const code = (error as YomoraiError).code;
    if (!isPermanent(error)) {
      logger.warn('probe_credentials_unavailable', { code });
      return { ready: false, retryInMs: PROBE_RETRY_MS, deadlineMs: await deadline() };
    }
    logger.warn('probe_without_client', { code });
    github = null;
  }
  return probe(github);
}

/**
 * The final check of `finish`, after its cleanup. A transient credential problem is thrown, so the `finish` step's
 * own retries cover an outage; a permanent one gives the check up (`check_not_published`) and never throws.
 */
export async function finishStep(resolve: ResolveGithub, logger: Logger, publish: (github: GitHubPort) => Promise<unknown>): Promise<void> {
  let github: GitHubPort | null;
  try {
    github = await githubClient(resolve);
  } catch (error) {
    if (!isPermanent(error)) throw error;
    return void logger.warn('check_not_published', { code: (error as YomoraiError).code });
  }
  if (github) await publish(github);
}

export interface EnginePorts {
  store: MetadataStore;
  blobs: BlobStore;
  secrets: SecretStore;
  /** Null for an operator self-test review, which has no pull request on GitHub and publishes nowhere. */
  github: GitHubPort | null;
  browser: BrowserProvider;
  performance: PerformanceProvider | null;
  coordinator: EngineCoordinator;
  ledger: LedgerPort;
  clock: Clock;
  ids?: IdGenerator;
  logger: Logger;
  fetch: typeof fetch;
  installationId: string;
  secretValues: string[];
  /** String settings of the deployment (trace destination and the like). */
  settings: Record<string, string | undefined>;
  dashboardUrl: string | null;
  /** GH-008: the capability URL of a stored comment crop; absent or null when this host serves no images. */
  commentImageUrl?: ((ref: CommentImageRef) => Promise<string | null>) | null;
  /** The Workers AI binding, used for a `workers-ai` model when no API token is configured. */
  ai?: WorkersAiBindingLike | null;
  models?: { visual: ModelProvider | null; reasoning: ModelProvider | null };
  sleep?: (ms: number) => Promise<void>;
  /** Contexts of one browser in flight at once (BROWSER-009). */
  executionPool?: number;
  /** VISUAL-006: compare screenshots inside the browser, so the step's CPU stays within the Worker limit. */
  comparePixelsInBrowser?: boolean;
}

/**
 * MODEL-015: a repository that configures no models gets the defaults of the installation's plan
 * (`YOMORAI_PLAN`: `free` or `paid`); without a plan setting, none.
 */
export function withPlan<T extends { config: RepoConfig }>(p: Pick<EnginePorts, 'settings'>, input: T): T {
  return { ...input, config: { ...input.config, models: withPlanDefaults(input.config.models, planOf(p.settings)) } };
}

async function modelFor(
  role: Pick<ModelRole, 'provider' | 'model' | 'endpoint' | 'apiKeySecret'> | undefined,
  name: string,
  p: EnginePorts,
  gateway?: RepoConfig['models']['gateway'],
): Promise<ModelProvider | null> {
  if (!role) return null;
  try {
    // DASH-014: the same resolution the dashboard's model test uses.
    return await deploymentModelProvider(
      role,
      { secrets: p.secrets, fetch: p.fetch, cloudflareAccountId: p.settings.CLOUDFLARE_ACCOUNT_ID, ai: p.ai, policy: deploymentKeyPolicy(p.settings) },
      gateway,
    );
  } catch (error) {
    // The review still runs on deterministic analysis alone; the report says no model took part.
    p.logger.error('model_not_available', {
      role: name,
      model: role.model,
      errorCode: error instanceof YomoraiError ? error.code : 'internal',
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** `EngineDeps` for one review, built from the deployment's ports and the review's configuration. */
export async function engineDeps(p: EnginePorts, config: RepoConfig): Promise<EngineDeps> {
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ids = p.ids ?? randomIds;
  // MODEL-004: every model key this review may read, under whatever name the configuration gives it, is redacted
  // like the deployment's own secrets: here, and by loggers and stores this isolate built before.
  const keyValues = await modelKeyValues(config.models, p.secrets);
  rememberRedactedValues(keyValues);
  const secretValues = [...new Set([...p.secretValues, ...keyValues])];
  const redactor = createRedactor(secretValues);
  const exporter = exporterFromEnv(p.settings, p.fetch);
  // LIFE-016, LIFE-017: an invalid sampling or content setting falls back (documented) and is logged.
  for (const problem of traceLimitsFromEnv(p.settings).problems) p.logger.warn('trace_setting_invalid', { detail: problem });
  const tracer = createTracer({
    exporter,
    redact: (text) => redactor.redact(text),
    // LIFE-012: a trace that cannot be exported never fails a review.
    onError: (error) => p.logger.warn('trace_export_failed', { error: error instanceof Error ? error.message : String(error) }),
  });
  const auth = createAuthResolver({
    config,
    store: p.store,
    secrets: p.secrets,
    browser: p.browser,
    coordinator: p.coordinator,
    audit: async (record) => void (await p.store.appendAudit(record)),
    humanAuth: null,
    clock: p.clock,
    sleep,
    analysis: config.analysis,
  });
  return {
    store: p.store,
    blobs: p.blobs,
    secrets: p.secrets,
    github: p.github,
    browser: p.browser,
    performance: p.performance,
    // MODEL-011: each role's fallback model, when configured; MODEL-013: the gateway, when configured.
    models: p.models ?? {
      visual: await modelFor(config.models.visual, 'visual', p, config.models.gateway),
      reasoning: await modelFor(config.models.reasoning, 'reasoning', p, config.models.gateway),
      visualFallback: await modelFor(config.models.visual?.fallback, 'visual fallback', p, config.models.gateway),
      reasoningFallback: await modelFor(config.models.reasoning?.fallback, 'reasoning fallback', p, config.models.gateway),
      // CLASS-020: the intent linker, when configured or defaulted by the plan.
      linker: await modelFor(config.models.linker, 'linker', p, config.models.gateway),
      linkerFallback: await modelFor(config.models.linker?.fallback, 'linker fallback', p, config.models.gateway),
    },
    coordinator: p.coordinator,
    ledger: p.ledger,
    auth,
    // GH-003: publication happens here, in the orchestrator, with the installation token; the engine calls it only with the coordinator's permit.
    publish: p.github ? publisher(p.github, { dashboardUrl: p.dashboardUrl, ...(p.commentImageUrl ? { imageUrlFor: p.commentImageUrl } : {}) }) : async () => {},
    ...(p.github && p.commentImageUrl ? { commentImages: true } : {}),
    clock: p.clock,
    ids,
    sleep,
    fetch: p.fetch,
    logger: p.logger,
    // LIFE-011: per-stage counters and durations for this run.
    metrics: new Metrics(),
    ...(exporter ? { tracer } : {}),
    // VERIFY-013: review scores on the trace when Langfuse is configured.
    scores: scoreExporterFromEnv(p.settings, p.fetch),
    installationId: p.installationId,
    secretValues,
    ...(p.executionPool ? { concurrency: { executions: p.executionPool } } : {}),
    ...(p.comparePixelsInBrowser ? { comparePixelsInBrowser: true } : {}),
    generateTests: createTestGenerator({ store: p.store, blobs: p.blobs, browser: p.browser, ids, clock: p.clock, auth, ...(p.executionPool ? { concurrency: p.executionPool } : {}) }),
  };
}

/** Run (or resume) the prepared review. */
export async function runPrepared(p: EnginePorts, inputs: BlobStore, inputKey: string): Promise<Pick<ReviewOutcome, 'status' | 'reason'>> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input);
  // Only a small value leaves the step: the report itself is in the database (Workflows limit step results to 1 MiB).
  return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/* ------------------------------------------------- Workflow steps (LIFE-013) */

/** Codes of failures that no retry can fix (LIFE-014). */
export const PERMANENT_CODES = new Set<string>(['invalid_config', 'not_authorized', 'stale_review', 'invalid_input', 'origin_not_allowed', 'deployment_identity_mismatch']);

/** A permanent failure, for the step runtime to end the Workflow without retries (`NonRetryableError`). */
export function isPermanent(error: unknown): boolean {
  return error instanceof YomoraiError && PERMANENT_CODES.has(error.code);
}

/** A thrown permanent error becomes `wrap(error)` (the Workflows `NonRetryableError`); others pass unchanged. */
export async function permanentlyFailing<T>(run: () => Promise<T>, wrap: (error: YomoraiError) => Error): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw isPermanent(error) ? wrap(error as YomoraiError) : error;
  }
}

/** Run the prepared review up to and including `stage`. */
export async function runPreparedUntil(
  p: EnginePorts,
  inputs: BlobStore,
  inputKey: string,
  stage: StageName,
  modelSignal?: AbortSignal,
): Promise<{ status: ReviewOutcome['status']; reason?: string }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  // MODEL-016: the step's model calls stop at the stage deadline.
  const outcome = await runReview(await engineDeps(p, input.config), input, { until: stage, ...(modelSignal ? { modelSignal } : {}) });
  return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/** PERF-006: the performance measurement as its own step, once the deployments are known. */
export async function runPreparedPerformance(p: EnginePorts, inputs: BlobStore, inputKey: string): Promise<{ status: ReviewOutcome['status']; reason?: string }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input, { performance: true });
  return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/** VISUAL-008: the visual description step, beside classification; the verdict does not wait for it. */
export async function runPreparedVision(p: EnginePorts, inputs: BlobStore, inputKey: string, modelSignal?: AbortSignal): Promise<{ status: ReviewOutcome['status']; reason?: string }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input, { vision: true, ...(modelSignal ? { modelSignal } : {}) });
  return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/**
 * The scenarios the plan stage chose: the engine runs every stage up to it not recorded yet (intent analysis and the
 * planning itself the first time, nothing again later) and returns them, with whether the review goes on.
 */
export async function plannedScenarios(
  p: EnginePorts,
  inputs: BlobStore,
  inputKey: string,
  modelSignal?: AbortSignal,
): Promise<{ scenarios: Scenario[]; config: RepoConfig; status: ReviewOutcome['status']; reason?: string }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input, { until: 'plan_scenarios', ...(modelSignal ? { modelSignal } : {}) });
  return { scenarios: outcome.planned ?? [], config: input.config, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/** MODEL-007: the intent model call, from the pull request alone, beside the deployment probes and discovery. */
export async function runPreparedIntent(p: EnginePorts, inputs: BlobStore, inputKey: string, modelSignal?: AbortSignal): Promise<{ status: ReviewOutcome['status']; reason?: string }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input, { intent: true, ...(modelSignal ? { modelSignal } : {}) });
  return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/** One batch step: the scenarios' executions and comparisons, recorded; what their visits found. */
export async function runPreparedBatch(
  p: EnginePorts,
  inputs: BlobStore,
  inputKey: string,
  scenarios: Scenario[],
  generation: string,
): Promise<{ derived: Record<string, Scenario[]>; ranDerived: string[]; status: ReviewOutcome['status'] }> {
  const input = withPlan(p, await loadPrepared(inputs, inputKey));
  const outcome = await runReview(await engineDeps(p, input.config), input, { batch: { scenarios, generation } });
  return { derived: outcome.derived ?? {}, ranDerived: outcome.ranDerived ?? [], status: outcome.status };
}

/**
 * When the durable wait for deployments ends: the longer of the two readiness timeouts after `anchorMs`, the time of
 * the first probe (which runs after `prepare` and the steps before it). Computed once, inside the first probe's step,
 * and recorded with its answer.
 */
export const readinessDeadline = (config: RepoConfig, anchorMs: number): number =>
  anchorMs + Math.max(config.environments.preview.readiness.timeoutSeconds, config.environments.production.readiness.timeoutSeconds) * 1000;

/** The readiness deadline of a prepared review whose first probe runs at `anchorMs`. */
export async function probeDeadline(inputs: BlobStore, inputKey: string, anchorMs: number): Promise<number> {
  return readinessDeadline((await loadPrepared(inputs, inputKey)).config, anchorMs);
}

/**
 * The readiness deadline in its one form, for the probe and the deployment check alike: the value the first probe
 * recorded (`recordedMs`, given by `runReviewSteps` to every later probe, on every replay), or, for the first probe,
 * `compute()`, called at most once.
 */
export function readinessDeadlineOf(recordedMs: number | undefined, compute: () => Promise<number>): () => Promise<number> {
  let computed: Promise<number> | undefined;
  return () => (recordedMs !== undefined ? Promise.resolve(recordedMs) : (computed ??= compute()));
}

/**
 * Are both deployments ready? One check, no waiting: discovery is run with a sleep that ends the check,
 * and the Workflow sleeps durably before the next one (LIFE-013).
 */
export async function probeDeployments(
  p: Pick<EnginePorts, 'github' | 'secrets' | 'fetch' | 'clock'>,
  inputs: BlobStore,
  inputKey: string,
  /** The readiness deadline (`readinessDeadlineOf`). */
  deadline: () => Promise<number>,
): Promise<ProbeAnswer> {
  const input = await loadPrepared(inputs, inputKey);
  const { target, config } = input;
  // Deployments given with the input (an operator self-test) are not discovered; without GitHub the stage decides.
  if (input.deployments || !p.github) return { ready: true };
  const github = p.github;
  const deadlineMs = await deadline();
  class NotYet extends Error {}
  for (const environment of ['preview', 'production'] as const) {
    try {
      await discoverDeployment(
        {
          repository: target.repository,
          prNumber: target.prNumber,
          headSha: target.headSha,
          baseSha: target.baseSha,
          environment,
          config: config.environments[environment],
          github,
          secrets: p.secrets,
          fetch: p.fetch,
        },
        {
          clock: p.clock,
          sleep: async () => {
            throw new NotYet();
          },
        },
      );
    } catch (error) {
      if (error instanceof NotYet) return { ready: false, retryInMs: PROBE_RETRY_MS, deadlineMs };
      // Anything else is decided by the stage itself, which records it properly.
      return { ready: true };
    }
  }
  return { ready: true };
}
