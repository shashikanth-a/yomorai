import type { D1DatabaseLike, R2BucketLike, WorkersAiBindingLike } from '@yomorai/adapters-cloudflare';
import type { LedgerObject } from './ledger.ts';
import type { PerfRunner } from './perf-container.ts';
import type { BatchRunner } from './engine-ports.ts';
import type { RepoAgent } from './repo-agent.ts';

/** Bindings, variables and secrets of the Worker. `wrangler.jsonc` and the README describe each one. */
export interface Env {
  /* bindings */
  DB: D1DatabaseLike;
  EVIDENCE: R2BucketLike;
  BROWSER: Fetcher;
  AI?: WorkersAiBindingLike;
  ASSETS?: Fetcher;
  REPO_AGENT: DurableObjectNamespace<RepoAgent>;
  LEDGER: DurableObjectNamespace<LedgerObject>;
  PERF_RUNNER?: DurableObjectNamespace<PerfRunner>;
  /** One object per scenario batch of a review, so each batch has an isolate of its own (LIFE-013). */
  BATCH_RUNNER?: DurableObjectNamespace<BatchRunner>;
  REVIEW_WORKFLOW: Workflow;
  /** DEPLOYOPS-013: a one-step Workflow `/healthz/placement` starts to see where Workflow steps run. */
  PLACEMENT_PROBE?: Workflow;

  /* variables */
  DASHBOARD_URL?: string;
  CORS_ORIGINS?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** MODEL-019: endpoints (URL prefixes, comma-separated) a model key other than the Cloudflare and DeepSeek ones may be sent to. */
  MODEL_ENDPOINTS?: string;
  /** MODEL-019: names of secrets beyond the defaults that hold model keys (comma-separated); no other name resolves as a key. */
  MODEL_KEY_NAMES?: string;
  PERF_RUNNER_URL?: string;
  LANGFUSE_BASE_URL?: string;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
  /** LIFE-016: share of reviews whose trace and scores are exported, 0 to 1 (default 1); decided per review from its trace id. */
  LANGFUSE_SAMPLE_RATE?: string;
  /** LIFE-017, LIFE-018: `full` (default), `metadata` (no prompt, completion, page or pull-request text) or `none` (no export). */
  YOMORAI_TRACE_CONTENT?: string;
  YOMORAI_PROFILE_KEY_VERSION?: string;
  /**
   * DEPLOYOPS-014: location hint (`apac`, `weur`, `enam`, ...) for the Durable Objects and Workflow instances this
   * deployment creates. Empty: the region D1 reports serving from.
   */
  YOMORAI_LOCATION_HINT?: string;
  /** MODEL-015: the account plan whose default models apply to repositories that configure none (free or paid). */
  YOMORAI_PLAN?: string;
  /** BROWSER-012, BROWSER-016: remote browsers one repository may hold at once (default 12, within BROWSER_ACCOUNT_LIMIT). */
  BROWSERS_PER_REPOSITORY?: string;
  /** BROWSER-012: least milliseconds between two new browser launches of one repository (default 400). */
  BROWSER_LAUNCH_INTERVAL_MS?: string;
  /** The account's documented Browser Run concurrency (Free 3, Paid 200); the per-repository limit never exceeds it. */
  BROWSER_ACCOUNT_LIMIT?: string;
  /** Contexts per remote browser (BROWSER-009, default 4). */
  CONTEXTS_PER_BROWSER?: string;

  /* secrets */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  YOMORAI_PROFILE_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  MODEL_API_KEY?: string;
  CLOUDFLARE_API_TOKEN?: string;
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  PERF_RUNNER_TOKEN?: string;
  /** DEPLOYOPS-008: opens the setup page (/setup) while no GitHub App is configured; exactly 64 lower-case hex characters (`openssl rand -hex 32`). */
  SETUP_TOKEN?: string;
  /** DEPLOYOPS-010: 64 hex characters; AES-256-GCM key of the GitHub App credentials the setup page stores in D1. */
  YOMORAI_CREDENTIALS_KEY?: string;
  /** Enables GET /healthz/deep (the in-deployment self-test) when set. */
  SELFTEST_TOKEN?: string;
}

/** The string-valued entries of the environment (variables and secrets, never bindings). */
export function settingsOf(env: object): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === 'string' && value !== '') out[key] = value;
  return out;
}
