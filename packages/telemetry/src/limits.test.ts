import { describe, expect, it } from 'vitest';
import {
  createTracer,
  exporterFromEnv,
  limitScoreExporter,
  limitSpanExporter,
  memoryExporter,
  METADATA_FIELDS,
  METADATA_SPAN_NAME,
  metadataOnly,
  newTraceId,
  scoreExporterFromEnv,
  traceLimitsFromEnv,
  traceSampled,
  type ScoreRecord,
  type SpanRecord,
} from './index.ts';

const LANGFUSE = { LANGFUSE_PUBLIC_KEY: 'pk-x', LANGFUSE_SECRET_KEY: 'sk-y', LANGFUSE_BASE_URL: 'https://lf.example.test' };
const OTLP = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.example.test/v1/traces' };

/** A fetch that records each request body and answers 200. */
function recordingFetch() {
  const calls: { url: string; body: unknown }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

/** Trace ids found in the OTLP bodies and score bodies a recording fetch saw. */
function traceIdsSent(calls: { url: string; body: unknown }[]) {
  const spans = new Map<string, number>();
  const scores = new Map<string, number>();
  for (const c of calls) {
    if (c.url.endsWith('/api/public/scores')) {
      const id = (c.body as ScoreRecord).traceId;
      scores.set(id, (scores.get(id) ?? 0) + 1);
      continue;
    }
    const body = c.body as { resourceSpans: { scopeSpans: { spans: { traceId: string }[] }[] }[] };
    for (const s of body.resourceSpans[0]!.scopeSpans[0]!.spans) spans.set(s.traceId, (spans.get(s.traceId) ?? 0) + 1);
  }
  return { spans, scores };
}

describe('trace sampling', () => {
  it('[LIFE-016] LANGFUSE_SAMPLE_RATE is a number from 0 to 1, default 1; an invalid value falls back to 1 and is reported', () => {
    expect(traceLimitsFromEnv({})).toEqual({ sampleRate: 1, content: 'full', problems: [] });
    expect(traceLimitsFromEnv({ LANGFUSE_SAMPLE_RATE: '0.25' }).sampleRate).toBe(0.25);
    expect(traceLimitsFromEnv({ LANGFUSE_SAMPLE_RATE: '0' }).sampleRate).toBe(0);
    expect(traceLimitsFromEnv({ LANGFUSE_SAMPLE_RATE: '1' }).sampleRate).toBe(1);
    expect(traceLimitsFromEnv({ LANGFUSE_SAMPLE_RATE: '.5' }).sampleRate).toBe(0.5);
    for (const bad of ['1.5', '-0.1', 'half', '0x1', 'NaN', 'Infinity', '50%']) {
      const l = traceLimitsFromEnv({ LANGFUSE_SAMPLE_RATE: bad });
      expect(l.sampleRate, bad).toBe(1);
      expect(l.problems.join(' '), bad).toContain('LANGFUSE_SAMPLE_RATE');
    }
  });

  it('[LIFE-016] the decision is a function of the trace id alone, and about the configured share of reviews is kept', () => {
    const ids = Array.from({ length: 2000 }, () => newTraceId());
    for (const id of ids.slice(0, 50)) expect(traceSampled(id, 0.3)).toBe(traceSampled(id, 0.3));
    expect(ids.every((id) => traceSampled(id, 1))).toBe(true);
    expect(ids.some((id) => traceSampled(id, 0))).toBe(false);
    const kept = ids.filter((id) => traceSampled(id, 0.3)).length / ids.length;
    expect(kept).toBeGreaterThan(0.25);
    expect(kept).toBeLessThan(0.35);
    // A review kept at a lower rate is kept at every higher one.
    expect(ids.filter((id) => traceSampled(id, 0.1)).every((id) => traceSampled(id, 0.3))).toBe(true);
  });

  it('[LIFE-016] every span and score of one review is sent or dropped together, across separate invocations', async () => {
    const env = { ...LANGFUSE, LANGFUSE_SAMPLE_RATE: '0.5' };
    const { f, calls } = recordingFetch();
    const reviews = Array.from({ length: 120 }, () => newTraceId());
    // Two invocations (durable steps) each build their own exporter from the same settings.
    for (const step of ['discover', 'classify']) {
      const tracer = createTracer({ exporter: exporterFromEnv(env, f) });
      for (const traceId of reviews) {
        const root = tracer.continueTrace({ traceId, parentSpanId: 'a'.repeat(16), trace: { name: 'review' } });
        const stage = root.child('stage:' + step);
        stage.child('work').end();
        stage.end();
      }
      await tracer.flush();
    }
    const scores = scoreExporterFromEnv(env, f)!;
    for (const traceId of reviews) await scores.export([{ traceId, name: 'inconclusive_rate', value: 0, dataType: 'NUMERIC' }]);

    const sent = traceIdsSent(calls);
    let kept = 0;
    for (const traceId of reviews) {
      const s = sent.spans.get(traceId) ?? 0;
      const c = sent.scores.get(traceId) ?? 0;
      if (traceSampled(traceId, 0.5)) {
        kept++;
        expect([s, c]).toEqual([4, 1]);
      } else expect([s, c]).toEqual([0, 0]);
    }
    expect(kept).toBeGreaterThan(30);
    expect(kept).toBeLessThan(90);
  });

  it('[LIFE-016] the rate applies to the OTLP exporter too; 0 sends nothing', async () => {
    const { f, calls } = recordingFetch();
    const tracer = createTracer({ exporter: exporterFromEnv({ ...OTLP, LANGFUSE_SAMPLE_RATE: '0' }, f) });
    for (let i = 0; i < 20; i++) tracer.startTrace({ traceId: newTraceId(), name: 'review' }).end();
    await tracer.flush();
    expect(calls).toEqual([]);
    const all = recordingFetch();
    const t2 = createTracer({ exporter: exporterFromEnv({ ...OTLP, LANGFUSE_SAMPLE_RATE: '1' }, all.f) });
    t2.startTrace({ traceId: newTraceId(), name: 'review' }).end();
    await t2.flush();
    expect(all.calls).toHaveLength(1);
  });
});

const PROMPT = 'You are reviewing a pull request. The page says: Welcome back, Ada Lovelace';

function fullSpan(over: Partial<SpanRecord> = {}): SpanRecord {
  return {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    parentSpanId: null,
    name: 'classify findings',
    type: 'generation',
    startTimeMs: 1,
    endTimeMs: 2,
    level: 'WARNING',
    statusMessage: 'schema_invalid: the reply said ' + PROMPT,
    input: [{ role: 'user', content: [PROMPT] }],
    output: { classification: 'unintended_change', explanation: PROMPT, status: 'ok' },
    metadata: { promptVersion: 'classify-v1', attempt: 1, provider: 'workers-ai', status: 'ok', note: PROMPT, quote: 'Ada', costMicros: 1234 },
    model: '@cf/qwen/qwen3.8-27b',
    modelParameters: { maxOutputTokens: 500, temperature: 0, effort: 'low', structuredOutput: 'json_schema', callSite: 'classify', system: PROMPT },
    usage: { input: 1000, output: 200, total: 1200 },
    costUsd: 0.001234,
    trace: { name: 'review acme/shop#6', sessionId: 'acme/shop#6', tags: ['yomorai', PROMPT], metadata: { reviewId: 'rev_1', repository: 'acme/shop', title: PROMPT } },
    ...over,
  };
}

describe('trace content', () => {
  it('[LIFE-017] YOMORAI_TRACE_CONTENT is full by default; an unknown value falls back to metadata and is reported', () => {
    expect(traceLimitsFromEnv({}).content).toBe('full');
    expect(traceLimitsFromEnv({ YOMORAI_TRACE_CONTENT: 'metadata' }).content).toBe('metadata');
    expect(traceLimitsFromEnv({ YOMORAI_TRACE_CONTENT: 'NONE' }).content).toBe('none');
    const bad = traceLimitsFromEnv({ YOMORAI_TRACE_CONTENT: 'metadata_only' });
    expect(bad.content).toBe('metadata');
    expect(bad.problems.join(' ')).toContain('YOMORAI_TRACE_CONTENT');
  });

  it('[LIFE-017] under metadata a span keeps a fixed-vocabulary name, timings, model, usage, cost, labels and error codes, and nothing outside the allowlist', () => {
    const m = metadataOnly(fullSpan());
    expect(m).toEqual({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: null,
      name: 'generation:classify',
      type: 'generation',
      startTimeMs: 1,
      endTimeMs: 2,
      level: 'WARNING',
      statusMessage: 'schema_invalid',
      input: null,
      output: null,
      metadata: { promptVersion: 'classify-v1', attempt: 1, provider: 'workers-ai', status: 'ok', costMicros: 1234 },
      model: '@cf/qwen/qwen3.8-27b',
      modelParameters: { maxOutputTokens: 500, temperature: 0, effort: 'low', structuredOutput: 'json_schema', callSite: 'classify' },
      usage: { input: 1000, output: 200, total: 1200 },
      costUsd: 0.001234,
      trace: { name: 'review', sessionId: 'acme/shop#6', tags: ['yomorai'], metadata: { reviewId: 'rev_1', repository: 'acme/shop' } },
    });
    // A non-generation keeps allowlisted label fields of its input and output; a sentence in an allowlisted field is dropped.
    const gate = metadataOnly(
      fullSpan({
        type: 'guardrail',
        input: { proposed: 'intended_change', kind: 'dom', prompt: PROMPT },
        output: { decided: 'inconclusive', severity: PROMPT, rules: ['incomplete_evidence', PROMPT] },
      }),
    );
    expect(gate.input).toEqual({ proposed: 'intended_change', kind: 'dom' });
    expect(gate.output).toEqual({ decided: 'inconclusive', rules: ['incomplete_evidence'] });
    expect(JSON.stringify(gate)).not.toContain('Ada');
  });

  it('[LIFE-017] under metadata a URL, a path or a word of page text in any allowlisted field is dropped or replaced, never exported', () => {
    const hostile = [
      'https://evil.example/ada',
      'http://x',
      '/ada-lovelace/settings',
      'ada-lovelace/settings',
      'Free_while_in_beta',
      'Welcome',
      'javascript:alert(1)//',
      'C:\\Users\\ada',
      'a'.repeat(81),
    ];
    const spanOf = (record: Record<string, unknown>): SpanRecord =>
      fullSpan({ type: 'span', input: record, output: record, metadata: record, modelParameters: record, trace: { name: 'x', metadata: record } });
    for (const key of METADATA_FIELDS) {
      for (const bad of hostile) {
        // A relative path of exactly two segments has the shape of `owner/name`, which only `repository` accepts.
        if (key === 'repository' && bad === 'ada-lovelace/settings') continue;
        const m = metadataOnly(spanOf({ [key]: bad }));
        const arrays = metadataOnly(spanOf({ [key]: [bad, bad] }));
        for (const span of [m, arrays]) {
          const sent = JSON.stringify([span.input, span.output, span.metadata, span.modelParameters, span.trace.metadata ?? null]);
          // Dropped, or (a scenario) replaced by an opaque hash.
          expect(sent, key + ' = ' + bad).not.toContain(bad.slice(0, 12));
        }
      }
    }
    // Our own identifiers still pass.
    const ok = metadataOnly(
      spanOf({
        stage: 'classify',
        viewport: 'desktop-1440',
        verdicts: ['lcp:regressed'],
        rules: ['environmental_cause:masked_dynamic'],
        reviewId: 'rev_01hx3k',
        repository: 'acme/shop',
        headSha: 'a'.repeat(40),
        errorCode: 'stale_review',
      }),
    );
    expect(ok.metadata).toEqual({
      stage: 'classify',
      viewport: 'desktop-1440',
      verdicts: ['lcp:regressed'],
      rules: ['environmental_cause:masked_dynamic'],
      reviewId: 'rev_01hx3k',
      repository: 'acme/shop',
      headSha: 'a'.repeat(40),
      errorCode: 'stale_review',
    });
  });

  it('[LIFE-017] under metadata span names come from a fixed vocabulary, never from the name, and scenario ids are opaque', () => {
    const named = (name: string, over: Partial<SpanRecord>) => metadataOnly(fullSpan({ name, parentSpanId: 'c'.repeat(16), ...over }));
    const cases: [SpanRecord, string][] = [
      [metadataOnly(fullSpan({ name: 'review acme/shop#6 ' + PROMPT, type: 'agent', input: null })), 'review'],
      [named('stage:classify ' + PROMPT, { type: 'span', input: null, metadata: { stage: 'classify', attempt: 1 } }), 'stage:classify'],
      [
        named('browser: Click "Welcome back, Ada" on /ada-lovelace (preview)', { type: 'tool', input: { scenario: 'sc-click-ada-lovelace-desktop-1440', environment: 'preview' }, metadata: {} }),
        'tool:browser',
      ],
      [named('lighthouse /ada-lovelace (mobile)', { type: 'tool', input: { route: '/ada-lovelace', formFactor: 'mobile', runs: 3 }, metadata: {} }), 'tool:lighthouse'],
      [named('gate O-001 ' + PROMPT, { type: 'guardrail', input: { proposed: null, kind: 'dom' }, metadata: {} }), 'guardrail:gate'],
      [named(PROMPT, { type: 'generation', modelParameters: { callSite: 'Welcome back' } }), 'generation'],
      [named(PROMPT, { type: 'event', input: null, metadata: { stage: 'Ada Lovelace' } }), 'event'],
    ];
    for (const [span, expected] of cases) {
      expect(span.name).toBe(expected);
      expect(span.name).toMatch(METADATA_SPAN_NAME);
      expect(span.trace.name).toBe('review');
      expect(JSON.stringify(span).toLowerCase()).not.toContain('lovelace');
      expect(JSON.stringify(span)).not.toContain('Ada');
    }
    const browser = cases[2]![0];
    expect((browser.input as Record<string, string>).scenario).toMatch(/^h[0-9a-f]{8}$/);
    // The same scenario in the other environment of the same review has the same opaque id.
    const production = named('x', { type: 'tool', input: { scenario: 'sc-click-ada-lovelace-desktop-1440', environment: 'production' }, metadata: {} });
    expect((production.input as Record<string, string>).scenario).toBe((browser.input as Record<string, string>).scenario);
  });

  it('[LIFE-017] under metadata a score keeps its name, value and identifiers, never its comment', async () => {
    const sent: ScoreRecord[] = [];
    const ex = limitScoreExporter({ export: async (r) => void sent.push(...r) }, { sampleRate: 1, content: 'metadata', problems: [] })!;
    await ex.export([{ traceId: 't', name: 'judge', value: 0.5, dataType: 'NUMERIC', comment: PROMPT, metadata: { reviewId: 'rev_1', advisory: true, why: PROMPT } }]);
    expect(sent).toEqual([{ traceId: 't', name: 'judge', value: 0.5, dataType: 'NUMERIC', metadata: { reviewId: 'rev_1', advisory: true } }]);
  });

  it('[LIFE-017] under full the span is exported as the tracer produced it', async () => {
    const mem = memoryExporter();
    await limitSpanExporter(mem, { sampleRate: 1, content: 'full', problems: [] })!.export([fullSpan()]);
    expect(mem.spans).toEqual([fullSpan()]);
  });

  it('[LIFE-018] none exports nothing: no span exporter and no score exporter, whatever destination is configured', () => {
    for (const dest of [LANGFUSE, OTLP]) expect(exporterFromEnv({ ...dest, YOMORAI_TRACE_CONTENT: 'none' })).toBeNull();
    expect(scoreExporterFromEnv({ ...LANGFUSE, YOMORAI_TRACE_CONTENT: 'none' })).toBeNull();
    expect(exporterFromEnv(LANGFUSE)).not.toBeNull();
    expect(scoreExporterFromEnv(LANGFUSE)).not.toBeNull();
    const tracer = createTracer({ exporter: exporterFromEnv({ ...LANGFUSE, YOMORAI_TRACE_CONTENT: 'none' }) });
    expect(tracer.enabled).toBe(false);
  });
});
