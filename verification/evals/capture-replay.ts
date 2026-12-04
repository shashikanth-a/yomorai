/**
 * Builds the replay set (VERIFY-011) from real captures: every golden variant of the sample application is
 * reviewed end to end in Chromium, and every model request the engine actually sends is recorded together
 * with the reply it received, the review's observations, intent, evidence ids, pull request and the
 * variant's expected outcomes. The replies are the recorded fixture replies of the golden variants
 * (fixtures/variants/<name>/model.json); live replies are added to a new dataset version when a live run
 * captures them.
 *
 *   node_modules/.bin/tsx verification/evals/capture-replay.ts [--out verification/evals/replay/v1]
 *
 * It also prints the output tokens per call site (MODEL-014): the 95th percentile and 1.5 times it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelProvider, ModelRequest, ModelResponse } from '@yomorai/core';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { fixtureModel } from '../e2e/fixture-model.ts';
import { reviewVariant } from '../e2e/review.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

export interface CapturedCall {
  task: 'intent' | 'classify' | 'visual';
  system: string;
  /** Text parts of the user turn, in order; images are counted, not stored. */
  text: string[];
  images: number;
  reply: string;
  /** Output tokens as the provider reported them (the fixture provider estimates 4 characters per token). */
  outputTokens: number;
}

export interface CapturedVariant {
  variant: string;
  capturedAt: string;
  pr: unknown;
  intent: unknown;
  observations: unknown[];
  evidenceIds: string[];
  baseline: string;
  expected: { findings: { category: string; kinds?: string[]; kind?: string; route: string; classification: string; summaryIncludes?: string }[] };
  calls: CapturedCall[];
}

function capturing(inner: ModelProvider, calls: CapturedCall[]): ModelProvider {
  return {
    provider: inner.provider,
    model: inner.model,
    probe: () => inner.probe(),
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const res = await inner.complete(request);
      const task = request.system.includes('state what this pull request intends') ? 'intent' : request.system.includes('describe what is visibly different') ? 'visual' : 'classify';
      const parts = request.messages.flatMap((m) => m.content);
      calls.push({
        task,
        system: request.system,
        text: parts.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text),
        images: parts.filter((c) => c.type === 'image').length,
        reply: res.text,
        outputTokens: res.usage.outputTokens,
      });
      return res;
    },
  };
}

export const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};

async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out');
  const out = outIndex > 0 ? process.argv[outIndex + 1]! : join(root, 'verification/evals/replay/v1');
  mkdirSync(out, { recursive: true });
  const variants = JSON.parse(readFileSync(join(root, 'fixtures/variants/manifest.json'), 'utf8')) as { variants: { name: string }[] };
  const browser = localChromiumProvider();
  const tokens: Record<string, number[]> = {};
  try {
    for (const { name } of variants.variants) {
      const expected = JSON.parse(readFileSync(join(root, 'fixtures/variants', name, 'expected.json'), 'utf8')) as CapturedVariant['expected'] & { routes?: string[] | null };
      const calls: CapturedCall[] = [];
      const r = await reviewVariant(name, { browser, models: { reasoning: capturing(fixtureModel(name), calls) }, ...(expected.routes ? { only: { routes: expected.routes } } : {}) });
      try {
        if (r.outcome.status !== 'succeeded' || !r.outcome.report) throw new Error(name + ': ' + r.outcome.status + ' ' + (r.outcome.reason ?? ''));
        const report = r.outcome.report;
        const evidenceIds = (await r.engine.store.listEvidence(r.outcome.reviewId)).map((e) => e.id);
        const captured: CapturedVariant = {
          variant: name,
          capturedAt: new Date().toISOString(),
          pr: r.pr,
          intent: report.intent,
          observations: report.findings.map((f) => f.observation),
          evidenceIds,
          baseline: report.baseline,
          expected: { findings: expected.findings },
          calls,
        };
        writeFileSync(join(out, name + '.json'), JSON.stringify(captured, null, 1) + '\n');
        for (const c of calls) (tokens[c.task] ??= []).push(c.outputTokens);
        process.stdout.write(name + ': ' + calls.length + ' call(s), ' + report.findings.length + ' finding(s)' + '\n');
      } finally {
        await r.close();
      }
    }
  } finally {
    await browser.close();
  }
  process.stdout.write('\noutput tokens per call site (fixture replies):' + '\n');
  for (const [task, values] of Object.entries(tokens)) {
    const p95 = percentile(values, 95);
    process.stdout.write('  ' + task + ': n=' + values.length + ' p95=' + p95 + ' 1.5×p95=' + Math.ceil(1.5 * p95) + '\n');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
