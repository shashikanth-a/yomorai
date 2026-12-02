/**
 * The single consolidated pull-request comment (GH-002) and the Markdown body
 * shared with the check run. Pure string building: no I/O, no platform APIs.
 *
 * GH-003: every value that originates from the pull request, the pages or a
 * model is passed through `md` or `code`. The only raw HTML is the fixed
 * `<details>` wrapper written here.
 */
import type { EvidenceGap, Finding, ReviewReport, Scenario, SpendView } from '@yomorai/schemas';
import { code, findingLink, link, md, modelName, reviewLink, type LinkOptions } from './markdown.ts';
import {
  BASELINE_TEXT,
  classificationLabel,
  formatCost,
  formatDelta,
  formatNumber,
  perfVerdictLabel,
  plural,
  scenarioStatusLabel,
  severityLabel,
  shortSha,
  verdictOf,
  viewOf,
  type ReportView,
} from './model.ts';

/** Below GitHub's comment limit, with room for the hidden marker appended on publication. */
export const COMMENT_MAX_LENGTH = 60_000;

export interface CommentOptions extends LinkOptions {
  /** Upper bound on the rendered length. Defaults to `COMMENT_MAX_LENGTH`. */
  maxLength?: number;
  /**
   * BUDGET-008: the optional cost footer (`report.costFooter`, off by default): the review's estimated
   * spend by category, the price table and its date, and the statement that the provider's billing is
   * authoritative. Absent: no footer.
   */
  spend?: SpendView | null;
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

function capped<T>(items: readonly T[], cap: number, render: (item: T) => string, noun: string): string[] {
  const lines = items.slice(0, cap).map(render);
  if (items.length > cap) lines.push(cap === 0 ? `- ${items.length} ${noun}; the full list is in the dashboard` : `- …and ${items.length - cap} more`);
  return lines;
}

function headerSection(report: ReviewReport): string {
  const { target } = report;
  return ['## Yomorai review', '', `Commit ${code(shortSha(target.headSha))} compared with base ${code(shortSha(target.baseSha))} · ${BASELINE_TEXT[report.baseline] ?? BASELINE_TEXT.unknown}`].join(
    '\n',
  );
}

function verdictSection(report: ReviewReport, view: ReportView): string {
  const v = verdictOf(report, view);
  const c = view.counts;
  const tally = [
    `■ ${plural(c.confirmed_regression, 'confirmed regression')}`,
    `▲ ${plural(c.unintended_change, 'unintended change')}`,
    `◌ ${c.inconclusive} inconclusive`,
    `● ${plural(c.intended_change, 'intended change')}`,
    `≈ ${plural(c.environmental_difference, 'environmental difference')}`,
  ].join(' · ');
  return `**${v.glyph} ${v.headline}** — ${v.detail}\n\n${tally}`;
}

function partialSection(report: ReviewReport, caps: Caps): string {
  if (!report.partial) return '';
  const reasons = report.partialReasons ?? [];
  const lines = ['> **◌ Partial review** — these results cover only part of what was planned.'];
  for (const line of capped(reasons, Math.max(caps.list, 3), (r) => `- ${md(r, caps.text)}`, 'reasons')) lines.push('> ' + line);
  if (reasons.length === 0) lines.push('> - No reason was recorded.');
  return lines.join('\n');
}

/** GH-005, VISUAL-008: descriptions still being added, and notes that do not affect the verdict. */
function notesSection(report: ReviewReport, caps: Caps): string {
  const lines: string[] = [];
  if (report.pendingDescriptions) lines.push('> ◌ AI visual descriptions are being added to this comment. They describe what changed on screen and do not affect the verdict above.');
  for (const n of capped(report.notes ?? [], Math.max(caps.list, 3), (x) => md(x, caps.text), 'notes')) lines.push('> Note: ' + n);
  return lines.join('\n');
}

function intentSection(report: ReviewReport, caps: Caps): string {
  const intent = report.intent;
  const lines = ['### What this PR intends', ''];
  if (!intent) {
    lines.push('No intent analysis is available for this review.');
    return lines.join('\n');
  }
  if (intent.summary.trim()) lines.push(md(intent.summary, caps.text * 2), '');
  if (intent.items.length === 0) lines.push('No specific intent could be derived from the pull request.');
  lines.push(...capped(intent.items, caps.list, (item) => `- ${code(item.id, 64)} (${INTENT_KIND_TEXT[item.kind] ?? md(item.kind, 40)}) ${md(item.statement, caps.text)}`, 'intent items'));
  if (intent.uncertainty.level !== 'low') {
    const level = intent.uncertainty.level === 'high' ? 'high' : 'medium';
    const reasons = intent.uncertainty.reasons
      .slice(0, Math.max(caps.list, 1))
      .map((r) => md(r, caps.text))
      .join('; ');
    lines.push('', `**◌ Uncertainty: ${level}**${reasons ? ' — ' + reasons : ''}`);
    lines.push(...capped(intent.uncertainty.openQuestions ?? [], Math.min(caps.list, 5), (q) => `- Open question: ${md(q, caps.text)}`, 'open questions'));
  }
  const suspicious = intent.suspiciousContent ?? [];
  if (suspicious.length > 0) {
    lines.push('', `**▲ Suspicious content** — ${plural(suspicious.length, 'passage')} in the pull request read like instructions to the reviewer. They were treated as data and not followed.`);
    lines.push(...capped(suspicious, Math.min(caps.list, 5), (s) => `- In ${md(s.where, 80)}: ${code(s.excerpt, Math.min(caps.text, 200))}`, 'passages'));
  }
  return lines.join('\n');
}

const where = (f: Finding): string => {
  const parts = [`route ${code(f.route)}`, `viewport ${code(f.viewport, 64)}`];
  if (f.component && f.component !== 'unknown') parts.push(`component ${code(f.component, 120)}`);
  return parts.join(' · ');
};

const observed = (f: Finding, caps: Caps): string => md(f.observation.summary, caps.text) + (f.observation.selector ? ` (selector ${code(f.observation.selector, 160)})` : '');

/** The AI part of a finding, each line labelled with the model that wrote it (CLASS-006, DOM-004). */
function assessmentLines(f: Finding, caps: Caps, indent: string, withAction: boolean): string[] {
  const a = f.assessment;
  if (!a) return [];
  const model = modelName(a.model);
  const lines: string[] = [];
  if (a.explanation.trim()) lines.push(`${indent}- **AI assessment (${model}):** ${md(a.explanation, caps.text)}`);
  if (a.visualDescription?.trim()) lines.push(`${indent}- **AI visual description (${model}):** ${md(a.visualDescription, caps.text)}`);
  if (withAction && a.explanation.trim() && f.recommendedAction.trim()) lines.push(`${indent}- **AI suggested action (${model}):** ${md(f.recommendedAction, caps.text)}`);
  return lines;
}

/**
 * CLASS-017, CLASS-018, CLASS-020: how the intent link was established, with its evidence: the verbatim text,
 * the intended element whose height explains a move, or the model that proposed a link and the quote code verified.
 */
function linkText(f: Finding, caps: Caps): string {
  const l = f.intentLink;
  if (!l) return '';
  if (l.method === 'text') return ` (its text appears verbatim in the pull request${l.quote ? `: ${md('"' + l.quote + '"', caps.text)}` : ''})`;
  if (l.method === 'consequence') return ` (a consequence of the intended element in ${code(l.cause ?? 'unknown', 64)}: the move equals its height)`;
  return ` (link proposed by ${modelName(l.proposer ?? 'a model')}, verified quote ${md('"' + (l.quote ?? '') + '"', caps.text)})`;
}

function findingBlock(f: Finding, report: ReviewReport, opts: LinkOptions, caps: Caps): string {
  const lines = [`- ${code(f.id, 64)} · ${categoryText(f.category)} · ${where(f)} · confidence ${Math.round(f.confidence * 100)}%`];
  lines.push(`  - **Observed:** ${observed(f, caps)}`);
  lines.push(...assessmentLines(f, caps, '  ', true));
  if (!f.assessment?.explanation.trim() && f.recommendedAction.trim()) lines.push(`  - **Suggested action:** ${md(f.recommendedAction, caps.text)}`);
  if (f.intentRef !== 'none') lines.push(`  - Related intent: ${code(f.intentRef, 64)}${linkText(f, caps)}`);
  if (f.evidenceCompleteness < 1) lines.push(`  - Evidence completeness: ${Math.round(f.evidenceCompleteness * 100)}%`);
  const url = findingLink(report.reviewId, f.id, opts);
  if (url) lines.push(`  - ${link('Evidence in the dashboard', url)}`);
  return lines.join('\n');
}

function collapsedBlock(f: Finding, caps: Caps): string {
  const c = classificationLabel(f.classification);
  const lines = [`- ${c.glyph} ${c.label} · ${severityLabel(f.severity)} · ${categoryText(f.category)} · ${code(f.id, 64)} · ${where(f)} — **Observed:** ${observed(f, caps)}`];
  lines.push(...assessmentLines(f, caps, '  ', false));
  // An intended change linked without the classifier's citation says by what (CLASS-017, CLASS-018, CLASS-020).
  if (f.intentLink && f.intentRef !== 'none') lines.push(`  - Related intent: ${code(f.intentRef, 64)}${linkText(f, caps)}`);
  return lines.join('\n');
}

/** The first `count` findings, under a heading per severity and a labelled line per classification. */
function findingsSection(report: ReviewReport, view: ReportView, blocks: readonly string[], count: number): string {
  const lines = ['### Findings', ''];
  if (report.findings.length === 0) {
    lines.push('No differences between production and preview were recorded.');
    return lines.join('\n');
  }
  if (view.primary.length === 0) {
    lines.push('No finding needs attention. Recorded differences are listed below.');
    return lines.join('\n');
  }
  let severity = '';
  let classification = '';
  for (let i = 0; i < count; i++) {
    const f = view.primary[i]!;
    if (f.severity !== severity) {
      severity = f.severity;
      classification = '';
      lines.push(`#### ${severityLabel(f.severity)}`, '');
    }
    if (f.classification !== classification) {
      classification = f.classification;
      const c = classificationLabel(f.classification);
      lines.push(`**${c.glyph} ${c.label}**`, '');
    }
    lines.push(blocks[i]!, '');
  }
  while (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

function collapsedSection(view: ReportView, blocks: readonly string[], count: number): string {
  if (view.secondary.length === 0 || count === 0) return '';
  return ['<details>', `<summary>Intended, environmental and informational items (${view.secondary.length})</summary>`, '', ...blocks.slice(0, count), '', '</details>'].join('\n');
}

function omittedSection(view: ReportView, primaryShown: number, secondaryShown: number, hasDashboard: boolean): string {
  const omitted = view.primary.length - primaryShown + (view.secondary.length - secondaryShown);
  if (omitted <= 0) return '';
  return `**◌ ${plural(omitted, 'lower-severity item')} omitted** to keep this comment within GitHub's length limit.${hasDashboard ? ' The dashboard has the full list.' : ''}`;
}

function gapsSection(report: ReviewReport, caps: Caps): string {
  const gaps = report.evidenceGaps;
  if (gaps.length === 0) return '';
  const row = (g: EvidenceGap) =>
    `- ${md(g.kind, 40)} · ${ENVIRONMENT_TEXT[g.environment] ?? md(g.environment, 20)} · scenario ${code(g.scenarioId, 64)} · checkpoint ${code(g.checkpoint, 64)} — ${md(g.reason, caps.text)}`;
  return [
    `### Evidence gaps (${gaps.length})`,
    '',
    'Evidence that should have been captured but was not. Findings that depend on it are not decided as regressions.',
    '',
    ...capped(gaps, caps.list, row, 'gaps'),
  ].join('\n');
}

function scenariosSection(view: ReportView, caps: Caps): string {
  const lines = ['### Scenarios', '', `${plural(view.compared.length, 'scenario')} compared in both environments; ${view.notCompared.length} not fully compared.`];
  if (view.notCompared.length > 0) {
    const row = (s: Scenario) => {
      const reason = (s.notes ?? []).map((n) => md(n, caps.text)).join('; ');
      return `- ◌ **${scenarioStatusLabel(s.status)}** — ${md(s.name, 160)} · route ${code(s.route)} · viewport ${code(s.viewport, 64)}${reason ? ' — ' + reason : ' — no reason was recorded'}`;
    };
    lines.push('', ...capped(view.notCompared, caps.list, row, 'scenarios were not fully compared'));
  }
  return lines.join('\n');
}

function performanceSection(report: ReviewReport, caps: Caps): string {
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
  if (total === 0) return '';
  const lines = ['### Performance', ''];
  if (rows.length > 0) {
    lines.push('| Route | Form factor | Metric | Production median | Preview median | Change | Verdict |', '| --- | --- | --- | ---: | ---: | ---: | --- |', ...rows);
    if (total > rows.length) lines.push('', `…and ${total - rows.length} more metrics.`);
  } else lines.push(`${plural(total, 'metric')} measured; the table is in the dashboard.`);
  return lines.join('\n');
}

function factsSection(report: ReviewReport, view: ReportView): string {
  const masked = (report.maskedRegions ?? []).length;
  const candidates = report.testCandidates ?? 0;
  const analyses = Object.entries(report.categories)
    .map(([name, v]) => `${categoryText(name)} ${STATUS_TEXT[v.status] ?? md(v.status, 20)}${v.reason ? ' (' + md(v.reason, 160) + ')' : ''}`)
    .join(' · ');
  const lines = [
    '### Run details',
    '',
    `- Ignored runtime events: ${view.ignoredRuntimeEvents} (matched configured ignore rules)`,
    `- Masked regions: ${masked} (excluded from visual comparison)`,
    `- Test candidates: ${candidates}${candidates > 0 ? ' (none is added to the repository without a maintainer approving it)' : ''}`,
    `- Cost: ${formatCost(report.costUsd)}`,
  ];
  if (analyses) lines.push(`- Analyses: ${analyses}`);
  return lines.join('\n');
}

function footerSection(report: ReviewReport, opts: CommentOptions): string {
  const url = reviewLink(report.reviewId, opts);
  const parts = [`Review ${code(report.reviewId, 64)}`, `generated ${md(report.generatedAt, 40)}`];
  if (url) parts.unshift(link('Open the review and its evidence in the dashboard', url));
  return [parts.join(' · '), costFooter(opts.spend ?? null)].filter(Boolean).join('\n\n');
}

/** BUDGET-008: one line, only when the repository turned the footer on. */
function costFooter(spend: SpendView | null): string {
  if (!spend) return '';
  const usd = (m: number) => '$' + (m / 1_000_000).toFixed(4);
  const parts = Object.entries(spend.totals.byCategory)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => md(k, 30) + ' ' + usd(v));
  return `Estimated cost ${usd(spend.totals.totalMicros)}${parts.length ? ' (' + parts.join(', ') + ')' : ''} at price table ${md(spend.priceTable.version, 60)} (${md(spend.priceTable.date, 20)})${spend.verified ? '' : ', unverified'}. ${md(spend.notice, 200)}`;
}

function compose(report: ReviewReport, opts: CommentOptions, mode: Mode, limit: number): string {
  const view = viewOf(report);
  const hasDashboard = reviewLink(report.reviewId, opts) !== null;
  for (const caps of CAP_LEVELS) {
    const primaryBlocks = view.primary.map((f) => findingBlock(f, report, opts, caps));
    const secondaryBlocks = view.secondary.map((f) => collapsedBlock(f, caps));
    const fixedBefore = mode === 'comment' ? [headerSection(report), verdictSection(report, view), partialSection(report, caps), notesSection(report, caps), intentSection(report, caps)] : [];
    const fixedAfter = [
      gapsSection(report, caps),
      scenariosSection(view, caps),
      performanceSection(report, caps),
      factsSection(report, view),
      ...(mode === 'comment' ? [footerSection(report, opts)] : []),
    ];
    const assemble = (p: number, s: number): string =>
      [...fixedBefore, findingsSection(report, view, primaryBlocks, p), collapsedSection(view, secondaryBlocks, s), omittedSection(view, p, s, hasDashboard), ...fixedAfter]
        .filter((part) => part !== '')
        .join('\n\n');
    const fits = (p: number, s: number) => assemble(p, s).length <= limit;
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
    // The collapsed, lowest-severity detail goes first; findings that need attention go last.
    const p = largest(view.primary.length, (n) => fits(n, 0));
    const s = p === view.primary.length ? largest(view.secondary.length, (n) => fits(p, n)) : 0;
    const out = assemble(p, s);
    if (out.length > limit) continue;
    // Shorten the bounded lists before giving up findings that need attention.
    if (p === view.primary.length || caps === CAP_LEVELS.at(-1) || assemble(0, 0).length <= limit / 2) return out;
  }
  // Nothing fits even with every list reduced: keep the verdict, which is bounded.
  const minimal = [
    ...(mode === 'comment' ? [headerSection(report), verdictSection(report, view)] : []),
    `**◌ Details omitted** to keep this within GitHub's length limit (${plural(report.findings.length, 'finding')}).`,
    ...(mode === 'comment' ? [footerSection(report, opts)] : []),
  ].join('\n\n');
  return minimal.length <= limit ? minimal : `**◌ Details omitted** (${plural(report.findings.length, 'finding')}).`;
}

/**
 * The consolidated PR comment (GH-002) in GitHub-flavoured Markdown. When the
 * full comment would exceed the limit, whole items are dropped, least severe
 * first, and the comment says how many were left out.
 */
export function renderComment(report: ReviewReport, opts: CommentOptions = {}): string {
  return compose(report, opts, 'comment', opts.maxLength ?? COMMENT_MAX_LENGTH);
}

/** Findings, gaps, scenarios and run details without the comment's header: the check run's `text`. */
export function renderDetails(report: ReviewReport, opts: CommentOptions = {}): string {
  return compose(report, opts, 'check', opts.maxLength ?? COMMENT_MAX_LENGTH);
}

/** Header, verdict and partial banner: the check run's `summary`. */
export function renderSummary(report: ReviewReport, opts: LinkOptions = {}): string {
  const view = viewOf(report);
  const url = reviewLink(report.reviewId, opts);
  return [
    `Commit ${code(shortSha(report.target.headSha))} compared with base ${code(shortSha(report.target.baseSha))} · ${BASELINE_TEXT[report.baseline] ?? BASELINE_TEXT.unknown}`,
    verdictSection(report, view),
    partialSection(report, CAP_LEVELS[1]!),
    `${plural(view.compared.length, 'scenario')} compared in both environments; ${view.notCompared.length} not fully compared. ${plural(report.evidenceGaps.length, 'evidence gap')}. Cost: ${formatCost(report.costUsd)}.`,
    url ? link('Open the review and its evidence in the dashboard', url) : '',
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}
