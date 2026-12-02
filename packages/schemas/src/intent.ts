import { z } from 'zod';
import { Id } from './common.ts';

export const ImpactKind = z.enum(['direct', 'speculative']);
export type ImpactKind = z.infer<typeof ImpactKind>;

export const IntentSource = z.enum(['title', 'description', 'diff', 'config', 'model']);
export type IntentSource = z.infer<typeof IntentSource>;

export const IntentItem = z.strictObject({
  /** Stable within the review, e.g. I-1. Findings refer to it (CLASS-001). */
  id: Id,
  kind: z.enum(['intended_change', 'expected_visual_change', 'expected_functional_change', 'must_remain_unchanged', 'invariant']),
  statement: z.string().min(1),
  /** Where the item came from in the PR, quoted or summarized. */
  basis: z.enum(['title', 'description', 'labels', 'diff', 'configuration']),
  /**
   * Who produced the item (INTENT-007): a deterministic derivation from the
   * title, description, diff or configuration, or a model. A record without
   * this field predates provenance and is treated as model-inferred.
   */
  source: IntentSource.default('model'),
  /**
   * Verbatim text of the pull request (title, visible description, labels,
   * file paths or patch lines) that supports the item. The classification
   * gate checks that it occurs there before the item may justify a change
   * (CLASS-013). Null: the item can never justify a change.
   */
  quote: z.string().min(1).max(500).nullable().default(null),
  routes: z.array(z.string()).default([]),
  components: z.array(z.string()).default([]),
  categories: z.array(z.enum(['visual', 'dom', 'accessibility', 'functional', 'performance', 'runtime'])).default([]),
});
export type IntentItem = z.infer<typeof IntentItem>;

export const AffectedComponent = z.strictObject({
  file: z.string(),
  name: z.string().nullable(),
  impact: ImpactKind,
  changeKind: z.enum(['added', 'modified', 'removed', 'renamed', 'dependency']),
});

export const AffectedRoute = z.strictObject({
  path: z.string().startsWith('/'),
  impact: ImpactKind,
  /** Import chain or other reason. */
  justification: z.array(z.string()),
  source: z.enum(['configured', 'filesystem', 'sitemap', 'model']),
});
export type AffectedRoute = z.infer<typeof AffectedRoute>;

export const DataDependency = z.strictObject({
  endpoint: z.string(),
  usedBy: z.string(),
  impact: ImpactKind,
});

export const IntentRecord = z.strictObject({
  summary: z.string(),
  items: z.array(IntentItem),
  affectedRoutes: z.array(AffectedRoute),
  affectedComponents: z.array(AffectedComponent),
  /**
   * SCEN-011: the routes the pull request changes: those with a changed file in their transitive import
   * graph, or every route (`allRoutes` says why) for a global, configuration or unplaceable change.
   */
  changeScope: z
    .strictObject({
      allRoutes: z.string().nullable(),
      routes: z.array(z.string()),
      /**
       * CLASS-019: true when a change may alter every route's appearance: a stylesheet, design tokens, the
       * application shell, configuration, shared state, or a module the import graph cannot place or trace
       * (which may reach any element). Absent in older records: treated as true.
       */
      global: z.boolean().optional(),
    })
    .optional(),
  /** `undiscoverable` when endpoints cannot be resolved statically (INTENT-006). */
  dataDependencies: z.union([z.array(DataDependency), z.literal('undiscoverable')]),
  navigation: z.array(z.strictObject({ from: z.string(), to: z.string() })).default([]),
  uncertainty: z.strictObject({
    level: z.enum(['low', 'medium', 'high']),
    reasons: z.array(z.string()),
    openQuestions: z.array(z.string()).default([]),
  }),
  /** Content in the PR that tries to instruct the reviewer (INTENT-004). */
  suspiciousContent: z.array(z.strictObject({ where: z.string(), excerpt: z.string() })).default([]),
  inferredBy: z.strictObject({ model: z.string().nullable(), promptVersion: z.string().nullable() }),
});
export type IntentRecord = z.infer<typeof IntentRecord>;

/** What the reasoning model may return for intent. Deterministic fields are added by code. */
export const IntentModelOutput = z.strictObject({
  summary: z.string(),
  // A model never states its own provenance; code records it as `model`. It must quote the PR verbatim.
  items: z.array(IntentItem.omit({ id: true, source: true }).extend({ quote: z.string().min(1).max(500) })).max(30),
  uncertainty: IntentRecord.shape.uncertainty,
  speculativeRoutes: z
    .array(z.strictObject({ path: z.string().startsWith('/'), reason: z.string() }))
    .max(20)
    .default([]),
});
export type IntentModelOutput = z.infer<typeof IntentModelOutput>;

export const ChangedFile = z.strictObject({
  path: z.string(),
  previousPath: z.string().optional(),
  status: z.enum(['added', 'modified', 'removed', 'renamed']),
  additions: z.number().int(),
  deletions: z.number().int(),
  patch: z.string().optional(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

export const PullRequestInfo = z.strictObject({
  repository: z.string(),
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  labels: z.array(z.string()),
  author: z.string(),
  baseRef: z.string(),
  baseSha: z.string(),
  headSha: z.string(),
  isFork: z.boolean(),
  isDraft: z.boolean(),
  files: z.array(ChangedFile),
});
export type PullRequestInfo = z.infer<typeof PullRequestInfo>;
