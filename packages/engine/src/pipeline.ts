import {
  CLASSIFY_BATCH,
  describeVisual,
  inferIntent,
  measuredLimit,
  PROMPT_VERSIONS,
  proposeClassifications,
  proposeIntentLinks,
  resolveProfile,
  type CallHooks,
  type LinkCandidate,
  type ModelIoRecord,
  type TaskContext,
} from '@yomorai/ai';
import { compareAxe, compareAxTree, compareDom, compareFocusOrder, matchNodes, pageOf, placeObservation } from '@yomorai/analysis-dom';
import { comparePerformance } from '@yomorai/analysis-perf';
import { compareRuntime, compareSteps } from '@yomorai/analysis-runtime';
import { collectMasks, compareVisual, compareVisualWith, thirdPartyDiffers, type CompareVisualInput, type ThirdPartyDifference } from '@yomorai/analysis-visual';
import { createEvidenceSink, persistExecution } from '@yomorai/browser';
import {
  affectsVerdict,
  assertPriced,
  buildFinding,
  conclude,
  decide,
  linkAndDecide,
  DEFAULT_PRICES,
  gateFixesOutcome,
  meterMicros,
  modelCallEstimateMicros,
  modelCallMicros,
  preloadedResults,
  priceBook,
  readSpendView,
  runStage,
  settleOperation,
  scopesFor,
  skipStage,
  usageEvents,
  validVisualDescriptions,
  type LinkCallResult,
  type StageHost,
  type StageResult,
  type UsageLine,
  type VerifiedLink,
} from '@yomorai/core';
import { discoverDeployment } from '@yomorai/deployments';
import { analyzePullRequest, matchRoutePath, routeNotChangedReason, routesFromSitemap } from '@yomorai/intent';
import { applyGuardedStep, countsAsPartial, deriveFromPage, equivalence, limitDerived, planScenarios, profileFor, runnableIn, viewportProfiles, type KnownRoute } from '@yomorai/scenarios';
import {
  Box as BoxSchema,
  AxeResult,
  AxTree,
  ResourceTiming,
  DomSnapshot,
  FocusOrder,
  RuntimeEvents,
  StepOutcomes,
  YomoraiError,
  concreteOrigins,
  type ClassificationProposal,
  type Deployment,
  type Environment,
  type EvidenceGap,
  type EvidenceKind,
  type Finding,
  type IntentLinkProposalRecord,
  type IntentRecord,
  type Observation,
  type PerfComparison,
  type PerfMeasurement,
  type ReviewReport,
  type Scenario,
  type SpendEntry,
  type SpendEntryInput,
  type SpendStatus,
  type StageName,
  type VisualDescription,
  type Category,
} from '@yomorai/schemas';
import { createRedactor, sha256Hex, utf8 } from '@yomorai/security';
import { expiryFor, readVerified } from '@yomorai/storage';
import { noopTracer, scoreRecords, stableSpanId, type Score, type Span } from '@yomorai/telemetry';
import { ALL_CATEGORIES, DEFAULT_EXECUTION_POOL, type EngineDeps, type ReviewInput, type RunRef, type ScenarioRuns } from './context.ts';
import { chooseDerived, derivationPlan, sureDerived } from './derive.ts';
import { blockedAuditRecords, describeNavigationFailure } from './navigation.ts';
import { derivedIds, mapLimit, Semaphore } from './pool.ts';
import { aggregateObservations } from './aggregate.ts';
import { matchMemory, proposeNoiseCandidates } from './memory.ts';
import { baselineCacheKey, cacheEntryFor, productionCommitNow, reuseBaseline } from './baseline-cache.ts';
import { describeEach, parseDom } from './vision-items.ts';
import { commentImagesFor, wantsCommentImages } from './comment-images.ts';
import { sensitiveBoxes } from './redact-image.ts';
import { attemptMeasurement, performanceStatus, type PerfStageSummary } from './perf.ts';

/**
 * The review pipeline (design D2): twelve durable stages. Each stage returns a
 * small JSON value that is stored, so a restarted orchestrator resumes at the
 * first unfinished stage (LIFE-008). Bulky data lives in the evidence store.
 *
 * Deterministic work comes first. A model is used in three places only, and
 * what it returns is checked by the classification gate before it counts.
 */

export interface ReviewOutcome {
  /** `paused`: the run stopped where `RunOptions` asked it to; the review itself goes on in a later call. */
  status: 'succeeded' | 'stopped' | 'failed' | 'paused';
  reason?: string;
  report: ReviewReport | null;
  /** With `until: 'plan_scenarios'`: the planned scenarios. */
  planned?: Scenario[];
  /** With `batch`: what each visit of the batch found (SCEN-007), by visit id. */
  derived?: Record<string, Scenario[]>;
  /**
   * With `batch`: the derived scenarios the batch ran itself, beside its visits' production passes, because they
   * run whatever the other visits find (SCEN-010): ids, in the order their visits found them.
   */
  ranDerived?: string[];
}

/**
 * How much of a review one call runs (LIFE-013). Without options the whole review runs. The Workflow runs
 * one stage per step (`until`), and the browser work as batch steps (`batch`) before the browser stages.
 */
export interface RunOptions {
  until?: StageName;
  batch?: { scenarios: Scenario[]; generation: string };
  /**
   * PERF-006: run only the performance measurement (after the deployments are known), as its own durable
   * step beside the browser work. Without this, a whole-review run starts it in the background.
   */
  performance?: true;
  /**
   * MODEL-007: make only the intent model call, from the pull request alone, as its own durable step beside
   * deployment discovery, and record its answer (or why there is none) for the intent stage, which then makes no call.
   * Nothing is done when the stage would not use it: no reasoning model, sitemap discovery (the known routes come
   * from the preview), or the stage already recorded.
   */
  intent?: true;
  /**
   * VISUAL-008: run only the visual description (after the comparison), as its own durable step beside
   * classification. Without this, a whole-review run starts it in the background.
   */
  vision?: true;
  /**
   * MODEL-016: the stage's deadline for model calls. When it aborts, calls still running stop and fail as
   * `provider_unavailable`, so what they were deciding is decided by the rules and recorded as an evidence gap, and
   * the stage finishes inside its step instead of failing it.
   */
  modelSignal?: AbortSignal;
}

interface DeploymentsResult {
  production: Deployment;
  preview: Deployment;
  baseline: ReviewReport['baseline'];
}

/** What classification produces: findings, and what intent linking recorded (CLASS-020). */
interface ClassifyResult {
  findings: Finding[];
  unassessed: number;
  /** Link proposal calls that were not made or not answered (CLASS-020). */
  gaps?: EvidenceGap[];
  /** Every link a model proposed, accepted or refused (CLASS-020). */
  linkProposals?: IntentLinkProposalRecord[];
}

/** CLASS-007: the gate rules that say a difference was decided without a model's assessment (MODEL-003, -009, -016). */
const NO_ASSESSMENT_RULES = new Set(['no_assessment', 'invalid_model_output', 'model_output_truncated', 'model_refused', 'provider_unavailable']);
/** CLASS-020: why a linker call was not made or not answered; each is recorded as an evidence gap. */
/** MODEL-007: the part of the intent stage where a host's intent step records the model's answer. */
const INTENT_PART = 'inferred';
type InferredIntent = { value: Awaited<ReturnType<typeof inferIntent>>['value']; io: ModelIoRecord | null } | { failed: { code: string; message: string } };

const LINK_CALL_FAILURES = new Set([
  'budget_exhausted',
  'unpriced_operation',
  'invalid_model_output',
  'model_unavailable',
  'model_output_truncated',
  'model_refused',
  'prompt_blocked',
  'provider_unavailable',
]);
/** MODEL-003, MODEL-009, MODEL-016: model failures that leave an advisory step without a model's answer, never fail a review. */
const ADVISORY_FAILURES = ['invalid_model_output', 'model_unavailable', 'model_output_truncated', 'model_refused', 'provider_unavailable'];

const dec = new TextDecoder();
const MAX_VISUAL_ITEMS = 8;

/**
 * VISUAL-007: whether a visual difference needs the vision model. A change of a matched element's geometry
 * (where it is, how large it is, its spacing, the page's size), alone or merged with other geometry changes
 * of the same element, is fully stated by the recorded boxes of both
 * DOM snapshots; colour, typography, image content, overlap and pixels without a matched element are not.
 */
const GEOMETRY_KINDS = new Set(['layout_shift', 'size_change', 'spacing_change', 'document_size_change']);
export const needsVision = (o: Pick<Observation, 'kind' | 'facts'>): boolean => {
  const merged = Array.isArray(o.facts.alsoChanged) ? (o.facts.alsoChanged as { kind?: unknown }[]).map((x) => String(x.kind)) : [];
  return [o.kind, ...merged].some((k) => !GEOMETRY_KINDS.has(k));
};
const EXECUTION_BUDGET_SECONDS = 90;
/** Evidence one execution may store, for its reservation. */
const EXECUTION_STORAGE_BYTES = 50_000_000;
/**
 * BROWSER-017, CLASS-010: the second production pass starts when the first has finished or this long after
 * the first started, whichever comes first, so the two captures stay apart in time while overlapping.
 */
export const PRODUCTION_PASS_GAP_MS = 1000;

export async function runReview(deps: EngineDeps, input: ReviewInput, opts: RunOptions = {}): Promise<ReviewOutcome> {
  const { config, reviewId, target } = input;
  const redactor = createRedactor(deps.secretValues);
  const prices = config.budgets.prices ?? DEFAULT_PRICES;
  const tracer = deps.tracer ?? noopTracer;
  const root = tracer.startTrace({
    traceId: input.traceId,
    rootSpanId: await stableSpanId(input.traceId, 'root'),
    name: 'review ' + target.repository + '#' + target.prNumber,
    sessionId: target.repository + '#' + target.prNumber,
    tags: ['yomorai'],
    metadata: { reviewId, headSha: target.headSha, repository: target.repository },
    input: { repository: target.repository, prNumber: target.prNumber, headSha: target.headSha, baseSha: target.baseSha },
  });
  const log = deps.logger.child({ traceId: input.traceId, reviewId });
  /** LIFE-013: the finished stages this run needs are read at once, not one read per stage. */
  const results = preloadedResults(deps.store, reviewId);
  const host: StageHost = {
    coordinator: deps.coordinator,
    results,
    clock: deps.clock,
    sleep: deps.sleep,
    logger: log,
    metrics: deps.metrics,
    trace: root,
    deadlineMs: deps.clock.now() + config.budgets.limits.maxDurationMinutes * 60_000,
  };
  const wants = (c: Category) => !input.only?.categories || input.only.categories.includes(c);
  /** BUDGET-001: usage is recorded as it happens, so a restarted review keeps what it already spent. */
  const addUsage = async (lines: UsageLine[]) => {
    const events = usageEvents({ reviewId, lines, prices, clock: deps.clock, ids: deps.ids });
    if (events.length) await deps.store.appendUsage(events, target.repository);
  };

  /* --------------------------------------------------------------- budget */

  const scopes = () => scopesFor({ reviewId, repository: target.repository, installationId: deps.installationId, nowMs: deps.clock.now(), budgets: config.budgets });
  /** BUDGET-007: the dated price table every cost of this review is computed from. */
  const book = priceBook(config.budgets.prices ?? null);
  const entryBase = { reviewId, repository: target.repository, installationId: deps.installationId, priceTableVersion: book.version };
  const reserveMicros = async (opId: string, micros: number, what: string) => {
    const r = await deps.ledger.reserve({ opId, reviewId, amountUsd: Math.max(1, micros) / 1_000_000, scopes: scopes() });
    if (!r.ok)
      throw new YomoraiError(
        'budget_exhausted',
        'The ' + r.scope.split(':')[0] + ' budget cannot cover ' + what + ' (needs up to $' + r.requestedUsd.toFixed(4) + ', $' + r.remainingUsd.toFixed(4) + ' left).',
      );
  };
  /** BUDGET-006: the ledger entries of an operation, then its settlement with exactly their sum. */
  const settleWith = (opId: string, entries: SpendEntryInput[]): Promise<number> => settleOperation(deps, opId, entries);
  /**
   * Independent writes at once: the result of the last, once all have settled; the first failure, in the order given,
   * is thrown, as it would have been had they run one after another.
   */
  const allOf = async <T>(...writes: [...Promise<unknown>[], Promise<T>]): Promise<T> => {
    const settled = await Promise.allSettled(writes);
    for (const x of settled) if (x.status === 'rejected') throw x.reason;
    return (settled.at(-1) as PromiseFulfilledResult<T>).value;
  };
  const METER_CATEGORY = { browser_seconds: 'browser', perf_runner_seconds: 'performance_runner', storage_bytes: 'storage' } as const;
  /** A metered non-model quantity as a priced ledger entry (BUDGET-006, BUDGET-007). */
  const meterEntry = (opId: string, stage: StageName | null, line: UsageLine, status: SpendStatus): SpendEntryInput => {
    const category = METER_CATEGORY[line.meter as keyof typeof METER_CATEGORY];
    const quantity = line.meter === 'storage_bytes' ? { unit: 'bytes' as const, amount: Math.round(line.quantity) } : { unit: 'ms' as const, amount: Math.round(line.quantity * 1000) };
    return {
      ...entryBase,
      opId,
      category,
      stage,
      purpose: line.meter,
      provider: line.subject,
      model: null,
      effort: null,
      tokens: null,
      quantity,
      latencyMs: quantity.unit === 'ms' ? quantity.amount : null,
      status,
      cached: false,
      costMicros: meterMicros(book, category, quantity.amount),
      profile: null,
    };
  };
  /**
   * BUDGET-002/003/006: reserve the estimated maximum, run, record what was used in the spend ledger and
   * settle with exactly the sum of those entries.
   * LIFE-014: an operation is keyed by stable identifiers (review, stage, scenario, environment, pass,
   * batch), never by a counter, so a retried stage reserves and settles each operation under the key its
   * first attempt used: a reservation the first attempt left open is settled by the retry, not held twice.
   */
  async function metered<T>(name: string, stage: StageName | null, estimateMicros: number, run: () => Promise<{ value: T; lines: UsageLine[] }>): Promise<T> {
    const opId = reviewId + ':' + name;
    await reserveMicros(opId, estimateMicros, name);
    let outcome: { value: T; lines: UsageLine[] };
    try {
      outcome = await run();
    } catch (error) {
      // What a failed operation used is not known here; it is recorded at zero, with its status.
      await settleWith(opId, [
        {
          ...entryBase,
          opId,
          category: name.startsWith('perf:') ? 'performance_runner' : 'browser',
          stage,
          purpose: name.split(':')[0]!,
          provider: 'unknown',
          model: null,
          effort: null,
          tokens: null,
          quantity: null,
          latencyMs: null,
          status: 'error',
          cached: false,
          costMicros: 0,
          profile: null,
        },
      ]);
      throw error;
    }
    const lines = outcome.lines.filter((l) => l.quantity > 0);
    // BUDGET-001, BUDGET-006: the usage record and the settlement (its ledger entries first) are independent writes.
    await allOf(
      addUsage(lines),
      settleWith(
        opId,
        lines.map((l) => meterEntry(opId, stage, l, 'ok')),
      ),
    );
    return outcome.value;
  }
  /** Stored evidence written outside a browser execution is metered on its own (BUDGET-006). */
  const meterStorage = (key: string, stage: StageName | null, bytes: number) =>
    metered('storage:' + key, stage, meterMicros(book, 'storage', bytes), async () => ({ value: undefined, lines: [{ meter: 'storage_bytes' as const, subject: 'evidence', quantity: bytes }] }));

  /**
   * Hooks for one model operation (`intent`, `classify:b2`, ...); each attempt (MODEL-003, MODEL-009) is
   * reserved on its own, priced from the table, and recorded as a ledger entry with its tokens, profile,
   * latency, status and cache use. An unpriced model is refused before any call (BUDGET-007).
   */
  const modelHooks = (name: string, stage: StageName): CallHooks => {
    let tries = 0;
    return {
      reserve: async (e) => {
        const opId = reviewId + ':model:' + name + ':' + ++tries;
        await reserveMicros(opId, modelCallEstimateMicros(book, e.provider, e.model, e.inputTokens, e.outputTokens), 'a model call');
        return opId;
      },
      settle: async (opId, u) => {
        if (!opId) return;
        const tokens = { input: u.usage.inputTokens, cachedInput: u.usage.cachedInputTokens, output: u.usage.outputTokens, reasoning: u.usage.reasoningTokens };
        const usage = addUsage([
          { meter: 'model_input_tokens', subject: u.model, quantity: u.usage.inputTokens },
          { meter: 'model_output_tokens', subject: u.model, quantity: u.usage.outputTokens },
        ]);
        return allOf(
          usage,
          settleWith(opId, [
            {
              ...entryBase,
              opId,
              category: 'model',
              stage,
              purpose: u.callSite,
              provider: u.provider,
              model: u.model,
              effort: u.profile.effort,
              tokens,
              quantity: null,
              latencyMs: u.latencyMs,
              status: u.status,
              cached: u.cached,
              costMicros: modelCallMicros(assertPriced(book, u.provider, u.model), tokens),
              profile: u.profile,
            },
          ]),
        );
      },
    };
  };
  /** MODEL-014: the profile of a call site; MODEL-011: the role's fallback model, if any. */
  const taskContext = (provider: NonNullable<EngineDeps['models']['reasoning']>, site: 'intent' | 'visual' | 'classify' | 'intent_link', name: string, stage: StageName, span?: Span): TaskContext => {
    const role = site === 'visual' ? config.models.visual : site === 'intent_link' ? config.models.linker : config.models.reasoning;
    const fallback = site === 'visual' ? deps.models.visualFallback : site === 'intent_link' ? deps.models.linkerFallback : deps.models.reasoningFallback;
    const profile = resolveProfile(config.models, site, provider.model, role);
    return {
      provider,
      redactor,
      maxRetries: config.models.maxRetries,
      retention: config.models.retention,
      maxOutputTokens: role?.maxOutputTokens ?? measuredLimit(site, provider.model, profile.effort),
      profile,
      repair: resolveProfile(config.models, 'repair', provider.model, role),
      fallback: fallback ? { provider: fallback, profile: resolveProfile(config.models, 'fallback', fallback.model, null) } : null,
      ...(config.models.gateway ? { cacheTtlSeconds: config.models.gateway.cacheTtlSeconds } : {}),
      hooks: modelHooks(name, stage),
      span,
      ...(opts.modelSignal ? { signal: opts.modelSignal } : {}),
    };
  };

  /* ------------------------------------------------------------- evidence */

  const expiresAt = (kind: EvidenceKind) => expiryFor(kind, config.retention, deps.clock.now());
  /** STORE-006: evidence of reused production captures belongs to the originating review but counts here too. */
  const reusedEvidence = new Set<string>();
  const evidenceIds = async () => new Set([...(await deps.store.listEvidence(reviewId)).map((e) => e.id), ...reusedEvidence]);
  const bytesOf = async (evidenceId: string | undefined): Promise<Uint8Array | null> => {
    if (!evidenceId) return null;
    const item = await deps.store.getEvidence(evidenceId);
    // STORE-002: evidence is read back through its hash; a mismatch is an integrity failure, not data.
    return item ? readVerified(deps.blobs, item.sha256) : null;
  };
  const jsonOf = async <T>(evidenceId: string | undefined, parse: (v: unknown) => T): Promise<T | null> => {
    const b = await bytesOf(evidenceId);
    return b ? parse(JSON.parse(dec.decode(b))) : null;
  };
  /**
   * Several evidence reads at once, results in the order asked. The first failure in that order is rethrown
   * after every read has settled, as it would have been had they been read one after another.
   */
  const readAll = <const T extends readonly (() => Promise<unknown>)[]>(reads: T) =>
    mapLimit(reads, reads.length, (read) => read()) as Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }>;
  const none = async () => null;
  /** The DOM snapshot among an observation's evidence ids, if it has one; its row is read once. */
  const domOf = async (evidence: string[]): Promise<DomSnapshot | null> => {
    for (const id of evidence) {
      const item = await deps.store.getEvidence(id);
      if (item?.kind === 'dom_snapshot') return parseDom(await readVerified(deps.blobs, item.sha256));
    }
    return null;
  };
  async function storeJson(
    kind: EvidenceKind,
    value: unknown,
    meta: {
      environment: Environment;
      route: string;
      viewport: string;
      scenarioId: string;
      checkpoint: string;
      deployment: Deployment;
      contentType?: string;
      bytes?: Uint8Array;
      ids?: { next(prefix: string): string };
    },
  ): Promise<string> {
    const id = (meta.ids ?? deps.ids).next('ev');
    const data = meta.bytes ?? utf8(JSON.stringify(redactor.redactValue(value)));
    const sha256 = await sha256Hex(data);
    // The object, then its record; the storage is metered beside them (BUDGET-006).
    const write = async () => {
      await deps.blobs.put(sha256, data, meta.contentType ?? 'application/json');
      await deps.store.putEvidence({
        id,
        reviewId,
        kind,
        sha256,
        bytes: data.byteLength,
        contentType: meta.contentType ?? 'application/json',
        metadata: {
          repository: target.repository,
          prNumber: target.prNumber,
          commitSha: meta.deployment.sha ?? target.headSha,
          deploymentId: meta.deployment.deploymentId,
          environment: meta.environment,
          route: meta.route,
          viewport: meta.viewport,
          browserProvider: 'engine',
          browserVersion: 'n/a',
          timestamp: new Date(deps.clock.now()).toISOString(),
          scenarioId: meta.scenarioId,
          executionId: 'engine',
          checkpoint: meta.checkpoint,
          pass: 1,
          attempt: 1,
        },
        expiresAt: expiresAt(kind),
      });
    };
    await allOf(write(), meterStorage(id, kind === 'diff_mask' ? 'compare' : kind === 'lighthouse' ? 'measure_performance' : null, data.byteLength));
    return id;
  }
  /**
   * Model I/O records, stored at once, each its own evidence. LIFE-014: their ids derive from the operation's key (the
   * stage attempt and the call, `classify:3:classify`, `classify:3:intent_link:<scenario>`), in the order given, never
   * from the shared counter: calls that finish in another order store the same ids. Every key names one call of one
   * attempt, so no two writes share an id.
   */
  const saveModelIo = async (io: ModelIoRecord[], d: DeploymentsResult, key: string) => {
    if (config.models.retention === 'none') return;
    const ids = derivedIds(reviewId + '|model_io|' + key);
    await allOf(
      ...io.map((record) =>
        storeJson('model_io', record, { environment: 'preview', route: '/', viewport: 'none', scenarioId: 'model', checkpoint: record.task.replace(/[^a-z]+/gi, '-'), deployment: d.preview, ids }),
      ),
      Promise.resolve(),
    );
  };
  /**
   * A token of this run of the engine, for keys of operations outside a stage attempt (the performance findings'
   * classification): another run gets another one, so its writes never collide with this one's.
   */
  let runToken: string | null = null;
  const thisRun = () => (runToken ??= deps.ids.next('run'));

  /* ------------------------------------------------------------ execution */

  const profiles = viewportProfiles(config);
  let affectedPaths: string[] = [];
  const intentPaths = () => affectedPaths;
  let changeScope: IntentRecord['changeScope'];
  /**
   * SCEN-011 (opt-in): why derived scenarios do not run on this route (no changed file is in its import
   * graph, and the change is not global), or null when they do. /products/3 matches the scope's /products/:id.
   */
  const notChangedReason = (path: string): string | null => {
    if (config.budgets.limits.deriveOn === 'changed_routes') {
      const why = routeNotChangedReason(path, changeScope);
      if (why) return why + ' (budgets.limits.deriveOn: changed_routes)';
    }
    // SCEN-015: a page visited only because a stylesheet or design tokens may change how every page looks is checked
    // by its visit; its links and controls run only where the change reaches. A code, configuration or unplaceable
    // change may break them anywhere, so there they run.
    if (changeScope?.allRoutes && changeScope.styleOnly === true && !reachedOrCritical(path))
      return 'this page is visited only because a stylesheet change may alter how every page looks; its links and controls are not run';
    return null;
  };
  /** Routes the import graph reached, configured critical routes and configured scenarios' routes. */
  const reachedOrCritical = (path: string): boolean =>
    affectedPaths.some((r) => r === path || ((r.includes(':') || r.includes('*')) && matchRoutePath(r, path) >= 0)) ||
    config.routes.include.some((r) => r.critical && r.path === path) ||
    config.scenarios.some((sc) => sc.route === path);

  /** One browser execution as later stages see it. `dom` stays in memory; the stored record keeps its evidence id. */
  interface ExecOut {
    ref: RunRef;
    gaps: EvidenceGap[];
    domEvidence: string | null;
    dom?: DomSnapshot | null;
  }

  async function execute(
    scenario: Scenario,
    environment: Environment,
    d: DeploymentsResult,
    opts: {
      pass: number;
      attempt: number;
      stopBefore: number | null;
      guardPreview: boolean;
      key: string;
      seed: string;
      signal: AbortSignal;
      span?: Span;
      onStart?: () => void;
      onNavigated?: (succeeded: boolean) => void;
    },
  ): Promise<ExecOut> {
    const deployment = d[environment];
    const env = config.environments[environment];
    // Identifiers derive from the execution's own key, so concurrent executions get the same identifiers
    // whatever order they finish in, and the report does not depend on scheduling.
    const ids = derivedIds(opts.seed);
    const executionId = 'ex_' + ids.token;
    const profileId = profileFor(scenario, environment, config);
    const auth = profileId && deps.auth ? await deps.auth.stateFor({ reviewId, repository: target.repository, environment, profileId, baseUrl: deployment.url, executionId }) : null;
    const span = opts.span?.child('browser: ' + scenario.name + ' (' + environment + ')', {
      type: 'tool',
      input: { scenario: scenario.id, viewport: scenario.viewport, environment, pass: opts.pass },
    });
    // The reservation covers the browser time and the evidence the execution stores.
    const estimate = meterMicros(book, 'browser', EXECUTION_BUDGET_SECONDS * 1000) + meterMicros(book, 'storage', EXECUTION_STORAGE_BYTES);
    const provenance = {
      reviewId,
      repository: target.repository,
      prNumber: target.prNumber,
      commitSha: deployment.sha ?? (environment === 'preview' ? target.headSha : target.baseSha),
      deploymentId: deployment.deploymentId,
      route: scenario.route,
      viewport: scenario.viewport,
      pass: opts.pass,
      attempt: opts.attempt,
    };
    // BROWSER-015: screenshots and DOM snapshots go to the evidence store as soon as they are captured.
    const streaming = createEvidenceSink({
      provenance,
      blobs: deps.blobs,
      store: deps.store,
      ids,
      redactor,
      expiresAt,
      environment,
      scenarioId: scenario.id,
      executionId,
      now: () => new Date(deps.clock.now()).toISOString(),
    });
    let settled = false;
    try {
      const { result, persisted } = await metered('browser:' + opts.key, environment === 'preview' ? 'execute_preview' : 'execute_production', estimate, async () => {
        opts.onStart?.();
        const r = await deps.browser.execute({
          executionId,
          environment,
          baseUrl: deployment.url,
          scenario,
          viewport: profiles[scenario.viewport]!,
          viewportName: scenario.viewport,
          // DEPLOY-007: exact origins only; a preview pattern contributes the discovered deployment's own origin.
          allowedOrigins: concreteOrigins(env.origins, deployment.url),
          safeRequests: env.safeRequests,
          ignoredRequests: env.ignoredRequests,
          analysis: config.analysis,
          stopBefore: opts.stopBefore,
          auth,
          ...(opts.guardPreview
            ? {
                guardPreview: {
                  productionOrigin: new URL(d.production.url).origin,
                  safeRequests: config.environments.production.safeRequests,
                  ignoredRequests: config.environments.production.ignoredRequests,
                },
              }
            : {}),
          ...(environment === 'preview' && scenario.productionStopBefore !== null ? { checkpointBefore: [scenario.productionStopBefore] } : {}),
          // BROWSER-013: the second production pass captures only what self-variance compares.
          audits: { axe: wants('accessibility') && opts.pass === 1, focusOrder: wants('accessibility') && opts.pass === 1 },
          ...(opts.pass === 2 ? { capture: 'variance' as const } : {}),
          sink: streaming.sink,
          ...(opts.onNavigated ? { onNavigated: opts.onNavigated } : {}),
          signal: opts.signal,
          span,
        });
        const stored = await persistExecution({ result: r, provenance, blobs: deps.blobs, store: deps.store, ids, redactor, expiresAt, streamed: streaming.written });
        settled = true;
        return {
          value: { result: r, persisted: stored },
          lines: [
            { meter: 'browser_seconds' as const, subject: r.browserProvider, quantity: r.browserSeconds },
            { meter: 'storage_bytes' as const, subject: 'evidence', quantity: stored.bytes },
          ],
        };
      });
      for (const a of blockedAuditRecords(result.blocked, (t) => redactor.redact(t))) {
        await deps.store.appendAudit({
          actor: { type: 'system', id: 'browser' },
          action: a.action,
          target: { repository: target.repository, prNumber: target.prNumber, sha: target.headSha, reviewId, executionId, subject: a.subject },
          outcome: 'denied',
          reason: a.reason,
        });
      }
      span?.end({ output: { completed: result.steps.completed, checkpoints: result.checkpoints.map((c) => c.name), blocked: result.blocked.length, runtimeEvents: result.runtime.length } });
      const nav = result.steps.steps.find((s) => s.action === 'navigate');
      const last = result.checkpoints.at(-1);
      return {
        ref: {
          executionId,
          index: persisted.index,
          checkpoints: result.checkpoints.map((c) => c.name),
          firstGuardedStep: result.firstGuardedStep,
          firstGuardedRequest: result.firstGuardedRequest ? redactor.redact(result.firstGuardedRequest).slice(0, 200) : null,
          browserVersion: result.browserVersion,
          authenticated: auth !== null,
          completed: result.steps.completed,
          stoppedBefore: result.steps.stoppedBefore,
          authChallenge: result.authChallenge,
          navigationFailed: Boolean(nav && nav.outcome !== 'succeeded'),
          // SCEN-013: why the navigation did not succeed, for the scenario's note.
          navigationReason: nav && nav.outcome !== 'succeeded' ? redactor.redact(nav.message ?? nav.outcome).slice(0, 300) : null,
        },
        gaps: persisted.gaps,
        domEvidence: last ? (persisted.index[last.name + ':dom_snapshot'] ?? null) : null,
        dom: last?.dom ?? null,
      };
    } catch (error) {
      span?.end({ level: 'ERROR', statusMessage: error instanceof Error ? error.message : String(error) });
      // BROWSER-015: what was streamed before the failure stays stored, so it is metered as storage.
      if (!settled && streaming.written.bytes > 0)
        await meterStorage(opts.key + ':streamed', environment === 'preview' ? 'execute_preview' : 'execute_production', streaming.written.bytes).catch(() => {});
      throw error;
    }
  }

  /*
   * BROWSER-009: one bounded, dependency-driven pool for the review's executions. A scenario's production
   * passes start as soon as its own preview has finished (SCEN-008) while previews of other scenarios fill
   * the free slots; pass 2 starts when pass 1 has finished or a fixed gap after pass 1 started, whichever
   * comes first (BROWSER-017); each scenario is compared as soon as its executions have landed (VISUAL-006).
   * Every finished execution and comparison is recorded as a part of its stage, so a restarted review
   * repeats only unfinished work (LIFE-008). Results are assembled in plan order, never in completion order,
   * and identifiers derive from stable keys, so the report does not depend on how the pool happened to
   * schedule the work.
   */
  const pool = new Semaphore(config.budgets.limits.maxConcurrentExecutions ?? deps.concurrency?.executions ?? DEFAULT_EXECUTION_POOL);
  const halted = new AbortController();
  let haltReason: string | null = null;
  /** Aborted when a stage fails, so that nothing it started keeps running behind the failure. */
  let wave = new AbortController();
  const executions = new Map<string, Promise<ExecOut>>();
  const failedKeys = new Set<string>();
  const launches = new Map<string, number>();
  /** Fixed by the first stage of this invocation that launches anything; part of every derived identifier. */
  let generation: string | null = null;
  const seedOf = (key: string) => {
    const n = launches.get(key) ?? 0;
    launches.set(key, n + 1);
    return reviewId + '|' + key + '|' + generation + '|' + n;
  };
  /**
   * LIFE-014, STORE-003: the seed of an execution or a comparison, skipping seeds whose evidence already
   * exists. A step retried after its isolate died (on Workers: "exceeded memory limit") starts its counters
   * again, and the dead attempt may have written evidence under the first seed before its result was kept;
   * writing again under the same identifiers would collide with that write-once evidence (its record
   * carries the time it was written, so even identical bytes differ).
   */
  const freshSeed = async (key: string): Promise<string> => {
    for (;;) {
      const seed = seedOf(key);
      if (!(await deps.store.getEvidence('ev_' + derivedIds(seed).token + '_1'))) return seed;
    }
  };
  const halt = async (reason: string, cancel: boolean) => {
    if (haltReason) return;
    haltReason = reason;
    halted.abort();
    // BUDGET-004: the review is cancelled with the reason, and executions in flight are stopped; their contexts close as they end.
    if (cancel) await deps.coordinator.cancel({ reviewId, reason, actor: { type: 'system', id: 'orchestrator' } });
  };
  const haltError = () => new YomoraiError('cancelled', 'The review stopped: ' + (haltReason ?? 'cancelled') + '.', { details: { reason: haltReason } });
  const deadlineTimer = host.deadlineMs === undefined ? null : setTimeout(() => void halt('duration_limit', true).catch(() => {}), Math.max(0, host.deadlineMs - deps.clock.now()));
  (deadlineTimer as { unref?: () => void } | null)?.unref?.();

  /** Before every execution: nothing starts after a stop, a supersession or the duration limit. */
  async function admit(): Promise<void> {
    if (halted.signal.aborted) throw haltError();
    if (host.deadlineMs !== undefined && deps.clock.now() > host.deadlineMs) {
      await halt('duration_limit', true);
      throw haltError();
    }
    const cp = await deps.coordinator.checkpoint(reviewId);
    if (cp.action !== 'continue') {
      await halt(cp.reason, false);
      throw haltError();
    }
  }

  const execKey = (scenario: Scenario, environment: Environment, pass: number) => scenario.id + ':' + environment + ':' + pass;
  function launch(stage: 'execute_preview' | 'execute_production', key: string, ctx: { attempt: number }, run: (seed: string, signal: AbortSignal) => Promise<ExecOut>): Promise<ExecOut> {
    const known = executions.get(key);
    if (known) return known;
    generation ??= stage + ':' + ctx.attempt;
    const signal = AbortSignal.any([halted.signal, wave.signal]);
    const promise = (async () => {
      const stored = await deps.store.getPart?.(reviewId, stage, key);
      if (stored) return stored.value as ExecOut;
      const out = await pool.run(async () => {
        await admit();
        return run(await freshSeed(key), signal);
      });
      const { dom: _inMemory, ...record } = out;
      await deps.store.putPart?.(reviewId, stage, key, record);
      return out;
    })();
    executions.set(key, promise);
    promise.catch(() => failedKeys.add(key));
    return promise;
  }
  /** A retried stage starts again what failed in an earlier attempt. */
  const forgetFailures = () => {
    for (const key of failedKeys) executions.delete(key);
    failedKeys.clear();
  };
  /** Awaits `work`; on a failure, stops everything else this attempt started before rethrowing. */
  async function together<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      wave.abort();
      await Promise.allSettled([...executions.values(), ...comparisons.values(), ...productions.values()]);
      wave = new AbortController();
      throw error;
    }
  }

  /** A scenario after its production passes (stage 5's result for it), with production's capture gaps. */
  const productions = new Map<string, Promise<{ run: ScenarioRuns; gaps: EvidenceGap[] }>>();
  function produce(run: ScenarioRuns, d: DeploymentsResult, ctx: { attempt: number; span?: Span }): Promise<{ run: ScenarioRuns; gaps: EvidenceGap[] }> {
    const known = productions.get(run.scenario.id);
    if (known) return known;
    const promise = (async () => {
      if (!run.preview) return { run, gaps: [] };
      const can = runnableIn(run.scenario, 'production', config, { isFork: input.isFork });
      if (!can.run)
        return {
          run: {
            ...run,
            scenario: { ...run.scenario, status: can.status, notes: [...run.scenario.notes, can.reason] },
            skipped: { ...run.skipped, production: { status: can.status, reason: can.reason } },
          },
          gaps: [],
        };
      const stopBefore = run.scenario.productionStopBefore;
      // STORE-006: the two passes are reused, or remembered, as a pair: pass 2 is reused only after pass 1
      // was, and remembered only after pass 1 was, so self-variance always compares one capture's passes.
      let pairCached = false;
      /**
       * `firstReused`: pass 1 was reused, the condition for reusing pass 2. `onStart`: called as the browser
       * execution starts (not for a reuse). `pairing`: pass 1 itself, for a pass 2 started while pass 1 still
       * runs: only once pass 1 has been remembered or not may pass 2 decide whether to be remembered, and a pass 2
       * whose pass 1 failed fails too, so that it is never kept (LIFE-008) without the pass 1 it follows.
       */
      const pass = (n: number, o: { firstReused: boolean; onStart?: () => void; onNavigated?: (succeeded: boolean) => void; pairing?: Promise<unknown> }) => {
        const key = execKey(run.scenario, 'production', n);
        return launch('execute_production', key, ctx, async (seed, signal) => {
          // STORE-006: an identical capture of the same production commit may be reused; anything else runs.
          let cacheKey = n === 1 || pairCached ? await productionCacheKey(run, n, d) : null;
          const reused = cacheKey && (n === 1 || o.firstReused) ? await reuseProduction(cacheKey, d, n) : null;
          if (reused) {
            pairCached = true;
            return reused;
          }
          const out = await execute(run.scenario, 'production', d, {
            pass: n,
            attempt: ctx.attempt,
            stopBefore,
            guardPreview: false,
            key,
            seed,
            signal,
            span: ctx.span,
            ...(o.onStart ? { onStart: o.onStart } : {}),
            ...(o.onNavigated ? { onNavigated: o.onNavigated } : {}),
          });
          if (o.pairing) {
            // Pass 1 holds its own slot and needs no other, so waiting for it here cannot deadlock the pool.
            await o.pairing;
            cacheKey = pairCached ? await productionCacheKey(run, n, d) : null;
          }
          if (cacheKey) pairCached = await rememberProduction(cacheKey, run, n, d, out);
          return out;
        });
      };
      // BROWSER-017, CLASS-010: pass 2 starts when pass 1 has finished, or once pass 1 has opened the route and
      // PRODUCTION_PASS_GAP_MS have passed since its browser execution started, whichever comes first. Its captures
      // therefore follow pass 1's in time, at least the gap (or pass 1's whole duration) later, while the rest of
      // the two passes overlap; and it never runs where pass 1 could not open the route (SCEN-002). A pass 1 that
      // was reused or restored, or a browser that does not report the navigation, leaves pass 2 after pass 1.
      let started: () => void = () => {};
      let navigated: (succeeded: boolean) => void = () => {};
      const firstStarted = new Promise<'started'>((resolve) => (started = () => resolve('started')));
      const firstNavigated = new Promise<boolean>((resolve) => (navigated = resolve));
      const firstPromise = pass(1, { firstReused: false, onStart: () => started(), onNavigated: (ok) => navigated(ok) });
      const firstSettled = firstPromise.then(
        () => 'settled' as const,
        () => 'settled' as const,
      );
      let early: Promise<ExecOut> | null = null;
      if (wants('visual') && (await Promise.race([firstStarted, firstSettled])) === 'started') {
        const ready = Promise.all([deps.sleep(PRODUCTION_PASS_GAP_MS), firstNavigated]).then(([, ok]) => (ok ? ('ready' as const) : ('not_opened' as const)));
        if ((await Promise.race([ready, firstSettled])) === 'ready') {
          early = pass(2, { firstReused: false, pairing: firstPromise });
          // Awaited below; a failure surfaces there, as a failure of pass 2 in the sequential order would.
          early.catch(() => {});
        }
      }
      const first = await firstPromise;
      const firstReused = Boolean(first.ref.reusedFrom);
      let second: RunRef | null = null;
      if (wants('visual') && !first.ref.navigationFailed) second = (await (early ?? pass(2, { firstReused }))).ref;
      // Not reached while browser and result agree on the navigation; then pass 2 is not used, as if never started.
      else if (early) await early.catch(() => null);
      const same = equivalence(
        { scenarioId: run.scenario.id, viewport: run.scenario.viewport, browserVersion: first.ref.browserVersion, authenticated: first.ref.authenticated },
        { scenarioId: run.scenario.id, viewport: run.scenario.viewport, browserVersion: run.preview.browserVersion, authenticated: run.preview.authenticated },
      );
      // SCEN-002: a route that only exists in preview, or runs that are not equivalent, are not compared.
      const status: Scenario['status'] = first.ref.navigationFailed || !same.comparable ? 'preview_only' : run.scenario.status === 'planned' ? 'compared' : run.scenario.status;
      const reusedNote = first.ref.reusedFrom ? ['production reused from review ' + first.ref.reusedFrom.reviewId + ' (execution ' + first.ref.reusedFrom.executionId + ')'] : [];
      const notes = !same.comparable
        ? [...run.scenario.notes, 'not compared: ' + same.reason]
        : first.ref.navigationFailed
          ? [
              ...run.scenario.notes,
              'not compared: the route could not be opened in production' + (first.ref.navigationReason ? ' (' + describeNavigationFailure(first.ref.navigationReason) + ')' : ''),
            ]
          : [...run.scenario.notes, ...reusedNote];
      return {
        run: { ...run, scenario: { ...run.scenario, status, notes }, production: status === 'preview_only' ? null : first.ref, productionSecond: status === 'preview_only' ? null : second },
        gaps: first.gaps,
      };
    })();
    productions.set(run.scenario.id, promise);
    promise.catch(() => productions.delete(run.scenario.id));
    return promise;
  }

  /* ------------------------------------------------------ baseline cache */

  const cacheTtlMs = config.cache.productionTtlMinutes * 60_000;
  /** STORE-006: the cache key of a production pass, or null when reuse cannot apply. */
  async function productionCacheKey(run: ScenarioRuns, pass: number, d: DeploymentsResult): Promise<string | null> {
    if (cacheTtlMs <= 0 || !d.production.sha || !run.preview) return null;
    const profileId = profileFor(run.scenario, 'production', config);
    let authProfile = 'none';
    if (profileId) {
      const stored = await deps.store.getAuthProfile(target.repository, 'production', profileId);
      authProfile = profileId + '@' + (stored ? stored.keyVersion + ':' + stored.updatedAt : 'missing');
    }
    return baselineCacheKey({
      repository: target.repository,
      productionCommit: d.production.sha,
      scenario: run.scenario,
      viewport: profiles[run.scenario.viewport]!,
      browserVersion: run.preview.browserVersion,
      authProfile,
      analysis: config.analysis,
      guard: { origins: config.environments.production.origins, safeRequests: config.environments.production.safeRequests, ignoredRequests: config.environments.production.ignoredRequests },
      pass,
    });
  }
  /** A verified cache hit as this review's execution of the pass, recorded with where it came from. */
  async function reuseProduction(key: string, d: DeploymentsResult, pass: number): Promise<ExecOut | null> {
    const r = await reuseBaseline(
      {
        store: deps.store,
        blobs: deps.blobs,
        fetch: deps.fetch,
        nowMs: deps.clock.now(),
        repository: target.repository,
        production: d.production,
        buildIdPath: config.environments.production.readiness.buildIdPath,
      },
      key,
    );
    if ('miss' in r) {
      if (r.miss !== 'not_found') log.info('baseline_cache_miss', { reason: r.miss, pass });
      return null;
    }
    const out = r.hit.run as unknown as ExecOut;
    await deps.store.appendAudit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'production_baseline_reused',
      target: {
        repository: target.repository,
        prNumber: target.prNumber,
        sha: target.headSha,
        reviewId,
        executionId: r.hit.originExecutionId,
        subject: 'from review ' + r.hit.originReviewId + ' at production ' + r.hit.productionCommit,
      },
      outcome: 'success',
      reason: 'cache_hit',
    });
    return { ...out, ref: { ...out.ref, reusedFrom: { reviewId: r.hit.originReviewId, executionId: r.hit.originExecutionId } } };
  }
  /**
   * A complete capture becomes reusable, if production still reports the commit it was discovered at (a
   * deploy during the capture would file it under the wrong commit); a partial one invalidates whatever the
   * key held. Returns whether it was remembered.
   */
  async function rememberProduction(key: string, run: ScenarioRuns, pass: number, d: DeploymentsResult, out: ExecOut): Promise<boolean> {
    const { dom: _inMemory, ...record } = out;
    const entry = await cacheEntryFor({
      store: deps.store,
      key,
      repository: target.repository,
      productionCommit: d.production.sha!,
      scenarioId: run.scenario.id,
      pass,
      originReviewId: reviewId,
      run: record as never,
      nowMs: deps.clock.now(),
      ttlMs: cacheTtlMs,
    });
    const still = entry ? (await productionCommitNow(deps.fetch, d.production.url, config.environments.production.readiness.buildIdPath)) === d.production.sha : false;
    if (entry && still) {
      await deps.store.putBaselineCache(entry);
      return true;
    }
    await deps.store.invalidateBaselineCache({ key }, entry ? 'production_changed_during_capture' : 'partial_capture');
    return false;
  }

  /** One scenario's deterministic comparison (stage 6's result for it). */
  interface ScenarioComparison {
    observations: Observation[];
    gaps: EvidenceGap[];
    ignored: { key: string; message: string; rule: string; count: number }[];
    masked: ReviewReport['maskedRegions'];
    diffMasks: Record<string, string>;
    /** CLASS-009: what the evidence says about third-party files, for the report's notes. */
    notes?: string[];
  }
  const comparisons = new Map<string, Promise<ScenarioComparison>>();
  function compared(run: ScenarioRuns, d: DeploymentsResult): Promise<ScenarioComparison> {
    const known = comparisons.get(run.scenario.id);
    if (known) return known;
    const promise = (async () => {
      const key = 'scenario:' + run.scenario.id;
      const stored = await deps.store.getPart?.(reviewId, 'compare', key);
      if (stored) return stored.value as ScenarioComparison;
      generation ??= 'compare';
      const value = await compareScenario(run, d, derivedIds(await freshSeed(key)));
      await deps.store.putPart?.(reviewId, 'compare', key, value);
      return value;
    })();
    comparisons.set(run.scenario.id, promise);
    promise.catch(() => comparisons.delete(run.scenario.id));
    return promise;
  }

  async function compareScenario(run: ScenarioRuns, d: DeploymentsResult, ids: { next(prefix: string): string }): Promise<ScenarioComparison> {
    const observations: Observation[] = [];
    const gaps: EvidenceGap[] = [];
    const ignored = new Map<string, { key: string; message: string; rule: string; count: number }>();
    const masked: ReviewReport['maskedRegions'] = [];
    const diffMasks: Record<string, string> = {};
    const { scenario, preview, production, productionSecond } = run;
    if (!preview) return { observations, gaps, ignored: [], masked, diffMasks };
    const prefix = 'obs-' + scenario.id;
    // CLASS-022: only a scenario that clicks, presses, submits or navigates after loading its page can end on another one; a plain visit
    // that the server redirected (/ to /en) is still a visit of its route. The deployment's base path is not a page.
    const interacts = scenario.steps.some((s, i) => i > 0 && (s.action === 'click' || s.action === 'navigate' || s.action === 'press' || s.action === 'submit'));
    const shownPage = (dom: DomSnapshot | null): string => (interacts ? pageOf(scenario.route, dom, d.preview.url) : scenario.route);
    const final = (ref: RunRef | null) => ref?.checkpoints.at(-1) ?? 'final';
    const refs = (cp: string, kinds: EvidenceKind[]) => ({
      productionEvidence: kinds.map((k) => production?.index[cp + ':' + k]).filter((x): x is string => Boolean(x)),
      previewEvidence: kinds.map((k) => preview.index[cp + ':' + k]).filter((x): x is string => Boolean(x)),
    });
    const addGaps = (list: { kind: EvidenceKind; environment: Environment; reason: string }[], checkpoint: string) => {
      // A scenario that did not run in production has no production evidence by design, not by failure.
      for (const g of list) if (production || g.environment === 'preview') gaps.push({ ...g, scenarioId: scenario.id, checkpoint });
    };

    // Checkpoints both environments captured are compared; the rest is preview-only.
    const common = production ? preview.checkpoints.filter((c) => production.checkpoints.includes(c)) : [];
    // CLASS-009: third-party style sheets and fonts the two environments were served in different versions. A record
    // that cannot be read (or predates the field) lists none, so nothing is put down to them.
    const timing = (ref: RunRef) => () => jsonOf(ref.index[final(ref) + ':resource_timing'], (v) => ResourceTiming.parse(v)).catch(() => null);
    const [prodTiming, prevTiming] = production && common.length && wants('visual') ? await readAll([timing(production), timing(preview)]) : [null, null];
    const vendor = thirdPartyDiffers(prodTiming?.thirdParty ?? [], prevTiming?.thirdParty ?? []);
    const notes = thirdPartyNotes(vendor, { production: prodTiming, preview: prevTiming });
    for (const cp of common) {
      const id = (kind: string) => prefix + '-' + cp + '-' + kind;
      // Everything this checkpoint's analyses read, read at once.
      const visual = wants('visual');
      const a11y = wants('accessibility');
      const second = visual && productionSecond?.checkpoints.includes(cp) ? productionSecond : null;
      const focus = a11y && Boolean(production!.index[cp + ':focus_order'] && preview.index[cp + ':focus_order']);
      const [prodDom, prevDom, prodPng, secondPng, secondDom, prevPng, prodAx, prevAx, prodAxe, prevAxe, prodFocus, prevFocus] = await readAll([
        () => jsonOf(production!.index[cp + ':dom_snapshot'], (v) => DomSnapshot.parse(v)),
        () => jsonOf(preview.index[cp + ':dom_snapshot'], (v) => DomSnapshot.parse(v)),
        visual ? () => bytesOf(production!.index[cp + ':screenshot']) : none,
        second ? () => bytesOf(second.index[cp + ':screenshot']) : none,
        second ? () => jsonOf(second.index[cp + ':dom_snapshot'], (x) => DomSnapshot.parse(x)) : none,
        visual ? () => bytesOf(preview.index[cp + ':screenshot']) : none,
        a11y ? () => jsonOf(production!.index[cp + ':ax_tree'], (v) => AxTree.parse(v)) : none,
        a11y ? () => jsonOf(preview.index[cp + ':ax_tree'], (v) => AxTree.parse(v)) : none,
        a11y ? () => jsonOf(production!.index[cp + ':axe'], (v) => AxeResult.parse(v)) : none,
        a11y ? () => jsonOf(preview.index[cp + ':axe'], (v) => AxeResult.parse(v)) : none,
        focus ? () => jsonOf(production!.index[cp + ':focus_order'], (v) => FocusOrder.parse(v)) : none,
        focus ? () => jsonOf(preview.index[cp + ':focus_order'], (v) => FocusOrder.parse(v)) : none,
      ]);
      // CLASS-022: a difference belongs to the page shown at the checkpoint, not the page the scenario started on:
      // a scenario that navigated (from /terms back to /) shows the home page, and its differences are on /.
      const page = shownPage(prevDom ?? prodDom);
      const context = { route: page, viewport: scenario.viewport, scenarioId: scenario.id, checkpoint: cp };

      if (visual) {
        const visualInput: CompareVisualInput = {
          production: { png: prodPng, dom: prodDom },
          productionSecondPass: second ? { png: secondPng, dom: secondDom } : null,
          preview: { png: prevPng, dom: prevDom },
          ...(vendor.length ? { thirdPartyDiffers: vendor } : {}),
          config: config.analysis.visual,
          context,
          evidence: refs(cp, ['screenshot', 'dom_snapshot']),
          idPrefix: id('visual'),
        };
        // VISUAL-006: where the host asks for it (the Worker), the pixels are compared inside the browser.
        const v = deps.comparePixelsInBrowser && deps.browser.diffImages ? await compareVisualWith(visualInput, (r) => deps.browser.diffImages!(r)) : compareVisual(visualInput);
        addGaps(v.gaps, cp);
        for (const m of v.masked) masked.push({ route: page, viewport: scenario.viewport, selector: m.selector, reason: m.reason });
        // VISUAL-006: the difference mask is encoded only when it is stored.
        if (v.observations.length && v.diffMask) {
          const maskId = await storeJson('diff_mask', null, {
            environment: 'preview',
            route: scenario.route,
            viewport: scenario.viewport,
            scenarioId: scenario.id,
            checkpoint: cp,
            deployment: d.preview,
            contentType: 'image/png',
            bytes: v.diffMask(),
            ids,
          });
          diffMasks[scenario.id + ':' + cp] = maskId;
          for (const o of v.observations) o.previewEvidence = [...o.previewEvidence, maskId];
        }
        observations.push(...v.observations);
      }
      // VISUAL-002 applies to structure as well: a change inside a masked or dynamic region is not a finding about the PR.
      const maskBoxes = [prodDom, prevDom].flatMap((dom) => (dom ? collectMasks(dom, config.analysis.visual).masked.map((m) => m.box) : []));
      const dynamic = (list: Observation[]) =>
        list.map((o) =>
          o.region && !o.environmentalCause && maskBoxes.some((m) => inside(o.region!, m))
            ? { ...o, environmentalCause: 'masked_dynamic' as const, severityHint: 'info' as const, deterministicFailure: false }
            : o,
        );
      if (wants('dom')) {
        const r = compareDom({ production: prodDom, preview: prevDom, context, evidence: refs(cp, ['dom_snapshot']), idPrefix: id('dom') });
        addGaps(r.gaps, cp);
        observations.push(...dynamic(r.observations));
      }
      if (a11y) {
        const pairs = prodDom && prevDom ? matchNodes(prodDom, prevDom).pairs : undefined;
        const ax = compareAxTree({
          production: prodAx,
          preview: prevAx,
          ...(pairs ? { domPairs: pairs } : {}),
          context,
          evidence: refs(cp, ['ax_tree']),
          idPrefix: id('ax'),
        });
        const axe = compareAxe({
          production: prodAxe,
          preview: prevAxe,
          context,
          evidence: refs(cp, ['axe']),
          idPrefix: id('axe'),
        });
        addGaps([...ax.gaps, ...axe.gaps], cp);
        observations.push(...dynamic(ax.observations), ...axe.observations.filter((o) => o.kind !== 'axe_violation_resolved'));
        if (focus) {
          const f = compareFocusOrder({
            production: prodFocus,
            preview: prevFocus,
            context,
            evidence: refs(cp, ['focus_order']),
            idPrefix: id('focus'),
          });
          observations.push(...f.observations);
        }
      }
      // GH-009: where each observation of this checkpoint is, as a breadcrumb a person recognises.
      for (let i = 0; i < observations.length; i++) {
        const o = observations[i]!;
        if (o.checkpoint !== cp || o.scenarioId !== scenario.id) continue;
        // Production is searched with its own box when the analysis recorded one.
        const prodBox = BoxSchema.safeParse(o.facts['productionBox']);
        observations[i] = placeObservation(o, scenario.route, prevDom, prodDom, prodBox.success ? prodBox.data : o.region);
      }
    }

    const cpP = final(preview);
    const exec = (ref: RunRef | null, kind: EvidenceKind) => (ref ? ref.index[final(ref) + ':' + kind] : undefined);
    // CLASS-022: the page the preview showed at its last checkpoint.
    const runtime = wants('runtime') && production;
    const functional = wants('functional') && production;
    const [finalDom, previewEvents, productionEvents, productionSteps, previewSteps] = await readAll([
      () => jsonOf(exec(preview, 'dom_snapshot'), (v) => DomSnapshot.parse(v)),
      () => jsonOf(exec(preview, 'runtime_events'), (v) => RuntimeEvents.parse(v).events),
      runtime ? () => jsonOf(exec(production, 'runtime_events'), (v) => RuntimeEvents.parse(v).events) : none,
      functional ? () => jsonOf(exec(production, 'step_outcomes'), (v) => StepOutcomes.parse(v)) : none,
      functional ? () => jsonOf(exec(preview, 'step_outcomes'), (v) => StepOutcomes.parse(v)) : none,
    ]);
    const context = { route: shownPage(finalDom), viewport: scenario.viewport, scenarioId: scenario.id, checkpoint: cpP };
    const execRefs = (kind: EvidenceKind) => ({
      productionEvidence: [exec(production, kind)].filter((x): x is string => Boolean(x)),
      previewEvidence: [exec(preview, kind)].filter((x): x is string => Boolean(x)),
    });
    if (runtime) {
      const r = compareRuntime({
        production: productionEvents,
        preview: previewEvents,
        ignore: config.analysis.runtime.ignore,
        productionStoppedBefore: production.stoppedBefore,
        context,
        evidence: execRefs('runtime_events'),
        idPrefix: prefix + '-runtime',
      });
      addGaps(r.gaps, cpP);
      observations.push(...r.observations.filter((o) => !o.kind.startsWith('resolved_')));
      for (const g of r.ignored) {
        const key = g.rule + '|' + g.message;
        ignored.set(key, { key, message: g.message, rule: g.rule, count: (ignored.get(key)?.count ?? 0) + g.count });
      }
    }
    if (functional) {
      const r = compareSteps({
        production: productionSteps,
        preview: previewSteps,
        scenario,
        previewRuntime: previewEvents,
        context,
        evidence: execRefs('step_outcomes'),
        idPrefix: prefix + '-steps',
      });
      addGaps(r.gaps, cpP);
      observations.push(...r.observations.filter((o) => o.kind !== 'resolved_interaction'));
    }
    // When an interaction itself failed, what differs afterwards (controls that never appeared,
    // focus stops that are gone) is a consequence of that failure, not a set of separate findings.
    const failure = observations.find((o) => o.category === 'functional' && o.deterministicFailure && !o.previewOnly);
    if (failure) {
      for (let i = 0; i < observations.length; i++) {
        const o = observations[i]!;
        if (o.category === 'functional' || o.category === 'runtime' || o.environmentalCause) continue;
        observations[i] = { ...o, severityHint: 'info', deterministicFailure: false, summary: 'After the failed interaction: ' + o.summary, facts: { ...o.facts, consequenceOf: failure.kind } };
      }
    }
    return { observations, gaps, ignored: [...ignored.values()], masked, diffMasks, ...(notes.length ? { notes } : {}) };
  }

  /**
   * The preview of one scenario, then (without waiting for them) its production passes and comparison.
   * A visit that is the first of its route and viewport derives further scenarios from its page (SCEN-007),
   * at most `maxDerivedPerRoute` of them (SCEN-010), and reports them through `onFound`.
   */
  function previewAndFollow(
    scenario: Scenario,
    d: DeploymentsResult,
    ctx: { attempt: number; span?: Span },
    planned: Scenario[],
    onFound: (visit: Scenario, kept: Scenario[], omitted: Scenario[]) => void,
    follow: Promise<unknown>[],
  ): Promise<ScenarioRuns> {
    const can = runnableIn(scenario, 'preview', config, { isFork: input.isFork });
    if (!can.run)
      return Promise.resolve({
        scenario: { ...scenario, status: can.status, notes: [...scenario.notes, can.reason] },
        preview: null,
        production: null,
        productionSecond: null,
        skipped: { preview: { status: can.status, reason: can.reason } },
      });
    const key = execKey(scenario, 'preview', 1);
    return launch('execute_preview', key, ctx, (seed, signal) =>
      execute(scenario, 'preview', d, { pass: 1, attempt: ctx.attempt, stopBefore: null, guardPreview: true, key, seed, signal, span: ctx.span }),
    ).then(async (out) => {
      const run: ScenarioRuns = {
        scenario: applyGuardedStep(scenario, out.ref.firstGuardedStep, out.ref.firstGuardedRequest ?? null),
        preview: out.ref,
        production: null,
        productionSecond: null,
        skipped: {},
      };
      // Production and comparison of this scenario proceed now; stages 5 and 6 collect their results.
      const after = produce(run, d, ctx).then((p) => compared(p.run, d));
      after.catch(() => {});
      follow.push(after);
      const { visits } = derivationPlan(planned, config.budgets.limits);
      if (wants('functional') && scenario.steps.length === 1 && visits.get(scenario.route + '|' + scenario.viewport) === scenario.id) {
        const dom = out.dom ?? (await jsonOf(out.domEvidence ?? undefined, (v) => DomSnapshot.parse(v)));
        if (dom) {
          const plannedIds = new Set(planned.map((s) => s.id));
          const derived = deriveFromPage({ base: scenario, dom, config, affectedPaths: intentPaths() }).filter((x) => !plannedIds.has(x.id));
          const limited = limitDerived(derived, config.budgets.limits.maxDerivedPerRoute);
          const why = notChangedReason(scenario.route);
          // SCEN-011: on a route whose own source did not change, what the page offers is listed, not run.
          if (why) onFound(scenario, [], [...limited.kept.map((s) => ({ ...s, status: 'route_not_changed' as const, notes: [...s.notes, 'not run: ' + why] })), ...limited.omitted]);
          else onFound(scenario, limited.kept, limited.omitted);
        }
      }
      return run;
    });
  }

  /* ---------------------------------------------------------- performance */

  const perfRoutes = config.routes.include.filter((r) => r.performance).slice(0, config.budgets.limits.maxPerformanceRoutes);
  const perfSkipReason = !wants('performance')
    ? 'not requested'
    : perfRoutes.length === 0
      ? 'no routes are configured for performance measurement'
      : !deps.performance
        ? 'no performance provider is configured'
        : null;
  type PerfResult = { comparisons: PerfComparison[]; observations: Observation[]; failed: string | null; okRuns?: number; errors?: string[] };
  type PerfStop = { stopped: { status: 'stopped'; reason: string } | { status: 'failed'; code: string; message: string } };
  let perfTask: Promise<StageResult<PerfResult>> | null = null;
  /** VISUAL-008: visual description, started after the comparison and awaited only after the verdict. */
  type VisionResult = { descriptions: VisualDescription[]; rejected: number; note: string | null };
  type VisionStop = { stopped: { status: 'stopped'; reason: string } | { status: 'failed'; code: string; message: string } };
  let visionTask: Promise<StageResult<VisionResult>> | null = null;
  let visionSettled: StageResult<VisionResult> | null = null;
  let perfSettled: StageResult<PerfResult> | null = null;

  /**
   * PERF-005/PERF-006: Lighthouse through its own provider, in its own stage, which may run beside the
   * browser stages. PERF-003 is unchanged: within each route and form factor, runs alternate between the
   * environments.
   */
  function measurePerformance(d: DeploymentsResult): Promise<StageResult<PerfResult>> {
    perfTask ??= runStage<PerfResult>(host, reviewId, 'measure_performance', async ({ span }) => {
      const provider = deps.performance!;
      const comparisons: PerfComparison[] = [];
      const perfObservations: Observation[] = [];
      const summary: PerfStageSummary = { okRuns: 0, errors: [] };
      const runsPerEnv = config.analysis.performance.runs;
      for (const route of perfRoutes) {
        for (const formFactor of ['desktop', 'mobile'] as const) {
          const measured: Record<Environment, PerfMeasurement | null> = { production: null, preview: null };
          const tool = span?.child('lighthouse ' + route.path + ' (' + formFactor + ')', { type: 'tool', input: { route: route.path, formFactor, runs: runsPerEnv } });
          // PERF-003: runs alternate between the environments so that drift affects both alike.
          for (let i = 0; i < runsPerEnv; i++) {
            for (const environment of ['production', 'preview'] as const) {
              const url = d[environment].url.replace(/\/+$/, '') + route.path;
              const one = await metered('perf:' + route.path + ':' + formFactor + ':' + environment + ':' + i, 'measure_performance', meterMicros(book, 'performance_runner', 90_000), async () => {
                const t0 = deps.clock.now();
                const tried = await attemptMeasurement(provider, { url, formFactor, runs: 1, ...(route.interactionForInp ? { interaction: route.interactionForInp } : {}), signal: halted.signal });
                summary.okRuns += tried.okRuns;
                summary.errors.push(...tried.errors);
                for (const message of tried.errors) log.warn('performance_run_failed', { route: route.path, environment, message });
                return { value: tried.measurement, lines: [{ meter: 'perf_runner_seconds' as const, subject: provider.name, quantity: (deps.clock.now() - t0) / 1000 }] };
              });
              if (one)
                measured[environment] = measured[environment]
                  ? { ...measured[environment]!, runs: [...measured[environment]!.runs, ...one.runs.map((r) => ({ ...r, index: i }))] }
                  : { ...one, runs: one.runs.map((r) => ({ ...r, index: i })) };
            }
          }
          const meta = { route: route.path, viewport: formFactor, scenarioId: 'perf', checkpoint: 'lighthouse-' + formFactor };
          const ids = {
            productionEvidence: measured.production ? [await storeJson('lighthouse', measured.production, { ...meta, environment: 'production', deployment: d.production })] : [],
            previewEvidence: measured.preview ? [await storeJson('lighthouse', measured.preview, { ...meta, environment: 'preview', deployment: d.preview })] : [],
          };
          const r = comparePerformance({
            production: measured.production,
            preview: measured.preview,
            route: route.path,
            thresholds: config.analysis.performance.thresholds,
            context: meta,
            evidence: ids,
            idPrefix: 'obs-perf-' + route.path.replace(/[^a-z0-9]+/gi, '-') + '-' + formFactor,
          });
          tool?.end({ output: { verdicts: r.comparison.metrics.map((m) => m.metric + ':' + m.verdict) } });
          comparisons.push(r.comparison);
          perfObservations.push(...r.observations.filter((o) => o.kind !== 'perf_improvement'));
        }
      }
      const status = performanceStatus(provider.name, summary);
      return {
        comparisons,
        observations: perfObservations.map((o, i) => ({ ...o, id: 'OP-' + String(i + 1).padStart(3, '0') })),
        failed: status.status === 'failed' ? (status.reason ?? null) : null,
        okRuns: summary.okRuns,
        errors: summary.errors,
      };
    });
    perfTask.then(
      (r) => void (perfSettled = r),
      () => {},
    );
    return perfTask;
  }
  const noPerformance: PerfResult = { comparisons: [], observations: [], failed: null };

  /** The performance result if it is ready, null while it is still running (PERF-006). */
  async function performanceNow(d: DeploymentsResult): Promise<PerfResult | PerfStop | null> {
    if (perfSkipReason) {
      await skipStage(host, reviewId, 'measure_performance', perfSkipReason);
      return noPerformance;
    }
    const stored = await results.get(reviewId, 'measure_performance');
    if (stored) return (stored.value as { skipped?: boolean }).skipped ? noPerformance : (stored.value as PerfResult);
    // A host that runs one stage per call measures here when asked to; otherwise its own step does.
    if (opts.until === 'measure_performance' && !perfTask) measurePerformance(d);
    if (opts.until === 'measure_performance' && perfTask) perfSettled = await perfTask;
    if (!perfSettled) return null;
    return perfSettled.status === 'succeeded' ? perfSettled.value : { stopped: perfSettled };
  }

  /** Waits for the measurement started by this call; a step-per-stage host finds it stored, or not yet. */
  async function performanceArrival(d: DeploymentsResult): Promise<PerfResult | PerfStop | null> {
    if (perfTask) await perfTask;
    return performanceNow(d);
  }

  /* -------------------------------------------------------- classification */

  /**
   * A model proposes, the gate decides (CLASS-003). Findings are numbered from `firstId`, so performance
   * findings that arrive after the others continue the same sequence.
   */
  async function classifyObservations(
    list: Observation[],
    ctx: {
      name: string;
      firstId: number;
      span?: Span;
      intent: IntentRecord;
      baseline: ReviewReport['baseline'];
      d: DeploymentsResult;
      link?: boolean;
      /** The stage attempt (or run) the calls belong to: their model I/O records' ids derive from it (LIFE-014). */
      attempt: string;
    },
  ): Promise<ClassifyResult> {
    const proposals = new Map<string, ClassificationProposal>();
    const reasons = new Map<string, NonNullable<Parameters<typeof decide>[0]['noAssessmentReason']>>();
    let source: { model: string; promptVersion: string } | null = null;
    let unassessed = 0;
    let providerFailures: { observationIds: string[]; message: string }[] = [];
    // CLASS-014: maintainer-created memory that applies to these observations; and the evidence the gate checks
    // citations against (every observation's was stored by the comparison). Read at once.
    const [memory, known] = await Promise.all([memoryMatches(list), evidenceIds()]);
    // MODEL-012: observations whose outcome the gate fixes whatever a model says are not sent.
    const fixedByGate = (o: Observation) => gateFixesOutcome({ observation: o, intent: ctx.intent, baseline: ctx.baseline, memory: memory.get(o.id) ?? null });
    const ask = list.filter((o) => {
      const fixed = fixedByGate(o);
      if (fixed) reasons.set(o.id, 'no_assessment_needed');
      return !fixed;
    });
    const observationIds = new Set(list.map((o) => o.id));
    const index = new Map(list.map((o, i) => [o.id, i]));
    const findingId = (i: number) => 'F-' + String(ctx.firstId + i).padStart(3, '0');
    const decideOne = (observation: Observation, link: VerifiedLink | null) => {
      const reason = reasons.get(observation.id);
      return decide({
        observation,
        proposal: proposals.get(observation.id) ?? null,
        intent: ctx.intent,
        evidenceIds: known,
        observationIds,
        baseline: ctx.baseline,
        thresholds: config.report,
        pullRequest: input.pr,
        ...(reason ? { noAssessmentReason: reason } : {}),
        memory: memory.get(observation.id) ?? null,
        link,
      });
    };
    // Model I/O is stored beside the work that follows it, and the classification waits for every write before it
    // returns: nothing that decides an outcome reads it.
    const writes: Promise<unknown>[] = [];
    const inBackground = (write: Promise<unknown>) => {
      write.catch(() => {});
      writes.push(write);
    };

    // CLASS-017, CLASS-018: deterministic links first; CLASS-020: then, only for what is still unlinked, one linker
    // call per scenario, whose proposals count only once code verified them. Every link is within one scenario, so
    // each scenario is linked on its own, as soon as the classification of its differences is in; calls for different
    // scenarios share the role's bound (MODEL-007), started in scenario order when several are ready at once.
    const linker = ctx.link ? (deps.models.linker ?? null) : null;
    const lanes = new Semaphore(Math.max(1, config.models.maxConcurrentCalls));
    // BUDGET-002, MODEL-007: classification comes before the optional links. A linker call reserves only once every
    // classification batch has made its first reservation (or the classification has ended), so a link never holds
    // budget a batch then cannot get; which call wins a tight budget does not depend on which model answers first.
    // With no more batches than the bound, every batch reserves at once and no link waits.
    const batchCount = deps.models.reasoning ? Math.ceil(ask.length / CLASSIFY_BATCH) : 0;
    const reservedBatches = new Set<number>();
    let openLinks!: () => void;
    const linksMayReserve = new Promise<void>((resolve) => (openLinks = resolve));
    if (reservedBatches.size >= batchCount) openLinks();
    const batchHooks = (batch: number): CallHooks => {
      const hooks = modelHooks(ctx.name + ':b' + batch, 'classify');
      return {
        ...hooks,
        reserve: async (e) => {
          try {
            return await hooks.reserve!(e);
          } finally {
            reservedBatches.add(batch);
            if (reservedBatches.size >= batchCount) openLinks();
          }
        },
      };
    };
    const linkContext = (name: string): TaskContext => {
      const task = taskContext(linker!, 'intent_link', name, 'classify', ctx.span);
      const hooks = task.hooks!;
      return {
        ...task,
        hooks: {
          ...hooks,
          reserve: async (e) => {
            await linksMayReserve;
            return hooks.reserve!(e);
          },
        },
      };
    };
    const linkCtx = {
      intent: ctx.intent,
      pullRequest: input.pr,
      criticalRoutes: new Set(config.routes.include.filter((r) => r.critical).map((r) => r.path)),
      // CLASS-020: a fork's description was written outside the repository; no model link is accepted for it.
      sameRepository: !input.isFork,
    };
    /**
     * CLASS-020: at most one call per scenario. The calls made, by scenario, with the differences they were about: a
     * scenario linked again (see the `model_unavailable` case below) reuses its call's answer, and the differences that
     * call was not about are recorded as an evidence gap, never asked about in a second call.
     */
    const calls = new Map<string, { about: Set<string>; result: Promise<LinkCallResult> }>();
    const notAsked = new Map<string, { checkpoint: string; differences: number }>();
    const propose = (scenarioId: string, candidates: LinkCandidate[]): Promise<LinkCallResult> => {
      const made = calls.get(scenarioId);
      if (made) {
        const fresh = candidates.filter((c) => !made.about.has(c.findingId + '=' + c.observation.id));
        if (fresh.length) notAsked.set(scenarioId, { checkpoint: fresh[0]!.observation.checkpoint, differences: fresh.length });
        else notAsked.delete(scenarioId);
        return made.result;
      }
      const result = lanes.run(() => proposeOnce('intent_link:' + scenarioId, scenarioId, candidates));
      calls.set(scenarioId, { about: new Set(candidates.map((c) => c.findingId + '=' + c.observation.id)), result });
      return result;
    };
    const proposeOnce = async (name: string, scenarioId: string, candidates: LinkCandidate[]): Promise<LinkCallResult> => {
      try {
        // Each call is reserved against the review budget before it is made (BUDGET-002) and recorded as call site
        // `intent_link` (BUDGET-006); a call the budget cannot cover is not made.
        const r = await proposeIntentLinks(linkContext(name), { candidates, intent: ctx.intent });
        inBackground(saveModelIo([r.io], ctx.d, ctx.attempt + ':' + name));
        return { ok: true, proposals: r.value, model: r.io.model };
      } catch (error) {
        if (!(error instanceof YomoraiError) || !LINK_CALL_FAILURES.has(error.code)) throw error;
        log.warn('intent_link_skipped', { scenarioId, code: error.code });
        return { ok: false, code: error.code, message: error.message };
      }
    };
    const scenarioIds = [...new Set(list.map((o) => o.scenarioId))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const byScenario = new Map(scenarioIds.map((id) => [id, list.filter((o) => o.scenarioId === id)]));
    const waitingFor = new Map(scenarioIds.map((id) => [id, ask.filter((o) => o.scenarioId === id).length]));
    const linking = new Map<string, ReturnType<typeof linkAndDecide<ReturnType<typeof decideOne>>>>();
    const linkReady = () => {
      if (!ctx.link) return;
      for (const id of scenarioIds) {
        if (linking.has(id) || waitingFor.get(id)! > 0) continue;
        const run = linkAndDecide({
          observations: byScenario.get(id)!,
          ctx: linkCtx,
          decideOne,
          findingId: (o) => findingId(index.get(o.id)!),
          linkable: (o) => !fixedByGate(o),
          ...(linker ? { propose } : {}),
        });
        run.catch(() => {});
        linking.set(id, run);
      }
    };
    const classified = (ids: readonly string[]) => {
      for (const id of ids) {
        const o = list[index.get(id)!]!;
        waitingFor.set(o.scenarioId, waitingFor.get(o.scenarioId)! - 1);
      }
      linkReady();
    };

    try {
      linkReady();
      if (deps.models.reasoning && ask.length) {
        try {
          // MODEL-007: batches run concurrently up to the per-role bound, each reserved and recorded on its own.
          // VISUAL-008: no output of the vision model reaches the classifier.
          const r = await proposeClassifications(
            taskContext(deps.models.reasoning, 'classify', ctx.name, 'classify', ctx.span),
            { observations: ask, intent: ctx.intent },
            {
              concurrency: config.models.maxConcurrentCalls,
              hooksFor: batchHooks,
              // A batch's answer completes the classification of the scenarios it was the last one for.
              onBatch: (b) => {
                for (const p of b.proposals) proposals.set(p.observationId, p);
                for (const id of b.failed) reasons.set(id, b.reason ?? 'invalid_model_output');
                classified(b.observationIds);
              },
            },
          ).finally(openLinks);
          inBackground(saveModelIo(r.io, ctx.d, ctx.attempt + ':' + ctx.name));
          for (const p of r.proposals) proposals.set(p.observationId, p);
          for (const [id, reason] of Object.entries(r.failures)) reasons.set(id, reason);
          unassessed = r.failedObservationIds.length;
          providerFailures = r.providerFailures;
          const last = r.io.at(-1);
          source = last ? { model: last.model, promptVersion: last.promptVersion } : { model: deps.models.reasoning.model, promptVersion: PROMPT_VERSIONS.classify };
        } catch (error) {
          if (!(error instanceof YomoraiError) || error.code !== 'model_unavailable') throw error;
          unassessed = ask.length;
          // No batch's answer counts then, not even one that came in before; scenarios linked on such answers are
          // linked again without them, on the answer of the call already made for them (CLASS-020: one call per
          // scenario). A difference that call was not about is an evidence gap.
          await Promise.allSettled(linking.values());
          proposals.clear();
          for (const o of ask) reasons.delete(o.id);
          linking.clear();
          for (const id of scenarioIds) waitingFor.set(id, 0);
          linkReady();
        }
      } else if (!deps.models.reasoning) unassessed = ask.length;
      // Whatever was not classified by a batch (no model, or none available) is decided without an assessment now.
      classified(ask.filter((o) => waitingFor.get(o.scenarioId)! > 0).map((o) => o.id));
    } catch (error) {
      // The classification failed: nothing more is linked, and what already started settles before the stage fails.
      openLinks();
      await Promise.allSettled([...linking.values(), ...writes]);
      throw error;
    }

    // Every scenario's links, and every model I/O write, settled; the first failure, in scenario order, fails the stage.
    const parts = await Promise.allSettled([...linking.values()]);
    const stored = await Promise.allSettled(writes);
    for (const x of [...parts, ...stored]) if (x.status === 'rejected') throw x.reason;
    // The scenarios' results in scenario order, as one call over every scenario gives them.
    const linked = ctx.link
      ? (() => {
          const done = scenarioIds.map((id) => (parts[[...linking.keys()].indexOf(id)] as PromiseFulfilledResult<Awaited<ReturnType<typeof linkAndDecide<ReturnType<typeof decideOne>>>>>).value);
          const decided = new Map<string, ReturnType<typeof decideOne>>();
          done.forEach((part, k) => byScenario.get(scenarioIds[k]!)!.forEach((o, j) => decided.set(o.id, part.decisions[j]!)));
          return { decisions: list.map((o) => decided.get(o.id)!), proposals: done.flatMap((part) => part.proposals), skipped: done.flatMap((part) => part.skipped) };
        })()
      : null;
    const decisions = linked?.decisions ?? list.map((o) => decideOne(o, null));
    for (const p of linked?.proposals ?? []) if (!p.accepted) log.info('intent_link_refused', { scenarioId: p.scenarioId, findingId: p.findingId, reason: p.reason });
    // CLASS-020: a skipped call is an evidence gap, never a guess.
    const gaps: EvidenceGap[] = (linked?.skipped ?? []).map((x) => ({
      kind: 'model_io',
      environment: 'preview',
      scenarioId: x.scenarioId,
      checkpoint: x.checkpoint,
      reason: 'intent link proposal for ' + x.differences + ' difference(s) not made (' + x.code + '): ' + x.message,
    }));
    // CLASS-020: so are the differences a scenario's one call was not about (its classification was withdrawn after
    // the call was made); a call that failed is already one.
    for (const id of scenarioIds) {
      const x = notAsked.get(id);
      if (!x || !(await calls.get(id)!.result).ok) continue;
      gaps.push({
        kind: 'model_io',
        environment: 'preview',
        scenarioId: id,
        checkpoint: x.checkpoint,
        reason:
          'intent link proposal for ' + x.differences + ' difference(s) not made (model_unavailable): the classification was unavailable after this scenario was linked, and a scenario is linked once',
      });
    }
    // MODEL-016: differences the provider could not assess are an evidence gap, with the provider's error code.
    // CLASS-007: one gap per scenario and checkpoint the failed batch covers, so each is weighed against the
    // differences it actually concerns, not only the batch's first.
    for (const f of providerFailures) {
      const places = new Map<string, { scenarioId: string; checkpoint: string; n: number }>();
      for (const id of f.observationIds) {
        const o = list.find((x) => x.id === id);
        if (!o) continue;
        const key = o.scenarioId + '\u0000' + o.checkpoint;
        const p = places.get(key) ?? { scenarioId: o.scenarioId, checkpoint: o.checkpoint, n: 0 };
        p.n++;
        places.set(key, p);
      }
      for (const p of places.values())
        gaps.push({
          kind: 'model_io',
          environment: 'preview',
          scenarioId: p.scenarioId,
          checkpoint: p.checkpoint,
          reason: 'AI assessment for ' + p.n + ' difference(s) not made (provider_unavailable): ' + f.message,
        });
    }
    const linkProposals: IntentLinkProposalRecord[] = linked?.proposals ?? [];

    const findings = list.map((observation, i) => {
      const decision = decisions[i]!;
      const proposal = proposals.get(observation.id) ?? null;
      const gate = ctx.span?.child('gate ' + observation.id, { type: 'guardrail', input: { proposed: proposal?.classification ?? null, kind: observation.kind } });
      gate?.end({ output: { decided: decision.classification, severity: decision.severity, rules: decision.rules } });
      return buildFinding({ id: findingId(i), observation, decision, originalProposal: proposal, visualDescription: null, source });
    });
    return { findings, unassessed, ...(gaps.length ? { gaps } : {}), ...(linkProposals.length ? { linkProposals } : {}) };
  }

  /** CLASS-014: active memory entries matching observations, by observation id. */
  async function memoryMatches(list: Observation[]): Promise<Map<string, { id: string; createdBy: string; expiresAt: string }>> {
    return matchMemory(await deps.store.listMemoryEntries(target.repository, { activeAt: new Date(deps.clock.now()).toISOString() }), list);
  }

  /** CLASS-014: proposals from the repository's last six finished reviews (this one included). */
  async function proposeFromHistory(): Promise<void> {
    const recent = (await deps.store.listReviews({ repository: target.repository, limit: 12 })).items.filter((r) => r.state === 'succeeded' || r.id === reviewId).slice(0, 6);
    const withFindings = await Promise.all(recent.map(async (r) => ({ reviewId: r.id, findings: await deps.store.listFindings(r.id) })));
    await proposeNoiseCandidates(deps.store, { repository: target.repository, recent: withFindings, nowMs: deps.clock.now(), idFor: (fp) => 'nc_' + fp.slice(0, 16) });
  }

  /** Performance findings, classified once and recorded, whenever the measurement arrives (PERF-006). */
  async function performanceFindings(perf: PerfResult, before: number, d: DeploymentsResult): Promise<{ findings: Finding[]; unassessed: number }> {
    if (!perf.observations.length) return { findings: [], unassessed: 0 };
    const stored = await deps.store.getPart?.(reviewId, 'classify', 'performance');
    if (stored) return stored.value as { findings: Finding[]; unassessed: number };
    const intent = (await results.get(reviewId, 'analyze_intent'))?.value as { intent: IntentRecord } | undefined;
    const r = await classifyObservations(perf.observations, { name: 'classify:perf', firstId: before + 1, intent: intent!.intent, baseline: d.baseline, d, attempt: thisRun() });
    await deps.store.putPart?.(reviewId, 'classify', 'performance', r);
    return r;
  }

  /* --------------------------------------------------------------- report */

  interface ReportInput {
    d: DeploymentsResult;
    intent: IntentRecord;
    runs: ScenarioRuns[];
    omitted: Scenario[];
    gaps: EvidenceGap[];
    ignored: ReviewReport['ignoredRuntimeEvents'];
    masked: ReviewReport['maskedRegions'];
    findings: Finding[];
    unassessed: number;
    notes: (string | null)[];
    /** CLASS-009: notes on the evidence that do not make the review partial. */
    evidenceNotes?: string[];
    testCandidates: number;
    /** CLASS-020: every link a model proposed, with whether code verified it. */
    linkProposals?: IntentLinkProposalRecord[];
  }

  /**
   * VISUAL-008: descriptions are attached to findings as text only. Classification, severity, confidence and
   * everything the conclusion is computed from stay as the gate decided them.
   */
  function withDescriptions(findings: Finding[], vision: VisionResult | null): Finding[] {
    if (!vision?.descriptions.length) return findings;
    const byObservation = new Map(vision.descriptions.map((v) => [v.observationId, v]));
    return findings.map((f) => {
      const v = byObservation.get(f.observation.id);
      if (!v) return f;
      const assessment = f.assessment
        ? { ...f.assessment, visualDescription: v.description }
        : { explanation: '', model: deps.models.visual?.model ?? 'unknown', promptVersion: PROMPT_VERSIONS.visual, visualDescription: v.description };
      return { ...f, assessment, component: f.component === 'unknown' && v.component ? v.component : f.component };
    });
  }

  /** Notes that do not make the review partial: route scoping when it is on (SCEN-011), what vision could not do. */
  function notesOf(r: ReportInput, vision: VisionResult | 'pending' | null): string[] {
    const out: string[] = [];
    if (config.budgets.limits.deriveOn === 'changed_routes') {
      const limited = new Map<string, string>();
      for (const s of r.omitted)
        if (s.status === 'route_not_changed' && !limited.has(s.route)) limited.set(s.route, (s.notes.at(-1) ?? '').replace(/^not run: /, '').replace(/ \(budgets[^)]*\)$/, ''));
      out.push(
        'Interaction scenarios run only on routes the pull request changes (budgets.limits.deriveOn: changed_routes). ' +
          (limited.size ? 'Limited to the load scenario: ' + [...limited].map(([route, why]) => route + ' (' + why + ')').join('; ') + '.' : 'No route was limited.'),
      );
    }
    out.push(...(r.evidenceNotes ?? []));
    if (vision && vision !== 'pending' && vision.note) out.push(vision.note);
    return out;
  }

  /**
   * GH-008: masked crops for the comment, when the repository wants them (`report.commentImages`) and the host
   * can serve them (`deps.commentImages`). Images are an addition to the report: whatever goes wrong here leaves
   * the comment with links only and never changes the verdict.
   */
  async function commentImagesOf(findings: Finding[], scenarios: readonly Scenario[]): Promise<NonNullable<ReviewReport['commentImages']>> {
    if (!wantsCommentImages(config, deps)) return [];
    const byId = new Map(scenarios.map((s) => [s.id, s]));
    try {
      return await commentImagesFor(findings, {
        reviewId,
        // GH-008: a scenario with an authentication profile (or one not known here) gets no crop, in either environment.
        authenticated: (id) => {
          const s = byId.get(id);
          return !s || s.authProfile !== null || profileFor(s, 'production', config) !== null || profileFor(s, 'preview', config) !== null;
        },
        store: deps.store,
        blobs: deps.blobs,
        bytesOf: async (id) => bytesOf(id),
        domOf,
        fills: (dom) => sensitiveBoxes(dom, config, redactor),
        scaleOf: (viewport) => profiles[viewport]?.deviceScaleFactor ?? 1,
        fallbackExpiry: () => expiresAt('image_crop'),
        nowIso: () => new Date(deps.clock.now()).toISOString(),
        stored: (id, bytes) => meterStorage(id, 'report', bytes),
      });
    } catch (error) {
      if (error instanceof YomoraiError && (error.code === 'cancelled' || error.code === 'stale_review')) throw error;
      log.warn('comment_images_failed', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /**
   * The report, with performance pending (null) or measured, and visual descriptions attached, pending or not
   * needed (`vision`: the described result, `'pending'`, or null); stored as the review's current report.
   */
  async function buildReport(r: ReportInput, perf: PerfResult | null, perfPart: { findings: Finding[]; unassessed: number } | null, vision: VisionResult | 'pending' | null): Promise<ReviewReport> {
    const findings = withDescriptions([...r.findings, ...(perfPart?.findings ?? [])], vision === 'pending' ? null : vision);
    const unassessed = r.unassessed + (perfPart?.unassessed ?? 0);
    // SCEN-010: routes the pull request does not affect, and derived scenarios beyond the per-route limit, are
    // listed with their reason; they are scoping by design and do not make the review partial. Scenarios
    // left out by the scenario limit do.
    const leftOut = r.omitted.filter(countsAsPartial);
    const skippedScenarios = r.runs.filter((x) => !x.preview || !x.production).length + leftOut.length;
    // GH-011, CLASS-007: an AI request that could not be made weighs on the outcome only through a difference it
    // concerns (same scenario and checkpoint) that counts toward the verdict. One that concerns only intended,
    // environmental or informational differences stays an evidence gap and is said in a note; it is not partial.
    const at = (x: { scenarioId: string; checkpoint: string }) => x.scenarioId + '\u0000' + x.checkpoint;
    const weighed = new Set(findings.filter(affectsVerdict).map((f) => at(f.observation)));
    const modelGaps = r.gaps.filter((g) => g.kind === 'model_io' && weighed.has(at(g))).length;
    const quietModelGaps = r.gaps.filter((g) => g.kind === 'model_io').length - modelGaps;
    const gapCount = r.gaps.length - quietModelGaps;
    const partialReasons: string[] = r.notes.filter((n): n is string => Boolean(n));
    // CLASS-007: a difference decided without an assessment weighs on the outcome only when it counts toward the
    // verdict; the others are said in the note below, never as a reason the review is partial.
    const unassessedFindings = findings.filter((f) => f.gate.rules.some((rule) => NO_ASSESSMENT_RULES.has(rule)));
    const quietUnassessed = Math.min(unassessed, unassessedFindings.filter((f) => !affectsVerdict(f)).length);
    const weighedUnassessed = unassessed - quietUnassessed;
    if (weighedUnassessed && deps.models.reasoning) partialReasons.push(weighedUnassessed + ' difference(s) were decided without a model assessment');
    const notCompared = r.runs.filter((x) => !x.preview || !x.production).length;
    if (notCompared) partialReasons.push(notCompared + ' scenario(s) did not run in both environments');
    // Source files of the application changed, yet nothing was compared: that is not a clean result.
    if (!r.runs.some((x) => x.preview && x.production) && r.intent.affectedComponents.length > 0)
      partialReasons.push('application files changed but no scenario could be compared; configure routes or scenarios for them');
    const partial = partialReasons.length > 0 || gapCount > 0 || skippedScenarios > 0;
    // GH-011: a model that could not be asked is not missing evidence: the pages were captured, the rules decided.
    if (gapCount - modelGaps) partialReasons.push(gapCount - modelGaps + ' piece(s) of evidence could not be captured');
    if (modelGaps) partialReasons.push((modelGaps === 1 ? '1 AI request' : modelGaps + ' AI requests') + ' could not be made, so the differences they concern were decided by the rules alone');
    if (leftOut.length) partialReasons.push(leftOut.length + ' scenario(s) were left out by the scenario limit');
    // BUDGET-006: the review's cost is the sum of its ledger entries (an estimate at the dated price table).
    const ledger = await deps.store.listSpend({ reviewId });
    const spent = ledger.reduce((n, e) => n + e.costMicros, 0) / 1_000_000;
    // CLASS-006: the models that answered, by the task their operation was for (`<review>:model:<task>[:…]:<try>`;
    // a repair or a fallback call answers for its task). A call that failed or was refused answered nothing.
    const modelCalls = new Map<string, { model: string; task: 'intent' | 'classify' | 'visual' | 'intent_link' }>();
    for (const e of ledger) {
      if (e.category !== 'model' || !e.model || e.status === 'error' || e.status === 'refused') continue;
      const task = e.opId.startsWith(reviewId + ':model:') ? e.opId.slice(reviewId.length + 7).split(':')[0] : undefined;
      if (task === 'intent' || task === 'classify' || task === 'visual' || task === 'intent_link') modelCalls.set(e.model + '\u0000' + task, { model: e.model, task });
    }
    const categories: ReviewReport['categories'] = {};
    for (const c of ALL_CATEGORIES) {
      if (!wants(c)) categories[c] = { status: 'not_requested' };
      else if (c === 'performance')
        categories[c] = perfSkipReason
          ? { status: 'skipped', reason: !deps.performance ? 'no performance provider is configured' : perfSkipReason }
          : perf === null
            ? { status: 'pending', reason: 'performance measurement is still running' }
            : performanceStatus(deps.performance!.name, { okRuns: perf.okRuns ?? 0, errors: perf.errors ?? [] });
      else
        categories[c] = {
          status: r.runs.some((x) => x.preview && x.production) ? (gapCount ? 'partial' : 'completed') : 'partial',
          ...(r.runs.some((x) => x.preview && x.production) ? {} : { reason: 'no scenario ran in both environments' }),
        };
    }
    const notes = notesOf(r, vision);
    if (quietUnassessed && deps.models.reasoning)
      notes.push((quietUnassessed === 1 ? '1 difference was' : quietUnassessed + ' differences were') + ' decided without a model assessment; none of them affects the verdict.');
    if (quietModelGaps)
      notes.push(
        (quietModelGaps === 1 ? '1 AI request could not be made; the differences it concerns' : quietModelGaps + ' AI requests could not be made; the differences they concern') +
          ' do not affect the verdict, so the rules alone decided them.',
      );
    const images = await commentImagesOf(findings, [...r.runs.map((x) => x.scenario), ...r.omitted]);
    const report: ReviewReport = {
      reviewId,
      target,
      generatedAt: new Date(deps.clock.now()).toISOString(),
      deployments: [r.d.production, r.d.preview],
      baseline: r.d.baseline,
      intent: r.intent,
      scenarios: [...r.runs.map((x) => x.scenario), ...r.omitted],
      findings,
      evidenceGaps: r.gaps,
      performance: perf?.comparisons ?? [],
      categories,
      ignoredRuntimeEvents: r.ignored,
      maskedRegions: r.masked,
      testCandidates: r.testCandidates,
      partial,
      partialReasons: [...new Set(partialReasons)],
      conclusion: conclude(findings, { failOn: config.report.failOn, partial }),
      costUsd: spent,
      // VISUAL-008, GH-005: descriptions still being produced, and what vision could not do, as notes only.
      ...(vision === 'pending' ? { pendingDescriptions: true } : {}),
      ...(notes.length ? { notes } : {}),
      ...(images.length ? { commentImages: images } : {}),
      // GH-009: the origins links in the report may point at (DEPLOY-006).
      allowedOrigins: { production: [...config.environments.production.origins], preview: [...config.environments.preview.origins] },
      ...(r.linkProposals?.length ? { intentLinkProposals: r.linkProposals } : {}),
      ...(modelCalls.size ? { modelCalls: [...modelCalls.values()] } : {}),
    };
    // Independent records of the same report, written at once.
    await allOf(
      perfPart?.findings.length || (vision && vision !== 'pending' && vision.descriptions.length) ? deps.store.saveFindings(reviewId, findings) : Promise.resolve(),
      deps.store.saveGaps(reviewId, report.evidenceGaps),
      deps.store.saveReport(report),
      partial ? deps.coordinator.setPartial(reviewId) : Promise.resolve(),
    );
    return report;
  }

  /**
   * Publishes with the coordinator's permit (LIFE-007, GH-003). Returns why it did not, or null.
   * `interim`: results so far while performance is measured (PERF-006). `verdict`: the check run's conclusion
   * and the comment (LIFE-015). `enrichment`: the one comment edit that adds visual descriptions, permitted
   * only while the head is current and for the conclusion the verdict published (LIFE-015, GH-005).
   */
  async function publishReport(report: ReviewReport, kind: 'interim' | 'verdict' | 'enrichment'): Promise<{ status: 'stopped'; reason: string } | null> {
    const cp = await deps.coordinator.checkpoint(reviewId);
    if (cp.action !== 'continue') return { status: 'stopped', reason: cp.reason };
    const started = await deps.coordinator.stageStarted(reviewId, 'publish');
    if (!started.run && started.reason !== 'already_completed') return { status: 'stopped', reason: started.reason };
    const permit = await deps.coordinator.authorizePublication(
      reviewId,
      kind === 'interim' ? { interim: true } : kind === 'enrichment' ? { enrichment: true, conclusion: report.conclusion } : { conclusion: report.conclusion },
    );
    if (!permit.ok) {
      // A refused edit leaves the published verdict as it is; only a refused verdict ends the publish stage.
      if (kind !== 'enrichment') await deps.coordinator.stageFinished(reviewId, 'publish', { status: 'skipped', message: 'not published: ' + permit.reason });
      return { status: 'stopped', reason: permit.reason };
    }
    // BUDGET-008: the comment's cost footer, only when the repository turned it on.
    const spend = config.report.costFooter ? await readSpendView(deps.store, { kind: 'review', id: reviewId, period: null }, book) : null;
    await deps.publish({
      report,
      reviewId,
      target,
      partial: report.partial,
      ...(kind === 'interim' ? { interim: true } : {}),
      ...(kind === 'enrichment' ? { enrichment: true } : {}),
      ...(spend ? { spend } : {}),
    });
    return null;
  }

  /* ------------------------------------------------------- test candidates */

  /**
   * TESTGEN-001, TESTGEN-005: test candidates from the runs whose behaviour is verified, once the verdict is
   * published. The stage runs once: a failure is recorded on it (the dashboard shows it) and never fails the
   * review or changes what was published. A retried call finds the stored count; the generator itself does not
   * store a second candidate for a scenario. Returns the number of candidates, or why the review stopped.
   */
  async function generateTestCandidates(findings: Finding[], runs: ScenarioRuns[], d: DeploymentsResult): Promise<number | { status: 'stopped'; reason: string }> {
    const stored = await results.get(reviewId, 'generate_tests');
    if (stored) return (stored.value as { count?: number }).count ?? 0;
    if (!deps.generateTests) {
      await skipStage(host, reviewId, 'generate_tests', 'no test generator is configured');
      return 0;
    }
    const cp = await deps.coordinator.checkpoint(reviewId);
    if (cp.action !== 'continue') return { status: 'stopped', reason: cp.reason };
    const started = await deps.coordinator.stageStarted(reviewId, 'generate_tests');
    if (!started.run) {
      if (started.reason !== 'already_completed') return { status: 'stopped', reason: started.reason };
      // Ended before its result was stored (a failure recorded by an attempt that then died): it stays ended.
      await deps.store.put(reviewId, 'generate_tests', { count: 0 });
      return 0;
    }
    const span = root.child('stage:generate_tests', { metadata: { attempt: started.attempt, stage: 'generate_tests' } });
    // TESTGEN-001: a test preserves verified behaviour. A route with a difference that is not
    // intended or environmental is not verified, so nothing on it becomes a test candidate.
    const unsettled = new Set(findings.filter((f) => f.classification !== 'intended_change' && f.classification !== 'environmental_difference').map((f) => f.route + '|' + f.viewport));
    const eligible = runs.filter((r) => r.preview && r.production && !unsettled.has(r.scenario.route + '|' + r.scenario.viewport));
    try {
      const generated = await deps.generateTests({ input, runs: eligible, deployments: d });
      // An attempt that died after storing candidates left them stored; the generator adds only the others.
      const count = Math.max(generated, (await deps.store.listTestCandidates({ reviewId })).length);
      await deps.store.put(reviewId, 'generate_tests', { count });
      await deps.coordinator.stageFinished(reviewId, 'generate_tests', { status: 'succeeded' });
      span.end({ metadata: { outcome: 'succeeded', count } });
      return count;
    } catch (error) {
      const code = error instanceof YomoraiError ? error.code : 'internal';
      const message = 'test candidates were not generated: ' + (error instanceof Error ? error.message : String(error));
      span.end({ level: 'ERROR', statusMessage: code, metadata: { outcome: 'failed' } });
      await deps.coordinator.stageFinished(reviewId, 'generate_tests', { status: 'failed', errorCode: code, message });
      if (code === 'cancelled' || code === 'stale_review') return { status: 'stopped', reason: code };
      log.warn('test_generation_failed', { errorCode: code });
      await deps.store.put(reviewId, 'generate_tests', { count: 0, failed: code });
      return 0;
    }
  }

  /* =============================================================== stages */

  try {
    // BUDGET-007: a configured model without a price never runs; the review says so before anything starts.
    for (const m of [deps.models.visual, deps.models.reasoning, deps.models.visualFallback, deps.models.reasoningFallback, deps.models.linker, deps.models.linkerFallback]) {
      if (!m) continue;
      try {
        assertPriced(book, m.provider, m.model);
      } catch (error) {
        const e = error as YomoraiError;
        log.warn('unpriced_operation', { model: m.model });
        await deps.coordinator.fail(reviewId, { code: e.code, message: e.message, stage: null });
        return finish({ status: 'failed', code: e.code, message: e.message });
      }
    }
    // MODEL-007: intent inference needs only the pull request and the known routes, so it starts beside
    // deployment discovery. With sitemap discovery the known routes come from the preview, so it waits.
    type IntentCall = { ok: true; r: Awaited<ReturnType<typeof inferIntent>> } | { ok: false; error: unknown };
    let earlyIntent: Promise<IntentCall> | null = null;
    const startIntent = (): Promise<IntentCall> => {
      const first = analyzePullRequest({ pr: input.pr, files: input.files, routesConfig: config.routes });
      return inferIntent(taskContext(deps.models.reasoning!, 'intent', 'intent', 'analyze_intent', root), {
        pr: input.pr,
        knownRoutes: knownRoutes(
          config,
          first.routes.map((r) => r.path),
        ).map((k) => k.path),
        directRoutes: first.intent.affectedRoutes.filter((x) => x.impact === 'direct').map((x) => x.path),
      }).then(
        (r): IntentCall => ({ ok: true, r }),
        (error: unknown): IntentCall => ({ ok: false, error }),
      );
    };
    if (opts.intent) {
      // MODEL-007: the intent step of a host that runs stages as separate steps. The answer is recorded as a part of
      // the stage; model I/O is stored as evidence by the stage, once the deployments it belongs to are known.
      if (!deps.models.reasoning || config.routes.discover.includes('sitemap') || !deps.store.putPart || !deps.store.getPart) return pause();
      // LIFE-006, BUDGET-004: the call is made only while the review may go on (not cancelled, superseded or out of
      // budget, and within its duration limit), checked beside the reads; the stage that uses the answer starts, and
      // is recorded, as every stage is.
      const [recorded, inferred, checkpoint] = await Promise.all([
        results.get(reviewId, 'analyze_intent'),
        deps.store.getPart(reviewId, 'analyze_intent', INTENT_PART),
        deps.coordinator.checkpoint(reviewId),
      ]);
      if (recorded || inferred) return pause();
      if (checkpoint.action !== 'continue' || deps.clock.now() > host.deadlineMs!) {
        log.info('intent_call_not_started', { reason: checkpoint.action === 'continue' ? 'duration_limit' : checkpoint.reason });
        return pause();
      }
      const t0 = deps.clock.now();
      const call = await startIntent();
      const durationMs = deps.clock.now() - t0;
      deps.metrics?.duration('intent_call_ms', durationMs, { outcome: call.ok ? 'succeeded' : 'failed' });
      log.info('intent_call_finished', { outcome: call.ok ? 'succeeded' : 'failed', durationMs, ...(call.ok ? {} : { errorCode: call.error instanceof YomoraiError ? call.error.code : 'internal' }) });
      if (call.ok) await deps.store.putPart(reviewId, 'analyze_intent', INTENT_PART, { value: call.r.value, io: config.models.retention === 'none' ? null : call.r.io } satisfies InferredIntent);
      else if (call.error instanceof YomoraiError && ADVISORY_FAILURES.includes(call.error.code))
        await deps.store.putPart(reviewId, 'analyze_intent', INTENT_PART, { failed: { code: call.error.code, message: call.error.message } } satisfies InferredIntent);
      // Any other failure is left to the stage, which makes the call again and fails as it would have.
      return pause();
    }
    // Not in a run that only measures performance (PERF-006): that step runs beside the intent stage and would call the model a second time.
    const [intentRecorded, inferredPart] =
      deps.models.reasoning && !config.routes.discover.includes('sitemap') && opts.until !== 'discover_deployments' && !opts.batch && !opts.performance
        ? await Promise.all([results.get(reviewId, 'analyze_intent'), deps.store.getPart?.(reviewId, 'analyze_intent', INTENT_PART) ?? null])
        : [true, null];
    if (!intentRecorded) {
      // The answer of a host's intent step, if it recorded one; otherwise the call starts now, beside discovery.
      const inferred = inferredPart?.value as InferredIntent | undefined;
      earlyIntent = inferred
        ? Promise.resolve(
            'failed' in inferred
              ? { ok: false, error: new YomoraiError(inferred.failed.code as YomoraiError['code'], inferred.failed.message) }
              : { ok: true, r: { value: inferred.value, io: inferred.io as ModelIoRecord } },
          )
        : startIntent();
    }

    // 1. Deployments
    const s1 = await runStage<DeploymentsResult>(host, reviewId, 'discover_deployments', async () => {
      if (input.deployments)
        return { ...input.deployments, baseline: input.deployments.production.sha === null ? 'unknown' : input.deployments.production.sha === target.baseSha ? 'matches_base' : 'differs_from_base' };
      if (!deps.github) throw new YomoraiError('invalid_config', 'Deployment discovery needs GitHub access; pass the production and preview URLs instead.');
      // DEPLOY-002: every rejection is audited, and the stage settles only once those records are written.
      const audits: Promise<unknown>[] = [];
      const find = (environment: Environment) =>
        discoverDeployment(
          {
            repository: target.repository,
            prNumber: target.prNumber,
            headSha: target.headSha,
            baseSha: target.baseSha,
            environment,
            config: config.environments[environment],
            github: deps.github!,
            secrets: deps.secrets,
            fetch: deps.fetch,
          },
          {
            clock: deps.clock,
            sleep: deps.sleep,
            ...(deps.deploymentProviders ? { providers: deps.deploymentProviders } : {}),
            onRejected: (candidate, reason) =>
              void audits.push(
                deps.store.appendAudit({
                  actor: { type: 'system', id: 'discovery' },
                  action: 'deployment_url_rejected',
                  target: { repository: target.repository, prNumber: target.prNumber, sha: target.headSha, reviewId, subject: redactor.redact(candidate.url).slice(0, 200) },
                  outcome: 'denied',
                  reason: String(reason),
                }),
              ),
          },
        );
      let found: [Awaited<ReturnType<typeof find>>, Awaited<ReturnType<typeof find>>] | undefined;
      try {
        found = [await find('preview'), await find('production')];
      } finally {
        const written = await Promise.allSettled(audits);
        const failed = written.find((w): w is PromiseRejectedResult => w.status === 'rejected');
        // A discovery failure is the error that matters; otherwise an unwritten audit record fails the stage.
        if (failed && found) throw failed.reason;
      }
      const [preview, production] = found!;
      const result: DeploymentsResult = { preview: preview.deployment, production: production.deployment, baseline: production.baseline ?? 'unknown' };
      await deps.store.saveDeployments(reviewId, [result.production, result.preview]);
      return result;
    });
    if (s1.status !== 'succeeded') return finish(s1);
    if (opts.performance) {
      // PERF-006: the performance step of a host that runs stages as separate steps.
      if (perfSkipReason) {
        await skipStage(host, reviewId, 'measure_performance', perfSkipReason);
        return pause();
      }
      const r = await measurePerformance(s1.value);
      return r.status === 'succeeded' ? pause() : finish(r);
    }
    if (opts.until === 'discover_deployments') return pause();
    const d = s1.value;
    // PERF-006: measurement starts as soon as both deployments are known and runs beside the browser stages.
    if (!perfSkipReason && !opts.until && !opts.batch) void measurePerformance(d);
    if (input.deployments) await deps.store.saveDeployments(reviewId, [d.production, d.preview]);

    // 2. Intent
    const s2 = await runStage<{ intent: IntentRecord; routes: KnownRoute[]; note: string | null }>(host, reviewId, 'analyze_intent', async ({ attempt, span }) => {
      let sitemapPaths: string[] | undefined;
      if (config.routes.discover.includes('sitemap')) {
        try {
          const res = await deps.fetch(d.preview.url.replace(/\/+$/, '') + '/sitemap.xml', { redirect: 'manual' });
          if (res.ok) sitemapPaths = routesFromSitemap(await res.text(), concreteOrigins(config.environments.preview.origins, d.preview.url));
        } catch {
          sitemapPaths = undefined;
        }
      }
      const first = analyzePullRequest({ pr: input.pr, files: input.files, routesConfig: config.routes, ...(sitemapPaths ? { sitemapPaths } : {}) });
      const known = knownRoutes(
        config,
        first.routes.map((r) => r.path),
      );
      let analysis = first;
      let note: string | null = null;
      if (deps.models.reasoning) {
        try {
          const early = earlyIntent ? await earlyIntent : null;
          earlyIntent = null;
          if (early && !early.ok) throw early.error;
          const r = early?.ok
            ? early.r
            : await inferIntent(taskContext(deps.models.reasoning, 'intent', 'intent', 'analyze_intent', span), {
                pr: input.pr,
                knownRoutes: known.map((k) => k.path),
                directRoutes: first.intent.affectedRoutes.filter((x) => x.impact === 'direct').map((x) => x.path),
              });
          // An answer recorded by the intent step without model I/O (retention `none`) has nothing to store.
          if (r.io) await saveModelIo([r.io], d, 'analyze_intent:' + attempt + ':intent');
          analysis = analyzePullRequest({
            pr: input.pr,
            files: input.files,
            routesConfig: config.routes,
            modelOutput: r.value,
            model: { model: r.io.model, promptVersion: r.io.promptVersion },
            ...(sitemapPaths ? { sitemapPaths } : {}),
          });
        } catch (error) {
          // MODEL-003: an unusable reply leaves the deterministic record, with its higher uncertainty.
          if (!(error instanceof YomoraiError) || !ADVISORY_FAILURES.includes(error.code)) throw error;
          note = 'intent was not assessed by a model: ' + error.code;
        }
      }
      await deps.store.saveIntent(reviewId, analysis.intent);
      return { intent: analysis.intent, routes: known, note };
    });
    if (s2.status !== 'succeeded') return finish(s2);
    if (opts.until === 'analyze_intent') return pause();
    const { intent, routes } = s2.value;
    affectedPaths = intent.affectedRoutes.map((r) => r.path);
    changeScope = intent.changeScope;

    // 3. Scenarios
    const s3 = await runStage<{ scenarios: Scenario[]; omitted: Scenario[] }>(host, reviewId, 'plan_scenarios', async () => {
      // An affected route pattern such as /products/:id is visited through a configured concrete path.
      const concrete: IntentRecord = {
        ...intent,
        affectedRoutes: intent.affectedRoutes.flatMap((r) => {
          if (!r.path.includes(':') && !r.path.includes('*')) return [r];
          return routes
            .filter((k) => !k.path.includes(':') && matchRoutePath(r.path, k.path) >= 0)
            .slice(0, 2)
            .map((k) => ({ ...r, path: k.path }));
        }),
        // SCEN-014: a scope entry such as /products/:id covers every known concrete route it matches.
        ...(intent.changeScope
          ? {
              changeScope: {
                ...intent.changeScope,
                routes: concreteScopeRoutes(intent.changeScope.routes, routes),
              },
            }
          : {}),
      };
      let plan = planScenarios({ config, intent: concrete, routes });
      let scenarios = plan.scenarios;
      if (input.only?.routes) scenarios = scenarios.filter((s) => input.only!.routes!.includes(s.route));
      if (input.only?.viewports) scenarios = scenarios.filter((s) => input.only!.viewports!.includes(s.viewport));
      plan = { ...plan, scenarios };
      await deps.store.saveScenarios(reviewId, [...plan.scenarios, ...plan.omitted]);
      return { scenarios: plan.scenarios, omitted: plan.omitted };
    });
    if (s3.status !== 'succeeded') return finish(s3);
    if (opts.until === 'plan_scenarios') return pause({ planned: s3.value.scenarios });

    // Workflow batch step (LIFE-013): run these scenarios' executions and comparisons, record them, report
    // what visits found, and leave every stage to its own step. A visit's derived scenarios that run whatever the
    // other visits find start as soon as its preview has found them, beside its production passes, in this batch's
    // pool (SCEN-007, SCEN-010, BROWSER-009). Which ones depends only on that visit's own page and the limits, so a
    // retried or replayed step runs the same ones.
    if (opts.batch) {
      generation = opts.batch.generation;
      const planned = s3.value.scenarios;
      const found: Record<string, Scenario[]> = {};
      const ranDerived: string[] = [];
      const follow: Promise<unknown>[] = [];
      const onFound = (visit: Scenario, kept: Scenario[]) => {
        found[visit.id] = kept;
        for (const scenario of sureDerived(planned, { [visit.id]: kept }, [visit.id], config.budgets.limits)) {
          ranDerived.push(scenario.id);
          follow.push(previewAndFollow(scenario, d, { attempt: 1 }, planned, onFound, follow));
        }
      };
      await together(Promise.all(opts.batch.scenarios.map((scenario) => previewAndFollow(scenario, d, { attempt: 1 }, planned, onFound, follow))));
      // A derived preview adds its own production passes to `follow` when it finishes: wait until nothing more is added.
      for (let done = 0; done < follow.length;) {
        const upTo = follow.length;
        await together(Promise.all(follow.slice(done)));
        done = upTo;
      }
      return pause({ derived: found, ranDerived });
    }

    // 4. Preview. It runs first: it shows which step changes state, so production can stop before it (SCEN-008).
    //    Each scenario's production passes and comparison follow its preview at once, beside other previews.
    const s4 = await runStage<{ runs: ScenarioRuns[]; omitted: Scenario[]; gaps: EvidenceGap[] }>(host, reviewId, 'execute_preview', async ({ attempt, span }) => {
      forgetFailures();
      const ctx = { attempt, span };
      const planned = s3.value.scenarios;
      const found: Record<string, Scenario[]> = {};
      const perRoute = new Map<string, Scenario[]>();
      const previews = new Map<string, Promise<ScenarioRuns>>();
      const start = (scenario: Scenario) => {
        if (!previews.has(scenario.id)) previews.set(scenario.id, previewAndFollow(scenario, d, ctx, planned, onFound, []));
        return previews.get(scenario.id)!;
      };
      const onFound = (visit: Scenario, kept: Scenario[], omitted: Scenario[]) => {
        found[visit.id] = kept;
        perRoute.set(visit.id, omitted);
        // SCEN-010: whatever runs regardless of the visits not seen yet starts now.
        sureDerived(planned, found, Object.keys(found), config.budgets.limits).forEach(start);
      };
      await together(Promise.all(planned.map(start)));
      // SCEN-005/010: derived scenarios that do not all fit are chosen by priority once every visit has run.
      const chosen = chooseDerived(planned, found, config.budgets.limits);
      chosen.run.forEach(start);
      const all = await together(Promise.all([...previews.values()]));
      // Plan order: by priority, then id; never by completion order.
      const runs = all.sort((x, y) => y.scenario.priority - x.scenario.priority || x.scenario.id.localeCompare(y.scenario.id));
      const omitted = [...s3.value.omitted, ...planned.flatMap((s) => perRoute.get(s.id) ?? []), ...chosen.omitted];
      const gaps = (await Promise.all(runs.map((r) => (r.preview ? executions.get(execKey(r.scenario, 'preview', 1)) : undefined)))).flatMap((o) => o?.gaps ?? []);
      await deps.store.saveScenarios(reviewId, [...runs.map((r) => r.scenario), ...omitted]);
      return { runs, omitted, gaps };
    });
    if (s4.status !== 'succeeded') return finish(s4);
    if (opts.until === 'execute_preview') return pause();

    // 5. Production, twice: the second pass measures what varies without any change (CLASS-010).
    const s5 = await runStage<{ runs: ScenarioRuns[]; gaps: EvidenceGap[] }>(host, reviewId, 'execute_production', async ({ attempt, span }) => {
      forgetFailures();
      const produced = await together(Promise.all(s4.value.runs.map((run) => produce(run, d, { attempt, span }))));
      const runs = produced.map((p) => p.run);
      await deps.store.saveScenarios(reviewId, [...runs.map((r) => r.scenario), ...s4.value.omitted]);
      return { runs, gaps: produced.flatMap((p) => p.gaps) };
    });
    if (s5.status !== 'succeeded') return finish(s5);
    if (opts.until === 'execute_production') return pause();
    const runs = s5.value.runs;
    for (const r of runs) for (const ref of [r.production, r.productionSecond]) if (ref?.reusedFrom) for (const id of Object.values(ref.index)) reusedEvidence.add(id);

    // 6. Deterministic comparison, assembled in scenario order whatever order the comparisons finished in.
    const s6 = await runStage<{
      observations: Observation[];
      gaps: EvidenceGap[];
      ignored: ReviewReport['ignoredRuntimeEvents'];
      masked: ReviewReport['maskedRegions'];
      diffMasks: Record<string, string>;
      notes?: string[];
    }>(host, reviewId, 'compare', async () => {
      const results = await together(Promise.all(runs.map((run) => compared(run, d))));
      const observations = results.flatMap((r) => r.observations);
      const gaps: EvidenceGap[] = [...s4.value.gaps, ...s5.value.gaps, ...results.flatMap((r) => r.gaps)];
      const ignored = new Map<string, { message: string; rule: string; count: number }>();
      for (const g of results.flatMap((r) => r.ignored)) ignored.set(g.key, { message: g.message, rule: g.rule, count: (ignored.get(g.key)?.count ?? 0) + g.count });
      // Ids must be unique across the review; analyses number within their own prefix.
      const seen = new Set<string>();
      const unique = aggregateObservations(observations.filter((o) => (seen.has(o.id) ? false : Boolean(seen.add(o.id))))).map((o, i) => ({ ...o, id: 'O-' + String(i + 1).padStart(3, '0') }));
      return {
        observations: unique,
        gaps: dedupeGaps(gaps),
        ignored: [...ignored.values()],
        masked: dedupeMasked(results.flatMap((r) => r.masked)),
        diffMasks: Object.assign({}, ...results.map((r) => r.diffMasks)) as Record<string, string>,
        notes: [...new Set(results.flatMap((r) => r.notes ?? []))],
      };
    });
    if (s6.status !== 'succeeded') return finish(s6);
    if (opts.until === 'compare') return pause();

    // 7. Performance. It started beside the browser stages (PERF-006); a result that is not ready yet is
    //    published as pending, and the report is updated when it arrives.
    const perfNow = await performanceNow(d);
    if (perfNow && 'stopped' in perfNow) return finish(perfNow.stopped);
    let perf: PerfResult | null = perfNow;
    if (opts.until === 'measure_performance') return pause();
    const observations = s6.value.observations;

    // 8. Visual description (a model describes; it does not judge, VISUAL-004). VISUAL-008: it runs beside
    //    classification, which never sees its output, so the verdict does not wait for it (LIFE-015).
    // VISUAL-007: only differences the DOM snapshot cannot explain go to the vision model.
    const visualObs = observations.filter((o) => o.category === 'visual' && !o.environmentalCause && o.region && needsVision(o)).slice(0, MAX_VISUAL_ITEMS);
    const visionSkip = !deps.models.visual ? 'no visual model is configured' : visualObs.length === 0 ? 'no visual differences to describe' : null;
    if (visionSkip) await skipStage(host, reviewId, 'describe_visual', visionSkip);
    const describeVisuals = (): Promise<StageResult<VisionResult>> => {
      const model = deps.models.visual!;
      visionTask ??= runStage<VisionResult>(host, reviewId, 'describe_visual', async ({ attempt, span }) => {
        try {
          // VISUAL-007: the same difference seen by several scenarios (same route, viewport, kind, element and
          // region) is described once; its description is attached to each of them.
          const sameAs = new Map<string, string[]>();
          const firstOf = new Map<string, string>();
          for (const o of visualObs) {
            const r = o.region!;
            const key = [o.route, o.viewport, o.kind, o.selector ?? '', Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join('|');
            const first = firstOf.get(key);
            if (first === undefined) firstOf.set(key, o.id);
            else sameAs.set(first, [...(sameAs.get(first) ?? []), o.id]);
          }
          const representatives = new Set(firstOf.values());
          // VISUAL-007: one call per difference, up to the role's bound at once (MODEL-007), each reserved and
          // recorded under its own key; a call that fails leaves only its own difference undescribed. Each
          // difference is called as soon as its own crops are ready.
          const { described, notRedactable } = await describeEach<VisualDescription[] | string>(
            visualObs.filter((o) => representatives.has(o.id)),
            {
              store: deps.store,
              blobs: deps.blobs,
              scaleOf: (viewport) => profiles[viewport]?.deviceScaleFactor ?? 1,
              // MODEL-008: masked, selector-matched and secret-bearing regions are filled before any pixel is
              // sent; an image whose regions cannot be determined from its own DOM snapshot is not sent.
              fills: (dom) => sensitiveBoxes(dom, config, redactor),
            },
            Math.max(1, config.models.maxConcurrentCalls),
            async (item) => {
              try {
                const r = await describeVisual(taskContext(model, 'visual', 'visual:' + item.observation.id, 'describe_visual', span), [item]);
                await saveModelIo([r.io], d, 'describe_visual:' + attempt + ':visual:' + item.observation.id);
                return r.value;
              } catch (error) {
                if (!(error instanceof YomoraiError) || !ADVISORY_FAILURES.includes(error.code)) throw error;
                return error.code;
              }
            },
          );
          for (const id of notRedactable) log.warn('image_not_redactable', { observationId: id });
          const skippedNote = notRedactable.length ? notRedactable.length + ' visual difference(s) were not described: image_not_redactable' : null;
          if (!described.length) return { descriptions: [], rejected: 0, note: skippedNote };
          const failed = described.filter((x): x is string => typeof x === 'string');
          // VISUAL-005: a description may cite only evidence that exists for this review.
          const own = described.flatMap((x) => (typeof x === 'string' ? [] : x));
          const withCopies = [...own, ...own.flatMap((v) => (sameAs.get(v.observationId) ?? []).map((id) => ({ ...v, observationId: id })))];
          const checked = validVisualDescriptions(withCopies, new Set(visualObs.map((o) => o.id)), await evidenceIds());
          for (const x of checked.rejected) log.warn('invalid_model_output', { stage: 'describe_visual', reason: x.reason, observationId: x.description.observationId });
          // The deterministic visual results stand on their own (MODEL-002).
          const failedNote = failed.length ? 'visual differences were not described by a model: ' + [...new Set(failed)].join(', ') + ' (' + failed.length + ' of ' + described.length + ')' : null;
          return { descriptions: checked.valid, rejected: checked.rejected.length, note: [skippedNote, failedNote].filter(Boolean).join('; ') || null };
        } catch (error) {
          // VISUAL-008: whatever goes wrong here is a note on the report; it never fails or changes the verdict.
          if (error instanceof YomoraiError && (error.code === 'cancelled' || error.code === 'stale_review')) throw error;
          log.warn('visual_description_failed', { error: error instanceof Error ? error.message : String(error) });
          return { descriptions: [], rejected: 0, note: 'visual differences were not described: ' + (error instanceof YomoraiError ? error.code : 'internal') };
        }
      });
      visionTask.then(
        (r) => void (visionSettled = r),
        () => {},
      );
      return visionTask;
    };
    /** The described result when it is ready, null when no description applies, 'pending' while it runs. */
    const visionNow = async (): Promise<VisionResult | VisionStop | 'pending' | null> => {
      if (visionSkip) return null;
      const stored = await results.get(reviewId, 'describe_visual');
      if (stored) return (stored.value as { skipped?: boolean }).skipped ? null : (stored.value as VisionResult);
      if (!visionSettled) return 'pending';
      return visionSettled.status === 'succeeded' ? visionSettled.value : { stopped: visionSettled };
    };
    // A whole review starts it now; a host running one stage per step runs it in its own step (`vision`).
    if (!visionSkip && ((!opts.until && !opts.vision) || opts.vision || opts.until === 'describe_visual')) void describeVisuals();
    if (opts.vision || opts.until === 'describe_visual') {
      const r = visionSkip ? null : await describeVisuals();
      return r && r.status !== 'succeeded' ? finish(r) : pause();
    }

    // What the publication reads of earlier runs, read beside classification: nothing in this run writes it before it
    // is used.
    type VerdictRecord = { at: string; conclusion: ReviewReport['conclusion']; decisions: string[]; pending: boolean };
    const verdictRead = deps.store.getPart ? deps.store.getPart(reviewId, 'publish', 'verdict') : Promise.resolve(null);
    verdictRead.catch(() => {});

    // 9. Classification: a model proposes, the gate decides (CLASS-003)
    const s9 = await runStage<ClassifyResult>(host, reviewId, 'classify', async ({ attempt, span }) => {
      const r = await classifyObservations(observations, { name: 'classify', firstId: 1, span, intent, baseline: d.baseline, d, link: true, attempt: 'classify:' + attempt });
      await deps.store.saveFindings(reviewId, r.findings);
      return r;
    });
    if (s9.status !== 'succeeded') return finish(s9);
    if (opts.until === 'classify') return pause();
    const findings = s9.value.findings;
    // TESTGEN-005: the test candidates another step generated, read at report time, once classification is done
    // (another step may record them meanwhile), beside the report stage's own read.
    const testsCount = results.get(reviewId, 'generate_tests').then((r) => (r?.value as { count?: number } | undefined)?.count ?? 0);
    testsCount.catch(() => {});

    // 10. Report. Visual descriptions are attached if they are ready, and marked pending otherwise (GH-005).
    // Test candidates come after the publication (TESTGEN-005): the count is what a retried run already
    // generated, and is brought up to date in the stored report once they are generated.
    const reportInput = {
      d,
      intent,
      runs,
      omitted: s4.value.omitted,
      gaps: [...s6.value.gaps, ...(s9.value.gaps ?? [])],
      ignored: s6.value.ignored,
      masked: s6.value.masked,
      evidenceNotes: s6.value.notes ?? [],
      findings,
      unassessed: s9.value.unassessed,
      linkProposals: s9.value.linkProposals ?? [],
      notes: [s2.value.note],
      testCandidates: 0,
    };
    const forReport = (v: Awaited<ReturnType<typeof visionNow>>): VisionResult | 'pending' | null => (v === 'pending' ? 'pending' : v && 'stopped' in v ? null : v);
    const perfPartOf = async (p: PerfResult | null) => (p ? performanceFindings(p, findings.length, d) : null);
    const s11 = await runStage<ReviewReport>(host, reviewId, 'report', async () => {
      const [perfPart, vision, tests] = await Promise.all([perfPartOf(perf), visionNow(), testsCount]);
      reportInput.testCandidates = tests;
      return buildReport(reportInput, perf, perfPart, forReport(vision));
    });
    if (s11.status !== 'succeeded') return finish(s11);
    reportInput.testCandidates = await testsCount;
    if (opts.until === 'report') return pause();

    // 11. Publication: only with the coordinator's permit, and only from here (LIFE-007, GH-003).
    let report = s11.value;
    let verdict = (await verdictRead)?.value as VerdictRecord | undefined;
    if (!verdict) {
      if (report.categories.performance?.status === 'pending') {
        // PERF-006: everything else is ready, so the results so far are published now, on the same check run
        // and comment, without a conclusion. The final publication below replaces them.
        if (!(await deps.store.getPart?.(reviewId, 'publish', 'interim'))) {
          const published = await publishReport(report, 'interim');
          if (published) return finish(published);
          await deps.store.putPart?.(reviewId, 'publish', 'interim', { at: new Date(deps.clock.now()).toISOString() });
        }
        const arrived = await performanceArrival(d);
        if (arrived === null) return pause();
        if ('stopped' in arrived) return finish(arrived.stopped);
        perf = arrived;
        report = await buildReport(reportInput, perf, await perfPartOf(perf), forReport(await visionNow()));
      } else if (report.pendingDescriptions) {
        // Descriptions that arrived since the report was built go out with the verdict; no edit follows.
        const v = await visionNow();
        if (v !== 'pending') report = await buildReport(reportInput, perf, await perfPartOf(perf), forReport(v));
      }
      // LIFE-015: the verdict goes out now, whether or not the descriptions are there.
      const published = await publishReport(report, 'verdict');
      if (published) return finish(published);
      verdict = { at: new Date(deps.clock.now()).toISOString(), conclusion: report.conclusion, decisions: verdictDecisions(report), pending: report.pendingDescriptions === true };
      await deps.store.putPart?.(reviewId, 'publish', 'verdict', verdict);
    }

    // 12. Test candidates, once the verdict is out (TESTGEN-005). They never change it, so the pull request does
    // not wait for them; the check run is already completed. A host running one stage per step generates them
    // in their own step, beside the wait for visual descriptions.
    if (opts.until !== 'publish') {
      const tests = await generateTestCandidates(findings, runs, d);
      if (typeof tests !== 'number') return finish(tests);
      if (tests !== reportInput.testCandidates) {
        reportInput.testCandidates = tests;
        // The stored report, not this call's copy: a host running one stage per step may have rebuilt it since.
        const current = (await deps.store.getReport(reviewId)) ?? report;
        report = { ...current, testCandidates: tests };
        await deps.store.saveReport(report);
      }
    }
    if (verdict.pending && !(await deps.store.getPart?.(reviewId, 'publish', 'enriched'))) {
      // LIFE-015, GH-005: the one comment edit that adds the descriptions. It never touches the check run, is
      // permitted only while this review's head is current, and carries the verdict's own conclusion.
      if (visionTask) await visionTask;
      const v = await visionNow();
      if (v === 'pending') return pause();
      if (v && 'stopped' in v) return finish(v.stopped);
      const enriched = await buildReport(reportInput, perf, await perfPartOf(perf), v);
      if (enriched.conclusion !== verdict.conclusion || verdictDecisions(enriched).join('\n') !== verdict.decisions.join('\n')) {
        // Cannot happen: descriptions are text only (VISUAL-008). If it ever did, the published verdict stands.
        log.error('verdict_changed_by_descriptions', { conclusion: verdict.conclusion, enriched: enriched.conclusion });
      } else {
        const edited = await publishReport(enriched, 'enrichment');
        if (edited) return finish(edited);
        await deps.store.putPart?.(reviewId, 'publish', 'enriched', { at: new Date(deps.clock.now()).toISOString() });
      }
      report = enriched;
    }
    await deps.coordinator.stageFinished(reviewId, 'publish', { status: 'succeeded' });
    // TESTGEN-005: the review ends once its test candidates were generated, or their failure recorded. A host
    // running one stage per step ends it in whichever of the two steps comes last.
    if (!(await results.get(reviewId, 'generate_tests'))) return pause();
    report = (await deps.store.getReport(reviewId)) ?? report;
    await deps.coordinator.complete(reviewId, { partial: report.partial });
    // CLASS-014: regions that keep varying by themselves are proposed as noise masks; nothing applies until
    // a maintainer accepts one.
    await proposeFromHistory().catch((error: unknown) => log.warn('noise_candidates_failed', { error: error instanceof Error ? error.message : String(error) }));
    // VERIFY-013: the review's scores on its trace; scores and identifiers only, unless retention is full.
    if (deps.scores) {
      const records = scoreRecords(input.traceId, reviewScores(report, await deps.store.listSpend({ reviewId })), config.models.retention, { reviewId, repository: target.repository });
      await deps.scores.export(records).catch((error: unknown) => log.warn('score_export_failed', { error: error instanceof Error ? error.message : String(error) }));
    }
    if (deadlineTimer) clearTimeout(deadlineTimer);
    root.end({ output: { conclusion: report.conclusion, findings: report.findings.length, partial: report.partial, costUsd: report.costUsd } });
    await tracer.flush();
    return { status: 'succeeded', report };
  } catch (error) {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    root.end({ level: 'ERROR', statusMessage: error instanceof Error ? error.message : String(error) });
    await deps.ledger.releaseAll(reviewId).catch(() => {});
    await tracer.flush();
    throw error;
  }

  async function pause(extra: Pick<ReviewOutcome, 'planned' | 'derived' | 'ranDerived'> = {}): Promise<ReviewOutcome> {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    await Promise.allSettled([...executions.values(), ...comparisons.values(), ...productions.values()]);
    root.end({ output: { status: 'paused', until: opts.until ?? 'batch' } });
    await tracer.flush();
    return { status: 'paused', report: null, ...extra };
  }

  async function finish(result: { status: 'stopped'; reason: string } | { status: 'failed'; code: string; message: string } | { status: 'succeeded' }): Promise<ReviewOutcome> {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    // Nothing this review started keeps running behind a stop or a failure (BROWSER-006, LIFE-006).
    wave.abort();
    await Promise.allSettled([...executions.values(), ...comparisons.values(), ...productions.values()]);
    // A stopped or failed review releases whatever it still holds reserved (BUDGET-003).
    await deps.ledger.releaseAll(reviewId).catch(() => {});
    const reason = result.status === 'stopped' ? result.reason : result.status === 'failed' ? result.code + ': ' + result.message : '';
    root.end({ level: result.status === 'failed' ? 'ERROR' : 'WARNING', statusMessage: reason, output: { status: result.status } });
    await tracer.flush();
    return { status: result.status === 'failed' ? 'failed' : 'stopped', reason, report: null };
  }
}

/** Configured routes plus discovered ones; a configured route keeps its settings. */
export function knownRoutes(config: ReviewInput['config'], discovered: string[]): KnownRoute[] {
  const out = new Map<string, KnownRoute>();
  for (const r of config.routes.include) out.set(r.path, { path: r.path, authProfile: r.authProfile, viewports: r.viewports, critical: r.critical, requires: r.requires });
  for (const path of discovered) if (!out.has(path)) out.set(path, { path });
  return [...out.values()];
}

const inside = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;

function dedupeGaps(gaps: EvidenceGap[]): EvidenceGap[] {
  const seen = new Set<string>();
  return gaps.filter((g) => {
    const k = [g.kind, g.environment, g.scenarioId, g.checkpoint].join('|');
    return seen.has(k) ? false : Boolean(seen.add(k));
  });
}

/**
 * CLASS-009: what the report says about third-party files: each served in two versions, and what it may account
 * for (text in the fonts it serves, or nothing), and those an environment could not record by content.
 */
function thirdPartyNotes(vendor: readonly ThirdPartyDifference[], timing: Record<'production' | 'preview', ResourceTiming | null>): string[] {
  const out = vendor.map((v) =>
    v.families.length
      ? `Production and preview were served different versions of ${v.resource}, a third-party file serving the font ${v.families.join(', ')}; pixel differences on text set in it, and nothing else, are put down to it (cause third_party_resource).`
      : `Production and preview were served different versions of ${v.resource}, a third-party ${v.kind === 'font' ? 'font no recorded font style sheet names' : 'style sheet that is not font faces only'}; no difference is put down to it.`,
  );
  for (const env of ['production', 'preview'] as const) {
    const d = timing[env]?.thirdPartyDropped;
    if (!d || d.unreadable + d.overLimit === 0) continue;
    const parts = [d.unreadable ? d.unreadable + ' could not be read' : '', d.overLimit ? d.overLimit + ' were past the first 50 by URL' : ''].filter(Boolean);
    out.push(`${d.unreadable + d.overLimit} third-party style sheet(s) or font(s) in ${env} were not recorded by content (${parts.join(', ')}); no difference is put down to them.`);
  }
  return out;
}

function dedupeMasked(masked: ReviewReport['maskedRegions']): ReviewReport['maskedRegions'] {
  const seen = new Set<string>();
  return masked.filter((m) => {
    const k = [m.route, m.viewport, m.selector].join('|');
    return seen.has(k) ? false : Boolean(seen.add(k));
  });
}

/**
 * VERIFY-013: a finished review's scores: how often the gate overrode a model's proposal, how many findings
 * stayed inconclusive, and how many model calls returned valid output on the first try.
 */
export function reviewScores(report: ReviewReport, spend: readonly SpendEntry[]): Score[] {
  const proposed = report.findings.filter((f) => f.gate.proposed !== null);
  const calls = spend.filter((e) => e.category === 'model');
  return [
    { name: 'gate_override_rate', value: proposed.length ? proposed.filter((f) => f.gate.proposed !== f.gate.decided).length / proposed.length : 0 },
    { name: 'inconclusive_rate', value: report.findings.length ? report.findings.filter((f) => f.classification === 'inconclusive').length / report.findings.length : 0 },
    { name: 'schema_validity', value: calls.length ? calls.filter((e) => e.status === 'ok').length / calls.length : 1, comment: calls.length + ' model call(s)' },
    { name: 'cost_micros', value: spend.reduce((n, e) => n + e.costMicros, 0) },
  ];
}

/** LIFE-015: what the verdict consists of, per finding: classification and severity (and the conclusion beside it). */
export function verdictDecisions(report: Pick<ReviewReport, 'findings'>): string[] {
  return report.findings.map((f) => f.id + ':' + f.classification + ':' + f.severity);
}

/**
 * SCEN-014: the change scope's routes with each pattern (/products/:id, /docs/*) joined by every known route it
 * matches, by the path a visit would use, so a concrete page inside the scope is never listed as untouched.
 */
export function concreteScopeRoutes(scopeRoutes: readonly string[], known: readonly { path: string; visit?: string }[]): string[] {
  const out = new Set<string>();
  for (const p of scopeRoutes) {
    out.add(p);
    if (!p.includes(':') && !p.includes('*')) continue;
    for (const k of known) if (matchRoutePath(p, k.visit ?? k.path) >= 0) out.add(k.visit ?? k.path);
  }
  return [...out];
}
