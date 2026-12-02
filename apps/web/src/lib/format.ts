import type { Classification, Permission, Severity } from '@yomorai/schemas';

/**
 * CLI-010: how a review is labelled. A pull request is `#7`; a local review has no pull request (number 0)
 * and is labelled with its branch, or `local` on a detached HEAD.
 */
export const prLabel = (s: { prNumber: number; branch?: string | null }): string => (s.prNumber > 0 ? '#' + s.prNumber : s.branch || 'local');

/** CLI-010: the title of a review: the pull request's, or a local review's commit subject, else a plain name. */
export const prHeading = (s: { prNumber: number; prTitle: string | null; branch?: string | null }): string =>
  s.prTitle || (s.prNumber > 0 ? 'Pull request #' + s.prNumber : s.branch ? 'Branch ' + s.branch : 'Local review');

export const sha7 = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : '—');

/** US dollars; small amounts keep enough digits to be meaningful. */
export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value === 0) return '$0.00';
  const abs = Math.abs(value);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 3 : abs >= 0.0001 ? 5 : 8;
  return '$' + value.toFixed(digits);
}

/** Integer micro-dollars (the spend ledger's unit) as US dollars. */
export const usdMicros = (micros: number | null | undefined): string => (micros === null || micros === undefined ? '—' : usd(micros / 1_000_000));

export const pct = (ratio: number | null | undefined): string => (ratio === null || ratio === undefined ? '—' : Math.round(ratio * 100) + '%');

export function age(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  if (h < 48) return h + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

export function duration(startIso: string | null, endIso: string | null): string {
  if (!startIso || !endIso) return '—';
  return ms(Date.parse(endIso) - Date.parse(startIso));
}

export function ms(value: number): string {
  if (value < 1000) return Math.max(0, Math.round(value)) + 'ms';
  if (value < 60_000) return (value / 1000).toFixed(value < 10_000 ? 2 : 1) + 's';
  return Math.floor(value / 60_000) + 'm ' + Math.round((value % 60_000) / 1000) + 's';
}

export const dateTime = (iso: string): string =>
  iso
    .replace('T', ' ')
    .replace(/\.\d+Z$/, 'Z')
    .replace(/Z$/, ' UTC');
export const dateOnly = (iso: string): string => iso.slice(0, 10);

export function bytes(n: number): string {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' kB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

export const num = (n: number): string => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 3 }));

export const words = (id: string): string => id.replace(/_/g, ' ');
export const sentence = (id: string): string => {
  const w = words(id);
  return w.charAt(0).toUpperCase() + w.slice(1);
};

export const CLASSIFICATIONS: Classification[] = ['confirmed_regression', 'unintended_change', 'inconclusive', 'environmental_difference', 'intended_change'];

/** Glyph and label for each classification. The glyph never appears without the label. */
export const CLASS_META: Record<Classification, { glyph: string; label: string; short: string; tone: 'signal' | 'intended' | 'caution' | 'ambient' }> = {
  confirmed_regression: { glyph: '■', label: 'Regression', short: 'regression', tone: 'signal' },
  unintended_change: { glyph: '▲', label: 'Unintended', short: 'unintended', tone: 'signal' },
  inconclusive: { glyph: '◌', label: 'Inconclusive', short: 'inconclusive', tone: 'caution' },
  environmental_difference: { glyph: '≈', label: 'Environmental', short: 'environmental', tone: 'ambient' },
  intended_change: { glyph: '●', label: 'Intended', short: 'intended', tone: 'intended' },
};

export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
export const CATEGORIES = ['functional', 'accessibility', 'visual', 'dom', 'performance', 'runtime'] as const;
export const CATEGORY_LABEL: Record<string, string> = { functional: 'Functional', accessibility: 'Accessibility', visual: 'Visual', dom: 'DOM', performance: 'Performance', runtime: 'Runtime' };

const PERMISSIONS: Permission[] = ['none', 'read', 'triage', 'write', 'maintain', 'admin'];
export const permissionAtLeast = (a: Permission, b: Permission): boolean => PERMISSIONS.indexOf(a) >= PERMISSIONS.indexOf(b);

export const STAGE_LABEL: Record<string, string> = {
  discover_deployments: 'Discover deployments',
  analyze_intent: 'Analyse intent',
  plan_scenarios: 'Plan scenarios',
  execute_preview: 'Run preview',
  execute_production: 'Run production',
  compare: 'Compare',
  measure_performance: 'Measure performance',
  describe_visual: 'Describe visual differences',
  classify: 'Classify',
  generate_tests: 'Generate tests',
  report: 'Report',
  publish: 'Publish',
};

export const STATE_LABEL: Record<string, string> = {
  pending_approval: 'Awaiting approval',
  queued: 'Queued',
  running: 'Running',
  awaiting_human_auth: 'Waiting for login',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  superseded: 'Superseded',
  budget_exhausted: 'Budget exhausted',
};
export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'superseded', 'budget_exhausted']);

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
