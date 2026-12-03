import type { Box, DomNode, DomSnapshot, ElementAnchor, Observation } from '@yomorai/schemas';
import { clip as clipText } from './observation.ts';

/**
 * GH-009: where on the page an observation is, in words a person recognises:
 *
 *   Home › Hero ("Map your codebase.") › note "Free while in beta…"
 *
 * page › the nearest section or landmark, named by its accessible name, its id or its first heading › the
 * element by role (or kind) and text. Computed from the DOM snapshot alone, deterministically. Null when the
 * element cannot be found. The result is plain, untrusted text: renderers escape it like any page text.
 */

const LANDMARK_TAGS: Record<string, string> = {
  header: 'Header',
  nav: 'Navigation',
  main: 'Main content',
  footer: 'Footer',
  aside: 'Sidebar',
  form: 'Form',
  section: 'Section',
  article: 'Article',
  dialog: 'Dialog',
};
const LANDMARK_ROLES: Record<string, string> = {
  banner: 'Header',
  navigation: 'Navigation',
  main: 'Main content',
  contentinfo: 'Footer',
  complementary: 'Sidebar',
  form: 'Form',
  region: 'Section',
  search: 'Search',
  dialog: 'Dialog',
  alertdialog: 'Dialog',
};
const ELEMENT_NOUNS: Record<string, string> = {
  a: 'link',
  button: 'button',
  img: 'image',
  svg: 'image',
  input: 'field',
  textarea: 'field',
  select: 'menu',
  p: 'text',
  span: 'text',
  li: 'list item',
  ul: 'list',
  ol: 'list',
  table: 'table',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  label: 'label',
  video: 'video',
  figure: 'figure',
  section: 'section',
  article: 'article',
  nav: 'navigation',
  header: 'header',
  footer: 'footer',
  main: 'main content',
  aside: 'sidebar',
  form: 'form',
  dialog: 'dialog',
};
/**
 * GH-011: an element's ARIA role as a reader names it. Roles a reader already says ("link", "button", "note")
 * are kept; the rest are put in words ("contentinfo" → "footer", "region" → "section").
 */
const ROLE_NOUNS: Record<string, string> = {
  contentinfo: 'footer',
  banner: 'header',
  complementary: 'sidebar',
  navigation: 'navigation',
  main: 'main content',
  region: 'section',
  form: 'form',
  search: 'search',
  img: 'image',
  listitem: 'list item',
  textbox: 'field',
  searchbox: 'search field',
  combobox: 'menu',
  spinbutton: 'number field',
  menuitem: 'menu item',
  menuitemcheckbox: 'menu item',
  menuitemradio: 'menu item',
  progressbar: 'progress bar',
  scrollbar: 'scroll bar',
  alertdialog: 'dialog',
  tabpanel: 'tab panel',
  tablist: 'tabs',
  gridcell: 'cell',
  columnheader: 'column header',
  rowheader: 'row header',
  treeitem: 'tree item',
  radiogroup: 'options',
  statictext: 'text',
  paragraph: 'text',
};
const roleNoun = (role: string): string => ROLE_NOUNS[role] ?? (/^[a-z]+$/.test(role) && role.length <= 12 ? role : 'element');

/** GH-011: an application's mount point ("root", "__next"): it names nothing on the page a reader sees. */
const MOUNT_ID = /^(root|app|__next|__nuxt|___gatsby|gatsby-focus-wrapper|svelte|q-app|main-app)$/i;

/** GH-011: observations about the whole page, placed on the page alone: no element is what changed. */
const PAGE_KINDS = new Set(['document_size_change', 'metric_regression', 'metric_improvement']);

const MAX_TEXT = 40;

const clip = (s: string, n = MAX_TEXT): string => clipText(s.replace(/\s+/g, ' ').trim(), n);
const quoted = (s: string): string => '"' + clip(s).replace(/"/g, "'") + '"';

/** "Home" for the root, otherwise the route itself. */
export function pageName(route: string): string {
  const path = route.split(/[?#]/)[0] ?? route;
  return path === '/' || path === '' ? 'Home' : path;
}

/**
 * GH-011, CLASS-022: the page a snapshot was taken on, as a route: the scenario's route unless the snapshot's URL
 * is on another path (a scenario that navigated). A deployment served under a base path (`baseUrl`, or a path the
 * route ends with) still matches its route.
 */
export function pageOf(route: string, dom: DomSnapshot | null, baseUrl?: string): string {
  if (!dom) return route;
  let path: string;
  try {
    path = new URL(dom.url).pathname;
  } catch {
    return route;
  }
  const strip = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  let base = '';
  try {
    base = baseUrl ? strip(new URL(baseUrl).pathname) : '';
  } catch {
    base = '';
  }
  if (base.length > 1 && (path === base || path.startsWith(base + '/'))) path = path.slice(base.length) || '/';
  const r = strip(route.split(/[?#]/)[0] ?? route);
  const p = strip(path);
  if (p === r || (r !== '/' && p.endsWith(r)) || r.includes(':')) return route;
  return p || '/';
}

/** "pricing-table" or "pricingTable" → "Pricing table". Ids that look generated are not used. */
function humanId(id: string | undefined): string | null {
  if (!id || MOUNT_ID.test(id) || id.length > 40 || /\d{3,}|^[a-z]{0,2}[-_:]?[0-9a-f]{6,}$|^:r/i.test(id)) return null;
  const words = id
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .trim()
    .toLowerCase();
  return /^[a-z][a-z ]*$/.test(words) ? words[0]!.toUpperCase() + words.slice(1) : null;
}

function landmarkLabel(n: DomNode): string | null {
  const role = n.attrs['role'] ?? n.role ?? '';
  const kind = LANDMARK_ROLES[role] ?? LANDMARK_TAGS[n.tag];
  if (kind) return kind;
  // A plain container with a meaningful id ("hero", "pricing") is a section to a reader.
  return humanId(n.attrs['id']) ? 'Section' : null;
}

function contains(outer: Box, inner: Box, tolerance = 1): boolean {
  return inner.x >= outer.x - tolerance && inner.y >= outer.y - tolerance && inner.x + inner.width <= outer.x + outer.width + tolerance && inner.y + inner.height <= outer.y + outer.height + tolerance;
}
const area = (b: Box) => b.width * b.height;

/** CLASS-020: what names an element in the page's own markup: its id, test id, class names and accessible name. */
export interface ElementNames {
  id: string | null;
  testId: string | null;
  classes: string[];
  name: string | null;
}

/** CLASS-020: the names of the element an observation is about, or null when it cannot be located. */
export function elementNamesOf(dom: DomSnapshot | null, target: { selector?: string | null; region?: Box | null }): ElementNames | null {
  if (!dom) return null;
  const n = locateNode(dom, target);
  if (!n) return null;
  return {
    id: n.attrs['id'] ?? null,
    testId: n.attrs['data-testid'] ?? null,
    classes: (n.attrs['class'] ?? '').split(/\s+/).filter(Boolean).slice(0, 20),
    name: n.name ?? null,
  };
}

/** The element an observation is about: by its recorded path, else the smallest visible element that holds the region. */
export function locateNode(dom: DomSnapshot, target: { selector?: string | null; region?: Box | null }): DomNode | null {
  const sel = target.selector ?? '';
  if (sel) {
    const byPath = dom.nodes.find((n) => n.path === sel);
    if (byPath) return byPath;
    const testId = /^\[data-testid="([^"]*)"\]$/.exec(sel)?.[1];
    if (testId !== undefined) {
      const hit = dom.nodes.find((n) => n.attrs['data-testid'] === testId);
      if (hit) return hit;
    }
    const tagId = /^([a-z0-9-]+)#([A-Za-z][\w-]*)$/.exec(sel);
    if (tagId) {
      const hit = dom.nodes.find((n) => n.tag === tagId[1] && n.attrs['id'] === tagId[2]);
      if (hit) return hit;
    }
  }
  const region = target.region;
  if (!region || region.width <= 0 || region.height <= 0) return null;
  let best: DomNode | null = null;
  for (const n of dom.nodes) {
    if (!n.visible || !n.box || n.tag === 'html' || n.tag === 'body') continue;
    if (!contains(n.box, region)) continue;
    if (!best || area(n.box) < area(best.box!) || (area(n.box) === area(best.box!) && n.depth > best.depth)) best = n;
  }
  return best;
}

function headingWithin(dom: DomSnapshot, ancestor: DomNode, byId: Map<number, DomNode>): DomNode | null {
  for (const n of dom.nodes) {
    if (!/^h[1-6]$/.test(n.tag) && n.role !== 'heading') continue;
    if (!(n.name ?? n.text).trim()) continue;
    for (let p = n.parent === null ? undefined : byId.get(n.parent); p; p = p.parent === null ? undefined : byId.get(p.parent)) if (p.id === ancestor.id) return n;
  }
  return null;
}

/** Tailwind-style utility prefixes: a class starting with one of these says how an element looks, not what it is. */
const UTILITY = new Set(
  (
    'flex grid items justify self place content text bg p px py pt pb pl pr ps pe m mx my mt mb ml mr ms me w h min max size gap space ' +
    'rounded border outline ring shadow font leading tracking relative absolute fixed sticky static block inline hidden overflow z top ' +
    'left right bottom inset order col row opacity transition duration ease delay animate transform scale rotate translate skew cursor ' +
    'select pointer sr not container aspect object list underline uppercase lowercase capitalize truncate whitespace break align fill ' +
    'stroke divide backdrop blur group peer prose float clear isolate mix shrink grow basis visible invisible antialiased italic ' +
    'decoration indent table caption accent appearance resize scroll snap touch will dark sm md lg xl js is has no'
  ).split(' '),
);
/** Words that already name a container, so no "block" is added after them. */
const CONTAINER_WORDS = new Set([
  'block',
  'wrapper',
  'container',
  'box',
  'card',
  'panel',
  'banner',
  'bar',
  'grid',
  'list',
  'row',
  'column',
  'group',
  'area',
  'section',
  'menu',
  'form',
  'header',
  'footer',
  'hero',
  'inner',
  'body',
  'content',
  'actions',
  'buttons',
  'cta',
  'note',
  'notice',
  'toolbar',
  'tile',
]);

/**
 * GH-011: a class name or id that says what the element is ("hero__content", "pricing-card", "heroInner"), or
 * null for utility classes ("flex", "mt-4", "md:grid"), generated names ("css-1x2y3z", "sc-AxjAm") and
 * modifiers. BEM modifiers (`--active`) are dropped.
 */
function meaningfulName(value: string): string | null {
  const v = value.replace(/--[\w-]*$/, '');
  if (!v || v.length > 40 || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(v) || /\d{2,}|[0-9a-f]{6,}/i.test(v)) return null;
  if (/^(css|sc|jsx|svelte|astro|emotion|styled|tw|chakra|mui|ant)[-_]/i.test(v)) return null;
  const first = v.split(/[-_]|(?<=[a-z])(?=[A-Z])/)[0]!.toLowerCase();
  if (!v.includes('__') && (UTILITY.has(first) || UTILITY.has(v.toLowerCase()))) return null;
  const words = v
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean);
  return words.length > 0 && words.every((w) => /^[A-Za-z]+\d?$/.test(w)) ? v : null;
}

/** "hero__content" → "content block (hero__content)"; "pricing-card" → "card (pricing-card)". */
function namedBlock(name: string): string {
  const last = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .at(-1)!
    .toLowerCase();
  return `${CONTAINER_WORDS.has(last) && last !== 'content' && last !== 'inner' && last !== 'hero' ? last : last + ' block'} (${name})`;
}

/** The first text inside an element, in document order: what a reader sees in it. */
function firstTextWithin(dom: DomSnapshot, ancestor: DomNode, byId: Map<number, DomNode>): string | null {
  for (const n of dom.nodes) {
    if (n.id === ancestor.id || !n.visible) continue;
    const text = (n.name ?? '').trim() || n.text.trim() || (n.attrs['alt'] ?? '').trim();
    if (!text) continue;
    for (let p = n.parent === null ? undefined : byId.get(n.parent); p; p = p.parent === null ? undefined : byId.get(p.parent)) if (p.id === ancestor.id) return text;
  }
  return null;
}

function elementLabel(n: DomNode, dom: DomSnapshot, byId: Map<number, DomNode>): string {
  const role = n.attrs['role'] ?? n.role;
  const named = role && role !== 'generic' && role !== 'none' && role !== 'presentation' ? roleNoun(role) : ELEMENT_NOUNS[n.tag];
  const text = (n.name ?? '').trim() || n.text.trim() || (n.attrs['alt'] ?? '').trim();
  if (named) return text ? `${named} ${quoted(text)}` : named;
  if (text) return `text ${quoted(text)}`;
  // GH-011: no role and no text of its own. Its class or id says what it is, else the text it holds; never a
  // bare "element".
  const name = [n.attrs['id'] ?? '', ...(n.attrs['class'] ?? '').split(/\s+/)].map(meaningfulName).find((x): x is string => x !== null);
  if (name) return namedBlock(name);
  const inside = firstTextWithin(dom, n, byId);
  return inside ? `block containing ${quoted(inside)}` : 'empty block';
}

/** The breadcrumb of one observation on one page, or null when its element cannot be found in the snapshot. */
export function locationOf(dom: DomSnapshot | null, route: string, target: { selector?: string | null; region?: Box | null }): string | null {
  if (!dom) return null;
  const node = locateNode(dom, target);
  if (!node) return null;
  const byId = new Map(dom.nodes.map((n) => [n.id, n]));
  const parts = [pageName(route)];
  for (let p = node.parent === null ? undefined : byId.get(node.parent); p; p = p.parent === null ? undefined : byId.get(p.parent)) {
    const kind = landmarkLabel(p);
    if (!kind) continue;
    const named = (p.attrs['aria-label'] ?? p.name ?? '').trim();
    const idName = humanId(p.attrs['id']);
    const heading = headingWithin(dom, p, byId);
    const label = idName && kind === 'Section' ? idName : kind;
    const detail = named || (heading && heading.id !== node.id ? (heading.name ?? heading.text) : '');
    parts.push(detail ? `${label} (${quoted(detail)})` : label);
    break;
  }
  parts.push(elementLabel(node, dom, byId));
  return parts.join(' › ');
}

/**
 * GH-009: how a link can point at the element on its page. `text` (and `textEnd` for long text) form a Text
 * Fragment (`#:~:text=`), used only when that text occurs in no other element of the captured page; otherwise
 * `id` is the nearest id an element or its ancestors carry; null when neither applies (the page URL alone).
 * Values are raw page text: a renderer encodes them.
 */
export type { ElementAnchor } from '@yomorai/schemas';

const words = (s: string) => s.replace(/\s+/g, ' ').trim();
const MAX_FRAGMENT_TEXT = 60;
const EDGE_WORDS = 4;

export function anchorOf(dom: DomSnapshot | null, target: { selector?: string | null; region?: Box | null }): ElementAnchor | null {
  if (!dom) return null;
  const node = locateNode(dom, target);
  if (!node) return null;
  const byId = new Map(dom.nodes.map((n) => [n.id, n]));
  const own = words(node.text || node.name || '');
  // How often a piece of text occurs in the page's elements' own text; a fragment must match exactly one place.
  const occurrences = (t: string) => {
    const needle = t.toLowerCase();
    let n = 0;
    for (const x of dom.nodes) {
      const hay = words(x.text).toLowerCase();
      let i = hay.indexOf(needle);
      while (i !== -1) {
        n++;
        i = hay.indexOf(needle, i + 1);
      }
    }
    return n;
  };
  let text: string | null = null;
  let textEnd: string | null = null;
  if (own.length >= 4 && !dom.truncated) {
    if (own.length <= MAX_FRAGMENT_TEXT) {
      if (occurrences(own) === 1) text = own;
    } else {
      const parts = own.split(' ');
      const start = parts.slice(0, EDGE_WORDS).join(' ');
      const end = parts.slice(-EDGE_WORDS).join(' ');
      if (parts.length > EDGE_WORDS * 2 && start.length >= 4 && occurrences(start) === 1 && occurrences(end) >= 1) {
        text = start;
        textEnd = end;
      }
    }
  }
  let id: string | null = null;
  for (let p: DomNode | undefined = node; p; p = p.parent === null ? undefined : byId.get(p.parent)) {
    const v = p.attrs['id'];
    // A mount point holds the whole page: linking to it is linking to the page.
    if (v && /^[A-Za-z][\w-]{0,63}$/.test(v) && !MOUNT_ID.test(v)) {
      id = v;
      break;
    }
  }
  return { text, textEnd, id };
}

/**
 * GH-009, CLASS-020: an observation placed on its page: its breadcrumb location and its anchors on each
 * deployment when it has no location yet, and, whether or not it has one, the element's own names
 * (`facts.elementNames`: id, test id, classes, accessible name), which a model's link must share a word with.
 * The names stay out of every model prompt (`projectFacts`). `productionRegion` is where production is searched
 * when the selector does not find it (the analysis's production box, else the observation's region).
 */
export function placeObservation(o: Observation, route: string, preview: DomSnapshot | null, production: DomSnapshot | null, productionRegion: Box | null): Observation {
  const names = o.facts['elementNames'] ? null : (elementNamesOf(preview, o) ?? elementNamesOf(production, { selector: o.selector, region: productionRegion }));
  const named = names ? { ...o, facts: { ...o.facts, elementNames: names } } : o;
  if (o.location) return named;
  // GH-011: a scenario that navigates ends on another page than the one it started on; the snapshot says which.
  const page = pageOf(route, preview ?? production);
  const onPage = page === route ? named : { ...named, facts: { ...named.facts, page } };
  if (PAGE_KINDS.has(o.kind)) return { ...onPage, location: pageName(page) };
  const location = locationOf(preview, page, o) ?? locationOf(production, page, o);
  const prev = anchorOf(preview, o);
  const prod = anchorOf(production, { selector: o.selector, region: productionRegion });
  return {
    ...onPage,
    ...(location ? { location } : {}),
    ...(prev || prod ? { anchors: { ...(prod ? { production: prod } : {}), ...(prev ? { preview: prev } : {}) } } : {}),
  };
}
