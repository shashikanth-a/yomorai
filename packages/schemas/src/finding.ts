import { z } from 'zod';
import { Category, Classification, Id, Severity } from './common.ts';
import { Box } from './evidence.ts';

export const ElementAnchor = z.strictObject({ text: z.string().max(200).nullable(), textEnd: z.string().max(200).nullable(), id: z.string().max(64).nullable() });
export type ElementAnchor = z.infer<typeof ElementAnchor>;

export const EnvironmentalCause = z.enum(['masked_dynamic', 'data_only', 'self_variance', 'third_party_resource']);
export type EnvironmentalCause = z.infer<typeof EnvironmentalCause>;

/**
 * A deterministic difference between production and preview. Produced only by
 * analysis code, never by a model.
 */
export const Observation = z.strictObject({
  id: Id,
  category: Category,
  /** Machine-readable kind, e.g. layout_shift, missing_control, broken_accessible_name. */
  kind: z.string().regex(/^[a-z][a-z0-9_]*$/),
  summary: z.string(),
  route: z.string(),
  viewport: Id,
  scenarioId: Id,
  checkpoint: Id,
  component: z.string().nullable().default(null),
  selector: z.string().nullable().default(null),
  region: Box.nullable().default(null),
  /** GH-009: page › section › element in words, from the DOM snapshot (untrusted page text); absent when unknown. */
  location: z.string().max(400).optional(),
  /**
   * GH-009: how to link to the element on each side, from that side's DOM snapshot: a unique text for a Text
   * Fragment, else the nearest id. A side is absent when the element was not found there.
   */
  anchors: z
    .strictObject({
      production: ElementAnchor.optional(),
      preview: ElementAnchor.optional(),
    })
    .optional(),
  /** Structured facts: boxes, metric values, rule ids. */
  facts: z.record(z.string(), z.unknown()).default({}),
  productionEvidence: z.array(Id),
  previewEvidence: z.array(Id),
  /** True when a deterministic failure was observed (CLASS-011). */
  deterministicFailure: z.boolean().default(false),
  environmentalCause: EnvironmentalCause.nullable().default(null),
  /** Deterministic severity hint from the analysis. */
  severityHint: Severity,
  /** Fraction of the evidence this observation needs that is present and comparable. */
  completeness: z.number().min(0).max(1),
  /** True when production had no counterpart (preview-only steps, SCEN-008). */
  previewOnly: z.boolean().default(false),
});
export type Observation = z.infer<typeof Observation>;

/** VISUAL-004: a description. The schema has no field for a verdict. */
export const VisualDescription = z.strictObject({
  observationId: Id,
  description: z.string().min(1),
  location: z.string(),
  component: z.string().nullable(),
  severityEstimate: Severity,
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(Id).min(1),
});
export type VisualDescription = z.infer<typeof VisualDescription>;
export const VisualModelOutput = z.strictObject({ descriptions: z.array(VisualDescription) });

/** What the reasoning model proposes for one observation. Untrusted. */
export const ClassificationProposal = z.strictObject({
  observationId: Id,
  classification: Classification,
  severity: Severity,
  confidence: z.number().min(0).max(1),
  intentRef: Id.nullable(),
  explanation: z.string().min(1),
  recommendedAction: z.string(),
  evidenceRefs: z.array(Id),
});
export type ClassificationProposal = z.infer<typeof ClassificationProposal>;
export const ClassificationModelOutput = z.strictObject({ proposals: z.array(ClassificationProposal) });

/**
 * CLASS-020: what the linker model may return. A proposal is untrusted: it counts only after code finds the
 * quote verbatim in the cited intent item and the element in the finding's evidence.
 */
export const IntentLinkProposal = z.strictObject({
  findingId: Id,
  intentItemId: Id,
  /** Verbatim text of the intent item's quote. */
  quote: z.string().min(1).max(500),
  /** The element the proposal is about: the finding's selector, or a verbatim part of the element's text. */
  elementRef: z.string().min(1).max(300),
});
export type IntentLinkProposal = z.infer<typeof IntentLinkProposal>;
export const IntentLinkModelOutput = z.strictObject({ links: z.array(IntentLinkProposal).max(30) });
export type IntentLinkModelOutput = z.infer<typeof IntentLinkModelOutput>;

/**
 * How an intended change was linked to its intent item without the classifier citing it (CLASS-017,
 * CLASS-018, CLASS-020, CLASS-021): the element's text verbatim in the author's text, a displacement caused by
 * an intended element, a DOM count made only of intended elements, or a model proposal that code verified.
 */
export const IntentLink = z.strictObject({
  method: z.enum(['text', 'consequence', 'aggregate', 'model']),
  intentItemId: Id,
  /** The verbatim evidence: the element text found in the author's text, or the model's verified quote. */
  quote: z.string().nullable(),
  /** The model that proposed the link (method `model`), else null. */
  proposer: z.string().nullable(),
  /**
   * The observation of the intended element whose height explains the displacement (method `consequence`), or
   * the first intended element an aggregate DOM count is made of (method `aggregate`, CLASS-021).
   */
  cause: z.string().nullable(),
});
export type IntentLink = z.infer<typeof IntentLink>;

export const GateRecord = z.strictObject({
  proposed: Classification.nullable(),
  proposedSeverity: Severity.nullable(),
  decided: Classification,
  decidedSeverity: Severity,
  /** Rules that changed or fixed the outcome, e.g. incomplete_evidence. */
  rules: z.array(z.string()),
});
export type GateRecord = z.infer<typeof GateRecord>;

/** CLASS-001 */
export const Finding = z.strictObject({
  id: Id,
  category: Category,
  classification: Classification,
  severity: Severity,
  confidence: z.number().min(0).max(1),
  route: z.string(),
  viewport: Id,
  component: z.string().default('unknown'),
  intentRef: z.union([Id, z.literal('none')]),
  productionEvidence: z.array(Id),
  previewEvidence: z.array(Id).min(1),
  /** Deterministic part (CLASS-006). */
  observation: Observation,
  /** AI part, kept separate; null when no model ran or its output was rejected. */
  assessment: z
    .strictObject({
      explanation: z.string(),
      model: z.string(),
      promptVersion: z.string(),
      visualDescription: z.string().nullable().default(null),
    })
    .nullable(),
  explanation: z.string(),
  recommendedAction: z.string(),
  evidenceCompleteness: z.number().min(0).max(1),
  environmentalCause: EnvironmentalCause.nullable().default(null),
  /** CLASS-014: the maintainer-created memory entry that matched, shown with who created it and when it expires. */
  memory: z.strictObject({ id: Id, createdBy: z.string(), expiresAt: z.string() }).nullable().optional(),
  /** CLASS-017, CLASS-018, CLASS-020: the link that made this an intended change, when not the classifier's citation. */
  intentLink: IntentLink.nullable().optional(),
  gate: GateRecord,
});
export type Finding = z.infer<typeof Finding>;
