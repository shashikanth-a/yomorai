import { describe, expect, it } from 'vitest';
import { decide, type PullRequestText } from '@yomorai/core';
import { IntentRecord, Observation, type ClassificationProposal } from '@yomorai/schemas';
import { sampleObservation } from '../../packages/schemas/src/testing.ts';
import { loadReplaySet } from '../evals/replay.ts';

/**
 * CLASS-023: an intent reference makes a difference intended only when code verifies the cited item covers
 * that very difference. The first cases use the captured golden variants of the replay set, so the a11y
 * regression's `/products` colour change is the one every benchmarked model called intended.
 */
const set = loadReplaySet();
const variant = (name: string) => {
  const v = set.find((x) => x.variant === name)!;
  return { v, intent: IntentRecord.parse(v.intent), observations: v.observations.map((o) => Observation.parse(o)) };
};
const intended = (o: Observation, intentRef: string): ClassificationProposal => ({
  observationId: o.id,
  classification: 'intended_change',
  severity: 'info',
  confidence: 0.9,
  intentRef,
  explanation: 'The pull request asks for it.',
  recommendedAction: '',
  evidenceRefs: o.previewEvidence.slice(0, 1),
});
const decideIn = (name: string, o: Observation, ref: string) => {
  const { v, intent, observations } = variant(name);
  return decide({
    observation: o,
    proposal: intended(o, ref),
    intent,
    evidenceIds: new Set(v.evidenceIds),
    observationIds: new Set(observations.map((x) => x.id)),
    baseline: 'matches_base',
    thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
    pullRequest: v.pr as PullRequestText,
  });
};
const observation = (name: string, id: string) => variant(name).observations.find((o) => o.id === id)!;
const changeItems = (name: string) => variant(name).intent.items.filter((i) => i.kind !== 'must_remain_unchanged' && i.kind !== 'invariant');
const withNames = (o: Observation, classes: string[]): Observation => ({ ...o, facts: { ...o.facts, elementNames: { id: null, testId: null, classes, name: null } } });

describe('intent coverage', () => {
  it("[CLASS-023] the a11y regression's undescribed /products colour change stays unintended whichever item a model cites", () => {
    const colour = observation('a11y-regression', 'O-001');
    expect(colour).toMatchObject({ kind: 'colour_change', route: '/products' });
    const items = changeItems('a11y-regression');
    expect(items.map((i) => i.id)).toEqual(['I-1', 'I-2', 'I-15']);
    for (const item of items) {
      const d = decideIn('a11y-regression', colour, item.id);
      expect(d.classification, item.id + ': ' + d.rules.join(',')).toBe('unintended_change');
      expect(d.intentRef).toBe('none');
      expect(d.rules.some((r) => r === 'intent_ref_element_not_covered' || r.startsWith('intent_ref_property_not_stated'))).toBe(true);
    }
    // The design-token item from the diff: the element is not one of its components...
    expect(decideIn('a11y-regression', colour, 'I-2').rules).toContain('intent_ref_element_not_covered');
    // ...and even on an element it does name, "token touch-up" states no colour: the diff shows a cause, not an intent.
    expect(decideIn('a11y-regression', withNames(colour, ['button']), 'I-2').rules).toContain('intent_ref_property_not_stated:colour');
    // The description's icon item names the route and the category but no colour.
    expect(decideIn('a11y-regression', colour, 'I-15').rules).toContain('intent_ref_property_not_stated:colour');
  });

  it("[CLASS-023] an accessibility change is intended only when the author's words state one", () => {
    const aria = observation('a11y-regression', 'O-006');
    expect(aria).toMatchObject({ category: 'accessibility', kind: 'aria_change' });
    const d = decideIn('a11y-regression', withNames(aria, ['icon-button', 'filters-dialog']), 'I-1');
    expect(d.classification).toBe('unintended_change');
    expect(d.rules).toContain('intent_ref_property_not_stated:accessibility');
  });

  it('[CLASS-023] genuinely covered changes of the golden variants stay intended', () => {
    // Round primary buttons: the title, the description item and the token item all state the radius.
    for (const id of ['O-001', 'O-002'])
      for (const ref of ['I-1', 'I-13']) expect(decideIn('intended-visual', observation('intended-visual', id), ref)).toMatchObject({ classification: 'intended_change', intentRef: ref });
    expect(decideIn('intended-visual', observation('intended-visual', 'O-001'), 'I-2')).toMatchObject({ classification: 'intended_change', intentRef: 'I-2' });
    // The "Choose Basic" link is a button by its class, which the engine records from the DOM.
    expect(decideIn('intended-visual', withNames(observation('intended-visual', 'O-002'), ['button', 'button--primary']), 'I-2').classification).toBe('intended_change');
    // Tidy footer spacing: the footer's shift and the page's growth follow the described padding.
    for (const id of ['O-004', 'O-010']) expect(decideIn('visual-regression', observation('visual-regression', id), 'I-15').classification).toBe('intended_change');
  });

  it('[CLASS-023] an item naming components does not cover an element code cannot place among them', () => {
    // Without the page's own names the link is an anonymous <a>, which no component of the token item names.
    const d = decideIn('intended-visual', observation('intended-visual', 'O-002'), 'I-2');
    expect(d.classification).toBe('unintended_change');
    expect(d.rules).toContain('intent_ref_element_not_covered');
  });
});

/** Synthetic cases: one item and one observation at a time. */
const PR: PullRequestText = {
  title: 'Refresh the checkout',
  body: 'The pay button gets more padding.\n\nThe pay button is recoloured to brand green (#1f7a4d).\n\nNo colour changes to the header.',
  files: [{ path: 'src/styles/checkout.css', patch: '+.pay { padding: 16px; }' }],
};
const item = (over: Record<string, unknown>) => ({
  id: 'I-1',
  kind: 'expected_visual_change',
  statement: 'The pay button changes',
  basis: 'description',
  source: 'description',
  quote: 'The pay button gets more padding.',
  routes: ['/checkout'],
  components: ['PayButton'],
  categories: ['visual'],
  ...over,
});
const record = (items: unknown[]) =>
  IntentRecord.parse({
    summary: '',
    items,
    affectedRoutes: [{ path: '/checkout', impact: 'direct', justification: [], source: 'filesystem' }],
    affectedComponents: [],
    dataDependencies: [],
    navigation: [],
    uncertainty: { level: 'low', reasons: [], openQuestions: [] },
    suspiciousContent: [],
    inferredBy: { model: 'm', promptVersion: 'intent-v3' },
  });
const pay = (over: Partial<Observation>) => sampleObservation({ id: 'O-1', category: 'visual', route: '/checkout', selector: 'button#pay', previewEvidence: ['ev-prev-1'], ...over });
const gate = (o: Observation, items: unknown[]) =>
  decide({
    observation: o,
    proposal: intended(o, 'I-1'),
    intent: record(items),
    evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
    baseline: 'matches_base',
    thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
    pullRequest: PR,
  });

describe('intent coverage, one item at a time', () => {
  it('[CLASS-023] a property class the item does not state is refused; the one it states is accepted', () => {
    expect(gate(pay({ kind: 'spacing_change' }), [item({})])).toMatchObject({ classification: 'intended_change', intentRef: 'I-1' });
    const colour = gate(pay({ kind: 'colour_change' }), [item({})]);
    expect(colour.classification).toBe('unintended_change');
    expect(colour.rules).toContain('intent_ref_property_not_stated:colour');
    // A colour literal states a colour as plainly as the word.
    expect(gate(pay({ kind: 'colour_change' }), [item({ quote: 'The pay button is recoloured to brand green (#1f7a4d).' })]).classification).toBe('intended_change');
    // A block that denies a change states nothing.
    expect(gate(pay({ kind: 'colour_change' }), [item({ quote: 'No colour changes to the header.', components: [] })]).rules).toContain('intent_ref_property_not_stated:colour');
  });

  it("[CLASS-023] a model's paraphrase in the statement never states the property", () => {
    const d = gate(pay({ kind: 'colour_change' }), [item({ source: 'model', statement: 'The pay button colour changes to green' })]);
    expect(d.rules).toContain('intent_ref_property_not_stated:colour');
  });

  it("[CLASS-023] an element outside the item's components is refused; one inside it, or any element for an item naming none, is accepted", () => {
    expect(gate(pay({ kind: 'spacing_change', selector: 'body/div[1]/header[1]/span[2]' }), [item({})]).rules).toContain('intent_ref_element_not_covered');
    expect(gate(pay({ kind: 'spacing_change', selector: 'body/div[1]/header[1]/span[2]' }), [item({ components: [] })]).classification).toBe('intended_change');
    expect(gate(pay({ kind: 'spacing_change', selector: '[data-testid="pay-button"]' }), [item({})]).classification).toBe('intended_change');
  });

  it('[CLASS-023] a route the item does not name is refused', () => {
    const d = gate(pay({ kind: 'spacing_change', route: '/products' }), [item({})]);
    expect(d.classification).toBe('unintended_change');
    expect(d.rules).toContain('intent_ref_route_mismatch');
  });

  it('[CLASS-023] a layout shift, which any of these causes, is decided by route, category and element alone', () => {
    expect(gate(pay({ kind: 'layout_shift' }), [item({})]).classification).toBe('intended_change');
  });
});
