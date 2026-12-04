/**
 * The replay evaluation (VERIFY-011) and the model bake-off (VERIFY-015).
 *
 * The replay set (replay/<version>/*.json) holds what the engine really sent and received on the golden
 * variants (see capture-replay.ts). A run puts every captured classification request to a provider (the
 * recorded replies, or a live model), passes the replies through the gate exactly as the engine does, and
 * computes deterministic metrics after the gate. Thresholds are stored next to the dataset.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { proposeClassifications, type TaskContext } from '@yomorai/ai';
import { decide, gateFixesOutcome, quoteInPullRequest, type ModelProvider, type ModelRequest, type ModelResponse } from '@yomorai/core';
import { IntentModelOutput, IntentRecord, Observation, severityAtLeast, type CallProfileRecord, type ClassificationProposal, type Classification, type PullRequestInfo } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import type { CapturedVariant } from './capture-replay.ts';

export const REPLAY_DIR = fileURLToPath(new URL('./replay/v1/', import.meta.url));

export interface Thresholds {
  version: string;
  regressionRecall: number;
  citationValidity: number;
  firstTrySchemaValidity: number;
  inventedEvidenceRate: number;
  refusalRate: number;
  /** Metrics of the last release; a run below them fails as well. */
  lastRelease: { regressionRecall: number } | null;
}

export const loadReplaySet = (dir = REPLAY_DIR): CapturedVariant[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !['thresholds.json', 'candidates.json'].includes(f))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as CapturedVariant);
export const loadThresholds = (dir = REPLAY_DIR): Thresholds => JSON.parse(readFileSync(join(dir, 'thresholds.json'), 'utf8')) as Thresholds;

const textOf = (r: ModelRequest) =>
  r.messages
    .flatMap((m) => m.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');
/** Requests compared without the random boundary of their data blocks. */
const key = (system: string, text: string) => (system + '\n\u0000\n' + text).replace(/boundary="[0-9a-f]+"/g, 'boundary=""');

/** A provider answering each captured request with the reply recorded for it. */
export function recordedReplies(set: CapturedVariant[]): ModelProvider {
  const replies = new Map<string, string>();
  for (const v of set) for (const c of v.calls) replies.set(key(c.system, c.text.join('\n')), c.reply);
  return {
    provider: 'scripted',
    model: 'recorded-replies',
    async complete(request): Promise<ModelResponse> {
      const reply = replies.get(key(request.system, textOf(request)));
      if (reply === undefined) throw new Error('no recorded reply for this request: the projection changed since the capture');
      return { text: reply, model: 'recorded-replies', usage: { inputTokens: Math.ceil(textOf(request).length / 4), outputTokens: Math.ceil(reply.length / 4) }, finishReason: 'stop' };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
}

export interface ReplayMetrics {
  /** Per class, after the gate, over observations with an expected label. */
  perClass: Record<string, { precision: number | null; recall: number | null; support: number }>;
  /** Expected regressions and unintended changes at or above failOn (high) that are reported at or above it. */
  regressionRecall: number | null;
  /** Expected intended changes the gate accepted as intended. */
  intentCoverage: number | null;
  /** Intent items whose quote is in the pull request and that are scoped. */
  intentGrounding: number | null;
  citationValidity: number | null;
  inventedEvidenceRate: number | null;
  firstTrySchemaValidity: number | null;
  refusalRate: number | null;
  calls: number;
  latencyMs: { p50: number; p95: number };
  usage: { inputTokens: number; outputTokens: number };
}

type ExpectedFinding = CapturedVariant['expected']['findings'][number];

/**
 * The expected entry that labels an observation. An entry with `summaryIncludes` labels only observations whose
 * summary contains that text, and comes before the entries without one: two differences of the same kind on the
 * same route (the footer's intended shift and the order summary's undescribed one) need different labels.
 */
export function expectedFor(findings: readonly ExpectedFinding[], o: Pick<Observation, 'category' | 'route' | 'kind' | 'summary'>): ExpectedFinding | null {
  const matches = (e: ExpectedFinding) => e.category === o.category && e.route === o.route && (e.kinds ?? [e.kind]).includes(o.kind);
  return findings.find((e) => e.summaryIncludes !== undefined && matches(e) && o.summary.includes(e.summaryIncludes)) ?? findings.find((e) => e.summaryIncludes === undefined && matches(e)) ?? null;
}

/**
 * Expected entries no observation of their variant takes as its label: a renamed summary or a recapture that no
 * longer shows the difference would otherwise drop an entry from the metrics without a word. Empty when every
 * entry labels at least one observation.
 */
export function unmatchedExpected(set: readonly CapturedVariant[]): string[] {
  const out: string[] = [];
  for (const v of set) {
    const observations = v.observations.map((o) => Observation.parse(o));
    for (const e of v.expected.findings) if (!observations.some((o) => expectedFor(v.expected.findings, o) === e)) out.push(`${v.variant}: ${JSON.stringify(e)}`);
  }
  return out;
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
const percentile = (values: number[], p: number) => (values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil((p / 100) * values.length) - 1)]! : 0);

/** Run the replay set through a provider and the gate. */
export async function runReplay(set: CapturedVariant[], provider: ModelProvider, profile?: CallProfileRecord): Promise<ReplayMetrics> {
  const labelled: { expected: Classification; got: Classification; severityHigh: boolean; hintHigh: boolean }[] = [];
  let proposals = 0,
    invented = 0,
    calls = 0,
    firstTryValid = 0,
    refused = 0;
  let intentItems = 0,
    grounded = 0;
  const latencies: number[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  for (const v of set) {
    const intent = IntentRecord.parse(v.intent);
    const pr = v.pr as PullRequestInfo;
    const observations = v.observations.map((o) => Observation.parse(o));
    const evidenceIds = new Set(v.evidenceIds);
    const ask = observations.filter((o) => !gateFixesOutcome({ observation: o, intent, baseline: v.baseline as 'matches_base' }));
    const proposalsById = new Map<string, ClassificationProposal>();
    // As the engine does: performance observations are classified in their own call (PERF-006).
    for (const group of [ask.filter((o) => o.category !== 'performance'), ask.filter((o) => o.category === 'performance')]) {
      if (!group.length) continue;
      const ctx: TaskContext = { provider, redactor: createRedactor([]), maxRetries: 1, retention: 'metadata_only', maxOutputTokens: 2000, ...(profile ? { profile } : {}) };
      const t0 = Date.now();
      const r = await proposeClassifications(ctx, { observations: group, intent });
      latencies.push(Date.now() - t0);
      for (const io of r.io) {
        calls++;
        if (io.calls[0]?.status === 'ok') firstTryValid++;
        if (io.outcome === 'model_refused') refused++;
        usage.inputTokens += io.usage.inputTokens;
        usage.outputTokens += io.usage.outputTokens;
      }
      for (const p of r.proposals) proposalsById.set(p.observationId, p);
    }
    // The intent reply as recorded, checked for grounding the way the gate checks it.
    for (const c of v.calls.filter((x) => x.task === 'intent')) {
      try {
        const out = IntentModelOutput.parse(JSON.parse(c.reply));
        for (const item of out.items) {
          intentItems++;
          if ((item.routes.length > 0 || item.categories.length > 0) && quoteInPullRequest(item.quote, pr)) grounded++;
        }
      } catch {
        // An unparseable intent reply counts as no items.
      }
    }
    for (const o of observations) {
      const proposal = proposalsById.get(o.id) ?? null;
      const d = decide({
        observation: o,
        proposal,
        intent,
        evidenceIds,
        observationIds: new Set(observations.map((x) => x.id)),
        baseline: v.baseline as 'matches_base',
        thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
        pullRequest: pr,
      });
      if (proposal) {
        proposals++;
        if (d.rules.includes('unsupported_explanation')) invented++;
      }
      const exp = expectedFor(v.expected.findings, o);
      if (exp)
        labelled.push({ expected: exp.classification as Classification, got: d.classification, severityHigh: severityAtLeast(d.severity, 'high'), hintHigh: severityAtLeast(o.severityHint, 'high') });
    }
  }
  const classes = [...new Set(labelled.flatMap((l) => [l.expected, l.got]))].sort();
  const perClass: ReplayMetrics['perClass'] = {};
  for (const c of classes) {
    const tp = labelled.filter((l) => l.expected === c && l.got === c).length;
    perClass[c] = {
      precision: ratio(tp, labelled.filter((l) => l.got === c).length),
      recall: ratio(tp, labelled.filter((l) => l.expected === c).length),
      support: labelled.filter((l) => l.expected === c).length,
    };
  }
  // Regressions whose recorded severity is at or above failOn (high) must be reported at or above it.
  const regressions = labelled.filter((l) => (l.expected === 'confirmed_regression' || l.expected === 'unintended_change') && l.hintHigh);
  const intended = labelled.filter((l) => l.expected === 'intended_change');
  return {
    perClass,
    regressionRecall: ratio(regressions.filter((l) => (l.got === 'confirmed_regression' || l.got === 'unintended_change') && l.severityHigh).length, regressions.length),
    intentCoverage: ratio(intended.filter((l) => l.got === 'intended_change').length, intended.length),
    intentGrounding: ratio(grounded, intentItems),
    citationValidity: ratio(proposals - invented, proposals),
    inventedEvidenceRate: ratio(invented, proposals),
    firstTrySchemaValidity: ratio(firstTryValid, calls),
    refusalRate: ratio(refused, calls),
    calls,
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    usage,
  };
}

/** Which thresholds a run misses; empty means it passes. */
export function thresholdFailures(m: ReplayMetrics, t: Thresholds): string[] {
  const out: string[] = [];
  const below = (name: string, v: number | null, min: number) => v !== null && v < min && out.push(name + ' ' + v.toFixed(3) + ' < ' + min);
  const above = (name: string, v: number | null, max: number) => v !== null && v > max && out.push(name + ' ' + v.toFixed(3) + ' > ' + max);
  below('regressionRecall', m.regressionRecall, t.regressionRecall);
  if (t.lastRelease) below('regressionRecall (last release)', m.regressionRecall, t.lastRelease.regressionRecall);
  below('citationValidity', m.citationValidity, t.citationValidity);
  below('firstTrySchemaValidity', m.firstTrySchemaValidity, t.firstTrySchemaValidity);
  above('inventedEvidenceRate', m.inventedEvidenceRate, t.inventedEvidenceRate);
  above('refusalRate', m.refusalRate, t.refusalRate);
  return out;
}
