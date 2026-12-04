import { z } from 'zod';
import { Id, isOriginPattern, Origin, OriginEntry, originAllowed, originPatternHost, Permission, PROJECT_SCOPED_SUFFIXES, Severity, sharedPatternHost } from './common.ts';
import { ScenarioStep, ViewportProfile, BUILTIN_VIEWPORTS } from './scenario.ts';
import { DOCUMENTED_MODELS, effortsFor, modelFamily, samplingParametersFor, structuredModesFor } from './models.ts';
import { modelKeyConfigIssues } from './model-keys.ts';

const Glob = z.string().min(1);

export const TriggerConfig = z.object({
  events: z.array(z.enum(['opened', 'reopened', 'ready_for_review', 'synchronize'])).default(['opened', 'reopened', 'ready_for_review', 'synchronize']),
  baseBranches: z.array(Glob).default([]),
  paths: z.array(Glob).default([]),
  labels: z.array(z.string()).default([]),
  includeDrafts: z.boolean().default(false),
});

/**
 * AUTHZ-005. The only setting that authorizes a review without a maintainer's command is
 * `autoApproveAuthors` (AUTHZ-009), and it never covers a pull request from a fork (AUTHZ-001).
 */
export const TrustPolicy = z.strictObject({
  /** Default: maintain on organization repositories, admin on user-owned ones (AUTHZ-004). */
  minApproverPermission: Permission.extract(['write', 'maintain', 'admin']).optional(),
  allowSelfApproval: z.boolean().default(false),
  /**
   * AUTHZ-009: a pull request whose head branch is in this repository (never a fork), opened or pushed by an
   * author whose permission, read live from GitHub for that head, is at least this, is approved by policy for
   * that one SHA. Unset (the default): every review waits for a maintainer's approval.
   */
  autoApproveAuthors: Permission.extract(['write', 'maintain', 'admin']).optional(),
  forks: z
    .strictObject({
      allow: z.boolean().default(true),
      allowAuthenticatedProfiles: z.boolean().default(false),
    })
    .default({ allow: true, allowAuthenticatedProfiles: false }),
});

export const SafeRequest = z.object({
  method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
  /** Glob over the full URL, e.g. https://app.example.com/api/search* */
  url: Glob,
  reason: z.string().min(3),
});

export const DiscoverySource = z.discriminatedUnion('type', [
  z.object({ type: z.literal('github-deployments'), environment: Glob.optional() }),
  z.object({ type: z.literal('comment'), author: z.string().optional(), pattern: z.string().min(1) }),
  z.object({ type: z.literal('cloudflare-pages'), accountId: z.string(), project: z.string() }),
  z.object({ type: z.literal('cloudflare-workers'), accountId: z.string(), script: z.string() }),
  z.object({ type: z.literal('static'), url: z.url() }),
]);
export type DiscoverySource = z.infer<typeof DiscoverySource>;

export const Readiness = z.object({
  paths: z.array(z.string().startsWith('/')).default(['/']),
  timeoutSeconds: z.number().int().min(5).max(1800).default(300),
  /** URL path returning the deployed commit SHA as text or JSON {"sha": "..."}; enables DEPLOY-005. */
  buildIdPath: z.string().startsWith('/').optional(),
});

export const EnvironmentConfig = z.object({
  /** Exact origins; under `preview` also patterns `https://*.<host>` (DEPLOY-007). */
  origins: z.array(OriginEntry).min(1),
  discovery: z.array(DiscoverySource).min(1),
  readiness: Readiness.default({ paths: ['/'], timeoutSeconds: 300 }),
  safeRequests: z.array(SafeRequest).default([]),
  /**
   * SCEN-012: the environment's own telemetry (analytics, logging beacons). In production these requests are
   * blocked and recorded like any guarded request, never sent, but they do not stop the step that caused them.
   */
  ignoredRequests: z.array(SafeRequest).default([]),
  /** Seed sets and test identities this environment provides (SCEN-009). */
  seedSets: z.array(Id).default([]),
});
export type EnvironmentConfig = z.infer<typeof EnvironmentConfig>;

export const RouteConfig = z.object({
  path: z.string().startsWith('/'),
  name: z.string().optional(),
  authProfile: Id.optional(),
  viewports: z.array(Id).optional(),
  critical: z.boolean().default(false),
  performance: z.boolean().default(false),
  /** Steps to perform inside a Lighthouse timespan to measure INP (PERF-002). */
  interactionForInp: z.array(ScenarioStep).optional(),
  requires: z.array(Id).default([]),
});
export type RouteConfig = z.infer<typeof RouteConfig>;

export const RoutesConfig = z.object({
  discover: z.array(z.enum(['filesystem', 'sitemap'])).default(['filesystem']),
  framework: z.enum(['auto', 'next', 'react-router', 'astro', 'sveltekit', 'none']).default('auto'),
  appDir: z.string().default('.'),
  include: z.array(RouteConfig).default([]),
  exclude: z.array(Glob).default([]),
});

export const ConfiguredScenario = z.object({
  id: Id,
  name: z.string().optional(),
  route: z.string().startsWith('/'),
  steps: z.array(ScenarioStep).min(1),
  viewports: z.array(Id).optional(),
  authProfile: Id.optional(),
  requires: z.array(Id).default([]),
  critical: z.boolean().default(true),
});

export const LoginFlow = z.object({
  path: z.string().startsWith('/'),
  steps: z.array(ScenarioStep).min(1),
  /** Selector that exists only when logged in. */
  success: z.string().min(1),
});

export const AuthProfile = z.strictObject({
  mode: z.enum(['authenticated', 'human_assisted']),
  environment: z.enum(['production', 'preview']),
  origins: z.array(Origin).min(1),
  readOnly: z.boolean().default(false),
  login: LoginFlow.optional(),
  /** Minutes to wait for a human before failing (AUTH-002). */
  humanTimeoutMinutes: z.number().int().min(1).max(1440).default(30),
  /**
   * The profile that plays the same role in the other environment. A scenario
   * naming either profile then runs signed in on both sides and is compared.
   */
  counterpart: Id.optional(),
});
export type AuthProfile = z.infer<typeof AuthProfile>;

export const Mask = z.object({ selector: z.string().min(1), reason: z.string().min(3) });

export const AnalysisConfig = z.object({
  visual: z
    .object({
      /** Per-pixel colour distance threshold, 0–1 (pixelmatch). */
      pixelThreshold: z.number().min(0).max(1).default(0.1),
      /** Diff ratios at or below this are treated as identical. */
      ignoreRatio: z.number().min(0).max(1).default(0.0005),
      /** Minimum movement in CSS pixels reported as a layout shift. */
      shiftPx: z.number().min(0).default(4),
      masks: z.array(Mask).default([]),
      dynamicDetectors: z.boolean().default(true),
      maxScreenshotHeight: z.number().int().min(1000).max(20000).default(10000),
    })
    .default({ pixelThreshold: 0.1, ignoreRatio: 0.0005, shiftPx: 4, masks: [], dynamicDetectors: true, maxScreenshotHeight: 10000 }),
  /**
   * BROWSER-010: when a page counts as ready after navigation and after each step. `events` waits for an
   * application signal when one is configured, otherwise for network idle observed from request events;
   * `legacy` restores the fixed quiet windows of earlier versions.
   */
  readiness: z
    .strictObject({
      mode: z.enum(['events', 'legacy']).default('events'),
      /** Wait for `window.__APP_READY__ === true` instead of network idle. */
      appSignal: z.boolean().default(false),
      /** Wait for this selector to be visible instead of network idle. */
      selector: z.string().min(1).optional(),
      /** How long the network must stay idle (no request in flight, none started) to count as idle. */
      quietMs: z.number().int().min(0).max(2000).default(150),
      /** Longest wait after a navigation; capture proceeds afterwards and records `timeout`. */
      maxWaitMs: z.number().int().min(500).max(60000).default(8000),
    })
    .default({ mode: 'events', appSignal: false, quietMs: 150, maxWaitMs: 8000 }),
  performance: z
    .object({
      runs: z.number().int().min(1).max(15).default(5),
      thresholds: z
        .object({
          lcpMs: z.number().min(0).default(250),
          fcpMs: z.number().min(0).default(200),
          tbtMs: z.number().min(0).default(100),
          speedIndexMs: z.number().min(0).default(300),
          inpMs: z.number().min(0).default(50),
          cls: z.number().min(0).default(0.03),
          bytesRatio: z.number().min(0).default(0.05),
        })
        .default({ lcpMs: 250, fcpMs: 200, tbtMs: 100, speedIndexMs: 300, inpMs: 50, cls: 0.03, bytesRatio: 0.05 }),
    })
    .default({ runs: 5, thresholds: { lcpMs: 250, fcpMs: 200, tbtMs: 100, speedIndexMs: 300, inpMs: 50, cls: 0.03, bytesRatio: 0.05 } }),
  runtime: z
    .object({
      ignore: z.array(z.object({ pattern: z.string().min(1), reason: z.string().min(3) })).default([]),
    })
    .default({ ignore: [] }),
  /** Accessible-name fragments of controls never activated in production (SCEN-004). */
  destructiveDenylist: z
    .array(z.string().min(2))
    .default([
      'delete',
      'remove',
      'destroy',
      'pay',
      'purchase',
      'buy',
      'checkout',
      'place order',
      'send',
      'submit order',
      'unsubscribe',
      'transfer',
      'withdraw',
      'cancel subscription',
      'deactivate',
      'close account',
      'publish',
      'invite',
    ]),
});

const ModelRef = {
  provider: z.enum(['workers-ai', 'deepseek', 'openai-compatible']),
  /** Provider model identifier. No default: availability is verified, never assumed (MODEL-002). */
  model: z.string().min(1),
  endpoint: z.url().optional(),
  /** Name of the secret holding the API key. Never the key itself. */
  apiKeySecret: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/)
    .optional(),
};

/** MODEL-011: a model used only after the role's own model is unavailable or exhausts its retries. */
export const FallbackModel = z.strictObject(ModelRef);
export type FallbackModel = z.infer<typeof FallbackModel>;

export const ModelRole = z.object({
  ...ModelRef,
  /** Output limit for this role's calls; a call profile's limit takes precedence. */
  maxOutputTokens: z.number().int().min(64).max(32000).optional(),
  fallback: FallbackModel.optional(),
});
export type ModelRole = z.infer<typeof ModelRole>;

/** MODEL-014: the places a model is called. */
export const CallSite = z.enum(['intent', 'visual', 'classify', 'draft', 'judge', 'repair', 'fallback', 'intent_link']);
export type CallSite = z.infer<typeof CallSite>;

export const StructuredOutputMode = z.enum(['json_schema', 'json_object', 'none']);

/**
 * MODEL-014: how one call site calls its model. Every field is optional; what is left out comes from the
 * defaults, which favour speed (the lowest documented effort, measured output limits).
 */
export const CallProfileConfig = z.strictObject({
  /** Reasoning effort as the model documents it (`none` where it has no reasoning control). */
  effort: z
    .string()
    .regex(/^[a-z]+$/)
    .optional(),
  maxOutputTokens: z.number().int().min(64).max(32000).optional(),
  /** Default: the model's recommended sampling (MODEL-017), else 0. */
  temperature: z.number().min(0).max(2).optional(),
  /** MODEL-017: nucleus sampling, sent as `top_p`. Default: the model's recommendation, else not sent. */
  topP: z.number().gt(0).max(1).optional(),
  /** MODEL-017: sent as `top_k`, only to a model the catalogue records as accepting it. Default: the model's recommendation, else not sent. */
  topK: z.number().int().min(1).max(100).optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  /** Attempts after the first for invalid output (MODEL-003) and for an unavailable provider. */
  retries: z.number().int().min(0).max(3).optional(),
  structuredOutput: StructuredOutputMode.optional(),
});
export type CallProfileConfig = z.infer<typeof CallProfileConfig>;

/** MODEL-014: each call site's timeout when its profile sets none. Generous: a call that hangs is cut off, a slow one is not. */
export const CALL_SITE_TIMEOUT_MS: Readonly<Record<CallSite, number>> = {
  intent: 90_000,
  visual: 120_000,
  classify: 120_000,
  draft: 90_000,
  judge: 120_000,
  repair: 120_000,
  fallback: 120_000,
  intent_link: 60_000,
};

/**
 * MODEL-016: the longest one model call may take, its own attempts and its fallback's together. A Workflow step runs
 * for at most 25 minutes, and its model calls are cut off 20 minutes in (the stage deadline) to leave room for the
 * report and the publication; 10 minutes lets a full call, fallback included, fit that deadline twice over, so one
 * slow call never takes a whole stage.
 */
export const MAX_CALL_MS = 10 * 60_000;

/** MODEL-016: the call sites that start a call; `repair` attempts share the budget of the call they repair, and `fallback` is part of every call. */
const STARTING_SITES = ['intent', 'visual', 'classify', 'draft', 'judge', 'intent_link'] as const;

export const ModelsConfig = z.object({
  visual: ModelRole.optional(),
  reasoning: ModelRole.optional(),
  /** VERIFY-012: the evaluation judge. Its family must differ from the reasoning model's. */
  judge: z.strictObject(ModelRef).optional(),
  /**
   * CLASS-020: a fast model that proposes links from differences still unlinked after the deterministic steps
   * to intent items, each with a verbatim quote that code verifies before the link counts. Call site
   * `intent_link`; at most one call per scenario. Unset: the plan's default when a plan applies, else the reasoning
   * model (with its fallback); with neither, no link is proposed.
   */
  linker: ModelRole.optional(),
  retention: z.enum(['full', 'metadata_only', 'none']).default('metadata_only'),
  maxRetries: z.number().int().min(0).max(3).default(1),
  /** MODEL-007: independent calls of one role in flight at once. */
  maxConcurrentCalls: z.number().int().min(1).max(8).default(3),
  /** MODEL-014: per-call-site settings. */
  profiles: z.partialRecord(CallSite, CallProfileConfig).default({}),
  /** MODEL-008: what is filled in an image before any vision call, besides configured masks. */
  redaction: z
    .strictObject({
      /** Elements whose pixels are never sent to a model. */
      selectors: z.array(z.string().min(1)).default(['input[type=password]']),
      /** Further sensitive patterns (regular expressions) for page text, beside the secret detectors. */
      patterns: z.array(z.string().min(1)).default([]),
    })
    .default({ selectors: ['input[type=password]'], patterns: [] }),
  /**
   * MODEL-013: route model requests through this AI Gateway and cache identical requests (Cloudflare).
   * Requests under retention `none` skip the cache.
   */
  gateway: z
    .strictObject({
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      /** Seconds; the gateway's minimum is 60. */
      cacheTtlSeconds: z.number().int().min(60).max(2_592_000).default(3600),
    })
    .optional(),
});

export const RetentionConfig = z.object({
  screenshotsDays: z.number().int().min(1).default(30),
  domDays: z.number().int().min(1).default(30),
  performanceDays: z.number().int().min(1).default(90),
  modelIoDays: z.number().int().min(1).default(14),
  /** AUDIT/STORE-004: never below 90 days. */
  auditDays: z.number().int().min(90).default(365),
});

export const PriceTable = z.object({
  /** Date the prices were checked; shown with every cost (BUDGET-001). */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  browserHourUsd: z.number().min(0),
  perfRunnerHourUsd: z.number().min(0),
  storageGbMonthUsd: z.number().min(0),
  /** model id -> USD per million tokens */
  models: z.record(z.string(), z.object({ inputPerMTok: z.number().min(0), outputPerMTok: z.number().min(0) })).default({}),
});
export type PriceTable = z.infer<typeof PriceTable>;

export const BudgetConfig = z.object({
  perReviewUsd: z.number().positive().default(1),
  perRepositoryMonthlyUsd: z.number().positive().default(50),
  perInstallationMonthlyUsd: z.number().positive().default(200),
  limits: z
    .object({
      maxScenarios: z.number().int().min(1).max(200).default(25),
      maxViewports: z.number().int().min(1).max(10).default(2),
      maxPerformanceRoutes: z.number().int().min(0).max(50).default(3),
      maxDurationMinutes: z.number().int().min(1).max(240).default(30),
      /** SCEN-010: scenarios derived from discovered controls per route and viewport. */
      maxDerivedPerRoute: z.number().int().min(0).max(10).default(2),
      /**
       * SCEN-011: where derived (interaction) scenarios run. `all_routes` (default): on every planned route.
       * `changed_routes` (opt-in): only on routes with a changed file in their import graph, or on every route
       * when the change is global or cannot be placed; the others are listed as `route_not_changed`.
       */
      deriveOn: z.enum(['all_routes', 'changed_routes']).default('all_routes'),
      /** BROWSER-009: browser executions in flight at once. Unset: the host's default (4 locally, 2 on CI runners). */
      maxConcurrentExecutions: z.number().int().min(1).max(16).optional(),
    })
    .default({ maxScenarios: 25, maxViewports: 2, maxPerformanceRoutes: 3, maxDurationMinutes: 30, maxDerivedPerRoute: 2, deriveOn: 'all_routes' }),
  prices: PriceTable.optional(),
});

export const ReportConfig = z.object({
  /** Findings at or above this severity that are regressions or unintended fail the check (GH-001). */
  failOn: Severity.default('high'),
  /** CLASS-005 */
  minCompletenessForHigh: z.number().min(0).max(1).default(0.9),
  minConfidenceForHigh: z.number().min(0).max(1).default(0.7),
  /** BUDGET-008: add one line with the review's estimated cost to the pull-request comment. Off by default. */
  costFooter: z.boolean().default(false),
  /**
   * GH-008: show production and preview crops of each visual finding in the pull-request comment, served by
   * the deployment at one-image capability URLs that expire with the evidence. Masked regions stay masked.
   * False: the comment has links only.
   */
  commentImages: z.boolean().default(true),
});

/** STORE-006: reuse of production captures across reviews. */
export const CacheConfig = z.strictObject({
  /** Minutes a production capture may be reused while production still reports its commit; 0 turns reuse off. */
  productionTtlMinutes: z.number().int().min(0).max(240).default(30),
});

export const RepoConfig = z
  .strictObject({
    version: z.literal(1),
    triggers: TriggerConfig.default(TriggerConfig.parse({})),
    trust: TrustPolicy.default(TrustPolicy.parse({})),
    environments: z.strictObject({ production: EnvironmentConfig, preview: EnvironmentConfig }),
    routes: RoutesConfig.default(RoutesConfig.parse({})),
    scenarios: z.array(ConfiguredScenario).default([]),
    viewports: z.record(Id, ViewportProfile).default({}),
    defaultViewports: z.array(Id).default(['desktop-1440', 'mobile-390']),
    authProfiles: z.record(Id, AuthProfile).default({}),
    analysis: AnalysisConfig.default(AnalysisConfig.parse({})),
    models: ModelsConfig.default(ModelsConfig.parse({})),
    report: ReportConfig.default(ReportConfig.parse({})),
    retention: RetentionConfig.default(RetentionConfig.parse({})),
    budgets: BudgetConfig.default(BudgetConfig.parse({})),
    cache: CacheConfig.default({ productionTtlMinutes: 30 }),
  })
  .superRefine((cfg, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const viewports = new Set([...Object.keys(BUILTIN_VIEWPORTS), ...Object.keys(cfg.viewports)]);
    cfg.defaultViewports.forEach((v, i) => viewports.has(v) || issue(['defaultViewports', i], `unknown viewport profile "${v}"`));
    for (const [name, p] of Object.entries(cfg.authProfiles)) {
      // AUTH-005: a production identity must be declared read-only.
      if (p.environment === 'production' && !p.readOnly) {
        issue(['authProfiles', name, 'readOnly'], 'production authentication profiles must declare readOnly: true');
      }
      if (p.mode === 'authenticated' && !p.login) issue(['authProfiles', name, 'login'], 'authenticated profiles need a login flow');
      if (p.counterpart !== undefined) {
        const other = cfg.authProfiles[p.counterpart];
        if (!other) issue(['authProfiles', name, 'counterpart'], 'unknown authentication profile "' + p.counterpart + '"');
        else if (other.environment === p.environment) issue(['authProfiles', name, 'counterpart'], 'the counterpart must be a profile for the other environment');
        else if (other.counterpart !== undefined && other.counterpart !== name) issue(['authProfiles', name, 'counterpart'], 'profile "' + p.counterpart + '" names a different counterpart');
      }
      const allowed = cfg.environments[p.environment].origins;
      p.origins.forEach((o, i) => originAllowed(o, allowed) || issue(['authProfiles', name, 'origins', i], `origin ${o} is not in the ${p.environment} allowlist`));
    }
    const checkRef = (path: (string | number)[], ref: string | undefined) => {
      if (ref !== undefined && !(ref in cfg.authProfiles)) issue(path, `unknown authentication profile "${ref}"`);
    };
    cfg.routes.include.forEach((r, i) => {
      checkRef(['routes', 'include', i, 'authProfile'], r.authProfile);
      r.viewports?.forEach((v, j) => viewports.has(v) || issue(['routes', 'include', i, 'viewports', j], `unknown viewport profile "${v}"`));
    });
    const ids = new Set<string>();
    cfg.scenarios.forEach((s, i) => {
      if (ids.has(s.id)) issue(['scenarios', i, 'id'], `duplicate scenario id "${s.id}"`);
      ids.add(s.id);
      checkRef(['scenarios', i, 'authProfile'], s.authProfile);
      s.viewports?.forEach((v, j) => viewports.has(v) || issue(['scenarios', i, 'viewports', j], `unknown viewport profile "${v}"`));
    });
    for (const issueOf of modelProfileIssues(cfg.models)) issue(issueOf.path, issueOf.message);
    // MODEL-019: no model reference may send a deployment secret, or any key unencrypted or to the wrong host.
    for (const issueOf of modelKeyConfigIssues(cfg.models)) issue(issueOf.path, issueOf.message);
    // DEPLOY-007: the production guard and the navigation allowlist compare production origins exactly.
    cfg.environments.production.origins.forEach(
      (o, i) =>
        isOriginPattern(o) &&
        issue(
          ['environments', 'production', 'origins', i],
          `production origins must be exact; the pattern ${o} is allowed for preview only. List each production origin, e.g. https://www.example.com`,
        ),
    );
    // DEPLOY-007: a pattern on a shared hosting domain would admit every other customer's site.
    cfg.environments.preview.origins.forEach((o, i) => {
      const host = originPatternHost(o);
      const why = host === null ? null : sharedPatternHost(host);
      if (why === null || host === null) return;
      const scoped = PROJECT_SCOPED_SUFFIXES.find((x) => host === x);
      issue(
        ['environments', 'preview', 'origins', i],
        `the pattern ${o} is too broad: ${why}. ` +
          (scoped ? `Use your project's own subdomain, https://*.<project>.${host}` : 'List the preview origins exactly, or serve previews from a domain of your own'),
      );
    });
    for (const env of ['production', 'preview'] as const) {
      cfg.environments[env].discovery.forEach((d, i) => {
        if (d.type === 'static' && !originAllowed(new URL(d.url).origin, cfg.environments[env].origins)) {
          issue(['environments', env, 'discovery', i, 'url'], `configured URL is outside the ${env} origin allowlist`);
        }
      });
    }
  });
export type RepoConfig = z.infer<typeof RepoConfig>;
export type RepoConfigInput = z.input<typeof RepoConfig>;

type ModelsInput = z.infer<typeof ModelsConfig>;

/** The model a call site uses, or null when none is configured. */
export function modelForCallSite(models: ModelsInput, site: CallSite): { provider: string; model: string } | null {
  switch (site) {
    case 'visual':
      return models.visual ?? null;
    case 'judge':
      return models.judge ?? null;
    case 'intent_link':
      return models.linker ?? null;
    case 'fallback':
      return models.reasoning?.fallback ?? models.visual?.fallback ?? null;
    default:
      return models.reasoning ?? null;
  }
}

/**
 * MODEL-014, MODEL-015, VERIFY-012: settings a model's documentation does not list are errors, never sent
 * silently; an unverified model may not be configured; the judge's family must differ from the classifier's.
 */
export function modelProfileIssues(models: ModelsInput): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  const roles: [string, { model: string } | undefined][] = [
    ['visual', models.visual],
    ['reasoning', models.reasoning],
    ['judge', models.judge],
    ['linker', models.linker],
    ['visual.fallback', models.visual?.fallback],
    ['reasoning.fallback', models.reasoning?.fallback],
    ['linker.fallback', models.linker?.fallback],
  ];
  for (const [name, role] of roles) {
    if (!role) continue;
    const documented = DOCUMENTED_MODELS[role.model];
    if (documented?.unverified)
      out.push({ path: ['models', ...name.split('.'), 'model'], message: `model "${role.model}" has not been verified against its documentation and may not be configured yet` });
    if (name.startsWith('visual') && documented && documented.imageInput !== true)
      out.push({ path: ['models', ...name.split('.'), 'model'], message: `model "${role.model}" is not documented to accept images` });
  }
  // MODEL-016: a call's worst case, timeoutMs × (1 + retries) for its model and again for the fallback, must fit.
  const budget = (site: CallSite) => (models.profiles[site]?.timeoutMs ?? CALL_SITE_TIMEOUT_MS[site]) * (1 + (models.profiles[site]?.retries ?? models.maxRetries));
  const blamed = new Set<string>();
  for (const site of STARTING_SITES) {
    const own = budget(site);
    const fallback = budget('fallback');
    if (own + fallback <= MAX_CALL_MS) continue;
    const at = (s: CallSite) => models.profiles[s]?.timeoutMs !== undefined || models.profiles[s]?.retries !== undefined;
    const path = at(site) ? ['models', 'profiles', site] : at('fallback') ? ['models', 'profiles', 'fallback'] : ['models', 'maxRetries'];
    if (blamed.has(path.join('.'))) continue;
    blamed.add(path.join('.'));
    const min = (ms: number) => Math.round(ms / 6_000) / 10 + ' min';
    out.push({
      path,
      message:
        `${/^[aeiou]/.test(site) ? 'an' : 'a'} ${site} call could take ${min(own + fallback)} (timeoutMs × (1 + retries): ${min(own)}, plus ${min(fallback)} for the fallback), more than the ${min(MAX_CALL_MS)} a call may take within a review step; ` +
        'lower timeoutMs or retries',
    });
  }
  for (const site of CallSite.options) {
    const profile = models.profiles[site];
    const target = modelForCallSite(models, site);
    if (!profile || !target) continue;
    if (profile.effort !== undefined && !effortsFor(target.model).includes(profile.effort)) {
      out.push({
        path: ['models', 'profiles', site, 'effort'],
        message: `model "${target.model}" documents no reasoning effort "${profile.effort}" (accepted: ${effortsFor(target.model).join(', ')})`,
      });
    }
    for (const [field, parameter] of [
      ['topP', 'top_p'],
      ['topK', 'top_k'],
    ] as const) {
      if (profile[field] !== undefined && !samplingParametersFor(target.model).includes(parameter))
        out.push({ path: ['models', 'profiles', site, field], message: `model "${target.model}" is not documented to accept ${parameter}` });
    }
    if (profile.structuredOutput !== undefined && !structuredModesFor(target.model).includes(profile.structuredOutput)) {
      out.push({ path: ['models', 'profiles', site, 'structuredOutput'], message: `model "${target.model}" documents no structured output "${profile.structuredOutput}"` });
    }
  }
  if (models.judge && models.reasoning && modelFamily(models.judge.model) === modelFamily(models.reasoning.model)) {
    out.push({ path: ['models', 'judge', 'model'], message: `the judge ("${models.judge.model}") must not be of the classifier's model family (${modelFamily(models.reasoning.model)})` });
  }
  return out;
}

/** Warnings that do not invalidate a configuration; `doctor` and review start report them. */
export function modelProfileWarnings(models: ModelsInput): string[] {
  const out: string[] = [];
  if (models.judge && models.visual && modelFamily(models.judge.model) === modelFamily(models.visual.model)) {
    out.push(`the judge ("${models.judge.model}") shares the vision describer's model family (${modelFamily(models.visual.model)}); its scores on visual descriptions are advisory only`);
  }
  return out;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

/** Validate configuration and return field-level errors (DASH-002). */
export function parseRepoConfig(input: unknown): { ok: true; config: RepoConfig } | { ok: false; issues: ConfigIssue[] } {
  const r = RepoConfig.safeParse(input);
  if (r.success) return { ok: true, config: r.data };
  return { ok: false, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
}

/**
 * DEPLOY-008: where discovery runs (a hosted deployment), a preview source that reports no commit (`static`)
 * can only be bound to the head SHA through `readiness.buildIdPath`. Without it every candidate would be
 * refused as unverified until the readiness deadline, so the configuration is rejected at once instead.
 * Local reviews take the preview URL from the command line and warn instead (`yomorai review`).
 */
export function hostedConfigIssues(cfg: { environments: { preview: Pick<EnvironmentConfig, 'discovery' | 'readiness'> } }): ConfigIssue[] {
  const preview = cfg.environments.preview;
  if (preview.readiness.buildIdPath !== undefined) return [];
  return preview.discovery.flatMap((d, i) =>
    d.type === 'static'
      ? [
          {
            path: 'environments.preview.discovery.' + i,
            message:
              'a static preview URL reports no commit, so the preview cannot be verified as built from the pull request head. ' +
              'Set environments.preview.readiness.buildIdPath to a path that serves the deployed commit SHA, or use a discovery source that reports the commit (github-deployments, cloudflare-pages).',
          },
        ]
      : [],
  );
}
