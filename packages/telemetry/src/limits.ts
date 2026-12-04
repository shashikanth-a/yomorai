/**
 * Deployment-wide limits on what leaves for the trace destination (LIFE-016, LIFE-017, LIFE-018).
 *
 * - `LANGFUSE_SAMPLE_RATE` (the Langfuse SDKs' variable): the share of reviews whose trace and scores
 *   are exported. The decision is a pure function of the trace id (one per review), so every span and
 *   every score of one review is either sent or dropped, in whichever invocation it is produced.
 * - `YOMORAI_TRACE_CONTENT`: `full` (redacted inputs and outputs, as before), `metadata` (an
 *   allowlist of fields: fixed-vocabulary span names, timings, model ids, token counts, cost, verdicts, labels, error codes;
 *   no prompt, completion, page or pull-request text) or `none` (nothing is exported).
 *
 * The limits apply in the exporter path, to the Langfuse exporter, the OTLP exporter and the score
 * exporter alike, so no host can bypass them. Retention and spend alerts are set in the destination
 * (for Langfuse, its project and billing settings), not here.
 */
import type { SpanRecord, SpanExporter, TraceAttributes } from './tracing.ts';
import type { ScoreExporter } from './scores.ts';

export type TraceContent = 'full' | 'metadata' | 'none';
export const TRACE_CONTENT_LEVELS: readonly TraceContent[] = ['full', 'metadata', 'none'];

export interface TraceLimits {
  /** In [0, 1]; 1 exports every review. */
  sampleRate: number;
  content: TraceContent;
  /** One line per setting that was invalid and replaced by its fallback. */
  problems: string[];
}

export const DEFAULT_TRACE_LIMITS: TraceLimits = { sampleRate: 1, content: 'full', problems: [] };

/**
 * The effective limits. An invalid `LANGFUSE_SAMPLE_RATE` falls back to 1 (every review, today's
 * behaviour); an invalid `YOMORAI_TRACE_CONTENT` falls back to `metadata`, the safer side, since an
 * operator who set it meant to restrict content. Either is reported in `problems`, which doctor shows
 * as an error and the hosts log as a warning.
 */
export function traceLimitsFromEnv(env: Record<string, string | undefined>): TraceLimits {
  const problems: string[] = [];
  let sampleRate = 1;
  const rawRate = env.LANGFUSE_SAMPLE_RATE?.trim();
  if (rawRate) {
    const n = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e-?\d+)?$/i.test(rawRate) ? Number(rawRate) : Number.NaN;
    if (Number.isFinite(n) && n >= 0 && n <= 1) sampleRate = n;
    else problems.push('LANGFUSE_SAMPLE_RATE must be a number from 0 to 1; "' + rawRate.slice(0, 32) + '" is not, so every review is sampled (1)');
  }
  let content: TraceContent = 'full';
  const rawContent = env.YOMORAI_TRACE_CONTENT?.trim();
  if (rawContent) {
    const lower = rawContent.toLowerCase();
    if ((TRACE_CONTENT_LEVELS as readonly string[]).includes(lower)) content = lower as TraceContent;
    else {
      content = 'metadata';
      problems.push('YOMORAI_TRACE_CONTENT must be full, metadata or none; "' + rawContent.slice(0, 32) + '" is not, so metadata applies');
    }
  }
  return { sampleRate, content, problems };
}

/** One line for doctor and health checks. */
export function describeTraceLimits(l: TraceLimits): string {
  return 'sample rate ' + l.sampleRate + ', content ' + l.content;
}

/** FNV-1a, 32 bits: fast, synchronous and the same in Workers and Node. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** LIFE-016: whether the review with this trace id is exported. Deterministic: same id, same answer. */
export function traceSampled(traceId: string, sampleRate: number): boolean {
  if (sampleRate >= 1) return true;
  if (sampleRate <= 0) return false;
  return fnv1a(traceId) / 0x1_0000_0000 < sampleRate;
}

/* ---------------------------------------------------------- metadata */

/**
 * LIFE-017: the only keys of `input`, `output`, `metadata`, `modelParameters` and trace metadata that
 * survive under `metadata`. Anything not listed is dropped, whatever it holds.
 */
export const METADATA_FIELDS: ReadonlySet<string> = new Set([
  // stage runner
  'attempt',
  'stage',
  'outcome',
  'durationMs',
  // model calls
  'promptVersion',
  'provider',
  'status',
  'cached',
  'finishReason',
  'costMicros',
  'costUsd',
  'maxOutputTokens',
  'temperature',
  'topP',
  'topK',
  'effort',
  'structuredOutput',
  'callSite',
  'valid',
  // review identity
  'reviewId',
  'repository',
  'prNumber',
  'headSha',
  'baseSha',
  // browser and performance tools
  'scenario',
  'viewport',
  'environment',
  'pass',
  'formFactor',
  'runs',
  'completed',
  'blocked',
  'runtimeEvents',
  'verdicts',
  // gate decisions and the review's outcome
  'proposed',
  'decided',
  'kind',
  'severity',
  'rules',
  'conclusion',
  'findings',
  'partial',
  'until',
  'errorCode',
  // scores
  'advisory',
]);

/** A label: no whitespace, so it cannot carry a sentence of prompt, page or pull-request text. Trace attributes and model ids. */
const LABEL = /^[A-Za-z0-9_.:/#@+-]{1,80}$/;
/**
 * LIFE-017: a string value of an allowlisted field is one of our identifiers (a stage, an outcome, a rule, a
 * classification, a viewport, an error code), never a URL, a path or a word of page text: lower case, digits and
 * `_ . : -`, no `/`. A field that names something else has its own shape below.
 */
const IDENT = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const FIELD_SHAPES: Readonly<Record<string, RegExp>> = {
  repository: /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/,
  headSha: /^[0-9a-f]{7,64}$/,
  baseSha: /^[0-9a-f]{7,64}$/,
  reviewId: /^[a-z]{1,12}_[0-9a-z]{1,40}$/,
};
/** Every span and trace name under `metadata`: a fixed vocabulary, never text from a page, a pull request or a model. */
export const METADATA_SPAN_NAME = /^(?:review|[a-z]+(?::[a-z_]+)?)$/;
/**
 * Fields whose values are identifiers built from page or configuration text (a scenario id embeds a slug of its
 * route and of the control it exercises). Under `metadata` they are replaced by an opaque hash, salted with the
 * trace id, which still tells one scenario from another within a review.
 */
export const OPAQUE_FIELDS: ReadonlySet<string> = new Set(['scenario']);
const MAX_ARRAY = 64;

type Scalar = number | boolean | string | null;

function scalar(v: unknown, shape: RegExp): Scalar | undefined {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') return shape.test(v) ? v : undefined;
  return undefined;
}

function value(v: unknown, key: string): Scalar | Scalar[] | undefined {
  const shape = FIELD_SHAPES[key] ?? IDENT;
  if (Array.isArray(v)) {
    const out = v
      .slice(0, MAX_ARRAY)
      .map((x) => scalar(x, shape))
      .filter((x): x is Scalar => x !== undefined);
    return out;
  }
  return scalar(v, shape);
}

const opaque = (salt: string, v: unknown): string | undefined =>
  typeof v === 'string'
    ? 'h' +
      fnv1a(salt + ':' + v)
        .toString(16)
        .padStart(8, '0')
    : undefined;

/** Allowlisted keys with scalar (or label array) values; null when nothing survives. */
export function allowlisted(record: unknown, salt = ''): Record<string, Scalar | Scalar[]> | null {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  const out: Record<string, Scalar | Scalar[]> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!METADATA_FIELDS.has(k)) continue;
    const kept = OPAQUE_FIELDS.has(k) ? opaque(salt, v) : value(v, k);
    if (kept !== undefined) out[k] = kept;
  }
  return Object.keys(out).length ? out : null;
}

/** A lower-case identifier from a structured field (a stage, a call site), or null. */
const ident = (v: unknown): string | null => (typeof v === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(v) ? v : null);

/**
 * LIFE-017: the name a span carries under `metadata`, from its type and structured fields only: `review`,
 * `stage:<stage>`, `generation:<call site>`, `tool:browser`, `tool:lighthouse`, `guardrail:gate`, or the bare
 * observation type. The original name (which holds scenario names and routes) is never read.
 */
export function metadataSpanName(s: Pick<SpanRecord, 'type' | 'parentSpanId' | 'input' | 'metadata' | 'modelParameters'>): string {
  const input = s.input !== null && typeof s.input === 'object' && !Array.isArray(s.input) ? (s.input as Record<string, unknown>) : {};
  switch (s.type) {
    case 'agent':
      return s.parentSpanId === null ? 'review' : 'agent';
    case 'generation': {
      const site = ident(s.modelParameters?.callSite);
      return site ? 'generation:' + site : 'generation';
    }
    case 'tool':
      return 'formFactor' in input ? 'tool:lighthouse' : 'scenario' in input && 'environment' in input ? 'tool:browser' : 'tool';
    case 'guardrail':
      return 'guardrail:gate';
    default: {
      const stage = ident(s.metadata.stage);
      return stage ? 'stage:' + stage : s.type;
    }
  }
}
/** An error code at the start of a status message (`stale_review: …`, `schema_invalid: …`); the rest is dropped. */
const errorCode = (m: string | null): string | null => /^([a-z][a-z0-9_]{0,63})(?::|$)/.exec(m ?? '')?.[1] ?? null;

function trace(t: TraceAttributes, salt: string): TraceAttributes {
  const metadata = allowlisted(t.metadata ?? null, salt);
  return {
    name: 'review',
    // The session (`owner/repo#pr`) and user are identifiers, kept only as labels.
    ...(t.sessionId !== undefined && LABEL.test(t.sessionId) ? { sessionId: t.sessionId } : {}),
    ...(t.userId !== undefined && LABEL.test(t.userId) ? { userId: t.userId } : {}),
    ...(t.tags ? { tags: t.tags.filter((x) => LABEL.test(x)) } : {}),
    ...(t.environment !== undefined && LABEL.test(t.environment) ? { environment: t.environment } : {}),
    ...(t.release !== undefined && LABEL.test(t.release) ? { release: t.release } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * LIFE-017: a span rebuilt field by field from the allowlist. A generation keeps its model, parameters,
 * usage and cost, never its input or output; other observations keep only allowlisted fields. The name comes
 * from a fixed vocabulary (`metadataSpanName`).
 */
export function metadataOnly(s: SpanRecord): SpanRecord {
  const generation = s.type === 'generation';
  const salt = s.traceId;
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    name: metadataSpanName(s),
    type: s.type,
    startTimeMs: s.startTimeMs,
    endTimeMs: s.endTimeMs,
    level: s.level,
    statusMessage: errorCode(s.statusMessage),
    input: generation ? null : allowlisted(s.input, salt),
    output: generation ? null : allowlisted(s.output, salt),
    metadata: allowlisted(s.metadata, salt) ?? {},
    model: s.model !== null && LABEL.test(s.model) ? s.model : null,
    modelParameters: allowlisted(s.modelParameters),
    usage: s.usage
      ? Object.fromEntries(
          (['input', 'output', 'total', 'reasoning', 'cached_input'] as const).filter((k) => typeof s.usage![k] === 'number' && Number.isFinite(s.usage![k])).map((k) => [k, s.usage![k]]),
        )
      : null,
    costUsd: typeof s.costUsd === 'number' && Number.isFinite(s.costUsd) ? s.costUsd : null,
    trace: trace(s.trace, salt),
  };
}

/* ---------------------------------------------------------- exporters */

/** The span exporter with the limits applied; null under `none` (LIFE-018). */
export function limitSpanExporter(inner: SpanExporter | null, l: TraceLimits): SpanExporter | null {
  if (!inner || l.content === 'none') return null;
  if (l.sampleRate >= 1 && l.content === 'full') return inner;
  return {
    async export(spans) {
      const kept = spans.filter((s) => traceSampled(s.traceId, l.sampleRate)).map((s) => (l.content === 'metadata' ? metadataOnly(s) : s));
      if (kept.length) await inner.export(kept);
    },
  };
}

/** The score exporter with the limits applied: same sampling decision as the trace; no comment under `metadata`; null under `none`. */
export function limitScoreExporter(inner: ScoreExporter | null, l: TraceLimits): ScoreExporter | null {
  if (!inner || l.content === 'none') return null;
  if (l.sampleRate >= 1 && l.content === 'full') return inner;
  return {
    async export(records) {
      const kept = records
        .filter((r) => traceSampled(r.traceId, l.sampleRate))
        .map((r) => {
          if (l.content !== 'metadata') return r;
          const { comment: _comment, metadata, ...rest } = r;
          const m = allowlisted(metadata ?? null);
          return { ...rest, ...(m ? { metadata: Object.fromEntries(Object.entries(m).filter(([, v]) => v !== null && !Array.isArray(v))) as Record<string, string | number | boolean> } : {}) };
        });
      if (kept.length) await inner.export(kept);
    },
  };
}
