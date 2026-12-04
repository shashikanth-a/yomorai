/**
 * The single consolidated pull-request comment (GH-002) and the Markdown body
 * shared with the check run. Pure string building: no I/O, no platform APIs.
 *
 * GH-009: written for a person. In order:
 *   0. a waiting-for-approval block, when the review waits (rendered by `waitingSection`, GH-006);
 *   1. one verdict sentence that agrees with the counts and the check's conclusion;
 *   2. "Needs your attention": unexpected and undecided changes, merged across viewports, each located by a
 *      breadcrumb (page › section › element), with production and preview crops (GH-008);
 *   3. "As intended": a short list, collapsed when long;
 *   4. "Also in this PR, not in the description": what the intent analysis found only in the diff;
 *   5. a collapsed "Details": counts, other differences, pages not checked (one line per reason), evidence
 *      gaps, intent, how it was checked, performance, and how it was decided: the models (named once), what
 *      configuration kept out of the comparison, and any requested analysis that did not complete. Cost and test
 *      candidates are in the CLI, HTML and dashboard reports, not here.
 *
 * GH-003: every value that originates from the pull request, the pages or a
 * model is passed through `md` or `code`. The only raw HTML is the fixed
 * `<details>` and `<summary>` wrappers written here. Image URLs are the
 * deployment's own capability URLs, validated by `safeUrl`.
 */
import { originAllowed, type EvidenceGap, type Finding, type IntentDiagnostic, type IntentItem, type ReviewReport, type Scenario, type SpendView, type UndescribedChange } from '@yomorai/schemas';
import { code, findingLink, link, md, modelName, reviewLink, safeUrl, type LinkOptions } from './markdown.ts';
import { classificationLabel, formatDelta, formatNumber, perfVerdictLabel, plural, scenarioStatusLabel, scenarioSummary, severityLabel, shortSha, viewOf, type ReportView } from './model.ts';
import { describeObservation, plainAuthorText, plainLocation } from './wording.ts';

/** Below GitHub's comment limit, with room for the hidden marker appended on publication. */
export const COMMENT_MAX_LENGTH = 60_000;

/** GH-008: the capability URLs of one finding's crops. */
export interface FindingImages {
  production: string | null;
  preview: string;
}

export interface CommentOptions extends LinkOptions {
  /** Upper bound on the rendered length. Defaults to `COMMENT_MAX_LENGTH`. */
  maxLength?: number;
  /**
   * BUDGET-008: the optional cost footer (`report.costFooter`, off by default): the review's estimated
   * spend by category, the price table and its date, and the statement that the provider's billing is
   * authoritative. Absent: no footer.
   */
  spend?: SpendView | null;
  /** GH-008: crops by finding id. Absent: links only. */
  images?: Record<string, FindingImages> | null;
}

/** How much of the bounded lists and texts to show; lowered when the comment would be too long. */
interface Caps {
  list: number;
  text: number;
}
const CAP_LEVELS: Caps[] = [
  { list: 25, text: 500 },
  { list: 10, text: 300 },
  { list: 4, text: 160 },
  { list: 1, text: 80 },
  { list: 0, text: 60 },
];
/** More intended items than this are listed collapsed. */
const INTENDED_OPEN_MAX = 5;

type Mode = 'comment' | 'check';

const CATEGORY_TEXT: Record<string, string> = { visual: 'visual', dom: 'DOM', accessibility: 'accessibility', functional: 'functional', performance: 'performance', runtime: 'runtime' };
const categoryText = (c: string): string => CATEGORY_TEXT[c] ?? md(c, 40);
const ENVIRONMENT_TEXT: Record<string, string> = { production: 'production', preview: 'preview' };
const INTENT_KIND_TEXT: Record<string, string> = {
  intended_change: 'intended change',
  expected_visual_change: 'expected visual change',
  expected_functional_change: 'expected functional change',
  must_remain_unchanged: 'must remain unchanged',
  invariant: 'invariant',
};
const STATUS_TEXT: Record<string, string> = { completed: 'completed', partial: 'partial', failed: 'failed', not_requested: 'not requested', skipped: 'skipped', pending: 'pending' };
const CLASSIFICATION_WORDS: Record<string, string> = {
  intended_change: 'an intended change',
  unintended_change: 'an unintended change',
  confirmed_regression: 'a regression',
  inconclusive: 'undecided',
  environmental_difference: 'an environmental difference',
};

function capped<T>(items: readonly T[], cap: number, render: (item: T) => string, noun: string): string[] {
  const lines = items.slice(0, cap).map(render);
  if (items.length > cap) lines.push(cap === 0 ? `- ${items.length} ${noun}; the full list is in the dashboard` : `- …and ${items.length - cap} more`);
  return lines;
}

/** "desktop-1440" → "desktop". Unknown profile ids are shown as they are. */
export function viewportWord(id: string): string {
  const m = /^(desktop|laptop|tablet|mobile|phone|wide)(?:[-_]\d+)?$/i.exec(id);
  return m ? m[1]!.toLowerCase() : md(id, 40);
}

const andList = (items: readonly string[]): string => (items.length <= 1 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1));

/**
 * Words that already say a number is approximate; a rounded number after one gets no second "about". Shared with
 * the hygiene check, which flags an approximation said twice.
 */
export const HEDGE_WORDS: readonly string[] = ['about', 'approximately', 'approx.', 'approx', 'roughly', 'around', 'nearly', 'almost', 'circa', 'some'];
/** `HEDGE_WORDS` as a pattern. */
export const HEDGE = `(?:${HEDGE_WORDS.map((w) => w.replace('.', '\\.')).join('|')})`;
/**
 * GH-011: "~38", "≈ 38", "about ~38" → "about 38"; an approximation is said once, in words (no `~` to escape). A
 * tilde inside a word or a path ("HEAD~2", "backup~1", "dir/~2") is not one, nor is a version range ("~1.2.3",
 * "~1.x", "~1.2" without a unit or quantity) or a file name ("~3.js"): `approximationAt` decides the rest from the words before it.
 */
/**
 * What may follow a decimal after a tilde for it to be an approximation ("~2.5x", "~0.5 of the viewport", "~1.5
 * lines"); a bare "~1.2" stays as written, since it may be a version range. Fail-safe: an unlisted word keeps the sign.
 */
const QUANTITY = 'px|em|rem|vh|vw|ms|s|sec|seconds?|minutes?|kb|mb|gb|x|times|fold|of|lines?|rows?|columns?|items?|screens?|viewports?|characters?|words?|percent';
const TILDE_NUMBER = new RegExp(
  String.raw`(\b${HEDGE}\s+)?(?<![\w~/.\\-])(?:≈|~(?!\d+\.\d+\.\d|\d+\.x\b|\d+\.\d+(?!\d|\s?(?:(?:${QUANTITY})\b|%))))(\s?)(?=[-+]?\d)(?![-+]?\d+(?:[\w.-]*\/|\.[a-z]\w*\b))`,
  'gi',
);
/** Words before a tilde that make it a version range ("version ~2", "use ~2 of lodash"), never an approximation. */
const VERSION_WORDS =
  /\b(?:v|versions?|semver|range|ranges|use|uses|using|used|pin|pins|pinned|install|installs|installed|upgrade|upgrades|upgraded|bump|bumps|bumped|require|requires|required|depend|depends|dependency|dependencies)\s*$/i;
/** Whether the tilde at `at` in `text` (no hedge word before it) says a number is approximate. */
function approximationAt(text: string, at: number, spaced: boolean): boolean {
  const before = text.slice(Math.max(0, at - 40), at);
  if (VERSION_WORDS.test(before)) return false;
  // "a ~ 5", "x ~ 3": a relation between a variable and a number, not a hedge.
  return !(spaced && /(?:^|[^\p{L}\p{N}])\p{L}\s+$/u.test(before));
}
/** A fractional pixel value, with the hedge word before it when there is one; never part of a version ("v1.2.3px"). */
const FRACTIONAL_PX = new RegExp(String.raw`(\b${HEDGE}\s+)?(?<![\w.])(-?\d+\.\d+)\s?px\b`, 'gi');

/** An approximation sign before a number said in words, outside code spans; a tilde that is not one is kept. */
function sayApproximations(text: string): string {
  return outsideCodeSpans(text, (part) =>
    part.replace(TILDE_NUMBER, (sign: string, hedge: string | undefined, space: string, at: number, all: string) => (hedge ? hedge : approximationAt(all, at, space !== '') ? 'about ' : sign)),
  );
}

const outsideCodeSpans = (text: string, f: (part: string) => string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : f(part)))
    .join('');

/** Whether `text` (unescaped) keeps an approximation sign that `humanize` would say in words: for the hygiene check. */
export function keepsApproximationSign(text: string): boolean {
  return sayApproximations(text) !== text;
}

/**
 * Text produced by analysis, made readable before escaping (GH-009): an approximation sign before a number said
 * in words ("~37.69px" → "about 38 px"), fractional pixels rounded ("37.69px" → "about 38 px", but "roughly
 * 37.69px" → "roughly 38 px": never a second hedge), bare tag names named in words ("<div>" → "a block"), and DOM
 * paths ("body/div[2]/p") replaced, since the breadcrumb says where the element is. Each rewrite replaces a whole
 * phrase with its article, never part of one. Deterministic.
 */
export function humanize(text: string): string {
  return (
    outsideCodeSpans(sayApproximations(text), (part) =>
      part.replace(FRACTIONAL_PX, (_, hedge: string | undefined, n: string) => `${hedge ?? 'about '}${Math.round(Number(n))} px`).replace(/(?<![\w.])(\d+)px\b/g, '$1 px'),
    )
      .replace(/\b(\d+) ([a-z]+)\(s\)(?: (were|are|have)\b)?/g, (_, n: string, noun: string, verb?: string) => {
        const one = n === '1';
        const said = verb ? ' ' + (one ? ({ were: 'was', are: 'is', have: 'has' } as Record<string, string>)[verb] : verb) : '';
        return `${n} ${noun}${one ? '' : 's'}${said}`;
      })
      // SCEN-004's note ("steps 6 activate a destructive control …"), in grammatical words.
      .replace(/\bsteps (\d+(?:, \d+)*) activate a destructive control and are not executed in production\b/g, (_, list: string) => {
        const n = list.split(', ');
        return n.length === 1
          ? `step ${n[0]} would activate a destructive control, so it was not run in production`
          : `steps ${andList(n)} would activate a destructive control, so they were not run in production`;
      })
      // The article before a tag or a path is part of the phrase replaced ("the <div> element" → "the block").
      .replace(/(\b(?:the|a|an)\s+)?<\/?([a-z][a-z0-9-]{0,20})>(\s+(?:element|tag)\b)?/gi, (_, article: string | undefined, tag: string) => {
        const words = TAG_WORDS[tag.toLowerCase()] ?? 'an element';
        return /^the\s/i.test(article ?? '') ? article!.slice(0, 3) + words.replace(/^(?:a|an|the) /, ' ') : article && /^[A-Z]/.test(article) ? capital(words) : words;
      })
      .replace(/(\b(?:the|a|an)\s+)?\b(?:html|body)(?:\/[a-z][a-z0-9-]*(?:\[\d+\])?)+/gi, (_, article?: string) => (article && /^[A-Z]/.test(article) ? 'The element' : 'the element'))
  );
}
/** A bare tag in analysis text, in words (GH-011): "a block", never "div element". */
const TAG_WORDS: Record<string, string> = {
  div: 'a block',
  span: 'an inline element',
  p: 'a paragraph',
  section: 'a section',
  a: 'a link',
  button: 'a button',
  img: 'an image',
  svg: 'an image',
  ul: 'a list',
  ol: 'a list',
  li: 'a list item',
  nav: 'the navigation',
  header: 'the header',
  footer: 'the footer',
  main: 'the main content',
  form: 'a form',
  input: 'a field',
  label: 'a label',
  h1: 'a heading',
  h2: 'a heading',
  h3: 'a heading',
  h4: 'a heading',
  h5: 'a heading',
  h6: 'a heading',
};
/** Analysis text, shortened at a word (never mid-word, GH-009), then escaped. */
const prose = (text: string, max: number): string => md(clipWords(humanize(text), max), max * 2);
/** Sentences from analysis and models, each ending once with a full stop. */
const sentence = (text: string, max: number): string => {
  const t = prose(text.trim().replace(/[\s.;,:]+$/, ''), max);
  return t ? t[0]!.toUpperCase() + t.slice(1) + (/[.!?…]$/.test(t) ? '' : '.') : '';
};
/** GH-011: what an author or a model wrote, as it reads rendered (no Markdown syntax, entities decoded once). */
const authored = (text: string, max: number): string => sentence(plainAuthorText(text), max);
/** GH-011: what was observed, in a reader's words. */
const observed = (f: Finding, max: number): string => sentence(describeObservation(f.observation.summary, f.observation.kind, f.observation.location), max);

/* -------------------------------------------------------------- grouping */

/** One change as a person sees it: the same element and difference on several viewports is one item. */
interface Group {
  key: string;
  findings: Finding[];
  lead: Finding;
  viewports: string[];
  /** CLASS-021: DOM counts made only of this change's elements, shown on its line rather than as changes of their own. */
  folded: Finding[];
}

/**
 * Two findings are one change when they differ only by viewport: same classification, category, kind, route,
 * element and description. Measurements may differ between viewports, so the numbers of a visual description
 * are not compared; every other description must match exactly.
 */
function groupKey(f: Finding): string {
  const o = f.observation;
  // "16 px" on one viewport and "about 16 px" on another are the same measurement, rounded.
  const summary =
    f.category === 'visual'
      ? humanize(o.summary)
          .replace(/\babout (?=\d)/g, '')
          .replace(/\d+(\.\d+)?/g, '#')
      : o.summary;
  return [f.classification, f.category, o.kind, f.route, o.location ?? o.selector ?? '', summary].join('|');
}

function groupFindings(findings: readonly Finding[]): Group[] {
  const groups: Group[] = [];
  const open = new Map<string, Group>();
  for (const f of findings) {
    const key = groupKey(f);
    const g = open.get(key);
    // A second finding on the same viewport is a separate change, never merged away.
    if (g && !g.viewports.includes(f.viewport)) {
      g.findings.push(f);
      g.viewports.push(f.viewport);
      continue;
    }
    const created: Group = { key, findings: [f], lead: f, viewports: [f.viewport], folded: [] };
    groups.push(created);
    open.set(key, created);
  }
  return groups;
}

/** CLASS-021: an intended DOM count made only of the elements of an intended addition, linked to it as its aggregate. */
const isAggregateCount = (f: Finding): boolean =>
  f.classification === 'intended_change' && f.observation.kind === 'structure_change' && f.intentLink?.method === 'aggregate' && Boolean(f.intentLink.cause);

/**
 * Intended changes as a reader counts them (GH-011, CLASS-021): a DOM count that counts only an intended addition's
 * elements is part of that addition, so it is folded into the addition's line, and its findings are listed with
 * the addition's evidence. A count whose cause is not among the intended findings keeps a line of its own.
 */
function intendedGroups(findings: readonly Finding[]): Group[] {
  const intended = findings.filter((f) => f.classification === 'intended_change');
  const causes = new Map(intended.filter((f) => !isAggregateCount(f)).map((f) => [f.observation.id, f]));
  const folded = intended.filter((f) => isAggregateCount(f) && causes.has(f.intentLink!.cause!));
  const groups = groupFindings(intended.filter((f) => !folded.includes(f)));
  for (const f of folded) {
    const cause = causes.get(f.intentLink!.cause!)!;
    groups.find((g) => g.findings.includes(cause))!.folded.push(f);
  }
  return groups;
}

const findingCount = (groups: readonly Group[]): number => groups.reduce((n, g) => n + g.findings.length + g.folded.length, 0);
/** A finding id as text: generated ids (`F-001`) as they are, anything else escaped. */
const idText = (id: string): string => (/^[A-Z]{1,3}-\d{1,6}$/.test(id) ? id : md(id, 64));
/**
 * GH-011: a change's findings as a reader can use them: a link to each finding's evidence in the dashboard,
 * labelled by viewport ("[desktop F-002](…) · [mobile F-005](…)"), or the plain ids when no dashboard URL is
 * known. Every finding id appears either way (RUNTIME-003, DOM-004 accounting).
 */
function findingRefs(g: Group, report: ReviewReport, opts: LinkOptions): string {
  const refs = (list: readonly Finding[]): string => {
    const urls = list.map((x) => findingLink(report.reviewId, x.id, opts));
    if (urls.every((u): u is string => u !== null)) return list.map((x, i) => `[${viewportWord(x.viewport)} ${idText(x.id)}](${urls[i]})`).join(' · ');
    return list.map((x) => code(x.id, 64)).join(', ');
  };
  // CLASS-021: the DOM counts folded into this change follow its own findings, labelled as what they are.
  return refs(g.findings) + (g.folded.length ? '; DOM count: ' + refs(g.folded) : '');
}

const capital = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** GH-011: the element a change is about, by the last part of its breadcrumb ("Text “Free while in beta…”"), else its page. */
function elementName(f: Finding): string {
  const parts = plainLocation(f.observation.location ?? '').split(' › ');
  const last = parts.length > 1 ? parts.at(-1)!.trim() : '';
  // A change placed on the page alone is named by that page, which may not be the scenario's route.
  if (!last && parts[0]?.trim()) return md(parts[0].trim(), 160);
  if (!last) return f.route === '/' ? 'Home' : code(f.route);
  return md(capital(last.replace(/"([^"]*)"/g, (_, t: string) => '“' + clipWords(t, 30) + '”')), 160);
}

const onViewports = (g: Group): string => 'on ' + andList([...new Set(g.viewports.map(viewportWord))]);

const locationOf = (f: Finding): string => {
  const o = f.observation;
  if (o.location) return md(plainLocation(o.location), 200);
  const parts = [o.route === '/' ? 'Home' : code(f.route)];
  if (f.component && f.component !== 'unknown') parts.push(code(f.component, 120));
  return parts.join(' › ');
};

/* ----------------------------------------------------------------- links */

/**
 * Text Fragment directive text (https://wicg.github.io/scroll-to-text-fragment/): percent-encoded, including
 * '-', '&' and ',' which the directive syntax reserves, and the characters Markdown treats specially.
 */
export function fragmentText(text: string): string {
  return encodeURIComponent(text).replace(/[-!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

/** Which sides the element exists on: an added element only in preview, a removed one only in production. */
function sidesOf(f: Finding): { production: boolean; preview: boolean } {
  const k = f.observation.kind;
  if (f.observation.previewOnly || /^added/.test(k)) return { production: false, preview: true };
  if (/^(missing|removed)/.test(k)) return { production: true, preview: false };
  return { production: true, preview: true };
}

/**
 * The page of the finding on one deployment, deep-linked to the element: a Text Fragment when the element's
 * text is unique on the captured page, else the nearest id, else the page alone. Only the review's recorded
 * deployment URL is used (DEPLOY-003), and only when its origin is one the configuration allows; null otherwise.
 */
export function elementUrl(report: ReviewReport, f: Finding, environment: 'production' | 'preview'): string | null {
  if (!sidesOf(f)[environment]) return null;
  const deployment = report.deployments.find((d) => d.environment === environment);
  const allowed = report.allowedOrigins?.[environment];
  if (!deployment || !allowed) return null;
  let page: URL;
  try {
    const base = new URL(deployment.url);
    // DEPLOY-007: the configuration's own matching, so a link is never allowed where a review would not be.
    if (!originAllowed(base.origin, allowed)) return null;
    // GH-011: a scenario that navigated records the page it ended on (`facts.page`); the link goes there.
    const recorded = f.observation.facts?.['page'];
    const route = typeof recorded === 'string' && recorded.startsWith('/') && !recorded.startsWith('//') ? recorded : f.route;
    page = new URL(route.startsWith('/') ? route : '/', base.origin);
    if (page.origin !== base.origin) return null;
  } catch {
    return null;
  }
  page.hash = '';
  const anchor = f.observation.anchors?.[environment];
  const fragment = anchor?.text ? '#:~:text=' + fragmentText(anchor.text) + (anchor.textEnd ? ',' + fragmentText(anchor.textEnd) : '') : anchor?.id ? '#' + encodeURIComponent(anchor.id) : '';
  return safeUrl(page.href + fragment);
}

/** The breadcrumb, linked to the element in preview (or production when it exists only there), and the other side. */
export function locationLinks(f: Finding, report: ReviewReport): string {
  const text = locationOf(f);
  const preview = elementUrl(report, f, 'preview');
  const production = elementUrl(report, f, 'production');
  if (preview) return `[${text}](${preview})` + (production ? ` · [production](${production})` : '');
  if (production) return `[${text}](${production}) (production)`;
  return text;
}

/* --------------------------------------------------------------- verdict */

const changes = (n: number) => plural(n, 'change');

/**
 * One plain sentence first (GH-009). It agrees with the check's conclusion and with the counts: a green
 * sentence is written only when nothing needs a look, and it says what was found.
 */
/** GH-009: changes counted as a reader counts them (one change on two viewports is one), for the verdict and the check title. */
export function readerCounts(report: ReviewReport, view: ReportView = viewOf(report)): { attention: number; intended: number } {
  return { attention: groupFindings(view.primary).length, intended: intendedGroups(view.secondary).length };
}

export function verdictSentence(report: ReviewReport, view: ReportView = viewOf(report)): string {
  const c = view.counts;
  // Counted as a reader counts them: one change seen on two viewports is one change.
  const attention = groupFindings(view.primary);
  const intended = intendedGroups(view.secondary);
  const n = (cls: string) => attention.filter((g) => g.lead.classification === cls).length;
  const described = intended.length ? ` The ${plural(intended.length, 'change')} it describes ${intended.length === 1 ? 'looks' : 'look'} as intended.` : '';
  if (report.conclusion === 'failure') {
    if (n('confirmed_regression') > 0)
      return `**❌ Regression:** ${plural(n('confirmed_regression'), 'confirmed regression')}${n('unintended_change') ? ` and ${plural(n('unintended_change'), 'unintended change')}` : ''}, serious enough to fail the check.${described}`;
    return `**❌ Needs changes:** ${plural(n('unintended_change'), 'change')} the pull request doesn't describe, serious enough to fail the check.${described}`;
  }
  if (attention.length > 0) {
    const parts = [];
    if (n('confirmed_regression')) parts.push(plural(n('confirmed_regression'), 'confirmed regression'));
    if (n('unintended_change')) parts.push(`${changes(n('unintended_change'))} the pull request doesn't describe`);
    if (n('inconclusive')) parts.push(`${changes(n('inconclusive'))} Yomorai couldn't decide`);
    const minor = parts.length ? andList(parts) : changes(attention.length);
    return `**⚠️ Worth a look:** ${minor} (${report.partial ? 'in a review that covers only part of what was planned' : 'not serious enough to fail the check'}).${described}`;
  }
  const compared = view.compared.length;
  if (compared === 0) return `**◌ No verdict:** no page was compared in both production and preview, so this review says nothing about the change.`;
  // GH-011: informational differences are named as such everywhere (the Details label, the counts and here).
  const informational = groupFindings(view.secondary.filter(isInformational)).length;
  const minorNote = informational
    ? ` ${capital(plural(informational, 'informational difference'))}, which ${informational === 1 ? "doesn't" : "don't"} affect the verdict, ${informational === 1 ? 'is' : 'are'} listed under Details.`
    : '';
  // GH-011: what the diff changes besides the pages is said here, so "nothing else" is never contradicted below.
  const undeclared = undeclaredCount(report);
  const alsoNote = undeclared
    ? ` The pull request also makes ${plural(undeclared, 'change')} its description doesn't mention; ${undeclared === 1 ? 'it is' : 'they are'} listed under “Also in this PR”.`
    : '';
  if (report.partial || report.conclusion === 'neutral') {
    return `**◌ No verdict:** nothing unexpected in what was compared, but the review covers only part of what was planned (see Details).${alsoNote}${minorNote}`;
  }
  const nothingElse = informational ? 'nothing else needs a look' : `nothing else changed on the ${plural(compared, 'page view')} compared`;
  if (c.intended_change > 0) {
    const n = intended.length;
    const which = n === 1 ? 'the change the pull request describes appears as described' : `the ${n} changes the pull request describes appear as described`;
    return `**✅ Looks as intended:** ${which}, and ${nothingElse}.${alsoNote}${minorNote}`;
  }
  return `**✅ No visible change:** production and preview matched in the ${plural(compared, 'page view')} compared.${alsoNote}${minorNote}`;
}

/**
 * GH-011: an unintended change the rules decided is of severity `info`: shown as "Informational", never as an
 * unexplained unintended change next to a green verdict. Only that: an undecided (inconclusive) difference or a
 * regression is never called informational, whatever its severity (see `isSecondary`).
 */
export const isInformational = (f: Finding): boolean => f.severity === 'info' && f.classification === 'unintended_change';

/* -------------------------------------------------------------- sections */

/**
 * GH-006: the block shown above everything while a review waits for approval (the commit, the dashboard's
 * Approve link and the command). Rendered by the approval work; empty for a finished report.
 */
export function waitingSection(_report: ReviewReport, _opts: CommentOptions): string {
  return '';
}

const commitLine = (report: ReviewReport): string => `Commit ${code(shortSha(report.target.headSha))} compared with production (base ${code(shortSha(report.target.baseSha))})`;

function headerSection(report: ReviewReport): string {
  return ['## Yomorai review', '', commitLine(report)].join('\n');
}

/** What production was built from, said where it helps: why some differences may not come from this pull request. */
const BASELINE_SENTENCE: Record<ReviewReport['baseline'], string> = {
  matches_base: "Production runs the pull request's base commit, so every difference comes from this pull request or from the environment.",
  differs_from_base: "Production runs a different commit than the pull request's base, so differences in parts this pull request doesn't touch may come from that.",
  unknown:
    "Production's commit is unknown, so differences in parts this pull request doesn't touch may come from production being older than the base. Add `readiness.buildIdPath` to production to tell them apart.",
};
const baselineSentence = (report: ReviewReport): string => BASELINE_SENTENCE[report.baseline] ?? BASELINE_SENTENCE.unknown;

/** Below the verdict: a partial review says so plainly; the reasons are in Details. */
function partialLine(report: ReviewReport, reasonsFollow = false): string {
  if (!report.partial) return '';
  return '**◌ Partial review** — some of what was planned was not checked' + (reasonsFollow ? ':' : '; the reasons are under Details.');
}

/** GH-005, VISUAL-008: descriptions still being added. */
function pendingLine(report: ReviewReport): string {
  return report.pendingDescriptions ? '> ◌ AI visual descriptions are being added to this comment. They describe what changed on screen and do not affect the verdict above.' : '';
}

/** The classification gate's rules (packages/core), as a reason a reader understands. Others are not shown in prose. */
const RULE_WORDS: Record<string, string> = {
  intended_without_intent_ref: "the description doesn't mention it",
  intent_ref_not_found: "the description doesn't mention it",
  intent_ref_quote_not_found: "the description doesn't mention it",
  intent_ref_unscoped: "the description doesn't say where it applies",
  intent_ref_route_mismatch: 'the description places it on another page',
  intent_ref_category_mismatch: 'the description describes a different kind of change',
  intent_ref_is_invariant: 'the description says this part must stay the same',
  intent_ref_contradicted_by_invariant: 'the description says this part must stay the same',
  intent_ref_not_explicit_for_failure: 'a failure counts as intended only when the description says so explicitly',
  intent_ref_model_item_with_suspicious_content: 'the intent it relies on came from suspicious text in the pull request',
  intent_ref_element_not_covered: 'the description is about other parts of the page; it should name this element or its component',
  baseline_mismatch: 'production may be older than the base',
  environmental_without_cause: 'no environmental cause was found',
  regression_without_deterministic_failure: 'nothing failed outright',
};

/** CLASS-023: the property class a refusal names, with words an author might use for it. */
const PROPERTY_WORDS: Record<string, string> = {
  colour: "a colour change — e.g. 'colour', 'darker', or a hex value",
  spacing: "a spacing change — e.g. 'padding', 'margin', or 'tighter'",
  shape: "a shape change — e.g. 'rounded', 'radius', or 'pill'",
  typography: "a typography change — e.g. 'font', 'bold', or 'heading size'",
  accessibility: "an accessibility change — e.g. 'aria-label', 'focus', or 'screen reader'",
};

/** A gate rule as a reason, keeping a rule's suffix (`intent_ref_property_not_stated:colour` names the colour). */
function ruleWords(rule: string): string | undefined {
  const [name, suffix] = rule.split(':') as [string, string | undefined];
  if (name === 'intent_ref_property_not_stated') return "the description doesn't mention " + (PROPERTY_WORDS[suffix ?? ''] ?? 'this kind of change');
  return RULE_WORDS[rule] ?? RULE_WORDS[name];
}

/** An intent item as the pull request words it: its quote, or its statement, shortened at a word. */
function describedAs(report: ReviewReport, intentRef: string): string | null {
  const item = report.intent?.items.find((i) => i.id === intentRef);
  if (!item) return null;
  return '“' + md(clipWords(plainAuthorText(item.quote ?? item.statement), 80), 100) + '”';
}

/** Shortens at a word boundary with an ellipsis (GH-009): quoted text is never cut mid-word. */
export function clipWords(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.—–-]+$/, '') + '…';
}

/**
 * GH-011: what a section has already said, so the same AI text on ten changes is written once: a later change
 * refers to the first one that said it. Keyed by the kind of text and its words.
 */
type Said = Map<string, string>;

/** The text itself the first time; after that, which change above said it. */
function onceIn(said: Said, g: Group, kind: string, text: string, render: () => string): string {
  const key = kind + '|' + plainAuthorText(text).toLowerCase();
  const first = said.get(key);
  if (first !== undefined) return `the same as for ${first} above.`;
  const name = elementName(g.lead);
  // In a sentence: "the same as for text “A” above", but a page keeps its name ("Home").
  said.set(key, name === 'Home' ? name : name[0]!.toLowerCase() + name.slice(1));
  return render();
}

/** CLASS-006: the AI's part, only where it adds something, and any disagreement with the decision said plainly. */
function aiLines(g: Group, caps: Caps, said: Said): string[] {
  const f = g.lead;
  const a = f.assessment;
  const lines: string[] = [];
  const summary = f.observation.summary.trim().toLowerCase();
  if (a?.explanation.trim() && a.explanation.trim().toLowerCase() !== summary)
    lines.push(`- **AI assessment:** ${onceIn(said, g, 'assessment', a.explanation, () => authored(a.explanation, caps.text))}`);
  if (a?.visualDescription?.trim()) lines.push(`- **AI visual description:** ${authored(a.visualDescription, caps.text)}`);
  const disagreement = disagreementSentence(f);
  if (disagreement) lines.push(`- ${disagreement}`);
  // A suggestion is shown only for a change no intent item accounts for.
  if (f.intentRef === 'none' && f.classification !== 'intended_change' && f.recommendedAction.trim())
    lines.push(`- **${a?.explanation.trim() ? 'AI suggested action' : 'Suggested action'}:** ${onceIn(said, g, 'action', f.recommendedAction, () => authored(f.recommendedAction, caps.text))}`);
  return lines;
}

/** CLASS-006: when the AI's proposal and the decided label differ, the disagreement in words; else empty. */
function disagreementSentence(f: Finding): string {
  const proposed = f.gate.proposed;
  if (!proposed || proposed === f.classification) return '';
  // Rule names stay in the technical details; the reader gets the reason in words, when there is one.
  const reasons = [...new Set(f.gate.rules.map(ruleWords).filter((r): r is string => Boolean(r)))];
  const why = reasons.length ? ': ' + andList(reasons) : '';
  return proposed === 'intended_change'
    ? `The AI thinks this matches the pull request's intent, but Yomorai couldn't confirm it${why}.`
    : `The AI proposed ${CLASSIFICATION_WORDS[proposed] ?? md(proposed, 40)}, but Yomorai's rules labelled it ${CLASSIFICATION_WORDS[f.classification] ?? classificationLabel(f.classification).label.toLowerCase()}${why}.`;
}

function imagesBlock(g: Group, opts: CommentOptions): string {
  for (const f of g.findings) {
    const img = opts.images?.[f.id];
    const preview = safeUrl(img?.preview);
    if (!img || !preview) continue;
    const production = safeUrl(img.production);
    const where = viewportWord(f.viewport);
    return ['| Production | Preview |', '| --- | --- |', `| ${production ? `![Production, ${where}](${production})` : 'not available'} | ![Preview, ${where}](${preview}) |`].join('\n');
  }
  return '';
}

function attentionBlock(g: Group, report: ReviewReport, opts: CommentOptions, caps: Caps, mode: Mode, said: Said): string {
  const f = g.lead;
  const c = classificationLabel(f.classification);
  const lines = [`**${c.glyph} ${c.label} · ${severityLabel(f.severity)}** · ${categoryText(f.category)} — ${locationLinks(f, report)}`, ''];
  lines.push(`**Observed:** ${observed(f, caps.text)} Seen ${onViewports(g)}.`);
  lines.push(...aiLines(g, caps, said));
  const described = f.intentRef !== 'none' ? describedAs(report, f.intentRef) : null;
  if (described) lines.push(`- Related to the description: ${described}`);
  if (f.evidenceCompleteness < 1) lines.push(`- Evidence completeness: ${Math.round(f.evidenceCompleteness * 100)}%`);
  // GH-011: with a dashboard, each viewport's finding links to its evidence; the ids are the links' labels.
  const linked = g.findings.every((x) => findingLink(report.reviewId, x.id, opts) !== null);
  if (linked) lines.push(`- Evidence in the dashboard: ${findingRefs(g, report, opts)}`);
  const images = mode === 'comment' ? imagesBlock(g, opts) : '';
  if (images) lines.push('', images);
  // Identifiers and the raw selector are for whoever debugs the review, so they stay folded.
  const tech = [`${linked ? '' : `${g.findings.length > 1 ? 'Findings' : 'Finding'} ${findingRefs(g, report, opts)} · `}${linked ? 'Confidence' : 'confidence'} ${Math.round(f.confidence * 100)}%`];
  if (f.gate.rules.length) tech.push(`rules ${f.gate.rules.map((r) => code(r, 60)).join(', ')}`);
  if (f.observation.selector) tech.push(`Selector: ${code(f.observation.selector, 160)}`);
  lines.push(...(mode === 'comment' ? ['', '<details>', '<summary>Technical details</summary>', '', tech.join(' · '), '', '</details>'] : [`- ${tech.join(' · ')}`]));
  return lines.join('\n');
}

function attentionSection(blocks: readonly string[], count: number, total: number): string {
  if (total === 0) return '';
  const lines = ['### Needs your attention', ''];
  for (let i = 0; i < count; i++) lines.push(blocks[i]!, '');
  while (lines.at(-1) === '') lines.pop();
  if (count === 0) lines.push(`${plural(total, 'item')}; the list is in the dashboard.`);
  return lines.join('\n');
}

/** An AI explanation that only says the change matches the description adds nothing to "As intended". */
const onlyConfirmsIntent = (text: string): boolean => /\b(descri\w*|intent\w*|intend\w*|asks? for|as (expected|planned)|the (pull request|pr) (says|states|adds|wants))\b/i.test(text);

/**
 * GH-011: an AI explanation that only restates the analysis's own bookkeeping ("the changed files reach no
 * route") tells the reader nothing about the change; the Details say what the analysis could not trace.
 */
const restatesAnalysis = (text: string): boolean =>
  /\b(changed files? (reach(es)?|maps? to|touch(es)?) no (route|page)s?|no route (is|was|could be) (reached|linked|traced|found)|reach(es)? no route|routes? reached by the changed files)\b/i.test(
    text,
  );

/**
 * CLASS-018, CLASS-020: how an intended change was linked, in words, when it is not simply quoted from the pull
 * request (CLASS-017's verbatim text needs no explanation beyond the quote).
 */
function linkedBy(f: Finding, described: string | null, caps: Caps): string {
  const l = f.intentLink;
  if (!l) return '';
  if (l.method === 'text') return !described && l.quote ? ` Its text appears in the pull request: ${md('“' + clipWords(plainAuthorText(l.quote), caps.text) + '”', caps.text * 2)}.` : '';
  if (l.method === 'consequence') return ' It moved by exactly the height of an intended addition, so it follows from it.';
  if (l.method === 'aggregate') return ' It counts only the elements of an intended addition.';
  if (l.method === 'model') return ` ${modelName(l.proposer ?? 'A model')} matched it to the description, and Yomorai checked the quote.`;
  return '';
}

function intendedLine(g: Group, report: ReviewReport, opts: CommentOptions, caps: Caps, said: Said): string {
  const f = g.lead;
  const dashboard = findingLink(report.reviewId, f.id, opts);
  const described = f.intentRef !== 'none' ? describedAs(report, f.intentRef) : null;
  const line = `- ● ${locationLinks(f, report)}${dashboard ? ` · [dashboard](${dashboard})` : ''} — ${observed(f, caps.text)} Seen ${onViewports(g)}.${described ? ` Described in the PR: ${described}${/[.!?…]”$/.test(described) ? '' : '.'}` : ''}${linkedBy(f, described, caps)}`;
  // CLASS-006, DOM-004: the AI's words, labelled apart from what was observed, when they add something; and, when
  // the AI proposed another label than the rules decided, that disagreement in words (docs/concepts.md).
  const a = f.assessment?.explanation.trim();
  const shown = a && a.toLowerCase() !== f.observation.summary.trim().toLowerCase() && !onlyConfirmsIntent(a) && !restatesAnalysis(a);
  const sub: string[] = [];
  if (shown) sub.push(`  - **AI assessment:** ${onceIn(said, g, 'assessment', a, () => authored(a, caps.text))}`);
  const disagreement = disagreementSentence(f);
  if (disagreement) sub.push(`  - ${disagreement}`);
  return [line, ...sub].join('\n');
}

/**
 * GH-011: one label per change in the evidence list, each told apart from the others: the element's name, else
 * its whole location (page included), else that and its viewports.
 */
function distinctLabels(groups: readonly Group[]): string[] {
  const names = groups.map((g) => elementName(g.lead));
  const located = names.map((n, i) => (names.filter((x) => x === n).length > 1 ? capital(locationOf(groups[i]!.lead)) : n));
  return located.map((n, i) => (located.filter((x) => x === n).length > 1 ? `${n} (${onViewports(groups[i]!)})` : n));
}

function intendedSection(groups: readonly Group[], count: number, report: ReviewReport, opts: CommentOptions, caps: Caps, mode: Mode): string {
  // Items left out to fit are counted in the omitted line.
  if (groups.length === 0 || count === 0) return '';
  const said: Said = new Map();
  const lines = groups.slice(0, count).map((g) => intendedLine(g, report, opts, caps, said));
  // GH-011: each change's findings, named by the element and linked per viewport; folded, in the order above.
  const labels = distinctLabels(groups.slice(0, count));
  const refs = groups.slice(0, count).map((g, i) => `- ${labels[i]}: ${findingRefs(g, report, opts)}`);
  const title = findingLink(report.reviewId, groups[0]!.lead.id, opts) ? 'Evidence for each viewport' : 'Finding ids';
  const tech = mode === 'comment' ? ['', '<details>', `<summary>${title}</summary>`, '', ...refs, '', '</details>'] : ['', `${title}:`, '', ...refs];
  if (groups.length > INTENDED_OPEN_MAX)
    return ['### ● As intended', '', '<details>', `<summary>${plural(groups.length, 'change')} the pull request describes</summary>`, '', ...lines, '', '</details>', ...tech].join('\n');
  return ['### ● As intended', '', ...lines, ...tech].join('\n');
}

/**
 * Older reports (no `undescribedChanges`, INTENT-010): what the intent analysis found only in the diff. Changes
 * only: "must remain unchanged" items and invariants are constraints the diff implies, not changes.
 */
const undeclaredItems = (report: ReviewReport) => (report.intent?.items ?? []).filter((i) => i.basis === 'diff' && i.kind !== 'must_remain_unchanged' && i.kind !== 'invariant');

/** GH-011, INTENT-010: how many changes the description doesn't mention, as "Also in this PR" lists them. */
const undeclaredCount = (report: ReviewReport): number => report.intent?.undescribedChanges?.length ?? undeclaredItems(report).length;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** RUNTIME-003: at most this many files are listed after an entry; the rest are counted. */
export const FILES_PER_ROW = 6;

/**
 * Deterministic text that names files (an undescribed change's summary), as a reader reads it: the prose made
 * plain and escaped, every file path it names set in code, and the files it does not name listed after it, at
 * most `FILES_PER_ROW` of them and the rest counted, so one entry of a large pull request stays one line.
 */
function withPaths(text: string, files: readonly string[], max: number): string {
  const plain = plainAuthorText(text).trim();
  const paths = [...new Set(files)].filter(Boolean).sort((a, b) => b.length - a.length);
  const named = paths.length ? new RegExp(`(?<![\\w/.-])(${paths.map(escapeRegExp).join('|')})(?![\\w/-]|\\.\\w)`, 'g') : null;
  const parts = named ? plain.split(named) : [plain];
  // `split` with one capture group alternates prose (even indexes) and paths (odd indexes).
  let out = parts.map((part, i) => (i % 2 === 1 ? code(part, 160) : md(humanize(part), max))).join('');
  out = capital(out);
  if (!/[.!?]$/.test(plain)) out += '.';
  const unnamed = paths.filter((f) => !parts.some((part, i) => i % 2 === 1 && part === f));
  if (!unnamed.length) return out;
  const listed = unnamed.slice(0, FILES_PER_ROW).map((f) => code(f, 160));
  const rest = unnamed.length - listed.length;
  return `${out} (${listed.join(', ')}${rest ? ` and ${plural(rest, 'more file')}` : ''})`;
}

/** How many rows "Also in this PR" has before it is shortened to fit (RUNTIME-003). */
const undeclaredRows = (report: ReviewReport): number => report.intent?.undescribedChanges?.length ?? undeclaredItems(report).length;

/**
 * "Also in this PR, not in the description", with at most `rows` rows (and the bounded list's own cap); the rest
 * are counted. It is the first section shortened when the comment is too long (RUNTIME-003): the changes that
 * need attention and the intended ones are kept before it.
 */
function undeclaredSection(report: ReviewReport, caps: Caps, rows: number): string {
  const changes = report.intent?.undescribedChanges;
  const cap = Math.min(rows, Math.max(caps.list, 3));
  // INTENT-010: the deterministic list, one line per area; older reports fall back to the diff's intent items.
  if (changes) {
    if (changes.length === 0) return '';
    const row = (c: UndescribedChange) => `- ${withPaths(c.summary, c.files, caps.text)}`;
    return ['### Also in this PR, not in the description', '', ...capped(changes, cap, row, 'items')].join('\n');
  }
  const items = undeclaredItems(report);
  if (items.length === 0) return '';
  // The quoted file or text is set in code where the statement names it, so a path reads as a path.
  const row = (i: (typeof items)[number]) => {
    // The quote is author or model text: decoded once, like the statement it is found in, then shown verbatim.
    const q = i.quote === null || i.quote === undefined ? i.quote : plainAuthorText(i.quote);
    const statement = plainAuthorText(i.statement);
    if (!q || !statement.includes(q) || statement.length > caps.text) return `- ${authored(i.statement, caps.text)}${q ? ` (${code(q, 120)})` : ''}`;
    const [head, ...rest] = statement.split(q);
    const tail = rest.join(q).replace(/[\s.;,:]+$/, '');
    return `- ${md(capital(humanize(head!)), caps.text)}${code(q, 120)}${md(humanize(tail), caps.text)}.`;
  };
  return ['### Also in this PR, not in the description', '', ...capped(items, cap, row, 'items')].join('\n');
}

/* --------------------------------------------------------------- details */

/**
 * Known diagnostic phrasings, said plainly (GH-011). Each pattern is a whole leading clause, its subject included
 * ("The computed list of routes reached by the changed files is empty"), anchored at the start of the sentence and
 * ending at the end of the sentence or at a comma, a semicolon or a dash; what follows that boundary is kept as
 * written. A sentence whose clause is phrased any other way ("Because the routes … are empty, …") is left as
 * written: a rewrite never splices words into the middle of a clause.
 */
const PLAIN: [RegExp, string][] = [
  [
    /^(?:the\s+)?(?:(?:computed|resulting|derived|returned)\s+)?(?:(?:list|set)\s+of\s+)?routes\s+reached\s+by\s+the\s+changed\s+files\s+(?:is|are|was|were)\s+empty(?=$|\s*[,;—–]|\s+-\s)/i,
    'No route is reached by the changed files',
  ],
];

/** Reasons as separate plain sentences: joined reasons ("….; …") are split, known phrasings rewritten. */
export function diagnostics(reasons: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of reasons)
    for (const part of r.split(/\.?;\s+|\.\s*;\s*/)) {
      const t = part.trim().replace(/[.;]+$/, '');
      if (!t) continue;
      // Sentence by sentence, so a known clause is recognised where a sentence starts and nowhere else.
      const said = t
        .split(/(?<=[.!?])\s+(?=[A-Z])/)
        .map((sentence) => PLAIN.reduce((x, [re, words]) => x.replace(re, words), sentence))
        .join(' ');
      const plain = said[0]!.toUpperCase() + said.slice(1);
      if (!out.some((x) => x.toLowerCase() === plain.toLowerCase())) out.push(plain);
    }
  return out;
}

/** GH-011: informational differences are counted apart, so no class count includes something the verdict ignores. */
function countsLine(view: ReportView): string {
  const c = { ...view.counts };
  const informational = view.secondary.filter(isInformational);
  for (const f of informational) if (Object.hasOwn(c, f.classification)) c[f.classification]--;
  return `Counts, each viewport separately: ${plural(c.confirmed_regression, 'confirmed regression')} · ${plural(c.unintended_change, 'unintended change')} · ${c.inconclusive} inconclusive · ${plural(c.intended_change, 'intended change')} · ${plural(c.environmental_difference, 'environmental difference')}${informational.length ? ` · ${plural(informational.length, 'informational difference')}` : ''}.`;
}

function otherLine(g: Group, report: ReviewReport, opts: LinkOptions, caps: Caps): string {
  const f = g.lead;
  const c = classificationLabel(f.classification);
  const label = isInformational(f) ? 'ℹ Informational' : `${c.glyph} ${c.label} · ${severityLabel(f.severity)}`;
  const ai = f.assessment?.explanation.trim() ? ` **AI assessment:** ${authored(f.assessment.explanation, caps.text)}` : '';
  const disagreement = disagreementSentence(f);
  return `- ${label} · ${categoryText(f.category)} · ${locationOf(f)} (${onViewports(g)}) — **Observed:** ${observed(f, caps.text)}${ai}${disagreement ? ' ' + disagreement : ''} ${findingRefs(g, report, opts)}`;
}

/** Pages not compared: one line per reason, listing the pages. */
function notCheckedLines(view: ReportView, caps: Caps): string[] {
  const byStatus = new Map<string, Scenario[]>();
  for (const s of view.notCompared) byStatus.set(s.status, [...(byStatus.get(s.status) ?? []), s]);
  const lines: string[] = [];
  for (const [status, list] of byStatus) {
    const pages = [...new Set(list.map((s) => (s.name.includes(s.route) ? code(s.route) : `${md(s.name, 80)} (${code(s.route)})`)))];
    const shown = pages.slice(0, Math.max(caps.list, 3));
    const pageList = shown.join(', ') + (pages.length > shown.length ? ` and ${pages.length - shown.length} more` : '');
    let notes = [...new Set(list.flatMap((s) => (s.notes ?? []).map((n) => n.replace(/^not (run|compared|planned): /i, '').trim())).filter(Boolean))];
    // GH-011: a page the pull request does not touch, said once, with the critical-route note folded in.
    if (status === 'not_affected') {
      const critical = notes.some((n) => UNTOUCHED.exec(n)?.[1]);
      notes = notes.filter((n) => !UNTOUCHED.test(n));
      // The status's label (`scenarioStatusLabel`), in the plural for several pages.
      const label = pages.length === 1 ? scenarioStatusLabel(status) : scenarioStatusLabel(status).replace(/ it$/, ' them');
      const head = `${label}${critical ? ` and ${pages.length === 1 ? "it isn't" : "they aren't"} marked critical` : ''}`;
      lines.push(`- **${head}**: ${pageList}${notes.length ? ' — ' + reasonsText(notes, caps) : ''}`);
      continue;
    }
    // A note that only repeats the label adds nothing; a note that restates the label's reason replaces it, so the
    // reason is said once (GH-011).
    const label = scenarioStatusLabel(status);
    const labelReason = /\((.+)\)$/.exec(label)?.[1]?.toLowerCase() ?? '';
    notes = notes.filter((n) => !label.toLowerCase().includes(n.toLowerCase()));
    const restated = labelReason !== '' && notes.some((n) => n.toLowerCase().includes(labelReason));
    const head = restated ? label.replace(/\s*\(.+\)$/, '') : label;
    const recorded = list.some((s) => (s.notes ?? []).length > 0);
    const why = notes.length ? ' — ' + reasonsText(notes, caps) : recorded ? '' : ' — no reason was recorded';
    lines.push(`- **${head}**: ${pageList}${why}`);
  }
  return lines;
}

/** The scenario planner's note for a route the pull request does not affect (SCEN), with its critical-route part. */
const UNTOUCHED = /^the pull request does not affect this route( and it is not configured as critical)?\.?$/i;

function reasonsText(notes: readonly string[], caps: Caps): string {
  return (
    notes
      .slice(0, 2)
      .map((n) => reasonText(n, Math.min(caps.text, 240)))
      .join('; ') + (notes.length > 2 ? `; and ${notes.length - 2} more reasons` : '')
  );
}

/** A recorded reason in words, with the configuration key it names (`budgets.limits.deriveOn: changed_routes`) set in code. */
function reasonText(note: string, max: number): string {
  const text = clipWords(humanize(note), max);
  const keyed = /^(.*?)\s*\(([a-z][A-Za-z]*(?:\.[A-Za-z]+)+(?:: [\w-]+)?)\)(.*)$/.exec(text);
  return keyed ? `${md(keyed[1]!, max * 2)} (${code(keyed[2]!, 120)})${md(keyed[3]!, max * 2)}` : md(text, max * 2);
}

function gapsLines(report: ReviewReport, caps: Caps): string[] {
  const gaps = report.evidenceGaps;
  if (gaps.length === 0) return [];
  const row = (g: EvidenceGap) =>
    `- ${md(g.kind.replace(/_/g, ' '), 40)} · ${ENVIRONMENT_TEXT[g.environment] ?? md(g.environment, 20)} · scenario ${code(g.scenarioId, 64)} · checkpoint ${code(g.checkpoint, 64)} — ${md(g.reason, caps.text)}`;
  return [
    `#### Evidence gaps (${gaps.length})`,
    '',
    'Evidence that should have been captured but was not. Findings that depend on it are not decided as regressions.',
    '',
    ...capped(gaps, caps.list, row, 'gaps'),
  ];
}

/** Where an intent item came from in the author's own words; anything else (the diff) is Yomorai's inference. */
const AUTHOR_BASIS = new Set<IntentItem['basis']>(['title', 'description', 'labels', 'configuration']);
const isConstraint = (item: IntentItem): boolean => item.kind === 'must_remain_unchanged' || item.kind === 'invariant';

/** A path as prose writes it: lowercased, forward slashes, no leading "./" or "/". */
const normalPath = (path: string): string =>
  path
    .toLowerCase()
    // "package.json's build script" names package.json.
    .replace(/(\w)['’]s\b/g, '$1')
    .replace(/\\/g, '/')
    .replace(/(?<![\w.-])\.?\/(?=[\w.-])/g, '');

/**
 * Whether a text names a file, in a code span or in plain prose: by its path (with or without "./", either kind
 * of slash, with or without its extension), or by its file name when that is distinctive (has an extension).
 */
function namesFile(text: string, file: string): boolean {
  const t = normalPath(plainAuthorText(text));
  const path = normalPath(file);
  const base = path.split('/').at(-1) ?? path;
  const stem = path.replace(/\.[a-z0-9]+$/, '');
  const has = (needle: string) => new RegExp(`(?<![\\w/.-])${escapeRegExp(needle)}(?![\\w/-]|\\.\\w)`).test(t);
  return has(path) || (base.includes('.') && has(base)) || (stem !== path && stem.includes('/') && has(stem));
}

/**
 * GH-011: an intent item as the reader should read it. What the author stated keeps its kind ("Intended change: …").
 * An item inferred from the diff is labelled as such, never as something the author intended, and is left out
 * when "Also in this PR" already lists it as a change the description doesn't mention (null).
 */
function intentItemLine(item: IntentItem, report: ReviewReport, caps: Caps): string | null {
  const kind = capital(INTENT_KIND_TEXT[item.kind] ?? md(item.kind, 40));
  // INTENT: a model item whose quote is in neither the author's text nor the diff is the model's inference: said as
  // such, never with the author's kind label. (String compare: older schemas lack the value.)
  if ((item.basis as string) === 'inferred') return `- Inferred by the model: ${authored(item.statement, caps.text)}`;
  if (AUTHOR_BASIS.has(item.basis) || isConstraint(item)) return `- ${kind}: ${authored(item.statement, caps.text)}`;
  const changes = report.intent?.undescribedChanges;
  const text = plainAuthorText([item.quote ?? '', item.statement].join(' '));
  const listed = changes ? changes.some((c) => c.files.some((f) => namesFile(text, f))) : undeclaredItems(report).includes(item);
  return listed ? null : `- From the diff: ${authored(item.statement, caps.text)}`;
}

/** Words that carry no topic, left out when two questions are compared. */
const FUNCTION_WORDS = new Set(
  'a an and or but the to of in on at for as by with from into is are was were be been being it its this that these those there which what who whom whose how why when where should would could will can may might do does did has have had not no any some'.split(
    ' ',
  ),
);
/** Words that mean the same to a question's topic, said one way. */
const SYNONYMS: Record<string, string> = { intended: 'meant', intentional: 'meant', intend: 'meant', deliberate: 'meant', pr: 'pr', pull: 'pr', request: '' };

/**
 * A question's topic words: lowercased, plain singular, synonyms said one way, function words dropped, and
 * neither file paths nor quoted text (a command, a file's contents) counted: two questions about the same files
 * are told apart by what they ask about them.
 */
function topicWords(text: string, files: readonly string[]): Set<string> {
  let t = plainAuthorText(text)
    .toLowerCase()
    .replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, ' ');
  for (const f of [...files].sort((a, b) => b.length - a.length)) t = t.split(f.toLowerCase()).join(' ');
  const words = (t.match(/[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?/g) ?? [])
    .filter((w) => !/[./]/.test(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .map((w) => (Object.hasOwn(SYNONYMS, w) ? SYNONYMS[w]! : w))
    .filter((w) => w && !FUNCTION_WORDS.has(w));
  return new Set(words);
}

/** What a question asks about files: whether they belong in the pull request, or something else about them. */
const questionIntent = (text: string): 'scope' | 'other' =>
  /\b(meant|intend\w*|intentional\w*|on purpose|deliberate\w*|part of (this|the) (pull request|pr|change)|belong\w*|leftover|by accident|accidental\w*)\b/i.test(plainAuthorText(text))
    ? 'scope'
    : 'other';

/**
 * GH-011, INTENT-011: a model's question repeats a deterministic one when both ask about the same undescribed
 * files, ask the same thing about them (`questionIntent`), and share at least this share of the topic words of
 * the longer of the two (file paths and quoted text not counted), so a narrower question is never dropped for a
 * broader one ("Does package.json add a postinstall script?" is kept next to "Is the build script change meant
 * to be part of this pull request?").
 */
export const QUESTION_OVERLAP = 0.6;

/** The share of the longer text's topic words that the other shares. */
function overlap(a: string, b: string, files: readonly string[]): number {
  const aw = topicWords(a, files);
  const bw = topicWords(b, files);
  const shared = [...aw].filter((w) => bw.has(w)).length;
  return shared / Math.max(1, aw.size, bw.size);
}

/**
 * The longest model text judged a repeat (GH-011). Longer text is kept as it is: it says more than an entry of "Also
 * in this PR" does, and no heuristic below runs on it, so each stays linear in a bounded input.
 */
export const MAX_REPEAT_TEXT = 2000;

/** Whether `question` (a model's) asks what `asked` (a deterministic question about `changes`) already asks. */
export function duplicatesQuestion(question: string, asked: string, changes: readonly UndescribedChange[]): boolean {
  if (question.length > MAX_REPEAT_TEXT) return false;
  const q = plainAuthorText(question);
  const a = plainAuthorText(asked);
  const files = changes.flatMap((c) => c.files).filter((f) => namesFile(q, f) && namesFile(a, f));
  if (files.length === 0 || questionIntent(q) !== questionIntent(a)) return false;
  return (
    overlap(
      q,
      a,
      changes.flatMap((c) => c.files),
    ) >= QUESTION_OVERLAP
  );
}

/** Saying that the description leaves something out: what "Also in this PR, not in the description" says. */
const NOT_DESCRIBED =
  /\b(?:(?:does|do|did|is|are|was|were)(?: not|n't)|never|neither|nor|without|no)\b[^.?!]{0,40}?\b(?:mention\w*|describ\w*|explain\w*|stat(?:e|es|ed)|discuss\w*|cover\w*|refer\w*|say|says|said)\b|\bnot (?:in|part of|covered by|mentioned in|described in) the (?:pr |pull request )?(?:description|title)\b|\b(?:undescribed|unmentioned|unexplained|undocumented)\b|\bonly (?:from|in|by) the diff\b|\binferred (?:only )?from the diff\b/i;

/** Words that say no more than that a change is in the diff and not in the description, or ask whether it belongs. */
const SCOPE_WORDS = new Set(
  (
    'description descriptions title mention mentions mentioned describe describes described explain explains explained state states stated discuss discussed cover covered refer refers say says said ' +
    'undescribed unmentioned unexplained undocumented diff change changes changed changing new add adds added adding file files modification modifications modify modifies modified modifying update updates updated touch touches touched introduce introduces introduced include includes included which do does ' +
    'intent intended intention intentional meant purpose inferred infer only so therefore thus their its they them both also either neither nor without part belong belongs leftover accident accidental deliberate deliberately ' +
    'pr pull request unclear clear whether why if just here should affect affects review scope'
  ).split(' '),
);

/** What is left of "doesn't", "isn't" … once the apostrophe splits them. */
const CONTRACTED = new Set(['doesn', 'isn', 'aren', 'wasn', 'weren', 'don', 'didn', 't']);

/**
 * What a text says beyond naming `files` and saying they are not described: its words with the entry's own file
 * paths left out (at path boundaries), hyphenated words in parts, function words and `SCOPE_WORDS` dropped. Any
 * other path ("deploy.yml", ".github/workflows/x.yml") is a word of its own and quoted text keeps its words, so
 * either counts as saying more. Tokenised on whitespace: linear in the text.
 */
function wordsBeyondScope(text: string, files: readonly string[]): string[] {
  let t = normalPath(plainAuthorText(text));
  for (const f of [...files].map(normalPath).sort((a, b) => b.length - a.length)) {
    const base = f.split('/').at(-1) ?? f;
    const stem = f.replace(/\.[a-z0-9]+$/, '');
    for (const name of [f, ...(base.includes('.') ? [base] : []), ...(stem !== f && stem.includes('/') ? [stem] : [])])
      t = t.replace(new RegExp(`(?<![\\w/.-])${escapeRegExp(name)}(?![\\w/-]|\\.\\w)`, 'g'), ' ');
  }
  const words: string[] = [];
  for (const token of t.split(/\s+/)) {
    if (/\w[./]\w/.test(token)) words.push(token.replace(/^[^\w./~-]+|\W+$/g, ''));
    else for (const w of token.match(/[a-z0-9]+/g) ?? []) if (!FUNCTION_WORDS.has(w) && !SCOPE_WORDS.has(w) && !CONTRACTED.has(w)) words.push(w);
  }
  return words;
}

/** Whether `text` only says (or only asks) that `change`'s files are in the pull request and not in the description. */
function onlyRestates(text: string, change: UndescribedChange): boolean {
  if (!change.files.some((f) => namesFile(text, f))) return false;
  // The entry's own words, and the parts of its files' names ("the build-id tooling" names tools/build-id.mjs).
  const summary = new Set([...wordsBeyondScope(change.summary, change.files), ...change.files.flatMap((f) => f.toLowerCase().match(/[a-z0-9]+/g) ?? [])]);
  return wordsBeyondScope(text, change.files).every((w) => summary.has(w) || summary.has(w.replace(/s$/, '')) || summary.has(w + 's'));
}

/**
 * GH-011, INTENT-010: a model's reason that only restates an entry of "Also in this PR": it names that entry's
 * files (in a code span or in prose) and either shares as much of its words as a repeated question does, or says
 * that the description does not mention them and nothing else (every other word is the entry's own, or a word
 * that only says the change is undescribed). A reason that adds a concern ("… which production may not do") is
 * kept.
 */
export function repeatsUndescribed(reason: string, changes: readonly UndescribedChange[]): boolean {
  if (reason.length > MAX_REPEAT_TEXT) return false;
  const r = plainAuthorText(reason);
  return changes.some((c) => c.files.some((f) => namesFile(r, f)) && (overlap(r, plainAuthorText(c.summary), c.files) >= QUESTION_OVERLAP || (NOT_DESCRIBED.test(r) && onlyRestates(r, c))));
}

/**
 * GH-011, INTENT-011: a model's question that only asks whether an entry of "Also in this PR" belongs in the pull
 * request ("Is tools/build-id.mjs meant to be part of this PR?"): it asks about scope (`questionIntent`), names
 * that entry's files and says nothing beyond the entry. A question that adds a concern ("… and does it affect
 * deployment?") is kept.
 */
export function asksOnlyWhetherUndescribedBelongs(question: string, changes: readonly UndescribedChange[]): boolean {
  if (question.length > MAX_REPEAT_TEXT) return false;
  const q = plainAuthorText(question);
  return questionIntent(q) === 'scope' && changes.some((c) => onlyRestates(q, c));
}

/**
 * INTENT-011: the uncertainty a pull request comment shows: reasons and questions for the author only (a report
 * without `diagnostics` treats every entry as for the author), no model question that repeats a deterministic
 * one about the same undescribed files, and no model reason that repeats an entry of "Also in this PR". `hidden`
 * counts every reason and question kept for the dashboard (audience `internal`).
 */
export function authorDiagnostics(intent: NonNullable<ReviewReport['intent']>): { reasons: string[]; questions: string[]; hidden: number } {
  const all: readonly IntentDiagnostic[] | undefined = intent.uncertainty.diagnostics;
  if (!all) return { reasons: intent.uncertainty.reasons, questions: intent.uncertainty.openQuestions ?? [], hidden: 0 };
  const forAuthor = all.filter((d) => d.audience === 'author');
  const asked = forAuthor.filter((d) => d.kind === 'question' && d.source === 'deterministic').map((d) => d.text);
  const changes = intent.undescribedChanges ?? [];
  return {
    reasons: forAuthor.filter((d) => d.kind === 'reason' && (d.source === 'deterministic' || !repeatsUndescribed(d.text, changes))).map((d) => d.text),
    questions: forAuthor
      .filter((d) => d.kind === 'question' && (d.source === 'deterministic' || (!asked.some((a) => duplicatesQuestion(d.text, a, changes)) && !asksOnlyWhetherUndescribedBelongs(d.text, changes))))
      .map((d) => d.text),
    hidden: all.filter((d) => d.audience === 'internal').length,
  };
}

function intentLines(report: ReviewReport, caps: Caps, hasDashboard: boolean): string[] {
  const intent = report.intent;
  const lines = ['#### What this PR intends', ''];
  if (!intent) return [...lines, 'No intent analysis is available for this review.'];
  if (intent.summary.trim()) lines.push(authored(intent.summary, caps.text * 2), '');
  if (intent.items.length === 0) lines.push('No specific intent could be derived from the pull request.');
  // GH-011: intent items by what they are, without internal ids (findings quote the description instead).
  const items = intent.items.map((item) => intentItemLine(item, report, caps)).filter((l): l is string => l !== null);
  lines.push(...capped(items, caps.list, (l) => l, 'intent items'));
  if (intent.uncertainty.level !== 'low') {
    const level = intent.uncertainty.level === 'high' ? 'high' : 'medium';
    const { reasons, questions, hidden } = authorDiagnostics(intent);
    lines.push('', `**◌ Uncertainty: ${level}**`);
    lines.push(...capped(diagnostics(reasons.map(plainAuthorText)), Math.max(caps.list, 1), (r) => `- ${authored(r, caps.text)}`, 'reasons'));
    // INTENT-011: the reasons and questions kept for the dashboard are counted here, in neutral words: the record
    // marks them `internal` (not for the author), which says nothing more about what they are.
    const where = hasDashboard ? 'in the dashboard' : 'in the full report';
    if (hidden) lines.push(`- ${capital(plural(hidden, 'note'))} about how this review was analysed ${hidden === 1 ? 'is' : 'are'} ${where}.`);
    else if (reasons.length === 0) lines.push('- No reason was recorded.');
    // GH-011: questions only the author can answer, put to the author; questions about the analysis are not shown.
    if (questions.length && Math.min(caps.list, 5) > 0) {
      lines.push('', "What Yomorai couldn't determine from the pull request, for its author to answer:", '');
      // A file the question names by its path reads as a path.
      const files = (intent.undescribedChanges ?? []).flatMap((c) => c.files);
      const question = (q: string) => {
        const named = files.filter((f) => plainAuthorText(q).includes(f));
        return named.length && plainAuthorText(q).length <= caps.text ? withPaths(q, named, caps.text) : authored(q, caps.text);
      };
      lines.push(...capped(questions, Math.min(caps.list, 5), (q) => `- ${question(q)}`, 'questions'));
    }
  }
  const suspicious = intent.suspiciousContent ?? [];
  if (suspicious.length > 0) {
    lines.push('', `**▲ Suspicious content** — ${plural(suspicious.length, 'passage')} in the pull request read like instructions to the reviewer. They were treated as data and not followed.`);
    lines.push(...capped(suspicious, Math.min(caps.list, 5), (s) => `- In ${md(s.where, 80)}: ${code(s.excerpt, Math.min(caps.text, 200))}`, 'passages'));
  }
  return lines;
}

function performanceLines(report: ReviewReport, caps: Caps): string[] {
  const rows: string[] = [];
  let total = 0;
  const max = caps.list * 2;
  for (const p of report.performance) {
    for (const m of p.metrics) {
      total++;
      if (rows.length >= max) continue;
      const verdict = perfVerdictLabel(m.verdict) + ((m.verdict === 'incomparable' || m.verdict === 'not_measured') && m.reason ? ': ' + md(m.reason, Math.min(caps.text, 160)) : '');
      rows.push(
        `| ${md(p.route, 120)} | ${p.formFactor === 'mobile' ? 'mobile' : 'desktop'} | ${md(m.metric, 40)} | ${formatNumber(m.production.median)} | ${formatNumber(m.preview.median)} | ${formatDelta(m.delta)} | ${verdict} |`,
      );
    }
  }
  if (total === 0) return [];
  const lines = ['#### Performance', ''];
  if (rows.length > 0) {
    lines.push('| Route | Form factor | Metric | Production median | Preview median | Change | Verdict |', '| --- | --- | --- | ---: | ---: | ---: | --- |', ...rows);
    if (total > rows.length) lines.push('', `…and ${total - rows.length} more metrics.`);
  } else lines.push(`${plural(total, 'metric')} measured; the table is in the dashboard.`);
  return lines;
}

const MODEL_TASK_TEXT = { intent: 'intent', classify: 'AI assessments', visual: 'AI visual descriptions', intent_link: 'intent links' } as const;

/** Every model that answered in this review, named once with what it was asked for (CLASS-006). */
function modelsLine(report: ReviewReport): string {
  const roles = new Map<string, Set<string>>();
  const add = (model: string | null | undefined, role: string) => {
    if (!model) return;
    const name = modelName(model);
    roles.set(name, (roles.get(name) ?? new Set()).add(role));
  };
  add(report.intent?.inferredBy.model, 'intent');
  for (const f of report.findings) {
    if (f.assessment?.explanation.trim()) add(f.assessment.model, 'AI assessments');
    // The assessment's model is the reasoning model; a visual description is written by the visual model, which the
    // recorded model calls name (below). Older reports without them name no describer rather than the wrong one.
    if (f.intentLink?.method === 'model') add(f.intentLink.proposer, 'intent links');
  }
  // Every model that answered a call, even one whose answer left no trace in a finding (a linker whose proposals
  // code refused, an assessment the gate overrode).
  for (const c of report.modelCalls ?? []) add(c.model, MODEL_TASK_TEXT[c.task]);
  if (roles.size === 0) return '- Models: none; every result above is from deterministic analysis.';
  return '- Models: ' + [...roles].map(([m, r]) => `${m} (${[...r].join(', ')})`).join('; ') + '. Labels and verdicts are decided by deterministic rules, not by a model.';
}

/**
 * GH-011: on GitHub the details end with what a reader needs to trust the result: who wrote what (CLASS-006),
 * what configuration kept out of the comparison (RUNTIME-003 ignore rules, masked regions), and any requested
 * analysis that did not complete and why. Cost, test candidates and the full list of analyses are in the CLI
 * report, the HTML report and the dashboard; a partial analysis without its own reason is explained under
 * "Why the review is partial".
 */
function howLines(report: ReviewReport, view: ReportView): string[] {
  const masked = (report.maskedRegions ?? []).length;
  const lines = ['#### How this was decided', '', modelsLine(report)];
  if (view.ignoredRuntimeEvents) lines.push(`- Ignored runtime events: ${view.ignoredRuntimeEvents} (matched configured ignore rules)`);
  if (masked) lines.push(`- Masked regions: ${masked} (excluded from visual comparison)`);
  const unfinished = Object.entries(report.categories)
    .filter(([, v]) => v.status !== 'completed' && v.status !== 'not_requested' && (v.status !== 'partial' || v.reason))
    .map(([name, v]) => `${categoryText(name)} ${STATUS_TEXT[v.status] ?? md(v.status, 20)}${v.reason ? ' (' + md(v.reason, 160) + ')' : ''}`);
  if (unfinished.length) lines.push(`- Analyses not completed: ${unfinished.join('; ')}`);
  return lines;
}

function detailsSection(report: ReviewReport, view: ReportView, others: readonly Group[], otherCount: number, caps: Caps, open: boolean, opts: LinkOptions): string {
  const lines: string[] = [countsLine(view)];
  if (report.partial) {
    const reasons = report.partialReasons ?? [];
    lines.push('', '**◌ Why the review is partial**', '');
    lines.push(...(reasons.length ? capped(diagnostics(reasons), Math.max(caps.list, 3), (r) => `- ${sentence(r, caps.text)}`, 'reasons') : ['- No reason was recorded.']));
  }
  const notes = report.notes ?? [];
  if (notes.length) lines.push('', ...capped(notes, Math.max(caps.list, 3), (n) => `- Note: ${sentence(n, caps.text)}`, 'notes'));
  if (others.length) {
    lines.push('', `#### Other differences (${others.length})`, '', 'Environmental and informational differences; they do not affect the verdict.', '');
    lines.push(...others.slice(0, otherCount).map((g) => otherLine(g, report, opts, caps)));
  }
  const viewports = [...new Set(view.compared.map((s) => viewportWord(s.viewport)))];
  lines.push('', '#### Pages and scenarios', '', `${scenarioSummary(view)}${viewports.length ? ` Viewports: ${andList(viewports)}.` : ''}`, '', baselineSentence(report));
  const notChecked = notCheckedLines(view, caps);
  if (notChecked.length) lines.push('', ...notChecked);
  const gaps = gapsLines(report, caps);
  if (gaps.length) lines.push('', ...gaps);
  lines.push('', ...intentLines(report, caps, reviewLink(report.reviewId, opts) !== null));
  const perf = performanceLines(report, caps);
  if (perf.length) lines.push('', ...perf);
  lines.push('', ...howLines(report, view));
  // The check run's page has room: there the details are a plain section.
  if (open) return ['### Details', '', ...lines].join('\n');
  return ['<details>', '<summary>Details</summary>', '', ...lines, '', '</details>'].join('\n');
}

function footerSection(report: ReviewReport, opts: CommentOptions): string {
  const url = reviewLink(report.reviewId, opts);
  const parts = [`Review ${code(report.reviewId, 64)}`, `generated ${generatedAt(report.generatedAt)}`];
  if (url) parts.unshift(link('Open the review and its evidence in the dashboard', url));
  return [parts.join(' · '), costFooter(opts.spend ?? null)].filter(Boolean).join('\n\n');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** GH-011: "2 Dec 2026, 21:08 UTC" instead of an ISO timestamp; text that is not a date is escaped as it is. */
export function generatedAt(iso: string): string {
  const d = new Date(iso);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(iso) || Number.isNaN(d.getTime())) return md(iso, 40);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

/** BUDGET-008: one line, only when the repository turned the footer on. */
function costFooter(spend: SpendView | null): string {
  if (!spend) return '';
  const usd = (m: number) => '$' + (m / 1_000_000).toFixed(4);
  const parts = Object.entries(spend.totals.byCategory)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => md(k, 30) + ' ' + usd(v));
  return `Estimated cost ${usd(spend.totals.totalMicros)}${parts.length ? ' (' + parts.join(', ') + ')' : ''} at price table ${md(spend.priceTable.version, 60)} (${md(spend.priceTable.date, 20)})${spend.verified ? '' : spend.stillWriting ? ', still being written' : ', unverified'}. ${md(spend.notice, 200)}`;
}

/** GH-007: links name the reviewed repository, so they open the review's page in the dashboard. */
const withRepository = <T extends LinkOptions>(report: ReviewReport, opts: T): T => (opts.repository === undefined ? { ...opts, repository: report.target.repository } : opts);

function omittedLine(omitted: number, hasDashboard: boolean): string {
  return omitted > 0 ? `**◌ ${plural(omitted, 'lower-severity item')} omitted** to keep this comment within GitHub's length limit.${hasDashboard ? ' The dashboard has the full list.' : ''}` : '';
}

function compose(report: ReviewReport, given: CommentOptions, mode: Mode, limit: number): string {
  const opts = withRepository(report, given);
  const view = viewOf(report);
  const hasDashboard = reviewLink(report.reviewId, opts) !== null;
  const attention = groupFindings(view.primary);
  const intended = intendedGroups(view.secondary);
  const others = groupFindings(view.secondary.filter((f) => f.classification !== 'intended_change'));
  for (const caps of CAP_LEVELS) {
    const said: Said = new Map();
    const blocks = attention.map((g) => attentionBlock(g, report, opts, caps, mode, said));
    const before = mode === 'comment' ? [waitingSection(report, opts), headerSection(report), verdictSentence(report, view), partialLine(report), pendingLine(report)] : [pendingLine(report)]; // The check's summary already says the review is partial, with its reasons.
    const rows = undeclaredRows(report);
    const assemble = (a: number, i: number, o: number, u = 0): string =>
      [
        ...before,
        attentionSection(blocks, a, attention.length),
        intendedSection(intended, i, report, opts, caps, mode),
        undeclaredSection(report, caps, u),
        omittedLine(findingCount(attention.slice(a)) + findingCount(intended.slice(i)) + findingCount(others.slice(o)), hasDashboard),
        detailsSection(report, view, others, o, caps, mode === 'check', opts),
        ...(mode === 'comment' ? [footerSection(report, opts)] : []),
      ]
        .filter((part) => part !== '')
        .join('\n\n');
    const fits = (a: number, i: number, o: number, u = 0) => assemble(a, i, o, u).length <= limit;
    /** Largest count in [0, max] that fits; whole items only, so markup is never cut. */
    const largest = (max: number, test: (n: number) => boolean): number => {
      if (test(max)) return max;
      let lo = 0;
      let hi = max;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (test(mid)) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    // The collapsed, lowest-severity detail goes first; changes that need attention go last. "Also in this PR"
    // is shortened before any finding is left out (RUNTIME-003): it is counted, never dropped, at zero rows.
    const a = largest(attention.length, (n) => fits(n, 0, 0));
    const i = a === attention.length ? largest(intended.length, (n) => fits(a, n, 0)) : 0;
    const u = a === attention.length && i === intended.length ? largest(rows, (n) => fits(a, i, 0, n)) : 0;
    const o = a === attention.length && i === intended.length && u === rows ? largest(others.length, (n) => fits(a, i, n, u)) : 0;
    const out = assemble(a, i, o, u);
    if (out.length > limit) continue;
    // Shorten the bounded lists before giving up items that need attention.
    if (a === attention.length || caps === CAP_LEVELS.at(-1) || assemble(0, 0, 0).length <= limit / 2) return out;
  }
  // Nothing fits even with every list reduced: keep the verdict, which is bounded.
  const minimal = [
    ...(mode === 'comment' ? [headerSection(report), verdictSentence(report, view)] : []),
    `**◌ Details omitted** to keep this within GitHub's length limit (${plural(report.findings.length, 'finding')}).`,
    ...(mode === 'comment' ? [footerSection(report, opts)] : []),
  ].join('\n\n');
  return minimal.length <= limit ? minimal : `**◌ Details omitted** (${plural(report.findings.length, 'finding')}).`;
}

/**
 * The consolidated PR comment (GH-002, GH-009) in GitHub-flavoured Markdown. When the
 * full comment would exceed the limit, whole items are dropped, least severe
 * first, and the comment says how many were left out.
 */
export function renderComment(report: ReviewReport, opts: CommentOptions = {}): string {
  return compose(report, opts, 'comment', opts.maxLength ?? COMMENT_MAX_LENGTH);
}

/** The comment's body without its header and verdict: the check run's `text`. */
export function renderDetails(report: ReviewReport, opts: CommentOptions = {}): string {
  return compose(report, opts, 'check', opts.maxLength ?? COMMENT_MAX_LENGTH);
}

/**
 * The commit, the same verdict sentence as the comment, why a review is partial, and the link: the check run's
 * `summary`. Counts and cost are in the details, as in the comment (GH-011).
 */
export function renderSummary(report: ReviewReport, given: LinkOptions = {}): string {
  const opts = withRepository(report, given);
  const view = viewOf(report);
  const url = reviewLink(report.reviewId, opts);
  return [
    commitLine(report),
    verdictSentence(report, view),
    report.baseline === 'matches_base' ? '' : baselineSentence(report),
    partialLine(report, (report.partialReasons ?? []).length > 0),
    report.partial
      ? diagnostics(report.partialReasons ?? [])
          .slice(0, 5)
          .map((r) => `- ${sentence(r, 300)}`)
          .join('\n')
      : '',
    url ? link('Open the review and its evidence in the dashboard', url) : '',
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}
