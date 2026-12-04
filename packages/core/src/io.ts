/**
 * The engine's I/O ports. Every host (Cloudflare Worker, CLI, tests) supplies
 * implementations; nothing in the engine imports a platform (DEPLOYOPS-003).
 */
import type {
  BaselineCacheEntry,
  ChainCheck,
  MemoryEntry,
  NoiseCandidate,
  RepoSettings,
  SpendEntry,
  SpendEntryInput,
  AuditInput,
  AuditRecord,
  AxeResult,
  AxTree,
  ChangedFile,
  Deployment,
  DomSnapshot,
  Environment,
  EvidenceGap,
  EvidenceItem,
  EvidenceKind,
  Finding,
  FocusOrder,
  IntentRecord,
  PerfMeasurement,
  Permission,
  PullRequestInfo,
  RepoConfig,
  ReportSummary,
  ResourceTiming,
  Review,
  ReviewReport,
  ReviewState,
  RuntimeEvent,
  Scenario,
  StepOutcomes,
  TestCandidate,
  UsageEvent,
  ViewportProfile,
} from '@yomorai/schemas';
import type { Span } from '@yomorai/telemetry';
import type { StageResultStore } from './stage-runner.ts';

/* ------------------------------------------------------------------ storage */

/**
 * Content-addressed, write-once object storage (STORE-002, STORE-003).
 * The key is the SHA-256 of the bytes. `put` verifies that, never overwrites,
 * and reports whether the object was new.
 */
export interface BlobStore {
  put(sha256: string, bytes: Uint8Array, contentType: string): Promise<{ created: boolean }>;
  /** Returns the bytes exactly as stored, or null. Does not verify; use readVerified for that. */
  get(sha256: string): Promise<Uint8Array | null>;
  has(sha256: string): Promise<boolean>;
  /**
   * STORE-008: whether the object exists, without reading it. `sha256` is the hash of the stored bytes as the store
   * itself attests it (R2 checks a SHA-256 given at upload against the bytes and keeps it), or null when the store
   * keeps no such attestation and only a read can tell. Null when the object does not exist.
   */
  head?(sha256: string): Promise<{ bytes: number; sha256: string | null } | null>;
  delete(sha256: string): Promise<void>;
  /** Delete several objects with as few calls to the backing store as it allows. */
  deleteMany?(sha256s: readonly string[]): Promise<void>;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface UsageSummary {
  repository: string;
  month: string;
  totalUsd: number;
  byMeter: { meter: string; subject: string; quantity: number; costUsd: number }[];
  byReview: { reviewId: string; costUsd: number }[];
}

export interface SpendFilter {
  reviewId?: string;
  repository?: string;
  installationId?: string;
  opId?: string;
  /** YYYY-MM or YYYY-MM-DD */
  period?: string;
  /** Only entries after this ledger sequence number: the cursor for paging through entries. */
  afterSeq?: number;
  limit?: number;
}

/** BUDGET-010: spend totals computed by the database over every matching entry, never over a page of them. */
export interface SpendSummary {
  totalMicros: number;
  entries: number;
  byCategory: Record<string, number>;
  byModel: Record<string, number>;
  byStage: Record<string, number>;
  byDay: Record<string, number>;
  byMonth: Record<string, number>;
  /** The price tables the entries were priced with, in the order the ledger first used them. */
  priceTableVersions: string[];
}

export interface StoredAuthProfile {
  repository: string;
  environment: Environment;
  profileId: string;
  /** JSON of an EncryptedBlob (packages/security). Never plaintext. */
  encrypted: string;
  keyVersion: string;
  updatedAt: string;
}

export interface ApiTokenRecord {
  id: string;
  repository: string;
  name: string;
  tokenHash: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** Structured metadata (STORE-001). One implementation over SQLite serves D1 and local files. */
export interface MetadataStore extends StageResultStore {
  /** Apply pending migrations; returns the schema version reached. */
  migrate(): Promise<number>;
  /** Current and expected schema versions (DEPLOYOPS-005). */
  schemaStatus(): Promise<{ current: number; expected: number; upToDate: boolean }>;

  saveReview(review: Review): Promise<void>;
  getReview(reviewId: string): Promise<Review | null>;
  /** Newest first. `state` is applied by the query, before the page is cut (DASH-012). */
  listReviews(filter: { repository: string; prNumber?: number; state?: ReviewState; limit?: number; cursor?: string | null }): Promise<Page<Review>>;
  /** The pull-request number of each review that exists, in one query per hundred ids (DASH-012). */
  reviewPrNumbers(reviewIds: readonly string[]): Promise<Map<string, number>>;

  /** Write-once per id (STORE-003): a second put with the same id and different content rejects. */
  putEvidence(item: EvidenceItem): Promise<void>;
  /** `putEvidence` for several items, inserted in one transaction; an id that exists with other content is refused (STORE-003). */
  putEvidenceMany?(items: readonly EvidenceItem[]): Promise<void>;
  getEvidence(evidenceId: string): Promise<EvidenceItem | null>;
  /** `getEvidence` for several ids, in one query per chunk of ids (VISUAL-007); ids without a row are absent from the map. */
  getEvidenceMany?(evidenceIds: readonly string[]): Promise<Map<string, EvidenceItem>>;
  listEvidence(reviewId: string, filter?: { kind?: EvidenceKind; scenarioId?: string; environment?: Environment }): Promise<EvidenceItem[]>;
  /** Evidence whose retention has passed (STORE-004). */
  listExpiredEvidence(nowIso: string, limit: number): Promise<EvidenceItem[]>;
  /** Mark evidence as expired after its blob was deleted; the row stays so findings can show `evidence_expired`. */
  markEvidenceExpired(evidenceId: string, atIso: string): Promise<void>;
  /** Mark several rows at once (STORE-009); rows already marked keep their first date. */
  markEvidenceExpiredMany(evidenceIds: readonly string[], atIso: string): Promise<void>;
  /** True if any unexpired evidence row still references this blob. */
  blobReferenced(sha256: string): Promise<boolean>;
  /** The blobs among these that unexpired evidence still references, in one query per chunk (STORE-009). */
  referencedBlobs(sha256s: readonly string[]): Promise<Set<string>>;

  saveDeployments(reviewId: string, deployments: Deployment[]): Promise<void>;
  saveIntent(reviewId: string, intent: IntentRecord): Promise<void>;
  saveScenarios(reviewId: string, scenarios: Scenario[]): Promise<void>;
  saveGaps(reviewId: string, gaps: EvidenceGap[]): Promise<void>;
  saveFindings(reviewId: string, findings: Finding[]): Promise<void>;
  listFindings(reviewId: string): Promise<Finding[]>;
  saveReport(report: ReviewReport): Promise<void>;
  getReport(reviewId: string): Promise<ReviewReport | null>;
  /**
   * STORE-007: the summaries of the reports of these reviews, in one read; a review without a report is absent.
   * At most 100 ids per call.
   */
  getReportSummaries(reviewIds: readonly string[]): Promise<Map<string, ReportSummary>>;

  saveTestCandidates(candidates: TestCandidate[]): Promise<void>;
  getTestCandidate(id: string): Promise<TestCandidate | null>;
  listTestCandidates(filter: { reviewId?: string; repository?: string }): Promise<TestCandidate[]>;
  updateTestCandidate(id: string, patch: Pick<TestCandidate, 'state' | 'decidedBy' | 'decidedAt'>): Promise<void>;
  /**
   * TESTGEN-004, AUDIT-006: record a decision only if the candidate is still in state `from`, atomically with
   * its audit record. False, with nothing written and nothing audited, when another decision got there first.
   */
  decideTestCandidate(id: string, from: TestCandidate['state'], patch: Pick<TestCandidate, 'state' | 'decidedBy' | 'decidedAt'>, audit: AuditInput): Promise<boolean>;

  appendUsage(events: UsageEvent[], repository: string): Promise<void>;
  usageSummary(repository: string, month: string): Promise<UsageSummary>;

  /** AUDIT-003: append-only, hash-chained. Assigns seq, prevHash and hash. */
  appendAudit(record: AuditInput): Promise<AuditRecord>;
  listAudit(filter: { repository?: string; limit?: number; beforeSeq?: number }): Promise<AuditRecord[]>;
  /** Verify the whole chain; reports the first break, or that it kept growing too fast to finish (AUDIT-008). */
  verifyAudit(): Promise<ChainCheck<'records'>>;

  /**
   * AUDIT-006: where a write below takes an `audit` record, the record is appended in the same transaction as
   * the write; both take effect or neither does.
   */
  saveConfig(repository: string, version: string, config: RepoConfig, author: string, audit?: AuditInput): Promise<void>;
  getConfig(repository: string, version?: string): Promise<{ version: string; config: RepoConfig; author: string; savedAt: string } | null>;

  putAuthProfile(profile: StoredAuthProfile, audit?: AuditInput): Promise<void>;
  getAuthProfile(repository: string, environment: Environment, profileId: string): Promise<StoredAuthProfile | null>;
  listAuthProfiles(repository: string): Promise<Omit<StoredAuthProfile, 'encrypted'>[]>;

  putApiToken(token: ApiTokenRecord, audit?: AuditInput): Promise<void>;
  findApiToken(tokenHash: string): Promise<ApiTokenRecord | null>;
  listApiTokens(repository: string): Promise<ApiTokenRecord[]>;
  /** `audit` is appended only by the call that revokes the token. */
  revokeApiToken(id: string, atIso: string, audit?: AuditInput): Promise<void>;
  touchApiToken(id: string, atIso: string): Promise<void>;

  /**
   * BUDGET-006: append priced entries to the hash-chained spend ledger, in order, atomically. With `oncePerOp`
   * (BUDGET-012) the entries, all of one operation, are appended only if the ledger holds no entry of that
   * operation yet, in the same transaction; otherwise nothing is appended and the entries already recorded for it
   * are returned, so concurrent or retried writers of one operation record it once.
   */
  appendSpend(entries: SpendEntryInput[], opts?: { oncePerOp?: boolean }): Promise<SpendEntry[]>;
  listSpend(filter: SpendFilter): Promise<SpendEntry[]>;
  /** BUDGET-010: totals over every entry the filter matches (`limit` and `afterSeq` do not apply). */
  spendSummary(filter: Omit<SpendFilter, 'limit' | 'afterSeq'>): Promise<SpendSummary>;
  /** BUDGET-006: recompute the ledger chain; reports the first changed, removed or inserted entry (AUDIT-008: or that it kept growing). */
  verifySpend(): Promise<ChainCheck<'entries'>>;

  /** STORE-006: production-baseline cache metadata. */
  putBaselineCache(entry: BaselineCacheEntry): Promise<void>;
  getBaselineCache(key: string): Promise<BaselineCacheEntry | null>;
  invalidateBaselineCache(filter: { key?: string; repository?: string; productionCommitNot?: string; originReviewId?: string }, reason: string): Promise<number>;
  deleteBaselineCache(repository: string | readonly string[]): Promise<number>;
  /** Remove entries that expired or were invalidated before this time; they can never be reused (STORE-006). */
  pruneBaselineCache(beforeIso: string): Promise<number>;

  /** CLASS-014: maintainer-created memory and proposed noise masks. */
  putMemoryEntry(entry: MemoryEntry): Promise<void>;
  getMemoryEntry(id: string): Promise<MemoryEntry | null>;
  listMemoryEntries(repository: string, opts?: { activeAt?: string }): Promise<MemoryEntry[]>;
  putNoiseCandidate(candidate: NoiseCandidate): Promise<void>;
  listNoiseCandidates(repository: string): Promise<NoiseCandidate[]>;

  /** Settings the deployment holds per repository (AUTHZ-008). */
  getRepoSettings(repository: string): Promise<RepoSettings>;
  putRepoSettings(repository: string, settings: RepoSettings, audit?: AuditInput): Promise<void>;

  /** Opaque host state (coordinator and ledger snapshots for hosts without their own durable storage). */
  getState(key: string): Promise<string | null>;
  putState(key: string, value: string): Promise<void>;
  /** Several keys in one query per chunk; absent keys are left out. */
  getStates(keys: readonly string[]): Promise<Map<string, string>>;
  /** Several values in one transaction. */
  putStates(entries: readonly (readonly [string, string])[]): Promise<void>;
  /**
   * LIFE-020: write only if the key is free, or holds `reclaim.value` written before `reclaim.before`. True
   * when this call wrote it; of concurrent claims exactly one wins.
   */
  claimState(key: string, value: string, reclaim?: { value: string; before: string }): Promise<boolean>;
  deleteState(key: string): Promise<void>;
  /** LIFE-020: remove up to `limit` entries under `prefix` last written before `before`; returns how many. */
  pruneState(prefix: string, before: string, limit: number): Promise<number>;
}

/** Secrets the deployment holds. Values are never logged, stored in evidence, or sent to a model. */
export interface SecretStore {
  get(name: string): Promise<string | null>;
}

/* ------------------------------------------------------------------- GitHub */

export interface CheckRunInput {
  repository: string;
  headSha: string;
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'action_required';
  title: string;
  summary: string;
  text?: string;
  detailsUrl?: string;
  /** Buttons shown on the check (max 3). `identifier` comes back in the check_run.requested_action webhook. */
  actions?: { label: string; description: string; identifier: string }[];
  /** Stable id so that updates address the same check run. */
  externalId: string;
}

export interface GitHubDeploymentInfo {
  id: number;
  sha: string;
  environment: string;
  createdAt: string;
  statuses: { state: string; environmentUrl: string | null; createdAt: string }[];
}

export interface PrComment {
  id: number;
  author: string;
  authorIsBot: boolean;
  body: string;
  createdAt: string;
}

/** GitHub as the engine needs it (GH-001..004). Implemented over the REST API with an installation token. */
export interface GitHubPort {
  getPullRequest(repository: string, prNumber: number): Promise<PullRequestInfo & { updatedAtMs: number; open: boolean }>;
  listChangedFiles(repository: string, prNumber: number): Promise<ChangedFile[]>;
  /** The user's live permission on the repository (AUTHZ-004). */
  getPermission(repository: string, user: string): Promise<Permission>;
  /** `homepage`: the repository's website as its settings give it, untrusted text (DEPLOYOPS-011); absent or null when none. */
  getRepository(repository: string): Promise<{ defaultBranch: string; isOrgRepo: boolean; private: boolean; homepage?: string | null }>;
  /** File content at a ref, or null when it does not exist. */
  getFile(repository: string, path: string, ref: string): Promise<string | null>;
  /** All file paths at a ref (recursive tree). */
  listFiles(repository: string, ref: string): Promise<string[]>;
  listDeployments(repository: string, sha: string): Promise<GitHubDeploymentInfo[]>;
  /**
   * DEPLOYOPS-011: the repository's most recent deployments of any commit, newest first, at most `limit`,
   * each with only its latest status, or with none when `statuses: false` (one request in all). Needs
   * `deployments: read`, which the App already has (GH-004).
   */
  listRecentDeployments(repository: string, limit: number, options?: { statuses?: boolean }): Promise<GitHubDeploymentInfo[]>;
  /** DEPLOYOPS-011: the latest status of one deployment, or null when it has none. */
  latestDeploymentStatus(repository: string, deploymentId: number): Promise<GitHubDeploymentInfo['statuses'][number] | null>;
  listComments(repository: string, prNumber: number): Promise<PrComment[]>;
  /** Create the check run, or update the existing one with the same externalId on that SHA. Returns its id. */
  upsertCheckRun(input: CheckRunInput): Promise<number>;
  /** Create or edit the single comment carrying this hidden marker (GH-002). Returns its id. */
  upsertComment(repository: string, prNumber: number, marker: string, body: string): Promise<number>;
  /**
   * GH-006: the id of this App's own comment carrying `marker` on the pull request, or null. Only comments this
   * App wrote count; an implementation that cannot tell omits the method, and nothing is then acted on.
   */
  ownCommentId?(repository: string, prNumber: number, marker: string): Promise<number | null>;
  /** Open a pull request that adds files on a new branch. Never touches an existing branch (TESTGEN-004). */
  openPullRequestWithFiles(input: {
    repository: string;
    baseBranch: string;
    newBranch: string;
    title: string;
    body: string;
    files: { path: string; content: string }[];
  }): Promise<{ number: number; url: string }>;
}

/* -------------------------------------------------------------- deployments */

export interface DiscoveryContext {
  repository: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  environment: Environment;
  config: RepoConfig['environments'][Environment];
  github: GitHubPort;
  secrets: SecretStore;
  fetch: typeof fetch;
}

export interface DeploymentCandidate {
  url: string;
  provider: string;
  deploymentId: string;
  /** The commit the provider says this deployment was built from; null if it does not say. */
  sha: string | null;
  /** Where the URL came from, for provenance (DEPLOY-003). */
  source: string;
  ready: boolean;
}

/** One way of finding deployments (DEPLOY-001). */
export interface DeploymentProvider {
  readonly type: string;
  discover(ctx: DiscoveryContext, source: RepoConfig['environments'][Environment]['discovery'][number]): Promise<DeploymentCandidate[]>;
}

/* ------------------------------------------------------------------ browser */

export interface CapturedCheckpoint {
  name: string;
  /** Index of the step after which the capture was taken. */
  afterStep: number;
  screenshot: Uint8Array | null;
  screenshotNote?: string;
  dom: DomSnapshot | null;
  axTree: AxTree | null;
  focusOrder: FocusOrder | null;
  axe: AxeResult | null;
  /** Kinds that could not be captured, with the reason (BROWSER-004). */
  missing: { kind: EvidenceKind; reason: string }[];
  /** BROWSER-010: the readiness signal the capture followed, when a wait preceded it. */
  readiness?: Readiness;
  /** BROWSER-015: kinds handed to the request's `sink` as soon as they were captured; their bytes are not here. */
  streamed?: StreamedKind[];
}

/** BROWSER-015: evidence kinds an executor streams to the evidence store as soon as it captures them. */
export type StreamedKind = 'screenshot' | 'dom_snapshot';

/**
 * BROWSER-015: receives each checkpoint's screenshot and DOM snapshot as soon as they are captured, so that an
 * execution holds at most one checkpoint's images in memory. The executor drops them once `put` returns.
 */
export interface CheckpointSink {
  put(item: { checkpoint: string; kind: StreamedKind; data: Uint8Array | DomSnapshot; note?: string; browserProvider: string; browserVersion: string }): Promise<void>;
  /** A checkpoint's items at once, in this order; rejects when any of them was not stored. */
  putAll?(items: Parameters<CheckpointSink['put']>[0][]): Promise<void>;
}

export type Readiness = 'app_signal' | 'network_idle' | 'timeout' | 'quiet_window';

export interface ExecutionResult {
  executionId: string;
  environment: Environment;
  scenarioId: string;
  browserProvider: string;
  browserVersion: string;
  startedAt: string;
  endedAt: string;
  steps: StepOutcomes;
  checkpoints: CapturedCheckpoint[];
  runtime: RuntimeEvent[];
  resources: ResourceTiming;
  /** Requests stopped by the production guard, navigation allowlist or WebSocket guard. */
  blocked: RuntimeEvent[];
  /** Index of the first step that tried to send a guarded request, if any (SCEN-008). */
  firstGuardedStep: number | null;
  /** SCEN-013: the request (method and path) that made `firstGuardedStep` guarded. */
  firstGuardedRequest?: string | null;
  authChallenge: 'captcha' | 'mfa' | null;
  browserSeconds: number;
  /** `variance`: only screenshots and DOM snapshots were captured (BROWSER-013). */
  capture?: 'full' | 'variance';
  /** Present only when `captureStorageState` was requested. Never stored as evidence. */
  storageState?: unknown;
}

export interface ExecutionRequest {
  executionId: string;
  environment: Environment;
  baseUrl: string;
  scenario: Scenario;
  viewport: ViewportProfile;
  viewportName: string;
  allowedOrigins: string[];
  safeRequests: RepoConfig['environments'][Environment]['safeRequests'];
  /** SCEN-012: the environment's own telemetry: blocked in production without stopping its step. */
  ignoredRequests?: RepoConfig['environments'][Environment]['ignoredRequests'];
  analysis: RepoConfig['analysis'];
  /** Steps are executed up to, not including, this index (SCEN-008). */
  stopBefore: number | null;
  /** Decrypted state for this execution only; applied to declared origins only (AUTH-006). */
  auth: { origins: string[]; storageState: unknown } | null;
  /**
   * Preview only: report the first step that sends a request production would
   * guard (SCEN-008). The request is judged as if sent to `productionOrigin`
   * against production's safe-request allowlist. Nothing is blocked in preview.
   */
  guardPreview?: { productionOrigin: string; safeRequests: RepoConfig['environments'][Environment]['safeRequests']; ignoredRequests?: RepoConfig['environments'][Environment]['ignoredRequests'] };
  /** Capture a checkpoint named `pre-step-<i>` before executing each of these step indexes. */
  checkpointBefore?: number[];
  /** Return the context's cookies and storage after the last step (used by login flows, AUTH-001). */
  captureStorageState?: boolean;
  /** Run the accessibility audit and focus-order walk at checkpoints. */
  audits?: { axe: boolean; focusOrder: boolean };
  /**
   * `variance` (the second production pass, BROWSER-013): capture only what self-variance compares,
   * a screenshot and a DOM snapshot per checkpoint; no accessibility tree, audit, focus walk or timing.
   */
  capture?: 'full' | 'variance';
  /** BROWSER-015: where screenshots and DOM snapshots go as soon as they are captured. Without it they are returned. */
  sink?: CheckpointSink;
  /**
   * BROWSER-017: called once, as soon as the scenario's first navigation has an outcome, with whether it succeeded.
   * A provider that never calls it is still correct: what waits for it then waits for the whole execution.
   */
  onNavigated?: (succeeded: boolean) => void;
  signal?: AbortSignal;
  span?: Span;
}

/** A pixel comparison run inside the browser (VISUAL-006): the images go in as PNG, the verdict comes back. */
export interface ImageDiffRequest {
  a: Uint8Array;
  b: Uint8Array;
  /** CSS-pixel boxes excluded from the comparison, each with its device scale. */
  maskBoxes: { box: { x: number; y: number; width: number; height: number }; scale: number }[];
  threshold: number;
  scale: number;
  /** Also return the difference mask as PNG. */
  mask: boolean;
}

export interface ImageDiffResult {
  width: number;
  height: number;
  diffPixels: number;
  maskedPixels: number;
  diffRatio: number;
  regions: { box: { x: number; y: number; width: number; height: number }; diffPixels: number }[];
  padded: boolean;
  maskPng: Uint8Array | null;
}

/** A source of isolated browser contexts (BROWSER-001, BROWSER-006). */
export interface BrowserProvider {
  readonly name: string;
  /** Run one scenario in a fresh context that is destroyed afterwards, whatever happens. */
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
  /**
   * VISUAL-006: compare two screenshots inside the browser, with the same algorithm as the reference
   * comparator, so the comparison's CPU is spent there rather than in a Worker step. Optional.
   */
  diffImages?(request: ImageDiffRequest): Promise<ImageDiffResult>;
  close(): Promise<void>;
}

/** Lighthouse runner (PERF-001, PERF-005). Separate from the scenario browser. */
export interface PerformanceProvider {
  readonly name: string;
  measure(input: { url: string; formFactor: 'desktop' | 'mobile'; runs: number; interaction?: Scenario['steps']; signal?: AbortSignal }): Promise<PerfMeasurement>;
}

/* ------------------------------------------------------------------- models */

export type ModelContent = { type: 'text'; text: string } | { type: 'image'; mediaType: 'image/png' | 'image/jpeg'; data: Uint8Array };

export interface ModelRequest {
  system: string;
  messages: { role: 'user' | 'assistant'; content: ModelContent[] }[];
  /** Ask for a JSON object. The adapter uses the provider's JSON mode where it exists. */
  json: boolean;
  maxOutputTokens: number;
  temperature?: number;
  /** MODEL-017: sent as `top_p` / `top_k` only when set, and only to a model that accepts them. */
  topP?: number;
  topK?: number;
  signal?: AbortSignal;
  /**
   * MODEL-014: reasoning effort, mapped by the adapter to the parameter the model documents. A value the
   * model does not document is refused (`invalid_config`), never sent silently. `none` or absent: no
   * reasoning parameter is sent unless the model documents `none`.
   */
  effort?: string;
  /** MODEL-014: `json_schema` sends `jsonSchema` as the response format; default `json_object` when `json`. */
  structuredOutput?: 'json_schema' | 'json_object' | 'none';
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /** Per-call timeout; the adapter's default applies otherwise. */
  timeoutMs?: number;
  /** MODEL-013: AI Gateway response caching for identical requests, or an explicit skip (retention `none`). */
  cache?: { ttlSeconds: number } | { skip: true };
}

/** MODEL-009: why the model stopped. `length`: cut off by the output limit; `refusal`/`content_filter`: refused. */
export type FinishReason = 'stop' | 'length' | 'refusal' | 'content_filter' | 'other';

export interface ModelResponse {
  text: string;
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    /** Part of the input served from the provider's prompt cache, when reported. */
    cachedInputTokens?: number;
    /** Part of the output spent on reasoning, when reported. */
    reasoningTokens?: number;
  };
  finishReason?: FinishReason;
  /** MODEL-013: the gateway answered from its cache. */
  cached?: boolean;
}

export interface ModelCapabilities {
  reachable: boolean;
  modelFound: boolean;
  imageInput: boolean;
  jsonOutput: boolean;
  detail: string;
}

/** One configured model (MODEL-001). */
export interface ModelProvider {
  readonly provider: string;
  readonly model: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** MODEL-002: verify the model exists and supports what its role needs. */
  probe(): Promise<ModelCapabilities>;
}
