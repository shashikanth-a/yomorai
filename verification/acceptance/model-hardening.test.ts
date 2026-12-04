import { describe, expect, it } from 'vitest';
import { completeJson, MEASURED_OUTPUT_TOKENS, measuredLimit, PLAN_DEFAULTS, providerMessage, resolveProfile, ScriptedModel, withPlanDefaults } from '@yomorai/ai';
import { affectsVerdict, decide, gateFixesOutcome } from '@yomorai/core';
import { isSecondary, renderCheck, renderComment } from '@yomorai/reporting';
import { MAX_CALL_MS, modelProfileWarnings, parseRepoConfig, YomoraiError, type RepoConfigInput } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { z } from 'zod';
import { redPixels, reviewWithToken } from '../contracts/image-redaction-harness.ts';
import { classifier, configWith, scriptedReview } from './scripted-review.ts';
import { BODY_QUOTING_NOTE, downLinker, scriptedLinker, trialReview } from './hero-note-trial.ts';

const base: RepoConfigInput = {
  version: 1,
  environments: {
    production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
    preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
  },
};
const issuesOf = (models: RepoConfigInput['models']) => {
  const r = parseRepoConfig({ ...base, models });
  return r.ok ? [] : r.issues.map((i) => i.path + ': ' + i.message);
};

describe('model I/O hardening', () => {
  it('[MODEL-008] crops for visual description have every secret-bearing region filled', async () => {
    const vision = new ScriptedModel('vision', [
      (r) => {
        const text = r.messages
          .flatMap((m) => m.content)
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n');
        const ids = [...text.matchAll(/Observation (O-\d+)/g)].map((m) => m[1]!);
        const refs = [...text.matchAll(/"(ev_[0-9a-z]+)"/g)].map((m) => m[1]!);
        return JSON.stringify({
          descriptions: ids.map((id) => ({ observationId: id, description: 'A banner.', location: 'top', component: null, severityEstimate: 'low', confidence: 0.5, evidenceRefs: refs.slice(0, 1) })),
        });
      },
    ]);
    const outcome = await reviewWithToken(vision);
    expect(outcome.status).toBe('succeeded');
    const images = vision.requests.flatMap((r) => r.messages.flatMap((m) => m.content.filter((c) => c.type === 'image')));
    expect(images.length).toBeGreaterThan(0);
    for (const i of images) expect(redPixels((i as { data: Uint8Array }).data)).toBe(0);
  });

  it('[VISUAL-007] each difference the DOM does not explain is described in a call of its own', async () => {
    const vision = new ScriptedModel('vision', [
      (r) => {
        const text = r.messages
          .flatMap((m) => m.content)
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join('\n');
        const ids = [...text.matchAll(/Observation (O-\d+)/g)].map((m) => m[1]!);
        const refs = [...text.matchAll(/"(ev_[0-9a-z]+)"/g)].map((m) => m[1]!);
        return JSON.stringify({
          descriptions: ids.map((id) => ({ observationId: id, description: 'A banner.', location: 'top', component: null, severityEstimate: 'low', confidence: 0.5, evidenceRefs: refs.slice(0, 1) })),
        });
      },
    ]);
    const outcome = await reviewWithToken(vision);
    expect(outcome.status).toBe('succeeded');
    expect(vision.requests.length).toBeGreaterThan(0);
    const perCall = vision.requests.map(
      (r) =>
        new Set(
          [
            ...r.messages
              .flatMap((m) => m.content)
              .map((c) => (c.type === 'text' ? c.text : ''))
              .join('\n')
              .matchAll(/Observation (O-\d+)/g),
          ].map((m) => m[1]),
        ).size,
    );
    expect(perCall.every((n) => n === 1)).toBe(true);
  });

  it('[MODEL-009] a classification batch cut off twice is decided without a proposal, recorded as model_output_truncated', async () => {
    const truncated = {
      ...classifier(),
      model: { ...classifier().model, complete: async () => ({ text: '{"proposals": [', model: 'm', usage: { inputTokens: 10, outputTokens: 100 }, finishReason: 'length' as const }) },
    };
    const intentOk = new ScriptedModel('m', [JSON.stringify({ summary: 's', items: [], uncertainty: { level: 'low', reasons: [] } })]);
    const model = {
      provider: 'scripted',
      model: 'm',
      probe: intentOk.probe.bind(intentOk),
      complete: async (r: Parameters<typeof intentOk.complete>[0]) => (r.system.includes('state what this pull request intends') ? intentOk.complete(r) : truncated.model.complete()),
    };
    const { outcome, engine } = await scriptedReview({ models: { reasoning: model } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const f = outcome.report!.findings.find((x) => x.observation.kind === 'added_control')!;
    expect(f.classification).toBe('inconclusive');
    expect(f.gate.rules).toContain('model_output_truncated');
    const spend = await engine.store.listSpend({ reviewId: outcome.reviewId });
    expect(spend.filter((e) => e.purpose === 'classify').map((e) => e.status)).toEqual(['truncated', 'truncated']);
  });

  it('[MODEL-016] a provider that cannot answer leaves the differences unassessed, as a gap with its code; the review still finishes', async () => {
    const intentOk = new ScriptedModel('m', [JSON.stringify({ summary: 's', items: [], uncertainty: { level: 'low', reasons: [] } })]);
    const model = {
      provider: 'scripted',
      model: 'm',
      probe: intentOk.probe.bind(intentOk),
      complete: async (r: Parameters<typeof intentOk.complete>[0]) => {
        if (r.system.includes('state what this pull request intends')) return intentOk.complete(r);
        throw new YomoraiError('provider_unavailable', 'Workers AI request failed: AiError (code 3040)', { retryable: true });
      },
    };
    const { outcome } = await scriptedReview({ models: { reasoning: model } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    const f = report.findings.find((x) => x.observation.kind === 'added_control')!;
    expect(f.classification).toBe('inconclusive');
    expect(f.gate.rules).toContain('provider_unavailable');
    expect(report.evidenceGaps.map((g) => g.reason)).toContainEqual(expect.stringMatching(/^AI assessment for \d+ difference\(s\) not made \(provider_unavailable\): .*code 3040/));
    expect(report.partial).toBe(true);
    // The pages were captured; only the model could not be asked, and the report says so.
    expect(report.partialReasons).toContainEqual(expect.stringMatching(/^\d+ AI requests? could not be made, so the differences they concern were decided by the rules alone$/));
    expect((report.partialReasons ?? []).join(' ')).not.toContain('evidence could not be captured');
    // The difference the request concerns is undecided, so it weighs on the verdict: no note downplays it.
    expect(report.notes ?? []).not.toContainEqual(expect.stringContaining('do not affect the verdict'));
  });

  it('[MODEL-016] a configuration whose worst-case call cannot fit a review step is refused, naming the profile to lower', () => {
    // The defaults, and the documented example (180 s, one retry: 6 + 4 minutes), fit.
    expect(issuesOf({})).toEqual([]);
    expect(issuesOf({ profiles: { classify: { timeoutMs: 180_000 } } })).toEqual([]);
    // 300 s with one retry is 10 minutes before the fallback's 4.
    expect(issuesOf({ profiles: { classify: { timeoutMs: 300_000 } } })).toEqual([
      'models.profiles.classify: a classify call could take 14 min (timeoutMs × (1 + retries): 10 min, plus 4 min for the fallback), more than the 10 min a call may take within a review step; lower timeoutMs or retries',
    ]);
    // A large fallback budget is blamed on the fallback profile, once.
    expect(issuesOf({ profiles: { fallback: { timeoutMs: 600_000 } } })).toEqual([expect.stringMatching(/^models\.profiles\.fallback: an intent call could take/)]);
    // Retries set for every call site: blamed on maxRetries, once.
    expect(issuesOf({ maxRetries: 3 })).toEqual([expect.stringMatching(/^models\.maxRetries: an intent call could take 14 min/)]);
    expect(MAX_CALL_MS).toBe(10 * 60_000);
  });

  it('[MODEL-016] at the stage deadline, model calls still running stop: the differences are decided by the rules with a gap, and the review finishes', async () => {
    const intentOk = new ScriptedModel('m', [JSON.stringify({ summary: 's', items: [], uncertainty: { level: 'low', reasons: [] } })]);
    const deadline = new AbortController();
    const model = {
      provider: 'scripted',
      model: 'm',
      probe: intentOk.probe.bind(intentOk),
      // Classification hangs until the request's signal aborts, as a slow provider would.
      complete: (r: Parameters<typeof intentOk.complete>[0]) => {
        if (r.system.includes('state what this pull request intends')) return intentOk.complete(r);
        return new Promise<never>((_, reject) => {
          const stop = () => reject(new YomoraiError('provider_unavailable', 'scripted request failed: AbortError', { retryable: true }));
          if (r.signal?.aborted) stop();
          r.signal?.addEventListener('abort', stop, { once: true });
          if (!r.signal) reject(new Error('the call has no deadline'));
          else setTimeout(() => deadline.abort(), 10);
        });
      },
    };
    const { outcome } = await scriptedReview({ models: { reasoning: model }, modelSignal: deadline.signal });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    const f = report.findings.find((x) => x.observation.kind === 'added_control')!;
    expect(f.classification).toBe('inconclusive');
    expect(f.gate.rules).toContain('provider_unavailable');
    expect(report.evidenceGaps.map((g) => g.reason)).toContainEqual(expect.stringMatching(/^AI assessment for \d+ difference\(s\) not made \(provider_unavailable\): .*AbortError/));
  });

  it('[MODEL-016, CLASS-007] an AI request that could not be made about differences that do not affect the verdict is an evidence gap and a note, not a partial review', async () => {
    // The note and the hero move are linked by code; the hidden element preview adds is informational. Only the
    // hidden element is left for the linker, whose provider is down.
    const down = downLinker();
    const { outcome } = await trialReview({ body: BODY_QUOTING_NOTE, linker: down, drift: false, stray: true, categories: ['visual', 'dom'] });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    expect(down.requests.length).toBeGreaterThan(0);
    const gaps = report.evidenceGaps.filter((g) => g.kind === 'model_io');
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) {
      const concerned = report.findings.filter((f) => f.observation.scenarioId === g.scenarioId && f.observation.checkpoint === g.checkpoint);
      expect(concerned.length).toBeGreaterThan(0);
      expect(concerned.some(affectsVerdict)).toBe(false);
    }
    expect(report.partial).toBe(false);
    expect(report.partialReasons ?? []).toEqual([]);
    expect(report.categories.visual!.status).toBe('completed');
    expect(report.conclusion).toBe('success');
    expect(report.notes).toContain(`${gaps.length} AI requests could not be made; the differences they concern do not affect the verdict, so the rules alone decided them.`);
    // Never silent: the note is on GitHub, and the gaps are listed with the provider's code.
    const comment = renderComment(report);
    expect(comment).toContain('- Note: ' + gaps.length + ' AI requests could not be made; the differences they concern do not affect the verdict');
    expect(comment).toContain(`#### Evidence gaps (${gaps.length})`);
    expect(comment).toContain('model\\_unavailable');

    // The same request about a difference that does weigh on the verdict (production's margin drifts) still makes the review partial.
    const drifted = (await trialReview({ body: BODY_QUOTING_NOTE, linker: downLinker(), drift: true, stray: true, categories: ['visual', 'dom'] })).outcome.report!;
    expect(drifted.partial).toBe(true);
    expect(drifted.partialReasons).toContainEqual(expect.stringMatching(/^\d+ AI requests? could not be made, so the differences they concern were decided by the rules alone$/));
    expect(drifted.notes ?? []).not.toContainEqual(expect.stringContaining('do not affect the verdict'));
  });

  it('[MODEL-016, CLASS-007] a classification the provider refused about differences that do not affect the verdict is a gap and a note, not a partial review; one that does weigh stays partial', async () => {
    const { outcome } = await trialReview({ body: BODY_QUOTING_NOTE, classifyDown: true, drift: false, stray: false, categories: ['visual', 'dom'] });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    const unassessed = report.findings.filter((f) => f.gate.rules.includes('provider_unavailable'));
    expect(unassessed.length).toBeGreaterThan(0);
    expect(unassessed.some(affectsVerdict)).toBe(false);
    // One gap per scenario and checkpoint the refused batch covered, each concerning only what does not weigh.
    const gaps = report.evidenceGaps.filter((g) => g.kind === 'model_io' && g.reason.startsWith('AI assessment for'));
    expect(gaps.length).toBe(new Set(unassessed.map((f) => f.observation.scenarioId + '|' + f.observation.checkpoint)).size);
    expect(report.partial).toBe(false);
    expect(report.partialReasons ?? []).toEqual([]);
    expect(report.notes).toContainEqual(expect.stringMatching(/^\d+ differences? (was|were) decided without a model assessment; none of them affects the verdict\.$/));
    // With production's margin drifting, a refused classification concerns a difference that weighs: partial.
    const drifted = (await trialReview({ body: BODY_QUOTING_NOTE, classifyDown: true, drift: true, stray: false, categories: ['visual', 'dom'] })).outcome.report!;
    expect(drifted.partial).toBe(true);
    // Only the differences that weigh are counted as the reason; the others are said in the note.
    const weighs = drifted.findings.filter((f) => f.gate.rules.includes('provider_unavailable') && affectsVerdict(f)).length;
    const quiet = drifted.findings.filter((f) => f.gate.rules.includes('provider_unavailable') && !affectsVerdict(f)).length;
    expect(weighs).toBeGreaterThan(0);
    expect(drifted.partialReasons).toContain(weighs + ' difference(s) were decided without a model assessment');
    expect(drifted.notes).toContain(quiet + ' differences were decided without a model assessment; none of them affects the verdict.');
  });

  it('[CLASS-007] a finding weighs on the verdict exactly when the reports do not list it collapsed', () => {
    const classifications = ['intended_change', 'unintended_change', 'confirmed_regression', 'inconclusive', 'environmental_difference'] as const;
    for (const classification of classifications)
      for (const severity of ['critical', 'high', 'medium', 'low', 'info'] as const) {
        const f = { classification, severity } as Parameters<typeof isSecondary>[0];
        expect(affectsVerdict(f), classification + ' ' + severity).toBe(!isSecondary(f));
      }
  });

  it('[CLASS-006] the comment names every model that answered, the intent linker included, even when none of its proposals was kept', async () => {
    const silent = scriptedLinker(() => ({ links: [] }), 'scripted-linker');
    const report = (await trialReview({ body: BODY_QUOTING_NOTE, linker: silent, drift: false, stray: true, categories: ['visual', 'dom'] })).outcome.report!;
    expect(silent.requests.length).toBeGreaterThan(0);
    expect(report.findings.some((f) => f.intentLink?.method === 'model')).toBe(false);
    expect(report.modelCalls).toEqual(
      expect.arrayContaining([
        { model: 'scripted-reasoner', task: 'intent' },
        { model: 'scripted-linker', task: 'intent_link' },
      ]),
    );
    for (const surface of [renderComment(report), renderCheck(report, { state: 'succeeded' }).text ?? ''])
      expect(surface).toMatch(/^- Models: scripted-reasoner \(intent[^)]*\); scripted-linker \(intent links\)\. Labels and verdicts are decided by deterministic rules, not by a model\.$/m);
    // A linker that could not answer wrote nothing, and is not named.
    const failed = (await trialReview({ body: BODY_QUOTING_NOTE, linker: downLinker(), drift: false, stray: true, categories: ['visual', 'dom'] })).outcome.report!;
    expect((failed.modelCalls ?? []).map((c) => c.task)).not.toContain('intent_link');
  });

  it('[MODEL-016] when the intent model cannot be reached, the deterministic intent is used and the review finishes', async () => {
    const model = {
      provider: 'scripted',
      model: 'm',
      probe: async () => ({ ok: true as const }),
      complete: async () => {
        throw new YomoraiError('provider_unavailable', 'Workers AI request failed: AiError (code 3040)', { retryable: true });
      },
    };
    const { outcome } = await scriptedReview({ models: { reasoning: model as never } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    expect(JSON.stringify(outcome.report)).toContain('intent was not assessed by a model: provider_unavailable');
    expect(outcome.report!.partial).toBe(true);
  });

  it('[MODEL-016] a provider error reaches a report only as a short message of the adapter; other text is replaced', () => {
    const ctx = { redactor: createRedactor(['tok_live_123']) };
    expect(providerMessage(ctx, new Error('Workers AI request failed: AiError (code 3040)'))).toBe('Workers AI request failed: AiError (code 3040)');
    expect(providerMessage(ctx, new Error('failed for "Summarise this diff: ..."'))).toBe('the model provider could not answer');
    expect(providerMessage(ctx, new Error('failed with tok_live_123'))).not.toContain('tok_live_123');
  });

  it('[MODEL-010] a repair retry carries the previous reply and the validation errors, and both calls are recorded', async () => {
    const m = new ScriptedModel('m', ['{"answer": 1}', '{"answer": "yes"}']);
    const r = await completeJson({
      task: 'classify findings',
      promptVersion: 'classify-v1',
      target: { provider: m, profile: { callSite: 'classify', effort: 'none', maxOutputTokens: 100, temperature: 0, structuredOutput: 'json_object', timeoutMs: 1000, retries: 1 } },
      request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], json: true, maxOutputTokens: 100 },
      schema: z.strictObject({ answer: z.string() }),
      redactor: createRedactor([]),
      retention: 'metadata_only',
    });
    expect(r.value.answer).toBe('yes');
    const retry = m.requests[1]!.messages;
    expect(retry.at(-2)).toEqual({ role: 'assistant', content: [{ type: 'text', text: '{"answer": 1}' }] });
    expect(JSON.stringify(retry.at(-1))).toContain('answer');
    expect(r.io.attempts).toBe(2);
  });

  it('[MODEL-011] with the primary unavailable, the fallback answers and the findings and intent name it', async () => {
    const down = {
      provider: 'scripted',
      model: 'primary-m',
      complete: async (): Promise<never> => {
        throw new YomoraiError('provider_unavailable', 'down', { retryable: true });
      },
      probe: async () => ({ reachable: false, modelFound: false, imageInput: false, jsonOutput: false, detail: '' }),
    };
    const backup = classifier('backup-m');
    const { outcome } = await scriptedReview({ models: { reasoning: down }, fallback: backup.model });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    expect(outcome.report!.intent!.inferredBy.model).toBe('backup-m');
    const f = outcome.report!.findings.find((x) => x.observation.kind === 'added_control')!;
    expect(f.assessment?.model).toBe('backup-m');
    expect(f.gate.proposed).toBe('unintended_change');
  });

  it('[MODEL-012] observations whose outcome the gate fixes are not sent, and record no_assessment_needed', async () => {
    const c = classifier();
    const { outcome } = await scriptedReview({ models: { reasoning: c.model }, pageError: true });
    const error = outcome.report!.findings.find((f) => f.observation.deterministicFailure)!;
    expect(error.classification).toBe('confirmed_regression');
    expect(error.gate.rules).toContain('no_assessment_needed');
    expect(c.sent().join('\n')).not.toContain('TypeError: cart is undefined');
    // The difference a model judges was sent.
    expect(outcome.report!.findings.find((f) => f.observation.kind === 'added_control')!.gate.proposed).toBe('unintended_change');
    expect(gateFixesOutcome({ observation: error.observation, intent: outcome.report!.intent, baseline: 'matches_base' })).toBe(true);
    expect(
      decide({
        observation: error.observation,
        proposal: null,
        intent: outcome.report!.intent,
        evidenceIds: new Set(),
        baseline: 'matches_base',
        thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
      }).classification,
    ).toBe('confirmed_regression');
  });

  it('[MODEL-013] calls under a gateway ask for caching with the configured time to live, and none under retention none', async () => {
    const seen: (object | undefined)[] = [];
    const m = new ScriptedModel('m', [(r) => (seen.push(r.cache), '{"answer": "yes"}')]);
    const go = (retention: 'metadata_only' | 'none') =>
      completeJson({
        task: 't',
        promptVersion: 'v',
        target: { provider: m, profile: { callSite: 'classify', effort: 'none', maxOutputTokens: 50, temperature: 0, structuredOutput: 'json_object', timeoutMs: 1000, retries: 0 } },
        request: { system: 's', messages: [], json: true, maxOutputTokens: 50 },
        schema: z.strictObject({ answer: z.string() }),
        redactor: createRedactor([]),
        retention,
        cacheTtlSeconds: 3600,
      });
    await go('metadata_only');
    await go('none');
    expect(seen).toEqual([{ ttlSeconds: 3600 }, { skip: true }]);
    const r = parseRepoConfig({ ...base, models: { gateway: { id: 'yomorai' } } });
    expect(r.ok && r.config.models.gateway).toEqual({ id: 'yomorai', cacheTtlSeconds: 3600 });
    expect(parseRepoConfig({ ...base, models: { gateway: { id: 'yomorai', cacheTtlSeconds: 30 } } }).ok).toBe(false);
  });

  it('[MODEL-014] a profile setting the model does not document is a configuration error, never sent; defaults favour speed', () => {
    expect(issuesOf({ reasoning: { provider: 'workers-ai', model: '@cf/zai-org/glm-5.3' }, profiles: { classify: { effort: 'none' } } }).join()).toContain('documents no reasoning effort "none"');
    expect(issuesOf({ reasoning: { provider: 'deepseek', model: 'deepseek-flash' }, profiles: { intent: { effort: 'high' } } }).join()).toContain('documents no reasoning effort "high"');
    expect(issuesOf({ reasoning: { provider: 'deepseek', model: 'deepseek-flash' }, profiles: { intent: { structuredOutput: 'json_schema' } } }).join()).toContain('documents no structured output');
    expect(issuesOf({ reasoning: { provider: 'workers-ai', model: '@cf/zai-org/glm-5.3' }, profiles: { classify: { effort: 'low' } } })).toEqual([]);
    const r = parseRepoConfig({ ...base, models: { reasoning: { provider: 'workers-ai', model: '@cf/zai-org/glm-5.3' } } });
    if (!r.ok) throw new Error('invalid');
    // The lowest documented effort, temperature 0, the schema-constrained format.
    expect(resolveProfile(r.config.models, 'classify', '@cf/zai-org/glm-5.3')).toMatchObject({ effort: 'low', temperature: 0, structuredOutput: 'json_schema' });
    expect(resolveProfile(r.config.models, 'visual', '@cf/google/gemma-4-26b-a4b-it')).toMatchObject({ effort: 'none' });
  });

  it('[MODEL-017] sampling changes what the model is asked with, never how the rules decide: the same proposals give the same findings at any sampling', async () => {
    const run = async (profile: { temperature: number; topP?: number }) => {
      const { model } = classifier();
      const config = configWith({ models: { profiles: { classify: profile } } });
      const { outcome } = await scriptedReview({ config, models: { reasoning: model } });
      expect(outcome.status, outcome.reason).toBe('succeeded');
      const classify = model.requests.filter((r) => !r.system.includes('state what this pull request intends'));
      return { classify, findings: outcome.report!.findings.map((f) => [f.observation.kind, f.classification, f.severity, f.gate.rules.join()]) };
    };
    const cold = await run({ temperature: 0 });
    const warm = await run({ temperature: 1, topP: 0.9 });
    expect(cold.classify[0]).toMatchObject({ temperature: 0 });
    expect(cold.classify[0]!.topP).toBeUndefined();
    expect(warm.classify[0]).toMatchObject({ temperature: 1, topP: 0.9 });
    expect(warm.findings).toEqual(cold.findings);
    expect(cold.findings.length).toBeGreaterThan(0);
  });

  it('[MODEL-015] plan defaults: free and paid models per call site, used only when the repository configures none; no gpt-oss', () => {
    const none = configWith().models;
    expect(withPlanDefaults(none, 'paid')).toMatchObject({
      visual: { model: '@cf/mistralai/mistral-small-3.1-24b-instruct' },
      reasoning: { model: '@cf/zai-org/glm-5.3' },
      judge: { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' },
    });
    expect(withPlanDefaults(none, 'free')).toMatchObject({
      // The same describer on both plans: it is on the Workers AI free tier, fast and cheap (MODEL-015).
      visual: { model: '@cf/mistralai/mistral-small-3.1-24b-instruct' },
      reasoning: { model: '@cf/qwen/qwen3.8-27b' },
      judge: { model: '@cf/google/gemma-4-26b-a4b-it' },
    });
    const own = configWith({ models: { reasoning: { provider: 'deepseek', model: 'deepseek-flash' } } }).models;
    // The repository's own models are kept; only the linker, resolved on its own (CLASS-020), is the plan's,
    // with the repository's reasoning model as its fallback (MODEL-011).
    expect(withPlanDefaults(own, 'paid')).toEqual({ ...own, linker: { ...PLAN_DEFAULTS.paid.linker, fallback: { provider: 'deepseek', model: 'deepseek-flash' } } });
    expect(withPlanDefaults(none, null)).toBe(none);
    expect(JSON.stringify(PLAN_DEFAULTS)).not.toMatch(/gpt-oss/i);
    // MODEL-014: the vision limit is measured on the non-reasoning default (p95 205 → 320); a configured describer
    // that reasons keeps the limit measured on one (p95 2,495 → 3,776), and so does a model the catalogue does not know.
    const paid = withPlanDefaults(none, 'paid');
    expect(resolveProfile(paid, 'visual', paid.visual!.model)).toMatchObject({ effort: 'none', maxOutputTokens: 320, temperature: 0.15 });
    expect(resolveProfile(none, 'visual', '@cf/qwen/qwen3.8-27b').maxOutputTokens).toBe(3776);
    expect(resolveProfile(none, 'visual', '@cf/google/gemma-4-26b-a4b-it').maxOutputTokens).toBe(320);
    expect(resolveProfile(none, 'visual', 'some-undocumented-model').maxOutputTokens).toBe(3776);
    // Every default is documented and accepts what its call site needs.
    for (const plan of ['free', 'paid'] as const) expect(issuesOf(withPlanDefaults(none, plan))).toEqual([]);
  });

  it("[MODEL-014] the Free plan reasoning model gets the intent and classification limits measured on it, not the paid default's", () => {
    const none = configWith().models;
    const qwen = withPlanDefaults(none, 'free').reasoning!.model;
    const glm = withPlanDefaults(none, 'paid').reasoning!.model;
    expect(qwen).toBe('@cf/qwen/qwen3.8-27b');
    // Measured on qwen3.8-27b at effort low (2026-12-04): intent p95 2,335 → 3,520, above glm-5.3's 1,216 that cut off
    // about half of qwen's intent replies; classification p95 3,758 → 5,696.
    expect(resolveProfile(none, 'intent', qwen)).toMatchObject({ effort: 'low', maxOutputTokens: 3520 });
    expect(resolveProfile(none, 'classify', qwen).maxOutputTokens).toBe(5696);
    // A repair or fallback answers either request: the larger of the two.
    expect(resolveProfile(none, 'repair', qwen).maxOutputTokens).toBe(Math.max(3520, 5696));
    expect(resolveProfile(none, 'fallback', qwen).maxOutputTokens).toBe(Math.max(3520, 5696));
    // The engine's task context reads the same function.
    expect(measuredLimit('intent', qwen, 'low')).toBe(3520);
    // Every other model keeps the call site's limit, measured on glm-5.3; qwen's vision limit is unchanged.
    for (const site of ['intent', 'classify', 'repair'] as const) expect(resolveProfile(none, site, glm).maxOutputTokens).toBe(MEASURED_OUTPUT_TOKENS[site].limit);
    expect(resolveProfile(none, 'intent', 'some-undocumented-model').maxOutputTokens).toBe(1216);
    expect(resolveProfile(none, 'visual', qwen).maxOutputTokens).toBe(3776);
    // A configured limit still wins.
    expect(resolveProfile({ ...none, profiles: { intent: { maxOutputTokens: 2000 } } }, 'intent', qwen).maxOutputTokens).toBe(2000);
  });

  it("[MODEL-015] a judge of the classifier's family is rejected; the describer's family is accepted with a warning; an unverified model is refused", () => {
    expect(issuesOf({ reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' }, judge: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' } }).join()).toContain(
      "must not be of the classifier's model family",
    );
    const free = withPlanDefaults(configWith().models, 'free');
    expect(issuesOf(free)).toEqual([]);
    // The free plan's judge (gemma) is of neither its classifier's family nor its describer's (mistral).
    expect(modelProfileWarnings(free)).toEqual([]);
    const gemmaDescriber = { ...free, visual: { provider: 'workers-ai' as const, model: '@cf/google/gemma-4-26b-a4b-it' } };
    expect(issuesOf(gemmaDescriber)).toEqual([]);
    expect(modelProfileWarnings(gemmaDescriber).join()).toContain('advisory only');
    expect(issuesOf({ judge: { provider: 'workers-ai', model: '@cf/thinkingmachines/inkling-2-small' } }).join()).toContain('has not been verified');
  });
});
