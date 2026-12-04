import type { FinishReason, ModelProvider, ModelRequest, ModelResponse } from '@yomorai/core';
import { YomoraiError, type CallProfileRecord, type SpendStatus } from '@yomorai/schemas';
import type { Redactor } from '@yomorai/security';
import type { Span } from '@yomorai/telemetry';
import { z } from 'zod';
import { compilableSchema } from './grammar-schema.ts';
import { guardRequest } from './privacy.ts';

/**
 * Structured model calls (MODEL-003, MODEL-005, MODEL-009, MODEL-010, MODEL-011, MODEL-013, MODEL-014, MODEL-018).
 *
 * - The reply must parse as JSON and validate against a versioned schema. Invalid output is retried within
 *   the profile's bound, each retry carrying the previous reply and the validation errors (MODEL-010), and
 *   then reported as `invalid_model_output`. No value is ever made up in its place.
 * - A reply cut off by the output limit is never parsed: it is repaired once with double the limit; cut
 *   off again, the call ends with `model_output_truncated` (MODEL-009).
 * - A refusal or content-filter stop is never parsed either: `model_refused` (MODEL-009).
 * - When the primary model is unavailable through all its attempts, a configured fallback answers, and
 *   every record names it (MODEL-011).
 * - MODEL-016: the attempts with one model share one time budget, the profile's `timeoutMs` × (1 + `retries`); each
 *   attempt gets at most what is left of it, and no retry or repair starts once it is spent. The fallback model has a
 *   budget of its own, so a call lasts at most the two budgets together. A call the caller aborted is not tried again.
 * - Each attempt is reserved before it starts and settled with what the provider reported, including
 *   failed attempts (BUDGET-002, BUDGET-006), and each is a tracing generation with its tokens and cost.
 */

export type Retention = 'full' | 'metadata_only' | 'none';

/** One attempt of a call, as sent and as answered. */
export interface ModelAttempt {
  provider: string;
  model: string;
  /** The call site whose profile the attempt used (`repair` for repair retries, `fallback` for the fallback model). */
  callSite: string;
  status: SpendStatus;
  finishReason: FinishReason | null;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; reasoningTokens: number };
  latencyMs: number;
  cached: boolean;
  maxOutputTokens: number;
}

/** Record of one model call, shaped by the retention policy (MODEL-005). */
export interface ModelIoRecord {
  task: string;
  promptVersion: string;
  provider: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  attempts: number;
  outcome: 'valid' | 'invalid_model_output' | 'model_output_truncated' | 'model_refused';
  redactions: number;
  /** MODEL-014: the profile the call used. */
  profile: CallProfileRecord;
  /** MODEL-011: set when the fallback model produced the result. */
  fallback: { model: string; provider: string; reason: string } | null;
  /** MODEL-013: at least one attempt was answered from the gateway cache. */
  cached: boolean;
  calls: ModelAttempt[];
  /** Present only when retention is `full`. */
  prompt?: { system: string; messages: { role: string; text: string; images: number }[] };
  /** Present only when retention is `full`. */
  response?: string;
}

export interface SettleInput {
  provider: string;
  model: string;
  callSite: string;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; reasoningTokens: number };
  status: SpendStatus;
  latencyMs: number;
  cached: boolean;
  profile: CallProfileRecord;
}

export interface CallHooks {
  /**
   * Reserve the estimated maximum cost before the attempt (BUDGET-002). Throwing prevents the attempt,
   * which is also how an unpriced model is refused before any call (`unpriced_operation`, BUDGET-007).
   */
  reserve?(estimate: { provider: string; model: string; inputTokens: number; outputTokens: number; callSite: string }): Promise<string | void>;
  /** Report what the attempt used, including failed attempts (BUDGET-003, BUDGET-006). Returns its priced cost in micro-dollars. */
  settle?(reservation: string | void, outcome: SettleInput): Promise<number | void>;
}

/** The model and profile one attempt is made with. */
export interface CallTarget {
  provider: ModelProvider;
  profile: CallProfileRecord;
}

export interface CompleteJsonOptions<T> {
  task: string;
  promptVersion: string;
  /** The primary model and its call-site profile. */
  target: CallTarget;
  /** MODEL-010: the profile of repair retries (same model). Default: the primary profile. */
  repair?: CallProfileRecord;
  /** MODEL-011: answers only after the primary is unavailable through all its attempts. */
  fallback?: CallTarget | null;
  request: ModelRequest;
  schema: z.ZodType<T>;
  /** Applied to the parsed JSON before validation, e.g. to drop fields a schema must never carry. */
  sanitize?: (raw: unknown) => unknown;
  /**
   * A check of a schema-valid reply against facts the schema cannot express (INTENT-008: quotes that do
   * not occur in the pull request). A failure gets ONE repair attempt carrying the previous reply and the
   * problems; the repaired reply is used unless it has more problems, and if the repair fails in any way
   * the first reply stands. The check never makes a valid reply invalid.
   */
  check?: (value: T) => { message: string; count: number } | null;
  redactor: Redactor;
  retention: Retention;
  /** MODEL-013: gateway cache time to live; omitted: no caching requested. Retention `none` always skips. */
  cacheTtlSeconds?: number;
  hooks?: CallHooks;
  span?: Span;
  /** MODEL-016: the clock of the call's time budget (tests pass a fake one). */
  now?: () => number;
  /** MODEL-016: ends the call's attempts and waits when it aborts (a stage's deadline); else the request's own signal. */
  signal?: AbortSignal;
}

/** MODEL-016: the time the attempts with one model may take together. */
export const callBudgetMs = (profile: Pick<CallProfileRecord, 'timeoutMs' | 'retries'>): number => profile.timeoutMs * (1 + profile.retries);

export interface CompleteJsonResult<T> {
  value: T;
  io: ModelIoRecord;
}

/** Rough upper bound on prompt tokens: 3 characters per token, plus a flat cost per image. */
export function estimateInputTokens(request: ModelRequest): number {
  let chars = request.system.length;
  let images = 0;
  for (const m of request.messages) {
    for (const c of m.content) {
      if (c.type === 'text') chars += c.text.length;
      else images++;
    }
  }
  return Math.ceil(chars / 3) + images * 1500;
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty response');
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(trimmed);
  const body = fenced ? fenced[1]! : trimmed;
  try {
    return JSON.parse(body);
  } catch {
    // Some models wrap the object in prose; accept the outermost object only.
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error('response is not JSON');
  }
}

/**
 * The JSON Schema sent as the response format (MODEL-014 `json_schema`): generated from the validation
 * schema itself, then projected to what grammar engines compile (MODEL-018). The projection only widens;
 * the reply is still validated against the full zod schema.
 */
export function responseSchema(name: string, schema: z.ZodType): { name: string; schema: Record<string, unknown> } {
  return { name: name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64), schema: compilableSchema(z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>) };
}

const UNAVAILABLE = new Set(['provider_unavailable', 'model_unavailable']);

/** The request an attempt sends: the guarded request with the profile's settings. */
function shaped(request: ModelRequest, profile: CallProfileRecord, maxOutputTokens: number, jsonSchema: ModelRequest['jsonSchema'], cache: ModelRequest['cache']): ModelRequest {
  return {
    ...request,
    maxOutputTokens,
    temperature: profile.temperature,
    ...(profile.topP === undefined ? {} : { topP: profile.topP }),
    ...(profile.topK === undefined ? {} : { topK: profile.topK }),
    timeoutMs: profile.timeoutMs,
    effort: profile.effort,
    structuredOutput: request.json ? profile.structuredOutput : 'none',
    ...(request.json && profile.structuredOutput === 'json_schema' && jsonSchema ? { jsonSchema } : {}),
    ...(cache ? { cache } : {}),
  };
}

export async function completeJson<T>(o: CompleteJsonOptions<T>): Promise<CompleteJsonResult<T>> {
  const signal = o.signal ?? o.request.signal;
  const guarded = guardRequest(signal ? { ...o.request, signal } : o.request, o.redactor);
  const jsonSchema = o.request.json ? responseSchema(o.task, o.schema) : undefined;
  const cache: ModelRequest['cache'] = o.retention === 'none' ? { skip: true } : o.cacheTtlSeconds ? { ttlSeconds: o.cacheTtlSeconds } : undefined;
  const calls: ModelAttempt[] = [];
  let lastText = '';
  let lastError = '';
  let target = o.target;
  let fallback: ModelIoRecord['fallback'] = null;
  const now = o.now ?? Date.now;
  // MODEL-016: the time budget of the current model; the fallback starts one of its own.
  let deadline = now() + callBudgetMs(target.profile);
  const timeLeft = (): boolean => deadline - now() > 0;

  const record = (outcome: ModelIoRecord['outcome']): ModelIoRecord => ({
    task: o.task,
    promptVersion: o.promptVersion,
    provider: target.provider.provider,
    model: calls.at(-1)?.model ?? target.provider.model,
    usage: { inputTokens: calls.reduce((n, c) => n + c.usage.inputTokens, 0), outputTokens: calls.reduce((n, c) => n + c.usage.outputTokens, 0) },
    attempts: calls.length,
    outcome,
    redactions: guarded.redactions,
    profile: o.target.profile,
    fallback,
    cached: calls.some((c) => c.cached),
    calls: [...calls],
    ...(o.retention === 'full'
      ? {
          prompt: {
            system: guarded.request.system,
            messages: guarded.request.messages.map((m) => ({
              role: m.role,
              text: m.content
                .filter((c) => c.type === 'text')
                .map((c) => (c as { text: string }).text)
                .join('\n'),
              images: m.content.filter((c) => c.type === 'image').length,
            })),
          },
          response: o.redactor.redact(lastText),
        }
      : {}),
  });

  /**
   * One attempt: reserved, sent, judged, then settled with what it used and how it ended, and traced.
   * `mayRetryInvalid`, asked once the reply is in, decides whether invalid output is recorded as `retried` or as `error`.
   * The attempt's timeout is at most what is left of the budget (MODEL-016).
   */
  async function attempt(
    t: CallTarget,
    callSite: string,
    shapedRequest: ModelRequest,
    mayRetryInvalid: () => boolean,
  ): Promise<{ res: ModelResponse | null; error: unknown; call: ModelAttempt; value?: T; invalid?: string }> {
    const left = Math.max(1, deadline - now());
    const request = { ...shapedRequest, timeoutMs: Math.min(shapedRequest.timeoutMs ?? left, left) };
    const estimate = { provider: t.provider.provider, model: t.provider.model, inputTokens: estimateInputTokens(request), outputTokens: request.maxOutputTokens, callSite };
    const reservation = await o.hooks?.reserve?.(estimate);
    const generation = o.span?.child(o.task, {
      type: 'generation',
      model: t.provider.model,
      modelParameters: {
        maxOutputTokens: request.maxOutputTokens,
        temperature: request.temperature ?? 0,
        ...(request.topP === undefined ? {} : { topP: request.topP }),
        ...(request.topK === undefined ? {} : { topK: request.topK }),
        effort: request.effort ?? 'none',
        structuredOutput: request.structuredOutput ?? 'none',
        callSite,
      },
      metadata: { promptVersion: o.promptVersion, attempt: calls.length + 1, provider: t.provider.provider },
      input: o.retention === 'full' ? request.messages.map((m) => ({ role: m.role, content: m.content.map((c) => (c.type === 'text' ? c.text : '[image]')) })) : undefined,
    });
    const t0 = Date.now();
    let res: ModelResponse | null = null;
    let error: unknown = null;
    try {
      res = await t.provider.complete(request);
    } catch (e) {
      error = e;
    }
    const usage = {
      inputTokens: res?.usage.inputTokens ?? 0,
      outputTokens: res?.usage.outputTokens ?? 0,
      cachedInputTokens: res?.usage.cachedInputTokens ?? 0,
      reasoningTokens: res?.usage.reasoningTokens ?? 0,
    };
    const finishReason = res?.finishReason ?? null;
    let status: SpendStatus = !res ? 'error' : finishReason === 'length' ? 'truncated' : finishReason === 'refusal' || finishReason === 'content_filter' ? 'refused' : 'ok';
    let value: T | undefined;
    let invalid: string | undefined;
    if (res && status === 'ok') {
      try {
        const raw = extractJson(res.text);
        const parsed = o.schema.safeParse(o.sanitize ? o.sanitize(raw) : raw);
        if (parsed.success) value = parsed.data;
        else
          invalid = parsed.error.issues
            .slice(0, 5)
            .map((i) => i.path.join('.') + ': ' + i.message)
            .join('; ');
      } catch (e) {
        invalid = e instanceof Error ? e.message : String(e);
      }
      if (invalid !== undefined) status = mayRetryInvalid() ? 'retried' : 'error';
    }
    const call: ModelAttempt = {
      provider: t.provider.provider,
      model: res?.model ?? t.provider.model,
      callSite,
      status,
      finishReason,
      usage,
      latencyMs: Date.now() - t0,
      cached: res?.cached === true,
      maxOutputTokens: request.maxOutputTokens,
    };
    calls.push(call);
    const costMicros = await o.hooks?.settle?.(reservation, {
      provider: call.provider,
      model: call.model,
      callSite,
      usage,
      status,
      latencyMs: call.latencyMs,
      cached: call.cached,
      profile: t.profile,
    });
    // BUDGET-009: each generation carries its tokens and its priced cost.
    const tokens = { input: usage.inputTokens, output: usage.outputTokens, total: usage.inputTokens + usage.outputTokens, reasoning: usage.reasoningTokens, cached_input: usage.cachedInputTokens };
    const meta = { status, cached: call.cached, finishReason, ...(typeof costMicros === 'number' ? { costMicros } : {}) };
    const cost = typeof costMicros === 'number' ? { costUsd: costMicros / 1_000_000 } : {};
    if (!res) generation?.end({ level: 'ERROR', statusMessage: error instanceof Error ? error.message : String(error), usage: tokens, metadata: meta, ...cost });
    else
      generation?.end({
        ...(status === 'ok' ? { output: o.retention === 'full' ? value : { valid: true } } : { level: 'WARNING', statusMessage: status + (invalid ? ': ' + invalid : '') }),
        usage: tokens,
        metadata: meta,
        ...cost,
      });
    return { res, error, call, ...(value !== undefined ? { value } : {}), ...(invalid !== undefined ? { invalid } : {}) };
  }

  /** The first schema-valid reply that failed `check`, kept in case the repair does not improve on it. */
  let checked: { value: T; count: number } | null = null;
  const repairMessages = (previous: string, message: string): ModelRequest['messages'] => [
    ...guarded.request.messages,
    { role: 'assistant', content: [{ type: 'text', text: o.redactor.redact(previous).slice(0, 20_000) }] },
    { role: 'user', content: [{ type: 'text', text: message }] },
  ];

  let request = shaped(guarded.request, target.profile, target.profile.maxOutputTokens, jsonSchema, cache);
  let callSite = target.profile.callSite;
  try {
    let truncationRepaired = false;
    let invalidRetries = 0;
    let unavailableRetries = 0;
    for (;;) {
      const { res, error, call, value, invalid } = await attempt(target, callSite, request, () => invalidRetries < target.profile.retries && timeLeft());
      if (!res) {
        const code = (error as { code?: string }).code;
        if (!(error instanceof YomoraiError) || !UNAVAILABLE.has(code ?? '')) throw error;
        // A call the caller gave up on is not tried again, nor handed to the fallback.
        if (signal?.aborted) throw error;
        // Unavailable: try again within the profile's bound and time budget, then the fallback, if any (MODEL-011).
        if (unavailableRetries < target.profile.retries && code === 'provider_unavailable' && timeLeft()) {
          unavailableRetries++;
          continue;
        }
        if (o.fallback && !fallback) {
          fallback = { model: o.fallback.provider.model, provider: o.fallback.provider.provider, reason: code! };
          target = o.fallback;
          callSite = 'fallback';
          unavailableRetries = 0;
          invalidRetries = 0;
          truncationRepaired = false;
          request = shaped(guarded.request, target.profile, target.profile.maxOutputTokens, jsonSchema, cache);
          deadline = now() + callBudgetMs(target.profile);
          continue;
        }
        throw error;
      }
      lastText = res.text;
      if (call.status === 'refused') {
        // MODEL-009: a refusal is recorded as such and never parsed.
        throw new YomoraiError('model_refused', 'The ' + o.task + ' model refused to answer (' + (call.finishReason ?? 'refusal') + ').', { details: { io: record('model_refused') } });
      }
      if (call.status === 'truncated') {
        // MODEL-009: a reply cut off by the output limit is never parsed. One repair with double the limit.
        if (truncationRepaired) {
          throw new YomoraiError('model_output_truncated', 'The ' + o.task + ' reply was cut off by the output limit again after a repair with ' + request.maxOutputTokens + ' tokens.', {
            details: { io: record('model_output_truncated') },
          });
        }
        if (!timeLeft()) {
          throw new YomoraiError('model_output_truncated', 'The ' + o.task + ' reply was cut off by the output limit, and the time budget of the call left no room for a repair.', {
            details: { io: record('model_output_truncated') },
          });
        }
        truncationRepaired = true;
        request = { ...request, maxOutputTokens: Math.min(64_000, request.maxOutputTokens * 2) };
        continue;
      }
      if (value !== undefined) {
        const problem = o.check?.(value) ?? null;
        if (problem && !checked && timeLeft()) {
          checked = { value, count: problem.count };
          const repair = callSite === 'fallback' ? target.profile : (o.repair ?? target.profile);
          request = {
            ...shaped(guarded.request, repair, repair.maxOutputTokens, jsonSchema, cache),
            messages: repairMessages(
              res.text,
              'Your previous reply was valid JSON but not accepted: ' + o.redactor.redact(problem.message).slice(0, 1_500) + ' Reply again with only the complete JSON object in the requested format.',
            ),
          };
          if (callSite !== 'fallback') callSite = 'repair';
          continue;
        }
        if (checked && problem && problem.count > checked.count) return { value: checked.value, io: record('valid') };
        return { value, io: record('valid') };
      }
      lastError = invalid ?? 'invalid output';
      if (call.status === 'error') {
        throw new YomoraiError('invalid_model_output', 'The ' + o.task + ' model did not return valid output after ' + calls.length + ' attempt(s): ' + lastError.slice(0, 300), {
          details: { io: record('invalid_model_output') },
        });
      }
      invalidRetries++;
      // MODEL-010: the repair carries the previous reply (redacted) as the assistant turn, and the validation
      // errors, which are our own text, as the next user turn.
      const repair = callSite === 'fallback' ? target.profile : (o.repair ?? target.profile);
      request = {
        ...shaped(guarded.request, repair, repair.maxOutputTokens, jsonSchema, cache),
        messages: repairMessages(res.text, 'Your previous reply was not accepted. Validation errors: ' + lastError.slice(0, 600) + '. Reply again with only a JSON object in the requested format.'),
      };
      if (callSite !== 'fallback') callSite = 'repair';
    }
  } catch (error) {
    // INTENT-008: a failed quote repair never loses the valid reply it was repairing.
    if (checked) return { value: checked.value, io: record('valid') };
    throw error;
  }
}
