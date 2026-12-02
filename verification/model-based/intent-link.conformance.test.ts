import { describe, expect, it } from 'vitest';
import { decide, linkAndDecide, type LinkCallResult, type PullRequestText } from '@yomorai/core';
import { IntentRecord, type ClassificationProposal, type IntentLinkProposal, type Observation } from '@yomorai/schemas';
import { sampleObservation } from '../../packages/schemas/src/testing.ts';
import { DIFFS, linkInvariants, linkOutcome, open, PROPOSALS, type Diff, type LinkFacts, type LinkOutcome, type ProposalFact } from './intent-link-model.ts';

/**
 * Conformance of the intent-link steps (`linkAndDecide` with the real `decide`) to
 * formal/classification/IntentLink.tla. Every combination of the model's facts that an added element and a
 * layout shift, or an added element and a DOM count, can realise is enumerated (neither a layout shift nor a
 * count has text, so its text link is always absent; a count is about no element, so it is never production
 * drift (touched) and no item is relevant to it; its geometry facts do not apply, so they are left false),
 * with every proposal the model may make for the differences the linker is asked about. The real code and
 * the transcription must agree on the calls, the gap, every label and every link, and the model's
 * invariants must hold of what the code did.
 */

const NOTE = 'Free while in beta · No credit card';
const OTHER = 'Join the waitlist for early access';
const CONTENT = '/html[1]/body[1]/main[1]/section[1]/div[1]';
const PR: PullRequestText = {
  title: 'Hero beta note',
  body: 'Adds "Free while in beta &middot; No credit card" under the hero buttons.\n\nThe home page hero gains one small line of muted text below the buttons.',
  files: [{ path: 'src/scroll.tsx', patch: "@@ -1 +1 @@\n-behaviour = 'auto';\n+behaviour = 'smooth';" }],
};

// CLASS-020 relevance, realised by the element ids: "muted" and "hero" are content words of I-4's quote; "beta",
// "note", "main" and "content" are not ("main" and "content" are stopwords). The two elements share no id word,
// so naming one (touched) never names the other.
const causeId = (f: LinkFacts) => (f.relevant.cause ? 'muted-note' : 'beta-note');
const movedId = (f: LinkFacts) => (f.relevant.moved ? 'hero-content' : 'main-content');

const intentFor = (f: LinkFacts): IntentRecord =>
  IntentRecord.parse({
    summary: '',
    items: [
      { id: 'I-1', kind: 'intended_change', statement: 'Hero beta note', basis: 'title', source: 'title', quote: 'Hero beta note', routes: [], components: [], categories: [] },
      {
        id: 'I-3',
        kind: 'expected_visual_change',
        statement: 'Adds a note',
        basis: 'description',
        source: 'model',
        quote: 'Adds "Free while in beta &middot; No credit card" under the hero buttons',
        routes: [],
        categories: ['visual'],
      },
      {
        id: 'I-4',
        kind: 'expected_visual_change',
        statement: 'One line of text',
        basis: 'description',
        source: 'model',
        quote: 'The home page hero gains one small line of muted text below the buttons',
        routes: ['/'],
        categories: ['visual'],
      },
      // An item naming the elements, when the facts say the intent names them.
      {
        id: 'I-5',
        kind: 'intended_change',
        statement: 'Named parts',
        basis: 'description',
        source: 'model',
        quote: null,
        routes: ['/'],
        components: [...(f.touched.cause ? [causeId(f)] : []), ...(f.touched.moved ? [movedId(f)] : [])],
        categories: [],
      },
    ],
    affectedRoutes: [],
    affectedComponents: [],
    // The change is traced to another route only, so drift can apply to this one (CLASS-019).
    changeScope: { allRoutes: null, routes: ['/pricing'], global: false },
    dataDependencies: [],
    navigation: [],
    uncertainty: { level: 'medium', reasons: [], openQuestions: [] },
    suspiciousContent: [],
    inferredBy: { model: 'm', promptVersion: 'intent-v3' },
  });

function observationsFor(f: LinkFacts): Record<Diff, Observation> {
  const common = (d: Diff) => ({
    route: '/',
    scenarioId: 'sc-1',
    checkpoint: 'final',
    productionEvidence: f.complete[d] ? ['ev-prod-1'] : [],
    completeness: f.complete[d] ? 1 : 0.5,
    deterministicFailure: f.detFail[d],
    severityHint: f.detFail[d] ? ('high' as const) : ('low' as const),
  });
  const text = f.textLink.cause ? NOTE : OTHER;
  return {
    cause: sampleObservation({
      ...common('cause'),
      id: 'O-1',
      kind: 'added_element',
      selector: 'p#' + causeId(f),
      summary: `p "${text}" is visible in preview and absent in production`,
      facts: { previewBox: { x: 0, y: 372.31, width: 800, height: 21.69 }, text, subtreeText: text, path: CONTENT + '/p[1]', index: 9, marginTop: 16, marginBottom: 0 },
    }),
    moved:
      f.derivedKind === 'count'
        ? sampleObservation({
            ...common('moved'),
            id: 'O-2',
            category: 'dom',
            kind: 'structure_change',
            selector: null,
            summary: `0 non-semantic element(s) removed and ${f.covered ? 2 : 3} added in preview`,
            // CLASS-021: the note and its inner span, and (not covered) an element elsewhere on the page.
            facts: {
              removed: 0,
              added: f.covered ? 2 : 3,
              removedPaths: [],
              addedPaths: [CONTENT + '/p[1]', CONTENT + '/p[1]/span[1]', ...(f.covered ? [] : ['/html[1]/body[1]/footer[1]/div[1]'])],
            },
          })
        : sampleObservation({
            ...common('moved'),
            id: 'O-2',
            kind: 'layout_shift',
            selector: 'div#' + movedId(f),
            summary: '<div> moved up',
            facts: {
              dx: 0,
              dy: f.heightMatch ? -37.69 : -30,
              previewPath: f.follows ? CONTENT : '/html[1]/body[1]/header[1]',
              productionPath: f.follows ? CONTENT : '/html[1]/body[1]/header[1]',
              previewIndex: f.follows ? 4 : 2,
              productionIndex: f.follows ? 4 : 2,
            },
          }),
  };
}

const FINDING: Record<Diff, string> = { cause: 'F-001', moved: 'F-002' };
const concrete = (d: Diff, o: Observation, p: ProposalFact): IntentLinkProposal | null => {
  if (p === 'none') return null;
  return {
    findingId: FINDING[d],
    intentItemId: 'I-4',
    quote: p === 'bad_quote' ? 'adds a large banner across the hero' : 'gains one small line of muted text',
    elementRef: p === 'bad_element' || o.selector === null ? 'Nothing like this element text at all' : o.selector,
  };
};

async function run(f: LinkFacts, p: Record<Diff, ProposalFact>): Promise<{ outcome: LinkOutcome; offered: Set<Diff> }> {
  const obs = observationsFor(f);
  const intent = intentFor(f);
  const list = [obs.cause, obs.moved];
  const offered = new Set<Diff>();
  let calls = 0;
  const proposal = (o: Observation): ClassificationProposal => ({
    observationId: o.id,
    classification: 'unintended_change',
    severity: 'low',
    confidence: 0.6,
    intentRef: null,
    explanation: 'Not described.',
    recommendedAction: '',
    evidenceRefs: [],
  });
  const r = await linkAndDecide({
    observations: list,
    ctx: { intent, pullRequest: PR, criticalRoutes: new Set(['/']), sameRepository: !f.fork },
    decideOne: (o, link) =>
      decide({
        observation: o,
        proposal: proposal(o),
        intent,
        evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
        baseline: f.unknownProd ? 'unknown' : 'matches_base',
        thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
        pullRequest: PR,
        link,
      }),
    findingId: (o) => (o.id === 'O-1' ? FINDING.cause : FINDING.moved),
    linkable: (o) => o.productionEvidence.length > 0,
    propose: async (_scenario, candidates): Promise<LinkCallResult> => {
      // The budget check precedes the call: without budget nothing is sent.
      if (!f.budget) return { ok: false, code: 'budget_exhausted', message: 'The review budget cannot cover a model call.' };
      calls++;
      const proposals: IntentLinkProposal[] = [];
      for (const c of candidates) {
        const d: Diff = c.findingId === FINDING.cause ? 'cause' : 'moved';
        offered.add(d);
        const x = concrete(d, c.observation, p[d]);
        if (x) proposals.push(x);
      }
      return { ok: true, proposals, model: 'scripted-linker' };
    },
  });
  const via = (i: number) => r.decisions[i]!.intentLink?.method ?? 'none';
  return {
    outcome: {
      calls,
      gap: r.skipped.length > 0,
      label: { cause: r.decisions[0]!.classification as LinkOutcome['label']['cause'], moved: r.decisions[1]!.classification as LinkOutcome['label']['moved'] },
      via: { cause: via(0), moved: via(1) },
    },
    offered,
  };
}

const bools = [false, true];
function* allFacts(): Generator<LinkFacts> {
  for (const cc of bools)
    for (const cm of bools)
      for (const fc of bools)
        for (const fm of bools)
          for (const tl of bools)
            for (const tc of bools)
              for (const tm of bools)
                for (const unknownProd of bools)
                  for (const budget of bools)
                    for (const fork of bools)
                      for (const rc of bools)
                        for (const rm of bools) {
                          const shared = {
                            complete: { cause: cc, moved: cm },
                            detFail: { cause: fc, moved: fm },
                            // Neither a layout shift nor a count has text: its text link cannot be realised.
                            textLink: { cause: tl, moved: false },
                            unknownProd,
                            budget,
                            fork,
                          };
                          for (const follows of bools)
                            for (const heightMatch of bools)
                              yield { ...shared, touched: { cause: tc, moved: tm }, follows, heightMatch, derivedKind: 'shift', covered: false, relevant: { cause: rc, moved: rm } };
                          // A count is about no element: it is never drift (touched) and no item is relevant to it.
                          if (tm && !rm)
                            for (const covered of bools)
                              yield { ...shared, touched: { cause: tc, moved: true }, follows: false, heightMatch: false, derivedKind: 'count', covered, relevant: { cause: rc, moved: false } };
                        }
}

describe('intent link model conformance', () => {
  it("[CLASS-017, CLASS-018, CLASS-019, CLASS-020, CLASS-021] the link steps equal the model's Link and Decide for every realisable state and every proposal", async () => {
    let checked = 0;
    for (const f of allFacts()) {
      const choices = DIFFS.map((d) => (open(f, d) ? PROPOSALS : (['none'] as const)));
      for (const pc of choices[0]!)
        for (const pm of choices[1]!) {
          const p = { cause: pc, moved: pm } as Record<Diff, ProposalFact>;
          const { outcome, offered } = await run(f, p);
          const where = JSON.stringify({ f, p });
          expect(outcome, where).toEqual(linkOutcome(f, p));
          for (const [name, holds] of Object.entries(linkInvariants)) expect(holds(f, p, outcome), name + ' ' + where).toBe(true);
          // ProposalsOnlyForOpen: the linker is asked about exactly the open differences.
          if (outcome.calls > 0) expect([...offered].sort(), where).toEqual(DIFFS.filter((d) => open(f, d)));
          checked++;
        }
    }
    expect(checked).toBeGreaterThan(16384);
  });
});
