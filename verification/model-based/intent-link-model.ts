/**
 * A transcription of formal/classification/IntentLink.tla (`Link`, `ViaOf`, `LabelOf`, `Decide` and the
 * invariants), for the conformance test. Kept literal: every operator here has the model's name.
 */

export const DIFFS = ['cause', 'moved'] as const;
export type Diff = (typeof DIFFS)[number];
export const PROPOSALS = ['none', 'bad_quote', 'bad_element', 'verified'] as const;
export type ProposalFact = (typeof PROPOSALS)[number];
export type Label = 'intended_change' | 'confirmed_regression' | 'unintended_change' | 'inconclusive';
export type Via = 'none' | 'text' | 'consequence' | 'aggregate' | 'model';
/** What the MOVED difference is: a layout shift (CLASS-018) or an aggregate DOM count (CLASS-021). */
export type DerivedKind = 'shift' | 'count';

export interface LinkFacts {
  complete: Record<Diff, boolean>;
  detFail: Record<Diff, boolean>;
  textLink: Record<Diff, boolean>;
  touched: Record<Diff, boolean>;
  unknownProd: boolean;
  follows: boolean;
  heightMatch: boolean;
  derivedKind: DerivedKind;
  /** Every element the DOM count counts is recorded and is (inside) the cause (CLASS-021). */
  covered: boolean;
  budget: boolean;
  /** The pull request's head is in a fork (CLASS-020). */
  fork: boolean;
  /** The item a proposal cites shares a content word with the element (CLASS-020). */
  relevant: Record<Diff, boolean>;
}

export interface LinkOutcome {
  calls: number;
  gap: boolean;
  label: Record<Diff, Label>;
  via: Record<Diff, Via>;
}

const linkable = (f: LinkFacts, d: Diff) => f.complete[d] && !f.detFail[d];
const verified = (f: LinkFacts, p: Record<Diff, ProposalFact>, d: Diff) => p[d] === 'verified' && !f.fork && f.relevant[d];
const consequence = (f: LinkFacts, causeIntended: boolean) => causeIntended && f.derivedKind === 'shift' && f.follows && f.heightMatch;
const aggregate = (f: LinkFacts, causeIntended: boolean) => causeIntended && f.derivedKind === 'count' && f.covered;
const derived = (f: LinkFacts, causeIntended: boolean) => consequence(f, causeIntended) || aggregate(f, causeIntended);
const detLinked = (f: LinkFacts, d: Diff) => linkable(f, d) && (f.textLink[d] || (d === 'moved' && derived(f, linkable(f, 'cause') && f.textLink.cause)));

/** `Open(d)`: what the linker may be asked about. */
export const open = (f: LinkFacts, d: Diff): boolean => f.complete[d] && !f.detFail[d] && !detLinked(f, d);
const drift = (f: LinkFacts, d: Diff) => f.unknownProd && !f.touched[d] && !f.detFail[d];

function viaOf(f: LinkFacts, p: Record<Diff, ProposalFact>, d: Diff, causeIntended: boolean): Via {
  if (!linkable(f, d)) return 'none';
  if (f.textLink[d]) return 'text';
  if (d === 'moved' && consequence(f, causeIntended)) return 'consequence';
  if (d === 'moved' && aggregate(f, causeIntended)) return 'aggregate';
  if (verified(f, p, d)) return 'model';
  return 'none';
}

function labelOf(f: LinkFacts, d: Diff, v: Via): Label {
  if (!f.complete[d]) return 'inconclusive';
  if (f.detFail[d]) return 'confirmed_regression';
  if (v !== 'none') return 'intended_change';
  if (drift(f, d)) return 'inconclusive';
  return 'unintended_change';
}

/**
 * `Link` then `Decide`, for the proposals the model makes (`p`, constrained to open differences by the model;
 * here the caller passes "none" for the others).
 */
export function linkOutcome(f: LinkFacts, p: Record<Diff, ProposalFact>): LinkOutcome {
  const anyOpen = DIFFS.some((d) => open(f, d));
  const called = anyOpen && f.budget;
  const made: Record<Diff, ProposalFact> = called ? p : { cause: 'none', moved: 'none' };
  const vc = viaOf(f, made, 'cause', false);
  const lc = labelOf(f, 'cause', vc);
  // CLASS-018, CLASS-021: only an intended change not decided through a model link seeds a consequence or an aggregate.
  const vm = viaOf(f, made, 'moved', lc === 'intended_change' && vc !== 'model');
  const lm = labelOf(f, 'moved', vm);
  return { calls: called ? 1 : 0, gap: anyOpen && !f.budget, label: { cause: lc, moved: lm }, via: { cause: vc, moved: vm } };
}

/** The model's invariants, over facts, proposals and an outcome. */
export const linkInvariants: Record<string, (f: LinkFacts, p: Record<Diff, ProposalFact>, o: LinkOutcome) => boolean> = {
  ModelLinkVerified: (_f, p, o) => DIFFS.every((d) => o.via[d] !== 'model' || p[d] === 'verified'),
  ModelLinkSameRepoRelevant: (f, _p, o) => DIFFS.every((d) => o.via[d] !== 'model' || (!f.fork && f.relevant[d])),
  ConsequenceNotFromModelLink: (_f, _p, o) => (o.via.moved !== 'consequence' && o.via.moved !== 'aggregate') || o.via.cause !== 'model',
  IntendedHasLink: (_f, _p, o) => DIFFS.every((d) => o.label[d] !== 'intended_change' || o.via[d] !== 'none'),
  ConsequenceNeedsIntendedCause: (f, _p, o) => o.via.moved !== 'consequence' || (o.label.cause === 'intended_change' && f.derivedKind === 'shift' && f.follows && f.heightMatch),
  AggregateNeedsIntendedElements: (f, _p, o) => o.via.moved !== 'aggregate' || (o.label.cause === 'intended_change' && f.derivedKind === 'count' && f.covered),
  NoLinkForFailure: (f, _p, o) => DIFFS.every((d) => !f.detFail[d] || o.label[d] !== 'intended_change'),
  CallNeedsBudget: (f, _p, o) => o.calls === 0 || f.budget,
  AtMostOneCall: (_f, _p, o) => o.calls <= 1,
  SkippedCallIsGap: (f, _p, o) => !(!f.budget && DIFFS.some((d) => open(f, d))) || o.gap,
  DriftNotBlamed: (f, _p, o) => DIFFS.every((d) => !(f.unknownProd && !f.touched[d] && !f.detFail[d]) || o.label[d] !== 'unintended_change'),
  MissingEvidenceNotNegative: (f, _p, o) => DIFFS.every((d) => f.complete[d] || o.label[d] === 'inconclusive'),
};
