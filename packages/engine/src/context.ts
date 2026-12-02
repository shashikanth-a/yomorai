import type {
  BlobStore,
  BrowserProvider,
  Clock,
  CoordinatorPort,
  DeploymentProvider,
  GitHubPort,
  IdGenerator,
  MetadataStore,
  ModelProvider,
  OpResult,
  PerformanceProvider,
  ReserveResult,
  ScopeLimit,
  SecretStore,
} from '@yomorai/core';
import type { Deployment, Environment, PullRequestInfo, RepoConfig, ReviewReport, ReviewTarget, Scenario, Category, SpendView } from '@yomorai/schemas';
import type { Logger, Metrics, ScoreExporter, Tracer } from '@yomorai/telemetry';

/** The coordinator as the engine uses it; calls may cross a process boundary. */
export interface EngineCoordinator extends CoordinatorPort {
  /**
   * `interim`: the report is published while performance measurement still runs (PERF-006); the review is not complete.
   * `conclusion`: the verdict being published. `enrichment`: the one comment edit after the verdict (LIFE-015),
   * granted only for the verdict's own conclusion.
   */
  authorizePublication(reviewId: string, opts?: PublicationOptions): Promise<{ ok: true; sha: string } | { ok: false; reason: string }>;
  complete(reviewId: string, opts?: { partial?: boolean }): Promise<OpResult>;
  setPartial(reviewId: string): Promise<void>;
  awaitHumanAuth(reviewId: string): Promise<OpResult>;
  /** The human finished the login; the review continues (AUTH-002). */
  resumeFromHumanAuth(reviewId: string, actor: string): Promise<OpResult>;
}

export interface LedgerPort {
  reserve(input: { opId: string; reviewId: string; amountUsd: number; scopes: ScopeLimit[] }): Promise<ReserveResult>;
  settle(opId: string, actualUsd: number): Promise<void>;
  releaseAll(reviewId: string): Promise<void>;
}

/** Supplies decrypted browser state for one execution (AUTH-001..006). */
export interface AuthResolver {
  /**
   * Returns the state for this profile in this environment, performing the
   * login or waiting for a human as the profile requires. Returns null for
   * public scenarios. Throws `auth_challenge_detected` or `human_auth_timeout`.
   */
  stateFor(input: {
    reviewId: string;
    repository: string;
    environment: Environment;
    profileId: string;
    baseUrl: string;
    executionId: string;
  }): Promise<{ origins: string[]; storageState: unknown } | null>;
}

/** Publishes the finished report. GitHub for the Worker; the terminal for the CLI. */
/**
 * `interim`: published while performance measurement is still running (PERF-006). The same check run and
 * comment are updated by the final publication; an interim publication never concludes the check.
 * `enrichment`: after the verdict, only the comment is updated, to add visual descriptions (LIFE-015, GH-005);
 * the check run is not touched.
 */
/** What a publication is (LIFE-015). */
export interface PublicationOptions {
  interim?: boolean;
  enrichment?: boolean;
  conclusion?: 'success' | 'failure' | 'neutral';
}

export type Publisher = (input: { report: ReviewReport; reviewId: string; target: ReviewTarget; partial: boolean; interim?: boolean; enrichment?: boolean; spend?: SpendView }) => Promise<void>;

export interface EngineDeps {
  store: MetadataStore;
  blobs: BlobStore;
  secrets: SecretStore;
  github: GitHubPort | null;
  browser: BrowserProvider;
  performance: PerformanceProvider | null;
  /** MODEL-011: `*Fallback` answer only after the role's own model is unavailable through all its attempts. */
  models: {
    visual: ModelProvider | null;
    reasoning: ModelProvider | null;
    visualFallback?: ModelProvider | null;
    reasoningFallback?: ModelProvider | null;
    /** CLASS-020: proposes intent links for differences still unlinked after the deterministic steps. */
    linker?: ModelProvider | null;
    /** MODEL-011 for the linker: answers only after the linker is unavailable through all its attempts. */
    linkerFallback?: ModelProvider | null;
  };
  coordinator: EngineCoordinator;
  ledger: LedgerPort;
  auth: AuthResolver | null;
  publish: Publisher;
  clock: Clock;
  ids: IdGenerator;
  sleep(ms: number): Promise<void>;
  fetch: typeof fetch;
  logger: Logger;
  metrics?: Metrics;
  tracer?: Tracer;
  /** VERIFY-013: where a finished review's scores go (the tracing backend), when configured. */
  scores?: ScoreExporter | null;
  deploymentProviders?: Record<string, DeploymentProvider>;
  installationId: string;
  /** Every configured secret value, for redaction. */
  secretValues: string[];
  /**
   * Host defaults for concurrency (BROWSER-009, MODEL-007). `executions`: browser executions in flight at
   * once, 4 locally and 2 on hosted CI runners; the repository's `budgets.limits.maxConcurrentExecutions`
   * takes precedence.
   */
  concurrency?: { executions?: number };
  /** GH-008: the host serves comment images (capability URLs), so crops for the comment are worth storing. */
  commentImages?: boolean;
  /** VISUAL-006: compare screenshots inside the browser (`BrowserProvider.diffImages`) to keep the host's CPU free. */
  comparePixelsInBrowser?: boolean;
  /** Produces test candidates from verified scenarios; returns how many it stored (TESTGEN-001). */
  generateTests?: (ctx: { input: ReviewInput; runs: ScenarioRuns[]; deployments: { production: Deployment; preview: Deployment } }) => Promise<number>;
}

export interface ReviewInput {
  reviewId: string;
  traceId: string;
  target: ReviewTarget;
  pr: PullRequestInfo;
  config: RepoConfig;
  isFork: boolean;
  /** Source files at the head commit, for impact analysis. Empty when unavailable. */
  files: Record<string, string>;
  /** Known deployments, bypassing discovery (CLI `--production` / `--preview`). */
  deployments?: { production: Deployment; preview: Deployment };
  /** Restrict what is analysed (CLI `--categories`, `--routes`, `--viewports`). */
  only?: { categories?: Category[]; routes?: string[]; viewports?: string[] };
}

export interface RunRef {
  executionId: string;
  /** Evidence id by `<checkpoint>:<kind>`. */
  index: Record<string, string>;
  checkpoints: string[];
  firstGuardedStep: number | null;
  /** SCEN-013: the request that made that step guarded; absent in records written before it existed. */
  firstGuardedRequest?: string | null;
  browserVersion: string;
  authenticated: boolean;
  completed: boolean;
  stoppedBefore: number | null;
  authChallenge: string | null;
  navigationFailed: boolean;
  /** SCEN-013: the failed navigation's step message (or outcome); absent in records written before it existed. */
  navigationReason?: string | null;
  /** STORE-006: this production execution was reused from an earlier capture. */
  reusedFrom?: { reviewId: string; executionId: string } | null;
}

export interface ScenarioRuns {
  scenario: Scenario;
  preview: RunRef | null;
  production: RunRef | null;
  productionSecond: RunRef | null;
  /** Why an environment did not run this scenario, if it did not. */
  skipped: Partial<Record<Environment, { status: Scenario['status']; reason: string }>>;
}

export const ALL_CATEGORIES: Category[] = ['visual', 'dom', 'accessibility', 'functional', 'performance', 'runtime'];

/** BROWSER-009: executions in flight at once when neither the host nor the configuration says otherwise (the measured knee). */
export const DEFAULT_EXECUTION_POOL = 4;
