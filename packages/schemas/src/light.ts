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
