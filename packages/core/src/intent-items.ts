import type { IntentRecord, Observation } from '@yomorai/schemas';
import { authorTextBlocks, MIN_MODEL_QUOTE_CHARS, normaliseQuoteText, quoteLength, quoteOrigin, type PullRequestText, type QuoteOrigin } from './quote.ts';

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

/* ------------------------------------------------------------- CLASS-023 */

/**
 * CLASS-023: the property class a difference changes, when it is one an intent item has to state: the four
 * style properties the visual analysis compares (colour, spacing, border radius, typography) and any change to
 * accessibility semantics. Null for every other kind (an element added or removed, a layout shift, a text or
 * pixel change), which the item's route, category and element targets alone decide.
 */
export type PropertyClass = 'colour' | 'spacing' | 'shape' | 'typography' | 'accessibility';

const KIND_CLASS: Readonly<Record<string, PropertyClass>> = {
  colour_change: 'colour',
  spacing_change: 'spacing',
  border_radius_change: 'shape',
  typography_change: 'typography',
};

export function propertyClass(o: Pick<Observation, 'kind' | 'category'>): PropertyClass | null {
  return KIND_CLASS[o.kind] ?? (o.category === 'accessibility' ? 'accessibility' : null);
}

/** CLASS-023: the words that state each property class. Fixed, so the same text always states the same classes. */
const PROPERTY_WORDS: Readonly<Record<PropertyClass, ReadonlySet<string>>> = {
  colour: new Set(
    'color colors colour colours colored coloured recolor recolour palette hue hues tint tints shade shades contrast background backgrounds foreground theme themes rgb rgba hsl hsla oklch'.split(' '),
  ),
  spacing: new Set('spacing padding paddings margin margins space spaces gap gaps gutter gutters whitespace indent indentation inset'.split(' ')),
  shape: new Set('radius radii rounded round rounder pill pills corner corners circular'.split(' ')),
  typography: new Set('font fonts typeface typefaces typography typographic bold italic weight serif kerning'.split(' ')),
  accessibility: new Set(
    'aria accessible accessibility a11y screen reader screenreader label labels labelled labeled role roles alt focus focusable keyboard tabindex landmark landmarks heading headings contrast wcag'.split(
      ' ',
    ),
  ),
};

/** Words that make a block deny or withdraw what it mentions ("No colour changes"), so it states no class. */
const NEGATION = new Set(['no', 'not', 'never', 'without', 'nothing', 'unchanged', 'none']);

/** Lower-case words of a text, camelCase and kebab-case split. */
const plainWords = (text: string): string[] =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The property classes a block of the author's text states; a negating block states none. */
export function statedClasses(text: string): Set<PropertyClass> {
  const ws = plainWords(text);
  const out = new Set<PropertyClass>();
  if (ws.some((w) => NEGATION.has(w)) || /n['\u2019]t\b/i.test(text)) return out;
  for (const [cls, vocabulary] of Object.entries(PROPERTY_WORDS) as [PropertyClass, ReadonlySet<string>][]) if (ws.some((w) => vocabulary.has(w))) out.add(cls);
  // A colour literal (#6b6058) states a colour as plainly as the word does.
  if (/(^|[^\w&])#[0-9a-f]{3}([0-9a-f]{3})?([0-9a-f]{2})?\b/i.test(text)) out.add('colour');
  return out;
}

/**
 * CLASS-023: the property classes the author's own words state for an item. An item grounded in the author's
 * text (title, description, labels) states what the author's blocks holding its quote state: the sentence or
 * list item the author wrote, not the model's paraphrase in a statement. An item grounded only in the diff
 * states what the diff does, which shows a cause, not an intent: it states a class only when some block of
 * the author's text does.
 */
export function authorStatedClasses(item: IntentItem, origin: QuoteOrigin, pr: PullRequestText): Set<PropertyClass> {
  const quote = normaliseQuoteText(item.quote ?? '');
  const blocks = authorTextBlocks(pr).filter((b) => origin === 'diff' || (quote !== '' && normaliseQuoteText(b).includes(quote)));
  const out = new Set<PropertyClass>();
  for (const block of blocks) for (const c of statedClasses(block)) out.add(c);
  return out;
}

/** CLASS-023: the words of a component name, camelCase split (`FiltersDialog` -> filters, dialog). */
export const componentWords = (name: string): string[] => words(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));

/** A page's own name for an element (id, test id, class), unless generated (a digit or a CSS-modules `__` part). */
const ownName = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' && !/\d/.test(v) && !v.includes('__') ? v : null);

/**
 * CLASS-023: whether the observed element is within the item's stated targets: the item names no component
 * (it speaks for the whole of its routes), or a component of the item shares a word with the element's
 * identity: its recorded component, test id, id or tag (see `elementWords`), or the id, test id or class
 * names the page gives it (`facts.elementNames`, recorded from the DOM). An element code cannot identify is
 * within no named target.
 */
export function elementWithinTargets(item: IntentItem, o: Pick<Observation, 'selector' | 'component' | 'facts'>): boolean {
  if (item.components.length === 0) return true;
  const element = elementWords(o);
  const names = (o.facts as Record<string, unknown>)['elementNames'];
  if (names && typeof names === 'object') {
    const n = names as Record<string, unknown>;
    const own = [n['id'], n['testId'], ...(Array.isArray(n['classes']) ? n['classes'] : [])].map(ownName);
    for (const name of own) if (name !== null) for (const w of componentWords(name)) element.add(w);
  }
  return item.components.some((c) => componentWords(c).some((w) => element.has(w)));
}
