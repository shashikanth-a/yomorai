/**
 * The shared, renderer-independent view of a report: labels, ordering and the
 * split between items shown in full and items shown collapsed.
 */
import { nothingCompared, type Classification, type Finding, type PerfComparisonVerdict, type ReviewReport, type Scenario, type ScenarioStatus, type Severity } from '@yomorai/schemas';

/** Glyph plus text label. Meaning never rests on colour or on the glyph alone. */
export const CLASSIFICATION_LABELS: Record<Classification, { glyph: string; label: string }> = {
  intended_change: { glyph: '●', label: 'Intended change' },
  unintended_change: { glyph: '▲', label: 'Unintended change' },
  confirmed_regression: { glyph: '■', label: 'Confirmed regression' },
  inconclusive: { glyph: '◌', label: 'Inconclusive' },
  environmental_difference: { glyph: '≈', label: 'Environmental difference' },
};

export const SEVERITY_DESC: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
export const CLASSIFICATION_ORDER: Classification[] = ['confirmed_regression', 'unintended_change', 'inconclusive', 'intended_change', 'environmental_difference'];
export const SEVERITY_LABELS: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };

export const PERF_VERDICT_LABELS: Record<PerfComparisonVerdict, string> = {
  regression: '■ regression',
  improvement: '● improvement',
  within_noise: '≈ within noise',
  incomparable: '◌ incomparable',
  not_measured: '◌ not measured',
};

/**
 * How each scenario status is worded. Only `compared` describes a scenario
 * that ran in both environments; nothing here says that anything passed (CLASS-007).
 */
export const SCENARIO_STATUS_LABELS: Record<ScenarioStatus, string> = {
  planned: 'Not run',
  compared: 'Compared in both environments',
  preview_only: 'Preview only (not compared with production)',
  reduced_for_safety: 'Reduced for safety (state-changing steps were not run in production)',
  precondition_unavailable: 'Skipped (a precondition was unavailable)',
  not_authorized: 'Skipped (not authorized)',
  skipped_limit: 'Skipped (left out by the scenario limit)',
  not_affected: "Not checked, because this pull request doesn't touch it",
  per_route_limit: 'Not run (beyond the derived scenarios allowed per route)',
  route_not_changed: 'Not run (links and controls are run only on pages the change reaches)',
  failed: 'Did not complete',
  invalid: 'Not run (invalid scenario)',
};

export const classificationLabel = (c: string): { glyph: string; label: string } => CLASSIFICATION_LABELS[c as Classification] ?? { glyph: '◌', label: 'Unclassified' };
export const severityLabel = (s: string): string => SEVERITY_LABELS[s as Severity] ?? 'Unknown';
export const scenarioStatusLabel = (s: string): string => SCENARIO_STATUS_LABELS[s as ScenarioStatus] ?? 'Not run';
export const perfVerdictLabel = (v: string): string => PERF_VERDICT_LABELS[v as PerfComparisonVerdict] ?? '◌ unknown';

const rank = <T>(order: readonly T[], value: T): number => {
  const i = order.indexOf(value);
  return i === -1 ? order.length : i;
};

/** Most severe first, then by classification, then by id for a stable order. */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      rank(SEVERITY_DESC, a.severity) - rank(SEVERITY_DESC, b.severity) ||
      rank(CLASSIFICATION_ORDER, a.classification) - rank(CLASSIFICATION_ORDER, b.classification) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Intended, environmental and informational items (an unintended change of severity `info`) are listed collapsed.
 * GH-011: an undecided (inconclusive) difference or a regression is never collapsed, whatever its severity: it
 * needs a look, so no verdict says nothing else does.
 */
export const isSecondary = (f: Finding): boolean =>
  f.classification === 'intended_change' || f.classification === 'environmental_difference' || (f.severity === 'info' && f.classification === 'unintended_change');

export interface ReportView {
  /** Findings shown in full, most severe first. */
  primary: Finding[];
  /** Findings shown collapsed, most severe first. */
  secondary: Finding[];
  counts: Record<Classification, number>;
  /** Scenarios that were compared in both environments. */
  compared: Scenario[];
  /** Every other scenario: skipped, preview-only, reduced, failed or never run. */
  notCompared: Scenario[];
  ignoredRuntimeEvents: number;
}

export function viewOf(report: ReviewReport): ReportView {
  const sorted = sortFindings(report.findings);
  const counts: Record<Classification, number> = { intended_change: 0, unintended_change: 0, confirmed_regression: 0, inconclusive: 0, environmental_difference: 0 };
  for (const f of sorted) if (Object.hasOwn(counts, f.classification)) counts[f.classification]++;
  return {
    primary: sorted.filter((f) => !isSecondary(f)),
    secondary: sorted.filter(isSecondary),
    counts,
    compared: report.scenarios.filter((s) => s.status === 'compared'),
    notCompared: report.scenarios.filter((s) => s.status !== 'compared'),
    ignoredRuntimeEvents: (report.ignoredRuntimeEvents ?? []).reduce((n, e) => n + (Number.isFinite(e.count) ? e.count : 0), 0),
  };
}

export const plural = (n: number, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`;

/**
 * GH-011: what was compared, said plainly. Scenarios skipped because the pull request does not touch their page are
 * counted apart from those that could not be compared, so a deliberate skip never reads as a gap.
 */
export function scenarioSummary(view: ReportView): string {
  const skipped = view.notCompared.filter((s) => s.status === 'not_affected').length;
  const gaps = view.notCompared.length - skipped;
  const parts = [`${plural(view.compared.length, 'scenario')} compared in both environments`];
  if (skipped) parts.push(`${skipped} skipped because this pull request doesn't touch ${skipped === 1 ? 'its page' : 'their pages'}`);
  if (gaps) parts.push(`${gaps} not fully compared`);
  return parts.join('; ') + '.';
}

export function formatNumber(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (Number.isInteger(v)) return String(v);
  const abs = Math.abs(v);
  return abs >= 100 ? v.toFixed(0) : abs >= 1 ? v.toFixed(1) : v.toFixed(3);
}

export const formatDelta = (v: number | null | undefined): string => (v === null || v === undefined || !Number.isFinite(v) ? '—' : (v > 0 ? '+' : '') + formatNumber(v));

export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'not available';
  return '$' + usd.toFixed(usd < 1 ? 4 : 2);
}

export const shortSha = (sha: string): string => String(sha).slice(0, 7);

export const BASELINE_TEXT: Record<ReviewReport['baseline'], string> = {
  matches_base: 'production matches the base commit',
  differs_from_base: 'production differs from the base commit, so some differences may not come from this pull request',
  unknown: 'the commit production was built from is unknown',
};

/** One sentence. It never says that anything passed (CLASS-007). */
export function verdictOf(report: ReviewReport, view: ReportView): { glyph: string; headline: string; detail: string } {
  if (report.conclusion === 'failure') {
    return {
      glyph: '■',
      headline: 'Changes need attention',
      detail: `${plural(view.counts.confirmed_regression, 'confirmed regression')} and ${plural(view.counts.unintended_change, 'unintended change')} were found; at least one is at or above the failing threshold.`,
    };
  }
  if (report.conclusion === 'neutral') {
    const why = report.partial
      ? 'the review covers only part of what was planned'
      : view.counts.inconclusive > 0
        ? `${plural(view.counts.inconclusive, 'finding')} could not be decided`
        : 'the evidence does not support a verdict';
    return { glyph: '◌', headline: 'No verdict', detail: `No blocking finding was recorded, but ${why}.` };
  }
  return {
    glyph: '●',
    headline: 'No blocking findings',
    detail: `No confirmed regression or unintended change at or above the failing threshold in the ${plural(view.compared.length, 'scenario')} compared.`,
  };
}

/**
 * CLI-004, CLI-007: 1 for blocking findings; 3 when no planned scenario was compared in both environments (the
 * review gives no assurance); otherwise 0. A partial review that compared something exits by its findings and says
 * it is partial. The CLI exits with this code, so the printed report and the process agree.
 */
export function exitCodeFor(report: ReviewReport): { code: 0 | 1 | 3; reason: string } {
  if (report.conclusion === 'failure') return { code: 1, reason: 'findings at or above the failing threshold' };
  if (nothingCompared(report)) return { code: 3, reason: 'no scenario was compared in both environments' };
  return { code: 0, reason: 'no findings at or above the failing threshold' + (report.partial ? '; the review is partial' : '') };
}
