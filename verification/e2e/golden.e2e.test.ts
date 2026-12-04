import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import { Finding, ReviewReport, severityAtLeast, type Severity } from '@yomorai/schemas';
import { createLogger, memorySink } from '@yomorai/telemetry';
import { lighthousePerformanceProvider } from '../../apps/perf-runner/src/lighthouse.ts';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { fixtureModel } from './fixture-model.ts';
import { reviewVariant, type VariantReview } from './review.ts';

/**
 * Golden evaluation: every sample-application variant is reviewed end to end
 * by the real engine (real browser, real captures, real analyses, the real
 * gate) against the baseline, and must produce the findings its
 * `expected.json` lists, and no other regression. Model replies come from
 * authored fixtures (see fixture-model.ts).
 */

interface Expected {
  routes: string[] | null;
  findings: { category: string; kinds: string[]; route: string; classification: string; summaryIncludes?: string }[];
  conclusion: string[];
  axeRules?: string[];
  noOtherRegressionsAtOrAbove: Severity;
}

const expectedOf = (variant: string) => JSON.parse(readFileSync(fileURLToPath(new URL('../../fixtures/variants/' + variant + '/expected.json', import.meta.url)), 'utf8')) as Expected;

let browser: BrowserProvider;
const open: VariantReview[] = [];

beforeAll(() => {
  browser = localChromiumProvider();
});
afterAll(async () => {
  await Promise.all(open.map((r) => r.close()));
  await browser.close();
});

async function review(variant: string, opts: { models?: boolean } = {}) {
  const expected = expectedOf(variant);
  const { sink, events } = memorySink();
  const r = await reviewVariant(variant, {
    browser,
    ...(opts.models === false ? {} : { models: { reasoning: fixtureModel(variant) } }),
    ...(expected.routes ? { only: { routes: expected.routes } } : {}),
    logger: createLogger({ sink }),
  });
  open.push(r);
  expect(r.outcome.status, r.outcome.reason).toBe('succeeded');
  const report = ReviewReport.parse(r.outcome.report);
  return { r, report, expected, events };
}

function check(report: ReviewReport, expected: Expected) {
  const describeFinding = (f: Finding) => [f.category, f.observation.kind, f.route, f.classification, f.severity].join(' | ');
  const all = report.findings.map(describeFinding).join('\n');
  for (const e of expected.findings) {
    const hit = report.findings.some(
      (f) =>
        f.category === e.category &&
        e.kinds.includes(f.observation.kind) &&
        f.route === e.route &&
        f.classification === e.classification &&
        (e.summaryIncludes === undefined || f.observation.summary.includes(e.summaryIncludes)),
    );
    expect(hit, 'missing ' + JSON.stringify(e) + '\nfound:\n' + all).toBe(true);
  }
  // Nothing else is reported as a regression or unintended change at this level.
  const unexpected = report.findings.filter(
    (f) =>
      (f.classification === 'confirmed_regression' || f.classification === 'unintended_change') &&
      severityAtLeast(f.severity, expected.noOtherRegressionsAtOrAbove) &&
      !expected.findings.some((e) => e.category === f.category && e.route === f.route && e.classification === f.classification),
  );
  expect(unexpected.map(describeFinding), 'unexpected regressions').toEqual([]);
  expect(expected.conclusion, 'conclusion ' + report.conclusion + '\n' + all).toContain(report.conclusion);
  for (const f of report.findings) {
    expect(Finding.parse(f)).toEqual(f);
    // CLASS-003: no confirmed regression without complete evidence and a deterministic failure.
    if (f.classification === 'confirmed_regression') expect(f.observation.deterministicFailure && f.evidenceCompleteness === 1 && f.productionEvidence.length > 0, describeFinding(f)).toBe(true);
    if (f.classification === 'intended_change') expect(f.intentRef, describeFinding(f)).not.toBe('none');
    if (f.classification === 'environmental_difference') expect(f.environmentalCause, describeFinding(f)).not.toBeNull();
  }
}

// Each review has its own engine, store and pair of servers, so the reviews are
// independent; they share only the browser provider. They run four at a time
// (maxConcurrency of the e2e project, VERIFY-014).
describe.concurrent('golden evaluation of the sample application', () => {
  it('[CLASS-003, INTENT-001, VISUAL-003] an intended visual change is recognised as intended, with its intent reference', async () => {
    const { r, report, expected } = await review('intended-visual');
    check(report, expected);
    const radius = report.findings.find((f) => f.observation.kind === 'border_radius_change')!;
    expect(radius.observation.summary).toContain('999px');
    expect(radius.assessment).toMatchObject({ model: 'fixture-reasoning-model', promptVersion: 'classify-v2' });
    expect(report.intent!.items.some((i) => i.id === radius.intentRef && i.statement.includes('pill-shaped'))).toBe(true);
    expect(r.production.requests().filter((x) => x.method !== 'GET')).toEqual([]);
  });

  it('[CLASS-011, VISUAL-003] an accidental layout shift and overlay are unintended, beside an intended footer change', async () => {
    const { report, expected } = await review('visual-regression');
    check(report, expected);
    expect(report.findings.some((f) => f.observation.kind === 'overlay' && f.gate.proposed === 'unintended_change')).toBe(true);
  });

  it('[SCEN-006, SCEN-007, CLASS-011] a dialog that no longer opens is a confirmed functional regression, found through a discovered control', async () => {
    const { report, expected } = await review('functional-regression');
    check(report, expected);
    const scenario = report.scenarios.find((s) => s.sources.includes('discovered_control') && s.name.includes('Open filters'))!;
    expect(scenario).toBeDefined();
    const finding = report.findings.find((f) => f.observation.kind === 'broken_modal')!;
    expect(finding).toMatchObject({ severity: 'high', classification: 'confirmed_regression' });
    expect(finding.productionEvidence.length).toBeGreaterThan(0);
  });

  it('[DOM-002, DOM-003] a lost accessible name and new audit violations are confirmed accessibility regressions', async () => {
    const { report, expected } = await review('a11y-regression');
    check(report, expected);
    const rules = new Set(report.findings.filter((f) => f.observation.kind === 'axe_violation').map((f) => f.observation.facts.ruleId));
    for (const rule of expected.axeRules!) expect(rules.has(rule), rule + ' in ' + [...rules].join(', ')).toBe(true);
    const name = report.findings.find((f) => f.observation.kind === 'broken_accessible_name')!;
    expect(name.observation.summary).toContain('Close dialog');
  });

  it('[RUNTIME-001, RUNTIME-002] an error thrown only in preview is an introduced runtime regression', async () => {
    const { report, expected } = await review('runtime-error');
    check(report, expected);
  });

  it('[VISUAL-002, CLASS-009, CLASS-010] a change with no source effect yields no finding; dynamic content is not reported as a change', async () => {
    const { report, expected, r } = await review('noise-only');
    check(report, expected);
    expect(report.findings).toEqual([]);
    expect(report.intent!.affectedRoutes).toEqual([]);
    expect(r.production.requests().filter((x) => x.method !== 'GET')).toEqual([]);
    // The same build on both sides, with routes visited because they are marked critical:
    // only environmental differences may appear, and the clock in the footer is one of them.
    const same = await reviewVariant('noise-only', {
      browser,
      models: { reasoning: fixtureModel('noise-only') },
      config: {
        routes: {
          framework: 'react-router',
          include: [
            { path: '/', critical: true },
            { path: '/pricing', critical: true },
          ],
        },
      },
    });
    open.push(same);
    const findings = same.outcome.report!.findings;
    expect(same.outcome.report!.scenarios.filter((x) => x.status === 'compared').length).toBeGreaterThan(0);
    expect(findings.filter((f) => f.classification !== 'environmental_difference').map((f) => f.observation.kind + ': ' + f.observation.summary)).toEqual([]);
    expect(findings.some((f) => f.environmentalCause === 'masked_dynamic') || same.outcome.report!.maskedRegions.length > 0).toBe(true);
  });

  it('[SCEN-008, CLASS-004] a submission that fails in preview is reported without a production comparison, and production never receives it', async () => {
    const { r, report, expected } = await review('form-regression');
    check(report, expected);
    const f = report.findings.find((x) => x.observation.kind === 'form_submission_failure')!;
    expect(f.observation.previewOnly).toBe(true);
    expect(f.productionEvidence).toEqual([]);
    // MODEL-012: incomplete evidence fixes the outcome, so the observation is not put to the model at all.
    expect(f.gate).toMatchObject({ proposed: null, decided: 'inconclusive' });
    expect(f.gate.rules).toContain('no_assessment_needed');
    expect(f.gate.rules).toContain('preview_only_no_baseline');
    expect(r.production.requests().filter((x) => x.method !== 'GET')).toEqual([]);
    expect(r.preview.requests().some((x) => x.method === 'POST' && x.path === '/api/orders')).toBe(true);
    // Production stops before the submission: the control is destructive by name, and preview showed the request it sends.
    expect(report.scenarios.some((s) => s.productionStopBefore !== null && s.sources.includes('discovered_form'))).toBe(true);
  });

  it('[PERF-001, PERF-003, PERF-004] a heavier, slower page is a confirmed performance regression, measured by Lighthouse in both environments', async () => {
    const expected = expectedOf('perf-regression');
    const r = await reviewVariant('perf-regression', {
      browser,
      models: { reasoning: fixtureModel('perf-regression') },
      performance: lighthousePerformanceProvider(),
      only: { routes: ['/pricing'], categories: ['performance', 'visual'] },
      config: { routes: { framework: 'react-router', include: [{ path: '/pricing', performance: true }] }, analysis: { performance: { runs: 3 } } },
    });
    open.push(r);
    expect(r.outcome.status, r.outcome.reason).toBe('succeeded');
    const report = ReviewReport.parse(r.outcome.report);
    check(report, expected);
    const comparisons = report.performance.filter((c) => c.route === '/pricing');
    expect(comparisons.map((c) => c.formFactor).sort()).toEqual(['desktop', 'mobile']);
    for (const metric of ['transferBytes', 'imageBytes']) {
      const m = comparisons[0]!.metrics.find((x) => x.metric === metric)!;
      expect(m.verdict, metric).toBe('regression');
      expect(m.production.values.filter((v) => v !== null)).toHaveLength(3);
      expect(m.delta!).toBeGreaterThan(1_000_000);
    }
    // INP is not estimated from a navigation run.
    expect(comparisons[0]!.metrics.find((x) => x.metric === 'inp')!.verdict).toBe('not_measured');
    expect(report.categories.performance).toEqual({ status: 'completed' });
    expect(report.categories.dom).toEqual({ status: 'not_requested' });
  }, 600_000);

  it('[TESTGEN-001, TESTGEN-002, TESTGEN-003] test candidates come only from verified behaviour, type-check and pass against preview', async () => {
    // An intended change only: the routes are verified, so their scenarios may become tests.
    const ok = await reviewVariant('intended-visual', { browser, models: { reasoning: fixtureModel('intended-visual') }, only: { routes: ['/products'] }, tests: true });
    open.push(ok);
    expect(ok.outcome.status, ok.outcome.reason).toBe('succeeded');
    const candidates = await ok.engine.store.listTestCandidates({ reviewId: ok.outcome.reviewId });
    expect(candidates.length).toBeGreaterThan(0);
    expect(ok.outcome.report!.testCandidates).toBe(candidates.length);
    for (const c of candidates) {
      expect(c, c.name + ': ' + c.selfCheck.message).toMatchObject({ state: 'proposed', selfCheck: { status: 'passed' }, route: '/products' });
      expect(c.code).toContain("from '@playwright/test'");
      expect(c.evidenceRefs.length).toBeGreaterThan(0);
      expect(c.preservedBehaviour.length).toBeGreaterThan(0);
    }
    expect(candidates.some((c) => /getByRole\(/.test(c.code))).toBe(true);

    // A route with a confirmed regression is not verified: nothing on it becomes a test.
    const broken = await reviewVariant('functional-regression', { browser, models: { reasoning: fixtureModel('functional-regression') }, only: { routes: ['/products'] }, tests: true });
    open.push(broken);
    expect(await broken.engine.store.listTestCandidates({ reviewId: broken.outcome.reviewId })).toEqual([]);
    expect(broken.outcome.report!.testCandidates).toBe(0);
  });

  it('[TESTGEN-005] on a real browser review, the verdict is published before test candidates are generated, and they are stored and counted afterwards', async () => {
    const r = await reviewVariant('intended-visual', { browser, models: { reasoning: fixtureModel('intended-visual') }, only: { routes: ['/products'] }, tests: true });
    open.push(r);
    expect(r.outcome.status, r.outcome.reason).toBe('succeeded');
    const stored = (await r.engine.store.getReview(r.outcome.reviewId))!;
    const stage = (name: string) => stored.stages.find((s) => s.stage === name)!;
    expect(stage('publish').status).toBe('succeeded');
    expect(stage('generate_tests').status).toBe('succeeded');
    // The verdict was published before test generation started. (The publish stage itself ends later, when the
    // visual descriptions are added to the published comment: LIFE-015's second phase.)
    const verdict = (await r.engine.store.getPart!(r.outcome.reviewId, 'publish', 'verdict'))!.value as { at: string };
    expect(Date.parse(verdict.at)).toBeLessThanOrEqual(Date.parse(stage('generate_tests').startedAt!));
    // The candidates exist afterwards, and the stored report counts them without a second publication.
    const candidates = await r.engine.store.listTestCandidates({ reviewId: r.outcome.reviewId });
    expect(candidates.length).toBeGreaterThan(0);
    expect(r.outcome.report!.testCandidates).toBe(candidates.length);
  });

  it('[MODEL-002, CLASS-011] without any model, deterministic failures are still reported and nothing is called intended', async () => {
    const { report } = await review('functional-regression', { models: false });
    expect(report.findings.some((f) => f.observation.kind === 'broken_modal' && f.classification === 'confirmed_regression')).toBe(true);
    expect(report.findings.some((f) => f.classification === 'intended_change')).toBe(false);
    expect(report.findings.every((f) => f.assessment === null)).toBe(true);
    expect(report.conclusion).toBe('failure');
  });

  it('[LIFE-003, LIFE-011, BUDGET-001] a review records every stage, logs them under one trace id, and accounts for its cost', async () => {
    const { r, report, events } = await review('runtime-error');
    const stored = (await r.engine.store.getReview(r.outcome.reviewId))!;
    expect(stored.state).toBe('succeeded');
    expect(stored.stages.filter((s) => s.status === 'succeeded').map((s) => s.stage)).toEqual(
      expect.arrayContaining(['discover_deployments', 'analyze_intent', 'plan_scenarios', 'execute_preview', 'execute_production', 'compare', 'classify', 'report', 'publish']),
    );
    expect(stored.stages.filter((s) => s.status === 'skipped').every((s) => (s.message ?? '').length > 0)).toBe(true);
    expect(new Set(events.map((e) => e.traceId))).toEqual(new Set([stored.traceId]));
    expect(report.costUsd).toBeGreaterThan(0);
    const usage = await r.engine.store.usageSummary('larkspur/shop', new Date().toISOString().slice(0, 7));
    expect(usage.byMeter.map((m) => m.meter)).toEqual(expect.arrayContaining(['browser_seconds', 'storage_bytes', 'model_input_tokens']));
    expect(r.engine.ledger.openReservations()).toEqual([]);
    const audit = await r.engine.store.listAudit({ limit: 200 });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['approval_granted', 'execution_started', 'result_published', 'execution_completed']));
    expect(await r.engine.store.verifyAudit()).toMatchObject({ ok: true });
  });
});
