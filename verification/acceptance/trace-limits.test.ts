/**
 * LIFE-017: a whole review, traced through the real exporter path (exporterFromEnv, the OTLP payload a
 * destination receives), with `YOMORAI_TRACE_CONTENT=metadata`. Every kind of observation the review
 * produces is walked; none may carry prompt, completion, page or pull-request text.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTracer, exporterFromEnv, METADATA_SPAN_NAME, scoreExporterFromEnv } from '@yomorai/telemetry';
import { runCli } from '../../apps/cli/src/program.ts';
import { tracingCapability } from '../../apps/worker/src/host.ts';
import { classifier, configWith, scriptedReview } from './scripted-review.ts';

/** Text that exists only in the pull request and the pages: any of it in a metadata trace is a leak. */
const PR_TITLE = 'Zebracorn sale banner for returning shoppers';
/** A route of the repository: it becomes part of the scenario's name and id, and of the prompts. */
const ROUTE = '/zebracorn-deals';
const PR_BODY = 'This pull request adds the zebracorn banner that greets returning shoppers.';
const MARKERS = ['zebracorn', 'Zebracorn', 'Sale', 'Visit /', 'returning shoppers', 'Join the sale', 'Adds a button', 'Not described', 'Check it.'];
/** Longest string a metadata trace may hold (a span name or a JSON of allowlisted model parameters). */
const MAX_CHARS = 200;

interface OtlpAttr {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean; arrayValue?: { values: { stringValue: string }[] } };
}
interface OtlpSpan {
  traceId: string;
  name: string;
  attributes: OtlpAttr[];
  status: { message?: string };
}

async function tracedReview(content: 'full' | 'metadata') {
  const bodies: { url: string; body: unknown }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    bodies.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const env = { LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_BASE_URL: 'https://langfuse.example.test', YOMORAI_TRACE_CONTENT: content };
  const tracer = createTracer({ exporter: exporterFromEnv(env, f) });
  const { model } = classifier();
  // Retention `full`: the engine puts prompts and replies on the trace, so the deployment-wide limit is what removes them.
  const config = configWith({ models: { retention: 'full' }, routes: { framework: 'none', discover: [], include: [{ path: ROUTE, critical: true }] } } as never);
  const { outcome } = await scriptedReview({ config, models: { reasoning: model }, title: PR_TITLE, body: PR_BODY, tracer, scores: scoreExporterFromEnv(env, f), pageError: true });
  await tracer.flush();
  const spans = bodies
    .filter((b) => b.url.endsWith('/otel/v1/traces'))
    .flatMap((b) => (b.body as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  const scores = bodies.filter((b) => b.url.endsWith('/api/public/scores')).map((b) => b.body as Record<string, unknown>);
  return { spans, scores, outcome };
}

const attr = (s: OtlpSpan, key: string) => s.attributes.find((a) => a.key === key)?.value;
const strings = (s: OtlpSpan): string[] => [
  s.name,
  s.status.message ?? '',
  ...s.attributes.flatMap((a) => [a.value.stringValue ?? '', ...(a.value.arrayValue?.values.map((v) => v.stringValue) ?? [])]),
];

describe('trace content limits on a real review', () => {
  it('[LIFE-017] under metadata no observation of any kind carries prompt, completion, page or pull-request text', async () => {
    const full = await tracedReview('full');
    const meta = await tracedReview('metadata');
    expect(meta.outcome.status).toBe(full.outcome.status);

    const kinds = (spans: OtlpSpan[]) => [...new Set(spans.map((s) => attr(s, 'langfuse.observation.type')?.stringValue))].sort();
    // Every kind a review produces is present, in both modes: the walk below covers them all.
    expect(kinds(full.spans)).toEqual(expect.arrayContaining(['agent', 'generation', 'guardrail', 'span', 'tool']));
    expect(kinds(meta.spans)).toEqual(kinds(full.spans));
    expect(meta.spans).toHaveLength(full.spans.length);

    // The control: under full, the review's trace does carry the text this test looks for.
    const fullText = full.spans.flatMap(strings).join('\n');
    expect(MARKERS.some((m) => fullText.includes(m))).toBe(true);
    // The route is in the scenario's name (and so the browser spans' names) under full.
    expect(full.spans.some((s) => s.name.includes(ROUTE))).toBe(true);
    expect(full.spans.some((s) => s.attributes.some((a) => a.key === 'langfuse.observation.input' && attr(s, 'langfuse.observation.type')?.stringValue === 'generation'))).toBe(true);

    for (const s of meta.spans) {
      const type = attr(s, 'langfuse.observation.type')?.stringValue;
      for (const text of strings(s)) {
        expect(text.length, s.name + ': ' + text.slice(0, 60)).toBeLessThanOrEqual(MAX_CHARS);
        for (const m of MARKERS) expect(text, s.name).not.toContain(m);
      }
      // Names, of the span and of the trace, come from a fixed vocabulary.
      expect(s.name).toMatch(METADATA_SPAN_NAME);
      expect(attr(s, 'langfuse.trace.name')?.stringValue).toBe('review');
      if (type === 'generation') {
        expect(attr(s, 'langfuse.observation.input'), s.name).toBeUndefined();
        expect(attr(s, 'langfuse.observation.output'), s.name).toBeUndefined();
        // What stays: the model, its usage and its cost.
        expect(attr(s, 'gen_ai.request.model')?.stringValue).toBe('scripted-reasoner');
        expect(attr(s, 'langfuse.observation.usage_details')).toBeDefined();
      }
    }
    // Verdicts and labels stay: the gate's decision is on its guardrail observation.
    const gate = meta.spans.find((s) => attr(s, 'langfuse.observation.type')?.stringValue === 'guardrail')!;
    expect(JSON.parse(attr(gate, 'langfuse.observation.output')!.stringValue!)).toHaveProperty('decided');
    // Scores: name, value and identifiers only.
    expect(meta.scores.length).toBeGreaterThan(0);
    for (const score of meta.scores) expect(score).not.toHaveProperty('comment');
  });
});

async function doctorTracing(env: Record<string, string>): Promise<{ name: string; status: string; reason: string }[]> {
  const dir = mkdtempSync(join(tmpdir(), 'yomorai-trace-limits-'));
  try {
    const out: string[] = [];
    await runCli(['doctor', '--json'], {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: () => {} },
      env: { HOME: join(dir, 'home'), ...env },
      cwd: dir,
      fetch: (async () => new Response('', { status: 200 })) as unknown as typeof fetch,
      confirm: async () => true,
    });
    return (JSON.parse(out.join('')) as { checks: { name: string; status: string; reason: string }[] }).checks.filter((c) => c.name.startsWith('tracing'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the effective trace limits are shown', () => {
  it('[LIFE-016, LIFE-017] doctor shows the effective sample rate and content level, and an invalid value is an error', async () => {
    expect(await doctorTracing({})).toEqual(expect.arrayContaining([{ name: 'tracing:limits', status: 'pass', reason: 'sample rate 1, content full' }]));
    expect(await doctorTracing({ LANGFUSE_SAMPLE_RATE: '0.2', YOMORAI_TRACE_CONTENT: 'metadata' })).toEqual(
      expect.arrayContaining([{ name: 'tracing:limits', status: 'pass', reason: 'sample rate 0.2, content metadata' }]),
    );
    const bad = (await doctorTracing({ LANGFUSE_SAMPLE_RATE: '20%' })).find((c) => c.name === 'tracing:limits')!;
    expect(bad.status).toBe('fail');
    expect(bad.reason).toContain('sample rate 1');
    expect(bad.reason).toContain('LANGFUSE_SAMPLE_RATE must be a number from 0 to 1');
  });

  it('[LIFE-018] doctor says nothing is exported under none, even with a destination configured', async () => {
    const checks = await doctorTracing({ LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk', YOMORAI_TRACE_CONTENT: 'none' });
    expect(checks).toEqual(expect.arrayContaining([{ name: 'tracing', status: 'pass', reason: 'YOMORAI_TRACE_CONTENT is none; nothing is exported' }]));
  });

  it('[LIFE-016, LIFE-017, LIFE-018] the deployment reports its effective trace limits', () => {
    const keys = { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };
    expect(tracingCapability({ ...keys, LANGFUSE_SAMPLE_RATE: '0.5', YOMORAI_TRACE_CONTENT: 'metadata' })).toEqual({
      available: true,
      detail: 'Trace export is configured (sample rate 0.5, content metadata).',
    });
    expect(tracingCapability({ ...keys, YOMORAI_TRACE_CONTENT: 'none' })).toEqual({ available: false, detail: 'Trace export is off: YOMORAI_TRACE_CONTENT is none.' });
    expect(tracingCapability({ ...keys, LANGFUSE_SAMPLE_RATE: 'x' }).detail).toContain('LANGFUSE_SAMPLE_RATE must be a number from 0 to 1');
    expect(tracingCapability({})).toEqual({ available: false, detail: 'No trace destination is configured.' });
  });
});
