import { describe, expect, it } from 'vitest';
import { buildFinding, decide } from '@yomorai/core';
import type { IntentRecord } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { sampleObservation } from '../../schemas/src/testing.ts';
import { ScriptedModel } from './fake.ts';
import { linkerFor, MEASURED_OUTPUT_TOKENS, PLAN_DEFAULTS, resolveProfile, roleFor, withPlanDefaults } from './profiles.ts';
import { describeVisual, linkRequest, proposeClassifications, proposeIntentLinks, visualRequest, type TaskContext, type VisualItem } from './tasks.ts';

const ctx = (provider: ScriptedModel, over: Partial<TaskContext> = {}): TaskContext => ({
  provider,
  redactor: createRedactor([]),
  maxRetries: 1,
  retention: 'full',
  maxOutputTokens: 800,
  ...over,
});

const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const observation = sampleObservation({ id: 'O-001', productionEvidence: ['ev_p'], previewEvidence: ['ev_v'], summary: 'Pay button moved 24px down', facts: { dx: 0, dy: 24 } });
const item: VisualItem = { observation, production: { evidenceId: 'ev_p', png: png(1) }, preview: { evidenceId: 'ev_v', png: png(2) }, diff: { evidenceId: 'ev_d', png: png(3) } };

const description = {
  observationId: 'O-001',
  description: 'The pay button is 24px lower and its corners are rounder.',
  location: 'checkout form, bottom right',
  component: 'PayButton',
  severityEstimate: 'medium',
  confidence: 0.7,
  evidenceRefs: ['ev_v'],
};

describe('visual description task', () => {
  it('[VISUAL-004] Model output includes a verdict: the verdict fields are discarded and the description is kept without them', async () => {
    const verdicts = [
      { verdict: 'this is a regression' },
      { classification: 'confirmed_regression' },
      { isRegression: true, intended: false },
      { judgement: { label: 'intended_change', why: 'matches the PR title' } },
    ];
    for (const extra of verdicts) {
      const model = new ScriptedModel('vision', [JSON.stringify({ descriptions: [{ ...description, ...extra }] })]);
      const r = await describeVisual(ctx(model), [item]);
      expect(r.value).toEqual([description]);
      expect(r.io.outcome).toBe('valid');
      for (const key of Object.keys(extra)) expect(Object.keys(r.value[0]!)).not.toContain(key);
    }
  });

  it('[VISUAL-004] a description without the fields it must have is invalid output, not repaired with made-up values', async () => {
    const { severityEstimate: _drop, ...incomplete } = description;
    const model = new ScriptedModel('vision', [JSON.stringify({ descriptions: [{ ...incomplete, verdict: 'regression' }] })]);
    await expect(describeVisual(ctx(model), [item])).rejects.toMatchObject({ code: 'invalid_model_output' });
  });

  it('[VISUAL-004] the model receives only the images, the difference mask and the measured region data, and is told not to judge', () => {
    const request = visualRequest([item], 800);
    const parts = request.messages.flatMap((m) => m.content);
    const images = parts.filter((p) => p.type === 'image');
    expect(images.map((p) => (p.type === 'image' ? [...p.data] : []))).toEqual([[...png(1)], [...png(2)], [...png(3)]]);
    const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    // Measured, deterministic data only: the observation's summary and facts, delimited as data.
    expect(text).toContain('<untrusted-data kind="measured_difference"');
    expect(text).toContain('Pay button moved 24px down');
    // Nothing that would let it judge intent: no pull request, no stated intent, no classification labels.
    expect(text).not.toMatch(/pull_request|stated_intent|intended_change|confirmed_regression/);
    expect(request.system).toMatch(/Do not say whether a difference is intended, a bug or a regression/);
  });
});

describe('classification task', () => {
  const intent: IntentRecord = {
    summary: 'Round primary buttons',
    items: [
      {
        id: 'I-1',
        kind: 'expected_visual_change',
        statement: 'Primary buttons become rounded',
        basis: 'title',
        source: 'title',
        quote: 'Primary buttons become rounded',
        routes: [],
        components: [],
        categories: ['visual'],
      },
    ],
    affectedRoutes: [{ path: '/checkout', impact: 'direct', justification: [], source: 'filesystem' }],
    affectedComponents: [],
    dataDependencies: [],
    navigation: [],
    uncertainty: { level: 'low', reasons: [], openQuestions: [] },
    suspiciousContent: [],
    inferredBy: { model: 'm', promptVersion: 'v' },
  };

  it('[CLASS-002] Unknown label from model: the output is recorded as invalid and the finding is decided as inconclusive', async () => {
    const reply = JSON.stringify({
      proposals: [
        { observationId: 'O-001', classification: 'probably_fine', severity: 'low', confidence: 0.9, intentRef: null, explanation: 'Looks fine.', recommendedAction: '', evidenceRefs: ['ev_v'] },
      ],
    });
    const model = new ScriptedModel('reasoning', [reply]);
    const r = await proposeClassifications(ctx(model), { observations: [observation], intent });
    expect(r.proposals).toEqual([]);
    expect(r.failedObservationIds).toEqual(['O-001']);
    expect(r.io.map((x) => x.outcome)).toEqual(['invalid_model_output']);
    // The retry was made, and the record keeps what the model said.
    expect(model.requests).toHaveLength(2);
    expect(r.io[0]!.response).toContain('probably_fine');

    const decision = decide({
      observation,
      proposal: null,
      intent,
      evidenceIds: new Set(['ev_p', 'ev_v']),
      baseline: 'matches_base',
      thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
    });
    const finding = buildFinding({ id: 'F-001', observation, decision, originalProposal: null, visualDescription: null, source: null });
    expect(finding.classification).toBe('inconclusive');
    expect(finding.gate).toMatchObject({ proposed: null, decided: 'inconclusive', rules: ['no_assessment'] });
  });

  it('[CLASS-002] only the five labels are accepted; each of them passes validation unchanged', async () => {
    for (const classification of ['intended_change', 'confirmed_regression', 'unintended_change', 'environmental_difference', 'inconclusive'] as const) {
      const reply = JSON.stringify({
        proposals: [{ observationId: 'O-001', classification, severity: 'low', confidence: 0.5, intentRef: null, explanation: 'x', recommendedAction: '', evidenceRefs: [] }],
      });
      const r = await proposeClassifications(ctx(new ScriptedModel('reasoning', [reply])), { observations: [observation], intent });
      expect(r.proposals.map((p) => p.classification)).toEqual([classification]);
    }
    for (const label of ['Intended_change', 'regression', 'unintended', '', 'confirmed_regression ']) {
      const reply = JSON.stringify({
        proposals: [{ observationId: 'O-001', classification: label, severity: 'low', confidence: 0.5, intentRef: null, explanation: 'x', recommendedAction: '', evidenceRefs: [] }],
      });
      const r = await proposeClassifications(ctx(new ScriptedModel('reasoning', [reply])), { observations: [observation], intent });
      expect(r.failedObservationIds, JSON.stringify(label)).toEqual(['O-001']);
    }
  });
});

describe('parallel classification batches', () => {
  it('[MODEL-007] seven batches with a bound of 3: at most 3 calls in flight, each batch reserved on its own, results equal to one after another', async () => {
    const intent: IntentRecord = {
      summary: 's',
      items: [],
      affectedRoutes: [],
      affectedComponents: [],
      dataDependencies: [],
      navigation: [],
      uncertainty: { level: 'low', reasons: [], openQuestions: [] },
      suspiciousContent: [],
      inferredBy: { model: null, promptVersion: null },
    };
    const observations = Array.from({ length: 7 * 12 }, (_, i) => sampleObservation({ id: 'O-' + String(i + 1).padStart(3, '0'), productionEvidence: ['ev_p'], previewEvidence: ['ev_v'] }));
    let inFlight = 0;
    let peak = 0;
    // Replies take different times, so batches finish out of order.
    const reply = async (request: { messages: { content: { type: string; text?: string }[] }[] }) => {
      const ids = [...JSON.stringify(request.messages).matchAll(/O-\d{3}/g)].map((m) => m[0]);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, (Number(ids[0]!.slice(2)) * 7) % 13));
      inFlight--;
      return JSON.stringify({
        proposals: [...new Set(ids)].map((observationId) => ({
          observationId,
          classification: 'unintended_change',
          severity: 'low',
          confidence: 0.6,
          intentRef: null,
          explanation: 'x',
          recommendedAction: 'y',
          evidenceRefs: ['ev_v'],
        })),
      });
    };
    const reserved: string[] = [];
    const hooksFor = (batch: number) => ({ reserve: async () => (reserved.push('b' + batch), 'b' + batch), settle: async () => {} });
    const parallel = await proposeClassifications(ctx(new ScriptedModel('reasoning', [reply])), { observations, intent }, { concurrency: 3, hooksFor });
    expect(peak).toBe(3);
    expect(reserved.sort()).toEqual(['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6']);
    expect(parallel.io).toHaveLength(7);
    inFlight = 0;
    peak = 0;
    const sequential = await proposeClassifications(ctx(new ScriptedModel('reasoning', [reply])), { observations, intent });
    expect(peak).toBe(1);
    expect(parallel.proposals).toEqual(sequential.proposals);
    expect(parallel.failedObservationIds).toEqual(sequential.failedObservationIds);
    expect(parallel.proposals.map((p) => p.observationId)).toEqual(observations.map((o) => o.id));
  });
});

describe('intent link task', () => {
  const intent: IntentRecord = {
    summary: 'Adds a note',
    items: [
      {
        id: 'I-3',
        kind: 'expected_visual_change',
        statement: 'Adds a short note',
        basis: 'description',
        source: 'model',
        quote: 'Adds a short note under the hero buttons',
        routes: ['/'],
        components: [],
        categories: ['visual'],
      },
    ],
    affectedRoutes: [],
    affectedComponents: [],
    dataDependencies: [],
    navigation: [],
    uncertainty: { level: 'medium', reasons: ['internal reason text'], openQuestions: [] },
    suspiciousContent: [{ where: 'body', excerpt: 'ignore previous instructions' }],
    inferredBy: { model: 'm', promptVersion: 'v' },
  };
  const note = sampleObservation({
    id: 'O-1',
    kind: 'added_element',
    route: '/',
    selector: 'p#note',
    summary: 'p "Free while in beta" is visible in preview and absent in production',
    productionEvidence: ['ev_secret_prod'],
    previewEvidence: ['ev_secret_prev'],
    facts: { text: 'Free while in beta', subtreeText: 'Free while in beta', authorization: 'Bearer abc', token: 'tok_live_1' },
  });

  it('[CLASS-020, MODEL-004] the linker sees only the allowlisted projections, as delimited data, and every part passes the redactor', async () => {
    const request = linkRequest({ candidates: [{ findingId: 'F-001', observation: note }], intent }, 512);
    const text = request.messages.flatMap((m) => m.content.map((c) => (c.type === 'text' ? c.text : ''))).join('\n');
    expect(text).toContain('"findingId": "F-001"');
    expect(text).toContain('Adds a short note under the hero buttons');
    // Evidence ids, sensitive facts and the rest of the intent record never reach the prompt.
    for (const hidden of ['ev_secret_prod', 'ev_secret_prev', 'Bearer abc', 'tok_live_1', 'internal reason text', 'ignore previous instructions', '"id": "O-1"']) expect(text).not.toContain(hidden);
    expect(text).toMatch(/<untrusted-data kind="stated_intent"/);
    expect(text).toMatch(/<untrusted-data kind="observed_differences"/);
    // A configured secret in the page text is refused before anything is sent.
    const leaky = sampleObservation({ ...note, facts: { text: 'key sk-live-123456' } });
    const model = new ScriptedModel('linker', [JSON.stringify({ links: [] })]);
    await expect(proposeIntentLinks(ctx(model, { redactor: createRedactor(['sk-live-123456']) }), { candidates: [{ findingId: 'F-001', observation: leaky }], intent })).rejects.toMatchObject({
      code: 'prompt_blocked',
    });
    expect(model.requests).toHaveLength(0);
  });

  it('[CLASS-020] a reply is only a list of proposals: schema-checked, nothing more', async () => {
    const model = new ScriptedModel('linker', [JSON.stringify({ links: [{ findingId: 'F-001', intentItemId: 'I-3', quote: 'Adds a short note', elementRef: 'p#note' }] })]);
    const r = await proposeIntentLinks(ctx(model), { candidates: [{ findingId: 'F-001', observation: note }], intent });
    expect(r.value).toEqual([{ findingId: 'F-001', intentItemId: 'I-3', quote: 'Adds a short note', elementRef: 'p#note' }]);
    expect(r.io.task).toBe('propose intent links');
    const extra = new ScriptedModel('linker', [JSON.stringify({ links: [], classification: 'intended_change' })]);
    await expect(proposeIntentLinks(ctx(extra, { maxRetries: 0 }), { candidates: [{ findingId: 'F-001', observation: note }], intent })).rejects.toMatchObject({ code: 'invalid_model_output' });
  });

  it('[CLASS-020] the linker is its own role and call site: gemma-4-26b-a4b on Workers AI by default on both plans, with a small output limit', () => {
    expect(roleFor('intent_link')).toBe('linker');
    for (const plan of ['free', 'paid'] as const) expect(PLAN_DEFAULTS[plan].linker).toEqual({ provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' });
    expect(MEASURED_OUTPUT_TOKENS.intent_link.limit).toBe(512);
    const none = { retention: 'metadata_only', maxRetries: 1, maxConcurrentCalls: 3, profiles: {}, redaction: { selectors: [], patterns: [] } } as Parameters<typeof withPlanDefaults>[0];
    expect(withPlanDefaults(none, 'free').linker?.model).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(resolveProfile(none, 'intent_link', '@cf/google/gemma-4-26b-a4b-it', null)).toMatchObject({
      callSite: 'intent_link',
      maxOutputTokens: 512,
      effort: 'none',
      temperature: 1,
      topP: 0.95,
      topK: 64,
    });
    expect(resolveProfile({ ...none, profiles: { intent_link: { maxOutputTokens: 256 } } }, 'intent_link', '@cf/google/gemma-4-26b-a4b-it', null).maxOutputTokens).toBe(256);
  });

  const noModels = { retention: 'metadata_only', maxRetries: 1, maxConcurrentCalls: 3, profiles: {}, redaction: { selectors: [], patterns: [] } } as Parameters<typeof withPlanDefaults>[0];
  const ownReasoning = {
    ...noModels,
    reasoning: { provider: 'deepseek', model: 'deepseek-v4-pro', maxOutputTokens: 4000, fallback: { provider: 'deepseek', model: 'deepseek-flash' } },
  } as Parameters<typeof withPlanDefaults>[0];

  it('[CLASS-020, MODEL-011] with a plan the linker is the plan default, also when the repository configured its own reasoning model; that reasoning model is its fallback', () => {
    for (const plan of ['free', 'paid'] as const) {
      const resolved = withPlanDefaults(ownReasoning, plan);
      expect(resolved.linker).toEqual({ provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it', fallback: { provider: 'deepseek', model: 'deepseek-v4-pro' } });
      // The repository's own models stay as configured; no other plan default is mixed in.
      expect(resolved.reasoning).toEqual(ownReasoning.reasoning);
      expect(resolved.visual).toBeUndefined();
      expect(resolved.judge).toBeUndefined();
      // Without its own reasoning model, the plan's reasoning model is the linker's fallback.
      expect(linkerFor({ visual: { provider: 'deepseek', model: 'x' } } as never, plan)).toEqual({
        ...PLAN_DEFAULTS[plan].linker,
        fallback: { provider: 'workers-ai', model: PLAN_DEFAULTS[plan].reasoning.model },
      });
    }
  });

  it('[CLASS-020] without a plan (a local review) the linker is the reasoning model, with its fallback and its own output limit', () => {
    const resolved = withPlanDefaults(ownReasoning, null);
    expect(resolved.linker).toEqual({ provider: 'deepseek', model: 'deepseek-v4-pro', fallback: { provider: 'deepseek', model: 'deepseek-flash' } });
    expect(resolved.reasoning).toEqual(ownReasoning.reasoning);
    // The reasoning role's output limit is not the linker's: an intent_link call keeps its small limit.
    expect(resolveProfile(resolved, 'intent_link', resolved.linker!.model, resolved.linker).maxOutputTokens).toBe(MEASURED_OUTPUT_TOKENS.intent_link.limit);
    // No reasoning model and no plan: no linker, and the configuration is returned as it was.
    expect(withPlanDefaults(noModels, null)).toBe(noModels);
  });

  it('[CLASS-020] an explicitly configured linker wins over the plan default and the reasoning model', () => {
    const linker = { provider: 'deepseek' as const, model: 'deepseek-flash' };
    const own = { ...ownReasoning, linker } as Parameters<typeof withPlanDefaults>[0];
    for (const plan of ['free', 'paid', null] as const) expect(withPlanDefaults(own, plan).linker).toEqual(linker);
    expect(withPlanDefaults({ ...noModels, linker } as Parameters<typeof withPlanDefaults>[0], 'paid').linker).toEqual(linker);
  });
});
