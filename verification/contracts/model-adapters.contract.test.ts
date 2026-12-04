import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  callBudgetMs,
  compilableSchema,
  completeJson,
  foldLength,
  grammarProblems,
  inferIntent,
  openAiCompatibleProvider,
  probeRole,
  providerForRole,
  RATE_LIMIT_DELAYS_MS,
  RETRY_AFTER_CAP_MS,
  retryAfterMs,
  resolveProfile,
  responseSchema,
  samplingFields,
  ScriptedModel,
  withPlanDefaults,
  type TaskContext,
} from '@yomorai/ai';
import {
  ClassificationModelOutput,
  defaultSamplingFor,
  DOCUMENTED_MODELS,
  IntentLinkModelOutput,
  IntentModelOutput,
  parseRepoConfig,
  RepoConfig,
  samplingParametersFor,
  VisualModelOutput,
  YomoraiError,
} from '@yomorai/schemas';
import type { ModelResponse as ModelResponseLike } from '@yomorai/core';
import { createRedactor } from '@yomorai/security';
import { z } from 'zod';
import { redPixels, reviewWithToken, TOKEN } from './image-redaction-harness.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';

/**
 * Contract tests against the documented OpenAI-compatible chat-completions
 * shape that DeepSeek and Workers AI both expose (docs/research/providers.md).
 * Responses are recorded shapes served by a fake fetch; no network is used.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function fakeApi(handlers: { models?: string[] | null; completion?: (body: Record<string, unknown>) => { status?: number; text?: string; body?: unknown } }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null;
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body });
    if (url.endsWith('/models')) {
      if (handlers.models === null) return new Response('not found', { status: 404 });
      return Response.json({ object: 'list', data: (handlers.models ?? []).map((id) => ({ id, object: 'model' })) });
    }
    const r = handlers.completion?.(body!) ?? {};
    if (r.status && r.status >= 400) return new Response(r.text ?? '{"error":{"message":"failed"}}', { status: r.status });
    return Response.json(r.body ?? { model: body!.model, choices: [{ message: { role: 'assistant', content: r.text ?? '{"ok": true}' } }], usage: { prompt_tokens: 21, completion_tokens: 7 } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

const provider = (api: ReturnType<typeof fakeApi>, model = 'deepseek-flash') =>
  openAiCompatibleProvider({ provider: 'deepseek', model, baseUrl: 'https://api.deepseek.com/', apiKey: 'key-123', fetch: api.fetch, sleep: async () => {} });

describe('OpenAI-compatible adapter', () => {
  it('[MODEL-001] sends the configured model, JSON mode and bearer key, and returns text with token usage', async () => {
    const api = fakeApi({});
    const r = await provider(api).complete({ system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], json: true, maxOutputTokens: 300 });
    expect(r).toEqual({ text: '{"ok": true}', model: 'deepseek-flash', usage: { inputTokens: 21, outputTokens: 7, cachedInputTokens: 0, reasoningTokens: 0 }, finishReason: 'stop', cached: false });
    const call = api.calls[0]!;
    expect(call.url).toBe('https://api.deepseek.com/chat/completions');
    expect(call.headers.authorization).toBe('Bearer key-123');
    expect(call.body).toMatchObject({ model: 'deepseek-flash', max_tokens: 300, temperature: 0, response_format: { type: 'json_object' } });
    expect(call.body!.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
    ]);
  });

  it('[MODEL-001] sends images as data-URI image_url parts', async () => {
    const api = fakeApi({});
    await provider(api).complete({
      system: 's',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) },
          ],
        },
      ],
      json: false,
      maxOutputTokens: 50,
    });
    const content = (api.calls[0]!.body!.messages as { content: unknown }[])[1]!.content as { type: string; image_url?: { url: string } }[];
    expect(content[0]).toEqual({ type: 'text', text: 'look' });
    expect(content[1]!.image_url!.url).toBe('data:image/png;base64,AQID');
    expect(api.calls[0]!.body).not.toHaveProperty('response_format');
  });

  it('[MODEL-001] changing the configured model id changes the model used, without code changes', async () => {
    const cfg = RepoConfig.parse(sampleConfig({ models: { reasoning: { provider: 'deepseek', model: 'deepseek-v4-pro' } } }));
    const api = fakeApi({});
    const p = await providerForRole(cfg.models.reasoning!, { secrets: { get: async (n) => (n === 'DEEPSEEK_API_KEY' ? 'k' : null) }, fetch: api.fetch });
    await p.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 });
    expect(api.calls[0]!.body!.model).toBe('deepseek-v4-pro');
    expect(p.model).toBe('deepseek-v4-pro');

    const visual = RepoConfig.parse(sampleConfig({ models: { visual: { provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' } } })).models.visual!;
    const w = await providerForRole(visual, { secrets: { get: async () => 'cf-token' }, fetch: api.fetch, cloudflareAccountId: 'acct1' });
    await w.complete({ system: 's', messages: [], json: false, maxOutputTokens: 10 });
    expect(api.calls[1]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/acct1/ai/v1/chat/completions');
  });

  it('[MODEL-001] refuses to build a provider without its key or endpoint, naming the secret but never a value', async () => {
    const role = RepoConfig.parse(sampleConfig({ models: { reasoning: { provider: 'deepseek', model: 'm', apiKeySecret: 'MY_KEY' } } })).models.reasoning!;
    await expect(providerForRole(role, { secrets: { get: async () => null } })).rejects.toThrow('MY_KEY');
    const custom = RepoConfig.parse(sampleConfig({ models: { reasoning: { provider: 'openai-compatible', model: 'm' } } })).models.reasoning!;
    await expect(providerForRole(custom, { secrets: { get: async () => 'k' } })).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('[MODEL-002] a model the provider no longer has fails as model_unavailable; nothing is substituted', async () => {
    const api = fakeApi({ completion: () => ({ status: 404, text: '{"error":{"message":"Model Not Exist"}}' }) });
    await expect(provider(api, 'retired-model').complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 })).rejects.toMatchObject({ code: 'model_unavailable', retryable: false });
    expect(api.calls).toHaveLength(1);
    const badRequest = fakeApi({ completion: () => ({ status: 400, text: '{"error":{"message":"The model `x` does not exist"}}' }) });
    await expect(provider(badRequest, 'x').complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 })).rejects.toMatchObject({ code: 'model_unavailable' });
  });

  it('[MODEL-002] probe reports a model missing from the provider list', async () => {
    const api = fakeApi({ models: ['deepseek-flash', 'deepseek-v4-pro'] });
    const caps = await probeRole(provider(api, 'deepseek-chat'), 'reasoning');
    expect(caps).toMatchObject({ ok: false, reachable: true, modelFound: false });
    expect(caps.detail).toContain('deepseek-chat');
  });

  it('[MODEL-002] probe verifies JSON output for reasoning and image input for visual', async () => {
    const api = fakeApi({ models: ['m'] });
    expect(await probeRole(provider(api, 'm'), 'reasoning')).toMatchObject({ ok: true, jsonOutput: true });
    const visual = await probeRole(provider(api, 'm'), 'visual');
    expect(visual).toMatchObject({ ok: true, imageInput: true, jsonOutput: true });
    const sentImage = api.calls.some((c) => JSON.stringify(c.body ?? {}).includes('data:image/png;base64,'));
    expect(sentImage).toBe(true);

    const noImages = fakeApi({ models: ['m'], completion: (b) => (JSON.stringify(b).includes('image_url') ? { status: 400, text: '{"error":{"message":"image input is not supported"}}' } : {}) });
    expect(await probeRole(provider(noImages, 'm'), 'visual')).toMatchObject({ ok: false, imageInput: false });
    const proseOnly = fakeApi({ models: ['m'], completion: () => ({ text: 'Sure! Here you go.' }) });
    expect(await probeRole(provider(proseOnly, 'm'), 'reasoning')).toMatchObject({ ok: false, jsonOutput: false });
  });

  it('[LIFE-005] rate limits and server errors are retryable; rejected keys are not', async () => {
    for (const status of [429, 500, 503]) {
      const api = fakeApi({ completion: () => ({ status }) });
      await expect(provider(api).complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 })).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    }
    const denied = fakeApi({ completion: () => ({ status: 401 }) });
    await expect(provider(denied).complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 })).rejects.toMatchObject({ code: 'not_authorized', retryable: false });
  });

  it('[MODEL-016] a rate limit (HTTP 429, or Workers AI 3021 in the body) is waited out with the bounded backoff, honouring a capped Retry-After, then reported as provider_unavailable', async () => {
    const limited = (status: number, body: string, retryAfter?: string) => new Response(body, { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
    const ok = () => Response.json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: '{"ok": true}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const run = async (responses: (() => Response)[]) => {
      const waits: number[] = [];
      let n = 0;
      const p = openAiCompatibleProvider({
        provider: 'workers-ai',
        model: 'm',
        baseUrl: 'https://api.example.com/ai/v1',
        apiKey: 'k-0123456789',
        fetch: (async () => responses[Math.min(n++, responses.length - 1)]!()) as unknown as typeof fetch,
        sleep: async (ms) => void waits.push(ms),
      });
      const result = await p.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 }).catch((e: unknown) => e);
      return { result, waits, calls: n };
    };
    // Rate limited twice, then answered: the backoff, or the provider's Retry-After when it says how long.
    const once = await run([() => limited(429, '{"errors":[{"code":3021,"message":"rate limiting"}]}'), () => limited(429, '', '2'), ok]);
    expect(once).toMatchObject({ result: { text: '{"ok": true}' }, waits: [RATE_LIMIT_DELAYS_MS[0], 2000], calls: 3 });
    // Workers AI's 3021 counts as a rate limit whatever the status; a Retry-After beyond the cap is capped.
    const coded = await run([() => limited(400, '{"success":false,"errors":[{"code": 3021,"message":"rate limiting: inference request per min rate reached"}]}', '3600'), ok]);
    expect(coded).toMatchObject({ waits: [RETRY_AFTER_CAP_MS], calls: 2 });
    // Still limited after every wait: provider_unavailable, retryable, without the body.
    const always = await run([() => limited(429, '{"secret":"echoed request"}')]);
    expect(always.calls).toBe(RATE_LIMIT_DELAYS_MS.length + 1);
    expect(always.waits).toEqual([...RATE_LIMIT_DELAYS_MS]);
    expect(always.result).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect((always.result as Error).message).not.toContain('echoed');
    // Other refusals are not waited out.
    const refused = await run([() => limited(400, '{"errors":[{"code":8007}]}')]);
    expect(refused).toMatchObject({ waits: [], calls: 1, result: { code: 'provider_unavailable' } });
    expect(retryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('Wed, 21 Oct 2015 07:27:55 GMT'))).toBe(5000);
    expect(retryAfterMs('soon')).toBeNull();
  });

  it('[MODEL-016] one deadline bounds a call: slow attempts and Retry-After waits together never pass the request timeout', async () => {
    let t = 0;
    const waits: number[] = [];
    let calls = 0;
    const p = openAiCompatibleProvider({
      provider: 'workers-ai',
      model: 'm',
      baseUrl: 'https://api.example.com/ai/v1',
      apiKey: 'k-0123456789',
      now: () => t,
      // Each attempt takes 20 s and is rate limited with a 10 s Retry-After.
      fetch: (async () => {
        calls++;
        t += 20_000;
        return new Response('', { status: 429, headers: { 'retry-after': '10' } });
      }) as unknown as typeof fetch,
      sleep: async (ms) => {
        waits.push(ms);
        t += ms;
      },
    });
    const error = (await p.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10, timeoutMs: 60_000 }).catch((e: unknown) => e)) as Error;
    // 20 s, wait 10 s, 20 s: 10 s left, too little for the next 10 s wait, so no third attempt.
    expect({ calls, waits, t }).toEqual({ calls: 2, waits: [10_000], t: 50_000 });
    expect(error).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(error.message).toBe('workers-ai is rate limited (HTTP 429) after 2 attempts; the next wait would pass the deadline of the call.');
  });

  it('[MODEL-016] no retry is made when the wait is longer than what is left of the deadline', async () => {
    const waits: number[] = [];
    let calls = 0;
    const p = openAiCompatibleProvider({
      provider: 'deepseek',
      model: 'm',
      baseUrl: 'https://api.example.com',
      apiKey: 'k-0123456789',
      fetch: (async () => {
        calls++;
        return new Response('', { status: 429, headers: { 'retry-after': '30' } });
      }) as unknown as typeof fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    const error = await p.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10, timeoutMs: 20_000 }).catch((e: unknown) => e);
    expect({ calls, waits }).toEqual({ calls: 1, waits: [] });
    expect(error).toMatchObject({ code: 'provider_unavailable', message: expect.stringContaining('deadline') });
  });

  it('[MODEL-016] an abort during a rate-limit wait ends the call at once', async () => {
    let calls = 0;
    const p = openAiCompatibleProvider({
      provider: 'deepseek',
      model: 'm',
      baseUrl: 'https://api.example.com',
      apiKey: 'k-0123456789',
      fetch: (async () => {
        calls++;
        return new Response('', { status: 429, headers: { 'retry-after': '25' } });
      }) as unknown as typeof fetch,
      // The real timer wait.
    });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    const error = await p.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10, signal: controller.signal }).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toBe(1);
    expect(error).toMatchObject({ code: 'provider_unavailable', message: 'deepseek request failed: AbortError' });
    // A sleep that ignores the signal is cut short all the same.
    const stubborn = openAiCompatibleProvider({
      provider: 'deepseek',
      model: 'm',
      baseUrl: 'https://api.example.com',
      apiKey: 'k-0123456789',
      fetch: (async () => new Response('', { status: 429, headers: { 'retry-after': '25' } })) as unknown as typeof fetch,
      sleep: () => new Promise<void>(() => {}),
    });
    const again = new AbortController();
    setTimeout(() => again.abort(), 20);
    await expect(stubborn.complete({ system: 's', messages: [], json: true, maxOutputTokens: 10, signal: again.signal })).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('[MODEL-004] an error never echoes the request or the key', async () => {
    const api = fakeApi({ completion: (b) => ({ status: 400, text: JSON.stringify({ error: { message: 'bad request', echoed: b } }) }) });
    const err = await provider(api)
      .complete({ system: 'SECRET-SYSTEM', messages: [], json: true, maxOutputTokens: 10 })
      .catch((e: Error) => e);
    expect((err as Error).message).not.toContain('SECRET-SYSTEM');
    expect((err as Error).message).not.toContain('key-123');
  });

  it('[MODEL-003] an empty completion is returned as empty text for the caller to reject', async () => {
    const api = fakeApi({ completion: (b) => ({ body: { model: b.model, choices: [{ message: { content: null } }], usage: { prompt_tokens: 5, completion_tokens: 0 } } }) });
    expect((await provider(api).complete({ system: 's', messages: [], json: true, maxOutputTokens: 10 })).text).toBe('');
  });
});

/* --------------------------------------------- model I/O hardening (MODEL-008 … MODEL-014) */

const okJson = '{"answer": "yes"}';
const Answer = z.strictObject({ answer: z.string() });
const profile = (over: Partial<Parameters<typeof completeJson>[0]['target']['profile']> = {}) => ({
  callSite: 'classify',
  effort: 'none',
  maxOutputTokens: 100,
  temperature: 0,
  structuredOutput: 'json_object' as const,
  timeoutMs: 10_000,
  retries: 1,
  ...over,
});
const call = (provider: ReturnType<typeof openAiCompatibleProvider>, over: Partial<Parameters<typeof completeJson>[0]> = {}) =>
  completeJson({
    task: 'classify findings',
    promptVersion: 'classify-v1',
    target: { provider, profile: profile() },
    request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], json: true, maxOutputTokens: 100 },
    schema: Answer,
    redactor: createRedactor([]),
    retention: 'metadata_only',
    ...over,
  });
const reply = (content: string | null, finish = 'stop', extra: Record<string, unknown> = {}) => ({
  body: { model: 'm', choices: [{ finish_reason: finish, message: { content, ...extra } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
});

describe('model I/O hardening against the chat-completions protocol', () => {
  it('[MODEL-008] through a real adapter, the request body carries no pixel of a token rendered on the page', async () => {
    const api = fakeApi({
      models: ['vision-m'],
      completion: (b) => {
        const text = JSON.stringify(b);
        const ids = [...text.matchAll(/Observation (O-\d+)/g)].map((m) => m[1]!);
        const refs = [...text.matchAll(/\\"(ev_[0-9a-z]+)\\"/g)].map((m) => m[1]!);
        return {
          text: JSON.stringify({
            descriptions: ids.map((id) => ({
              observationId: id,
              description: 'A banner appears.',
              location: 'top',
              component: null,
              severityEstimate: 'low',
              confidence: 0.5,
              evidenceRefs: refs.slice(0, 1),
            })),
          }),
        };
      },
    });
    const vision = openAiCompatibleProvider({ provider: 'openai-compatible', model: 'vision-m', baseUrl: 'https://models.example.com/v1', apiKey: 'k-0123456789', fetch: api.fetch });
    const outcome = await reviewWithToken(vision, { prices: { 'vision-m': { inputPerMTok: 0.1, outputPerMTok: 0.3 } } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const completions = api.calls.filter((c) => c.url.endsWith('/chat/completions'));
    expect(completions.length).toBeGreaterThan(0);
    for (const c of completions) {
      expect(JSON.stringify(c.body)).not.toContain(TOKEN);
      for (const m of c.body!.messages as { content: unknown }[]) {
        for (const part of Array.isArray(m.content) ? (m.content as { type: string; image_url?: { url: string } }[]) : []) {
          if (part.type !== 'image_url') continue;
          const bytes = Uint8Array.from(atob(part.image_url!.url.split(',')[1]!), (ch) => ch.charCodeAt(0));
          expect(redPixels(bytes)).toBe(0);
        }
      }
    }
  });

  it('[MODEL-009] a reply cut off by the output limit is not parsed; the repair doubles the limit and records the first as truncated', async () => {
    const limits: number[] = [];
    const api = fakeApi({ completion: (b) => (limits.push(b.max_tokens as number), limits.length === 1 ? reply('{"answer": "ye', 'length') : reply(okJson)) });
    const r = await call(provider(api));
    expect(r.value).toEqual({ answer: 'yes' });
    expect(limits).toEqual([100, 200]);
    expect(r.io.calls.map((c) => c.status)).toEqual(['truncated', 'ok']);
  });

  it('[MODEL-009] cut off again after the repair: no value is parsed, model_output_truncated', async () => {
    const api = fakeApi({ completion: () => reply('{"answer": "y', 'length') });
    const err = await call(provider(api)).catch((e: { code: string; details: { io: { outcome: string; calls: { status: string }[] } } }) => e);
    expect(err).toMatchObject({ code: 'model_output_truncated', details: { io: { outcome: 'model_output_truncated' } } });
    expect((err as { details: { io: { calls: { status: string }[] } } }).details.io.calls.map((c) => c.status)).toEqual(['truncated', 'truncated']);
  });

  it('[MODEL-009] a refusal or a content-filter stop is recorded as model_refused and never parsed', async () => {
    for (const r of [reply(null, 'stop', { refusal: 'I cannot help with that.' }), reply(okJson, 'content_filter')]) {
      const api = fakeApi({ completion: () => r });
      await expect(call(provider(api))).rejects.toMatchObject({ code: 'model_refused', details: { io: { outcome: 'model_refused' } } });
    }
  });

  it('[MODEL-010] the repair request carries the previous reply as the assistant turn and the validation errors', async () => {
    const bodies: Record<string, unknown>[] = [];
    const api = fakeApi({ completion: (b) => (bodies.push(b), bodies.length === 1 ? reply('{"verdict": "yes"}') : reply(okJson)) });
    const r = await call(provider(api), { repair: profile({ callSite: 'repair', maxOutputTokens: 150 }) });
    expect(r.value).toEqual({ answer: 'yes' });
    const messages = bodies[1]!.messages as { role: string; content: string }[];
    expect(messages.at(-2)).toEqual({ role: 'assistant', content: '{"verdict": "yes"}' });
    expect(messages.at(-1)!.role).toBe('user');
    expect(messages.at(-1)!.content).toContain('answer');
    expect(bodies[1]!.max_tokens).toBe(150);
    expect(r.io.calls.map((c) => [c.callSite, c.status])).toEqual([
      ['classify', 'retried'],
      ['repair', 'ok'],
    ]);
  });

  it('[MODEL-011] after the primary is unavailable through its attempts, the fallback answers and is named on the record', async () => {
    const primary = fakeApi({ completion: () => ({ status: 503 }) });
    const backup = fakeApi({ completion: () => reply(okJson) });
    const r = await call(provider(primary, 'primary-m'), { fallback: { provider: provider(backup, 'backup-m'), profile: profile({ callSite: 'fallback' }) } });
    expect(r.value).toEqual({ answer: 'yes' });
    expect(primary.calls.filter((c) => c.url.endsWith('/chat/completions'))).toHaveLength(2);
    expect(r.io.fallback).toEqual({ model: 'backup-m', provider: 'deepseek', reason: 'provider_unavailable' });
    expect(r.io.model).toBe('m');
    // Without a fallback, the failure stands; nothing is substituted silently.
    await expect(call(provider(fakeApi({ completion: () => ({ status: 503 }) }), 'primary-m'))).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('[MODEL-016] a structured call is bounded by its time budget, timeout × (1 + retries) per model, whatever mix of retries and repairs it makes', async () => {
    let t = 0;
    const timeouts: number[] = [];
    // A provider that honours the request timeout: each answer takes 6 s, or fails at the timeout when that is shorter.
    const slow = (name: string, answers: (() => ModelResponseLike | Error)[]) => ({
      provider: 'deepseek',
      model: name,
      probe: async () => ({ reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' }),
      complete: async (request: { timeoutMs?: number }) => {
        timeouts.push(request.timeoutMs!);
        if (request.timeoutMs! < 6_000) {
          t += request.timeoutMs!;
          throw new YomoraiError('provider_unavailable', 'deepseek request failed: TimeoutError', { retryable: true });
        }
        t += 6_000;
        const a = (answers.shift() ?? answers.at(-1) ?? (() => new Error('none')))();
        if (a instanceof Error) throw a;
        return a;
      },
    });
    const answer = (text: string, finishReason: 'stop' | 'length' = 'stop'): ModelResponseLike => ({
      text,
      model: 'm',
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningTokens: 0 },
      finishReason,
      cached: false,
    });
    const unavailable = () => new YomoraiError('provider_unavailable', 'deepseek is unavailable (HTTP 503).', { retryable: true });
    const p = profile({ timeoutMs: 10_000, retries: 1 });
    const run = (fallback?: { provider: ReturnType<typeof slow>; profile: ReturnType<typeof profile> }) =>
      completeJson({
        task: 'classify findings',
        promptVersion: 'classify-v1',
        // Unavailable, then cut off, then invalid, then invalid: each allowed by the counts alone (five attempts, 30 s).
        target: { provider: slow('primary-m', [unavailable, () => answer('{"answer"', 'length'), () => answer('nope'), () => answer('nope')]), profile: p },
        ...(fallback ? { fallback } : {}),
        request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], json: true, maxOutputTokens: 100 },
        schema: Answer,
        redactor: createRedactor([]),
        retention: 'metadata_only',
        now: () => t,
      });
    const error = await run().catch((e: unknown) => e);
    // 6 + 6 + 6 s, each attempt given what is left (at most the 10 s timeout); then 2 s left: the last attempt gets
    // those 2 s, fails at its timeout, and nothing follows.
    expect(timeouts).toEqual([10_000, 10_000, 8_000, 2_000]);
    expect(t).toBe(callBudgetMs(p));
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    // The fallback starts a budget of its own, so the whole call is bounded by the two budgets together.
    t = 0;
    timeouts.length = 0;
    const fp = profile({ callSite: 'fallback', timeoutMs: 8_000, retries: 0 });
    const r = await run({ provider: slow('backup-m', [() => answer(okJson)]), profile: fp });
    expect(r.value).toEqual({ answer: 'yes' });
    expect(timeouts).toEqual([10_000, 10_000, 8_000, 2_000, 8_000]);
    expect(t).toBeLessThanOrEqual(callBudgetMs(p) + callBudgetMs(fp));
  });

  it('[MODEL-016] a structured call the caller aborted is not tried again nor handed to the fallback', async () => {
    const controller = new AbortController();
    let primaryCalls = 0;
    let backupCalls = 0;
    const failing = (count: () => void) => ({
      provider: 'deepseek',
      model: 'm',
      probe: async () => ({ reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' }),
      complete: async () => {
        count();
        controller.abort();
        throw new YomoraiError('provider_unavailable', 'deepseek request failed: AbortError', { retryable: true });
      },
    });
    const error = await completeJson({
      task: 'classify findings',
      promptVersion: 'classify-v1',
      target: { provider: failing(() => primaryCalls++), profile: profile({ retries: 3 }) },
      fallback: { provider: failing(() => backupCalls++), profile: profile({ callSite: 'fallback' }) },
      request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], json: true, maxOutputTokens: 100, signal: controller.signal },
      schema: Answer,
      redactor: createRedactor([]),
      retention: 'metadata_only',
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect([primaryCalls, backupCalls]).toEqual([1, 0]);
  });

  it('[MODEL-013] through the gateway, requests opt into caching with the time to live, skip it under retention none, and a hit is recorded', async () => {
    const seen: Record<string, string>[] = [];
    const f = (async (_url: string, init: RequestInit = {}) => {
      seen.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify(reply(okJson).body), { headers: { 'content-type': 'application/json', 'cf-aig-cache-status': seen.length === 2 ? 'HIT' : 'MISS' } });
    }) as unknown as typeof fetch;
    const gateway = await providerForRole(
      { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' },
      { secrets: { get: async () => 'cf-token-0123456789' }, fetch: f, cloudflareAccountId: 'acct', gateway: { id: 'yomorai', cacheTtlSeconds: 3600 } },
    );
    const target = { provider: gateway, profile: profile({ effort: 'low' }) };
    const first = await call(gateway as ReturnType<typeof openAiCompatibleProvider>, { target, cacheTtlSeconds: 3600 });
    const second = await call(gateway as ReturnType<typeof openAiCompatibleProvider>, { target, cacheTtlSeconds: 3600 });
    expect(seen[0]!['cf-aig-cache-ttl']).toBe('3600');
    expect([first.io.cached, second.io.cached]).toEqual([false, true]);
    await call(gateway as ReturnType<typeof openAiCompatibleProvider>, { target, cacheTtlSeconds: 3600, retention: 'none' });
    expect(seen[2]!['cf-aig-skip-cache']).toBe('true');
    expect(seen[2]!['cf-aig-cache-ttl']).toBeUndefined();
  });

  it('[MODEL-014] effort maps to the parameter each model documents; json_schema sends the schema; an undocumented effort is refused before sending', async () => {
    const bodies: Record<string, unknown>[] = [];
    const api = fakeApi({ completion: (b) => (bodies.push(b), reply(okJson)) });
    const mk = (model: string) => openAiCompatibleProvider({ provider: 'workers-ai', model, baseUrl: 'https://api.example.com/ai/v1', apiKey: 'k-0123456789', fetch: api.fetch });
    await call(mk('@cf/qwen/qwen3.8-27b'), { target: { provider: mk('@cf/qwen/qwen3.8-27b'), profile: profile({ effort: 'low', structuredOutput: 'json_schema' }) } });
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'low', response_format: { type: 'json_schema', json_schema: { name: 'classify_findings', strict: true } } });
    await call(mk('@cf/google/gemma-4-26b-a4b-it'), { target: { provider: mk('@cf/google/gemma-4-26b-a4b-it'), profile: profile({ effort: 'none' }) } });
    expect(bodies[1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    expect(bodies[1]).not.toHaveProperty('reasoning_effort');
    const before = bodies.length;
    await expect(call(mk('@cf/zai-org/glm-5.3'), { target: { provider: mk('@cf/zai-org/glm-5.3'), profile: profile({ effort: 'none' }) } })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(call(mk('some-undocumented-model'), { target: { provider: mk('some-undocumented-model'), profile: profile({ effort: 'low' }) } })).rejects.toMatchObject({ code: 'invalid_config' });
    expect(bodies.length).toBe(before);
  });

  it('[MODEL-014] every call records the profile it used on its model I/O record', async () => {
    const config = RepoConfig.parse({ ...sampleConfig(), models: { reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' }, profiles: { intent: { maxOutputTokens: 900 } } } });
    const p = resolveProfile(config.models, 'intent', '@cf/qwen/qwen3.8-27b');
    expect(p).toEqual({ callSite: 'intent', effort: 'low', maxOutputTokens: 900, temperature: 0, structuredOutput: 'json_schema', timeoutMs: 90_000, retries: 1 });
    const model = new ScriptedModel('@cf/qwen/qwen3.8-27b', [JSON.stringify({ summary: 's', items: [], uncertainty: { level: 'low', reasons: [] } })]);
    const ctx: TaskContext = { provider: model, redactor: createRedactor([]), maxRetries: 1, retention: 'metadata_only', maxOutputTokens: 100, profile: p };
    const r = await inferIntent(ctx, {
      pr: { repository: 'a/b', number: 1, title: 't', body: 'b', labels: [], author: 'x', baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), isFork: false, isDraft: false, files: [] },
      knownRoutes: [],
      directRoutes: [],
    });
    expect(r.io.profile).toEqual(p);
    expect(model.requests[0]).toMatchObject({ effort: 'low', maxOutputTokens: 900, temperature: 0, structuredOutput: 'json_schema' });
  });

  it('[MODEL-015] each plan default, with its default profile, is called with the parameters its documentation lists, and each call records the model id', async () => {
    for (const plan of ['free', 'paid'] as const) {
      const models = withPlanDefaults(RepoConfig.parse(sampleConfig()).models, plan);
      for (const [site, role] of [
        ['visual', models.visual!],
        ['classify', models.reasoning!],
        ['intent', models.reasoning!],
      ] as const) {
        const bodies: Record<string, unknown>[] = [];
        const api = fakeApi({ completion: (b) => (bodies.push(b), reply(okJson)) });
        const p = await providerForRole(role, { secrets: { get: async () => 'cf-token-0123456789' }, fetch: api.fetch, cloudflareAccountId: 'acct' });
        const prof = resolveProfile(models, site, role.model);
        const r = await call(p as ReturnType<typeof openAiCompatibleProvider>, { target: { provider: p, profile: prof } });
        expect(bodies[0]!.model, plan + ' ' + site).toBe(role.model);
        expect(bodies[0]!.response_format).toMatchObject({ type: 'json_schema' });
        if (role.model.includes('gemma')) expect(bodies[0]!.chat_template_kwargs).toEqual({ enable_thinking: false });
        else if (DOCUMENTED_MODELS[role.model]!.reasoning === null) {
          // A model that does not reason gets no reasoning field at all.
          expect(prof.effort).toBe('none');
          expect(bodies[0]).not.toHaveProperty('reasoning_effort');
          expect(bodies[0]).not.toHaveProperty('chat_template_kwargs');
        } else expect(bodies[0]!.reasoning_effort).toBe(prof.effort);
        // MODEL-017: the model's recommended sampling, and only the fields it accepts.
        expect(bodies[0]!.temperature).toBe(prof.temperature);
        expect(bodies[0]!.top_p).toBe(prof.topP);
        expect(bodies[0]!.top_k).toBe(prof.topK);
        expect(r.io.calls[0]!.model).toBe('m');
        expect(r.io.profile.effort).toBe(prof.effort);
      }
    }
  });
});

/* --------------------------------------------- reply schemas grammar engines compile (MODEL-018) */

describe('reply schemas sent as json_schema', () => {
  const SITES = { intent: IntentModelOutput, visual: VisualModelOutput, classify: ClassificationModelOutput, intent_link: IntentLinkModelOutput } as const;
  const proposal = (observationId: string) => ({
    observationId,
    classification: 'confirmed_regression',
    severity: 'low',
    confidence: 0.5,
    intentRef: null,
    explanation: 'e',
    recommendedAction: 'r',
    evidenceRefs: [],
  });
  const classify = (model: ScriptedModel) =>
    completeJson({
      task: 'classify findings',
      promptVersion: 'classify-v2',
      target: { provider: model, profile: profile({ structuredOutput: 'json_schema' }) },
      request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], json: true, maxOutputTokens: 100 },
      schema: ClassificationModelOutput,
      redactor: createRedactor([]),
      retention: 'metadata_only',
    });

  it('[MODEL-018] no call site sends a keyword combination xgrammar refuses; the unprojected schemas did', () => {
    for (const [site, schema] of Object.entries(SITES)) {
      const raw = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
      expect(grammarProblems(raw).length, site + ' before the projection').toBeGreaterThan(0);
      expect(grammarProblems(responseSchema(site, schema).schema), site).toEqual([]);
    }
    // The ids keep their length, folded into the pattern; the intent's route keeps its pattern without the unknown format.
    const sent = responseSchema('classify', ClassificationModelOutput).schema as { properties: { proposals: { items: { properties: Record<string, unknown> } } } };
    expect(sent.properties.proposals.items.properties.observationId).toEqual({ type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,64}$' });
    const intent = JSON.stringify(responseSchema('intent', IntentModelOutput).schema);
    expect(intent).not.toContain('starts_with');
    expect(intent).toContain(JSON.stringify({ type: 'string', pattern: '^\\/.*' }));
  });

  it('[MODEL-018] the projection only drops or folds what engines refuse, and finds keywords by position, not by property name', () => {
    const schema = {
      type: 'object',
      properties: {
        pattern: { type: 'string', pattern: '^(a|b)+$', minLength: 2, maxLength: 9 },
        format: { type: 'string', format: 'email', maxLength: 50 },
        n: { type: 'number', multipleOf: 0.5, minimum: 0 },
        tags: { type: 'array', items: { type: 'string', format: 'starts_with' }, uniqueItems: true, minItems: 1 },
        map: { type: 'object', propertyNames: { pattern: '^x', maxLength: 3 }, additionalProperties: { type: 'string' } },
        plain: { type: 'string', minLength: 1, maxLength: 5 },
      },
      required: ['pattern'],
      additionalProperties: false,
    };
    expect(grammarProblems(schema).map((p) => p.path + ' ' + p.problem)).toEqual([
      '#/properties/pattern pattern with minLength/maxLength',
      '#/properties/format format with minLength/maxLength',
      '#/properties/n multipleOf',
      '#/properties/tags uniqueItems',
      '#/properties/tags/items format "starts_with"',
      '#/properties/map propertyNames with a pattern and minLength/maxLength',
      // The name schema has no type, and its string keywords are refused there too.
      '#/properties/map/propertyNames pattern with minLength/maxLength',
    ]);
    const out = compilableSchema(schema);
    expect(grammarProblems(out)).toEqual([]);
    expect(out.properties).toEqual({
      pattern: { type: 'string', pattern: '^(a|b)+$' },
      format: { type: 'string', format: 'email' },
      n: { type: 'number', minimum: 0 },
      tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
      map: { type: 'object', additionalProperties: { type: 'string' } },
      plain: { type: 'string', minLength: 1, maxLength: 5 },
    });
    // The input is not modified.
    expect(schema.properties.pattern.minLength).toBe(2);
    expect(foldLength('^[a-z]+$', 3, 8)).toBe('^[a-z]{3,8}$');
    expect(foldLength('^[a-z]*$', undefined, 8)).toBe('^[a-z]{0,8}$');
    expect(foldLength('^\\d+$', 1, undefined)).toBe('^\\d{1,}$');
    expect(foldLength('^a[b-c]+$', 1, 8)).toBeNull();
  });

  it('[MODEL-018, MODEL-003] the reply is still validated by the full schema: a malformed or over-long id is invalid output', async () => {
    for (const id of ['O 001', 'O'.repeat(65)]) {
      const reply = JSON.stringify({ proposals: [proposal(id)] });
      const model = new ScriptedModel('@cf/google/gemma-4-26b-a4b-it', [reply, reply]);
      await expect(classify(model)).rejects.toMatchObject({ code: 'invalid_model_output' });
      expect(model.requests[0]!.jsonSchema!.schema).toEqual(responseSchema('classify findings', ClassificationModelOutput).schema);
      expect(grammarProblems(model.requests[0]!.jsonSchema!.schema)).toEqual([]);
    }
    const r = await classify(new ScriptedModel('m', [JSON.stringify({ proposals: [proposal('O-001')] })]));
    expect(r.value.proposals[0]!.observationId).toBe('O-001');
  });
});

/* ------------------------------------------------------------ sampling (MODEL-017) */

describe('recommended sampling per model', () => {
  const MISTRAL = '@cf/mistralai/mistral-small-3.1-24b-instruct';
  const workersAi = (model: string, api: ReturnType<typeof fakeApi>) =>
    openAiCompatibleProvider({ provider: 'workers-ai', model, baseUrl: 'https://api.example.com/ai/v1', apiKey: 'k-0123456789', fetch: api.fetch });

  it('[MODEL-017] the catalogue records each recommendation with its source, only in fields the provider accepts', () => {
    for (const d of Object.values(DOCUMENTED_MODELS)) {
      if (d.unverified || !d.sampling) continue;
      // The vendor's page, or the measurement in this repository that chose otherwise.
      expect(d.sampling.source, d.id).toMatch(/^(https:\/\/|openspec\/changes\/[a-z-]+\/design\.md$)/);
      if (!d.sampling.source.startsWith('https://')) expect(existsSync(new URL('../../' + d.sampling.source, import.meta.url)), d.id).toBe(true);
      if (d.sampling.topP !== undefined) expect(samplingParametersFor(d.id), d.id).toContain('top_p');
      if (d.sampling.topK !== undefined) expect(samplingParametersFor(d.id), d.id).toContain('top_k');
    }
    // Mistral's model card: "a relatively low temperature, such as temperature=0.15".
    expect(DOCUMENTED_MODELS[MISTRAL]!.sampling).toMatchObject({ temperature: 0.15, source: 'https://huggingface.co/mistralai/Mistral-Small-3.1-24B-Instruct-2503' });
    // A model outside the catalogue accepts the chat-completions protocol's own fields and has no recommendation.
    expect(samplingParametersFor('some-undocumented-model')).toEqual(['temperature', 'top_p']);
    expect(defaultSamplingFor('some-undocumented-model')).toEqual({ temperature: 0 });
  });

  it("[MODEL-017] a profile without sampling uses the model's recommendation; each field set in configuration replaces it; the call records what it used", async () => {
    const own = RepoConfig.parse({ ...sampleConfig(), models: { visual: { provider: 'workers-ai', model: MISTRAL } } });
    expect(resolveProfile(own.models, 'visual', MISTRAL)).toMatchObject({ temperature: 0.15 });
    expect(resolveProfile(own.models, 'visual', MISTRAL)).not.toHaveProperty('topP');
    expect(resolveProfile(own.models, 'visual', 'deepseek-flash')).toMatchObject({ temperature: 0 });
    const set = RepoConfig.parse({ ...sampleConfig(), models: { visual: { provider: 'workers-ai', model: MISTRAL }, profiles: { visual: { temperature: 0, topP: 0.9, topK: 40 } } } });
    const p = resolveProfile(set.models, 'visual', MISTRAL);
    expect(p).toMatchObject({ temperature: 0, topP: 0.9, topK: 40 });
    const bodies: Record<string, unknown>[] = [];
    const api = fakeApi({ completion: (b) => (bodies.push(b), reply(okJson)) });
    const r = await call(workersAi(MISTRAL, api), { target: { provider: workersAi(MISTRAL, api), profile: p } });
    expect(bodies[0]).toMatchObject({ temperature: 0, top_p: 0.9, top_k: 40 });
    expect(r.io.profile).toMatchObject({ temperature: 0, topP: 0.9, topK: 40 });
  });

  it('[MODEL-017] top_p and top_k are sent only when set, and a field the model is not recorded to accept is refused before anything is sent', async () => {
    const bodies: Record<string, unknown>[] = [];
    const api = fakeApi({ completion: (b) => (bodies.push(b), reply(okJson)) });
    await call(workersAi(MISTRAL, api), { target: { provider: workersAi(MISTRAL, api), profile: profile({ temperature: 0.15 }) } });
    expect(bodies[0]).toMatchObject({ temperature: 0.15 });
    expect(bodies[0]).not.toHaveProperty('top_p');
    expect(bodies[0]).not.toHaveProperty('top_k');
    expect(samplingFields('deepseek-flash', { temperature: 0.3, topP: 0.8 })).toEqual({ temperature: 0.3, top_p: 0.8 });
    const before = bodies.length;
    await expect(call(provider(api, 'deepseek-flash'), { target: { provider: provider(api, 'deepseek-flash'), profile: profile({ topK: 20 }) } })).rejects.toMatchObject({ code: 'invalid_config' });
    expect(bodies.length).toBe(before);
  });

  it('[MODEL-017] configuration refuses top_k for a model not recorded to accept it, and values outside the documented ranges', () => {
    const parse = (models: Record<string, unknown>) => {
      const r = parseRepoConfig({ ...sampleConfig(), models });
      return r.ok ? [] : r.issues.map((i) => i.path + ': ' + i.message);
    };
    expect(parse({ reasoning: { provider: 'deepseek', model: 'deepseek-flash' }, profiles: { classify: { topK: 20 } } }).join()).toContain('is not documented to accept top_k');
    expect(parse({ reasoning: { provider: 'deepseek', model: 'deepseek-flash' }, profiles: { classify: { topP: 0.9 } } })).toEqual([]);
    expect(parse({ visual: { provider: 'workers-ai', model: MISTRAL }, profiles: { visual: { topK: 20, topP: 0.95 } } })).toEqual([]);
    expect(parse({ visual: { provider: 'workers-ai', model: MISTRAL }, profiles: { visual: { topP: 0 } } })).not.toEqual([]);
    expect(parse({ visual: { provider: 'workers-ai', model: MISTRAL }, profiles: { visual: { topP: 1.5 } } })).not.toEqual([]);
    expect(parse({ visual: { provider: 'workers-ai', model: MISTRAL }, profiles: { visual: { topK: 0 } } })).not.toEqual([]);
  });
});
