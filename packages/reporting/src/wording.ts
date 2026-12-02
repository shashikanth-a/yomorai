/**
 * GH-011: text made readable before it is escaped. Pure and deterministic.
 *
 * - `decodeEntities`: HTML character references decoded exactly once, so `&amp;&amp;` reads `&&` and `&amp;lt;`
 *   reads `&lt;` (never `<`).
 * - `plainAuthorText`: what a pull request's author or a model wrote, as a reader sees it rendered: emphasis,
 *   inline code ticks, link and image syntax and HTML tags removed, entities decoded once. The result is still
 *   untrusted text and is escaped by `md` like any other (GH-003).
 * - `describeObservation`: an analysis summary in words ("The text “Free while in beta” appears in preview and
 *   not in production") instead of tag names ("P "Free while in beta" is visible in preview and absent in
 *   production"). The analysis keeps its own format for every other consumer; only the rendering changes.
 */

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  bull: '•',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  rarr: '→',
  larr: '←',
  deg: '°',
  euro: '€',
  pound: '£',
};

/** HTML character references decoded in one pass: what a decoded reference produces is never decoded again. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const hex = ref[1] === 'x' || ref[1] === 'X';
      const code = hex ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : whole;
    }
    return NAMED[ref.toLowerCase()] ?? whole;
  });
}

/**
 * Author or model text as it reads once rendered: `**bold**`, `__bold__`, `*em*`, `_em_`, `~~struck~~`,
 * `` `code` ``, `[text](url)`, `![alt](url)`, `<https://autolink>` and HTML tags lose their markup and keep their
 * words; character references are decoded once. Nothing here makes text safe: `md` escapes the result.
 */
export function plainAuthorText(text: string): string {
  let s = decodeEntities(String(text ?? ''));
  // Images and links keep their visible text.
  s = s.replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, '$1').replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1');
  // Reference-style links: [text][ref] keeps its text.
  s = s.replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1');
  // Autolinks keep their address; other tags are dropped.
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/gi, '$1').replace(/<\/?[A-Za-z][^>\n]*>/g, '');
  // Inline code keeps its text (any run of ticks).
  s = s.replace(/(`+)([^`\n]*?[^`\n ]?)\1(?!`)/g, (_, _ticks: string, body: string) => body.trim());
  // Paired emphasis markers, strongest first. A marker must touch a word on its inner side.
  for (const re of [/\*\*(?=\S)([^*\n]*?\S)\*\*/g, /__(?=\S)([^_\n]*?\S)__/g, /~~(?=\S)([^~\n]*?\S)~~/g]) s = s.replace(re, '$1');
  s = s.replace(/(^|[\s(“"'])\*(?=[A-Za-z])([^*\n]*?[A-Za-z.!?])\*(?=$|[\s).,;:!?”"'])/g, '$1$2');
  s = s.replace(/(^|[\s(“"'])_(?=[A-Za-z])([^_\n]*?[A-Za-z.!?])_(?=$|[\s).,;:!?”"'])/g, '$1$2');
  // A leading heading or quote marker is not part of the words.
  s = s.replace(/^\s*(?:#{1,6}\s+|>\s+)/, '');
  return s.replace(/\s+/g, ' ').trim();
}

/* --------------------------------------------------------- observations */

/** What a tag or role is to a reader, for an element that has text of its own. */
const TEXT_NOUNS: Record<string, string> = {
  a: 'link',
  link: 'link',
  button: 'button',
  img: 'image',
  image: 'image',
  svg: 'image',
  input: 'field',
  textbox: 'field',
  textarea: 'field',
  select: 'menu',
  combobox: 'menu',
  checkbox: 'checkbox',
  radio: 'option',
  option: 'option',
  li: 'list item',
  listitem: 'list item',
  ul: 'list',
  ol: 'list',
  list: 'list',
  table: 'table',
  heading: 'heading',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  label: 'label',
  note: 'note',
  alert: 'alert',
  status: 'status message',
  dialog: 'dialog',
  navigation: 'navigation',
  nav: 'navigation',
  banner: 'header',
  header: 'header',
  footer: 'footer',
  contentinfo: 'footer',
  form: 'form',
  section: 'section',
  region: 'section',
  article: 'article',
  figure: 'figure',
  video: 'video',
  tab: 'tab',
  menuitem: 'menu item',
  switch: 'switch',
  progressbar: 'progress bar',
};
/** Tags and roles whose text is just text to a reader. */
const PLAIN_TEXT = new Set([
  'p',
  'span',
  'div',
  'generic',
  'paragraph',
  'text',
  'statictext',
  'strong',
  'em',
  'b',
  'i',
  'small',
  'blockquote',
  'pre',
  'code',
  'td',
  'th',
  'dd',
  'dt',
  'none',
  'presentation',
]);
/** What a tag is to a reader when the element has no text. */
const BARE_NOUNS: Record<string, string> = { ...TEXT_NOUNS, div: 'block', span: 'inline element', p: 'paragraph', main: 'main content', aside: 'sidebar' };

/**
 * GH-011: ARIA roles as a reader names them. Older reports' breadcrumbs carry the raw role ("contentinfo",
 * "region") and an application's mount point ("Root (…)"); both are said in words, or left out.
 */
export const ROLE_WORDS: Record<string, string> = {
  contentinfo: 'footer',
  banner: 'header',
  complementary: 'sidebar',
  navigation: 'navigation',
  main: 'main content',
  region: 'section',
  form: 'form',
  search: 'search',
};

/** A mount point's id, which names no part of the page a reader sees. */
export const MOUNT_IDS = /^(root|app|__next|__nuxt|___gatsby|gatsby-focus-wrapper|svelte|q-app|main-app)$/i;

/** One breadcrumb segment with its role in words: `contentinfo` → `footer`, `region "Order summary"` → `section "Order summary"`. */
function plainSegment(segment: string): string {
  // Roles are written in lower case; a capitalised word ("Footer", "Section") is already a reader's word.
  const m = /^([a-z]+)(\s.*)?$/s.exec(segment);
  const word = m && Object.hasOwn(ROLE_WORDS, m[1]!) ? ROLE_WORDS[m[1]!]! : null;
  return word ? word + (m![2] ?? '') : segment;
}

/**
 * GH-011: a breadcrumb as a reader reads it: raw ARIA roles in words, and no segment for an application's mount
 * point ("Root (\"Checkout\")"), which names nothing the reader sees. Plain, untrusted text: the caller escapes.
 */
export function plainLocation(location: string): string {
  const parts = location.split(' › ');
  const kept = parts.filter((p, i) => i === 0 || i === parts.length - 1 || !/^Root(?: \(.*\))?$/s.test(p.trim()));
  return kept.map((p, i) => (i === 0 ? p : plainSegment(p.trim()))).join(' › ');
}

/** The last segment of a breadcrumb, when it names the element better than a tag ("content block (hero__content)"). */
function locatedElement(location: string | null | undefined): string | null {
  if (!location) return null;
  const last = plainLocation(location).split(' › ').at(-1)?.trim() ?? '';
  if (!last || location.split(' › ').length < 2 || /^element$/i.test(last)) return null;
  return last;
}

/** A node as the analysis describes it: `<div>` or `role "text"` (see analysis-dom's `describeNode`). */
function parseNode(node: string): { kind: string; text: string | null } | null {
  const bare = /^<([a-z][a-z0-9-]{0,30})>$/i.exec(node);
  if (bare) return { kind: bare[1]!.toLowerCase(), text: null };
  const named = /^([A-Za-z][A-Za-z0-9-]{0,30}) "(.*)"$/s.exec(node);
  if (named) return { kind: named[1]!.toLowerCase(), text: named[2]! };
  return null;
}

/** "the text “Free while in beta”", "the button “Pay”", "the content block (hero__content)", "a block". */
function nounPhrase(node: string, location: string | null | undefined): string | null {
  const parsed = parseNode(node);
  if (!parsed) return null;
  if (parsed.text !== null && parsed.text.trim()) {
    const noun = PLAIN_TEXT.has(parsed.kind) ? 'text' : (TEXT_NOUNS[parsed.kind] ?? (/^[a-z]+$/.test(parsed.kind) && parsed.kind.length <= 12 ? parsed.kind : 'element'));
    return `the ${noun} “${parsed.text}”`;
  }
  const located = locatedElement(location);
  if (located && !/^(element|block|inline element)$/i.test(located)) return 'the ' + located.replace(/"([^"]*)"/g, '“$1”');
  const noun = BARE_NOUNS[parsed.kind] ?? 'element';
  return (/^[aeiou]/.test(noun) ? 'an ' : 'a ') + noun;
}

/** "37.69px up" → "up about 38 px"; "24px down" → "down 24 px". */
function movement(direction: string): string {
  return direction
    .split(' and ')
    .map((part) => {
      const m = /^(-?\d+(?:\.\d+)?)px (up|down|left|right)$/.exec(part.trim());
      if (!m) return part;
      const n = Number(m[1]);
      return Number.isInteger(n) ? `${m[2]} ${n} px` : `${m[2]} about ${Math.round(n)} px`;
    })
    .join(' and ');
}

const plural = (n: number, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`;
const capital = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/**
 * GH-011: an analysis summary in a reader's words. The analysis formats it recognises (see analysis-visual's
 * structural summaries and analysis-dom's) are rephrased; anything else is returned unchanged for `humanize`.
 * The input and output are plain, untrusted text: the caller escapes.
 */
export function describeObservation(summary: string, kind: string, location?: string | null): string {
  // The engine's merge notes ("… (and 2 more elements with the same change)", "…; also spacing change") stay as
  // they are, after the rephrased summary.
  const tail = /( \(and \d+ more elements? with the same change\)|; also [a-z ,]+)$/.exec(summary.trim());
  const head = tail ? summary.trim().slice(0, -tail[1]!.length) : summary.trim();
  return rephrase(head, kind, location) + (tail ? tail[1]! : '');
}

function rephrase(s: string, kind: string, location?: string | null): string {
  const moved = /^(.+?) moved ((?:-?\d+(?:\.\d+)?px (?:up|down|left|right))(?: and -?\d+(?:\.\d+)?px (?:left|right))?)$/s.exec(s);
  if (moved) {
    const subject = nounPhrase(moved[1]!, location);
    if (subject) return `${capital(subject)} moved ${movement(moved[2]!)}`;
  }
  const presence = /^(.+?) is visible in (production|preview) and absent in (production|preview)$/s.exec(s);
  if (presence) {
    const subject = nounPhrase(presence[1]!, location);
    if (subject) return presence[2] === 'preview' ? `${capital(subject)} appears in preview and not in production` : `${capital(subject)} is in production and missing from preview`;
  }
  const resized = /^(.+?) changed size from (.+)$/s.exec(s);
  if (resized && kind === 'size_change') {
    const subject = nounPhrase(resized[1]!, location);
    if (subject) return `${capital(subject)} changed size from ${resized[2]!.replace(/(\d)×(\d)/g, '$1 × $2')} px`;
  }
  const styled = /^(Typography|Colour|Color|Spacing|Border radius|Style|Layout) of (.+?) changed: (.+)$/s.exec(s);
  if (styled) {
    const subject = nounPhrase(styled[2]!, location);
    if (subject) return `${styled[1]} of ${subject} changed: ${styled[3]}`;
  }
  const visibility = /^(.+?) is (visible|hidden) in production and (visible|hidden) in preview$/s.exec(s);
  if (visibility) {
    const subject = nounPhrase(visibility[1]!, location);
    if (subject) return `${capital(subject)} is ${visibility[2]} in production and ${visibility[3]} in preview`;
  }
  const counted = /^(\d+) non-semantic element\(s\) removed and (\d+) added in preview$/.exec(s);
  if (counted) {
    const removed = Number(counted[1]);
    const added = Number(counted[2]);
    const what = 'plain container element';
    if (removed === 0) return `Preview has ${plural(added, 'more ' + what)} (no role or text of its own) than production`;
    if (added === 0) return `Preview has ${plural(removed, 'fewer ' + what)} (no role or text of its own) than production`;
    return `${capital(plural(added, what))} (no role or text of its own) added and ${removed} removed in preview`;
  }
  const overlap = /^(.+?) \(position (\w+)\) overlaps (\d+) control\(s\) in preview that it does not overlap in production$/s.exec(s);
  if (overlap) {
    const subject = nounPhrase(overlap[1]!, location);
    const n = Number(overlap[3]);
    if (subject) return `${capital(subject)} (${overlap[2]} position) overlaps ${plural(n, 'control')} in preview but not in production`;
  }
  const retext = /^Text of .+? (changed from|renders differently:) "(.*)" (?:to|became) "(.*)"$/s.exec(s);
  if (retext) return retext[1] === 'changed from' ? `The text changed from “${retext[2]}” to “${retext[3]}”` : `The text “${retext[2]}” renders differently in preview, as “${retext[3]}”`;
  const pixels = /^Pixels differ at (\d+),(\d+) \((\d+)×(\d+)\)(; the same area also differs between two production captures| with no structural difference accounting for it)$/.exec(s);
  if (pixels) {
    // GH-011: the breadcrumb says where; coordinates mean nothing to a reader.
    const area = `A ${pixels[3]} × ${pixels[4]} px area looks different`;
    return pixels[5]!.startsWith(';') ? `${area}; it also differs between two captures of production` : `${area}, and no change in the page's structure explains it`;
  }
  // "Control button "Pay" is present in …": the node after a leading noun.
  const lead = /^(Control|Heading|Landmark) (.+?) is present in (production|preview) and absent in (production|preview)$/s.exec(s);
  if (lead) {
    const subject = nounPhrase(lead[2]!, location);
    if (subject) return lead[3] === 'preview' ? `${capital(subject)} appears in preview and not in production` : `${capital(subject)} is in production and missing from preview`;
  }
  return s;
}
