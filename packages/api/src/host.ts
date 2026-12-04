import type { ApproveResult, BlobStore, Clock, IdGenerator, LoadedConfig, MetadataStore, OpResult, PrState, RequestReviewInput, RequestReviewResult as CoreRequestReviewResult } from '@yomorai/core';
import type {
  Approval,
  AuditInput,
  LocalSource,
  Permission,
  PullRequestInfo,
  RepoConfig,
  RepositoryDetail,
  Review,
  ReviewDetail,
  ReviewEvent,
  StartReviewRequest,
  DeploymentKeyPolicy,
  StartReviewResponse,
  TestExportRequest,
  TestExportResponse,
} from '@yomorai/schemas';
import type { Logger } from '@yomorai/telemetry';
import type { ModelCalls } from './models.ts';

/**
 * Everything the HTTP API needs from the process that hosts it. The
 * Cloudflare Worker and the local server each supply one; the API itself
 * touches no platform (DEPLOYOPS-003).
 */

/** The caller of a request, after authentication. */
export interface Identity {
  login: string;
  avatarUrl: string | null;
  via: 'session' | 'token' | 'local';
  /** Scopes of the API token (`read`, `review`, `approve`); set only when `via` is `token`. */
  tokenScopes?: string[];
  /** The one repository an API token is valid for; set only when `via` is `token`. */
  tokenRepository?: string;
}

export interface ScopeUsage {
  limitUsd: number;
  committedUsd: number;
  reservedUsd: number;
  remainingUsd: number;
}

export type RequestReviewResult = CoreRequestReviewResult;

/**
 * The repository's coordinator as the API uses it. Calls may cross a process
 * boundary (a Durable Object stub in the Worker), so everything is async.
 */
export interface CoordinatorFacade {
  getReview(reviewId: string): Promise<Review | null>;
  listReviews(prNumber?: number): Promise<Review[]>;
  currentReview(prNumber: number): Promise<Review | null>;
  getPr(prNumber: number): Promise<PrState | null>;
  minApproverPermission(): Promise<Permission>;
  approve(input: { prNumber: number; sha: string; actor: string; permission: Permission; channel: Exclude<Approval['channel'], 'policy'> }): Promise<ApproveResult>;
  revoke(input: { reviewId: string; actor: string; permission: Permission }): Promise<OpResult>;
  cancel(input: { reviewId: string; reason: string; actor: { type: 'user' | 'system' | 'github_app'; id: string } }): Promise<OpResult>;
  requestReview(input: RequestReviewInput): Promise<RequestReviewResult>;
  resumeFromHumanAuth(reviewId: string, actor: string): Promise<OpResult>;
  /**
   * DASH-011: keep a title read from GitHub on the pull request's reviews that have none (reviews stored before
   * titles were kept), so it is asked for once. Absent where reviews cannot be changed (a read-only repository).
   */
  retitle?(prNumber: number, title: string): Promise<void>;
}

export interface StoredConfig {
  version: string;
  config: RepoConfig;
  author: string;
  savedAt: string;
}

export interface ApiHost {
  /**
   * DEPLOY-008: this deployment discovers previews itself (the Worker), so a configuration that could never
   * verify a preview's commit is refused when saved. A local server (`yomorai serve`) leaves it unset: a local
   * review only warns.
   */
  hosted?: boolean;
  store: MetadataStore;
  blobs: BlobStore;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;

  /**
   * Who is calling: a dashboard session, or the host's own local token.
   * API tokens (`Authorization: Bearer yom_…`) are resolved by the API itself
   * from their stored hash, so a host does not handle them.
   */
  authenticate(request: Request): Promise<Identity | null>;
  /**
   * The caller's permission on the repository, right now. The Worker asks
   * GitHub on every call (DASH-001); nothing in the API caches the answer.
   * Not called for API tokens, whose reach comes from their scopes.
   */
  permissionFor(identity: Identity, repository: string): Promise<Permission>;
  /** Repositories this deployment serves that the caller may be able to see. Each is still checked with `permissionFor`. */
  repositories(identity: Identity): Promise<string[]>;

  coordinator(repository: string): CoordinatorFacade;
  /** Create (or find) the review of the pull request's current head and, where the host can, begin running it. */
  startReview(repository: string, request: StartReviewRequest, identity: Identity): Promise<StartReviewResponse>;

  /** Ledger figures per budget scope; null for a scope the ledger has not seen. */
  ledgerUsage(scopes: string[]): Promise<Record<string, ScopeUsage | null>>;
  /** The installation the repository's installation-wide budget belongs to. */
  installationId(repository: string): Promise<string>;

  /** Live review events. Returns the function that ends the subscription. */
  subscribe(reviewId: string, listener: (event: ReviewEvent) => void): () => void;

  /** Which integrations work in this deployment, with the reason for each that does not (DASH-007). */
  integrations(repository: string): Promise<RepositoryDetail['integrations']>;
  repositoryInfo(repository: string): Promise<{ isOrgRepo: boolean; defaultBranch: string | null }>;

  /** The configuration in force for the repository, or null when it has none. */
  loadConfig(repository: string): Promise<StoredConfig | null>;
  /**
   * Persist a validated configuration as a new version and apply its policy. `audit` is the record of the
   * change; the host passes it to `store.saveConfig`, which writes both in one transaction (AUDIT-006).
   */
  saveConfig(repository: string, loaded: LoadedConfig, author: string, audit: AuditInput): Promise<void>;

  exportTests(repository: string, request: TestExportRequest, identity: Identity): Promise<TestExportResponse>;

  /** The key authentication profiles are encrypted with, or null when the deployment has none. */
  profileKey(): Promise<{ keyHex: string; keyVersion: string } | null>;

  /** Title, description and changed files of a pull request, when the host can reach GitHub. */
  pullRequest?(repository: string, prNumber: number): Promise<PullRequestInfo | null>;
  /**
   * CLI-010: the branch and commit subject each review without a pull request was run on (local reviews), in the
   * order given, null where none was recorded. One call per page of reviews (DASH-011); at most 100 reviews.
   */
  reviewSources?(reviews: readonly Review[]): Promise<(LocalSource | null)[]>;
  /**
   * MODEL-015, DASH-013: the plan whose default models apply to a repository that configures none
   * (`YOMORAI_PLAN`); absent or null where no plan applies (local reviews).
   */
  modelPlan?(): 'free' | 'paid' | null;
  /**
   * MODEL-019: where this deployment's model keys may go (`deploymentKeyPolicy` of its variables), applied when a
   * configuration is validated or saved. Absent or null on a local run, whose keys are the user's own.
   */
  modelKeyPolicy?(): DeploymentKeyPolicy | null;
  /** DASH-014: calls a model with this deployment's own keys and ledger, for the dashboard's model test. Absent: no tests. */
  modelCalls?: ModelCalls;
  /** Details of a pending human login (AUTH-002). */
  humanAuth?(repository: string, reviewId: string): Promise<ReviewDetail['humanAuth']>;
  /**
   * GitHub webhook intake. The body is passed exactly as received; the host verifies the signature first (LIFE-009).
   * `verified` is awaited once the signature has verified and before anything is read or stored; what it throws
   * is the answer (a schema that is behind, DEPLOYOPS-005), so a forged delivery is refused before it.
   */
  handleWebhook?(rawBody: Uint8Array, headers: Headers, opts?: { verified?: () => Promise<void> }): Promise<{ status: number; body: unknown }>;
  /** Dashboard sign-in routes under `/auth/`. Return null for a path the host does not serve. */
  handleAuth?(request: Request): Promise<Response | null>;
  /** WebSocket upgrade of the events route, on hosts that support it. */
  upgradeEvents?(request: Request, review: Review): Promise<Response>;
}
