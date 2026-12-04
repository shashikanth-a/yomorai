import { z } from 'zod';
import { Id, IsoTime } from './common.ts';
import { SPEND_STATUSES, SpendTokens } from './light.ts';

/* ------------------------------------------------------------ spend ledger */

/** BUDGET-008: what a cost is for. Lighthouse runs are performance-runner time. */
export const SpendCategory = z.enum(['model', 'browser', 'performance_runner', 'storage']);
export type SpendCategory = z.infer<typeof SpendCategory>;

/** BUDGET-006: how a metered operation ended. */
export const SpendStatus = z.enum(SPEND_STATUSES);
export type SpendStatus = z.infer<typeof SpendStatus>;

/** The call profile a model call used (MODEL-014), recorded on its ledger entry and its I/O record. */
export const CallProfileRecord = z.strictObject({
  callSite: z.string(),
  effort: z.string(),
  maxOutputTokens: z.number().int(),
  temperature: z.number(),
  /** MODEL-017: present only when sent. */
  topP: z.number().optional(),
  topK: z.number().int().optional(),
  structuredOutput: z.enum(['json_schema', 'json_object', 'none']),
  timeoutMs: z.number().int(),
  retries: z.number().int(),
});
export type CallProfileRecord = z.infer<typeof CallProfileRecord>;

/**
 * BUDGET-006: one metered operation, priced (BUDGET-007). Append-only and hash-chained in storage, so an
 * edited or removed entry is detected. Amounts are estimates at the dated price table; the provider's
 * billing is authoritative.
 */
export const SpendEntry = z.strictObject({
  seq: z.number().int().min(1),
  id: Id,
  at: IsoTime,
  reviewId: Id.nullable(),
  repository: z.string().min(1),
  installationId: z.string().min(1),
  /** The budget operation (reservation) this entry settles. */
  opId: z.string().min(1),
  category: SpendCategory,
  stage: z.string().nullable(),
  /** Call site for a model call (intent, visual, classify, judge, ...), the meter otherwise. */
  purpose: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  /** Provider-reported tokens (MODEL-014); null for operations that are not model calls. */
  tokens: z.nullable(SpendTokens),
  /** Metered quantity of a non-model operation: browser or runner milliseconds, stored bytes. */
  quantity: z.strictObject({ unit: z.enum(['ms', 'bytes']), amount: z.number().int().min(0) }).nullable(),
  latencyMs: z.number().int().min(0).nullable(),
  status: SpendStatus,
  /** MODEL-013: answered from the gateway cache. */
  cached: z.boolean(),
  /** Integer micro-dollars, each entry rounded up (BUDGET-007). */
  costMicros: z.number().int().min(0),
  priceTableVersion: z.string().min(1),
  profile: CallProfileRecord.nullable().default(null),
  prevHash: z.string(),
  hash: z.string(),
});
export type SpendEntry = z.infer<typeof SpendEntry>;
export type SpendEntryInput = Omit<SpendEntry, 'seq' | 'id' | 'at' | 'prevHash' | 'hash'> & { at?: string };

/** BUDGET-008: every spend view carries this notice and the price table's date. */
export const SPEND_NOTICE = "Estimated cost at the dated price table; the provider's billing is authoritative.";

// SpendTotals and SpendView are defined in light.ts, so the dashboard can read them without the rest.

/* ------------------------------------------------------ baseline cache */

/** STORE-006: a reusable production capture. Evidence stays where it is, under its own retention. */
export const BaselineCacheEntry = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  repository: z.string().min(1),
  productionCommit: z.string().min(7),
  scenarioId: Id,
  pass: z.number().int().min(1).max(2),
  originReviewId: Id,
  originExecutionId: Id,
  createdAt: IsoTime,
  expiresAt: IsoTime,
  /** The execution as later stages need it (a RunRef) and its capture gaps. */
  run: z.record(z.string(), z.unknown()),
  /** Evidence id -> sha256 of every item the run refers to, verified before reuse. */
  evidence: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  invalidatedAt: IsoTime.nullable().default(null),
  invalidatedReason: z.string().nullable().default(null),
});
export type BaselineCacheEntry = z.infer<typeof BaselineCacheEntry>;

/* -------------------------------------------------------------- memory */

/** CLASS-014: what a remembered entry does. Both are applied as `masked_dynamic` with the entry id. */
export const MemoryKind = z.enum(['noise_mask', 'accepted_baseline']);
export type MemoryKind = z.infer<typeof MemoryKind>;

/** CLASS-014: created, renewed or removed only by a maintainer, audited, expiring, narrowly scoped. */
export const MemoryEntry = z.strictObject({
  id: Id,
  repository: z.string().min(1),
  kind: MemoryKind,
  route: z.string().startsWith('/'),
  viewport: Id,
  /** The finding fingerprint it applies to (category, kind, route, viewport, checkpoint, region or selector). */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  /** Readable description of what it covers. */
  description: z.string(),
  createdBy: z.string().min(1),
  createdAt: IsoTime,
  renewedBy: z.string().nullable().default(null),
  renewedAt: IsoTime.nullable().default(null),
  expiresAt: IsoTime,
  removedBy: z.string().nullable().default(null),
  removedAt: IsoTime.nullable().default(null),
  /** The noise candidate it was accepted from, if any. */
  fromCandidate: Id.nullable().default(null),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

/** CLASS-014: a proposal only. It applies to nothing until a maintainer accepts it. */
export const NoiseCandidate = z.strictObject({
  id: Id,
  repository: z.string().min(1),
  route: z.string().startsWith('/'),
  viewport: Id,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  description: z.string(),
  /** Reviews in which the region varied by itself, and the reviews considered. */
  seenIn: z.number().int().min(0),
  outOf: z.number().int().min(1),
  reviewIds: z.array(Id),
  proposedAt: IsoTime,
  state: z.enum(['proposed', 'accepted', 'dismissed']),
});
export type NoiseCandidate = z.infer<typeof NoiseCandidate>;

/* ------------------------------------------------- repository settings */

/** Settings held by the deployment (not the repository's configuration file); changing one is audited. */
export const RepoSettings = z.strictObject({
  /** AUTHZ-008: capture production baselines when the default branch deploys. Off by default. */
  precapture: z
    .strictObject({
      enabled: z.boolean(),
      changedBy: z.string().nullable(),
      changedAt: IsoTime.nullable(),
    })
    .default({ enabled: false, changedBy: null, changedAt: null }),
});
export type RepoSettings = z.infer<typeof RepoSettings>;
export const DEFAULT_REPO_SETTINGS: RepoSettings = { precapture: { enabled: false, changedBy: null, changedAt: null } };
