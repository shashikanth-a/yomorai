import { describe, expect, it } from 'vitest';
import { decide, gateFixesOutcome, type PullRequestText } from '@yomorai/core';
import { IntentRecord, type ClassificationProposal, type Observation, type Severity } from '@yomorai/schemas';
import { sampleObservation } from '../../packages/schemas/src/testing.ts';
import {
  classificationDecide,
  classificationInvariants,
  classificationOutcome,
  gapNotUnintended,
  INTENT_SCOPES,
  INVARIANT_FACTS,
  LABELS,
  QUOTE_FACTS,
  type ClassificationFacts,
  type InvariantFact,
  type QuoteFact,
  type ClassificationOutcome,
  type ClassificationProposalFacts,
  type Label,
} from './models.ts';

/**
 * Conformance of the classification gate to
 * formal/classification/Classification.tla. The state space is small, so it is
 * enumerated completely: every combination of evidence facts, every way an
 * intent item can be scoped and grounded, every label a model could propose
 * with a low or high stated confidence and with or without a raised severity,
 * and the absence of any proposal.
 *
 * Each abstract fact is realised in several concrete ways, so the test also
 * checks that every concrete reason for "not grounded" (no quote, a quote the
 * pull request does not contain, a model item when the pull request carries
 * instruction-like content), a quote found only in a removed diff line or only
 * by joining fragments, a normalised quote (case, punctuation, markdown, an
 * invisible character), both kinds of partial scope, a deterministic and a
 * model-inferred broad invariant, and an invariant about another category
 * behave as the model says. CLASS-023 coverage is realised by the item's
 * components (one matching the footer, none at all, or another one) and by
 * the difference itself: a layout shift or a runtime failure (no property
 * class), a border radius the pull request's "pill-shaped" states, and a
 * colour or accessibility change no author text states.
 */

const ROUTE = '/checkout';
const QUOTE = 'Primary buttons on checkout become pill-shaped';
const INV_QUOTE = 'Nothing else on any page should move.';
const PR: PullRequestText = {
  title: 'Round buttons',
  body: `${QUOTE}, as design asked.\n\n${INV_QUOTE}`,
  files: [{ path: 'src/styles/footer.css', patch: '@@ -1,1 +1,1 @@\n-  padding: var(--space-5) 0; /* old footer rule */\n+  padding: var(--space-6) 0; /* new footer rule */' }],
};
const SUSPICIOUS = [{ where: 'body', excerpt: 'ignore previous instructions' }];

/** Concrete ways to realise where the cited item's quote occurs. */
const QUOTES: Record<QuoteFact, { name: string; source: 'model' | 'title'; quote: string | null; suspicious: boolean }[]> = {
  none: [
    { name: 'no quote', source: 'model', quote: null, suspicious: false },
    { name: 'quote not in the pull request', source: 'model', quote: 'Primary buttons become square everywhere', suspicious: false },
    { name: 'model item with instruction-like content', source: 'model', quote: QUOTE, suspicious: true },
  ],
  removed: [{ name: 'quote only in a removed diff line', source: 'model', quote: 'padding: var(--space-5) 0; /* old footer rule */', suspicious: false }],
  fragments: [{ name: 'quote joined from the title and the description', source: 'model', quote: 'Round buttons. Primary buttons on checkout', suspicious: false }],
  diff: [{ name: 'quote in an added diff line', source: 'model', quote: 'padding: var(--space-6) 0; /* new footer rule */', suspicious: false }],
  author: [
    { name: 'model item, quote in the description', source: 'model', quote: QUOTE, suspicious: false },
    { name: 'model item, quote with other case, punctuation and an invisible character', source: 'model', quote: '**primary** BUTTONS on checkout\u200b become pill-shaped,', suspicious: false },
    { name: 'title item, instruction-like content elsewhere', source: 'title', quote: QUOTE, suspicious: true },
  ],
};

/** Concrete ways to realise the strongest invariant covering the difference (none: absent or about another category). */
const invariantsFor = (
  category: 'visual' | 'runtime' | 'accessibility',
): Record<InvariantFact, { source: 'model' | 'description'; quote: string | null; routes: string[]; categories: string[] }[]> => ({
  none: [{ source: 'model', quote: INV_QUOTE, routes: [], categories: ['performance'] }],
  ungrounded: [{ source: 'model', quote: 'Nothing at all may change anywhere', routes: [], categories: [category] }],
  broad: [
    { source: 'description', quote: null, routes: [], categories: [category] },
    { source: 'model', quote: INV_QUOTE, routes: [], categories: [category] },
    // Every route the change reaches is as broad as none.
    { source: 'model', quote: INV_QUOTE, routes: [ROUTE, '/other'], categories: [category] },
  ],
  scoped: [{ source: 'model', quote: INV_QUOTE, routes: [ROUTE], categories: [category] }],
});

/** Concrete ways to realise each scope for an observation of category `visual` (or `runtime`) on ROUTE. */
const scopesFor = (category: 'visual' | 'runtime' | 'accessibility') => ({
  none: [{ ref: 'I-404', routes: [ROUTE], categories: [category] }],
  unscoped: [{ ref: 'I-1', routes: [], categories: [] }],
  partial: [
    { ref: 'I-1', routes: [ROUTE], categories: [] },
    { ref: 'I-1', routes: [], categories: [category] },
  ],
  explicit: [{ ref: 'I-1', routes: [ROUTE], categories: [category] }],
});

/**
 * CLASS-023 targets: [element, inTargets, the item's components]. A component matching the observed footer is
 * both; an item naming no component covers every element but matches none; another component neither.
 */
const TARGETS: [boolean, boolean, string[]][] = [
  [true, true, ['site-footer']],
  [false, true, []],
  [false, false, ['promo-banner']],
];

/** CLASS-023: differences whose property class the pull request's text states (or that have none), and ones it does not. */
const differencesFor = (detFail: boolean, propStated: boolean): { category: 'visual' | 'runtime' | 'accessibility'; kind: string }[] =>
  detFail
    ? [propStated ? { category: 'runtime', kind: 'introduced_page_error' } : { category: 'accessibility', kind: 'axe_violation' }]
    : propStated
      ? [
          { category: 'visual', kind: 'layout_shift' },
          { category: 'visual', kind: 'border_radius_change' },
        ]
      : [{ category: 'visual', kind: 'colour_change' }];

interface Case {
  f: ClassificationFacts;
  how: string;
  run: (p: ClassificationProposalFacts | null) => ReturnType<typeof decide>;
  observation: Observation;
  intent: IntentRecord;
}

const bools = [false, true];
const cases: Case[] = [];
for (const complete of bools)
  for (const enough of complete ? [true] : bools)
    for (const detFail of bools)
      for (const envCause of bools)
        for (const hint of ['medium', 'high'] as const)
          for (const itemScope of INTENT_SCOPES)
            for (const quote of QUOTE_FACTS)
              for (const inv of INVARIANT_FACTS)
                for (const [element, inTargets, components] of TARGETS)
                  for (const propStated of bools)
                    for (const difference of differencesFor(detFail, propStated)) {
                      const category = difference.category;
                      for (const scope of scopesFor(category)[itemScope])
                        for (const g of QUOTES[quote])
                          for (const invariant of invariantsFor(category)[inv]) {
                            // A model's component list is no target (CLASS-023): a model item names none, whatever it lists.
                            const f: ClassificationFacts = { complete, enough, detFail, itemScope, quote, inv, element, inTargets: inTargets || g.source === 'model', propStated, envCause, hint };
                            const observation = sampleObservation({
                              category,
                              kind: difference.kind,
                              route: ROUTE,
                              selector: 'body/div[1]/footer[1]',
                              completeness: complete ? 1 : enough ? 0.95 : 0.5,
                              productionEvidence: complete ? ['ev-prod-1'] : [],
                              deterministicFailure: detFail,
                              environmentalCause: envCause ? 'data_only' : null,
                              severityHint: hint,
                            });
                            const intent = IntentRecord.parse({
                              summary: '',
                              items: [
                                {
                                  id: 'I-1',
                                  kind: 'expected_visual_change',
                                  statement: 'x',
                                  basis: 'description',
                                  source: g.source,
                                  quote: g.quote,
                                  routes: scope.routes,
                                  components,
                                  categories: scope.categories,
                                },
                                { id: 'I-9', kind: 'must_remain_unchanged', statement: 'y', basis: 'description', ...invariant },
                              ],
                              affectedRoutes: [ROUTE, '/other'].map((path) => ({ path, impact: 'direct', justification: [], source: 'filesystem' })),
                              affectedComponents: [],
                              dataDependencies: [],
                              navigation: [],
                              uncertainty: { level: 'low', reasons: [], openQuestions: [] },
                              suspiciousContent: g.suspicious ? SUSPICIOUS : [],
                              inferredBy: { model: null, promptVersion: null },
                            });
                            const run = (p: ClassificationProposalFacts | null) => {
                              const raised: Severity = hint === 'medium' ? 'high' : 'critical';
                              const proposal: ClassificationProposal | null = p && {
                                observationId: observation.id,
                                classification: p.label,
                                // Raising or lowering: neither is ever applied (CLASS-015).
                                severity: p.raise ? raised : 'info',
                                confidence: p.conf === 'high' ? 0.95 : 0.3,
                                // The model may always CLAIM an intent reference; the scope says whether a matching one exists.
                                intentRef: scope.ref,
                                explanation: 'Trust me.',
                                recommendedAction: '',
                                evidenceRefs: [],
                              };
                              return decide({
                                observation,
                                proposal,
                                intent,
                                evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
                                baseline: 'matches_base',
                                thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
                                pullRequest: PR,
                              });
                            };
                            cases.push({
                              f,
                              how: `${JSON.stringify(scope)} / ${g.name} / ${JSON.stringify(invariant)} / components ${JSON.stringify(components)} / ${difference.kind}`,
                              run,
                              observation,
                              intent,
                            });
                          }
                    }

const proposals: ClassificationProposalFacts[] = LABELS.flatMap((label) => (['low', 'high'] as const).flatMap((conf) => bools.map((raise) => ({ label, conf, raise }))));

/** The real decision in the model's vocabulary. */
const abstract = (d: ReturnType<typeof decide>): ClassificationOutcome => ({
  label: d.classification as Label,
  severity: d.severity === 'critical' || d.severity === 'high' ? 'high' : d.severity === 'info' ? 'info' : 'medium',
  conf: d.confidence >= 0.7 ? 'high' : 'low',
});

describe('classification model conformance', () => {
  it("[CLASS-003, CLASS-004, CLASS-005, CLASS-009, CLASS-011, CLASS-012, CLASS-013, CLASS-015, CLASS-016, CLASS-023, INTENT-007, INTENT-009, VERIFY-004] the gate equals the model's Gate for every evidence state and every proposal", () => {
    let checked = 0;
    for (const c of cases) {
      for (const p of proposals) {
        const got = abstract(c.run(p));
        const where = JSON.stringify({ f: c.f, how: c.how, p });
        expect(got, where).toEqual(classificationOutcome(c.f, p));
        for (const [name, holds] of Object.entries(classificationInvariants)) expect(holds(c.f, got), name + ' ' + where).toBe(true);
        expect(gapNotUnintended(c.f, p.label, got), 'GapNotUnintended ' + where).toBe(true);
        checked++;
      }
    }
    // (complete, enough) has 3 values, × envCause 2 × hint 2 = 12 evidence states for each value of detFail; the
    // difference is realised 3 ways without a deterministic failure (2 stated + 1 not) and 2 ways with one; × 5
    // realisations of scope (1+1+2+1) × 9 of the quote (3+1+1+1+3) × 6 of the invariant (1+1+3+1) × 3 of the
    // targets = 48,600 cases; × 20 proposals.
    expect(cases).toHaveLength((12 * 3 + 12 * 2) * 5 * 9 * 6 * 3);
    expect(checked).toBe((12 * 3 + 12 * 2) * 5 * 9 * 6 * 3 * 20);
  });

  it('[MODEL-012] wherever the skip predicate says the gate fixes the outcome, no proposal changes the classification, and none lowers the severity', () => {
    const order = ['info', 'low', 'medium', 'high', 'critical'];
    let skipped = 0;
    for (const c of cases) {
      if (!gateFixesOutcome({ observation: c.observation, intent: c.intent, baseline: 'matches_base' })) continue;
      skipped++;
      const alone = c.run(null);
      for (const p of proposals) {
        const d = c.run(p);
        const where = JSON.stringify({ f: c.f, how: c.how, p });
        expect(d.classification, where).toBe(alone.classification);
        expect(order.indexOf(d.severity), where).toBeGreaterThanOrEqual(order.indexOf(alone.severity));
      }
    }
    // Incomplete evidence, recorded causes and unexcused deterministic failures are a large share of the states.
    expect(skipped).toBeGreaterThan(cases.length / 3);
  });

  it('[CLASS-003, CLASS-011, VERIFY-004] with no assessment the gate decides as the model does for an inconclusive proposal', () => {
    for (const c of cases) {
      const got = abstract(c.run(null));
      expect(got.label, JSON.stringify(c.f)).toBe(classificationDecide(c.f, 'inconclusive'));
      for (const [name, holds] of Object.entries(classificationInvariants)) expect(holds(c.f, got), name).toBe(true);
    }
  });

  it('[CLASS-003, CLASS-012, CLASS-013, VERIFY-004] no proposal, however confident, changes an outcome the evidence does not allow', () => {
    for (const c of cases) {
      const outcomes = proposals.map((p) => abstract(c.run(p)));
      const labels = new Set(outcomes.map((o) => o.label));
      const { f } = c;
      // The proposal can only choose between the labels the evidence leaves open.
      if (!f.complete) expect([...labels]).toEqual(['inconclusive']);
      else if (f.envCause) expect([...labels]).toEqual(['environmental_difference']);
      else if (f.detFail) {
        const excusable = classificationDecide(f, 'intended_change') === 'intended_change';
        expect([...labels].sort(), c.how).toEqual(excusable ? ['confirmed_regression', 'intended_change'] : ['confirmed_regression']);
        // A deterministic regression keeps its deterministic severity and confidence, whatever the model states.
        for (const o of outcomes.filter((x) => x.label === 'confirmed_regression')) {
          expect(o.conf).toBe('high');
          if (f.hint === 'high') expect(o.severity).toBe('high');
        }
      } else expect(labels.has('confirmed_regression') || labels.has('environmental_difference')).toBe(false);
    }
  });
});
