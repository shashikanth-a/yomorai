/**
 * A compact terminal summary for the CLI. Untrusted text is stripped of
 * control characters so a page title cannot move the cursor or recolour output.
 */
import type { ReviewReport } from '@yomorai/schemas';
import {
  BASELINE_TEXT,
  classificationLabel,
  exitCodeFor,
  formatCost,
  formatDelta,
  formatNumber,
  perfVerdictLabel,
  plural,
  scenarioStatusLabel,
  shortSha,
  sortFindings,
  verdictOf,
  viewOf,
} from './model.ts';

export interface TextOptions {
  /** Add ANSI colour. Labels and glyphs carry the meaning either way. */
  color?: boolean;
}

/** Printable single-line text: no control or bidirectional-override characters. */
export function plain(input: unknown, maxLength = 120): string {
  const s = String(input ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > maxLength ? s.slice(0, maxLength - 1) + '…' : s;
}

const ANSI = { reset: '\u001b[0m', bold: '\u001b[1m', dim: '\u001b[2m', red: '\u001b[31m', yellow: '\u001b[33m', green: '\u001b[32m', cyan: '\u001b[36m' } as const;
const SEVERITY_COLOR: Record<string, keyof typeof ANSI> = { critical: 'red', high: 'red', medium: 'yellow', low: 'cyan', info: 'dim' };

function table(rows: string[][], paint: (cell: string, row: number, col: number) => string): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, [...cell].length)));
  return rows.map(
    (row, r) =>
      '  ' +
      row
        .map((cell, c) => paint(cell, r, c) + (c === row.length - 1 ? '' : ' '.repeat((widths[c] ?? 0) - [...cell].length + 2)))
        .join('')
        .trimEnd(),
  );
}

export function renderText(report: ReviewReport, opts: TextOptions = {}): string {
  const paint = (text: string, ...styles: (keyof typeof ANSI)[]) => (opts.color && styles.length ? styles.map((s) => ANSI[s]).join('') + text + ANSI.reset : text);
  const view = viewOf(report);
  const verdict = verdictOf(report, view);
  const out: string[] = [];
  const { target } = report;

  out.push(paint(`Yomorai review ${plain(report.reviewId, 64)}`, 'bold'));
  out.push(
    `${plain(target.repository, 100)}${target.prNumber > 0 ? `#${target.prNumber}` : ''}  commit ${shortSha(plain(target.headSha, 40))}  base ${shortSha(plain(target.baseSha, 40))}  (${BASELINE_TEXT[report.baseline] ?? BASELINE_TEXT.unknown})`,
  );
  out.push('');
  out.push(paint(`${verdict.glyph} ${verdict.headline}`, 'bold', report.conclusion === 'failure' ? 'red' : report.conclusion === 'neutral' ? 'yellow' : 'green') + ` - ${verdict.detail}`);
  if (report.partial) {
    out.push(paint('◌ PARTIAL REVIEW', 'bold', 'yellow') + ' - results cover only part of what was planned:');
    for (const r of report.partialReasons ?? []) out.push('  - ' + plain(r, 200));
  }

  out.push('', paint(`Findings (${report.findings.length})`, 'bold'));
  if (report.findings.length === 0) out.push('  No differences between production and preview were recorded.');
  else {
    const sorted = sortFindings(report.findings);
    const rows = [['ID', 'SEVERITY', 'CLASSIFICATION', 'CATEGORY', 'ROUTE', 'VIEWPORT', 'OBSERVED']];
    for (const f of sorted) {
      const c = classificationLabel(f.classification);
      rows.push([plain(f.id, 24), plain(f.severity, 10), `${c.glyph} ${c.label}`, plain(f.category, 14), plain(f.route, 40), plain(f.viewport, 20), plain(f.observation.summary, 90)]);
    }
    out.push(...table(rows, (cell, r, c) => (r === 0 ? paint(cell, 'dim') : c === 1 ? paint(cell, SEVERITY_COLOR[cell] ?? 'dim') : cell)));
    const assessed = sorted.filter((f) => f.assessment?.explanation.trim());
    if (assessed.length > 0) {
      out.push('', paint('AI assessments (separate from what was observed)', 'bold'));
      for (const f of assessed) out.push(`  ${plain(f.id, 24)}  AI assessment (${plain(f.assessment!.model, 60)}): ${plain(f.assessment!.explanation, 200)}`);
    }
  }

  if (report.evidenceGaps.length > 0) {
    out.push('', paint(`Evidence gaps (${report.evidenceGaps.length})`, 'bold'));
    out.push(
      ...table(
        report.evidenceGaps.map((g) => [plain(g.kind, 20), plain(g.environment, 12), plain(g.scenarioId, 40), plain(g.checkpoint, 30), plain(g.reason, 100)]),
        (cell) => cell,
      ),
    );
  }

  out.push('', paint('Scenarios', 'bold'), `  ${plural(view.compared.length, 'scenario')} compared in both environments; ${view.notCompared.length} not fully compared.`);
  if (view.notCompared.length > 0) {
    out.push(
      ...table(
        view.notCompared.map((s) => ['◌ ' + scenarioStatusLabel(s.status), plain(s.name, 50), plain(s.route, 40), plain(s.viewport, 20)]),
        (cell) => cell,
      ),
    );
    // SCEN-013: the reasons in full, below the table (a table cell cuts them off), each once with the scenarios it applies to.
    const why = new Map<string, string[]>();
    for (const sc of view.notCompared) {
      const reason = plain((sc.notes ?? []).join('; ') || 'no reason was recorded', 600);
      why.set(reason, [...(why.get(reason) ?? []), sc.route + ' ' + sc.viewport]);
    }
    for (const [reason, where] of why) out.push('  Why (' + plain(where.join(', '), 200) + '): ' + reason);
  }

  const perfRows = report.performance.flatMap((p) =>
    p.metrics.map((m) => [
      plain(p.route, 40),
      plain(p.formFactor, 8),
      plain(m.metric, 16),
      formatNumber(m.production.median),
      formatNumber(m.preview.median),
      formatDelta(m.delta),
      perfVerdictLabel(m.verdict),
    ]),
  );
  if (perfRows.length > 0) {
    out.push('', paint('Performance (medians)', 'bold'));
    out.push(...table([['ROUTE', 'FORM', 'METRIC', 'PRODUCTION', 'PREVIEW', 'CHANGE', 'VERDICT'], ...perfRows], (cell, r) => (r === 0 ? paint(cell, 'dim') : cell)));
  }

  out.push('');
  out.push(`Ignored runtime events: ${view.ignoredRuntimeEvents}   Masked regions: ${(report.maskedRegions ?? []).length}   Test candidates: ${report.testCandidates ?? 0}`);
  out.push(`Cost: ${formatCost(report.costUsd)}`);
  const exit = exitCodeFor(report);
  out.push(`Exit code: ${exit.code} (${exit.reason})`);
  return out.join('\n') + '\n';
}
