import { effortParameters, finishReasonOf, responseFormat, samplingFields } from '@yomorai/ai';
import type { ModelCapabilities, ModelContent, ModelProvider, ModelRequest, ModelResponse } from '@yomorai/core';
import { YomoraiError } from '@yomorai/schemas';

/** The Workers AI binding (`ai` in the Wrangler configuration), as far as this adapter is concerned. */
export interface WorkersAiBindingLike {
  run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/**
 * Chat-completions style content parts. An image is an `image_url` part
 * carrying a base64 data URI.
 * https://developers.cloudflare.com/ai/models/@cf/google/gemma-4-26b-a4b-it/sync-input.json
 */
function toContent(content: ModelContent[]): unknown {
  if (content.every((c) => c.type === 'text')) return content.map((c) => (c as { text: string }).text).join('\n\n');
  return content.map((c) => (c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image_url', image_url: { url: 'data:' + c.mediaType + ';base64,' + toBase64(c.data) } }));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * The text of a Workers AI answer, whichever of the two documented shapes it has. A chat-completions message whose
 * `content` is null has no answer text yet: a reasoning model (`qwen3.8-27b` on 2026-12-04) whose reasoning, returned
 * in `message.reasoning` and counted in `completion_tokens`, used the whole output limit answers with
 * `finish_reason: "length"` and `content: null`. That is an answer cut off by the limit, with empty text, so the
 * caller repairs it with a larger limit (MODEL-009); it is not a missing answer. The reasoning is never the answer.
 */
function textOf(result: unknown): string | null {
  if (!isObject(result)) return null;
  if (typeof result.response === 'string') return result.response;
  if (isObject(result.response)) return JSON.stringify(result.response);
  const choice = Array.isArray(result.choices) ? result.choices[0] : null;
  const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
  if (!message) return null;
  if (typeof message.content === 'string') return message.content;
  return message.content === null || message.content === undefined ? '' : null;
}

// A 1x1 transparent PNG, used only to check that a model accepts image input.
const PROBE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * A model served through the Workers AI binding (MODEL-001). Optional: the
 * REST adapter in `@yomorai/ai` is the default and behaves the same on every
 * host; this one saves an API token when the Worker has the binding.
 * The model id always comes from configuration.
 */
/**
 * The numeric code of a Workers AI error ("3040: Capacity temporarily exceeded" → "3040"). Only the code is kept:
 * the rest of the message may echo the request.
 */
export function workersAiErrorCode(error: unknown): string | null {
  const m = /(?:^|\b)([1-9]\d{3})\s*:/.exec(error instanceof Error ? error.message : String(error));
  return m ? m[1]! : null;
}

/**
 * MODEL-016: the documented codes that pass (3040 out of capacity, 3007 timeout, 3008 aborted) and errors without a
 * code may succeed on another attempt; every other code rejects the request or the account (3006 too large, 3036
 * daily limit, 5xxx input), and a programming error (TypeError, RangeError, SyntaxError) is not the provider's.
 * https://developers.cloudflare.com/workers-ai/platform/errors/
 * 3021 is not in that table; observed live on 2026-12-04 as HTTP 429 "rate limiting: inference request per min rate
 * reached" under about six parallel calls on one model: the per-minute limit of
 * https://developers.cloudflare.com/workers-ai/platform/limits/, which passes, so it is tried again too.
 */
const TRANSIENT_CODES = new Set(['3040', '3007', '3008', '3021']);
const transient = (error: unknown, code: string | null): boolean =>
  code !== null ? TRANSIENT_CODES.has(code) : !(error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError);

/** MODEL-016: waits before the second and third attempt at a call Workers AI refused for a transient reason. */
export const WORKERS_AI_RETRY_DELAYS_MS = [1_000, 4_000, 15_000] as const;

export function workersAiProvider(binding: WorkersAiBindingLike, model: string, opts: { gateway?: { id: string }; sleep?: (ms: number) => Promise<void> } = {}): ModelProvider {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  async function run(input: Record<string, unknown>, cache?: ModelRequest['cache']): Promise<unknown> {
    // MODEL-013: through the AI Gateway when one is configured; retention `none` skips its cache.
    const gateway = opts.gateway && cache ? { gateway: { id: opts.gateway.id, ...('skip' in cache ? { skipCache: true } : { skipCache: false, cacheTtl: cache.ttlSeconds }) } } : undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        return gateway ? await binding.run(model, input, gateway) : await binding.run(model, input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/no such model|model.{0,30}not found|unknown model|5007/i.test(message)) {
          throw new YomoraiError('model_unavailable', 'Model "' + model + '" is not available from Workers AI.');
        }
        const code = workersAiErrorCode(error);
        const passing = transient(error, code);
        // MODEL-016: a transient refusal is tried again, a bounded number of times, before it is reported.
        if (passing && attempt < WORKERS_AI_RETRY_DELAYS_MS.length) {
          await sleep(WORKERS_AI_RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        // The message may echo the request, so only its kind and code are kept.
        const kind = error instanceof Error ? error.name : 'error';
        throw new YomoraiError('provider_unavailable', 'Workers AI request failed: ' + kind + (code ? ' (code ' + code + ')' : '') + (passing ? '' : '; the request was refused'), {
          retryable: passing,
          details: { providerCode: code, attempts: attempt + 1 },
        });
      }
    }
  }

  async function complete(request: ModelRequest): Promise<ModelResponse> {
    const result = await run(
      {
        messages: [{ role: 'system', content: request.system }, ...request.messages.map((m) => ({ role: m.role, content: toContent(m.content) }))],
        max_completion_tokens: request.maxOutputTokens,
        // MODEL-017: temperature, and top_p / top_k only for a model that accepts them.
        ...samplingFields(model, request),
        // The platform does not guarantee the format; the caller validates the output itself.
        ...responseFormat(request),
        // MODEL-014: the documented reasoning control, or nothing.
        ...effortParameters(model, request.effort),
      },
      request.cache,
    );
    const text = textOf(result);
    if (text === null) throw new YomoraiError('invalid_model_output', 'Workers AI returned an answer without text for model "' + model + '".');
    const usage = isObject(result) && isObject(result.usage) ? result.usage : {};
    const details = (k: string) => (isObject(usage[k]) ? (usage[k] as Record<string, unknown>) : {});
    const choice =
      isObject(result) && Array.isArray(result.choices) && isObject(result.choices[0]) ? (result.choices[0] as { finish_reason?: string; message?: { refusal?: string | null } }) : undefined;
    return {
      text,
      model,
      usage: {
        inputTokens: num(usage.prompt_tokens),
        outputTokens: num(usage.completion_tokens),
        cachedInputTokens: num(details('prompt_tokens_details').cached_tokens),
        reasoningTokens: num(details('completion_tokens_details').reasoning_tokens),
      },
      finishReason: finishReasonOf(choice),
      cached: false,
    };
  }

  async function probe(): Promise<ModelCapabilities> {
    const caps: ModelCapabilities = { reachable: false, modelFound: false, imageInput: false, jsonOutput: false, detail: '' };
    const ask = (content: unknown, json: boolean) => run({ messages: [{ role: 'user', content }], max_completion_tokens: 16, ...(json ? { response_format: { type: 'json_object' } } : {}) });
    try {
      await ask('Reply with the word ok.', false);
      caps.reachable = true;
      caps.modelFound = true;
    } catch (error) {
      const unavailable = error instanceof YomoraiError && error.code === 'model_unavailable';
      return { ...caps, reachable: unavailable, detail: error instanceof Error ? error.message : 'request failed' };
    }
    caps.jsonOutput = await ask('Reply with the JSON object {"ok": true}.', true).then(
      (r) => textOf(r) !== null,
      () => false,
    );
    caps.imageInput = await ask(
      [
        { type: 'text', text: 'Reply with the word ok.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PROBE_PNG } },
      ],
      false,
    ).then(
      () => true,
      () => false,
    );
    caps.detail = 'Workers AI binding';
    return caps;
  }

  return { provider: 'workers-ai', model, complete, probe };
}
