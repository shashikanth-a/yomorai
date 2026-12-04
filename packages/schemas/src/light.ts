import * as z from 'zod/mini';

/**
 * Schemas small clients read responses with, written with `zod/mini` so a bundle that imports only these
 * (`@yomorai/schemas/light`, the dashboard) stays small. They are the single definition: the full
 * schemas re-export them and build on them.
 */

/** An ISO-8601 UTC timestamp, as every record stores one. */
export const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const ISO_TIME_MESSAGE = 'expected an ISO-8601 UTC timestamp';
/** The characters of a stored identifier, at most 64 of them. */
export const ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

const IsoTime = z.string().check(z.regex(ISO_TIME_PATTERN, ISO_TIME_MESSAGE));
const Id = z.string().check(z.minLength(1), z.maxLength(64), z.regex(ID_PATTERN));
const count = () => z.int().check(z.minimum(0));
const micros = z.record(z.string(), z.int());

/* -------------------------------------------------------------- hash chains */

/**
 * AUDIT-008: a hash chain that kept growing faster than it could be walked. Nothing is known to be wrong: the
 * records through `verifiedThroughSeq` are intact and the newer ones were not checked. Not a chain break.
 */
export const ChainStillGrowing = z.strictObject({
  ok: z.literal(false),
  growing: z.literal(true),
  verifiedThroughSeq: count(),
  reason: z.string(),
});
export type ChainStillGrowing = z.infer<typeof ChainStillGrowing>;
/** A hash chain that does not verify: `brokenAtSeq` is the first position that fails (AUDIT-003, BUDGET-006). */
export const ChainBroken = z.strictObject({ ok: z.literal(false), brokenAtSeq: z.int(), reason: z.string() });
export type ChainBroken = z.infer<typeof ChainBroken>;
/** The result of walking a hash chain (AUDIT-003, BUDGET-006, AUDIT-008). */
export type ChainCheck<Count extends string> = ({ ok: true } & Record<Count, number>) | ChainBroken | ChainStillGrowing;

/** AUDIT-005: `checkedAt` is when the chain was walked; a result is reused for up to ten minutes. */
const checkedAt = { checkedAt: z.optional(IsoTime) };
export const AuditVerifyResponse = z.union([z.strictObject({ ok: z.literal(true), records: count(), ...checkedAt }), z.extend(ChainBroken, checkedAt), z.extend(ChainStillGrowing, checkedAt)]);
export type AuditVerifyResponse = z.infer<typeof AuditVerifyResponse>;

/* --------------------------------------------------------------- spend view */

/** BUDGET-006: how a metered operation ended. */
export const SPEND_STATUSES = ['ok', 'truncated', 'refused', 'error', 'retried'] as const;
/** MODEL-014: provider-reported tokens of a model call. */
export const SpendTokens = z.strictObject({ input: count(), cachedInput: count(), output: count(), reasoning: count() });

export const SpendTotals = z.strictObject({
  totalMicros: z.int(),
  byCategory: micros,
  byModel: micros,
  byStage: micros,
  entries: z.int(),
});
export type SpendTotals = z.infer<typeof SpendTotals>;

export const SpendView = z.strictObject({
  scope: z.strictObject({ kind: z.enum(['review', 'repository', 'installation']), id: z.string(), period: z.nullable(z.string()) }),
  totals: SpendTotals,
  /** By day (YYYY-MM-DD) and by month (YYYY-MM), for repository and installation views. */
  byDay: z._default(micros, {}),
  byMonth: z._default(micros, {}),
  /** Model calls, for a review view (BUDGET-008). */
  modelCalls: z._default(
    z.array(
      z.strictObject({
        id: Id,
        stage: z.nullable(z.string()),
        purpose: z.string(),
        provider: z.string(),
        model: z.nullable(z.string()),
        effort: z.nullable(z.string()),
        tokens: z.nullable(SpendTokens),
        latencyMs: z.nullable(z.int()),
        status: z.enum(SPEND_STATUSES),
        cached: z.boolean(),
        costMicros: z.int(),
      }),
    ),
    [],
  ),
  priceTable: z.strictObject({ version: z.string(), date: z.string() }),
  /** False when audit verification of the ledger failed: the totals cannot be trusted (BUDGET-006). */
  verified: z.boolean(),
  /**
   * AUDIT-008: set when `verified` is false only because entries kept being appended while the ledger was
   * checked (a review is running). Nothing is known to be wrong; it is not a failed check.
   */
  stillWriting: z.optional(z.literal(true)),
  notice: z.string(),
});
export type SpendView = z.infer<typeof SpendView>;

/* ------------------------------------------------------------ model settings */

/** DASH-013: the roles a repository's models fill. */
export const MODEL_SETTING_ROLES = ['reasoning', 'visual', 'linker', 'judge'] as const;
export type ModelSettingRole = (typeof MODEL_SETTING_ROLES)[number];
export const MODEL_PROVIDERS = ['workers-ai', 'deepseek', 'openai-compatible'] as const;
/** DASH-013: where a role's model comes from. `derived`: the linker uses the reasoning model (CLASS-020). */
export const MODEL_SOURCES = ['configured', 'plan_default', 'derived', 'none'] as const;
const STRUCTURED_MODES = ['json_schema', 'json_object', 'none'] as const;

/** A model reference as configured. `apiKeySecret` is the NAME of a deployment secret, never its value. */
export const ModelRefView = z.strictObject({
  provider: z.enum(MODEL_PROVIDERS),
  model: z.string().check(z.minLength(1), z.maxLength(200)),
  endpoint: z.optional(z.string().check(z.maxLength(500))),
  apiKeySecret: z.optional(z.string().check(z.regex(/^[A-Z][A-Z0-9_]*$/), z.maxLength(100))),
});
export type ModelRefView = z.infer<typeof ModelRefView>;

/** USD per million tokens, and where the price comes from. */
export const ModelPriceView = z.strictObject({
  inputPerMTok: z.number().check(z.minimum(0)),
  outputPerMTok: z.number().check(z.minimum(0)),
  /** The built-in price table, the repository's `budgets.prices`, or the model's documentation. */
  source: z.enum(['price_table', 'configuration', 'documentation']),
});
export type ModelPriceView = z.infer<typeof ModelPriceView>;

/** MODEL-014: a call site's profile as it resolves for the role's model in effect. */
export const ResolvedProfileView = z.strictObject({
  callSite: z.string(),
  effort: z.string(),
  maxOutputTokens: z.int(),
  temperature: z.number(),
  structuredOutput: z.enum(STRUCTURED_MODES),
  timeoutMs: z.int(),
  retries: z.int(),
});
export type ResolvedProfileView = z.infer<typeof ResolvedProfileView>;

export const EffectiveModelRole = z.strictObject({
  role: z.enum(MODEL_SETTING_ROLES),
  source: z.enum(MODEL_SOURCES),
  model: z.nullable(ModelRefView),
  fallback: z.nullable(ModelRefView),
  /** The price a review would charge; null when there is no model or the model would be refused (`unpriced_operation`). */
  price: z.nullable(ModelPriceView),
  /** The call sites this role's model answers, with their resolved profiles; empty without a model. */
  profiles: z.array(ResolvedProfileView),
});
export type EffectiveModelRole = z.infer<typeof EffectiveModelRole>;

/** DASH-013: a documented model (MODEL-014, MODEL-015). Optional facts are present only where documented. */
export const CatalogueModel = z.strictObject({
  id: z.string(),
  provider: z.enum(MODEL_PROVIDERS),
  family: z.string(),
  contextTokens: count(),
  imageInput: z.nullable(z.boolean()),
  structuredOutput: z.array(z.enum(STRUCTURED_MODES)),
  /** Reasoning efforts accepted, lowest first; `['none']` when the model documents no reasoning control. */
  efforts: z.array(z.string()),
  defaultEffort: z.nullable(z.string()),
  /** Recommended sampling, where the documentation gives it. */
  sampling: z.optional(z.strictObject({ temperature: z.optional(z.number()), topP: z.optional(z.number()), topK: z.optional(z.number()), source: z.optional(z.string()) })),
  /** The sampling parameters the provider accepts for this model, where verified; absent: not restricted here. */
  samplingParameters: z.optional(z.array(z.enum(['temperature', 'top_p', 'top_k']))),
  price: z.nullable(ModelPriceView),
  /** The price table (with the repository's `budgets.prices`) has a price: a review may call it (BUDGET-007). */
  priced: z.boolean(),
  paidOnly: z.boolean(),
  /** Not yet checked against its documentation: it may not be configured. */
  unverified: z.boolean(),
  source: z.string(),
});
export type CatalogueModel = z.infer<typeof CatalogueModel>;

/** `GET /api/repos/:owner/:repo/models` (DASH-013). */
export const ModelSettingsResponse = z.strictObject({
  /** The deployment's plan (`YOMORAI_PLAN`); null when none applies. */
  plan: z.nullable(z.enum(['free', 'paid'])),
  /** MODEL-015: plan defaults apply only while the repository configures neither a visual nor a reasoning model. */
  planDefaultsApply: z.boolean(),
  roles: z.array(EffectiveModelRole),
  catalogue: z.array(CatalogueModel),
  /** The call sites and the role whose model each uses (MODEL-014). */
  callSites: z.array(z.strictObject({ callSite: z.string(), role: z.enum(MODEL_SETTING_ROLES) })),
  /** Fields a call profile accepts in this release (`models.profiles.<site>`). */
  profileFields: z.array(z.string()),
  /** The price table in force, with its meter prices (USD), so prices added for a model keep them. */
  priceTable: z.strictObject({ version: z.string(), date: z.string(), browserHourUsd: z.number(), perfRunnerHourUsd: z.number(), storageGbMonthUsd: z.number() }),
  /** DASH-014: this deployment can call models for a test. */
  testAvailable: z.boolean(),
});
export type ModelSettingsResponse = z.infer<typeof ModelSettingsResponse>;

/** `POST /api/repos/:owner/:repo/models/test` (DASH-014). A price given here applies to this test only. */
export const ModelTestRequest = z.strictObject({
  role: z.enum(MODEL_SETTING_ROLES),
  model: ModelRefView,
  price: z.optional(z.strictObject({ inputPerMTok: z.number().check(z.minimum(0)), outputPerMTok: z.number().check(z.minimum(0)) })),
});
export type ModelTestRequest = z.infer<typeof ModelTestRequest>;

/** DASH-014: never carries a key, a secret value or the provider's own error text. */
export const ModelTestResponse = z.strictObject({
  ok: z.boolean(),
  provider: z.string(),
  model: z.string(),
  latencyMs: z.nullable(z.int()),
  /** A stable error code (`ErrorCode`) when not ok. */
  errorCode: z.nullable(z.string()),
  message: z.string(),
  /** The reply parsed as the JSON object asked for. */
  validJson: z.boolean(),
  imageSent: z.boolean(),
  tokens: z.nullable(z.strictObject({ input: count(), output: count() })),
  costMicros: z.int(),
});
export type ModelTestResponse = z.infer<typeof ModelTestResponse>;
