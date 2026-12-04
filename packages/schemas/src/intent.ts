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
  /**
   * Where the item came from in the PR, quoted or summarized. `inferred`: a model's reading that rests on no
   * text of the pull request; a model item that claims the author's text without quoting it gets this basis
   * (INTENT-007), so no reader takes it for the author's words.
   */
  basis: z.enum(['title', 'description', 'labels', 'diff', 'configuration', 'inferred']),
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

/** Uncertainty as a model may state it: a level, reasons and open questions (all untrusted text). */
export const IntentUncertainty = z.strictObject({
  level: z.enum(['low', 'medium', 'high']),
  reasons: z.array(z.string()),
  openQuestions: z.array(z.string()).default([]),
});

/**
 * INTENT-011: one uncertainty reason or open question with who it is for. `author`: the pull request's author
 * can act on it or answer it ("Is the build-id script meant to ship with this change?"). `internal`: it is about
 * Yomorai's own analysis (an import graph that reaches no route, a missing model) and the author cannot answer
 * it; a pull request comment may leave it out, the dashboard shows it.
 */
export const IntentDiagnostic = z.strictObject({
  kind: z.enum(['reason', 'question']),
  text: z.string().min(1),
  audience: z.enum(['author', 'internal']),
  source: z.enum(['deterministic', 'model']),
});
export type IntentDiagnostic = z.infer<typeof IntentDiagnostic>;

/**
 * INTENT-010: changed files the title, description and labels do not cover, grouped by area. Derived
 * deterministically; a model can neither add nor remove one.
 */
export const UndescribedChange = z.strictObject({
  area: z.enum(['application', 'styles', 'tooling', 'dependencies', 'configuration']),
  /** One reader-facing sentence naming what changed, e.g. "The build script in package.json changes, and tools/build-id.mjs is added." */
  summary: z.string().min(1),
  files: z.array(z.string()).min(1),
});
export type UndescribedChange = z.infer<typeof UndescribedChange>;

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
      /**
       * SCEN-015: with `allRoutes`, true when every reason is a stylesheet or design tokens (how pages look, not what
       * their links and controls do). Absent in older records and for scoped changes: treated as false.
       */
      styleOnly: z.boolean().optional(),
    })
    .optional(),
  /** `undiscoverable` when endpoints cannot be resolved statically (INTENT-006). */
  dataDependencies: z.union([z.array(DataDependency), z.literal('undiscoverable')]),
  navigation: z.array(z.strictObject({ from: z.string(), to: z.string() })).default([]),
  uncertainty: IntentUncertainty.extend({
    /**
     * INTENT-011: every reason and open question above, in the same order, with its audience and who wrote it.
     * Absent in older records: treat every entry as for the author.
     */
    diagnostics: z.array(IntentDiagnostic).optional(),
  }),
  /**
   * INTENT-010: what the pull request changes that its title, description and labels do not mention. Absent in
   * older records (computed before this field existed); an empty list means every change is described.
   */
  undescribedChanges: z.array(UndescribedChange).optional(),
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
  uncertainty: IntentUncertainty,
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
  /**
   * CLASS-023: the pull request's commit messages, at most `MAX_COMMIT_MESSAGES`, each clipped; read by the gate
   * as the author's words stating a property class, never sent to a model and never grounding a quote. Absent when
   * they could not be fetched or for records made before this field existed.
   */
  commitMessages: z.array(z.string().max(2000)).max(50).optional(),
});
/** CLASS-023: how many commit messages are read (one page of the pull request's commits). */
export const MAX_COMMIT_MESSAGES = 50;
export type PullRequestInfo = z.infer<typeof PullRequestInfo>;
