/**
 * Tracing (LIFE-011, LIFE-012). One trace per review: the root observation is
 * the review, each pipeline stage is a child span, and browser executions,
 * tool calls and model generations nest under the stage that ran them.
 *
 * Spans are exported in OTLP/HTTP JSON, which any OpenTelemetry backend
 * accepts. Attribute names follow the Langfuse mapping so that a Langfuse
 * project shows reviews as agent traces with typed observations.
 *
 * Export is opt-in and goes only to a destination the operator configures
 * (DEPLOYOPS-001). Everything exported passes through the redactor first, and
 * an export failure never fails a review.
 */
import { scrub } from './logging.ts';
import { limitSpanExporter, traceLimitsFromEnv } from './limits.ts';

export type ObservationType = 'span' | 'generation' | 'event' | 'agent' | 'tool' | 'chain' | 'retriever' | 'guardrail' | 'evaluator';
export type ObservationLevel = 'DEBUG' | 'DEFAULT' | 'WARNING' | 'ERROR';

export interface Usage {
  input?: number;
  output?: number;
  total?: number;
  /** BUDGET-009: part of the output spent on reasoning, and part of the input served from a prompt cache. */
  reasoning?: number;
  cached_input?: number;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  type: ObservationType;
  startTimeMs: number;
  endTimeMs: number;
  level: ObservationLevel;
  statusMessage: string | null;
  input: unknown;
  output: unknown;
  metadata: Record<string, unknown>;
  model: string | null;
  modelParameters: Record<string, unknown> | null;
  usage: Usage | null;
  costUsd: number | null;
  /** Trace-level attributes, repeated on every span so any of them can carry the trace record. */
  trace: TraceAttributes;
}

export interface TraceAttributes {
  name: string;
  sessionId?: string;
  userId?: string;
  tags?: string[];
  environment?: string;
  release?: string;
  metadata?: Record<string, unknown>;
}

export interface SpanExporter {
  export(spans: SpanRecord[]): Promise<void>;
}

export interface StartOptions {
  type?: ObservationType;
  input?: unknown;
  metadata?: Record<string, unknown>;
  model?: string;
  modelParameters?: Record<string, unknown>;
}

export interface EndOptions {
  output?: unknown;
  level?: ObservationLevel;
  statusMessage?: string;
  usage?: Usage;
  costUsd?: number;
  metadata?: Record<string, unknown>;
}

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  child(name: string, opts?: StartOptions): Span;
  /** Run a function inside a child span; an exception ends the span as ERROR and is rethrown. */
  run<T>(name: string, opts: StartOptions, fn: (span: Span) => Promise<T>, end?: (result: T) => EndOptions): Promise<T>;
  /** A zero-duration observation. */
  event(name: string, opts?: StartOptions & { level?: ObservationLevel }): void;
  update(fields: { metadata?: Record<string, unknown>; input?: unknown }): void;
  end(opts?: EndOptions): void;
}

export interface Tracer {
  /** Start, or continue across process restarts, the trace for one review. */
  startTrace(opts: TraceAttributes & { traceId: string; input?: unknown; type?: ObservationType; rootSpanId?: string }): Span;
  /** Attach to an existing trace under a known parent (used by durable steps that run in separate invocations). */
  continueTrace(opts: { traceId: string; parentSpanId: string; trace: TraceAttributes }): Span;
  flush(): Promise<void>;
  readonly enabled: boolean;
}

export interface TracerOptions {
  exporter: SpanExporter | null;
  redact?: (text: string) => string;
  now?: () => number;
  onError?: (error: unknown) => void;
  /** Spans are exported automatically once this many have ended. */
  batchSize?: number;
}

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
export const newTraceId = (): string => hex(16);
export const newSpanId = (): string => hex(8);

/** Deterministic span id for a named part of a trace, so separate invocations agree on parents. */
export async function stableSpanId(traceId: string, name: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(traceId + ':' + name));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function createTracer(opts: TracerOptions): Tracer {
  const now = opts.now ?? (() => Date.now());
  const redact = opts.redact ?? ((t: string) => t);
  const clean = <T>(v: T): T => scrub(v, redact) as T;
  const pending: SpanRecord[] = [];
  const batchSize = opts.batchSize ?? 50;
  let inflight: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    await inflight;
    if (!opts.exporter || pending.length === 0) return;
    const batch = pending.splice(0, pending.length);
    inflight = opts.exporter.export(batch).catch((error) => opts.onError?.(error));
    await inflight;
  };

  const make = (traceId: string, spanId: string, parentSpanId: string | null, name: string, trace: TraceAttributes, start: StartOptions): Span => {
    const startTimeMs = now();
    let ended = false;
    let input = start.input;
    let metadata = { ...(start.metadata ?? {}) };
    const span: Span = {
      traceId,
      spanId,
      child: (childName, o = {}) => make(traceId, newSpanId(), spanId, childName, trace, o),
      async run(childName, o, fn, end) {
        const child = span.child(childName, o);
        try {
          const result = await fn(child);
          child.end(end ? end(result) : {});
          return result;
        } catch (error) {
          child.end({ level: 'ERROR', statusMessage: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
      event(eventName, o = {}) {
        const e = make(traceId, newSpanId(), spanId, eventName, trace, { ...o, type: 'event' });
        e.end({ level: o.level });
      },
      update(fields) {
        if (fields.metadata) metadata = { ...metadata, ...fields.metadata };
        if (fields.input !== undefined) input = fields.input;
      },
      end(e = {}) {
        if (ended) return;
        ended = true;
        if (!opts.exporter) return;
        pending.push(
          clean({
            traceId,
            spanId,
            parentSpanId,
            name,
            type: start.type ?? 'span',
            startTimeMs,
            endTimeMs: Math.max(now(), startTimeMs),
            level: e.level ?? 'DEFAULT',
            statusMessage: e.statusMessage ?? null,
            input: input ?? null,
            output: e.output ?? null,
            metadata: { ...metadata, ...(e.metadata ?? {}) },
            model: start.model ?? null,
            modelParameters: start.modelParameters ?? null,
            usage: e.usage ?? null,
            costUsd: e.costUsd ?? null,
            trace,
          }),
        );
        if (pending.length >= batchSize) void flush();
      },
    };
    return span;
  };

  return {
    enabled: opts.exporter !== null,
    startTrace({ traceId, input, type, rootSpanId, ...trace }) {
      return make(traceId, rootSpanId ?? newSpanId(), null, trace.name, trace, { type: type ?? 'agent', input });
    },
    continueTrace({ traceId, parentSpanId, trace }) {
      // A handle whose children attach to the given parent. Ending it exports nothing.
      const handle = make(traceId, parentSpanId, null, trace.name, trace, {});
      return { ...handle, end: () => {} };
    },
    flush,
  };
}

export const noopTracer: Tracer = createTracer({ exporter: null });

export const memoryExporter = (): SpanExporter & { spans: SpanRecord[] } => {
  const spans: SpanRecord[] = [];
  return { spans, export: async (batch) => void spans.push(...batch) };
};

/* ------------------------------------------------------------------ OTLP */

type OtlpValue = { stringValue: string } | { boolValue: boolean } | { intValue: string } | { doubleValue: number } | { arrayValue: { values: OtlpValue[] } };
interface OtlpAttribute {
  key: string;
  value: OtlpValue;
}

const MAX_ATTRIBUTE_CHARS = 100_000;

function otlpValue(v: unknown): OtlpValue {
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return { arrayValue: { values: v.map((x) => ({ stringValue: x as string })) } };
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return { stringValue: s.length > MAX_ATTRIBUTE_CHARS ? s.slice(0, MAX_ATTRIBUTE_CHARS) + '…[truncated]' : s };
}

const json = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

export function spanToOtlp(s: SpanRecord): Record<string, unknown> {
  const attrs: OtlpAttribute[] = [];
  const add = (key: string, v: unknown) => {
    if (v !== null && v !== undefined) attrs.push({ key, value: otlpValue(v) });
  };
  add('langfuse.observation.type', s.type);
  add('langfuse.observation.level', s.level);
  add('langfuse.observation.status_message', s.statusMessage);
  if (s.input !== null) add('langfuse.observation.input', json(s.input));
  if (s.output !== null) add('langfuse.observation.output', json(s.output));
  for (const [k, v] of Object.entries(s.metadata)) add('langfuse.observation.metadata.' + k, v);
  if (s.model) {
    add('langfuse.observation.model.name', s.model);
    add('gen_ai.request.model', s.model);
  }
  if (s.modelParameters) add('langfuse.observation.model.parameters', JSON.stringify(s.modelParameters));
  if (s.usage) {
    add('langfuse.observation.usage_details', JSON.stringify(s.usage));
    add('gen_ai.usage.input_tokens', s.usage.input);
    add('gen_ai.usage.output_tokens', s.usage.output);
  }
  if (s.costUsd !== null) add('langfuse.observation.cost_details', JSON.stringify({ total: s.costUsd }));
  add('langfuse.trace.name', s.trace.name);
  add('langfuse.session.id', s.trace.sessionId);
  add('langfuse.user.id', s.trace.userId);
  add('langfuse.trace.tags', s.trace.tags);
  add('langfuse.environment', s.trace.environment);
  add('langfuse.release', s.trace.release);
  for (const [k, v] of Object.entries(s.trace.metadata ?? {})) add('langfuse.trace.metadata.' + k, v);
  const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
    name: s.name,
    kind: 1,
    startTimeUnixNano: nanos(s.startTimeMs),
    endTimeUnixNano: nanos(s.endTimeMs),
    attributes: attrs,
    status: s.level === 'ERROR' ? { code: 2, message: s.statusMessage ?? '' } : { code: 1 },
  };
}

export function toOtlpPayload(spans: SpanRecord[], serviceName = 'yomorai', serviceVersion = '0.0.1'): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'service.version', value: { stringValue: serviceVersion } },
          ],
        },
        scopeSpans: [{ scope: { name: 'yomorai', version: serviceVersion }, spans: spans.map(spanToOtlp) }],
      },
    ],
  };
}

export interface OtlpExporterOptions {
  /** Full traces URL, e.g. https://collector.example.com/v1/traces */
  url: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  serviceName?: string;
  serviceVersion?: string;
  timeoutMs?: number;
}

export function otlpHttpExporter(o: OtlpExporterOptions): SpanExporter {
  const doFetch = o.fetch ?? fetch;
  return {
    async export(spans) {
      if (spans.length === 0) return;
      const res = await doFetch(o.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(o.headers ?? {}) },
        body: JSON.stringify(toOtlpPayload(spans, o.serviceName, o.serviceVersion)),
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      });
      if (!res.ok) throw new Error('trace export failed: HTTP ' + res.status);
    },
  };
}

export interface LangfuseOptions {
  publicKey: string;
  secretKey: string;
  /** e.g. https://us.cloud.langfuse.com */
  baseUrl: string;
  fetch?: typeof fetch;
}

/** Langfuse over its OTLP endpoint; no SDK, so it runs in Workers and Node alike. */
export function langfuseExporter(o: LangfuseOptions): SpanExporter {
  const auth = btoa(o.publicKey + ':' + o.secretKey);
  return otlpHttpExporter({
    url: o.baseUrl.replace(/\/+$/, '') + '/api/public/otel/v1/traces',
    headers: { authorization: 'Basic ' + auth, 'x-langfuse-ingestion-version': '4' },
    fetch: o.fetch,
  });
}

/**
 * Build an exporter from environment-style settings, with the deployment's
 * sampling and content limits applied (LIFE-016, LIFE-017, LIFE-018). Returns
 * null when no destination is configured or `YOMORAI_TRACE_CONTENT` is `none`,
 * which leaves tracing off.
 */
export function exporterFromEnv(env: Record<string, string | undefined>, f?: typeof fetch): SpanExporter | null {
  return limitSpanExporter(destinationFromEnv(env, f), traceLimitsFromEnv(env));
}

/** The configured destination alone, before limits. */
function destinationFromEnv(env: Record<string, string | undefined>, f?: typeof fetch): SpanExporter | null {
  if (env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY) {
    return langfuseExporter({
      publicKey: env.LANGFUSE_PUBLIC_KEY,
      secretKey: env.LANGFUSE_SECRET_KEY,
      baseUrl: env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST ?? 'https://cloud.langfuse.com',
      fetch: f,
    });
  }
  if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
    const headers: Record<string, string> = {};
    for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS ?? '').split(',')) {
      const i = pair.indexOf('=');
      if (i > 0) headers[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
    }
    return otlpHttpExporter({ url: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, headers, fetch: f });
  }
  return null;
}
