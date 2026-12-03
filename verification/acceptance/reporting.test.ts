/**
 * Acceptance tests for the github-reporting capability: one test per scenario of
 * openspec/changes/yomorai-v0-0-1/specs/github-reporting/spec.md that the
 * renderers own, plus the reporting scenarios of finding-classification
 * (CLASS-006, CLASS-007) and dom-accessibility-analysis (DOM-004).
 */
import { describe, expect, it } from 'vitest';
import { conclude } from '@yomorai/core';
import { FakeGitHub } from '@yomorai/github';
import { publisher, renderCheck, renderComment, renderHtml, renderPendingCheck, renderText } from '@yomorai/reporting';
import { ReviewReport } from '@yomorai/schemas';
import { activeMarkup, BASE_SHA, HEAD_SHA, sampleFinding, sampleReport, sampleScenario, withoutCode } from '../../packages/reporting/src/testing.ts';
import { spendText } from '../../apps/cli/src/render.ts';

const DASHBOARD = 'https://yomorai.example.com';
const REPO = 'acme/shop';

function github(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.setRepository(REPO).setPullRequest({ repository: REPO, number: 7, headSha: HEAD_SHA, baseSha: BASE_SHA });
  return gh;
}

describe('github-reporting', () => {
  it('[GH-001] Confirmed regression: a high-severity regression with a high threshold concludes failure and links to the dashboard', async () => {
    const findings = [sampleFinding({ severity: 'high', classification: 'confirmed_regression' })];
    const report = ReviewReport.parse(sampleReport({ findings, conclusion: conclude(findings, { failOn: 'high', partial: false }) }));
    const gh = github();
    await publisher(gh, { dashboardUrl: DASHBOARD })({ report, reviewId: report.reviewId, target: report.target, partial: false });

    expect(gh.checkRuns).toHaveLength(1);
    const check = gh.checkRuns[0]!;
    expect(check).toMatchObject({ name: 'Yomorai', headSha: HEAD_SHA, status: 'completed', conclusion: 'failure', externalId: 'yomorai:rev_1' });
    expect(check.summary).toContain(`(${DASHBOARD}/acme/shop/reviews/rev_1)`);
    expect(check.summary).toContain('1 confirmed regression');
  });

  it('[GH-001] the check moves through in_progress to completed, and waits with action_required for approval', async () => {
    const gh = github();
    const base = { repository: REPO, headSha: HEAD_SHA, name: 'Yomorai', externalId: 'yomorai:rev_1' };
    await gh.upsertCheckRun({ ...base, ...renderPendingCheck({ state: 'pending_approval', headSha: HEAD_SHA }) });
    expect(gh.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'action_required' });
    expect(gh.checkRuns[0]!.summary).toContain('/yomorai approve bbbbbbb');
    expect(gh.checkRuns[0]!.actions?.[0]?.label).toBe('Approve bbbbbbb');
    await gh.upsertCheckRun({ ...base, ...renderPendingCheck({ state: 'queued', headSha: HEAD_SHA }) });
    await gh.upsertCheckRun({ ...base, ...renderPendingCheck({ state: 'running', headSha: HEAD_SHA }) });
    const report = sampleReport({ findings: [], conclusion: 'success' });
    await publisher(gh)({ report, reviewId: 'rev_1', target: report.target, partial: false });
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]!.history.map((h) => h.conclusion ?? h.status)).toEqual(['action_required', 'in_progress', 'in_progress', 'success']);
    expect(renderPendingCheck({ state: 'cancelled', headSha: HEAD_SHA }).conclusion).toBe('cancelled');
    const inconclusive = [sampleFinding({ classification: 'inconclusive' })];
    expect(renderCheck(sampleReport({ findings: inconclusive, conclusion: conclude(inconclusive, { failOn: 'high', partial: false }) }), { state: 'succeeded' }).conclusion).toBe('neutral');
    expect(renderCheck(sampleReport({ findings: [], partial: true, conclusion: conclude([], { failOn: 'high', partial: true }) }), { state: 'succeeded' }).conclusion).toBe('neutral');
  });

  it('[GH-002] Second review updates comment: the existing comment is edited, not duplicated, and names the new SHA', async () => {
    const gh = github();
    const publish = publisher(gh, { dashboardUrl: DASHBOARD });
    const first = sampleReport();
    await publish({ report: first, reviewId: first.reviewId, target: first.target, partial: false });
    const original = gh.commentsOn(REPO, 7);
    expect(original).toHaveLength(1);

    const newer = 'd'.repeat(40);
    const second = sampleReport({ reviewId: 'rev_2', target: { ...first.target, headSha: newer } });
    await publish({ report: second, reviewId: second.reviewId, target: second.target, partial: false });

    const comments = gh.commentsOn(REPO, 7);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.id).toBe(original[0]!.id);
    expect(comments[0]!.body).toContain('Commit `ddddddd`');
    expect(comments[0]!.body).not.toContain('`bbbbbbb`');
  });

  it('[GH-002] the comment summarises intent, findings by severity and classification, gaps and skipped scenarios, with evidence links; test candidates and cost are in the CLI report', () => {
    const report = sampleReport({
      findings: [sampleFinding(), sampleFinding({ id: 'F-002', severity: 'medium', classification: 'unintended_change' })],
      evidenceGaps: [{ kind: 'ax_tree', environment: 'production', scenarioId: 'sc-1', checkpoint: 'final', reason: 'the page closed' }],
      scenarios: [sampleScenario(), sampleScenario({ id: 'sc-2', name: 'Cart opens', status: 'skipped_limit', notes: ['scenario limit of 1'] })],
      testCandidates: 1,
    });
    const body = renderComment(report, { dashboardUrl: DASHBOARD });
    for (const part of [
      '#### What this PR intends',
      'The Pay button becomes green',
      '**■ Confirmed regression · High**',
      '**▲ Unintended change · Medium**',
      '#### Evidence gaps (1)',
      'the page closed',
      'Skipped (left out by the scenario limit)',
      'Cart opens',
      `- Evidence in the dashboard: [desktop F-002](${DASHBOARD}/acme/shop/reviews/rev_1/findings/F-002)`,
    ])
      expect(body).toContain(part);
    // GH-011: run details are not on GitHub (comment or check text); the CLI report keeps them.
    for (const surface of [body, renderCheck(report, { state: 'succeeded' }).text ?? '']) {
      expect(surface).not.toContain('Test candidates');
      expect(surface).not.toContain('Cost:');
    }
    expect(renderText(report)).toContain('Test candidates: 1');
    expect(renderText(report)).toContain('Cost: $0.0123');
  });

  it('[GH-003] Malicious page title: it is published as inert escaped text with no mention notification', async () => {
    const title = '@org/team <img src=x onerror=alert(1)>';
    const base = sampleFinding();
    const report = sampleReport({
      findings: [
        {
          ...base,
          component: title,
          observation: { ...base.observation, summary: `The page title is now ${title}`, selector: title },
          assessment: { ...base.assessment!, explanation: title },
          recommendedAction: title,
        },
      ],
      scenarios: [sampleScenario({ name: title, status: 'preview_only', notes: [title] })],
    });
    const gh = github();
    await publisher(gh, { dashboardUrl: DASHBOARD })({ report, reviewId: report.reviewId, target: report.target, partial: false });
    const comment = gh.commentsOn(REPO, 7)[0]!.body.replace('<!-- yomorai:review -->', '');
    const check = gh.checkRuns[0]!;
    for (const text of [comment, check.summary, check.text ?? '']) {
      expect(activeMarkup(text, DASHBOARD)).toEqual([]);
      expect(text).not.toMatch(/@org/);
    }
    // GH-011: `<` and `>` are escaped with a backslash, which renders as the character and opens no tag.
    expect(comment).toContain('\\<img src=x onerror=alert\\(1\\)\\>');
    expect(withoutCode(comment)).not.toMatch(/(?<!\\)<img/);
    expect(renderHtml(report)).not.toContain('<img');
    expect(renderHtml(report)).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('finding-classification in reports', () => {
  it('[CLASS-006] Finding provenance: observation and AI assessment are distinct in every surface, with the model id shown', () => {
    const report = sampleReport();
    const comment = renderComment(report);
    expect(comment).toMatch(/\*\*Observed:\*\* The Pay button is missing in preview/);
    // GH-009: in the comment the label stays on every finding and the model is named once, in the details.
    expect(comment).toMatch(/\*\*AI assessment:\*\* The checkout form no longer renders/);
    expect(comment.indexOf('**Observed:**')).toBeLessThan(comment.indexOf('**AI assessment:'));
    expect(comment).toMatch(/- Models: reasoning-model-1 \(AI assessments\)/);
    const html = renderHtml(report);
    expect(html).toMatch(/<span class="label">Observed:<\/span> The Pay button is missing in preview/);
    expect(html).toMatch(/<div class="ai"><div><span class="label">AI assessment \(reasoning-model-1\):<\/span>/);
    expect(html).toContain('prompt version classify-v1');
    expect(renderText(report)).toContain('AI assessment (reasoning-model-1): The checkout form');
    expect(renderCheck(report, { state: 'succeeded' }).text).toContain('**AI assessment:**');
    expect(renderCheck(report, { state: 'succeeded' }).text).toContain('- Models: reasoning-model-1 (AI assessments)');
  });

  it('[CLASS-007] Skipped scenario in summary: a scenario left out by the limit is listed as skipped and never as passed', () => {
    const report = sampleReport({
      findings: [],
      conclusion: 'neutral',
      partial: true,
      partialReasons: ['1 scenario(s) were left out by the scenario limit'],
      scenarios: [sampleScenario(), sampleScenario({ id: 'sc-2', name: 'Wishlist', status: 'skipped_limit', notes: ['left out by the scenario limit of 1'] })],
    });
    const check = renderCheck(report, { state: 'succeeded' });
    for (const surface of [renderComment(report), check.title, check.summary, check.text ?? '', renderText(report), renderHtml(report)]) {
      expect(surface).not.toMatch(/\bpass(ed|es|ing)?\b/i);
      expect(surface).not.toMatch(/\bsucce(ss|eded)\b/i);
    }
    const line = renderComment(report)
      .split('\n')
      .find((l) => l.includes('Wishlist'))!;
    // GH-011: the reason is said once: the recorded note replaces the label's own words for it.
    expect(line).toContain('**Skipped**: Wishlist');
    expect(line).toContain('left out by the scenario limit of 1');
    expect(line.split('left out by the scenario limit')).toHaveLength(2);
    expect(check.conclusion).toBe('neutral');
  });
});

describe('dom-accessibility-analysis in reports', () => {
  it('[DOM-004] Viewing an accessibility finding: the deterministic result is shown as Observed and the model text as AI assessment', () => {
    const base = sampleFinding({ category: 'accessibility' });
    const report = sampleReport({
      findings: [
        {
          ...base,
          observation: { ...base.observation, category: 'accessibility', kind: 'axe_violation', summary: 'axe rule button-name: 1 new violation' },
          assessment: { ...base.assessment!, explanation: 'The icon button lost its accessible name.' },
        },
      ],
    });
    for (const [surface, label] of [
      [renderComment(report), 'AI assessment:'],
      [renderHtml(report), 'AI assessment (reasoning-model-1):'],
    ] as const) {
      const observed = surface.indexOf('Observed:');
      const ai = surface.indexOf(label);
      expect(observed).toBeGreaterThan(-1);
      expect(ai).toBeGreaterThan(observed);
      expect(surface.slice(observed, ai)).toMatch(/axe rule button/i);
      expect(surface.slice(observed, ai)).not.toContain('The icon button lost its accessible name');
      expect(surface.slice(ai)).toContain('The icon button lost its accessible name');
    }
  });
});

describe('cost footer', () => {
  const spend = {
    scope: { kind: 'review' as const, id: 'rev_1', period: null },
    totals: { totalMicros: 12_345, byCategory: { model: 10_000, browser: 2_345 }, byModel: { '@cf/qwen/qwen3.8-27b': 10_000 }, byStage: { classify: 10_000 }, entries: 4 },
    byDay: {},
    byMonth: {},
    modelCalls: [],
    priceTable: { version: '2026-12-01.1', date: '2026-12-01' },
    verified: true,
    notice: "Estimated cost at the dated price table; the provider's billing is authoritative.",
  };

  it('[BUDGET-008] off by default: the published comment carries no cost footer, no price table and no estimate notice', async () => {
    const github = new FakeGitHub();
    await publisher(github)({ report: sampleReport(), reviewId: 'rev_1', target: sampleReport().target, partial: false });
    const body = github.commentsOn(sampleReport().target.repository, sampleReport().target.prNumber).at(-1)!.body;
    expect(body).not.toContain('Estimated cost');
    expect(body).not.toContain('price table');
    expect(body).not.toContain('billing is authoritative');
  });

  it('[BUDGET-008] when a repository enables it, one footer line gives the estimate by category, the price table date and the notice', async () => {
    const github = new FakeGitHub();
    await publisher(github)({ report: sampleReport(), reviewId: 'rev_1', target: sampleReport().target, partial: false, spend });
    // Markdown escapes removed, as a reader sees it.
    const body = github.commentsOn(sampleReport().target.repository, sampleReport().target.prNumber).at(-1)!.body.replace(/\\(.)/g, '$1');
    expect(body).toContain('Estimated cost $0.0123 (model $0.0100, browser $0.0023) at price table 2026-12-01.1 (2026-12-01)');
    expect(body).toContain("the provider's billing is authoritative");
    expect(activeMarkup(renderComment(sampleReport(), { spend }))).toEqual(activeMarkup(renderComment(sampleReport())));
  });
  it('[AUDIT-008, BUDGET-008] totals checked while a review was still writing them read as still being written, not as unverifiable', () => {
    const footer = (v: typeof spend & { stillWriting?: true }) => renderComment(sampleReport(), { spend: v }).replace(/\\(.)/g, '$1');
    expect(footer({ ...spend, verified: false, stillWriting: true })).toContain(', still being written.');
    expect(footer({ ...spend, verified: false, stillWriting: true })).not.toContain('unverified');
    expect(footer({ ...spend, verified: false })).toContain(', unverified.');
    const cli = (v: typeof spend & { stillWriting?: true }) => spendText(v);
    expect(cli({ ...spend, verified: false, stillWriting: true })).toContain('still being written');
    expect(cli({ ...spend, verified: false, stillWriting: true })).not.toContain('cannot be trusted');
    expect(cli({ ...spend, verified: false })).toContain('cannot be trusted');
  });
});
