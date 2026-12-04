import {
  defaultSamplingFor,
  DOCUMENTED_MODELS,
  effortsFor,
  modelFamily,
  modelProfileIssues,
  structuredModesFor,
  type CallProfileRecord,
  type CallSite,
  type ModelRole,
  type RepoConfig,
} from '@yomorai/schemas';

/**
 * Per-call model profiles (MODEL-014) and the default Workers AI models per plan (MODEL-015).
 *
 * Defaults favour speed: the lowest reasoning effort the model documents, the model's recommended sampling
 * (MODEL-017; temperature 0 where the catalogue records none), and output limits of about 1.5 × the 95th
 * percentile of measured outputs per call site, rounded up to 64 tokens.
 */

/**
 * Output tokens measured per call site (MODEL-014) and the limits set from them: 1.5 × p95, rounded up to a
 * multiple of 64. Measured on 2026-12-01 with the paid-plan defaults on Workers AI, in reviews of the sample
 * application's `visual-regression` variant run by the deployment's operator self-test (`POST
 * /healthz/review`; 3 routes × 2 viewports and 1 route), 95th percentiles: intent `glm-5.3` at effort
 * `low`, 11 replies, 773 tokens; classification `glm-5.3` at `low`, 41 replies, 2,753; vision `qwen3.8-27b`
 * at `low`, 11 replies, 2,495. Workers AI reported no reasoning tokens separately for these models,
 * so the counts include any reasoning. The earlier limits, sized from the golden variants' recorded fixture
 * replies (intent 256, classification 1,088), cut off every live intent reply. A reply cut off by a limit
 * is repaired once with double the limit (MODEL-009). Drafting and judging are not measured yet and keep
 * a conservative limit. The intent linker (CLASS-020) is not measured yet: its reply is a short list of
 * links with quotes, so it keeps a small limit.
 *
 * Vision was measured again on 2026-12-04 with its new default, `mistral-small-3.1-24b-instruct` (MODEL-015):
 * 10 visual differences from 4 live reviews, one observation per call as the engine sends them, 5 runs each,
 * through the engine's own request building and Workers AI adapter: 50 replies, 95th percentile 205 output
 * tokens (maximum 205, mean 141), so 1.5 × 205 = 308, rounded up to 320. The model does not reason, so the count
 * is the answer alone. A describer that reasons (a configured `qwen3.8-27b`, say) writes far more: it keeps the
 * limit measured on 2026-12-01 (`REASONING_VISUAL_OUTPUT_TOKENS`).
 */
export const MEASURED_OUTPUT_TOKENS: Record<CallSite, { p95: number | null; limit: number }> = {
  intent: { p95: 773, limit: 1216 },
  classify: { p95: 2753, limit: 4160 },
  // A repair is a second answer to an intent or classification request: the larger of the two.
  repair: { p95: 2753, limit: 4160 },
  fallback: { p95: 2753, limit: 4160 },
  visual: { p95: 205, limit: 320 },
  draft: { p95: null, limit: 2000 },
  judge: { p95: null, limit: 1024 },
  intent_link: { p95: null, limit: 512 },
};

/**
 * The vision limit for a describer that reasons: `qwen3.8-27b` at effort `low`, 11 replies on 2026-12-01, 95th
 * percentile 2,495 output tokens, reasoning included (see above). Used when the model documents a reasoning control
 * and the effort is not `none`, or when the catalogue does not know the model.
 */
export const REASONING_VISUAL_OUTPUT_TOKENS = { p95: 2495, limit: 3776 } as const;

/**
 * MODEL-014: limits measured per model where a model's outputs at a call site differ from the model the call site's
 * limit was measured on. Each limit is 1.5 × p95 rounded up to 64; repair and fallback take the larger of the model's
 * intent and classification limits, as above.
 *
 * `@cf/qwen/qwen3.8-27b` (the Free plan's reasoning model), measured live on 2026-12-04 over Workers AI REST with the
 * request the engine builds (the compilable `json_schema` reply schema, effort `low`, temperature 0) and an output
 * limit of 16,384 so that no reply was cut off; every reply finished (`stop`) with answer text. Workers AI counts the
 * reasoning, returned apart in `message.reasoning`, in `completion_tokens` and reports no reasoning tokens separately.
 * - intent: the replay set's 8 captured intent requests × 4 runs, 32 replies: median 1,222, mean 1,300, 95th
 *   percentile 2,335, maximum 2,859 output tokens; 1.5 × 2,335 = 3,503 → 3,520. 16 of the 32 were longer than the
 *   default intent limit (1,216, measured on `glm-5.3`): about half of qwen's intent replies were cut off or, when the
 *   reasoning alone used the limit, came back without text (see the Workers AI adapter).
 * - classification: the replay set's 5 classification calls through `runReplay` (proposals and the gate) × 3 runs,
 *   15 replies (one call timed out, 3046, and its retry is counted): median 2,592, mean 2,457, 95th percentile and
 *   maximum 3,758 output tokens; 1.5 × 3,758 = 5,637 → 5,696. Within the default (4,160, measured on `glm-5.3`, p95
 *   2,753), but with 11% headroom instead of the 50% the rule leaves. Every reply that came back was schema-valid.
 */
export const MEASURED_OUTPUT_TOKENS_BY_MODEL: Readonly<Record<string, Partial<Record<CallSite, { p95: number; limit: number }>>>> = {
  '@cf/qwen/qwen3.8-27b': {
    intent: { p95: 2335, limit: 3520 },
    classify: { p95: 3758, limit: 5696 },
    repair: { p95: 3758, limit: 5696 },
    fallback: { p95: 3758, limit: 5696 },
  },
};

/** The measured output limit of a call site for a model at an effort (MODEL-014). */
export function measuredLimit(site: CallSite, model: string, effort: string): number {
  const own = MEASURED_OUTPUT_TOKENS_BY_MODEL[model]?.[site];
  if (own) return own.limit;
  if (site !== 'visual') return MEASURED_OUTPUT_TOKENS[site].limit;
  const documented = DOCUMENTED_MODELS[model];
  // A model the catalogue does not know may reason: it gets the larger limit.
  const reasons = documented ? documented.reasoning !== null && effort !== 'none' : true;
  return reasons ? REASONING_VISUAL_OUTPUT_TOKENS.limit : MEASURED_OUTPUT_TOKENS.visual.limit;
}

/** Generous per-call timeouts: a call that hangs is cut off, a slow one is not. */
const TIMEOUT_MS: Record<CallSite, number> = { intent: 90_000, visual: 120_000, classify: 120_000, draft: 90_000, judge: 120_000, repair: 120_000, fallback: 120_000, intent_link: 60_000 };

/** The role whose model a call site uses. */
export function roleFor(site: CallSite): 'visual' | 'reasoning' | 'judge' | 'linker' {
  return site === 'visual' ? 'visual' : site === 'judge' ? 'judge' : site === 'intent_link' ? 'linker' : 'reasoning';
}

/** The resolved profile of a call site for a model (MODEL-014). */
export function resolveProfile(models: RepoConfig['models'], site: CallSite, model: string, role?: Pick<ModelRole, 'maxOutputTokens'> | null): CallProfileRecord {
  const own = models.profiles[site] ?? {};
  const efforts = effortsFor(model);
  const modes = structuredModesFor(model);
  const sampling = defaultSamplingFor(model);
  const effort = own.effort ?? efforts[0]!;
  return {
    callSite: site,
    effort,
    maxOutputTokens: own.maxOutputTokens ?? role?.maxOutputTokens ?? measuredLimit(site, model, effort),
    // MODEL-017: each sampling field from the profile, else the model's recommendation; temperature else 0.
    temperature: own.temperature ?? sampling.temperature,
    ...((own.topP ?? sampling.topP) === undefined ? {} : { topP: (own.topP ?? sampling.topP)! }),
    ...((own.topK ?? sampling.topK) === undefined ? {} : { topK: (own.topK ?? sampling.topK)! }),
    structuredOutput: own.structuredOutput ?? (modes.includes('json_schema') ? 'json_schema' : 'json_object'),
    timeoutMs: own.timeoutMs ?? TIMEOUT_MS[site],
    retries: own.retries ?? models.maxRetries,
  };
}

/* ------------------------------------------------------------ plan defaults */

export type AccountPlan = 'free' | 'paid';

const role = (model: string): ModelRole => ({ provider: 'workers-ai', model });

/**
 * MODEL-015: the Workers AI models used when a repository configures none. To be confirmed or replaced by
 * the bake-off (VERIFY-015); `confirmedBy` names the bake-off report that confirmed them, null until then.
 */
export const PLAN_DEFAULTS: Record<AccountPlan, { visual: ModelRole; reasoning: ModelRole; linker: ModelRole; judge: { provider: 'workers-ai'; model: string }; confirmedBy: string | null }> = {
  free: {
    // The same describer on both plans: on the Workers AI free tier, 3.5 s per call at the median against 14.9 s for
    // qwen3.8-27b (openspec/changes/model-defaults-sampling/design.md).
    visual: role('@cf/mistralai/mistral-small-3.1-24b-instruct'),
    reasoning: role('@cf/qwen/qwen3.8-27b'),
    // CLASS-020: a fast, cheap model ($0.10 / $0.30 per million tokens, about $0.0004 a call); it only proposes.
    linker: role('@cf/google/gemma-4-26b-a4b-it'),
    // Of neither the classifier's family (qwen) nor the describer's (mistral), so none of its scores is advisory (VERIFY-012).
    judge: { provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' },
    confirmedBy: null,
  },
  paid: {
    visual: role('@cf/mistralai/mistral-small-3.1-24b-instruct'),
    reasoning: role('@cf/zai-org/glm-5.3'),
    linker: role('@cf/google/gemma-4-26b-a4b-it'),
    judge: { provider: 'workers-ai', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' },
    confirmedBy: null,
  },
};

/**
 * CLASS-020: the intent linker, resolved on its own: the configured `models.linker`; else the plan's default
 * when a plan applies (also when the repository configured its own visual or reasoning model), with the
 * reasoning model in use as its fallback; else the
 * reasoning model, with its fallback. The reasoning model's output limit is not carried over: a linker call
 * keeps its own (`intent_link`).
 */
export function linkerFor(models: Pick<RepoConfig['models'], 'linker' | 'reasoning'>, plan: AccountPlan | null): ModelRole | undefined {
  if (models.linker) return models.linker;
  if (plan) {
    // MODEL-011, CLASS-020: when the plan's linker cannot answer (refused or unavailable through its attempts),
    // the reasoning model in use answers instead, so one model's refusal does not leave a difference unlinked.
    const linker = PLAN_DEFAULTS[plan].linker;
    const reasoning = models.reasoning ?? PLAN_DEFAULTS[plan].reasoning;
    const { maxOutputTokens: _limit, fallback: _own, ...ref } = reasoning;
    return ref.model === linker.model && ref.provider === linker.provider ? linker : { ...linker, fallback: ref };
  }
  if (!models.reasoning) return undefined;
  const { maxOutputTokens: _ownLimit, ...reasoning } = models.reasoning;
  return reasoning;
}

/**
 * The configuration's models, or the plan's defaults where the repository configured none (MODEL-015); the
 * linker resolved independently (CLASS-020). Without a plan (local reviews) only the linker is filled in.
 */
export function withPlanDefaults(models: RepoConfig['models'], plan: AccountPlan | null): RepoConfig['models'] {
  const d = plan && !models.visual && !models.reasoning ? PLAN_DEFAULTS[plan] : null;
  const base = d ? { ...models, visual: d.visual, reasoning: d.reasoning, judge: models.judge ?? d.judge } : models;
  const linker = linkerFor(base, plan);
  if (!d && linker === models.linker) return models;
  return { ...base, ...(linker ? { linker } : {}) };
}

/**
 * MODEL-014, MODEL-015: the issues of a configuration's call profiles against the models a deployment with this plan
 * would call, plan defaults included. Configuration validation knows no plan, so it checks a profile only against a
 * model the configuration names; on a deployment with a plan, a profile for a call site whose model comes from the
 * plan (an effort `high` for the Free plan's `qwen3.8-27b`, a `topK` for a model that takes none) would otherwise
 * be refused only when the review calls it. Issues the configuration has on its own are not repeated. Paths are
 * dotted, as `ConfigIssue` paths are.
 */
export function planProfileIssues(models: RepoConfig['models'], plan: AccountPlan | null): { path: string; message: string }[] {
  if (!plan) return [];
  const key = (i: { path: (string | number)[]; message: string }) => i.path.join('.') + '\u0000' + i.message;
  const own = new Set(modelProfileIssues(models).map(key));
  return modelProfileIssues(withPlanDefaults(models, plan))
    .filter((i) => !own.has(key(i)))
    .map((i) => ({ path: i.path.join('.'), message: i.message + ' (the ' + plan + ' plan\u2019s default model for this call site)' }));
}

/** Facts the defaults rely on, for `doctor` and the documentation. */
export function documentedFacts(model: string) {
  const d = DOCUMENTED_MODELS[model];
  return d
    ? {
        family: d.family,
        imageInput: d.imageInput,
        structuredOutput: d.structuredOutput,
        reasoning: d.reasoning,
        paidOnly: d.paidOnly,
        source: d.source,
        verifiedOn: d.verifiedOn,
        sampling: d.sampling ?? null,
        price: d.price ?? null,
      }
    : { family: modelFamily(model), imageInput: null, structuredOutput: structuredModesFor(model), reasoning: null, paidOnly: false, source: null, verifiedOn: null, sampling: null, price: null };
}
