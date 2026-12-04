import {
  severityAtLeast,
  type Classification,
  type ClassificationProposal,
  type Finding,
  type IntentLink,
  type IntentRecord,
  type Observation,
  type RepoConfig,
  type ReviewReport,
  type Severity,
  type VisualDescription,
} from '@yomorai/schemas';
import {
  authorStatedClasses,
  elementWithinTargets,
  elementWords,
  groundedOrigin,
  invariantEffective,
  PROPERTY_EXAMPLES,
  propertyClass,
  routeBroad,
  selectorIds,
  UNCHANGED_KINDS,
  words,
} from './intent-items.ts';
import { PRODUCTION_DRIFT_ACTION, PRODUCTION_UNKNOWN_ACTION, productionDrift, type VerifiedLink } from './intent-link.ts';
import { type PullRequestText, type QuoteOrigin } from './quote.ts';

export { elementWords } from './intent-items.ts';

/**
 * The classification gate (CLASS-002..011). Modelled in
 * formal/classification/Classification.tla; `decide` below is the model's
 * `Decide` operator plus the evidence checks the model takes as given.
 *
 * A model's proposal is untrusted input. It can influence the outcome in
 * exactly two ways: by citing an intent item that deterministic checks accept
 * (-> intended_change), and by declining to judge (-> inconclusive). It can
 * never produce a confirmed regression, an environmental difference or a
 * high severity that the recorded evidence does not support, and it never
 * sets a severity: the severity is the gate's own (CLASS-015).
 *
 * The confidence of a deterministic outcome (a confirmed regression, or an
 * environmental difference with a recorded cause) is the gate's own, never the
 * model's, so a model that agrees but states a low confidence cannot lower the
 * severity through CLASS-005 (CLASS-012). An intent item justifies a change
 * only when it is scoped, quoted verbatim from the pull request, and, for a
 * deterministic failure, names the failure's category and route (CLASS-013,
 * INTENT-007), and when it covers this very difference: the observed element
 * is within its targets and the author's words state the property class a
 * style or accessibility difference changes (CLASS-023).
 */

export interface GateInput {
  observation: Observation;
  /** null when no model ran, its output was invalid, or its proposal was discarded. */
  proposal: ClassificationProposal | null;
  intent: IntentRecord | null;
  /** Ids of every evidence item stored for this review. */
  evidenceIds: ReadonlySet<string>;
  /**
   * Ids of every observation of this review. An explanation may mention these
   * (and its own observation); any other observation id it mentions is
   * invented. Omitted: only the proposal's own observation resolves.
   */
  observationIds?: ReadonlySet<string>;
  /** Whether production corresponds to the PR base (DEPLOY-004). */
  baseline: ReviewReport['baseline'];
  thresholds: Pick<RepoConfig['report'], 'minCompletenessForHigh' | 'minConfidenceForHigh'>;
  /**
   * The pull request whose text an intent item's quote is checked against.
   * Omitted or null: no quote can be checked, so no intent item can justify
   * a change (fail closed).
   */
  pullRequest?: PullRequestText | null;
  /**
   * Why there is no proposal, when it is known (recorded as the rule instead of `no_assessment`):
   * `no_assessment_needed` (MODEL-012: the gate fixes the outcome, so no model was asked),
   * `model_output_truncated` or `model_refused` (MODEL-009), `invalid_model_output` (MODEL-003), `provider_unavailable` (MODEL-016).
   */
  noAssessmentReason?: 'no_assessment_needed' | 'model_output_truncated' | 'model_refused' | 'invalid_model_output' | 'provider_unavailable';
  /** CLASS-014: a maintainer-created memory entry matching this observation, applied as `masked_dynamic`. */
  memory?: { id: string; createdBy: string; expiresAt: string } | null;
  /**
   * CLASS-017, CLASS-018, CLASS-020, CLASS-021: a link to an intent item that code produced and checked
   * (`textLinkFor`, `consequenceLinkFor`, `aggregateLinkFor`, `verifyLinkProposal`). A model's proposal cannot be passed here unverified.
   */
  link?: VerifiedLink | null;
}

export interface GateDecision {
  classification: Classification;
  severity: Severity;
  confidence: number;
  intentRef: string | 'none';
  /** The proposal as used; null if there was none or it was discarded. */
  acceptedProposal: ClassificationProposal | null;
  rules: string[];
  /** CLASS-014: the memory entry that decided the outcome, if any. */
  memory: { id: string; createdBy: string; expiresAt: string } | null;
  /** The link that made this an intended change, when it was not the classifier's citation. */
  intentLink: IntentLink | null;
  /** A recommended action fixed by the rule that decided (CLASS-019), else null. */
  action: string | null;
}

/** Confidence the gate assigns to an outcome decided by recorded facts alone (CLASS-012). */
export const DETERMINISTIC_CONFIDENCE = 0.9;
/** Confidence of an intended change linked by a model's proposal that code verified (CLASS-020). */
export const MODEL_LINK_CONFIDENCE = 0.7;
/** The rule each kind of link records. */
const LINK_RULES: Record<IntentLink['method'], string> = { text: 'intent_text_link', consequence: 'consequence_of', aggregate: 'aggregate_of', model: 'intent_link_verified' };
/** Both environments produced comparable evidence for this observation (the model's `complete`). */
export function evidenceComplete(o: Observation): boolean {
  return !o.previewOnly && o.completeness >= 1 && o.productionEvidence.length > 0 && o.previewEvidence.length > 0;
}

/** DEPLOY-004: production is not the PR's base, and the diff does not reach this route. */
function baselineUnexplained(o: Observation, intent: IntentRecord | null, baseline: ReviewReport['baseline']): boolean {
  return baseline === 'differs_from_base' && !(intent?.affectedRoutes ?? []).some((r) => r.impact === 'direct' && r.path === o.route);
}

/** An intent item that could ever justify this observation: not restrictive, naming its category and its route. */
const itemNamesFailure = (o: Observation, intent: IntentRecord | null): boolean =>
  (intent?.items ?? []).some((i) => !UNCHANGED_KINDS.has(i.kind) && i.routes.includes(o.route) && i.categories.includes(o.category));

/**
 * MODEL-012: true when the gate's classification of this observation is the same whatever a model
 * proposes, so asking a model would change nothing: incomplete evidence, a recorded environmental cause
 * (or a matching memory entry), a baseline mismatch, and a deterministic failure no intent item names by
 * category and route. `decide` uses the same rules, so the two cannot drift apart.
 */
export function gateFixesOutcome(input: Pick<GateInput, 'observation' | 'intent' | 'baseline' | 'memory'>): boolean {
  const o = input.observation;
  if (!evidenceComplete(o)) return true;
  if (o.environmentalCause || (input.memory && !o.deterministicFailure)) return true;
  if (baselineUnexplained(o, input.intent, input.baseline)) return true;
  if (o.deterministicFailure && !itemNamesFailure(o, input.intent)) return true;
  return false;
}

/** CLASS-008: a proposal may cite only evidence that is stored for this review. */
export function unresolvedReferences(refs: string[], evidenceIds: ReadonlySet<string>): string[] {
  return refs.filter((r) => !evidenceIds.has(r));
}

/** Evidence ids (`ev_…`) and observation ids (`O-001`, `OP-001`) as they appear in prose. */
const EVIDENCE_ID_IN_TEXT = /\bev_[0-9a-z]+\b/g;
const OBSERVATION_ID_IN_TEXT = /\bOP?-\d{3,}\b/g;

/**
 * CLASS-008: ids an explanation mentions in its text must resolve too, not
 * only the structured `evidenceRefs`. Otherwise a proposal with no refs could
 * still cite "console error ev_9" or "the same as O-007" that never existed.
 */
export function unresolvedCitations(text: string, scope: { evidenceIds: ReadonlySet<string>; observationIds: ReadonlySet<string> }): string[] {
  const evidence = (text.match(EVIDENCE_ID_IN_TEXT) ?? []).filter((id) => !scope.evidenceIds.has(id));
  const observations = (text.match(OBSERVATION_ID_IN_TEXT) ?? []).filter((id) => !scope.observationIds.has(id));
  return [...new Set([...evidence, ...observations])];
}

/** A refused intent reference; `gap` is the question to the author when only CLASS-023 coverage could not be verified. */
type RefVerdict = { ok: true; id: string } | { ok: false; rule: string; gap?: string };

/** CLASS-023: where the pull request text is read for coverage, said in every question to the author. */
export const COVERAGE_SOURCES = 'Yomorai reads the title, the description, the labels and the commit messages, not linked issues.';

/** How the question to the author names the element: its component, test id, id or last selector step. */
function elementLabel(o: Observation): string {
  if (o.component) return o.component;
  const { testId, id } = selectorIds(o.selector);
  if (testId) return `[data-testid="${testId}"]`;
  if (id) return '#' + id;
  const last = (o.selector ?? '')
    .split(/[/>\s]+/)
    .filter(Boolean)
    .at(-1);
  return last ? '<' + last.replace(/\[\d+\]$/, '') + '>' : 'this element';
}

function acceptedIntentRef(proposal: ClassificationProposal, o: Observation, intent: IntentRecord | null, pr: PullRequestText | null): RefVerdict {
  if (!proposal.intentRef) return { ok: false, rule: 'intended_without_intent_ref' };
  const item = intent?.items.find((i) => i.id === proposal.intentRef);
  if (!item) return { ok: false, rule: 'intent_ref_not_found' };
  // An item saying something must stay the same cannot justify a change.
  if (UNCHANGED_KINDS.has(item.kind)) return { ok: false, rule: 'intent_ref_is_invariant' };
  // CLASS-013: an item that names no route and no category would match every difference.
  if (item.routes.length === 0 && item.categories.length === 0) return { ok: false, rule: 'intent_ref_unscoped' };
  if (item.routes.length > 0 && !item.routes.includes(o.route)) return { ok: false, rule: 'intent_ref_route_mismatch' };
  if (item.categories.length > 0 && !item.categories.includes(o.category)) return { ok: false, rule: 'intent_ref_category_mismatch' };
  // CLASS-013: a deterministic failure is intended only if the item names its category and its route explicitly.
  if (o.deterministicFailure && (item.routes.length === 0 || item.categories.length === 0)) return { ok: false, rule: 'intent_ref_not_explicit_for_failure' };
  // INTENT-007: the item must be grounded in one block of text the pull request actually shows.
  const origin = groundedOrigin(item, pr);
  if (!origin) return { ok: false, rule: 'intent_ref_quote_not_found' };
  // INTENT-004: when the pull request tries to instruct the reviewer, a model's reading of it is not trusted.
  if (item.source === 'model' && (intent?.suspiciousContent.length ?? 0) > 0) return { ok: false, rule: 'intent_ref_model_item_with_suspicious_content' };
  // CLASS-013: nor can any item justify a change the same intent says must not happen. Every effective
  // invariant naming this category (and this route, or every route) blocks the item unless the item is
  // strictly more specific than it (see `overridesInvariant`).
  const contradicted = (intent?.items ?? []).some(
    (i) =>
      UNCHANGED_KINDS.has(i.kind) &&
      i.categories.includes(o.category) &&
      (i.routes.length === 0 || i.routes.includes(o.route)) &&
      invariantEffective(i, pr) &&
      !overridesInvariant(item, origin, i, o, intent),
  );
  if (contradicted) return { ok: false, rule: 'intent_ref_contradicted_by_invariant' };
  // CLASS-023: the item must cover THIS difference, as code can check it, not only its route and category.
  // The observed element is within the item's targets (or the item names none) ...
  // An item that is grounded and in scope but whose coverage code cannot verify leaves an evidence gap: the
  // difference is inconclusive with a question to the author, never unintended on a word list's say-so.
  if (!elementWithinTargets(item, o, intent))
    return {
      ok: false,
      rule: 'intent_ref_element_not_covered',
      gap: `Say in the pull request whether the change to ${elementLabel(o)} is intended, naming that element or its component; ${item.id} names other components. ${COVERAGE_SOURCES}`,
    };
  // ... and a changed style property or accessibility semantics is one the author's own words state.
  const cls = propertyClass(o);
  if (cls !== null && (pr === null || !authorStatedClasses(item, origin, pr).has(cls)))
    return {
      ok: false,
      rule: 'intent_ref_property_not_stated:' + cls,
      gap: `Say in the pull request whether this is intended: describe ${PROPERTY_EXAMPLES[cls]}. ${COVERAGE_SOURCES}`,
    };
  return { ok: true, id: item.id };
}

/**
 * CLASS-016 specificity: a grounded invariant broad on routes (a "nothing else should change" statement)
 * gives way to an item that is strictly more specific about this difference: it names the observation's
 * route, its category and a component matching the observed element, and its quote is the author's own
 * words (title, description or labels), not only code of the diff. An invariant naming the route among
 * fewer than all routes the change reaches always wins, and so does any invariant against an item that is
 * not that specific.
 */
function overridesInvariant(item: IntentRecord['items'][number], origin: QuoteOrigin, inv: IntentRecord['items'][number], o: Observation, intent: IntentRecord | null): boolean {
  if (!routeBroad(inv, intent)) return false;
  if (!item.routes.includes(o.route) || !item.categories.includes(o.category) || origin !== 'author') return false;
  const element = elementWords(o);
  return item.components.some((c) => words(c).some((w) => element.has(w)));
}

export function decide(input: GateInput): GateDecision {
  const { observation: o, intent } = input;
  const rules: string[] = [];
  let proposal = input.proposal;

  if (proposal && proposal.observationId !== o.id) {
    rules.push('proposal_for_other_observation');
    proposal = null;
  }
  if (proposal) {
    const observationIds = new Set([o.id, ...(input.observationIds ?? [])]);
    const missing = [
      ...unresolvedReferences(proposal.evidenceRefs, input.evidenceIds),
      ...unresolvedCitations(proposal.explanation + '\n' + proposal.recommendedAction, { evidenceIds: input.evidenceIds, observationIds }),
    ];
    if (missing.length) {
      // CLASS-008: the explanation claims something that was not collected. Decide without it.
      rules.push('unsupported_explanation');
      proposal = null;
    }
  } else if (!input.proposal) {
    rules.push(input.noAssessmentReason ?? 'no_assessment');
  }

  const complete = evidenceComplete(o);
  const mismatch = baselineUnexplained(o, intent, input.baseline);
  // CLASS-014: a maintainer-created memory entry acts as a recorded cause, never for a deterministic failure.
  const remembered = input.memory && !o.deterministicFailure ? input.memory : null;

  let classification: Classification;
  let intentRef: string | 'none' = 'none';
  let linked: IntentLink | null = null;
  let action: string | null = null;

  if (!complete) {
    // CLASS-003 / CLASS-004: without comparable evidence from both environments nothing can be asserted.
    classification = 'inconclusive';
    rules.push(o.previewOnly ? 'preview_only_no_baseline' : 'incomplete_evidence');
  } else if (o.environmentalCause) {
    // CLASS-009: only a recorded deterministic cause makes a difference environmental.
    classification = 'environmental_difference';
    rules.push('environmental_cause:' + o.environmentalCause);
  } else if (remembered) {
    // CLASS-014: reported, never hidden, as masked_dynamic with the entry that matched.
    classification = 'environmental_difference';
    rules.push('environmental_cause:masked_dynamic', 'memory_entry:' + remembered.id);
  } else if (mismatch) {
    classification = 'inconclusive';
    rules.push('baseline_mismatch');
  } else {
    const ref = proposal?.classification === 'intended_change' ? acceptedIntentRef(proposal, o, intent, input.pullRequest ?? null) : null;
    if (ref?.ok) {
      classification = 'intended_change';
      intentRef = ref.id;
      rules.push('intent_ref_accepted');
    } else {
      if (ref && !ref.ok) rules.push(ref.rule);
      if (proposal?.classification === 'environmental_difference') rules.push('environmental_without_cause');
      // CLASS-020: a model's link never overrides a classifier that saw a regression; the gate decides as without it.
      const modelOverRegression = input.link?.method === 'model' && proposal?.classification === 'confirmed_regression';
      if (modelOverRegression && !o.deterministicFailure) rules.push('model_link_refused:classifier_proposed_regression');
      const link = modelOverRegression ? null : (input.link ?? null);
      if (o.deterministicFailure) {
        // CLASS-011: a deterministic failure with complete evidence and no accepted intent. No link excuses it.
        classification = 'confirmed_regression';
        rules.push('deterministic_failure');
      } else if (link) {
        // CLASS-017, CLASS-018, CLASS-020, CLASS-021: a link code produced and verified, whatever the classifier said.
        classification = 'intended_change';
        intentRef = link.intentItemId;
        linked = { method: link.method, intentItemId: link.intentItemId, quote: link.quote, proposer: link.proposer, cause: link.cause };
        rules.push(LINK_RULES[link.method] + (link.cause ? ':' + link.cause : ''));
      } else if (ref && !ref.ok && ref.gap) {
        // CLASS-023: a grounded, in-scope item whose coverage code cannot verify: an evidence gap, not a verdict.
        classification = 'inconclusive';
        rules.push('intent_coverage_unverified');
        action = ref.gap;
      } else if (productionDrift(o, input.baseline, intent, input.pullRequest ?? null)) {
        // CLASS-019: production's commit is unknown and nothing in the pull request reaches or names the element.
        classification = 'inconclusive';
        rules.push('production_may_differ_from_base');
        action = PRODUCTION_DRIFT_ACTION;
      } else if (!proposal || proposal.classification === 'inconclusive') {
        classification = 'inconclusive';
        if (proposal) rules.push('assessment_inconclusive');
      } else {
        classification = 'unintended_change';
        if (proposal.classification === 'confirmed_regression') rules.push('regression_without_deterministic_failure');
        // CLASS-019: not drift (the change may reach the element), but production's commit is still unknown: say so and how to fix it.
        if (input.baseline === 'unknown') {
          rules.push('production_commit_unknown');
          action = PRODUCTION_UNKNOWN_ACTION;
        }
      }
    }
  }

  const agreed = proposal !== null && proposal.classification === classification;
  // CLASS-012: these outcomes are decided by recorded facts, so their confidence is the gate's, not the model's.
  const deterministicOutcome = classification === 'confirmed_regression' || classification === 'environmental_difference';
  let confidence: number;
  if (deterministicOutcome) confidence = DETERMINISTIC_CONFIDENCE;
  else if (agreed) confidence = proposal!.confidence;
  else if (proposal && classification === 'unintended_change') confidence = Math.min(proposal.confidence, 0.8);
  else confidence = 0.5;
  // A link is recorded evidence (verbatim text, measured geometry, or a model's link once verified), so its
  // confidence is the gate's, whatever the classifier stated.
  if (linked) confidence = linked.method === 'model' ? MODEL_LINK_CONFIDENCE : DETERMINISTIC_CONFIDENCE;
  if (!complete) confidence = Math.min(confidence, 0.5);
  if (proposal && !agreed) rules.push('proposal_overridden:' + proposal.classification);

  // CLASS-015: the severity is the gate's, decided from recorded facts only. A model's proposed severity is
  // recorded on the finding (`gate.proposedSeverity`) and never applied, so it cannot vary between runs.
  let severity: Severity = o.severityHint;
  if (classification === 'intended_change' || classification === 'environmental_difference') {
    severity = 'info';
  } else if (severityAtLeast(severity, 'high') && (o.completeness < input.thresholds.minCompletenessForHigh || (!deterministicOutcome && confidence < input.thresholds.minConfidenceForHigh))) {
    // CLASS-005: critical and high findings need stronger evidence. For a deterministic outcome only the
    // evidence completeness counts; confidence there is not a judgement a model can weaken (CLASS-012).
    severity = 'medium';
    rules.push(o.completeness < input.thresholds.minCompletenessForHigh ? 'severity_lowered:evidence_completeness' : 'severity_lowered:confidence');
  }

  return {
    classification,
    severity,
    confidence,
    intentRef,
    acceptedProposal: proposal,
    rules,
    memory: classification === 'environmental_difference' && !o.environmentalCause ? remembered : null,
    intentLink: linked,
    action,
  };
}

/** VISUAL-005: keep only descriptions whose every evidence reference resolves and whose observation exists. */
export function validVisualDescriptions(
  descriptions: VisualDescription[],
  observationIds: ReadonlySet<string>,
  evidenceIds: ReadonlySet<string>,
): { valid: VisualDescription[]; rejected: { description: VisualDescription; reason: string }[] } {
  const valid: VisualDescription[] = [];
  const rejected: { description: VisualDescription; reason: string }[] = [];
  for (const d of descriptions) {
    if (!observationIds.has(d.observationId)) rejected.push({ description: d, reason: 'unknown_observation' });
    else if (unresolvedReferences(d.evidenceRefs, evidenceIds).length || unresolvedCitations(d.description + '\n' + d.location + '\n' + (d.component ?? ''), { evidenceIds, observationIds }).length)
      rejected.push({ description: d, reason: 'unresolved_evidence_reference' });
    else valid.push(d);
  }
  return { valid, rejected };
}

const DEFAULT_ACTIONS: Record<Classification, string> = {
  intended_change: 'No action needed; this matches the stated intent.',
  confirmed_regression: 'Fix before merging, or state in the pull request that this change is intended.',
  unintended_change: 'Check whether this change was meant; if so, describe it in the pull request.',
  environmental_difference: 'No action needed; this difference does not come from the pull request.',
  inconclusive: 'Review manually; the evidence does not support a conclusion.',
};

export interface AssessmentSource {
  model: string;
  promptVersion: string;
}

/** Assemble a finding, keeping the deterministic observation and the AI assessment apart (CLASS-001, CLASS-006). */
export function buildFinding(input: {
  id: string;
  observation: Observation;
  decision: GateDecision;
  originalProposal: ClassificationProposal | null;
  visualDescription: VisualDescription | null;
  source: AssessmentSource | null;
}): Finding {
  const { observation: o, decision: d } = input;
  const p = d.acceptedProposal;
  const assessment =
    input.source && (p || input.visualDescription)
      ? {
          explanation: p?.explanation ?? '',
          model: input.source.model,
          promptVersion: input.source.promptVersion,
          visualDescription: input.visualDescription?.description ?? null,
        }
      : null;
  return {
    id: input.id,
    category: o.category,
    classification: d.classification,
    severity: d.severity,
    confidence: d.confidence,
    route: o.route,
    viewport: o.viewport,
    component: o.component ?? input.visualDescription?.component ?? 'unknown',
    intentRef: d.intentRef,
    productionEvidence: o.productionEvidence,
    previewEvidence: o.previewEvidence,
    observation: o,
    assessment,
    explanation: o.summary,
    recommendedAction: d.action ?? (p && p.classification === d.classification && p.recommendedAction ? p.recommendedAction : DEFAULT_ACTIONS[d.classification]),
    evidenceCompleteness: o.completeness,
    environmentalCause: d.classification === 'environmental_difference' ? (o.environmentalCause ?? (d.memory ? 'masked_dynamic' : null)) : null,
    memory: d.memory,
    ...(d.intentLink ? { intentLink: d.intentLink } : {}),
    gate: {
      proposed: input.originalProposal?.classification ?? null,
      proposedSeverity: input.originalProposal?.severity ?? null,
      decided: d.classification,
      decidedSeverity: d.severity,
      rules: d.rules,
    },
  };
}

/**
 * CLASS-007: whether a finding counts toward the verdict. Intended changes, environmental differences and
 * informational items (an unintended change of severity `info`) do not; everything else, an undecided
 * (inconclusive) difference included, does. The reports list the ones that do not collapsed (`isSecondary`).
 */
export const affectsVerdict = (f: Pick<Finding, 'classification' | 'severity'>): boolean =>
  !(f.classification === 'intended_change' || f.classification === 'environmental_difference' || (f.severity === 'info' && f.classification === 'unintended_change'));

/**
 * GH-001: the check conclusion. `failure` needs a regression or unintended
 * change at or above the threshold; partial evidence or unresolved findings at
 * that level make the result `neutral`, never `success`.
 */
export function conclude(findings: Finding[], opts: { failOn: Severity; partial: boolean }): ReviewReport['conclusion'] {
  const serious = findings.filter((f) => severityAtLeast(f.severity, opts.failOn));
  if (serious.some((f) => f.classification === 'confirmed_regression' || f.classification === 'unintended_change')) return 'failure';
  if (opts.partial || findings.some((f) => f.classification === 'inconclusive')) return 'neutral';
  return 'success';
}
