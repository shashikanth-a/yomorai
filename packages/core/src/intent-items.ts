import type { IntentRecord, Observation } from '@yomorai/schemas';
import { MIN_MODEL_QUOTE_CHARS, quoteLength, quoteOrigin, type PullRequestText, type QuoteOrigin } from './quote.ts';

/**
 * Facts about intent items that both the classification gate (CLASS-013, CLASS-016) and the intent links
 * (CLASS-017..020) rely on. Kept in one place so the two cannot read an item differently.
 */

export type IntentItem = IntentRecord['items'][number];

/** Item kinds that say something must stay the same: they never justify a change. */
export const UNCHANGED_KINDS: ReadonlySet<string> = new Set(['must_remain_unchanged', 'invariant']);

/** INTENT-007: where an item's quote occurs, or null when it is missing, too short (model items) or not found. */
export function groundedOrigin(item: IntentItem, pr: PullRequestText | null): QuoteOrigin | null {
  if (!item.quote || !pr) return null;
  if (item.source === 'model' && quoteLength(item.quote) < MIN_MODEL_QUOTE_CHARS) return null;
  return quoteOrigin(item.quote, pr);
}

/**
 * CLASS-013: an invariant has an effect when it was derived deterministically, or, when a model inferred
 * it, when its own quote is grounded in the pull request. A model cannot block (or unblock) anything with
 * a restriction the author never wrote.
 */
export function invariantEffective(inv: IntentItem, pr: PullRequestText | null): boolean {
  return inv.source !== 'model' || groundedOrigin(inv, pr) !== null;
}

/**
 * An invariant is broad on routes when it names none, or names every route the change directly reaches:
 * listing all pages says "on any page" as much as listing none (a model wrote both for the same sentence).
 */
export function routeBroad(inv: IntentItem, intent: IntentRecord | null): boolean {
  if (inv.routes.length === 0) return true;
  const reached = (intent?.affectedRoutes ?? []).filter((r) => r.impact === 'direct').map((r) => r.path);
  return reached.length > 1 && reached.every((r) => inv.routes.includes(r));
}

/** Element tags too common to identify a component by. */
const GENERIC_TAGS = new Set(['div', 'span', 'section', 'main', 'body', 'html', 'article', 'aside', 'svg', 'img', 'path', 'li', 'ul', 'ol']);
export const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

/** The test id and the (non-generated) element id a selector names, when it names them. */
export function selectorIds(selector: string | null): { testId: string | null; id: string | null } {
  const sel = selector ?? '';
  const testId = /\[data-testid="([^"]*)"\]/.exec(sel);
  if (testId) return { testId: testId[1]!, id: null };
  const last =
    sel
      .split(/[/>\s]+/)
      .filter(Boolean)
      .at(-1) ?? '';
  const [, id = ''] = last.replace(/\[\d+\]$/, '').split('#');
  return { testId: null, id: id === '' ? null : id };
}

/**
 * Words that identify the element an observation is about: its recorded component, and from its selector
 * the test id, the element id and the tag of the last path segment (generic tags excluded).
 */
export function elementWords(o: Pick<Observation, 'selector' | 'component'>): Set<string> {
  const out = new Set<string>(o.component ? words(o.component) : []);
  const sel = o.selector ?? '';
  const testId = /\[data-testid="([^"]*)"\]/.exec(sel);
  if (testId) for (const w of words(testId[1]!)) out.add(w);
  else {
    const last =
      sel
        .split(/[/>\s]+/)
        .filter(Boolean)
        .at(-1) ?? '';
    const [tag = '', id = ''] = last.replace(/\[\d+\]$/, '').split('#');
    for (const w of words(id)) out.add(w);
    if (tag && !GENERIC_TAGS.has(tag.toLowerCase())) out.add(tag.toLowerCase());
  }
  return out;
}
