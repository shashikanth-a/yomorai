import type { FinishReason, ModelCapabilities, ModelContent, ModelProvider, ModelRequest, ModelResponse, SecretStore } from '@yomorai/core';
import { DOCUMENTED_MODELS, effortsFor, modelKeyIssue, modelKeyName, samplingParametersFor, YomoraiError, type ModelRole, type RepoConfig } from '@yomorai/schemas';

/**
 * Model adapters (MODEL-001, MODEL-002). All three supported providers speak
 * the OpenAI-compatible chat-completions protocol, so one adapter serves them
 * with different endpoints. Plain `fetch`, so it runs in Workers and Node.
 *
 * Nothing here decides which model exists: the model id comes from
 * configuration and `probe` asks the provider.
 */

export interface OpenAiCompatibleOptions {
  provider: string;
  model: string;
  /** Base URL ending before `/chat/completions`, e.g. https://api.deepseek.com */
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Extra body fields some hosts need. */
  extraBody?: Record<string, unknown>;
  /** MODEL-013: requests go through an AI Gateway, which honours the cache headers. */
  gateway?: boolean;
  /** MODEL-016: how a rate-limit wait is spent (tests pass a recorder). It may stop early when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** MODEL-016: the clock of a call's deadline (tests pass a fake one). */
  now?: () => number;
}

/** MODEL-016: waits before the second, third and fourth attempt at a rate-limited request. */
export const RATE_LIMIT_DELAYS_MS = [1_000, 4_000, 15_000] as const;
/** MODEL-016: the longest `Retry-After` honoured; a longer one is capped to this. */
export const RETRY_AFTER_CAP_MS = 30_000;

/** MODEL-016: a call's deadline when neither the request nor the adapter sets a timeout. */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/** A timer wait that ends early, and its timer cleared, when `signal` aborts. */
export const timerSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * MODEL-016: a wait between attempts that the caller's signal ends at once, whatever `sleep` does with it: it rejects
 * with the abort as soon as `signal` aborts.
 */
export async function waitUnlessAborted(sleep: (ms: number, signal?: AbortSignal) => Promise<void>, ms: number, signal: AbortSignal | undefined, aborted: () => Error): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) throw aborted();
  let onAbort = () => {};
  const stop = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms, signal), stop]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (signal.aborted) throw aborted();
}

/** The wait a `Retry-After` header asks for (seconds or an HTTP date), capped; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const v = header.trim();
  const ms = /^\d+(\.\d+)?$/.test(v) ? Number(v) * 1000 : Date.parse(v) - now;
  if (!Number.isFinite(ms)) return null;
  return Math.min(RETRY_AFTER_CAP_MS, Math.max(0, ms));
}

/**
 * MODEL-016: a rate limit passes: HTTP 429, or Workers AI's per-minute limit (code 3021, observed 2026-12-04 as HTTP
 * 429 "rate limiting: inference request per min rate reached") in the body whatever the status.
 */
const rateLimited = (status: number, body: string): boolean => status === 429 || /"code"\s*:\s*3021\b/.test(body);

/**
 * MODEL-014: the request fields a reasoning effort maps to, from the model's documentation. An effort the
 * model does not document is refused before anything is sent; `none` on a model without reasoning control
 * sends nothing.
 */
export function effortParameters(model: string, effort: string | undefined): Record<string, unknown> {
  // No effort asked for (a capability probe): nothing is sent and the model's default applies.
  if (effort === undefined) return {};
  const e = effort;
  if (!effortsFor(model).includes(e)) {
    throw new YomoraiError('invalid_config', 'Model "' + model + '" documents no reasoning effort "' + e + '" (accepted: ' + effortsFor(model).join(', ') + ').');
  }
  const control = DOCUMENTED_MODELS[model]?.reasoning;
  if (!control) return {};
  if (control.parameter === 'chat_template_kwargs.enable_thinking') return { chat_template_kwargs: { enable_thinking: e !== 'none' } };
  return { reasoning_effort: e };
}

/**
 * MODEL-017: the sampling fields of a request. `temperature` when set; `top_p` and `top_k` only when set, and
 * a field the model is not recorded to accept is refused before anything is sent, never dropped silently.
 */
export function samplingFields(model: string, request: Pick<ModelRequest, 'temperature' | 'topP' | 'topK'>): Record<string, number> {
  const out: Record<string, number> = {};
  if (request.temperature !== undefined) out.temperature = request.temperature;
  for (const [field, parameter] of [
    ['topP', 'top_p'],
    ['topK', 'top_k'],
  ] as const) {
    const value = request[field];
    if (value === undefined) continue;
    if (!samplingParametersFor(model).includes(parameter)) throw new YomoraiError('invalid_config', 'Model "' + model + '" is not documented to accept ' + parameter + '.');
    out[parameter] = value;
  }
  return out;
}

/** MODEL-014: the response format for a structured-output mode. */
export function responseFormat(request: Pick<ModelRequest, 'json' | 'structuredOutput' | 'jsonSchema'>): Record<string, unknown> {
  const mode = request.structuredOutput ?? (request.json ? 'json_object' : 'none');
  if (mode === 'none') return {};
  if (mode === 'json_schema' && request.jsonSchema)
    return { response_format: { type: 'json_schema', json_schema: { name: request.jsonSchema.name, schema: request.jsonSchema.schema, strict: true } } };
  return { response_format: { type: 'json_object' } };
}

/** MODEL-009: the finish reason as the chat-completions protocol reports it. */
export function finishReasonOf(choice: { finish_reason?: string | null; message?: { refusal?: string | null } } | undefined): FinishReason {
  if (choice?.message?.refusal) return 'refusal';
  switch (choice?.finish_reason) {
    case 'stop':
    case 'tool_calls':
    case undefined:
    case null:
      return 'stop';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

/** MODEL-013: the AI Gateway cache headers of a request. */
export function cacheHeaders(cache: ModelRequest['cache']): Record<string, string> {
  if (!cache) return {};
  if ('skip' in cache) return { 'cf-aig-skip-cache': 'true' };
  return { 'cf-aig-cache-ttl': String(Math.max(60, Math.floor(cache.ttlSeconds))) };
}

const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

function toApiContent(content: ModelContent[]): unknown {
  if (content.every((c) => c.type === 'text')) return content.map((c) => (c as { text: string }).text).join('\n\n');
  return content.map((c) => (c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image_url', image_url: { url: 'data:' + c.mediaType + ';base64,' + toBase64(c.data) } }));
}

// A 1x1 transparent PNG, used only to check that a model accepts image input.
const PROBE_PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));

export function openAiCompatibleProvider(o: OpenAiCompatibleOptions): ModelProvider {
  const doFetch = o.fetch ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + o.apiKey };
  const sleep = o.sleep ?? timerSleep;
  const now = o.now ?? Date.now;

  /**
   * One request, with MODEL-016's waits for a rate limit, under ONE deadline: the request's timeout (else the
   * adapter's). Each attempt may use what is left of it; a wait the deadline cannot fit is not made, and the call
   * fails as `provider_unavailable` saying so; the caller's signal ends a wait at once.
   */
  async function call(path: string, init: RequestInit, signal?: AbortSignal, extra: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<Response> {
    const deadline = now() + (extra.timeoutMs ?? o.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
    const failed = (name: string) => new YomoraiError('provider_unavailable', o.provider + ' request failed: ' + name, { retryable: true });
    let res: Response;
    let text = '';
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(Math.max(1, deadline - now()));
      try {
        res = await doFetch(base + path, { ...init, headers: { ...headers, ...(extra.headers ?? {}) }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (error) {
        throw failed(error instanceof Error ? error.name : 'network error');
      }
      if (res.ok) return res;
      // The body may echo the request; never put it in the error.
      text = (await res.text().catch(() => '')).slice(0, 2000);
      if (!rateLimited(res.status, text)) break;
      // MODEL-016: a rate limit is waited out, as the provider asks when it says how long, then reported.
      const limited = (why: string) =>
        new YomoraiError('provider_unavailable', o.provider + ' is rate limited (HTTP ' + res.status + ') after ' + (attempt + 1) + ' attempts' + why + '.', {
          retryable: true,
          details: { attempts: attempt + 1 },
        });
      if (attempt >= RATE_LIMIT_DELAYS_MS.length || signal?.aborted) throw limited('');
      const wait = retryAfterMs(res.headers.get('retry-after'), now()) ?? RATE_LIMIT_DELAYS_MS[attempt]!;
      if (wait >= deadline - now()) throw limited('; the next wait would pass the deadline of the call');
      await waitUnlessAborted(sleep, wait, signal, () => failed('AbortError'));
    }
    if (res.status === 404 || /model[^"]{0,40}(not found|does not exist|not exist|unknown)/i.test(text)) {
      throw new YomoraiError('model_unavailable', 'Model "' + o.model + '" is not available from ' + o.provider + ' (HTTP ' + res.status + ').');
    }
    if (res.status === 401 || res.status === 403) throw new YomoraiError('not_authorized', o.provider + ' rejected the API key (HTTP ' + res.status + ').');
    if (res.status === 429 || res.status >= 500) throw new YomoraiError('provider_unavailable', o.provider + ' is unavailable (HTTP ' + res.status + ').', { retryable: true });
    throw new YomoraiError('provider_unavailable', o.provider + ' refused the request (HTTP ' + res.status + ').');
  }

  async function complete(request: ModelRequest): Promise<ModelResponse> {
    const body = {
      model: o.model,
      messages: [{ role: 'system', content: request.system }, ...request.messages.map((m) => ({ role: m.role, content: toApiContent(m.content) }))],
      max_tokens: request.maxOutputTokens,
      temperature: request.temperature ?? 0,
      ...samplingFields(o.model, request),
      ...responseFormat(request),
      ...effortParameters(o.model, request.effort),
      ...(o.extraBody ?? {}),
    };
    // MODEL-013: only a gateway reads these headers; a request under retention `none` asks it not to cache.
    const res = await call('/chat/completions', { method: 'POST', body: JSON.stringify(body) }, request.signal, {
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      headers: o.gateway ? cacheHeaders(request.cache) : {},
    });
    const data = (await res.json()) as {
      model?: string;
      choices?: { finish_reason?: string | null; message?: { content?: string | null; refusal?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    const choice = data.choices?.[0];
    return {
      text: choice?.message?.content ?? '',
      model: data.model ?? o.model,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
      finishReason: finishReasonOf(choice),
      cached: o.gateway === true && (res.headers.get('cf-aig-cache-status') ?? '').toUpperCase() === 'HIT',
    };
  }

  async function probe(needs: { image?: boolean; json?: boolean } = {}): Promise<ModelCapabilities> {
    const out: ModelCapabilities = { reachable: false, modelFound: false, imageInput: false, jsonOutput: false, detail: '' };
    try {
      const res = await call('/models', { method: 'GET' });
      out.reachable = true;
      const data = (await res.json()) as { data?: { id?: string }[] };
      const ids = (data.data ?? []).map((m) => m.id).filter((x): x is string => typeof x === 'string');
      // Some hosts do not list models; an empty list is not evidence of absence.
      out.modelFound = ids.length === 0 ? true : ids.includes(o.model);
      if (!out.modelFound) {
        out.detail = 'model "' + o.model + '" is not in the provider\'s model list';
        return out;
      }
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'model_unavailable') {
        // No /models endpoint; fall through to a direct call.
        out.reachable = true;
        out.modelFound = true;
      } else {
        out.detail = error instanceof Error ? error.message : String(error);
        return out;
      }
    }
    try {
      if (needs.json) {
        const r = await complete({
          system: 'Reply with JSON only.',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Return the JSON object {"ok": true}.' }] }],
          json: true,
          maxOutputTokens: 200,
        });
        out.jsonOutput = /"ok"\s*:\s*true/.test(r.text);
        if (!out.jsonOutput) out.detail = 'the model did not return the requested JSON object';
      }
      if (needs.image) {
        await complete({
          system: 'Answer in one word.',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Is an image attached? Answer yes or no.' },
                { type: 'image', mediaType: 'image/png', data: PROBE_PNG },
              ],
            },
          ],
          json: false,
          maxOutputTokens: 200,
        });
        out.imageInput = true;
      }
    } catch (error) {
      if (error instanceof YomoraiError && error.code === 'model_unavailable') out.modelFound = false;
      out.detail = error instanceof Error ? error.message : String(error);
    }
    return out;
  }

  const provider: ProbingProvider = { provider: o.provider, model: o.model, complete, probe: () => probe(), probeFor: probe };
  return provider;
}

/** A provider that can be probed for specific capabilities. */
export interface ProbingProvider extends ModelProvider {
  probeFor(needs: { image?: boolean; json?: boolean }): Promise<ModelCapabilities>;
}

export const DEFAULT_ENDPOINTS = {
  deepseek: 'https://api.deepseek.com',
} as const;

export interface ProviderEnvironment {
  secrets: SecretStore;
  fetch?: typeof fetch;
  /** Needed for the `workers-ai` provider outside a Worker binding. */
  cloudflareAccountId?: string;
}

/**
 * Build the provider for a configured role (MODEL-001). The role's model id,
 * endpoint and key name all come from configuration.
 */
export async function providerForRole(
  role: Pick<ModelRole, 'provider' | 'model' | 'endpoint' | 'apiKeySecret'>,
  env: ProviderEnvironment & { gateway?: RepoConfig['models']['gateway'] },
): Promise<ModelProvider> {
  // MODEL-019: checked again where the key is read, so a configuration that bypassed validation still cannot send it.
  const refused = modelKeyIssue(role);
  if (refused) throw new YomoraiError('invalid_config', 'models: ' + refused.message + '.');
  const keyName = modelKeyName(role);
  const apiKey = await env.secrets.get(keyName);
  if (!apiKey) throw new YomoraiError('invalid_config', 'Secret ' + keyName + ' is not set; it is needed for the ' + role.provider + ' model "' + role.model + '".');
  let baseUrl = role.endpoint;
  if (!baseUrl) {
    if (role.provider === 'deepseek') baseUrl = DEFAULT_ENDPOINTS.deepseek;
    else if (role.provider === 'workers-ai') {
      if (!env.cloudflareAccountId) throw new YomoraiError('invalid_config', 'The workers-ai provider needs a Cloudflare account id or an explicit endpoint.');
      // MODEL-013: through the configured AI Gateway when there is one, so identical requests can be cached.
      baseUrl = env.gateway
        ? 'https://gateway.ai.cloudflare.com/v1/' + env.cloudflareAccountId + '/' + env.gateway.id + '/workers-ai/v1'
        : 'https://api.cloudflare.com/client/v4/accounts/' + env.cloudflareAccountId + '/ai/v1';
    } else throw new YomoraiError('invalid_config', 'The openai-compatible provider needs an endpoint.');
  }
  return openAiCompatibleProvider({
    provider: role.provider,
    model: role.model,
    baseUrl,
    apiKey,
    fetch: env.fetch,
    ...(env.gateway && role.provider === 'workers-ai' && !role.endpoint ? { gateway: true } : {}),
  });
}

/** What each role must be able to do (MODEL-002). */
export const ROLE_NEEDS = { visual: { image: true, json: true }, reasoning: { json: true } } as const;

export async function probeRole(provider: ModelProvider, role: keyof typeof ROLE_NEEDS): Promise<ModelCapabilities & { ok: boolean }> {
  const withNeeds = provider as Partial<ProbingProvider> & ModelProvider;
  const caps = withNeeds.probeFor ? await withNeeds.probeFor(ROLE_NEEDS[role]) : await provider.probe();
  const needs: { image?: boolean; json?: boolean } = ROLE_NEEDS[role];
  const ok = caps.reachable && caps.modelFound && (!needs.image || caps.imageInput) && (!needs.json || caps.jsonOutput);
  return { ...caps, ok };
}
