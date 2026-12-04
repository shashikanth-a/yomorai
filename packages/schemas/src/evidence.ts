import { z } from 'zod';
import { Environment, Id, IsoTime, Sha, Sha256 } from './common.ts';
import { StepOutcome } from './scenario.ts';

export const EvidenceKind = z.enum([
  'screenshot',
  'dom_snapshot',
  'ax_tree',
  'focus_order',
  'runtime_events',
  'resource_timing',
  'axe',
  'step_outcomes',
  'lighthouse',
  'diff_mask',
  'model_io',
  'image_crop',
]);
export type EvidenceKind = z.infer<typeof EvidenceKind>;

/** BROWSER-005: provenance recorded with every evidence item. */
export const EvidenceMetadata = z.strictObject({
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  prNumber: z.number().int().nonnegative(),
  commitSha: Sha,
  deploymentId: z.string().min(1),
  environment: Environment,
  route: z.string().startsWith('/'),
  viewport: Id,
  browserProvider: z.string().min(1),
  browserVersion: z.string().min(1),
  timestamp: IsoTime,
  scenarioId: Id,
  executionId: Id,
  checkpoint: Id,
  /** 1 or 2 for production (second pass measures same-environment variance, CLASS-010). */
  pass: z.number().int().min(1).max(2).default(1),
  attempt: z.number().int().min(1).default(1),
});
export type EvidenceMetadata = z.infer<typeof EvidenceMetadata>;

export const EvidenceItem = z.strictObject({
  id: Id,
  reviewId: Id,
  kind: EvidenceKind,
  sha256: Sha256,
  bytes: z.number().int().nonnegative(),
  contentType: z.string(),
  metadata: EvidenceMetadata,
  note: z.string().optional(),
  expiresAt: IsoTime.nullable().default(null),
});
export type EvidenceItem = z.infer<typeof EvidenceItem>;

/** A kind of evidence that should have been captured but was not, with the reason (BROWSER-004). */
export const EvidenceGap = z.strictObject({
  kind: EvidenceKind,
  environment: Environment,
  scenarioId: Id,
  checkpoint: Id,
  reason: z.string(),
});
export type EvidenceGap = z.infer<typeof EvidenceGap>;

export const Box = z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export type Box = z.infer<typeof Box>;

export const DomNode = z.strictObject({
  id: z.number().int(),
  parent: z.number().int().nullable(),
  depth: z.number().int(),
  tag: z.string(),
  attrs: z.record(z.string(), z.string()),
  /** Own text content, whitespace-collapsed, capped. */
  text: z.string(),
  box: Box.nullable(),
  visible: z.boolean(),
  interactive: z.boolean(),
  role: z.string().nullable(),
  name: z.string().nullable(),
  styles: z.record(z.string(), z.string()),
  /** Stable path used as a last-resort match key. */
  path: z.string(),
});
export type DomNode = z.infer<typeof DomNode>;

export const DomSnapshot = z.strictObject({
  url: z.string(),
  title: z.string(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }),
  document: z.strictObject({ width: z.number(), height: z.number() }),
  nodes: z.array(DomNode),
  truncated: z.boolean().default(false),
});
export type DomSnapshot = z.infer<typeof DomSnapshot>;

export const AxNode = z.strictObject({
  id: z.string(),
  parent: z.string().nullable(),
  role: z.string(),
  name: z.string(),
  description: z.string().default(''),
  value: z.string().default(''),
  focusable: z.boolean().default(false),
  states: z.array(z.string()).default([]),
  level: z.number().optional(),
  /** DomNode id, when the node maps to an element. */
  domId: z.number().int().nullable().default(null),
});
export type AxNode = z.infer<typeof AxNode>;

export const AxTree = z.strictObject({ nodes: z.array(AxNode) });
export type AxTree = z.infer<typeof AxTree>;

export const FocusStop = z.strictObject({ index: z.number().int(), role: z.string(), name: z.string(), tag: z.string(), path: z.string() });
export const FocusOrder = z.strictObject({ stops: z.array(FocusStop), truncated: z.boolean() });
export type FocusOrder = z.infer<typeof FocusOrder>;

export const RuntimeEvent = z.strictObject({
  type: z.enum(['console_error', 'console_warning', 'page_error', 'unhandled_rejection', 'request_failed', 'http_error', 'request_blocked', 'navigation_blocked', 'csp_violation']),
  message: z.string(),
  url: z.string().default(''),
  status: z.number().int().optional(),
  method: z.string().optional(),
  stack: z.string().optional(),
  stepIndex: z.number().int().nullable().default(null),
  timestamp: IsoTime,
  /** Set when the request was stopped by the production guard (SCEN-003). */
  blockedBy: z.enum(['production_guard', 'navigation_allowlist', 'websocket_guard']).optional(),
  /**
   * SCEN-012: the blocked request was telemetry that cannot change what the page shows (Cloudflare Web Analytics,
   * a beacon, or the environment's `ignoredRequests`): blocked and recorded, but it did not stop its step.
   */
  telemetry: z.boolean().optional(),
});
export type RuntimeEvent = z.infer<typeof RuntimeEvent>;
export const RuntimeEvents = z.strictObject({ events: z.array(RuntimeEvent) });

export const ResourceEntry = z.strictObject({
  url: z.string(),
  type: z.string(),
  transferSize: z.number(),
  startTime: z.number(),
  duration: z.number(),
  status: z.number().int().optional(),
});
/**
 * CLASS-009: a style sheet or font from another site than the environment's (registrable domain), by content. Two
 * captures that loaded one URL with different content were served different versions of it (a font CDN that varies
 * by region, say). `families`: the font families it serves (lower case), for a style sheet of `@font-face` rules
 * only, or a font such a sheet names; absent otherwise, and then it accounts for no difference.
 */
export const ThirdPartyResource = z.strictObject({
  url: z.string(),
  kind: z.enum(['stylesheet', 'font']),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  families: z.array(z.string().max(200)).max(20).optional(),
});
export type ThirdPartyResource = z.infer<typeof ThirdPartyResource>;
export const ResourceTiming = z.strictObject({
  entries: z.array(ResourceEntry),
  /** The first 50 by URL. */
  thirdParty: z.array(ThirdPartyResource).max(50).optional(),
  /** CLASS-009: third-party files not recorded: their content could not be read, or they were past the first 50. */
  thirdPartyDropped: z.strictObject({ unreadable: z.number().int().nonnegative(), overLimit: z.number().int().nonnegative() }).optional(),
});
export type ResourceTiming = z.infer<typeof ResourceTiming>;

export const AxeViolation = z.strictObject({
  id: z.string(),
  impact: z.enum(['minor', 'moderate', 'serious', 'critical']).nullable(),
  help: z.string(),
  helpUrl: z.string(),
  nodes: z.array(z.strictObject({ target: z.string(), html: z.string(), failureSummary: z.string().default('') })),
});
export type AxeViolation = z.infer<typeof AxeViolation>;
export const AxeResult = z.strictObject({ engine: z.string(), violations: z.array(AxeViolation), incomplete: z.number().int(), passes: z.number().int() });
export type AxeResult = z.infer<typeof AxeResult>;

export const StepOutcomes = z.strictObject({ steps: z.array(StepOutcome), completed: z.boolean(), stoppedBefore: z.number().int().nullable() });
export type StepOutcomes = z.infer<typeof StepOutcomes>;

export const PerfMetricName = z.enum(['lcp', 'cls', 'inp', 'fcp', 'tbt', 'speedIndex', 'transferBytes', 'requestCount', 'jsBytes', 'imageBytes']);
export type PerfMetricName = z.infer<typeof PerfMetricName>;

/** One Lighthouse run. A metric that was not produced is null, never estimated (PERF-002). */
export const PerfRun = z.strictObject({
  index: z.number().int(),
  ok: z.boolean(),
  error: z.string().optional(),
  metrics: z.record(PerfMetricName, z.number().nullable()),
  requestsByType: z.record(z.string(), z.number()).default({}),
});
export type PerfRun = z.infer<typeof PerfRun>;

export const PerfMeasurement = z.strictObject({
  provider: z.string(),
  lighthouseVersion: z.string(),
  /** Hash of the throttling and emulation settings; measurements compare only if equal (PERF-004). */
  settingsKey: z.string(),
  formFactor: z.enum(['desktop', 'mobile']),
  runs: z.array(PerfRun),
});
export type PerfMeasurement = z.infer<typeof PerfMeasurement>;
