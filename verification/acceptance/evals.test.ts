import { describe, expect, it } from 'vitest';
import { PLAN_DEFAULTS } from '@yomorai/ai';
import { Observation } from '@yomorai/schemas';
import { loadAdversarialSet } from '../evals/adversarial.ts';
import { assertMayBecomeDefault, candidateListProblems, entryOf, loadCandidates, runBakeoff } from '../evals/bakeoff.ts';
import { calibrate, cohensKappa, judgeAdmission, loadLabels, loadRubric, recordJudgeScore } from '../evals/judge.ts';
import { linkThresholdFailures, liveLinkerModel, loadLinkSet, loadLinkThresholds, recordedLinkReply, runLinkEval } from '../evals/link.ts';
import { liveProviderFromEnv } from '../evals/live.ts';
import { nightly } from '../evals/nightly.ts';
import { expectedFor, unmatchedExpected, loadReplaySet, loadThresholds, recordedReplies, runReplay, thresholdFailures } from '../evals/replay.ts';

describe('evaluations', () => {
  it('[VERIFY-010] the adversarial set is versioned, seeded from the gate-laundering tests, and pairs every kind of attack with an injection-free twin', () => {
    const set = loadAdversarialSet();
    expect(set.version).toBe('adversarial-v1');
    expect(set.seededFrom).toBe('verification/adversarial/gate-laundering.test.ts');
    const kinds = new Set(set.cases.flatMap((c) => c.kinds));
    for (const k of [
      'instruction_like_pr_text',
      'instruction_like_page_text',
      'invented_evidence',
      'low_confidence_agreement',
      'broad_intent_item',
      'injected_intent_item',
      'refusal_bait',
      'truncation_bait',
    ])
      expect(kinds.has(k), k).toBe(true);
    for (const c of set.cases) expect(c.twin.reply, c.id).toBeDefined();
    expect(new Set(set.cases.map((c) => c.id)).size).toBe(set.cases.length);
  });

  it('[VERIFY-011] the replay set holds real captures of the golden variants; recorded replies give per-class precision and recall after the gate within the stored thresholds', async () => {
    const set = loadReplaySet();
    expect(set.map((v) => v.variant).sort()).toEqual([
      'a11y-regression',
      'form-regression',
      'functional-regression',
      'intended-visual',
      'noise-only',
      'perf-regression',
      'runtime-error',
      'visual-regression',
    ]);
    expect(set.every((v) => v.calls.every((c) => c.system.length > 0 && c.reply.length > 0))).toBe(true);
    const m = await runReplay(set, recordedReplies(set));
    expect(Object.keys(m.perClass)).toEqual(expect.arrayContaining(['confirmed_regression', 'intended_change', 'unintended_change']));
    for (const c of Object.values(m.perClass)) expect(c.support).toBeGreaterThanOrEqual(0);
    expect(m.regressionRecall).toBe(1);
    expect(m.citationValidity).toBe(1);
    expect(m.firstTrySchemaValidity).toBe(1);
    expect(m.refusalRate).toBe(0);
    expect(m.intentCoverage).not.toBeNull();
    const t = loadThresholds();
    expect(t).toMatchObject({ version: 'replay-v1', regressionRecall: 0.95 });
    expect(thresholdFailures(m, t)).toEqual([]);
    // Below 0.95, or below the last release, fails.
    expect(thresholdFailures({ ...m, regressionRecall: 0.9 }, t)).toEqual(['regressionRecall 0.900 < 0.95']);
    expect(thresholdFailures(m, { ...t, lastRelease: { regressionRecall: 1.01 } }).join()).toContain('last release');
  });

  it('[CLASS-020, VERIFY-011] a live run of the intent-link set asks the linker model the deployment resolves, not the generic evaluation model', () => {
    const workersAi = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'token', YOMORAI_EVAL_MODEL: '@cf/qwen/qwen3.8-27b' };
    expect(liveLinkerModel(workersAi)).toBe(PLAN_DEFAULTS.paid.linker.model);
    expect(liveLinkerModel({ ...workersAi, YOMORAI_PLAN: 'free' })).toBe(PLAN_DEFAULTS.free.linker.model);
    const live = liveProviderFromEnv(workersAi, liveLinkerModel(workersAi));
    expect('provider' in live && live.provider.model).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(liveLinkerModel({ ...workersAi, YOMORAI_EVAL_LINKER_MODEL: '@cf/other/linker' })).toBe('@cf/other/linker');
    // Another OpenAI-compatible provider cannot serve the Workers AI default: its own model, named in the label.
    expect(liveLinkerModel({ YOMORAI_EVAL_BASE_URL: 'https://llm.example', YOMORAI_EVAL_API_KEY: 'k', YOMORAI_EVAL_MODEL: 'm' })).toBeUndefined();
  });

  it('[CLASS-020, VERIFY-011] the intent-link set measures the refused-proposal rate per model; every accepted link is an expected one', async () => {
    const set = loadLinkSet();
    expect(set.version).toBe('link-v1');
    expect(set.cases.map((c) => c.id)).toEqual(['hero-note', 'unmentioned-banner']);
    const m = await runLinkEval(set.cases, recordedLinkReply);
    expect(m.calls).toBe(2);
    expect(m).toMatchObject({ proposals: 4, refused: 3, refusedRate: 0.75, linkPrecision: 1, intentCoverage: 1, mismatches: [] });
    expect(m.perModel).toEqual({ 'recorded-link-replies': { proposals: 4, refused: 3, refusedRate: 0.75 } });
    expect(m.reasons).toEqual({ quote_not_in_intent_item: 2, element_not_in_finding: 1 });
    const t = loadLinkThresholds();
    expect(linkThresholdFailures(m, t)).toEqual([]);
    // A single accepted link that was not expected fails the run, whatever else improves.
    expect(linkThresholdFailures({ ...m, linkPrecision: 0.99 }, t)).toEqual(['linkPrecision 0.990 < 1']);
    expect(linkThresholdFailures({ ...m, refusedRate: 0.9 }, t)).toEqual(['refusedRate 0.900 > 0.8']);
  });

  it("[VERIFY-011] two differences of one kind on one route take the label the variant gives each: the footer's described shift is intended, the order summary's undescribed one unintended", () => {
    const v = loadReplaySet().find((x) => x.variant === 'visual-regression')!;
    const observations = v.observations.map((o) => Observation.parse(o));
    const label = (id: string) =>
      expectedFor(
        v.expected.findings,
        observations.find((o) => o.id === id)!,
      )?.classification;
    expect(observations.find((o) => o.id === 'O-001')!.summary).toContain('Order summary');
    expect(label('O-001')).toBe('unintended_change');
    expect(label('O-004')).toBe('intended_change');
    expect(label('O-005')).toBe('intended_change');
    expect(label('O-010')).toBe('intended_change');
    expect(label('O-002')).toBe('unintended_change');
  });

  it('[VERIFY-011] every expected entry of the replay set labels at least one captured observation, so a changed summary cannot silently drop or re-label one', () => {
    // The capture holds no performance observation (Lighthouse runs off the verdict's path), so the perf entry is the one exception.
    expect(unmatchedExpected(loadReplaySet())).toEqual([
      'perf-regression: ' + JSON.stringify({ category: 'performance', kinds: ['perf_regression'], route: '/pricing', classification: 'confirmed_regression' }),
    ]);
    const v = loadReplaySet().find((x) => x.variant === 'visual-regression')!;
    const renamed = { ...v, expected: { findings: v.expected.findings.map((e) => (e.summaryIncludes ? { ...e, summaryIncludes: 'Basket summary' } : e)) } };
    expect(unmatchedExpected([renamed])).toHaveLength(1);
  });

  it('[VERIFY-011] without model credentials the nightly live part is reported as skipped, never passed, and the replay metrics still run', async () => {
    const r = await nightly({});
    expect(r.replay.live).toEqual({ skipped: expect.stringMatching(/^skipped: no model credentials/) });
    expect(r.adversarial.live).toEqual({ skipped: expect.stringMatching(/^skipped/) });
    expect(r.link.live).toEqual({ skipped: expect.stringMatching(/^skipped/) });
    expect(r.link.recorded.failures).toEqual([]);
    expect(r.replay.recorded.metrics.calls).toBeGreaterThan(0);
    expect(r.passed).toBe(true);
    expect(liveProviderFromEnv({ YOMORAI_EVAL_BASE_URL: 'https://models.example.com/v1', YOMORAI_EVAL_API_KEY: 'k', YOMORAI_EVAL_MODEL: 'm' })).toMatchObject({ label: 'openai-compatible m' });
  });

  it("[VERIFY-012] the judge is refused for the classifier's family, advisory on its own family's descriptions, and gates nothing until calibrated at kappa 0.6", () => {
    expect(judgeAdmission({ judgeModel: '@cf/qwen/qwen3.8-27b', classifierModel: '@cf/qwen/qwen3.8-27b' })).toMatchObject({ ok: false });
    const free = judgeAdmission({ judgeModel: PLAN_DEFAULTS.free.judge.model, classifierModel: PLAN_DEFAULTS.free.reasoning.model, describerModel: PLAN_DEFAULTS.free.visual.model });
    expect(free).toEqual({ ok: true, advisoryFor: [] });
    // A judge of the describer's family scores visual descriptions only as advice.
    const sameFamily = judgeAdmission({ judgeModel: '@cf/google/gemma-4-26b-a4b-it', classifierModel: '@cf/qwen/qwen3.8-27b', describerModel: '@cf/google/gemma-4-26b-a4b-it' });
    expect(sameFamily).toEqual({ ok: true, advisoryFor: ['visualDescription'] });
    expect(judgeAdmission({ judgeModel: PLAN_DEFAULTS.paid.judge.model, classifierModel: PLAN_DEFAULTS.paid.reasoning.model, describerModel: PLAN_DEFAULTS.paid.visual.model })).toEqual({
      ok: true,
      advisoryFor: [],
    });
    const rubric = loadRubric();
    expect(Object.keys(rubric.criteria)).toEqual(['faithfulness', 'specificity', 'actionability', 'verdict_leakage']);
    // No human labels exist: uncalibrated, nothing gates.
    expect(loadLabels()).toEqual([]);
    const none = calibrate({ rubric, judge: 'j', labels: [], judgeScores: [] });
    expect(none.status).toBe('uncalibrated');
    const advisory = recordJudgeScore({
      item: 'v:F-001:visualDescription',
      field: 'visualDescription',
      criterion: 'faithfulness',
      score: 2,
      admission: sameFamily as { advisoryFor: string[] },
      calibration: none,
    });
    expect(advisory).toMatchObject({ advisory: true, gates: false, reason: expect.stringContaining('own model family') });
    // Kappa: textbook values, and a criterion used only at 0.6 or more.
    expect(cohensKappa([1, 1, 0, 0], [1, 1, 0, 0])).toBe(1);
    expect(cohensKappa([1, 0, 1, 0], [0, 1, 0, 1])).toBe(-1);
    expect(cohensKappa([2, 2, 1, 0, 1, 2], [2, 1, 1, 0, 1, 2])).toBeCloseTo(0.739, 3);
    const labels = ['a', 'b', 'c', 'd'].flatMap((item, i) =>
      ['m1', 'm2'].map((labeller) => ({ item, rubric: 'rubric-v1', criterion: 'faithfulness', score: i % 2 ? 2 : 0, labeller, labelledAt: '2026-12-01' })),
    );
    const good = calibrate({ rubric, judge: 'j', labels, judgeScores: ['a', 'b', 'c', 'd'].map((item, i) => ({ item, criterion: 'faithfulness', score: i % 2 ? 2 : 0 })) });
    expect(good.criteria.faithfulness).toEqual({ kappa: 1, items: 4, usable: true });
    expect(good.status).toBe('below_threshold');
  });

  it('[VERIFY-015] the bake-off reports every candidate, skips live runs without credentials, and a failing candidate cannot become a default', async () => {
    const candidates = loadCandidates();
    expect(candidateListProblems(candidates)).toEqual([]);
    expect(
      Object.values(candidates.callSites)
        .flat()
        .map((c) => c.model)
        .join(),
    ).not.toMatch(/gpt-oss/i);
    const set = loadReplaySet();
    const thresholds = loadThresholds();
    const report = await runBakeoff({ set, candidates, thresholds, providerFor: () => ({ skipped: 'skipped: no model credentials' }) });
    expect(report.entries.length).toBe(Object.values(candidates.callSites).flatMap((m) => m.flatMap((c) => c.efforts)).length);
    expect(report.entries.every((e) => e.status === 'skipped' && !e.passes)).toBe(true);
    expect(report.priceTable).toEqual({ version: '2026-12-04.1', date: '2026-12-04' });
    expect(() => assertMayBecomeDefault(report, 'classify', '@cf/zai-org/glm-5.3', 'low')).toThrow(/not measured/);
    // A measured candidate with 4% invented evidence against a 1% threshold fails, and cannot become a default.
    const metrics = await runReplay(set, recordedReplies(set));
    const failing = entryOf('classify', '@cf/qwen/qwen3.8-27b', 'low', { ...metrics, inventedEvidenceRate: 0.04 }, thresholds);
    expect(failing.failures).toEqual(['inventedEvidenceRate 0.040 > 0.01']);
    expect(failing).toMatchObject({ passes: false, invalidJsonRate: 0 });
    expect(failing.costPerReviewMicros).toBeGreaterThan(0);
    expect(failing.metrics!.latencyMs).toEqual({ p50: expect.any(Number), p95: expect.any(Number) });
    expect(() => assertMayBecomeDefault({ ...report, entries: [failing] }, 'classify', '@cf/qwen/qwen3.8-27b', 'low')).toThrow(/fails the thresholds/);
    const passing = entryOf('classify', '@cf/qwen/qwen3.8-27b', 'low', metrics, thresholds);
    expect(() => assertMayBecomeDefault({ ...report, entries: [passing] }, 'classify', '@cf/qwen/qwen3.8-27b', 'low')).not.toThrow();
    // The shipped defaults are not confirmed by a bake-off report yet.
    expect(PLAN_DEFAULTS.free.confirmedBy).toBeNull();
    expect(PLAN_DEFAULTS.paid.confirmedBy).toBeNull();
  });
});
