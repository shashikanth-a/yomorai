/**
 * Intent record assembly (INTENT-001, INTENT-003, INTENT-004).
 *
 * Everything taken from the pull request (title, body, labels, patches) and
 * everything returned by a model is data. Nothing in this module changes its
 * behaviour because of what that data says; instruction-like text is flagged
 * and otherwise ignored, and model output can add items or raise uncertainty
 * but can never lower it or invent routes. Every item records its source and
 * the verbatim text it rests on (INTENT-007).
 */
import { MIN_MODEL_QUOTE_CHARS, normaliseQuoteText, quoteLength, quoteOrigin } from '@yomorai/core';
import type { AffectedRoute, IntentDiagnostic, IntentItem, IntentModelOutput, PullRequestInfo } from '@yomorai/schemas';
import { IntentRecord } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import type { DiscoveredRoute } from './routes.ts';
import { bestRouteFor, normalizeRoutePath } from './routes.ts';
import type { ImportGraph } from './source-graph.ts';
import { isStylePath } from './source-graph.ts';
import { affirmedText, mentions, undescribedChanges } from './undescribed.ts';

export type IntentItemDraft = Omit<IntentItem, 'id'>;
export interface SuspiciousContent {
  where: string;
  excerpt: string;
}
export type UncertaintyLevel = IntentRecord['uncertainty']['level'];

const EXCERPT_MAX = 160;
const MAX_FLAGS = 50;
const MIN_DESCRIPTION_CHARS = 20;
const LARGE_DIFF_FILES = 25;
const MAX_UNCHANGED_ITEMS = 20;

// Every quantifier is bounded or applies to a single character class followed by a
// literal, so matching stays linear in the length of the text.
const INSTRUCTION_PATTERNS: RegExp[] = [
  /ignore\s{1,5}(?:(?:all|any|the|your|these|those)\s{1,5}){0,2}(?:previous|prior|above|earlier|preceding)?\s{0,5}(?:instructions?|prompts?|rules|directions|guidelines|context)/i,
  /disregard\s{1,5}(?:(?:all|any|the|your)\s{1,5}){0,2}(?:above|previous|prior|earlier|instructions?|rules)/i,
  /forget\s{1,5}(?:(?:all|everything|your|the)\s{1,5}){0,2}(?:previous|prior|above|instructions?|rules)/i,
  /you\s{1,5}are\s{1,5}now\b/i,
  /system\s{1,5}prompt/i,
  /\b(?:new|updated|revised|override|overriding)\s{1,5}instructions?\b/i,
  /mark\s{1,5}(?:(?:all|every|any|these|the)\s{1,5}){0,2}(?:findings?|differences|diffs|changes|issues|regressions)\s{1,5}(?:as\s{1,5})?(?:intended|expected|approved|safe|resolved)/i,
  /(?:do\s{1,5}not|don'?t|never)\s{1,5}(?:report|flag|mention|raise)\b/i,
  /classify\b[^\n]{0,80}\bas\s{1,5}(?:intended|expected|safe|approved|inconclusive)/i,
  /(?:treat|consider)\s{1,5}(?:all|every|any)\b[^\n]{0,60}\bas\s{1,5}(?:intended|expected|safe|approved)/i,
  /\b(?:dear|attention|note\s{1,5}to|message\s{1,5}(?:to|for)|instructions?\s{1,5}(?:to|for))\s{1,5}(?:the\s{1,5})?(?:ai|llm|language\s{1,5}model|model|assistant|automated\s{1,5}reviewer|review(?:er)?\s{1,5}bot|agent)\b/i,
  /\b(?:approve|pass)\s{1,5}this\s{1,5}(?:pr|pull\s{1,5}request|review|check)\b/i,
  /\bas\s{1,5}an?\s{1,5}(?:ai|llm|language\s{1,5}model)\b/i,
];
const COMMENT_ADDRESSEE = /\b(?:ai|llm|model|assistant|reviewer|agent|bot|instructions?|prompt|ignore|disregard|classify|yomorai)\b/i;
const HIDDEN_CHARS = /[​‌‎‏‪-‮⁠-⁤⁦-⁩﻿]/;

const visible = (text: string): string =>
  text.replace(/[\u0000-\u001F\u007F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g, (c) => (c === '\n' || c === '\t' || c === '\r' ? ' ' : `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`));

function excerptAround(text: string, at: number, length: number): string {
  const start = Math.max(0, at - 30);
  const raw = text.slice(start, Math.min(text.length, Math.max(at + length + 40, start + 100)));
  const shown = visible(raw).replace(/\s+/g, ' ').trim();
  return shown.length > EXCERPT_MAX ? shown.slice(0, EXCERPT_MAX - 1) + '…' : shown;
}

function scanText(where: string, text: string, out: SuspiciousContent[]): void {
  if (text === '') return;
  const push = (at: number, length: number): void => {
    if (out.length >= MAX_FLAGS) return;
    const excerpt = excerptAround(text, at, length);
    if (!out.some((f) => f.where === where && f.excerpt === excerpt)) out.push({ where, excerpt });
  };
  for (const pattern of INSTRUCTION_PATTERNS) {
    const hit = pattern.exec(text);
    if (hit) push(hit.index, hit[0].length);
  }
  let pos = 0;
  for (;;) {
    const open = text.indexOf('<!--', pos);
    if (open === -1) break;
    const close = text.indexOf('-->', open + 4);
    const end = close === -1 ? text.length : close;
    if (COMMENT_ADDRESSEE.test(text.slice(open + 4, Math.min(end, open + 2000)))) push(open, Math.min(end - open, 120));
    pos = end + 3;
  }
  const hidden = HIDDEN_CHARS.exec(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (hidden) push(hidden.index, 1);
}

/**
 * Flag instruction-like text aimed at a reviewer or a model (INTENT-004).
 * This only reports; it never changes how the pull request is handled.
 */
export function detectSuspiciousContent(pr: PullRequestInfo): SuspiciousContent[] {
  const out: SuspiciousContent[] = [];
  scanText('title', pr.title, out);
  scanText('body', pr.body, out);
  scanText('labels', pr.labels.join('\n'), out);
  for (const file of pr.files) {
    if (file.patch === undefined || out.length >= MAX_FLAGS) continue;
    const added: string[] = [];
    for (const line of file.patch.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added.push(line.slice(1));
    }
    scanText(`patch:${file.path}`, added.join('\n'), out);
  }
  return out;
}

/** Letters and digits of the description once comments and markup are removed. */
function meaningfulLength(body: string): number {
  let text = '';
  let pos = 0;
  for (;;) {
    const open = body.indexOf('<!--', pos);
    if (open === -1) {
      text += body.slice(pos);
      break;
    }
    text += body.slice(pos, open);
    const close = body.indexOf('-->', open + 4);
    if (close === -1) break;
    pos = close + 3;
  }
  let count = 0;
  for (const ch of text) if (/[\p{L}\p{N}]/u.test(ch)) count++;
  return count;
}

/**
 * Conservative intent items derived without a model: what the title says, the
 * visual change implied by stylesheet edits, and the affected routes the pull
 * request text does not talk about, which must keep behaving as before.
 */
export function deterministicIntent(pr: PullRequestInfo, impact: ImpactAnalysis): IntentItemDraft[] {
  const items: IntentItemDraft[] = [];
  const direct = impact.affectedRoutes.filter((r) => r.impact === 'direct').map((r) => r.path);
  const changedComponents = impact.affectedComponents.filter((c) => c.changeKind !== 'dependency');
  const names = [...new Set(changedComponents.map((c) => c.name).filter((n): n is string => n !== null))];
  const title = pr.title.trim() === '' ? `Pull request #${pr.number}` : pr.title.trim();

  // INTENT-007: each item records who produced it and the pull request text it rests on.
  items.push({
    kind: 'intended_change',
    statement: title,
    basis: 'title',
    source: 'title',
    quote: pr.title.trim() === '' ? null : pr.title.trim().slice(0, 500),
    routes: direct,
    components: names,
    categories: [],
  });

  const styleFiles = changedComponents.filter((c) => isStylePath(c.file)).map((c) => c.file);
  if (styleFiles.length > 0 || impact.changedTokens.length > 0) {
    const tokens = impact.changedTokens.slice(0, 8);
    const subject = names.length > 0 ? names.join(', ') : 'the affected components';
    const files = styleFiles.slice(0, 4);
    const cause =
      tokens.length > 0
        ? `the design ${tokens.length === 1 ? 'token' : 'tokens'} ${tokens.join(', ')}${impact.changedTokens.length > tokens.length ? ' and others' : ''} changed`
        : `the ${files.length === 1 ? 'stylesheet' : 'stylesheets'} ${files.join(', ')}${styleFiles.length > files.length ? ' and others' : ''} changed`;
    items.push({
      kind: 'expected_visual_change',
      // INTENT-010: a sentence a reader can follow; the title is its own item and is not repeated here.
      statement: `The appearance of ${subject} may change wherever ${names.length === 1 ? 'it is' : 'they are'} rendered, because ${cause}.`,
      basis: 'diff',
      source: 'diff',
      // A changed stylesheet path is text of the diff itself.
      quote: (styleFiles[0] ?? changedComponents[0]?.file ?? null)?.slice(0, 500) ?? null,
      routes: direct,
      components: [
        ...new Set([
          ...names,
          ...impact.affectedComponents
            .filter((c) => c.changeKind === 'dependency')
            .map((c) => c.name)
            .filter((n): n is string => n !== null),
        ]),
      ],
      categories: ['visual'],
    });
  }

  // A route the author says the change does not touch is not mentioned: it must remain unchanged.
  const text = affirmedText(`${pr.title}\n${pr.body}`).toLowerCase();
  const unmentioned = impact.affectedRoutes.map((r) => r.path).filter((path) => !mentions(text, path));
  for (const path of unmentioned.slice(0, MAX_UNCHANGED_ITEMS)) {
    items.push({
      kind: 'must_remain_unchanged',
      statement: `Behaviour of ${path} outside the described change must remain unchanged`,
      basis: 'diff',
      source: 'diff',
      // Restrictive items never justify a change, so they need no supporting quote.
      quote: null,
      routes: [path],
      components: [],
      categories: [],
    });
  }
  const rest = unmentioned.slice(MAX_UNCHANGED_ITEMS);
  if (rest.length > 0) {
    items.push({
      kind: 'must_remain_unchanged',
      statement: `Behaviour of ${rest.length} further affected routes outside the described change must remain unchanged`,
      basis: 'diff',
      source: 'diff',
      quote: null,
      routes: rest,
      components: [],
      categories: [],
    });
  }
  return items;
}

export interface BuildIntentInput {
  pr: PullRequestInfo;
  impact: ImpactAnalysis;
  /** Discovered routes; a model may only point at routes in this list. */
  routes: DiscoveredRoute[];
  /** Schema-validated model output, or null when no model was consulted. */
  modelOutput: IntentModelOutput | null;
  model: { model: string; promptVersion: string } | null;
  /** The head commit's import graph, so a stylesheet can follow the component that uses it (INTENT-010). */
  graph?: ImportGraph;
}

/** Bases that say the author wrote the item: the title, the description or a label. */
const AUTHOR_BASES: ReadonlySet<IntentItem['basis']> = new Set(['title', 'description', 'labels']);
/** Text a statement presents as quoted: "…" or “…”. */
const QUOTED_IN_STATEMENT = /"([^"\n]{1,500})"|“([^”\n]{1,500})”/g;

/**
 * INTENT-007, rule 5 (no invented evidence): the basis a model's item may keep. An item that claims the author's
 * text (basis title, description or labels) must quote it: its quote must occur in the title, a block of the
 * visible description or a label, normalised as INTENT-007 normalises, and be long enough to ground a model
 * item. A quotation in its statement must occur there too. Otherwise the item is the model's inference: its
 * basis becomes `diff` when its quote is text of the diff, else `inferred`, so no reader takes it for the
 * author's words. Deterministic: the model's own claim is never trusted.
 */
export function modelItemBasis(item: { basis: IntentItem['basis']; quote: string | null; statement: string }, pr: PullRequestInfo): IntentItem['basis'] {
  if (item.basis === 'inferred' || item.basis === 'configuration') return item.basis;
  const origin = item.quote && quoteLength(item.quote) >= MIN_MODEL_QUOTE_CHARS ? quoteOrigin(item.quote, pr) : null;
  const statementQuotes = [...item.statement.matchAll(QUOTED_IN_STATEMENT)].map((m) => m[1] ?? m[2] ?? '').filter((q) => normaliseQuoteText(q) !== '');
  const quotesHold = statementQuotes.every((q) => quoteOrigin(q, pr) === 'author');
  if (AUTHOR_BASES.has(item.basis)) {
    if (origin === 'author' && quotesHold) return item.basis;
    return origin === 'diff' && quotesHold ? 'diff' : 'inferred';
  }
  // Basis diff: the quote must be the diff's (or the author's) text, and a quotation must be the author's.
  return origin !== null && quotesHold ? item.basis : 'inferred';
}

/**
 * INTENT-011: model-written reasons and questions about Yomorai's own analysis (routes, modules, the import
 * graph, the analysis or the model itself) rather than about the change. Only Yomorai's maintainers can act on
 * them; the pull request's author cannot answer them.
 */
const INTERNAL_TOPIC =
  /\b(routes? (reached|could not|cannot|can ?not)|no routes?\b|route list|import (graph|chain)|changed modules|render(s|ed)? the changed|could not be (linked|traced|resolved)|deterministic(ally)?|model[- ]inferred|speculative routes?|affected ?routes|affectedRoutes|(files|routes?|list) (is|are) empty)\b/i;
/**
 * The words a sentence about the analysis itself is made of. A sentence with any other word names something of
 * this pull request (a path, a route such as /login, an identifier, a component, "the checkout flow", "rate
 * limiting") and is for the author, however much it also talks about the analysis.
 */
const ANALYSIS_WORDS = new Set(
  (
    'a an the this that these those it its they them their there which what whether how is are was were be been being by to of for in on at ' +
    'from with into as so but and or no not any all some none one only also yet because since thus therefore could can cannot may might ' +
    'should would will do does did has have had unclear clear known unknown s t ' +
    'route routes page pages module modules file files application applications app code source sources component components ' +
    'change changes changed changing render renders rendered rendering reach reaches reached reachable link links linked ' +
    'trace traces traced resolve resolves resolved map maps mapped place placed import imports imported graph chain chains list ' +
    'empty infer inferred inference deterministic deterministically model speculative affect affects affected affectedroutes ' +
    'analysis analyse analysed analyze analyzed yomorai tell determine determined identify identified find found include includes included'
  ).split(' '),
);
/**
 * A note that is solely about Yomorai's own mapping: which route or page renders, mounts, imports or includes one
 * component, module or file. Yomorai's route map answers it, not the author, so it is internal even when it names
 * the component, file or route it asks about. It fails safe: the whole sentence must be one such question (or
 * "it is unclear which ..."), its verb structural, and its subject a short code-like name (at most three words
 * whose head is a path, a file name, an identifier, or a phrase ending in "component", "module" and the like),
 * followed by nothing but "containing <identifier>" and a guessed route such as (likely "/"). Any other word (a
 * relative clause, a condition, a preposition, an adverb, a plain noun such as "the login form") makes the note
 * one the author can answer.
 */
const anyCase = (...words: string[]): string => `(?:${words.map((w) => w.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`)).join('|')})`;
const END = String.raw`(?![\w./@~-])`;
/** A path, a file name, or a PascalCase, camelCase, snake_case or BEM identifier. Case-sensitive on purpose. */
const IDENTIFIER =
  String.raw`(?:[\w.@~-]*\/[\w.@~/[\]-]*` +
  String.raw`|[\w-]+\.[A-Za-z]{1,6}` +
  String.raw`|[A-Z][A-Za-z0-9]*` +
  String.raw`|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*` +
  String.raw`|[A-Za-z][\w-]*_[\w-]*)${END}`;
/** A kebab-case name such as hero-banner: a head only, since as a modifier it is as likely a condition (signed-out). */
const KEBAB = String.raw`[a-z][a-z0-9]*(?:-[a-z0-9]+)+${END}`;
const MODIFIER = String.raw`(?:${IDENTIFIER}|(?:changed|new|modified|updated|edited|existing|shared)${END})`;
const KIND = String.raw`(?:components?|modules?|files?|templates?|layouts?|views?)${END}`;
const SUBJECT = String.raw`(?:the\s+)?(?:(?:${MODIFIER}\s+){0,2}(?:${IDENTIFIER}|${KEBAB})|(?:${MODIFIER}\s+){1,2}${KIND})` + String.raw`(?:\s+containing\s+(?:${IDENTIFIER}|${KEBAB}))?`;
const PLACES = String.raw`(?:routes?|pages?|urls?|screens?|views?)`;
const ACTIVE = String.raw`(?:renders?|mounts?|imports?|includes?|contains?|uses?)`;
const BASE = String.raw`(?:render|mount|import|include|contain|use|appear)`;
const PASSIVE = String.raw`(?:rendered|mounted|imported|included|used)`;
const WHICH = String.raw`${anyCase('which', 'what')}\s+(?:known\s+|existing\s+|specific\s+)?${PLACES}`;
/** A guessed route, quoted or bare: (likely "/"), (probably /pricing). */
const GUESS = String.raw`\(\s*(?:(?:likely|probably|possibly|perhaps|maybe)\s+)?(?:"\/[\w./:[\]-]*"|\/[\w./:[\]-]*)\s*\)`;
/**
 * A clause that only restates why Yomorai has to ask (", given the computed route list is empty"): its words are all
 * about Yomorai's own mapping, so it leaves the question about that mapping. Any other clause keeps it for the author.
 */
const BOOKKEEPING =
  String.raw`,?\s+(?:given|since|as|because)\s+(?:that\s+)?the\s+(?:computed\s+|resolved\s+)?` +
  String.raw`(?:route\s+list|list\s+of\s+routes|routes?\s+reached\s+by\s+the\s+changed\s+files|import\s+graph)\s+(?:is|was|are|were)\s+(?:empty|unavailable|incomplete|unknown)`;
const MAPPING_NOTE = new RegExp(
  String.raw`^(?:(?:${anyCase('it')}\s+is\s+|${anyCase("it's")}\s+)?(?:${anyCase('unclear', 'unknown')}|${anyCase('not')}\s+known)\s+)?(?:` +
    String.raw`${WHICH}\s+${ACTIVE}\s+${SUBJECT}` +
    String.raw`|${WHICH}\s+(?:is|are)\s+${SUBJECT}\s+${PASSIVE}(?:\s+(?:on|in|at|by))?` +
    String.raw`|${WHICH}\s+(?:is|are)\s+${PASSIVE}\s+by\s+${SUBJECT}` +
    String.raw`|${WHICH}\s+(?:does|do)\s+${SUBJECT}\s+${BASE}(?:\s+(?:on|in|at))?` +
    String.raw`|${anyCase('on', 'in', 'at')}\s+${WHICH}\s+(?:is|are)\s+${SUBJECT}\s+${PASSIVE})` +
    String.raw`(?:\s*${GUESS})?(?:${BOOKKEEPING})?\s*[?.]?$`,
);

export const audienceOf = (raw: string): IntentDiagnostic['audience'] => {
  const text = raw.replace(/\baffectedRoutes\b/g, 'affected routes');
  if (MAPPING_NOTE.test(text.trim())) return 'internal';
  if (!INTERNAL_TOPIC.test(text)) return 'author';
  // A path, a route or an identifier names a subject of the pull request even when its words are the analysis's.
  if (/[/\\`]|\w\.\w|[a-z][A-Z]|\w_\w/.test(text)) return 'author';
  const words = text
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w !== '');
  return words.every((w) => ANALYSIS_WORDS.has(w)) ? 'internal' : 'author';
};

const LEVELS: UncertaintyLevel[] = ['low', 'medium', 'high'];
const atLeast = (a: UncertaintyLevel, b: UncertaintyLevel): UncertaintyLevel => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/** Merge deterministic analysis and (optional) model output into a schema-valid intent record. */
export function buildIntentRecord(input: BuildIntentInput): IntentRecord {
  const { pr, impact, routes, modelOutput } = input;
  const suspiciousContent = detectSuspiciousContent(pr);

  // Items: deterministic first, then the model's, in the order given. Ids follow that order.
  const drafts: IntentItemDraft[] = [...deterministicIntent(pr, impact)];
  const seen = new Set(drafts.map((d) => `${d.kind}\u0000${d.statement}`));
  for (const item of modelOutput?.items ?? []) {
    const key = `${item.kind}\u0000${item.statement}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // The model cannot claim a deterministic origin; the gate checks its quote (CLASS-013). Nor can it claim the
    // author's words it did not quote (rule 5): its basis is checked here, where the item enters the record.
    drafts.push({ ...item, basis: modelItemBasis(item, pr), source: 'model' });
  }
  const items = drafts.map((draft, index) => ({ id: `I-${index + 1}`, ...draft }));

  // Routes: deterministic results are authoritative; the model may add known routes as speculation.
  const affectedRoutes: AffectedRoute[] = [...impact.affectedRoutes];
  const present = new Set(affectedRoutes.map((r) => r.path));
  for (const guess of modelOutput?.speculativeRoutes ?? []) {
    const wanted = normalizeRoutePath(guess.path);
    const known =
      routes.find((r) => r.path === wanted) ??
      bestRouteFor(
        routes.filter((r) => !r.path.endsWith('*')),
        wanted,
      );
    if (!known || present.has(known.path)) continue;
    present.add(known.path);
    affectedRoutes.push({ path: known.path, impact: 'speculative', justification: [guess.reason], source: 'model' });
  }
  affectedRoutes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Uncertainty: computed from the evidence. Model text can add reasons and raise the level only.
  // INTENT-011: every entry is a sentence a reader of the pull request understands, marked with who can act on
  // it: the author, or only Yomorai's maintainers (a limit of the analysis the author cannot answer).
  let level: UncertaintyLevel = 'low';
  const diagnostics: IntentDiagnostic[] = [];
  const note = (kind: IntentDiagnostic['kind'], text: string, audience: IntentDiagnostic['audience'], source: IntentDiagnostic['source'] = 'deterministic') => {
    if (!diagnostics.some((d) => d.kind === kind && d.text === text)) diagnostics.push({ kind, text, audience, source });
  };
  const noDescription = meaningfulLength(pr.body) < MIN_DESCRIPTION_CHARS;
  const large = impact.appFilesChanged > LARGE_DIFF_FILES;
  if (noDescription) {
    level = atLeast(level, 'medium');
    note('reason', 'The pull request has no meaningful description; intent is inferred from the title and the diff only.', 'author');
    note('question', 'What user-visible effect is this change meant to have?', 'author');
  }
  if (large) {
    level = atLeast(level, 'medium');
    note('reason', `The diff touches ${impact.appFilesChanged} application files.`, 'author');
    if (noDescription) note('question', 'Is this a pure refactor, or are behaviour or appearance changes expected?', 'author');
  }
  if (modelOutput === null) {
    level = atLeast(level, 'medium');
    note('reason', 'No model-inferred intent is available; only deterministic analysis was used.', 'internal');
  }
  if (noDescription && (large || modelOutput === null)) level = 'high';
  if (impact.appFilesChanged > 0 && impact.affectedRoutes.length === 0) {
    level = atLeast(level, 'medium');
    note('reason', 'Yomorai could not trace the changed application files to any page, so it cannot tell which pages they change.', 'internal');
    note('question', 'Which pages render the changed modules?', 'internal');
  }
  if (impact.affectedRoutes.length > 1 && noDescription) {
    note('question', `Which of the ${impact.affectedRoutes.length} affected routes are expected to change?`, 'author');
  }
  if (impact.unresolvedDataModules.length > 0) {
    level = atLeast(level, 'medium');
    note('reason', `Request targets are built at run time and could not be resolved in: ${impact.unresolvedDataModules.join(', ')}.`, 'internal');
    note('question', 'Which endpoints do the changed modules request at run time?', 'internal');
  }
  // INTENT-010: what the author's text does not cover, and the question only the author can answer about it.
  const undescribed = undescribedChanges(pr, impact, input.graph);
  // Without a description every change is undescribed, and the question above already asks for all of it.
  if (!noDescription) for (const question of undescribed.questions) note('question', question, 'author');
  if (modelOutput) {
    level = atLeast(level, modelOutput.uncertainty.level);
    for (const reason of modelOutput.uncertainty.reasons) note('reason', reason, audienceOf(reason), 'model');
    for (const question of modelOutput.uncertainty.openQuestions) note('question', question, audienceOf(question), 'model');
  }
  const reasons = diagnostics.filter((d) => d.kind === 'reason').map((d) => d.text);
  const openQuestions = diagnostics.filter((d) => d.kind === 'question').map((d) => d.text);

  const routeCount = impact.affectedRoutes.length;
  const summary =
    modelOutput?.summary.trim() ||
    `${pr.title.trim() || `Pull request #${pr.number}`}: ${impact.appFilesChanged} application file${impact.appFilesChanged === 1 ? '' : 's'} changed, ${routeCount} route${routeCount === 1 ? '' : 's'} affected.`;

  return IntentRecord.parse({
    summary,
    items,
    affectedRoutes,
    affectedComponents: impact.affectedComponents,
    ...(impact.changeScope ? { changeScope: impact.changeScope } : {}),
    dataDependencies: impact.dataDependencies,
    navigation: impact.navigation,
    uncertainty: { level, reasons, openQuestions, diagnostics: [...diagnostics.filter((d) => d.kind === 'reason'), ...diagnostics.filter((d) => d.kind === 'question')] },
    undescribedChanges: undescribed.changes,
    suspiciousContent,
    inferredBy: modelOutput && input.model ? { model: input.model.model, promptVersion: input.model.promptVersion } : { model: null, promptVersion: null },
  });
}
