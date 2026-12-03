import { formatMicros } from '@yomorai/core';
import type { Finding, Review, ReviewReport, SpendView } from '@yomorai/schemas';
import { loadReporting } from './optional.ts';

/** Printable single-line text: page-controlled strings cannot move the cursor or recolour the terminal. */
export function plain(input: unknown, max = 160): string {
  const s = String(input ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function findingLine(f: Finding): string {
  return [f.severity.toUpperCase().padEnd(8), f.classification.padEnd(24), f.category.padEnd(13), plain(f.route, 40) + ' @ ' + f.viewport, '- ' + plain(f.observation.summary || f.explanation)].join(
    ' ',
  );
}

export function findingsText(findings: Finding[]): string {
  if (findings.length === 0) return 'No findings.';
  return findings
    .map(
      (f) =>
        findingLine(f) + '\n    id ' + f.id + ' · kind ' + f.observation.kind + ' · confidence ' + f.confidence.toFixed(2) + (f.recommendedAction ? '\n    ' + plain(f.recommendedAction, 300) : ''),
    )
    .join('\n');
}

export function countByClassification(findings: Finding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.classification] = (counts[f.classification] ?? 0) + 1;
  return counts;
}

/** CLI-010: `owner/name#7` for a pull request; a local review (number 0) has none, so just the repository. */
const targetName = (target: { repository: string; prNumber: number }): string => target.repository + (target.prNumber > 0 ? '#' + target.prNumber : '');

function fallbackText(report: ReviewReport): string {
  const lines = ['Review ' + report.reviewId + ' · ' + targetName(report.target) + ' · conclusion ' + report.conclusion + (report.partial ? ' (partial)' : '')];
  lines.push(
    'Categories: ' +
      Object.entries(report.categories)
        .map(([c, s]) => c + '=' + s.status)
        .join(', '),
  );
  if (report.intent) lines.push('Intent uncertainty: ' + report.intent.uncertainty.level);
  for (const reason of report.partialReasons) lines.push('Partial: ' + plain(reason, 300));
  lines.push('', findingsText(report.findings));
  if (report.evidenceGaps.length) lines.push('', report.evidenceGaps.length + ' piece(s) of evidence could not be captured.');
  return lines.join('\n');
}

/** The terminal summary of a report: the reporting package's when it is installed, a plain one otherwise. */
export async function reportText(report: ReviewReport): Promise<string> {
  const { renderText } = await loadReporting();
  if (renderText) {
    try {
      const text = renderText(report);
      if (typeof text === 'string' && text.trim()) return text.trimEnd();
    } catch {
      // fall through to the plain summary
    }
  }
  return fallbackText(report);
}

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function reportHtml(report: ReviewReport): Promise<{ html: string; full: boolean }> {
  const { renderHtml } = await loadReporting();
  if (renderHtml) {
    try {
      const html = await renderHtml(report);
      if (typeof html === 'string' && html.trim()) return { html, full: true };
    } catch {
      // fall through
    }
  }
  const html =
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Yomorai review ' +
    escapeHtml(report.reviewId) +
    '</title></head><body><pre>' +
    escapeHtml(fallbackText(report)) +
    '</pre></body></html>\n';
  return { html, full: false };
}

export function statusText(review: Review, report: ReviewReport | null, findings: Finding[]): string {
  const lines = ['Review ' + review.id + ' · ' + targetName(review.target) + ' @ ' + review.target.headSha.slice(0, 12), 'State: ' + review.state + (review.partial ? ' (partial)' : '')];
  if (review.failure) lines.push('Failed' + (review.failure.stage ? ' at stage ' + review.failure.stage : '') + ': ' + review.failure.code + ' - ' + plain(review.failure.message, 300));
  if (review.cancelReason) lines.push('Cancelled: ' + plain(review.cancelReason));
  if (report) lines.push('Conclusion: ' + report.conclusion);
  const counts = Object.entries(countByClassification(findings));
  lines.push('Findings: ' + (counts.length ? counts.map(([k, n]) => n + ' ' + k).join(', ') : 'none'));
  lines.push('Stages: ' + review.stages.map((s) => s.stage + '=' + s.status).join(' '));
  return lines.join('\n');
}

/** BUDGET-008: a spend view as text, with the price table date and the estimate notice. */
export function spendText(view: SpendView): string {
  const money = (m: number) => formatMicros(m);
  const lines: string[] = [];
  lines.push('Cost (' + view.scope.kind + ' ' + view.scope.id + (view.scope.period ? ', ' + view.scope.period : '') + '): ' + money(view.totals.totalMicros));
  const section = (title: string, rows: Record<string, number>) => {
    const entries = Object.entries(rows).sort((a, b) => b[1] - a[1]);
    if (entries.length) lines.push('  ' + title + ': ' + entries.map(([k, v]) => k + ' ' + money(v)).join(', '));
  };
  section('by category', view.totals.byCategory);
  section('by model', view.totals.byModel);
  if (view.scope.kind === 'review') section('by stage', view.totals.byStage);
  else section('by day', view.byDay);
  if (view.modelCalls.length)
    lines.push('  model calls: ' + view.modelCalls.length + ' (' + view.modelCalls.filter((c) => c.status !== 'ok').length + ' not ok, ' + view.modelCalls.filter((c) => c.cached).length + ' cached)');
  if (view.stillWriting) lines.push('  Note: entries were still being written, so the newest ones are not verified yet; run again when the review has finished.');
  else if (!view.verified) lines.push('  WARNING: the spend ledger failed its integrity check; these totals cannot be trusted.');
  lines.push('  Price table ' + view.priceTable.version + ' (' + view.priceTable.date + '). ' + view.notice);
  return lines.join('\n');
}
