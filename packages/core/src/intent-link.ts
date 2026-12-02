import type { Box, IntentLink, IntentLinkProposal, IntentRecord, Observation, ReviewReport } from '@yomorai/schemas';
import { elementWords, groundedOrigin, invariantEffective, routeBroad, selectorIds, UNCHANGED_KINDS, words, type IntentItem } from './intent-items.ts';
import { MIN_MODEL_QUOTE_CHARS, normaliseQuoteText, quoteBlocks, quoteLength, type PullRequestText } from './quote.ts';

/**
 * Links from a difference to the intent that explains it, without the classifier citing an item
 * (CLASS-017, CLASS-018, CLASS-019, CLASS-020). Modelled in formal/classification/IntentLink.tla.
 *
 * Deterministic first (rule 4):
 *
 * 1. Text (CLASS-017). The whole text of an added or changed element occurs verbatim in the author's own
 *    text (title, a description block, a label, or an item quote grounded there). Normalisation is the one
 *    INTENT-007 uses for quotes (NFKC, invisible characters, case, punctuation and symbols, whitespace) after
 *    decoding HTML character references (`&nbsp;`, `&middot;`, `&#183;`). It never maps letters to other
 *    letters and has no similarity score; the element text must match at word boundaries. A text shorter
 *    than `MIN_LINK_TEXT_WORDS` words or `MIN_LINK_TEXT_CHARS` normalised characters never links: "Buy now"
 *    or "Learn more" appear in too many descriptions to identify an element.
 * 2. Geometry (CLASS-018). A layout shift whose element contains or follows an intended added (or removed)
 *    element, displaced vertically by that element's height (with or without its vertical margins) within
 *    `CONSEQUENCE_TOLERANCE_PX`, and not horizontally, is that element's consequence.
 * 3. Model (CLASS-020). A model may propose a link with a quote and the element it means. The proposal is a
 *    claim: it becomes a link only through `verifyLinkProposal`, which finds the quote verbatim in the
 *    cited item's quote (itself grounded in the pull request) and the element in the finding's evidence.
 *
 * A link of any kind applies only where the cited item may speak for the difference: an item that is not
 * restrictive, names the difference's route (or names none, on a critical route), is not a model item of
 * a pull request with instruction-like content, and is not contradicted by an effective invariant naming
 * this route specifically. A link never applies to a deterministic failure (CLASS-013 keeps those).
 *
 * `VerifiedLink` values exist only through the functions of this module; the gate accepts nothing else.
 */

declare const verified: unique symbol;
/** A link produced and checked by this module. The gate (`decide`) accepts no other. */
export type VerifiedLink = IntentLink & { readonly [verified]: true };

/** CLASS-017: element texts shorter than this, once normalised, never link. */
export const MIN_LINK_TEXT_CHARS = 12;
/** CLASS-017: element texts of fewer words than this never link. */
export const MIN_LINK_TEXT_WORDS = 3;
/** CLASS-018: how far the displacement may differ from the intended element's height. */
export const CONSEQUENCE_TOLERANCE_PX = 2;
/** CLASS-020: differences of one scenario sent in its one linker call, at most. */
export const MAX_LINK_CANDIDATES = 12;

/** What the links of one review are checked against. */
export interface LinkContext {
  intent: IntentRecord | null;
  pullRequest: PullRequestText | null;
  /** Routes configured `critical: true`. An item that names no route links only on these. */
  criticalRoutes: ReadonlySet<string>;
}

/* ---------------------------------------------------------- normalisation */

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  middot: '·',
  bull: '•',
  amp: '&',
  quot: '"',
  apos: "'",
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  laquo: '«',
  raquo: '»',
};

/**
 * Decodes HTML character references as a rendered description shows them. `&lt;` and `&gt;` stay as they
 * are: decoding them would turn text into markup that the description reader then removes. An unknown name
 * or an invalid code point is left unchanged.
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) && code !== 0x3c && code !== 0x3e ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** The comparison form of an element text or a piece of intent: entities decoded, then INTENT-007's normalisation. */
export const normaliseLinkText = (text: string): string => normaliseQuoteText(decodeEntities(text));

/** Whether normalised `needle` occurs in normalised `haystack` at word boundaries. */
const containsWords = (haystack: string, needle: string): boolean => needle !== '' && (' ' + haystack + ' ').includes(' ' + needle + ' ');

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/**
 * The text of the element an added or changed difference shows in preview, as the analysis recorded it:
 * the whole added subtree, an added control's text or name, a changed text, an element that became
 * visible. Null for every other kind (a removed element is not "added or changed").
 */
export function elementText(o: Pick<Observation, 'kind' | 'facts'>): string | null {
  const f = o.facts;
  switch (o.kind) {
    case 'added_element':
      return str(f.subtreeText) ?? str(f.text);
    case 'added_control':
      return str(rec(f.preview).text) ?? str(rec(f.preview).name);
    case 'text_change':
      return str(rec(f.text).preview);
    case 'visibility_change':
      return rec(f.visible).preview === true ? (str(rec(f.preview).text) ?? str(rec(f.preview).name)) : null;
    default:
      return null;
  }
}

/** The normalised element text when it is long enough to identify the element (CLASS-017), else null. */
export function linkableText(o: Pick<Observation, 'kind' | 'facts'>): string | null {
  const raw = elementText(o);
  if (raw === null) return null;
  const t = normaliseLinkText(raw);
  return t.length >= MIN_LINK_TEXT_CHARS && t.split(' ').length >= MIN_LINK_TEXT_WORDS ? t : null;
}

/* ----------------------------------------------------- item admissibility */

/**
 * Why `item` may not speak for difference `o`, or null when it may. Shared by every kind of link, so a
 * model's proposal is held to exactly what a text link is held to.
 */
export function itemRefusal(item: IntentItem, o: Observation, ctx: LinkContext): string | null {
  if (UNCHANGED_KINDS.has(item.kind)) return 'intent_item_is_invariant';
  if (item.routes.length > 0 && !item.routes.includes(o.route)) return 'intent_item_route_mismatch';
  if (item.routes.length === 0 && !ctx.criticalRoutes.has(o.route)) return 'intent_item_names_no_route_and_route_not_critical';
  if (groundedOrigin(item, ctx.pullRequest) !== 'author') return 'intent_item_not_in_author_text';
  if (item.source === 'model' && (ctx.intent?.suspiciousContent.length ?? 0) > 0) return 'intent_item_model_with_suspicious_content';
  // CLASS-016 spirit: an invariant naming this category on this route specifically always wins; a route-broad
  // one ("nothing else should change") gives way to a link that identifies the very element.
  const contradicted = (ctx.intent?.items ?? []).some(
    (i) => UNCHANGED_KINDS.has(i.kind) && i.categories.includes(o.category) && i.routes.includes(o.route) && !routeBroad(i, ctx.intent) && invariantEffective(i, ctx.pullRequest),
  );
  return contradicted ? 'intent_item_contradicted_by_invariant' : null;
}

const brand = (link: IntentLink): VerifiedLink => link as VerifiedLink;

/* -------------------------------------------------------------- CLASS-017 */

/** Author blocks of the pull request (title, description blocks, labels), with references decoded, normalised. */
function authorBlocks(pr: PullRequestText): string[] {
  const decoded: PullRequestText = { title: decodeEntities(pr.title), body: decodeEntities(pr.body), labels: (pr.labels ?? []).map(decodeEntities), files: [] };
  return quoteBlocks(decoded)
    .filter((b) => b.origin === 'author')
    .map((b) => b.text);
}

/**
 * CLASS-017: the link from an added or changed element to the intent item its text is quoted in. Candidate
 * items, in order: one whose quote contains the text; one whose quote lies in the same description block;
 * the description's items; the title's item. The first one admissible for this difference is recorded.
 */
export function textLinkFor(o: Observation, ctx: LinkContext): VerifiedLink | null {
  if (o.deterministicFailure || !ctx.pullRequest || !ctx.intent) return null;
  const text = linkableText(o);
  if (text === null) return null;
  const blocks = authorBlocks(ctx.pullRequest).filter((b) => containsWords(b, text));
  if (blocks.length === 0) return null;
  const items = ctx.intent.items.filter((i) => i.quote !== null);
  const quoteOf = (i: IntentItem) => normaliseLinkText(i.quote ?? '');
  const candidates = [
    ...items.filter((i) => containsWords(quoteOf(i), text)),
    ...items.filter((i) => blocks.some((b) => containsWords(b, quoteOf(i)))),
    ...items.filter((i) => i.basis === 'description' || i.source === 'description'),
    ...items.filter((i) => i.source === 'title'),
  ];
  const item = candidates.find((i) => itemRefusal(i, o, ctx) === null);
  if (!item) return null;
  return brand({ method: 'text', intentItemId: item.id, quote: elementText(o), proposer: null, cause: null });
}

/* -------------------------------------------------------------- CLASS-018 */

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const box = (v: unknown): Box | null => {
  const b = rec(v);
  return num(b.x) !== null && num(b.y) !== null && num(b.width) !== null && num(b.height) !== null ? (b as unknown as Box) : null;
};

/** An intended added or removed element: the observation and the link or citation that made it intended. */
export interface IntendedElement {
  observation: Observation;
  intentItemId: string;
}

/**
 * CLASS-018: the vertical space an added or removed element takes in the snapshot it exists in: its box
 * height, and that height plus its vertical margins when they were captured (margins may collapse with a
 * neighbour's, so both are candidates).
 */
export function elementHeights(o: Observation): number[] {
  const added = o.kind === 'added_element';
  const b = box(added ? o.facts.previewBox : o.facts.productionBox);
  if (!b) return [];
  const top = num(o.facts.marginTop);
  const bottom = num(o.facts.marginBottom);
  return top === null && bottom === null ? [b.height] : [b.height, b.height + (top ?? 0) + (bottom ?? 0)];
}

/** Whether the moved element contains or follows the cause, in the snapshot the cause exists in. */
function containsOrFollows(moved: Observation, cause: Observation): boolean {
  const added = cause.kind === 'added_element';
  const movedPath = str(added ? moved.facts.previewPath : moved.facts.productionPath);
  const movedIndex = num(added ? moved.facts.previewIndex : moved.facts.productionIndex);
  const causePath = str(cause.facts.path);
  const causeIndex = num(cause.facts.index);
  if (movedPath === null || movedIndex === null || causePath === null || causeIndex === null) return false;
  const contains = causePath.startsWith(movedPath + '/');
  const inside = movedPath.startsWith(causePath + '/');
  return contains || (movedIndex > causeIndex && !inside);
}

/**
 * CLASS-018: the intended element whose height explains this layout shift, as a link to that element's
 * intent item, or null. The shift must be vertical only; any other change of the same element must be a
 * resize by the same height (a container growing by the element it gained).
 */
export function consequenceLinkFor(o: Observation, intended: readonly IntendedElement[]): VerifiedLink | null {
  if (o.kind !== 'layout_shift' || o.deterministicFailure) return null;
  const dx = num(o.facts.dx);
  const dy = num(o.facts.dy);
  if (dx === null || dy === null || Math.abs(dx) > CONSEQUENCE_TOLERANCE_PX || dy === 0) return null;
  const others = Array.isArray(o.facts.alsoChanged) ? (o.facts.alsoChanged as unknown[]).map(rec) : [];
  for (const c of intended) {
    const cause = c.observation;
    if (cause.kind !== 'added_element' && cause.kind !== 'missing_element') continue;
    if (cause.id === o.id || cause.route !== o.route || cause.viewport !== o.viewport || cause.scenarioId !== o.scenarioId || cause.checkpoint !== o.checkpoint) continue;
    if (!containsOrFollows(o, cause)) continue;
    const heights = elementHeights(cause);
    const matches = (d: number) => heights.some((h) => Math.abs(Math.abs(d) - h) <= CONSEQUENCE_TOLERANCE_PX);
    if (!matches(dy)) continue;
    const othersExplained = others.every((x) => {
      const f = rec(x.facts);
      const dw = num(f.dw);
      const dh = num(f.dh);
      return x.kind === 'size_change' && dw !== null && dh !== null && Math.abs(dw) <= CONSEQUENCE_TOLERANCE_PX && matches(dh);
    });
    if (!othersExplained) continue;
    return brand({ method: 'consequence', intentItemId: c.intentItemId, quote: null, proposer: null, cause: cause.id });
  }
  return null;
}

/* -------------------------------------------------------------- CLASS-020 */

/** CLASS-020: what code made of one model proposal. */
export type LinkVerdict = { ok: true; link: VerifiedLink } | { ok: false; reason: string };

/** Whether `ref` names the difference's element: its selector exactly, or a long enough verbatim part of its text. */
export function elementInEvidence(ref: string, o: Observation): boolean {
  const r = ref.trim();
  if (o.selector !== null && r === o.selector.trim()) return true;
  const text = elementText(o);
  const n = normaliseLinkText(r);
  return text !== null && n.length >= MIN_LINK_TEXT_CHARS && n.split(' ').length >= MIN_LINK_TEXT_WORDS && containsWords(normaliseLinkText(text), n);
}

/**
 * CLASS-020: a model's link proposal becomes a link only when its quote occurs verbatim in the cited item's
 * quote (which is itself grounded in the author's text) and its element occurs in the finding's evidence,
 * and the item may speak for the difference. Otherwise the reason it was refused.
 */
export function verifyLinkProposal(p: IntentLinkProposal, ctx: LinkContext & { candidates: ReadonlyMap<string, Observation>; model: string }): LinkVerdict {
  const o = ctx.candidates.get(p.findingId);
  if (!o) return { ok: false, reason: 'unknown_finding' };
  if (o.deterministicFailure) return { ok: false, reason: 'deterministic_failure' };
  const item = ctx.intent?.items.find((i) => i.id === p.intentItemId);
  if (!item) return { ok: false, reason: 'intent_item_not_found' };
  if (quoteLength(p.quote) < MIN_MODEL_QUOTE_CHARS) return { ok: false, reason: 'quote_too_short' };
  if (item.quote === null || !containsWords(normaliseLinkText(item.quote), normaliseLinkText(p.quote))) return { ok: false, reason: 'quote_not_in_intent_item' };
  if (!elementInEvidence(p.elementRef, o)) return { ok: false, reason: 'element_not_in_finding' };
  const refusal = itemRefusal(item, o, ctx);
  if (refusal) return { ok: false, reason: refusal };
  return { ok: true, link: brand({ method: 'model', intentItemId: item.id, quote: p.quote, proposer: ctx.model, cause: null }) };
}

/* -------------------------------------------------------------- CLASS-019 */

/** CLASS-019: the recommended action for a difference production drift may explain. */
export const PRODUCTION_DRIFT_ACTION =
  "Production's commit is unknown, so this difference may come from a production deployment that differs from the base commit, not from this pull request. Set `environments.production.readiness.buildIdPath` so Yomorai can read which commit production runs.";

/** Added and removed lines of a patch (context lines and hunk headers excluded). */
const changedLines = (patch: string): string =>
  patch
    .split('\n')
    .filter((l) => (l.startsWith('+') && !l.startsWith('+++ ')) || (l.startsWith('-') && !l.startsWith('--- ')))
    .map((l) => l.slice(1))
    .join('\n');

/**
 * CLASS-019: whether a changed file can be seen to reach the element: the changed files are not known, its
 * route is in the change scope, the change may alter every route (or its scope is not recorded), a changed file's lines mention the element's
 * test id, id or text, or a changed file or component is named like the element. Conservative: anything
 * that might connect the change to the element counts.
 */
export function reachedByChange(o: Observation, intent: IntentRecord | null, pr: PullRequestText | null): boolean {
  // Without the changed files (a local review of two URLs, an unreadable diff) nothing shows the change is elsewhere.
  if (!pr || pr.files.length === 0) return true;
  const scope = intent?.changeScope;
  if (!scope || scope.global !== false) return true;
  if (scope.routes.includes(o.route)) return true;
  const element = elementWords(o);
  const named = (name: string) => words(name).some((w) => element.has(w));
  if (
    (intent?.affectedComponents ?? []).some(
      (c) =>
        (c.name !== null && named(c.name)) ||
        named(
          c.file
            .split('/')
            .at(-1)
            ?.replace(/\.[a-z0-9]+$/i, '') ?? '',
        ),
    )
  )
    return true;
  const { testId, id } = selectorIds(o.selector);
  const text = linkableText(o);
  for (const f of pr?.files ?? []) {
    if (
      named(
        f.path
          .split('/')
          .at(-1)
          ?.replace(/\.[a-z0-9]+$/i, '') ?? '',
      )
    )
      return true;
    if (f.patch === undefined) continue;
    const lines = changedLines(f.patch);
    if ((testId && lines.includes(testId)) || (id && lines.includes(id))) return true;
    if (text !== null && containsWords(normaliseLinkText(lines), text)) return true;
  }
  return false;
}

/** CLASS-019: whether any intent item names the element: by a component matching it, or by quoting its text. */
export function namedByIntent(o: Observation, intent: IntentRecord | null): boolean {
  const element = elementWords(o);
  const text = linkableText(o);
  return (intent?.items ?? []).some(
    (i) =>
      i.components.some((c) => words(c).some((w) => element.has(w))) ||
      (text !== null && (containsWords(normaliseLinkText(i.quote ?? ''), text) || containsWords(normaliseLinkText(i.statement), text))),
  );
}

/**
 * CLASS-019: production's commit is unknown and nothing in the pull request can be seen to reach or name
 * this element, so the difference may be production drift. Never for a deterministic failure (CLASS-011
 * keeps those) or for a difference that is not about an element.
 */
export function productionDrift(o: Observation, baseline: ReviewReport['baseline'], intent: IntentRecord | null, pr: PullRequestText | null): boolean {
  if (baseline !== 'unknown' || o.deterministicFailure || o.selector === null) return false;
  return !reachedByChange(o, intent, pr) && !namedByIntent(o, intent);
}

/* ------------------------------------------------------------ the steps */

/** What one linker call returned, or why it was not made or not answered (an evidence gap, never a guess). */
export type LinkCallResult = { ok: true; proposals: IntentLinkProposal[]; model: string } | { ok: false; code: string; message: string };

/** CLASS-020: one model proposal and what code made of it. */
export interface LinkProposalRecord {
  scenarioId: string;
  findingId: string;
  intentItemId: string;
  quote: string;
  elementRef: string;
  model: string;
  accepted: boolean;
  reason: string | null;
}

/** CLASS-020: a linker call that was not made (budget) or not answered. */
export interface SkippedLinkCall {
  scenarioId: string;
  checkpoint: string;
  differences: number;
  code: string;
  message: string;
}

export interface LinkStepsInput<D extends { classification: string; intentRef: string }> {
  observations: readonly Observation[];
  ctx: LinkContext;
  /** The gate for one observation with the link found for it (`decide`). */
  decideOne: (o: Observation, link: VerifiedLink | null) => D;
  /** The finding id the observation will get, which the linker answers with. */
  findingId: (o: Observation) => string;
  /** Whether a link could still change the outcome (complete evidence, no recorded cause, ...). */
  linkable: (o: Observation) => boolean;
  /**
   * CLASS-020: one call for one scenario's unlinked differences, made only within budget. Omitted: no linker.
   * Calls for different scenarios may run at once (`concurrency`).
   */
  propose?: (scenarioId: string, candidates: { findingId: string; observation: Observation }[]) => Promise<LinkCallResult>;
  concurrency?: number;
}

/**
 * CLASS-017..020, in order: text links; consequences of what is then intended; for each scenario, ONE
 * linker call about the differences still unlinked, whose proposals count only once verified; consequences
 * again. Returns the gate's decisions with every link, every proposal (accepted or refused) and every call
 * that was skipped. The order of results does not depend on the order the calls finish in.
 */
export async function linkAndDecide<D extends { classification: string; intentRef: string }>(
  input: LinkStepsInput<D>,
): Promise<{ decisions: D[]; links: Map<string, VerifiedLink>; proposals: LinkProposalRecord[]; skipped: SkippedLinkCall[] }> {
  const list = input.observations;
  const links = new Map<string, VerifiedLink>();
  for (const o of list) {
    const t = textLinkFor(o, input.ctx);
    if (t) links.set(o.id, t);
  }
  let decisions = list.map((o) => input.decideOne(o, links.get(o.id) ?? null));
  const addConsequences = () => {
    const intended: IntendedElement[] = list.flatMap((o, i) =>
      decisions[i]!.classification === 'intended_change' && decisions[i]!.intentRef !== 'none' ? [{ observation: o, intentItemId: decisions[i]!.intentRef }] : [],
    );
    let added = false;
    list.forEach((o, i) => {
      // Deterministic first: measured geometry replaces a model's link, never the other way round.
      const current = links.get(o.id);
      if (current ? current.method !== 'model' : decisions[i]!.classification === 'intended_change') return;
      const c = consequenceLinkFor(o, intended);
      if (c) {
        links.set(o.id, c);
        added = true;
      }
    });
    if (added) decisions = list.map((o) => input.decideOne(o, links.get(o.id) ?? null));
  };
  addConsequences();

  const proposals: LinkProposalRecord[] = [];
  const skipped: SkippedLinkCall[] = [];
  if (input.propose) {
    const open = list.filter((o, i) => decisions[i]!.classification !== 'intended_change' && !o.deterministicFailure && input.linkable(o));
    const byScenario = new Map<string, Observation[]>();
    for (const o of open) byScenario.set(o.scenarioId, [...(byScenario.get(o.scenarioId) ?? []), o]);
    const groups = [...byScenario.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const results: { scenarioId: string; sent: Observation[]; candidates: Map<string, Observation>; r: LinkCallResult }[] = new Array(groups.length);
    let next = 0;
    const lane = async () => {
      while (next < groups.length) {
        const index = next++;
        const [scenarioId, group] = groups[index]!;
        const sent = group.slice(0, MAX_LINK_CANDIDATES);
        const candidates = new Map(sent.map((o) => [input.findingId(o), o]));
        const r = await input.propose!(
          scenarioId,
          [...candidates].map(([findingId, observation]) => ({ findingId, observation })),
        );
        results[index] = { scenarioId, sent, candidates, r };
      }
    };
    await Promise.all(Array.from({ length: Math.min(groups.length, Math.max(1, input.concurrency ?? 1)) }, lane));
    for (const { scenarioId, sent, candidates, r } of results) {
      if (!r.ok) {
        skipped.push({ scenarioId, checkpoint: sent[0]!.checkpoint, differences: sent.length, code: r.code, message: r.message });
        continue;
      }
      for (const p of r.proposals) {
        const verdict = verifyLinkProposal(p, { ...input.ctx, candidates, model: r.model });
        const o = candidates.get(p.findingId);
        const fresh = verdict.ok && o !== undefined && !links.has(o.id);
        if (verdict.ok && fresh) links.set(o!.id, verdict.link);
        proposals.push({
          scenarioId,
          findingId: p.findingId,
          intentItemId: p.intentItemId,
          quote: p.quote,
          elementRef: p.elementRef,
          model: r.model,
          accepted: fresh,
          reason: verdict.ok ? (fresh ? null : 'already_linked') : verdict.reason,
        });
      }
    }
    decisions = list.map((o) => input.decideOne(o, links.get(o.id) ?? null));
    addConsequences();
  }
  return { decisions, links, proposals, skipped };
}
