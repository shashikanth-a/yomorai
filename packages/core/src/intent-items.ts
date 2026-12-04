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

/**
 * CLASS-023: the fixed vocabulary that states each property class. A word states a class when it equals one of
 * `exact` or starts with one of `prefix`; a phrase when its words follow one another. Deliberately broad: an
 * author writes "darker", "brand teal", "roomier" or "pill buttons", and the gate must not fail closed on that.
 *
 * - colour: colo(u)r*, dark*, light*, bright*, shade*, tint*, hue*, contrast*, theme*, brand*, palette*,
 *   background*, foreground*, recolo(u)r*, rgb/hsl/oklch, common colour names, "dark mode"; a colour literal (#1f7a4d);
 * - typography: font*, bold*, italic*, uppercase, lowercase, typeface*, typograph*, heading(s), weight*, serif,
 *   kerning, "text size", "letter spacing", "line height";
 * - spacing: spac*, pad*, margin*, gap(s), tight*, loose*, roomy, roomier, compact*, dense*, airy, whitespace,
 *   gutter*, indent*, "breathing room";
 * - shape: round*, radius, radii, corner*, square*, pill*, border*, circular;
 * - accessibility: a11y, accessib*, contrast*, aria*, focus*, keyboard*, screenreader*, label*, role(s),
 *   landmark*, tabindex, wcag, alt, "screen reader", "alt text";
 * - size words (bigger, larger, smaller, wider, narrower, taller, shorter, size*) state spacing and typography,
 *   the two properties a size difference comes from;
 * - restyle words (restyle*, redesign*, refresh*, revamp*, polish*, "visual update", "design update", "new look")
 *   state colour, typography, spacing and shape, for the routes and components the item targets.
 */
interface Vocabulary {
  exact: readonly string[];
  prefix: readonly string[];
  phrases: readonly string[];
}
const COLOUR_NAMES =
  'red orange yellow green teal blue navy purple violet pink black white grey gray brown gold silver cyan magenta beige cream maroon indigo lime olive coral turquoise amber crimson';
const VOCABULARY: Readonly<Record<PropertyClass | 'size' | 'restyle', Vocabulary>> = {
  colour: {
    exact: ['hue', 'hues', 'rgb', 'rgba', 'hsl', 'hsla', 'oklch', 'colorway', ...COLOUR_NAMES.split(' '), ...COLOUR_NAMES.split(' ').map((c) => c + 's')],
    prefix: ['color', 'colour', 'recolor', 'recolour', 'dark', 'light', 'bright', 'shade', 'tint', 'contrast', 'theme', 'brand', 'palette', 'background', 'foreground'],
    phrases: ['dark mode'],
  },
  typography: {
    exact: ['italic', 'italics', 'uppercase', 'lowercase', 'heading', 'headings', 'serif', 'kerning'],
    prefix: ['font', 'bold', 'typeface', 'typograph', 'weight'],
    phrases: ['text size', 'letter spacing', 'line height'],
  },
  spacing: {
    exact: ['gap', 'gaps', 'roomy', 'roomier', 'airy', 'whitespace'],
    prefix: ['spac', 'pad', 'margin', 'tight', 'loose', 'compact', 'dense', 'gutter', 'indent'],
    phrases: ['breathing room'],
  },
  shape: {
    exact: ['radius', 'radii', 'circular'],
    prefix: ['round', 'corner', 'square', 'pill', 'border'],
    phrases: [],
  },
  accessibility: {
    exact: ['a11y', 'alt', 'role', 'roles', 'tabindex', 'wcag'],
    prefix: ['accessib', 'contrast', 'aria', 'focus', 'keyboard', 'screenreader', 'label', 'landmark'],
    phrases: ['screen reader', 'alt text'],
  },
  size: {
    exact: ['bigger', 'larger', 'smaller', 'wider', 'narrower', 'taller', 'shorter'],
    prefix: ['size'],
    phrases: [],
  },
  restyle: {
    exact: [],
    prefix: ['restyl', 'redesign', 'refresh', 'revamp', 'polish'],
    phrases: ['visual update', 'design update', 'new look'],
  },
};
const IMPLIES: Readonly<Record<keyof typeof VOCABULARY, readonly PropertyClass[]>> = {
  colour: ['colour'],
  typography: ['typography'],
  spacing: ['spacing'],
  shape: ['shape'],
  accessibility: ['accessibility'],
  size: ['spacing', 'typography'],
  restyle: ['colour', 'typography', 'spacing', 'shape'],
};

/** Words that deny what follows them within three words of the same clause ("no colour changes", "without spacing changes"). */
const NEGATE_BEFORE = new Set(['no', 'not', 'never', 'without', 'nothing', 'none', 'nor']);
/** Words that deny what precedes them within three words of the same clause ("colours unchanged"). */
const NEGATE_AFTER = new Set(['unchanged', 'untouched', 'intact', 'preserved']);
const NEGATION_WINDOW = 3;

/** Lower-case words of a text, camelCase and kebab-case split, "n't" read as "not". */
const plainWords = (text: string): string[] =>
  text
    .replace(/n['’]t\b/gi, ' not')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Clauses of a block: a negation reaches no further than its sentence, semicolon, comma or parenthesis. */
const clauses = (text: string): string[] => text.split(/[.;:!?,()[\]\n—–]+|\s-\s/).filter((c) => c.trim() !== '');

/** Which vocabulary entries start at word `i` (a phrase covers several words), with their length. */
function matchesAt(ws: readonly string[], i: number): { group: keyof typeof VOCABULARY; length: number }[] {
  const out: { group: keyof typeof VOCABULARY; length: number }[] = [];
  const w = ws[i]!;
  for (const [group, v] of Object.entries(VOCABULARY) as [keyof typeof VOCABULARY, Vocabulary][]) {
    for (const phrase of v.phrases) {
      const parts = phrase.split(' ');
      if (parts.every((p, k) => ws[i + k] === p)) out.push({ group, length: parts.length });
    }
    if (v.exact.includes(w) || v.prefix.some((p) => w.startsWith(p))) out.push({ group, length: 1 });
  }
  return out;
}

/**
 * CLASS-023: the property classes a block of the author's text states. Each vocabulary word or phrase counts
 * unless its own clause denies it: a negation within three words before it ("no colour changes") or one of
 * "unchanged", "untouched", "intact", "preserved" within three words after it ("colours unchanged"). A
 * negation elsewhere in the block ("No functional changes; colours updated") denies nothing else.
 */
export function statedClasses(text: string): Set<PropertyClass> {
  const out = new Set<PropertyClass>();
  for (const clause of clauses(text)) {
    const ws = plainWords(clause);
    for (let i = 0; i < ws.length; i++) {
      for (const m of matchesAt(ws, i)) {
        const before = ws.slice(Math.max(0, i - NEGATION_WINDOW), i);
        const after = ws.slice(i + m.length, i + m.length + NEGATION_WINDOW);
        if (before.some((x) => NEGATE_BEFORE.has(x)) || after.some((x) => NEGATE_AFTER.has(x))) continue;
        for (const c of IMPLIES[m.group]) out.add(c);
      }
    }
    // A colour literal (#6b6058) states a colour as plainly as the word does.
    if (/(^|[^\w&])#[0-9a-f]{3}([0-9a-f]{3})?([0-9a-f]{2})?\b/i.test(clause) && !plainWords(clause).some((x) => NEGATE_BEFORE.has(x))) out.add('colour');
  }
  return out;
}

/**
 * CLASS-023: the property classes the author's own words state for an item. An item grounded in the author's
 * text (title, description, labels) states what the author's blocks holding its quote state: the sentence or
 * list item the author wrote, not the model's paraphrase in a statement. An item grounded only in the diff
 * states what the diff does, which shows a cause, not an intent: it states a class only when the author says
 * so somewhere, in any block of the title, description or labels, or in a commit message (lenient by design:
 * the author need not name the changed file). Linked issues are not read.
 */
export function authorStatedClasses(item: IntentItem, origin: QuoteOrigin, pr: PullRequestText): Set<PropertyClass> {
  const quote = normaliseQuoteText(item.quote ?? '');
  const blocks = origin === 'diff' ? [...authorTextBlocks(pr), ...(pr.commitMessages ?? [])] : authorTextBlocks(pr).filter((b) => quote !== '' && normaliseQuoteText(b).includes(quote));
  const out = new Set<PropertyClass>();
  for (const block of blocks) for (const c of statedClasses(block)) out.add(c);
  return out;
}

/** CLASS-023: short and alternative names of common elements, each read as the canonical word(s). */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  btn: ['button'],
  cta: ['button', 'calltoaction'],
  calltoaction: ['button', 'calltoaction'],
  navigation: ['nav'],
  navbar: ['nav'],
  image: ['img'],
  images: ['img'],
  hdr: ['header'],
  ftr: ['footer'],
  dlg: ['dialog'],
  modal: ['dialog'],
};
const canonical = (w: string): readonly string[] => ALIASES[w] ?? [w];

/** CLASS-023: the words of a component or element name, camelCase split, aliases read canonically (`NavBtn` -> nav, button). */
export const componentWords = (name: string): string[] => words(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).flatMap(canonical);

/** Tailwind-style utility classes say how an element looks, not what it is (`px-4`, `md:flex`, `text-[13px]`, `hidden`). */
const UTILITY =
  /[:[\]/]|^-?(m|p)[trblxyse]?-|^(w|h|min-w|min-h|max-w|max-h|text|bg|border|rounded|gap|space|font|leading|tracking|shadow|opacity|z|top|left|right|bottom|inset|grid-cols|col|row|items|justify|self|place|order|ring|outline|fill|stroke|translate|scale|rotate|duration|ease|delay|cursor|select|overflow|object|aspect|basis|grow|shrink|flex)-|^(flex|grid|block|inline|inline-block|inline-flex|hidden|contents|relative|absolute|fixed|sticky|static|truncate|underline|italic|uppercase|lowercase|capitalize|container|sr-only|group|peer|transition)$/;

/**
 * A page's own name for an element (id, test id, class) as the words that identify it, or none. A Tailwind-style
 * utility names no element. A BEM or CSS-modules name keeps the part before `__` (`brand__sub` -> brand,
 * `Button_primary__x8f2` -> button, primary); a hashed part (`_x8f2`, `css-1x2y3z`) and any word with a digit are dropped.
 */
export function ownNameWords(v: unknown): string[] {
  if (typeof v !== 'string' || v.trim() === '' || UTILITY.test(v)) return [];
  const block = v.split('__')[0]!;
  return componentWords(block.replace(/[_-][a-z0-9]*\d[a-z0-9]*$/i, '')).filter((w) => !/\d/.test(w));
}

/** CLASS-023: a deterministic item (title, description, diff) speaks for its components; a model's list does not. */
const authoredTargets = (item: IntentItem): readonly string[] => (item.source === 'model' ? [] : item.components);

/**
 * CLASS-023: a design-token or global-style change, or an item stating one: its effect is wherever the token or
 * stylesheet is used, so its components are no element boundary. True when the change scope is style-only, the
 * item is the diff's stylesheet item, or the item's quote names a token (`--brand`), a theme or a stylesheet.
 */
export function tokenOrGlobalStyle(item: IntentItem, intent: IntentRecord | null): boolean {
  if (intent?.changeScope?.styleOnly === true) return true;
  if (item.source === 'diff' && item.categories.includes('visual') && /\.(css|scss|sass|less|styl|pcss)$/i.test(item.quote ?? '')) return true;
  return /(^|\s|`)--[a-z][\w-]*|\b(design )?tokens?\b|\btheme\b|\bglobal (style|stylesheet|css)s?\b|\.(css|scss|sass|less)\b/i.test(item.quote ?? '');
}

/**
 * CLASS-023: whether the observed element is within the item's stated targets: the item is a token or global-style
 * item, names no component the author or the diff gave it, or one of those components shares a word with the
 * element's identity: its recorded component, test id, id or tag (see `elementWords`), or the id, test id or
 * class names the page gives it (`facts.elementNames`, recorded from the DOM). Aliases count (`btn`, `nav`,
 * `modal`). An element code cannot identify is within no named target.
 */
export function elementWithinTargets(item: IntentItem, o: Pick<Observation, 'selector' | 'component' | 'facts'>, intent: IntentRecord | null): boolean {
  const targets = authoredTargets(item);
  if (targets.length === 0 || tokenOrGlobalStyle(item, intent)) return true;
  const element = new Set([...elementWords(o)].flatMap(canonical));
  const names = (o.facts as Record<string, unknown>)['elementNames'];
  if (names && typeof names === 'object') {
    const n = names as Record<string, unknown>;
    for (const name of [n['id'], n['testId'], ...(Array.isArray(n['classes']) ? n['classes'] : [])]) for (const w of ownNameWords(name)) element.add(w);
  }
  return targets.some((c) => componentWords(c).some((w) => element.has(w)));
}

/** CLASS-023: what the author is asked to describe, for each property class (also the reader's examples). */
export const PROPERTY_EXAMPLES: Readonly<Record<PropertyClass, string>> = {
  colour: "a colour change, e.g. 'colour', 'darker' or a hex value",
  spacing: "a spacing change, e.g. 'padding', 'margin' or 'tighter'",
  shape: "a shape change, e.g. 'rounded', 'radius' or 'pill'",
  typography: "a typography change, e.g. 'font', 'bold' or 'heading size'",
  accessibility: "an accessibility change, e.g. 'aria-label', 'focus' or 'screen reader'",
};
