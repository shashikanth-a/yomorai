/**
 * Generates the configuration reference in docs/configuration.md from the
 * zod schema of `yomorai.config.yaml` (packages/schemas/src/config.ts).
 *
 *   tsx docs/scripts/generate-config-reference.ts           rewrite the generated block
 *   tsx docs/scripts/generate-config-reference.ts --check   exit 1 when the committed block is stale
 *
 * Keys, types, constraints and defaults come from `z.toJSONSchema(RepoConfig)`.
 * The schema carries no description texts, so they live in DESCRIPTIONS below;
 * generation fails when a key has no description or a description has no key,
 * which keeps the two from drifting apart.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { BUILTIN_VIEWPORTS, RepoConfig, ScenarioStep, Target } from '@yomorai/schemas';

export const BEGIN = '<!-- BEGIN GENERATED: config-reference (docs/scripts/generate-config-reference.ts) -->';
export const END = '<!-- END GENERATED: config-reference -->';
export const REFERENCE_FILE = fileURLToPath(new URL('../configuration.md', import.meta.url));

interface Node {
  type?: string;
  properties?: Record<string, Node>;
  required?: string[];
  additionalProperties?: Node | boolean;
  items?: Node;
  oneOf?: Node[];
  anyOf?: Node[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  pattern?: string;
  format?: string;
}

interface Row {
  key: string;
  type: string;
  required: boolean;
  default: unknown;
  hasDefault: boolean;
  when: string | null;
}

/** One sentence or two per key. Keys use `[]` for array items and `<name>` for map entries. */
export const DESCRIPTIONS: Record<string, string> = {
  version: 'Format version of the file. Must be `1`.',

  triggers: 'Which pull-request events create a review. A created review still waits for approval.',
  'triggers.events': 'Pull-request actions that create a review.',
  'triggers.baseBranches': 'Globs over the base branch. Empty: every base branch.',
  'triggers.paths': 'Globs over changed file paths; at least one changed file must match. Empty: no path filter. When paths are configured and the changed paths are not known, no review is created.',
  'triggers.labels': 'The pull request must carry at least one of these labels. Empty: no label filter.',
  'triggers.includeDrafts': 'Create reviews for draft pull requests.',

  trust: 'Who may approve a review. Only `autoApproveAuthors` runs a review without a maintainer approving it, and never for a fork.',
  'trust.minApproverPermission': 'Lowest repository permission that may approve. When omitted: `maintain` on organization repositories, `admin` on user-owned ones.',
  'trust.autoApproveAuthors':
    "A pull request from a branch of the repository itself starts without a separate approval when its author and the event's sender (who opened it, or the pusher of the commit) hold at least this permission, read live from GitHub; the run is recorded as an approval by policy. With `maintain` or `admin`, only a push is approved this way: opening, reopening or marking ready for review waits, because that sender may not be who pushed the commit (anyone who can push holds `write`). Pushes by bots such as Dependabot do not meet it and wait. Never for forks. Unset: every review waits for an approval. `yomorai init` writes `write`.",
  'trust.allowSelfApproval': 'Let the author of a pull request approve its review.',
  'trust.forks': 'Policy for pull requests from forks.',
  'trust.forks.allow': 'Allow reviews of fork pull requests (they still need approval). `false` refuses the approval.',
  'trust.forks.allowAuthenticatedProfiles': 'Let scenarios of a fork pull request use authentication profiles. `false` marks those scenarios `not_authorized`.',

  environments: 'The two environments a review compares. Both are required.',
  'environments.<env>': "One environment: `production` (the baseline, read-only) or `preview` (the pull request's deployment).",
  'environments.<env>.origins':
    "Origin allowlist: `https://host[:port]` with no path (`http` only for `localhost` and `127.0.0.1`). A deployment URL or top-level navigation outside it is refused. Under `preview` an entry may also be a pattern `https://*.<host>` (`<host>` of at least two labels), for hosts that change with every deployment such as Cloudflare Pages: `*` matches exactly one DNS label, and the review then allows only the discovered deployment's own origin. A pattern on a shared hosting domain or on any name under it (`*.vercel.app`, `*.github.io`, `*.s3.us-east-1.amazonaws.com`; the list is `SHARED_HOSTING_SUFFIXES` in packages/schemas) or on a country registry suffix (`*.co.uk`) is refused. Cloudflare Pages and Workers are the exception one level down: `*.pages.dev` is refused, `https://*.<project>.pages.dev` is accepted. Vercel previews are single labels under `vercel.app`, so no Vercel pattern is accepted: list the preview origins exactly, or give previews a custom domain of your own and use a pattern on it. Other public suffixes are not recognised, since the full Public Suffix List is not used. Production origins must be exact.",
  'environments.<env>.discovery': 'How the deployment is found. Sources are tried in order.',
  'environments.<env>.discovery[].type': 'The discovery source.',
  'environments.<env>.discovery[].environment': 'Glob over the GitHub deployment environment name. Omitted: any environment.',
  'environments.<env>.discovery[].author': 'Login of the commenting account. Omitted: only comments from bot accounts are read.',
  'environments.<env>.discovery[].pattern': 'Regular expression applied to the comment body; its first capture group is the URL.',
  'environments.<env>.discovery[].accountId': 'Cloudflare account id. The lookup needs the `CLOUDFLARE_API_TOKEN` secret.',
  'environments.<env>.discovery[].project': 'Cloudflare Pages project name.',
  'environments.<env>.discovery[].script': 'Cloudflare Workers script name.',
  'environments.<env>.discovery[].url': 'A fixed URL. Its origin must be in `origins`.',
  'environments.<env>.readiness': 'How a discovered deployment is checked before it is used.',
  'environments.<env>.readiness.paths': 'Paths that must respond before the review starts.',
  'environments.<env>.readiness.timeoutSeconds': 'How long to wait for the deployment to become ready.',
  'environments.<env>.readiness.buildIdPath':
    'Path returning the deployed commit SHA as text or as JSON `{"sha": "..."}`. Lets a review confirm that the preview is the pull request\'s head commit. Required with `static` preview discovery on a deployment, which refuses the configuration without it; a local review warns.',
  'environments.<env>.safeRequests':
    'State-changing requests that are known to change nothing and may be sent in production. Every other non-GET/HEAD/OPTIONS request to production is blocked. Has no effect in preview.',
  'environments.<env>.safeRequests[].method': 'HTTP method of the allowed request.',
  'environments.<env>.safeRequests[].url': 'Glob over the full URL, for example `https://app.example.com/api/search*`.',
  'environments.<env>.safeRequests[].reason': 'Why the request is safe. Required, so the allowlist documents itself.',
  'environments.<env>.ignoredRequests':
    'Your own telemetry on a production origin, which you declare does not change what a later step shows. In production these requests are blocked and recorded, never sent, but do not stop the step that sent them. A navigation (a form submission) is never treated this way. Cloudflare Web Analytics (`/cdn-cgi/rum`) is treated this way without being listed. Has no effect in preview.',
  'environments.<env>.ignoredRequests[].method': 'HTTP method of the request.',
  'environments.<env>.ignoredRequests[].url': 'Glob over the full URL, for example `https://app.example.com/api/telemetry*`.',
  'environments.<env>.ignoredRequests[].reason': 'Why the request is telemetry. Required, so the list documents itself.',
  'environments.<env>.seedSets':
    'Names of seed data sets and test identities this environment provides. A scenario that `requires` a name missing here is reported `precondition_unavailable` for that environment.',

  routes: 'Which routes exist and which matter most.',
  'routes.discover': 'Automatic route discovery: from the source tree (`filesystem`) and/or the deployed `sitemap`.',
  'routes.framework': 'Router convention used to read routes from the source tree.',
  'routes.appDir': 'Directory of the application inside the repository.',
  'routes.include': 'Routes named explicitly.',
  'routes.include[].path': 'Route path, starting with `/`.',
  'routes.include[].name': 'Display name.',
  'routes.include[].authProfile': 'Authentication profile (a key of `authProfiles`) needed to open the route.',
  'routes.include[].viewports': 'Viewport profiles for this route. Omitted: `defaultViewports`.',
  'routes.include[].critical': 'Always visit this route, whether or not the change is known to affect it.',
  'routes.include[].performance': 'Measure this route with Lighthouse (subject to `budgets.limits.maxPerformanceRoutes`).',
  'routes.include[].interactionForInp': 'Steps performed inside a Lighthouse timespan so that INP can be measured. Without it INP is reported as not measured.',
  'routes.include[].requires': 'Seed sets the route needs (see `environments.<env>.seedSets`).',
  'routes.exclude': 'Globs over route paths, or over the source files that define routes, that are left out of the route map.',

  scenarios: 'Scripted scenarios, run in both environments.',
  'scenarios[].id': 'Unique identifier.',
  'scenarios[].name': 'Display name.',
  'scenarios[].route': 'Route the scenario starts on.',
  'scenarios[].steps': 'What to do. Evidence is captured at every `checkpoint` step and once more at the end.',
  'scenarios[].viewports': 'Viewport profiles. Omitted: `defaultViewports`.',
  'scenarios[].authProfile': 'Authentication profile (a key of `authProfiles`).',
  'scenarios[].requires': 'Seed sets the scenario needs.',
  'scenarios[].critical': "Raise the scenario's priority when the scenario limit forces a selection.",

  viewports: 'Custom viewport profiles, by name. The built-in profiles are listed below.',
  'viewports.<name>': 'One viewport profile.',
  'viewports.<name>.width': 'Width in CSS pixels.',
  'viewports.<name>.height': 'Height in CSS pixels.',
  'viewports.<name>.deviceScaleFactor':
    'Device pixel ratio. A profile named like a built-in one replaces it, for example `mobile-390` at 3 (built in: 2). See [concepts](concepts.md#device-pixel-ratio).',
  'viewports.<name>.isMobile': 'Emulate a mobile device (meta viewport, mobile layout).',
  'viewports.<name>.hasTouch': 'Emulate touch input.',
  'viewports.<name>.userAgent': "User-agent string. Omitted: the browser's own.",
  defaultViewports: 'Viewport profiles used when a route or scenario names none. Each must be built in or defined in `viewports`.',

  authProfiles: 'Authentication profiles, by name. The credentials themselves are never in this file; they are stored encrypted in the deployment.',
  'authProfiles.<name>': 'One profile.',
  'authProfiles.<name>.mode': '`authenticated`: a scripted login with stored credentials. `human_assisted`: the review pauses until a person signs in.',
  'authProfiles.<name>.environment': 'The environment the profile belongs to. It is never used in the other one.',
  'authProfiles.<name>.origins':
    "Origins the credentials and the resulting browser state may be used on, exactly. Each must be in that environment's `origins`; one a preview pattern allows is accepted (a stable branch alias such as `https://main.shop.pages.dev`). A scenario whose deployment is at any other host, such as a new `https://<hash>.shop.pages.dev` found through the pattern, is not run signed out: the review fails with `origin_not_allowed`, saying the host was matched by a pattern. Review a signed-in scenario on a stable origin.",
  'authProfiles.<name>.readOnly': 'Declares that the identity cannot change data. A production profile must set `true`.',
  'authProfiles.<name>.login': 'The scripted login. Required when `mode` is `authenticated`.',
  'authProfiles.<name>.login.path': 'Path of the sign-in page.',
  'authProfiles.<name>.login.steps': 'Steps that sign in. `{{credentials.<key>}}` in the `text` of a `type` step is replaced by the stored credential of that name.',
  'authProfiles.<name>.login.success': 'Selector that exists only when signed in.',
  'authProfiles.<name>.counterpart':
    'The profile for the other environment that plays the same role. A scenario naming either profile then signs in on both sides and is compared; without one, a signed-in scenario runs in one environment only.',
  'authProfiles.<name>.humanTimeoutMinutes': 'How long a `human_assisted` login waits for a person before the review fails with `human_auth_timeout`.',

  analysis: 'Thresholds and exclusions of the deterministic analyses.',
  'analysis.visual': 'Screenshot comparison.',
  'analysis.visual.pixelThreshold': 'Per-pixel colour distance, 0 to 1, above which a pixel counts as different.',
  'analysis.visual.ignoreRatio': 'Share of differing pixels at or below which two screenshots are treated as identical.',
  'analysis.visual.shiftPx': 'Smallest movement of an element, in CSS pixels, reported as a layout shift.',
  'analysis.visual.masks': 'Regions excluded from comparison. Every mask is listed in the report.',
  'analysis.visual.masks[].selector': 'CSS selector of the region.',
  'analysis.visual.masks[].reason': 'Why it is masked. Required.',
  'analysis.visual.dynamicDetectors': 'Detect dynamic content (dates and times, `<time>`, video, canvas, embedded frames, live regions, ad slots, carousels) and mask it automatically.',
  'analysis.visual.maxScreenshotHeight': 'Full-page screenshots are cut at this height in pixels; a cut is recorded with the evidence.',
  'analysis.readiness':
    'When a page counts as ready after a navigation and after each step, before anything is judged or captured. The signal that ended each wait is recorded with the step outcomes.',
  'analysis.readiness.mode':
    '`events` waits for a configured application signal, otherwise for network idle observed from request events. `legacy` restores the fixed quiet windows of earlier versions (400 ms after a navigation, 250 ms after a step).',
  'analysis.readiness.appSignal': 'Wait for `window.__APP_READY__ === true` instead of network idle.',
  'analysis.readiness.selector': 'Wait for this selector to be visible instead of network idle.',
  'analysis.readiness.quietMs': 'How long the network must stay idle, with no request in flight and none started, to count as idle.',
  'analysis.readiness.maxWaitMs': 'Longest wait after a navigation. A page that never becomes ready is captured afterwards, and the wait is recorded as `timeout`.',
  'analysis.performance': 'Lighthouse comparison.',
  'analysis.performance.runs': 'Measurements per environment and form factor. The medians are compared.',
  'analysis.performance.thresholds': 'Smallest change of each metric that is reported as a regression or an improvement.',
  'analysis.performance.thresholds.lcpMs': 'Largest Contentful Paint, milliseconds.',
  'analysis.performance.thresholds.fcpMs': 'First Contentful Paint, milliseconds.',
  'analysis.performance.thresholds.tbtMs': 'Total Blocking Time, milliseconds.',
  'analysis.performance.thresholds.speedIndexMs': 'Speed Index, milliseconds.',
  'analysis.performance.thresholds.inpMs': 'Interaction to Next Paint, milliseconds.',
  'analysis.performance.thresholds.cls': 'Cumulative Layout Shift, unitless.',
  'analysis.performance.thresholds.bytesRatio': 'Transfer size, as a ratio of the production value (0.05 is five percent).',
  'analysis.runtime': 'Console, page-error and network comparison.',
  'analysis.runtime.ignore': 'Runtime events that are not reported as findings. Ignored events are still counted in the report.',
  'analysis.runtime.ignore[].pattern': 'Case-insensitive fragment of the event message or URL, in which `*` matches anything; written as `/…/flags` it is a regular expression.',
  'analysis.runtime.ignore[].reason': 'Why it is ignored. Required.',
  'analysis.destructiveDenylist': 'Fragments of accessible names. A control whose name contains one is never activated in production.',

  models: 'Optional models. Without any, findings rest on deterministic analysis only. Which models to use, the plan defaults and complete provider examples: [Choosing models](models.md).',
  'models.<role>':
    "One model role: `visual` describes visual differences from screenshots; `reasoning` infers intent and proposes classifications; `linker` proposes links from differences still unlinked after the deterministic steps to intent items, each with a verbatim quote that code verifies before the link counts (call site `intent_link`, at most one call per scenario, reserved against `budgets.perReviewUsd`). When `linker` is not configured: on a deployment with a plan (`YOMORAI_PLAN`), it is `@cf/google/gemma-4-26b-a4b-it` on Workers AI, also when `visual` or `reasoning` is configured; without a plan (local reviews), it is the `reasoning` model with its fallback, called with the linker's own profile and priced like any other model.",
  'models.<role>.provider': 'Which adapter talks to the model.',
  'models.<role>.model': "The provider's model identifier. There is no default: `yomorai doctor` checks that it exists.",
  'models.<role>.endpoint':
    "Base URL of the API. Required for `openai-compatible`; optional for the others. Must use `https` (plain `http` only to `localhost` or `127.0.0.1`) and carry no credentials; with `CLOUDFLARE_API_TOKEN` as the key, only `api.cloudflare.com` or `gateway.ai.cloudflare.com`. On a deployment the key goes only to its provider's default or an endpoint listed in the Worker variable `MODEL_ENDPOINTS`; the Cloudflare token only to the deployment's own account and `models.gateway.id`; `DEEPSEEK_API_KEY` only to `api.deepseek.com` (MODEL-019).",
  'models.<role>.apiKeySecret':
    'Name of the secret (or environment variable) that holds the API key. Never the key itself. Defaults by provider: `DEEPSEEK_API_KEY`, `CLOUDFLARE_API_TOKEN`, `MODEL_API_KEY`. May not name a deployment secret that is not a model key (`GITHUB_*`, `SESSION_SECRET`, `YOMORAI_*`, `SETUP_TOKEN`, `SELFTEST_TOKEN`, `LANGFUSE_*`, `OTEL_*`, `PERF_RUNNER_*`): a configuration that does is refused. On a deployment only the defaults and the names in the Worker variable `MODEL_KEY_NAMES` resolve (MODEL-019).',
  'models.<role>.maxOutputTokens': "Upper limit of generated tokens per call of this role; a call profile's limit (`models.profiles`) takes precedence.",
  'models.<role>.fallback':
    "A model used only after this role's model is unavailable through all its attempts. Every finding, intent record and model I/O record it produces names it. For `linker`, a call neither model can answer is an evidence gap.",
  'models.<role>.fallback.provider': 'Which adapter talks to the fallback model.',
  'models.<role>.fallback.model': "The fallback model's identifier. It needs a price (`budgets.prices`) like any other.",
  'models.<role>.fallback.endpoint': "Base URL of the fallback model's API. Same rules as `models.<role>.endpoint`.",
  'models.<role>.fallback.apiKeySecret': "Name of the secret holding the fallback model's API key. Same rules as `models.<role>.apiKeySecret`.",
  'models.judge': "The evaluation judge. Its model family must differ from the reasoning model's; when it shares the visual model's family its scores on visual descriptions are advisory.",
  'models.judge.provider': 'Which adapter talks to the judge.',
  'models.judge.model': "The judge's model identifier.",
  'models.judge.endpoint': "Base URL of the judge's API. Same rules as `models.<role>.endpoint`.",
  'models.judge.apiKeySecret': "Name of the secret holding the judge's API key. Same rules as `models.<role>.apiKeySecret`.",
  'models.profiles':
    'How each call site calls its model: `intent`, `visual`, `classify`, `draft`, `judge`, `repair` (retries after invalid output), `fallback` and `intent_link` (the linker; default output limit 512 tokens). Anything left out uses the defaults, which favour speed.',
  'models.profiles.<name>': 'The settings of one call site.',
  'models.profiles.<name>.effort':
    'Reasoning effort as the model documents it, e.g. `low` for `@cf/qwen/qwen3.8-27b` or `none` for `@cf/google/gemma-4-26b-a4b-it`; `none` for a model without reasoning control. A value the model does not document is a configuration error. Default: the lowest documented effort.',
  'models.profiles.<name>.maxOutputTokens':
    'Output limit of the call. Default: about 1.5 times the measured 95th percentile for the call site. A reply cut off by it is repaired once with double the limit.',
  'models.profiles.<name>.temperature':
    "Sampling temperature. Default: the model's recommended temperature where Yomorai's model catalogue records one (`@cf/mistralai/mistral-small-3.1-24b-instruct`: 0.15), else 0. Sampling changes only the model's proposals and descriptions; the rules decide every classification.",
  'models.profiles.<name>.topP': "Nucleus sampling, sent as `top_p`. Default: the model's recommendation where the catalogue records one, else not sent.",
  'models.profiles.<name>.topK':
    "Sent as `top_k`. Accepted only for a model the catalogue records as accepting it (the Workers AI defaults; Mistral Small 3.1 takes 1 to 50); for any other model it is a configuration error. Default: the model's recommendation where the catalogue records one, else not sent.",
  'models.profiles.<name>.timeoutMs':
    'Timeout of one call in milliseconds, retries and rate-limit waits included; default 90 s for intent and drafting, 60 s for the linker, 120 s otherwise. A call site whose `timeoutMs` × (1 + retries), plus the same for `fallback`, exceeds 10 minutes is refused.',
  'models.profiles.<name>.retries': 'Attempts after the first for invalid output or an unavailable provider, all within `timeoutMs` × (1 + retries). Default: `models.maxRetries`.',
  'models.profiles.<name>.structuredOutput':
    '`json_schema` sends the reply schema, `json_object` asks for JSON, `none` for neither. Default: `json_schema` where the model documents it. Replies are always validated.',
  'models.redaction': 'What is filled in an image before any vision call, besides `analysis.visual.masks`: an image whose sensitive regions cannot be determined is not sent (`image_not_redactable`).',
  'models.redaction.selectors': 'Elements whose pixels are never sent to a model.',
  'models.redaction.patterns': 'Further sensitive patterns (regular expressions) for page text; matching elements are filled like secrets.',
  'models.gateway': 'Route Workers AI requests through this Cloudflare AI Gateway and cache identical requests. Requests under retention `none` skip the cache; a cached answer is recorded as cached.',
  'models.gateway.id': "The gateway's id.",
  'models.gateway.cacheTtlSeconds': "How long an identical request is answered from the cache, in seconds (the gateway's minimum is 60).",
  'models.retention': 'What is kept of each model call: prompts and responses (`full`), only model, token counts and outcome (`metadata_only`), or nothing (`none`).',
  'models.maxRetries':
    'How often a model call is repeated after output that fails validation or an unavailable provider. After that the output is discarded and the review continues without it. Counts toward the 10-minute bound on a call (`models.profiles.<name>.timeoutMs`).',
  'models.maxConcurrentCalls':
    'Independent model calls of one role (classification batches) in flight at once. Results are the same as one after another; each call is reserved and recorded on its own.',

  report: 'How findings become a check conclusion.',
  'report.failOn': 'A confirmed regression or unintended change at or above this severity fails the check.',
  'report.minCompletenessForHigh': 'Evidence completeness below which a `high` or `critical` severity is lowered to `medium`.',
  'report.minConfidenceForHigh': 'Confidence below which a `high` or `critical` severity is lowered to `medium`.',
  'report.costFooter':
    "Add one line with the review's estimated cost (by category, at the dated price table, with the statement that the provider's billing is authoritative) to the pull-request comment.",
  'report.commentImages':
    'Show production and preview crops of each visual finding in the pull-request comment, with masked regions kept masked. The deployment serves each crop at a URL that grants that one image and expires with the evidence. `false`: links only.',

  retention: 'How long stored data is kept, in days.',
  'retention.screenshotsDays': 'Screenshots and diff images.',
  'retention.domDays': 'DOM and accessibility snapshots, focus order, audit results, step outcomes, runtime events and resource timings.',
  'retention.performanceDays': 'Performance measurements.',
  'retention.modelIoDays': 'Stored model input and output.',
  'retention.auditDays': 'Minimum retention of audit records; values below 90 are rejected. This release never deletes audit records, so the value is validated but has no further effect.',

  budgets: 'Spending limits. Each metered operation reserves its estimated maximum cost against all three before it starts.',
  'budgets.perReviewUsd': 'Limit for one review.',
  'budgets.perRepositoryMonthlyUsd': 'Limit for one repository per calendar month (UTC).',
  'budgets.perInstallationMonthlyUsd': 'Limit for the whole GitHub App installation per calendar month (UTC).',
  'budgets.limits': 'Hard limits on the size of one review.',
  'budgets.limits.maxScenarios': 'Scenarios per review. Scenarios beyond it are left out by priority and the review is reported as partial.',
  'budgets.limits.maxViewports': 'Viewport profiles per route or scenario; further profiles in a list are not used.',
  'budgets.limits.maxPerformanceRoutes': 'Routes measured with Lighthouse: the first ones in `routes.include` with `performance: true`. `0` turns performance measurement off.',
  'budgets.limits.maxDurationMinutes': 'A review still running after this time is cancelled with `duration_limit`.',
  'budgets.limits.maxDerivedPerRoute':
    'Scenarios derived from controls discovered on a page, per route and viewport, taken in turn from forms, controls, selects and links. The rest is listed as not run with reason `per_route_limit`.',
  'budgets.limits.deriveOn':
    'Where interaction scenarios derived from a page (forms, dialogs, filters, links) run. `all_routes` (default): on every planned route. `changed_routes` (opt-in, faster): only on routes with a changed file in their import graph, and on every route when a change is global (global CSS, design tokens, configuration, manifests, lockfiles, build configuration, routing, shared state, the application shell) or cannot be placed. The other routes still get their load scenario; the interaction scenarios not run are listed as `route_not_changed` with the reason, and the report says which routes were limited. See [concepts](concepts.md#interaction-scenarios-and-changed-routes).',
  'budgets.limits.maxConcurrentExecutions':
    'Browser executions of one review in flight at once, each in its own context. Unset, the host decides: 4 locally, 2 on CI runners. 1 runs them one after another.',
  'budgets.prices':
    "Prices that replace the built-in, dated price table's entries they name (in micro-dollars, rounded up per entry). A model with no price is never called (`unpriced_operation`). Omitted: the built-in table and its date are used.",
  'budgets.prices.date': 'Date the prices were checked (`YYYY-MM-DD`). Shown with every cost.',
  'budgets.prices.browserHourUsd': 'Price of one browser hour.',
  'budgets.prices.perfRunnerHourUsd': 'Price of one hour of the performance runner.',
  'budgets.prices.storageGbMonthUsd': 'Price of one gigabyte of evidence storage per month.',
  'budgets.prices.models': 'Model prices, by model identifier.',
  'budgets.prices.models.<model>': 'Prices of one model.',
  'budgets.prices.models.<model>.inputPerMTok': 'US dollars per million input tokens.',
  'budgets.prices.models.<model>.outputPerMTok': 'US dollars per million output tokens.',

  cache: 'Reuse of production captures across reviews (the production-baseline cache).',
  'cache.productionTtlMinutes':
    'Minutes a production capture may be reused by a later review, on an exact key match while production still reports the same commit through `readiness.buildIdPath`. `0` turns reuse off.',
};

/** What each scenario step does. Keyed by `action`. */
export const STEP_DESCRIPTIONS: Record<string, string> = {
  navigate: 'Open a path of the environment under review.',
  waitFor: 'Wait for an element to be `visible` or `hidden`, or, without a target, for the page to be `ready`.',
  scroll: 'Scroll to the `top` or `bottom` of the page, or to an element.',
  click: 'Click an element.',
  hover: 'Move the pointer over an element.',
  type: 'Type text into a field. `clear` empties it first.',
  select: 'Choose an option of a select control by value.',
  check: 'Set a checkbox or radio button.',
  press: 'Press a key, optionally with an element focused.',
  submit: 'Submit the form the element belongs to.',
  assert: 'Check an expectation; a failed assertion is recorded as a step outcome.',
  checkpoint: 'Capture evidence here under the given name.',
};

const MAP_PLACEHOLDER: Record<string, string> = { viewports: 'name', authProfiles: 'name', 'budgets.prices.models': 'model' };

const jsonSchema = (schema: z.ZodType): Node => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Node & { $schema?: string };
  return rest;
};
const same = (a: Node, b: Node): boolean => JSON.stringify(stripDefault(a)) === JSON.stringify(stripDefault(b));
const stripDefault = (n: Node): Node => {
  const { default: _default, ...rest } = n;
  return rest;
};
const code = (text: string): string => '`' + text + '`';
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

const ID_PATTERN = '^[A-Za-z0-9_.:-]+$';
const STEP = jsonSchema(ScenarioStep);
const TARGET = jsonSchema(Target);

function range(n: Node): string {
  const lo = n.minimum ?? (n.exclusiveMinimum !== undefined ? '> ' + n.exclusiveMinimum : undefined);
  // zod reports the safe-integer bound for an integer without a maximum; that is not a limit worth printing.
  const hi = n.maximum !== undefined && n.maximum < Number.MAX_SAFE_INTEGER ? n.maximum : undefined;
  if (lo !== undefined && hi !== undefined) return ' ' + lo + '–' + hi;
  if (lo !== undefined) return typeof lo === 'string' ? ' ' + lo : ' ≥ ' + lo;
  if (hi !== undefined) return ' ≤ ' + hi;
  return '';
}

/** A short, human-readable type for a schema node. */
export function typeOf(n: Node): string {
  if (same(n, STEP)) return '[step](#scenario-steps)';
  if (same(n, TARGET)) return '[target](#targets)';
  if (n.const !== undefined) return code(JSON.stringify(n.const));
  if (n.enum) return n.enum.map((v) => code(JSON.stringify(v))).join(' | ');
  const variants = n.oneOf ?? n.anyOf;
  if (variants) return variants.every((v) => v.type === 'object') ? 'object' : variants.map(typeOf).join(' | ');
  switch (n.type) {
    case 'array': {
      const item = n.items ? typeOf(n.items) : 'any';
      return (item.includes(' ') && !item.startsWith('[') ? '(' + item + ')' : item) + '[]' + (n.minItems ? ', at least ' + n.minItems : '');
    }
    case 'object':
      return n.properties ? 'object' : n.additionalProperties && typeof n.additionalProperties === 'object' ? 'map' : 'object';
    case 'integer':
    case 'number':
      return n.type + range(n);
    case 'string':
      if (n.format === 'uri') return 'URL';
      if (n.pattern === '^\\/.*') return 'path';
      if (n.pattern === ID_PATTERN) return 'id';
      if (n.pattern === '^\\d{4}-\\d{2}-\\d{2}$') return 'date';
      if (n.pattern) return 'string matching ' + code(n.pattern);
      return 'string';
    default:
      return n.type ?? 'any';
  }
}

function walk(node: Node, key: string, required: boolean, when: string | null, rows: Row[]): void {
  rows.push({ key, type: typeOf(node), required, default: node.default, hasDefault: node.default !== undefined, when });
  if (same(node, STEP) || same(node, TARGET)) return;
  if (node.type === 'array' && node.items) {
    if (same(node.items, STEP) || same(node.items, TARGET)) return;
    descend(node.items, key + '[]', when, rows);
    return;
  }
  descend(node, key, when, rows);
}

function descend(node: Node, key: string, when: string | null, rows: Row[]): void {
  const variants = node.oneOf ?? node.anyOf;
  if (variants && variants.every((v) => v.type === 'object' && v.properties)) {
    // A discriminated union: one row for the discriminator, then each variant's own keys.
    const tag = Object.keys(variants[0]!.properties!).find((p) => variants.every((v) => v.properties![p]?.const !== undefined));
    if (!tag) throw new Error('union at ' + key + ' has no discriminator');
    rows.push({ key: key + '.' + tag, type: variants.map((v) => code(JSON.stringify(v.properties![tag]!.const))).join(' | '), required: true, default: undefined, hasDefault: false, when });
    for (const v of variants) {
      const value = String(v.properties![tag]!.const);
      for (const [name, child] of Object.entries(v.properties!)) {
        if (name !== tag) walk(child, key + '.' + name, (v.required ?? []).includes(name), tag + ': ' + value, rows);
      }
    }
    return;
  }
  if (node.type !== 'object') return;
  if (node.properties) {
    for (const [name, child] of Object.entries(node.properties)) walk(child, key ? key + '.' + name : name, (node.required ?? []).includes(name), when, rows);
  } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
    const entry = key + '.<' + (MAP_PLACEHOLDER[key] ?? 'name') + '>';
    walk(node.additionalProperties, entry, false, when, rows);
  }
}

/** Every key of the configuration file, in schema order. */
export function referenceRows(): Row[] {
  const root = jsonSchema(RepoConfig);
  const rows: Row[] = [];
  for (const [name, child] of Object.entries(root.properties ?? {})) {
    const required = (root.required ?? []).includes(name);
    if (name === 'environments') {
      const { production, preview } = child.properties as { production: Node; preview: Node };
      if (!same(production, preview)) throw new Error('production and preview no longer share one schema; document them separately');
      rows.push({ key: name, type: 'object', required, default: undefined, hasDefault: false, when: null });
      walk(production, 'environments.<env>', true, null, rows);
    } else if (name === 'models') {
      const { visual, reasoning, linker, ...rest } = child.properties as Record<string, Node>;
      if (!visual || !reasoning || !linker || !same(visual, reasoning) || !same(visual, linker))
        throw new Error('the visual, reasoning and linker roles no longer share one schema; document them separately');
      rows.push({ key: name, type: 'object', required, default: undefined, hasDefault: false, when: null });
      walk(visual, 'models.<role>', false, null, rows);
      for (const [k, v] of Object.entries(rest)) walk(v, 'models.' + k, (child.required ?? []).includes(k), null, rows);
    } else walk(child, name, required, null, rows);
  }
  return rows;
}

function defaultCell(row: Row): string {
  if (!row.hasDefault) return row.required ? 'required' : '';
  // A section's default is the defaults of its keys, which the following rows show.
  if (row.type === 'object' && row.default !== null && typeof row.default === 'object' && !Array.isArray(row.default) && Object.keys(row.default).length > 0) return '';
  return code(JSON.stringify(row.default).replace(/","/g, '", "'));
}

function stepRows(): string[] {
  const out = ['| `action` | Other keys | What it does |', '|---|---|---|'];
  for (const variant of STEP.oneOf ?? []) {
    const action = String(variant.properties!.action!.const);
    const what = STEP_DESCRIPTIONS[action];
    if (!what) throw new Error('scenario step "' + action + '" has no description');
    const keys = Object.entries(variant.properties!)
      .filter(([name]) => name !== 'action')
      .map(([name, child]) => {
        const optional = !(variant.required ?? []).includes(name);
        const dflt = child.default !== undefined ? ', default ' + code(JSON.stringify(child.default)) : '';
        if (name === 'expect')
          return (
            code('expect') +
            ': ' +
            (child.oneOf ?? [])
              .map(
                (e) =>
                  '`{ ' +
                  Object.entries(e.properties!)
                    .map(([k, v]) => k + ': ' + (v.const !== undefined ? JSON.stringify(v.const) : same(v, TARGET) ? 'target' : v.type))
                    .join(', ') +
                  ' }`',
              )
              .join(' or ')
          );
        return code(name) + (optional ? '?' : '') + ': ' + typeOf(child) + dflt;
      });
    out.push('| ' + code(action) + ' | ' + cell(keys.join('; ')) + ' | ' + cell(what) + ' |');
  }
  const documented = new Set((STEP.oneOf ?? []).map((v) => String(v.properties!.action!.const)));
  for (const action of Object.keys(STEP_DESCRIPTIONS)) if (!documented.has(action)) throw new Error('description for unknown scenario step "' + action + '"');
  return out;
}

function targetRows(): string[] {
  const out = ['| Form | Finds the element by |', '|---|---|'];
  const by: Record<string, string> = {
    role: 'ARIA role, optionally with its accessible `name` (`exact: true` for an exact match)',
    label: 'the text of its label',
    testId: 'its `data-testid` attribute',
    placeholder: 'its placeholder text',
    text: 'its visible text',
    css: 'a CSS selector; the least stable form, use it last',
  };
  for (const variant of TARGET.anyOf ?? []) {
    const first = (variant.required ?? [])[0]!;
    if (!by[first]) throw new Error('target form "' + first + '" has no description');
    const shape = Object.entries(variant.properties!)
      .map(([k, v]) => k + ((variant.required ?? []).includes(k) ? '' : '?') + ': ' + v.type)
      .join(', ');
    out.push('| `{ ' + shape + ' }` | ' + by[first] + ' |');
  }
  return out;
}

/** The generated block, without its markers. */
export function renderReference(): string {
  const rows = referenceRows();
  const keys = new Set(rows.map((r) => r.key));
  const missing = [...keys].filter((k) => !DESCRIPTIONS[k]);
  const stale = Object.keys(DESCRIPTIONS).filter((k) => !keys.has(k));
  if (missing.length || stale.length) {
    throw new Error(
      'docs/scripts/generate-config-reference.ts is out of step with the schema.' +
        (missing.length ? '\n  keys without a description: ' + missing.join(', ') : '') +
        (stale.length ? '\n  descriptions for keys that no longer exist: ' + stale.join(', ') : ''),
    );
  }

  const L: string[] = [];
  L.push('_Generated from `packages/schemas/src/config.ts`. Do not edit this block by hand; run `tsx docs/scripts/generate-config-reference.ts`._', '');
  L.push(
    'Notation: `[]` is an item of a list, `<name>` an entry of a map, `<env>` is `production` or `preview`, `<role>` is `visual`, `reasoning` or `linker`. A key marked **required** has no default; every other key may be left out. Unknown top-level keys are rejected.',
    '',
  );
  L.push('Types: `path` is a string starting with `/`; `id` is 1 to 64 characters from `A-Z a-z 0-9 _ . : -`; `date` is `YYYY-MM-DD`; `URL` is an absolute URL.', '');

  let section = '';
  for (const row of rows) {
    const top = row.key.split(/[.[]/)[0]!;
    if (top !== section) {
      if (section) L.push('');
      section = top;
      L.push('### `' + top + '`', '', '| Key | Type | Default | Description |', '|---|---|---|---|');
    }
    const when = row.when ? ' Only with `' + row.when + '`.' : '';
    L.push('| ' + code(row.key) + ' | ' + cell(row.type) + ' | ' + cell(defaultCell(row)) + ' | ' + cell(DESCRIPTIONS[row.key]! + when) + ' |');
  }

  L.push('', '### Scenario steps', '', 'Used by `scenarios[].steps`, `authProfiles.<name>.login.steps` and `routes.include[].interactionForInp`. Unknown keys in a step are rejected.', '');
  L.push(...stepRows());
  L.push('', '### Targets', '', 'How a step finds its element. Exactly one form per target.', '');
  L.push(...targetRows());
  L.push('', '### Built-in viewport profiles', '', '| Name | Width | Height | Scale | Mobile | Touch |', '|---|---|---|---|---|---|');
  for (const [name, v] of Object.entries(BUILTIN_VIEWPORTS))
    L.push('| ' + code(name) + ' | ' + v.width + ' | ' + v.height + ' | ' + v.deviceScaleFactor + ' | ' + (v.isMobile ? 'yes' : 'no') + ' | ' + (v.hasTouch ? 'yes' : 'no') + ' |');
  return L.join('\n');
}

/** Replace the generated block of a document. */
export function withReference(document: string, block: string = renderReference()): string {
  const begin = document.indexOf(BEGIN);
  const end = document.indexOf(END);
  if (begin < 0 || end < begin) throw new Error('docs/configuration.md has no generated block (missing BEGIN/END markers)');
  return document.slice(0, begin) + BEGIN + '\n\n' + block + '\n\n' + document.slice(end);
}

/** True when the committed reference matches the schema. */
export function referenceIsCurrent(document: string = readFileSync(REFERENCE_FILE, 'utf8')): boolean {
  return withReference(document) === document;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const document = readFileSync(REFERENCE_FILE, 'utf8');
  const next = withReference(document);
  if (process.argv.includes('--check')) {
    if (next !== document) {
      process.stderr.write('docs/configuration.md is stale: run `tsx docs/scripts/generate-config-reference.ts` and commit the result.\n');
      process.exit(1);
    }
    process.stdout.write('docs/configuration.md is up to date with the configuration schema.\n');
  } else if (next === document) {
    process.stdout.write('docs/configuration.md is already up to date.\n');
  } else {
    writeFileSync(REFERENCE_FILE, next);
    process.stdout.write('Wrote docs/configuration.md.\n');
  }
}
