/**
 * A self-contained static HTML summary: inline CSS, no scripts, no external
 * resources. Every value from the report is passed through `escapeHtml`.
 */
import { escapeHtml } from '@yomorai/security';
import type { Finding, ReviewReport } from '@yomorai/schemas';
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
  severityLabel,
  shortSha,
  verdictOf,
  viewOf,
} from './model.ts';

const e = (input: unknown, maxLength = 2000): string => {
  const s = String(input ?? '');
  return escapeHtml(s.length > maxLength ? s.slice(0, maxLength - 1) + '…' : s);
};

const CSS = [
  ':root{color-scheme:light dark;--fg:#1b1f24;--muted:#57606a;--bg:#ffffff;--line:#d0d7de;--panel:#f6f8fa}',
  '@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--bg:#0d1117;--line:#30363d;--panel:#161b22}}',
  'body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}',
  'main{max-width:960px;margin:0 auto}',
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}h3{font-size:15px;margin:16px 0 6px}',
  'code{font:13px ui-monospace,monospace;background:var(--panel);padding:1px 4px;border-radius:4px;overflow-wrap:anywhere}',
  '.muted{color:var(--muted)}.banner{border:1px solid var(--line);border-left-width:4px;background:var(--panel);padding:8px 12px;margin:12px 0}',
  '.finding{border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin:8px 0}',
  '.ai{border-left:3px dashed var(--line);margin:8px 0 0;padding:4px 10px;background:var(--panel)}',
  '.label{font-weight:600}table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}',
  'td.n{text-align:right;font-variant-numeric:tabular-nums}ul{padding-left:20px}summary{cursor:pointer;font-weight:600}',
].join('');

function findingHtml(f: Finding): string {
  const c = classificationLabel(f.classification);
  const parts = [
    `<div class="finding" id="finding-${e(f.id, 64)}">`,
    `<div><span class="label">${e(c.glyph)} ${e(c.label)}</span> · ${e(severityLabel(f.severity))} · ${e(f.category, 40)} · <code>${e(f.id, 64)}</code></div>`,
    `<div class="muted">route <code>${e(f.route, 300)}</code> · viewport <code>${e(f.viewport, 64)}</code>${f.component && f.component !== 'unknown' ? ` · component <code>${e(f.component, 200)}</code>` : ''} · confidence ${Math.round(f.confidence * 100)}%</div>`,
    `<p><span class="label">Observed:</span> ${e(f.observation.summary)}${f.observation.selector ? ` (selector <code>${e(f.observation.selector, 300)}</code>)` : ''}</p>`,
  ];
  const a = f.assessment;
  const fromModel = Boolean(a?.explanation.trim());
  if (a && (fromModel || a.visualDescription?.trim())) {
    parts.push('<div class="ai">');
    if (fromModel) parts.push(`<div><span class="label">AI assessment (${e(a.model, 100)}):</span> ${e(a.explanation)}</div>`);
    if (a.visualDescription?.trim()) parts.push(`<div><span class="label">AI visual description (${e(a.model, 100)}):</span> ${e(a.visualDescription)}</div>`);
    if (fromModel && f.recommendedAction.trim()) parts.push(`<div><span class="label">AI suggested action (${e(a.model, 100)}):</span> ${e(f.recommendedAction)}</div>`);
    parts.push(`<div class="muted">prompt version ${e(a.promptVersion, 60)}</div>`, '</div>');
  }
  if (!fromModel && f.recommendedAction.trim()) parts.push(`<p><span class="label">Suggested action:</span> ${e(f.recommendedAction)}</p>`);
  parts.push('</div>');
  return parts.join('');
}

export function renderHtml(report: ReviewReport): string {
  const view = viewOf(report);
  const verdict = verdictOf(report, view);
  const { target } = report;
  const body: string[] = [];

  body.push(`<h1>Yomorai review</h1>`);
  body.push(
    `<p class="muted">${e(target.repository, 200)}${target.prNumber > 0 ? ` #${e(target.prNumber)}` : ''} · commit <code>${e(shortSha(target.headSha))}</code> compared with base <code>${e(shortSha(target.baseSha))}</code> · ${e(BASELINE_TEXT[report.baseline] ?? BASELINE_TEXT.unknown)}</p>`,
  );
  body.push(`<div class="banner"><span class="label">${e(verdict.glyph)} ${e(verdict.headline)}</span> — ${e(verdict.detail)}</div>`);
  if (report.partial) {
    body.push(
      `<div class="banner"><span class="label">◌ Partial review</span> — these results cover only part of what was planned.<ul>${(report.partialReasons ?? []).map((r) => `<li>${e(r)}</li>`).join('')}</ul></div>`,
    );
  }

  body.push('<h2>What this PR intends</h2>');
  const intent = report.intent;
  if (!intent) body.push('<p>No intent analysis is available for this review.</p>');
  else {
    if (intent.summary.trim()) body.push(`<p>${e(intent.summary)}</p>`);
    body.push(`<ul>${intent.items.map((i) => `<li><code>${e(i.id, 64)}</code> (${e(i.kind.replace(/_/g, ' '), 60)}) ${e(i.statement)}</li>`).join('')}</ul>`);
    if (intent.uncertainty.level !== 'low')
      body.push(
        `<p><span class="label">◌ Uncertainty: ${e(intent.uncertainty.level, 10)}</span>${intent.uncertainty.reasons.length ? ' — ' + intent.uncertainty.reasons.map((r) => e(r)).join('; ') : ''}</p>`,
      );
    const suspicious = intent.suspiciousContent ?? [];
    if (suspicious.length > 0) {
      body.push(
        `<p><span class="label">▲ Suspicious content</span> — ${plural(suspicious.length, 'passage')} in the pull request read like instructions to the reviewer. They were treated as data and not followed.</p>`,
      );
      body.push(`<ul>${suspicious.map((s) => `<li>In ${e(s.where, 100)}: <code>${e(s.excerpt, 300)}</code></li>`).join('')}</ul>`);
    }
  }

  body.push(`<h2>Findings (${report.findings.length})</h2>`);
  if (report.findings.length === 0) body.push('<p>No differences between production and preview were recorded.</p>');
  let severity = '';
  for (const f of view.primary) {
    if (f.severity !== severity) {
      severity = f.severity;
      body.push(`<h3>${e(severityLabel(f.severity))}</h3>`);
    }
    body.push(findingHtml(f));
  }
  if (view.secondary.length > 0) {
    body.push(`<details><summary>Intended, environmental and informational items (${view.secondary.length})</summary>${view.secondary.map(findingHtml).join('')}</details>`);
  }

  if (report.evidenceGaps.length > 0) {
    body.push(`<h2>Evidence gaps (${report.evidenceGaps.length})</h2>`);
    body.push(
      `<ul>${report.evidenceGaps.map((g) => `<li>${e(g.kind, 40)} · ${e(g.environment, 20)} · scenario <code>${e(g.scenarioId, 64)}</code> · checkpoint <code>${e(g.checkpoint, 64)}</code> — ${e(g.reason)}</li>`).join('')}</ul>`,
    );
  }

  body.push('<h2>Scenarios</h2>');
  body.push(`<p>${plural(view.compared.length, 'scenario')} compared in both environments; ${view.notCompared.length} not fully compared.</p>`);
  if (view.notCompared.length > 0) {
    body.push(
      `<ul>${view.notCompared.map((s) => `<li><span class="label">◌ ${e(scenarioStatusLabel(s.status))}</span> — ${e(s.name, 300)} · route <code>${e(s.route, 300)}</code> · viewport <code>${e(s.viewport, 64)}</code> — ${e((s.notes ?? []).join('; ') || 'no reason was recorded')}</li>`).join('')}</ul>`,
    );
  }

  const perfRows = report.performance.flatMap((p) =>
    p.metrics.map(
      (m) =>
        `<tr><td>${e(p.route, 300)}</td><td>${e(p.formFactor, 10)}</td><td>${e(m.metric, 40)}</td><td class="n">${e(formatNumber(m.production.median))}</td><td class="n">${e(formatNumber(m.preview.median))}</td><td class="n">${e(formatDelta(m.delta))}</td><td>${e(perfVerdictLabel(m.verdict))}${(m.verdict === 'incomparable' || m.verdict === 'not_measured') && m.reason ? ': ' + e(m.reason, 300) : ''}</td></tr>`,
    ),
  );
  if (perfRows.length > 0) {
    body.push('<h2>Performance</h2>');
    body.push(
      `<table><thead><tr><th>Route</th><th>Form factor</th><th>Metric</th><th>Production median</th><th>Preview median</th><th>Change</th><th>Verdict</th></tr></thead><tbody>${perfRows.join('')}</tbody></table>`,
    );
  }

  const exit = exitCodeFor(report);
  body.push('<h2>Run details</h2>');
  body.push(
    `<ul><li>Ignored runtime events: ${view.ignoredRuntimeEvents}</li><li>Masked regions: ${(report.maskedRegions ?? []).length}</li><li>Test candidates: ${e(report.testCandidates ?? 0)}</li><li>Cost: ${e(formatCost(report.costUsd))}</li><li>Exit code: ${exit.code} (${e(exit.reason)})</li></ul>`,
  );
  body.push(`<p class="muted">Review <code>${e(report.reviewId, 64)}</code> · generated ${e(report.generatedAt, 40)}</p>`);

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    `<title>Yomorai review ${e(report.reviewId, 64)}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    `<main>${body.join('\n')}</main>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
