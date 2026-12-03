/** Sample reports and a Markdown inertness check for tests. Not used by production code. */
import type { Finding, ReviewReport, Scenario } from '@yomorai/schemas';
import { HEDGE, keepsApproximationSign } from './comment.ts';
import { decodeEntities } from './wording.ts';

export const HEAD_SHA = 'b'.repeat(40);
export const BASE_SHA = 'a'.repeat(40);

export function sampleFinding(over: Partial<Finding> = {}): Finding {
  const id = over.id ?? 'F-001';
  return {
    id,
    category: 'functional',
    classification: 'confirmed_regression',
    severity: 'high',
    confidence: 0.9,
    route: '/checkout',
    viewport: 'desktop-1440',
    component: 'PayButton',
    intentRef: 'none',
    productionEvidence: ['ev-prod-1'],
    previewEvidence: ['ev-prev-1'],
    observation: {
      id: 'obs-' + id,
      category: over.category ?? 'functional',
      kind: 'missing_control',
      summary: 'The Pay button is missing in preview',
      route: over.route ?? '/checkout',
      viewport: 'desktop-1440',
      scenarioId: 'sc-1',
      checkpoint: 'final',
      component: null,
      selector: 'button#pay',
      region: null,
      facts: {},
      productionEvidence: ['ev-prod-1'],
      previewEvidence: ['ev-prev-1'],
      deterministicFailure: true,
      environmentalCause: null,
      severityHint: 'high',
      completeness: 1,
      previewOnly: false,
    },
    assessment: { explanation: 'The checkout form no longer renders its submit control.', model: 'reasoning-model-1', promptVersion: 'classify-v1', visualDescription: null },
    explanation: 'The Pay button is missing in preview',
    recommendedAction: 'Restore the submit control.',
    evidenceCompleteness: 1,
    environmentalCause: null,
    gate: { proposed: 'confirmed_regression', proposedSeverity: 'high', decided: 'confirmed_regression', decidedSeverity: 'high', rules: [] },
    ...over,
  };
}

export function sampleScenario(over: Partial<Scenario> = {}): Scenario {
  return {
    id: 'sc-1',
    name: 'Checkout loads',
    route: '/checkout',
    viewport: 'desktop-1440',
    authProfile: null,
    sources: ['configured'],
    impact: 'configured',
    priority: 200,
    requires: [],
    steps: [{ action: 'navigate', path: '/checkout' }],
    removedInProduction: [],
    productionStopBefore: null,
    status: 'compared',
    notes: [],
    ...over,
  };
}

export function sampleReport(over: Partial<ReviewReport> = {}): ReviewReport {
  return {
    reviewId: 'rev_1',
    target: { repository: 'acme/shop', prNumber: 7, baseSha: BASE_SHA, headSha: HEAD_SHA },
    generatedAt: '2026-11-30T10:00:00.000Z',
    deployments: [],
    baseline: 'matches_base',
    intent: {
      summary: 'Restyles the checkout button.',
      items: [
        {
          id: 'I-1',
          kind: 'expected_visual_change',
          statement: 'The Pay button becomes green',
          basis: 'description',
          source: 'description',
          quote: 'The Pay button becomes green',
          routes: ['/checkout'],
          components: [],
          categories: ['visual'],
        },
      ],
      affectedRoutes: [],
      affectedComponents: [],
      dataDependencies: [],
      navigation: [],
      uncertainty: { level: 'low', reasons: [], openQuestions: [] },
      suspiciousContent: [],
      inferredBy: { model: null, promptVersion: null },
    },
    scenarios: [sampleScenario()],
    findings: [sampleFinding()],
    evidenceGaps: [],
    performance: [],
    categories: { functional: { status: 'completed' } },
    ignoredRuntimeEvents: [],
    maskedRegions: [],
    testCandidates: 0,
    partial: false,
    partialReasons: [],
    conclusion: 'failure',
    costUsd: 0.0123,
    ...over,
  };
}

/** A report with `payload` in every field that originates from the pull request, the pages or a model. */
export function hostileReport(payload: string): ReviewReport {
  const p = payload;
  const finding = (id: string, over: Partial<Finding>): Finding => {
    const base = sampleFinding({ id });
    return {
      ...base,
      route: '/' + p,
      component: p,
      observation: { ...base.observation, summary: p, selector: p, route: '/' + p },
      assessment: { explanation: p, model: p, promptVersion: p, visualDescription: p },
      explanation: p,
      recommendedAction: p,
      ...over,
    };
  };
  return sampleReport({
    partial: true,
    partialReasons: [p],
    conclusion: 'failure',
    intent: {
      summary: p,
      items: [{ id: 'I-1', kind: 'intended_change', statement: p, basis: 'title', source: 'title', quote: p, routes: [p], components: [p], categories: [] }],
      affectedRoutes: [],
      affectedComponents: [],
      dataDependencies: 'undiscoverable',
      navigation: [],
      uncertainty: { level: 'high', reasons: [p], openQuestions: [p] },
      suspiciousContent: [{ where: p, excerpt: p }],
      inferredBy: { model: p, promptVersion: p },
    },
    scenarios: [
      sampleScenario(),
      sampleScenario({ id: 'sc-2', name: p, route: '/' + p, status: 'skipped_limit', notes: [p] }),
      sampleScenario({ id: 'sc-3', name: p, route: '/' + p, status: 'preview_only', notes: [p] }),
    ],
    findings: [
      finding('F-001', {}),
      finding('F-002', { classification: 'unintended_change', severity: 'medium' }),
      finding('F-003', { classification: 'intended_change', severity: 'low' }),
      finding('F-004', { classification: 'environmental_difference', severity: 'info' }),
    ],
    evidenceGaps: [{ kind: 'screenshot', environment: 'preview', scenarioId: 'sc-2', checkpoint: 'final', reason: p }],
    performance: [
      {
        route: '/' + p,
        formFactor: 'desktop',
        provider: p,
        metrics: [
          {
            metric: p,
            production: { median: 1200, spread: 10, values: [1200] },
            preview: { median: null, spread: null, values: [null] },
            delta: null,
            threshold: null,
            verdict: 'not_measured',
            reason: p,
          },
        ],
      },
    ],
    categories: { visual: { status: 'partial', reason: p } },
    ignoredRuntimeEvents: [{ message: p, rule: p, count: 2 }],
    maskedRegions: [{ route: '/' + p, viewport: 'desktop-1440', selector: p, reason: p }],
  });
}

/** Removes code spans and fenced blocks, honouring backslash escapes and fence length. */
export function withoutCode(markdown: string): string {
  let out = '';
  let i = 0;
  while (i < markdown.length) {
    const ch = markdown[i]!;
    if (ch === '\\' && i + 1 < markdown.length) {
      out += ch + markdown[i + 1]!;
      i += 2;
      continue;
    }
    if (ch !== '`') {
      out += ch;
      i++;
      continue;
    }
    let n = 0;
    while (markdown[i + n] === '`') n++;
    let j = i + n;
    let close = -1;
    while (j < markdown.length) {
      if (markdown[j] !== '`') {
        j++;
        continue;
      }
      let m = 0;
      while (markdown[j + m] === '`') m++;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close === -1) {
      out += '⟨open-tick⟩';
      i += n;
    } else {
      out += '⟨code⟩';
      i = close + n;
    }
  }
  return out;
}

const ALLOWED_TAGS = new Set(['<details>', '</details>', '<summary>', '</summary>']);

/**
 * Everything in the Markdown that GitHub would treat as active: tags other
 * than the fixed `<details>` wrapper, mentions, images, links to anywhere but
 * `allowedLinkPrefix`, and bare URLs. An empty list means the text is inert.
 */
export function activeMarkup(markdown: string, allowedLinkPrefix: string | null = null): string[] {
  const problems: string[] = [];
  let text = withoutCode(markdown);
  if (text.includes('⟨open-tick⟩')) problems.push('unterminated code span');
  // Links written by the renderer, to the configured dashboard only.
  text = text.replace(/(?<![\\!])\[([^\]\n]*)\]\(([^)\s]*)\)/g, (whole, _label: string, url: string) => {
    if (allowedLinkPrefix && url.startsWith(allowedLinkPrefix)) return '⟨link⟩';
    problems.push('link: ' + whole.slice(0, 80));
    return '';
  });
  // A backslash-escaped `<` or `&` (an odd number of backslashes before it) is literal text in CommonMark.
  for (const m of text.matchAll(/<\/?[A-Za-z!?][^>\n]*>?/g)) if (!ALLOWED_TAGS.has(m[0]) && !escapedAt(text, m.index)) problems.push('tag: ' + m[0].slice(0, 60));
  for (const m of text.matchAll(/@[A-Za-z0-9_-]/g)) problems.push('mention: ' + text.slice(m.index, m.index + 20));
  if (/(?<!\\)!\[/.test(text)) problems.push('image');
  if (/(?<!\\)\]\(/.test(text)) problems.push('link syntax');
  if (/(?<!\\)\]\[|(?<!\\)\]:/.test(text)) problems.push('reference link');
  if (/(https?|ftp):\/\//i.test(text)) problems.push('bare url');
  if (/\bwww\./i.test(text)) problems.push('www autolink');
  for (const m of text.matchAll(/&#/g)) if (!escapedAt(text, m.index)) problems.push('numeric character reference');
  return problems;
}

/** Whether the character at `index` follows an odd number of backslashes, which escape it. */
function escapedAt(text: string, index: number): boolean {
  let n = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

/* ---------------------------------------------------------------- comment hygiene (GH-011) */

export interface CommentHygieneOptions {
  /**
   * The review had a dashboard URL: then every finding id, also inside `<details>`, must be a link. Without one,
   * a finding id in sight must at least be a plain label (a code span), never loose in a sentence.
   */
  dashboard?: boolean;
  /**
   * The texts the comment was rendered from (every string of the report, see `stringsOf`). A word right before
   * an ellipsis must occur as a whole word in one of them. Without sources that rule is not checked.
   */
  sources?: readonly string[];
}

/** Every string inside a value, for `CommentHygieneOptions.sources`. */
export function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringsOf(v, out);
  return out;
}

/** Markdown as a reader sees it: code spans and link targets dropped, backslash escapes resolved. */
function readable(markdown: string): string {
  return withoutCode(markdown)
    .replace(/\]\([^)\s]*\)/g, ']')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~&<>"])/g, '$1')
    .replace(/​/g, '');
}

const outsideDetails = (markdown: string): string => markdown.replace(/<details>[\s\S]*?<\/details>/g, '');

/**
 * Finding and intent ids (`F-001`, `I-2`) that are not the text of a link. Without a dashboard a finding id may
 * be a plain label in a code span (there is nothing to link to); an intent id never may.
 */
function unlinkedIds(markdown: string, dashboard: boolean): string[] {
  const text = markdown.replace(/`+([^`\n]*?)`+/g, (whole, inner: string) => (!dashboard && /^F-\d+$/.test(inner.trim()) ? '⟨id⟩' : inner));
  const out: string[] = [];
  for (const m of text.matchAll(/\b[FI]-\d+\b/g)) {
    const before = text.slice(0, m.index);
    const inLabel = before.lastIndexOf('[') > before.lastIndexOf(']') && /^[^\]\n]*\]\(/.test(text.slice(m.index));
    const inUrl = /\]\([^)\s]*$/.test(before);
    if (!inLabel && !inUrl) out.push(m[0]);
  }
  return out;
}

/** The text in items a reader reads as one: a labelled finding with its lines, a list item with its sub-items. */
function items(markdown: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  for (const line of markdown.split('\n')) {
    if (/^(#{2,4} |- [●▲■◌≈ℹ] |\*\*[●▲■◌≈ℹ] |<details>|<\/details>)/.test(line) && current.length) {
      out.push(current.join('\n'));
      current = [];
    }
    current.push(line);
  }
  if (current.length) out.push(current.join('\n'));
  return out;
}

/** A line's clauses of five words or more, normalised; quoted text is left out (an element's text may rightly recur). */
function clauses(line: string): string[] {
  return line
    .replace(/“[^”]*”|"[^"]*"|‘[^’]*’/g, ' ')
    .toLowerCase()
    .split(/[—:;.()·,]|\s-\s/)
    .map((c) =>
      c
        .replace(/[^a-z0-9' ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((c) => c.split(' ').length >= 5);
}

/** A hedge word (the list `humanize` uses) or an approximation sign. */
const HEDGE_OR_SIGN = String.raw`(?:[~≈]|\b${HEDGE}(?![\w.]))`;
const APPROXIMATION_TWICE = new RegExp(String.raw`${HEDGE_OR_SIGN}\s*${HEDGE_OR_SIGN}\s*\d`, 'gi');

/**
 * GH-011: what a person reading a rendered comment or check output would trip over. One entry per problem; an
 * empty list means the text passes:
 *
 * - character references (`&amp;`, `&lt;`, `&quot;`, `&#…`) that would show literally, unless the text the
 *   comment was rendered from has them once decoded (page text shown faithfully, with `sources`), or
 *   backslash-escaped author formatting (`\*\*`, `\_\_`);
 * - finding and intent ids outside links where a reader sees them (and anywhere, with a dashboard);
 * - snake_case internal names in sight; tag names used as words ("Div element", `P "…"`); a bare "› element";
 * - an analysis question put to the reader ("Open question:");
 * - a word cut before an ellipsis (with `sources`);
 * - an AI assessment that contradicts the label without the disagreement sentence;
 * - a verdict that says nothing else changed above an undescribed change, or a ✅ above an unexplained count of
 *   unintended changes;
 * - an "As intended" line whose AI assessment doubts or contradicts the label without the disagreement sentence;
 * - ARIA roles used as nouns ("contentinfo", "› region", "› banner") and a mount point's "Root" in a breadcrumb;
 * - ISO timestamps (`2026-12-02T21:00:00.000Z`) and pixel coordinates ("area at 774, 643") in prose;
 * - grammar left by templates: "(s)", "steps 6 activate", a doubled full stop;
 * - a rewrite spliced into a clause ("list of no route is"), an approximation said twice ("~about 38 px"), and a
 *   backslash shown before "~" (an escaped escape, or an approximation sign escaped instead of said in words);
 * - empty sections, and a reason said twice on one line.
 */
export function commentProblems(markdown: string, opts: CommentHygieneOptions = {}): string[] {
  const problems: string[] = [];
  const add = (what: string, sample: string) => problems.push(`${what}: ${sample.replace(/\s+/g, ' ').slice(0, 140)}`);
  const around = (i: number) => markdown.slice(Math.max(0, i - 30), i + 40);

  // A reference the sources hold as text (decoded once, as the renderer decodes author text) is shown faithfully.
  const literal = new Set<string>();
  for (const src of opts.sources ?? []) for (const t of [src, decodeEntities(src)]) for (const m of t.matchAll(/&(?:[a-z]{2,8}|#x?[0-9a-f]+);/gi)) literal.add(m[0].toLowerCase());
  for (const m of markdown.matchAll(/&(?:amp|lt|gt|quot|apos|nbsp);|&#x?[0-9a-f]+;?/gi)) if (!literal.has(m[0].toLowerCase())) add('character reference shown literally', around(m.index));
  // Paired markers only: a class name such as `hero\_\_content` renders as written.
  for (const m of markdown.matchAll(
    /(?<![A-Za-z0-9])\\\*\\\*(?=\S)[^\n]*?\S\\\*\\\*(?![A-Za-z0-9])|(?<![A-Za-z0-9])\\_\\_(?=\S)[^\n]*?\S\\_\\_(?![A-Za-z0-9])|\\~\\~(?=\S).*?\\~\\~|\\`[^`\n]*?\\`|\\\]\\\(/g,
  ))
    add('escaped author formatting shown literally', around(m.index));

  const visible = outsideDetails(markdown);
  for (const id of unlinkedIds(opts.dashboard ? markdown : visible, opts.dashboard === true))
    add(opts.dashboard ? 'finding or intent id without a link' : 'finding or intent id in sight without a link', id);

  const seen = readable(visible);
  for (const m of seen.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) add('internal name in sight', m[0]);
  for (const m of readable(markdown).matchAll(
    /› element\b|\b(?:Div|Span|Section|P|Li|Ul|Img|Svg|div|span) element\b|(?:^|[—:.>] |\*\* )(?:P|Span|Div|Li|A|Section) "|(?:^|[—:.] )(?:Span|Div) [a-z]/gm,
  ))
    add('tag name used as a word', m[0]);
  for (const m of readable(markdown).matchAll(/\bOpen question:[^\n]*/g)) add('analysis question put to the reader', m[0]);
  // GH-011: ARIA roles are not words a reader uses; nor is an application's mount point.
  const all = readable(markdown);
  for (const m of all.matchAll(/\b(?:contentinfo|complementary)\b|(?:›|\b[Tt]he)\s+(?:banner|region)\b|›\s*Root\b/g)) add('ARIA role used as a noun', m[0]);
  for (const m of all.matchAll(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\b/g)) add('ISO timestamp in prose', m[0]);
  for (const m of all.matchAll(/\barea at \d+,\s?\d+|\bdiffer at \d+,\s?\d+|\bat \(?x\s?=\s?\d+/gi)) add('pixel coordinates in prose', m[0]);
  for (const m of all.matchAll(/\b[A-Za-z]+\(s\)|\bsteps \d+ (?!and\b|to\b)[a-z]+|[A-Za-z)”"]\.\.(?!\.)/g)) add('template grammar', m[0]);
  // A rewrite spliced into the middle of a clause: "The computed list of no route is reached …".
  for (const m of all.matchAll(/\b(?:list|set) of no route\b|\bof no route (?:is|are)\b/gi)) add('rewrite spliced into a clause', m[0]);
  // An approximation said twice ("~about 38 px", "about approximately 38 px"), with the hedge words `humanize` knows.
  for (const m of all.matchAll(APPROXIMATION_TWICE)) add('approximation said twice', m[0]);
  // A backslash a reader sees before "~": an escaped escape ("\\~"), or an approximation sign kept as a sign where
  // `humanize` says it in words (not "HEAD~2", a version range or a relation such as "a ~ 5").
  const plain = withoutCode(markdown);
  for (const m of plain.matchAll(/\\\\~/g)) add('backslash shown before ~', around(m.index));
  for (const line of plain.split('\n')) if (/\\~\s?\d/.test(line) && keepsApproximationSign(line.replace(/\\~/g, '~'))) add('backslash shown before ~', line.slice(0, 70));

  if (opts.sources) {
    const words = new Set<string>();
    for (const s of opts.sources) for (const w of s.split(/[^\p{L}\p{N}'’]+/u)) if (w) words.add(w.toLowerCase());
    for (const m of readable(markdown).matchAll(/([\p{L}\p{N}'’]+)…/gu)) if (!words.has(m[1]!.toLowerCase())) add('word cut before an ellipsis', m[0]);
  }

  for (const item of items(markdown)) {
    const head = item.split('\n')[0] ?? '';
    const label = /(Unintended change|Confirmed regression|Informational|Inconclusive)/.test(head);
    const ai = [...item.matchAll(/\*\*AI assessment:\*\*([^\n]*)/g)].map((m) => m[1]).join(' ');
    if (
      label &&
      /\b(match(es|ing)? (the |its )?(intended|expected|description|intent)|as (intended|described)|(the|an) intended (change|addition)|consistent with the (intended|description))\b/i.test(ai) &&
      !/The AI (thinks|proposed)/.test(item)
    )
      add('AI assessment contradicts the label without saying so', head);
    // An intended change whose AI assessment doubts it ("may intend this, but …", "unintended", "not described").
    if (
      /^- ● /.test(head) &&
      /\b(may|might|could) (intend|be intended|be meant)|\bunintended\b|\bnot (described|intended|mentioned|in the description)\b|\bdoes(?:n't| not) (match|mention|describe)|\bunclear\b|\belsewhere\b|\bbut\b/i.test(
        ai,
      ) &&
      !/The AI (thinks|proposed)/.test(item)
    )
      add('AI assessment doubts an intended change without saying so', head);
  }

  const verdict = markdown.split('\n').find((l) => /^\*\*(✅|❌|⚠️|◌)/.test(l)) ?? '';
  if (/nothing else (changed|needs)/i.test(verdict) && /### Also in this PR, not in the description/.test(markdown) && !/also makes/.test(verdict))
    add('verdict says nothing else changed above an undescribed change', verdict);
  if (verdict.includes('✅') && /\b[1-9]\d* unintended changes?\b/.test(readable(markdown))) add('green verdict above an unexplained count of unintended changes', verdict);

  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{2,4} /.test(lines[i]!)) continue;
    const level = /^#+/.exec(lines[i]!)![0].length;
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() === '') j++;
    const next = lines[j];
    if (next === undefined || next === '</details>' || (/^#{2,4} /.test(next) && /^#+/.exec(next)![0].length <= level)) add('empty section', lines[i]!);
  }
  for (const m of markdown.matchAll(/<summary>[^<]*<\/summary>\s*<\/details>/g)) add('empty collapsed section', m[0]);

  for (const line of readable(markdown).split('\n')) {
    const cs = clauses(line);
    if (cs.some((a, i) => cs.some((b, j) => i !== j && b.includes(a)))) add('reason said twice', line);
  }
  return [...new Set(problems)];
}
