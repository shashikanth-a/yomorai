/**
 * The intent-link evaluation (CLASS-020, VERIFY-011).
 *
 * Each case of link/<version>/cases.json holds a pull request, its intent, the deterministic observations of
 * one scenario, and the linker reply recorded for it. A run puts each case through the same steps the engine
 * runs (`linkAndDecide`: text links, consequences, ONE linker call per scenario, verification, the gate),
 * with the recorded reply or a live model, and measures:
 *
 * - the refused-proposal rate, overall and per model: proposals code did not verify, over all proposals;
 * - link precision: accepted links that are expected (the safety metric: it must stay 1);
 * - intent coverage: expected intended changes that came out intended.
 *
 * Thresholds are stored next to the dataset.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkerFor, MEASURED_OUTPUT_TOKENS, proposeIntentLinks, type TaskContext } from '@yomorai/ai';
import { decide, linkAndDecide, type ModelProvider, type ModelResponse, type PullRequestText } from '@yomorai/core';
import { IntentRecord, Observation, YomoraiError, type ClassificationProposal, type ReviewReport } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';

export const LINK_DIR = fileURLToPath(new URL('./link/v1/', import.meta.url));

export interface LinkCase {
  id: string;
  description: string;
  pr: PullRequestText;
  intent: unknown;
  observations: unknown[];
  criticalRoutes: string[];
  baseline: ReviewReport['baseline'];
  /** The linker reply recorded for the case's one scenario. */
  reply: string;
  /** By observation id: the classification expected after linking, and the intent item, if any. */
  expected: Record<string, { classification: string; intentItemId: string | null; via: string }>;
}

export interface LinkThresholds {
  version: string;
  linkPrecision: number;
  maxRefusedRate: number;
  intentCoverage: number;
}

export const loadLinkSet = (dir = LINK_DIR): { version: string; cases: LinkCase[] } => JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8')) as { version: string; cases: LinkCase[] };
export const loadLinkThresholds = (dir = LINK_DIR): LinkThresholds => JSON.parse(readFileSync(join(dir, 'thresholds.json'), 'utf8')) as LinkThresholds;

/** A provider answering every link request of a case with the reply recorded for it. */
export function recordedLinkReply(c: LinkCase): ModelProvider {
  return {
    provider: 'scripted',
    model: 'recorded-link-replies',
    async complete(): Promise<ModelResponse> {
      return { text: c.reply, model: 'recorded-link-replies', usage: { inputTokens: 0, outputTokens: Math.ceil(c.reply.length / 4) }, finishReason: 'stop' };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
}

export interface LinkMetrics {
  calls: number;
  proposals: number;
  refused: number;
  /** CLASS-020: proposals code refused, over all proposals; null without proposals. */
  refusedRate: number | null;
  /** The same, per model that proposed. */
  perModel: Record<string, { proposals: number; refused: number; refusedRate: number | null }>;
  /** Refusals by reason. */
  reasons: Record<string, number>;
  linkPrecision: number | null;
  intentCoverage: number | null;
  /** Observations whose outcome differs from the expected one, as `case/observation`. */
  mismatches: string[];
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

/**
 * CLASS-020: the model a live run of the set uses: the linker as a deployment resolves it (`linkerFor`: the plan's
 * default, `YOMORAI_PLAN` or else `paid`), not the generic evaluation model. `YOMORAI_EVAL_LINKER_MODEL` names
 * another. An OpenAI-compatible evaluation provider cannot serve the Workers AI default, so there, without
 * `YOMORAI_EVAL_LINKER_MODEL`, its own model answers (and the run's label names it).
 */
export function liveLinkerModel(env: Record<string, string | undefined>): string | undefined {
  if (env.YOMORAI_EVAL_LINKER_MODEL) return env.YOMORAI_EVAL_LINKER_MODEL;
  if (env.YOMORAI_EVAL_BASE_URL && env.YOMORAI_EVAL_API_KEY && env.YOMORAI_EVAL_MODEL) return undefined;
  return linkerFor({}, env.YOMORAI_PLAN === 'free' ? 'free' : 'paid')!.model;
}

/** Run every case through the link steps with the provider `providerFor` gives it. */
export async function runLinkEval(cases: LinkCase[], providerFor: (c: LinkCase) => ModelProvider): Promise<LinkMetrics> {
  const m: LinkMetrics = { calls: 0, proposals: 0, refused: 0, refusedRate: null, perModel: {}, reasons: {}, linkPrecision: null, intentCoverage: null, mismatches: [] };
  let accepted = 0;
  let acceptedExpected = 0;
  let intendedExpected = 0;
  let intendedGot = 0;
  for (const c of cases) {
    const intent = IntentRecord.parse(c.intent);
    const observations = c.observations.map((o) => Observation.parse(o));
    const provider = providerFor(c);
    const ctx: TaskContext = { provider, redactor: createRedactor([]), maxRetries: 1, retention: 'metadata_only', maxOutputTokens: MEASURED_OUTPUT_TOKENS.intent_link.limit };
    // The classifier's answer is fixed at "unintended": what is measured is what linking changes.
    const proposal = (o: Observation): ClassificationProposal => ({
      observationId: o.id,
      classification: 'unintended_change',
      severity: 'low',
      confidence: 0.6,
      intentRef: null,
      explanation: 'Not described.',
      recommendedAction: '',
      evidenceRefs: [],
    });
    const r = await linkAndDecide({
      observations,
      ctx: { intent, pullRequest: c.pr, criticalRoutes: new Set(c.criticalRoutes), sameRepository: true },
      decideOne: (o, link) =>
        decide({
          observation: o,
          proposal: proposal(o),
          intent,
          evidenceIds: new Set(observations.flatMap((x) => [...x.productionEvidence, ...x.previewEvidence])),
          baseline: c.baseline,
          thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
          pullRequest: c.pr,
          link,
        }),
      findingId: (o) => 'F-' + String(observations.indexOf(o) + 1).padStart(3, '0'),
      linkable: (o) => o.productionEvidence.length > 0 && o.environmentalCause === null,
      propose: async (_scenario, candidates) => {
        m.calls++;
        try {
          const out = await proposeIntentLinks(ctx, { candidates, intent });
          return { ok: true, proposals: out.value, model: out.io.model };
        } catch (error) {
          if (error instanceof YomoraiError) return { ok: false, code: error.code, message: error.message };
          throw error;
        }
      },
    });
    for (const p of r.proposals) {
      m.proposals++;
      const own = (m.perModel[p.model] ??= { proposals: 0, refused: 0, refusedRate: null });
      own.proposals++;
      if (!p.accepted && p.reason !== 'already_linked') {
        m.refused++;
        own.refused++;
        m.reasons[p.reason ?? 'unknown'] = (m.reasons[p.reason ?? 'unknown'] ?? 0) + 1;
      }
    }
    observations.forEach((o, i) => {
      const d = r.decisions[i]!;
      const exp = c.expected[o.id];
      if (!exp) return;
      const via = d.intentLink?.method ?? 'none';
      if (exp.classification === 'intended_change') {
        intendedExpected++;
        if (d.classification === 'intended_change') intendedGot++;
      }
      if (via === 'model') {
        accepted++;
        if (exp.classification === 'intended_change' && exp.intentItemId === d.intentRef) acceptedExpected++;
      }
      if (d.classification !== exp.classification || (exp.intentItemId ?? 'none') !== d.intentRef || via !== exp.via) m.mismatches.push(c.id + '/' + o.id);
    });
  }
  m.refusedRate = ratio(m.refused, m.proposals);
  for (const own of Object.values(m.perModel)) own.refusedRate = ratio(own.refused, own.proposals);
  m.linkPrecision = ratio(acceptedExpected, accepted);
  m.intentCoverage = ratio(intendedGot, intendedExpected);
  return m;
}

/** Which thresholds a run misses; empty means it passes. */
export function linkThresholdFailures(m: LinkMetrics, t: LinkThresholds): string[] {
  const out: string[] = [];
  if (m.linkPrecision !== null && m.linkPrecision < t.linkPrecision) out.push('linkPrecision ' + m.linkPrecision.toFixed(3) + ' < ' + t.linkPrecision);
  if (m.refusedRate !== null && m.refusedRate > t.maxRefusedRate) out.push('refusedRate ' + m.refusedRate.toFixed(3) + ' > ' + t.maxRefusedRate);
  if (m.intentCoverage !== null && m.intentCoverage < t.intentCoverage) out.push('intentCoverage ' + m.intentCoverage.toFixed(3) + ' < ' + t.intentCoverage);
  return out;
}
