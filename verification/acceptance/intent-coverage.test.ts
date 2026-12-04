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
  it("[CLASS-023] the a11y regression's undescribed /products colour change is never intended: a grounded, in-scope item it cannot verify leaves it inconclusive with a question", () => {
    const colour = observation('a11y-regression', 'O-001');
    expect(colour).toMatchObject({ kind: 'colour_change', route: '/products' });
    const items = changeItems('a11y-regression');
    expect(items.map((i) => i.id)).toEqual(['I-1', 'I-2', 'I-15']);
    for (const item of items) {
      const d = decideIn('a11y-regression', colour, item.id);
      expect(d.classification, item.id + ': ' + d.rules.join(',')).toBe('inconclusive');
      expect(d.intentRef).toBe('none');
      expect(d.rules).toContain('intent_coverage_unverified');
      expect(d.action).toContain('linked issues');
    }
    // The title item names FiltersDialog, and the brand subtitle is not it.
    expect(decideIn('a11y-regression', colour, 'I-1').rules).toContain('intent_ref_element_not_covered');
    // The design-token item reaches every element, but "token touch-up" states no colour: the diff shows a cause, not an intent.
    const token = decideIn('a11y-regression', colour, 'I-2');
    expect(token.rules).toContain('intent_ref_property_not_stated:colour');
    expect(token.action).toContain("'darker'");
    // The description's icon item (a model's, so its component list is no target) states no colour either.
    expect(decideIn('a11y-regression', colour, 'I-15').rules).toContain('intent_ref_property_not_stated:colour');
  });

  it("[CLASS-023] an accessibility change is intended only when the author's words state one", () => {
    const aria = observation('a11y-regression', 'O-006');
    expect(aria).toMatchObject({ category: 'accessibility', kind: 'aria_change' });
    const d = decideIn('a11y-regression', withNames(aria, ['icon-button', 'filters-dialog']), 'I-1');
    expect(d.classification).toBe('inconclusive');
    expect(d.rules).toContain('intent_ref_property_not_stated:accessibility');
  });

  it('[CLASS-023] genuinely covered changes of the golden variants stay intended', () => {
    // Round primary buttons: the title, the description item and the token item all state the radius; the token item reaches every element.
    for (const id of ['O-001', 'O-002'])
      for (const ref of ['I-1', 'I-2', 'I-13']) expect(decideIn('intended-visual', observation('intended-visual', id), ref)).toMatchObject({ classification: 'intended_change', intentRef: ref });
    // Tidy footer spacing: the footer's shift and the page's growth follow the described padding.
    for (const id of ['O-004', 'O-010']) expect(decideIn('visual-regression', observation('visual-regression', id), 'I-15').classification).toBe('intended_change');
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
  it('[CLASS-023] a property class the item states is accepted; one it does not is an inconclusive gap naming the property', () => {
    expect(gate(pay({ kind: 'spacing_change' }), [item({})])).toMatchObject({ classification: 'intended_change', intentRef: 'I-1' });
    const colour = gate(pay({ kind: 'colour_change' }), [item({})]);
    expect(colour.classification).toBe('inconclusive');
    expect(colour.rules).toEqual(expect.arrayContaining(['intent_ref_property_not_stated:colour', 'intent_coverage_unverified']));
    expect(colour.action).toContain('colour');
    // A colour literal states a colour as plainly as the word.
    expect(gate(pay({ kind: 'colour_change' }), [item({ quote: 'The pay button is recoloured to brand green (#1f7a4d).' })]).classification).toBe('intended_change');
    // A block that denies a change states nothing.
    expect(gate(pay({ kind: 'colour_change' }), [item({ quote: 'No colour changes to the header.', components: [] })]).rules).toContain('intent_ref_property_not_stated:colour');
  });

  it("[CLASS-023] a model's paraphrase in the statement never states the property", () => {
    const d = gate(pay({ kind: 'colour_change' }), [item({ source: 'model', statement: 'The pay button colour changes to green' })]);
    expect(d.rules).toContain('intent_ref_property_not_stated:colour');
    expect(d.classification).toBe('inconclusive');
  });

  it("[CLASS-023] an element outside the author's components is an inconclusive gap naming the element; inside them, or for an item naming none, it is accepted", () => {
    const header = gate(pay({ kind: 'spacing_change', selector: 'body/div[1]/header[1]/span[2]' }), [item({})]);
    expect(header).toMatchObject({ classification: 'inconclusive' });
    expect(header.rules).toContain('intent_ref_element_not_covered');
    expect(header.action).toContain('<span>');
    expect(gate(pay({ kind: 'spacing_change', selector: 'body/div[1]/header[1]/span[2]' }), [item({ components: [] })]).classification).toBe('intended_change');
    expect(gate(pay({ kind: 'spacing_change', selector: '[data-testid="pay-button"]' }), [item({})]).classification).toBe('intended_change');
  });

  it("[CLASS-023] a model's component list is no target", () => {
    expect(gate(pay({ kind: 'spacing_change', selector: 'body/div[1]/header[1]/span[2]' }), [item({ source: 'model' })]).classification).toBe('intended_change');
  });

  it('[CLASS-023] aliases, BEM blocks and CSS-modules names identify the element; Tailwind utilities do not', () => {
    const named = (classes: string[], selector = 'body/div[1]/main[1]/div[2]') => pay({ kind: 'spacing_change', selector, facts: { elementNames: { id: null, testId: null, classes, name: null } } });
    expect(gate(named(['btn', 'btn-primary']), [item({ components: ['Button'] })]).classification).toBe('intended_change');
    expect(gate(named(['cta']), [item({ components: ['Button'] })]).classification).toBe('intended_change');
    expect(gate(named([], 'body/div[1]/nav[1]'), [item({ components: ['SiteNavigation'] })]).classification).toBe('intended_change');
    expect(gate(named(['modal__body']), [item({ components: ['FiltersDialog'] })]).classification).toBe('intended_change');
    expect(gate(named(['ProductCard_root__x8f2a']), [item({ components: ['ProductCard'] })]).classification).toBe('intended_change');
    expect(gate(named(['px-4', 'text-sm', 'md:flex', 'rounded-lg']), [item({ components: ['Text', 'Rounded'] })]).classification).toBe('inconclusive');
  });

  it('[CLASS-023] with no grounded, in-scope item the difference stays unintended', () => {
    const d = gate(pay({ kind: 'spacing_change', route: '/products' }), [item({})]);
    expect(d.classification).toBe('unintended_change');
    expect(d.rules).toContain('intent_ref_route_mismatch');
    expect(gate(pay({ kind: 'colour_change' }), [item({ quote: 'The pay button turns purple.' })]).classification).toBe('unintended_change');
  });

  it('[CLASS-023] a layout shift, which any of these causes, is decided by route, category and element alone', () => {
    expect(gate(pay({ kind: 'layout_shift' }), [item({})]).classification).toBe('intended_change');
  });

  it("[CLASS-023] a token or global-style change reaches every element: \"Update brand colour to teal\" makes the links', nav's and footer's colour changes intended", () => {
    const pr: PullRequestText = {
      title: 'Update brand colour to teal',
      body: '',
      files: [{ path: 'src/styles/tokens.css', patch: '-  --color-brand: #1d4ed8;\n+  --color-brand: #0f766e;' }],
    };
    const items = [
      {
        ...item({}),
        id: 'I-1',
        basis: 'title',
        source: 'title',
        quote: 'Update brand colour to teal',
        statement: 'Update brand colour to teal',
        routes: ['/checkout'],
        components: [],
        categories: [],
      },
      {
        ...item({}),
        id: 'I-2',
        basis: 'diff',
        source: 'diff',
        quote: 'src/styles/tokens.css',
        statement: 'The appearance of Nav, Footer may change wherever they are rendered, because the design token --color-brand changed.',
        components: ['Nav', 'Footer', 'ProductCard'],
      },
    ];
    for (const selector of ['body/div[1]/main[1]/p[2]/a[1]', 'body/div[1]/nav[1]/ul[1]/li[2]/a[1]', 'body/div[1]/footer[1]/div[1]/span[1]'])
      for (const ref of ['I-1', 'I-2']) {
        const o = pay({ kind: 'colour_change', selector });
        const d = decide({
          observation: o,
          proposal: intended(o, ref),
          intent: record(items),
          evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
          baseline: 'matches_base',
          thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
          pullRequest: pr,
        });
        expect(d.classification, selector + ' via ' + ref + ': ' + d.rules.join(',')).toBe('intended_change');
      }
  });

  it('[CLASS-023] a commit message states a property for an item quoting the diff', () => {
    const o = pay({ kind: 'colour_change' });
    const diffItem = item({ id: 'I-1', basis: 'diff', source: 'diff', quote: 'src/styles/checkout.css', components: [] });
    const base = { title: 'Checkout tweaks', body: 'Small fixes.', files: PR.files };
    const run = (pullRequest: PullRequestText) =>
      decide({
        observation: o,
        proposal: intended(o, 'I-1'),
        intent: record([diffItem]),
        evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
        baseline: 'matches_base',
        thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
        pullRequest,
      });
    expect(run(base).classification).toBe('inconclusive');
    expect(run({ ...base, commitMessages: ['Make the pay button darker'] }).classification).toBe('intended_change');
  });
});
