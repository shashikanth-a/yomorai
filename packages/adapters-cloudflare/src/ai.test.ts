import { describe, expect, it } from 'vitest';
import { completeJson } from '@yomorai/ai';
import { createRedactor } from '@yomorai/security';
import { YomoraiError } from '@yomorai/schemas';
import { z } from 'zod';
import { WORKERS_AI_RETRY_DELAYS_MS, workersAiErrorCode, workersAiProvider } from './ai.ts';

const request = { system: 's', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] }], maxOutputTokens: 10 };
const ok = { response: '{"a":1}', usage: { prompt_tokens: 1, completion_tokens: 1 } };
const failing = (errors: Error[]) => {
  const calls: number[] = [];
  return {
    calls,
    binding: {
      run: async () => {
        calls.push(calls.length);
        const e = errors.shift();
        if (e) throw e;
        return ok;
      },
    },
  };
};
const named = (message: string) => Object.assign(new Error(message), { name: 'AiError' });

describe('Workers AI errors', () => {
  it('[MODEL-016] only the numeric code of an error is kept, never the rest of its message', () => {
    expect(workersAiErrorCode(named('3040: Capacity temporarily exceeded, please try again.'))).toBe('3040');
    expect(workersAiErrorCode(named('AiError: 5021: The estimated number of input tokens exceeded the context window'))).toBe('5021');
    expect(workersAiErrorCode(named('network connection lost'))).toBeNull();
  });

  it('[MODEL-016] a transient refusal is tried again after a wait, and then succeeds', async () => {
    const waits: number[] = [];
    const { binding, calls } = failing([named('3040: Capacity temporarily exceeded')]);
    const r = await workersAiProvider(binding, 'm', { sleep: async (ms) => void waits.push(ms) }).complete(request);
    expect(r.text).toBe('{"a":1}');
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([WORKERS_AI_RETRY_DELAYS_MS[0]]);
  });

  it('[MODEL-016] a transient refusal that persists is reported with its code after a bounded number of attempts', async () => {
    const { binding, calls } = failing(Array.from({ length: WORKERS_AI_RETRY_DELAYS_MS.length + 1 }, () => named('3040: secret request text')));
    const error = await workersAiProvider(binding, 'm', { sleep: async () => {} })
      .complete(request)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(YomoraiError);
    expect((error as YomoraiError).code).toBe('provider_unavailable');
    expect((error as YomoraiError).message).toBe('Workers AI request failed: AiError (code 3040)');
    expect((error as YomoraiError).message).not.toContain('secret');
    expect(calls).toHaveLength(WORKERS_AI_RETRY_DELAYS_MS.length + 1);
  });

  it('[MODEL-016] a refused input (5xxx) is not tried again', async () => {
    const { binding, calls } = failing([named('5021: context window exceeded')]);
    const error = (await workersAiProvider(binding, 'm', { sleep: async () => {} })
      .complete(request)
      .catch((e: unknown) => e)) as YomoraiError;
    expect(error.code).toBe('provider_unavailable');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('code 5021');
    expect(calls).toHaveLength(1);
  });

  it('[MODEL-016] a programming error is not tried again', async () => {
    const { binding, calls } = failing([new TypeError('x is not a function')]);
    const error = (await workersAiProvider(binding, 'm', { sleep: async () => {} })
      .complete(request)
      .catch((e: unknown) => e)) as YomoraiError;
    expect(error.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('[MODEL-016] only documented transient codes are tried again: a too-large request or a blocked account is not', async () => {
    for (const code of ['3006', '3023', '3036', '8007']) {
      const { binding, calls } = failing([named(code + ': refused')]);
      const error = (await workersAiProvider(binding, 'm', { sleep: async () => {} })
        .complete(request)
        .catch((e: unknown) => e)) as YomoraiError;
      expect([code, error.retryable, calls.length]).toEqual([code, false, 1]);
    }
    for (const code of ['3040', '3007', '3008', '3021']) {
      const { binding, calls } = failing([named(code + ': try again')]);
      await workersAiProvider(binding, 'm', { sleep: async () => {} }).complete(request);
      expect([code, calls.length]).toEqual([code, 2]);
    }
  });

  it('[MODEL-016] the per-minute rate limit (3021) is waited out with the bounded backoff, then reported without the message', async () => {
    const limited = () => named('3021: rate limiting: inference request per min rate reached');
    const waits: number[] = [];
    const once = failing([limited(), limited()]);
    await workersAiProvider(once.binding, 'm', { sleep: async (ms) => void waits.push(ms) }).complete(request);
    expect(once.calls).toHaveLength(3);
    expect(waits).toEqual([WORKERS_AI_RETRY_DELAYS_MS[0], WORKERS_AI_RETRY_DELAYS_MS[1]]);
    const always = failing(Array.from({ length: WORKERS_AI_RETRY_DELAYS_MS.length + 1 }, limited));
    const error = (await workersAiProvider(always.binding, 'm', { sleep: async () => {} })
      .complete(request)
      .catch((e: unknown) => e)) as YomoraiError;
    expect([error.code, error.retryable, error.message]).toEqual(['provider_unavailable', true, 'Workers AI request failed: AiError (code 3021)']);
    expect(always.calls).toHaveLength(WORKERS_AI_RETRY_DELAYS_MS.length + 1);
  });

  it('[MODEL-016] one deadline bounds a call: slow attempts and waits never pass the request timeout, and a wait that does not fit is not made', async () => {
    let t = 0;
    const waits: number[] = [];
    let calls = 0;
    // Each attempt takes 5 s and is refused for lack of capacity.
    const binding = {
      run: async () => {
        calls++;
        t += 5_000;
        throw named('3040: Capacity temporarily exceeded');
      },
    };
    const provider = workersAiProvider(binding, 'm', { now: () => t, sleep: async (ms) => void (waits.push(ms), (t += ms)) });
    const error = (await provider.complete({ ...request, timeoutMs: 20_000 }).catch((e: unknown) => e)) as YomoraiError;
    // 5 s, wait 1 s, 5 s, wait 4 s, 5 s: 0 s left, too little for the 15 s wait.
    expect({ calls, waits, t }).toEqual({ calls: 3, waits: [1_000, 4_000], t: 20_000 });
    expect([error.code, error.retryable, error.message]).toEqual(['provider_unavailable', true, 'Workers AI request failed: AiError (code 3040); the next wait would pass the deadline of the call']);
  });

  it('[MODEL-016] an attempt that outlasts the deadline is abandoned at the deadline', async () => {
    const binding = { run: () => new Promise<never>(() => {}) };
    const started = Date.now();
    const error = (await workersAiProvider(binding, 'm')
      .complete({ ...request, timeoutMs: 50 })
      .catch((e: unknown) => e)) as YomoraiError;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect([error.code, error.message]).toEqual(['provider_unavailable', 'Workers AI request failed: TimeoutError']);
  });

  it('[MODEL-016] an abort during a wait ends the call at once', async () => {
    const { binding, calls } = failing([named('3040: Capacity temporarily exceeded'), named('3040: Capacity temporarily exceeded')]);
    const controller = new AbortController();
    const started = Date.now();
    // The 1 s wait after the first refusal is a real timer; the abort comes 20 ms into it.
    setTimeout(() => controller.abort(), 20);
    const error = (await workersAiProvider(binding, 'm')
      .complete({ ...request, signal: controller.signal })
      .catch((e: unknown) => e)) as YomoraiError;
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toHaveLength(1);
    expect([error.code, error.message]).toEqual(['provider_unavailable', 'Workers AI request failed: AbortError']);
  });
});

describe('Workers AI sampling', () => {
  it('[MODEL-017] the binding input carries temperature, top_p and top_k as set, and a field the model is not recorded to accept is refused unsent', async () => {
    const inputs: Record<string, unknown>[] = [];
    const binding = { run: async (_model: string, input: Record<string, unknown>) => (inputs.push(input), ok) };
    const mistral = workersAiProvider(binding, '@cf/mistralai/mistral-small-3.1-24b-instruct');
    await mistral.complete({ ...request, temperature: 0.15 });
    expect(inputs[0]).toMatchObject({ temperature: 0.15, max_completion_tokens: 10 });
    expect(inputs[0]).not.toHaveProperty('top_p');
    expect(inputs[0]).not.toHaveProperty('top_k');
    await mistral.complete({ ...request, temperature: 0.6, topP: 0.95, topK: 20 });
    expect(inputs[1]).toMatchObject({ temperature: 0.6, top_p: 0.95, top_k: 20 });
    await expect(workersAiProvider(binding, 'some-undocumented-model').complete({ ...request, topK: 20 })).rejects.toMatchObject({ code: 'invalid_config' });
    expect(inputs).toHaveLength(2);
  });
});

describe('Workers AI reasoning that uses the whole output limit', () => {
  // As qwen3.8-27b answered live on 2026-12-04 at 1,216 output tokens: the reasoning in `message.reasoning`, no content.
  const cutOff = {
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null, reasoning: 'The user wants the intent of this pull request...' } }],
    usage: { prompt_tokens: 1510, completion_tokens: 1216, total_tokens: 2726 },
  };
  const answered = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"answer":"ok"}', reasoning: 'Done.' } }], usage: { prompt_tokens: 1510, completion_tokens: 1900 } };

  it('[MODEL-014] [MODEL-009] a reply whose reasoning used the whole limit is reported as cut off with empty text, not as a missing answer, and the reasoning is never the answer', async () => {
    const res = await workersAiProvider({ run: async () => cutOff }, '@cf/qwen/qwen3.8-27b').complete({ ...request, maxOutputTokens: 1216 });
    expect(res).toMatchObject({ text: '', finishReason: 'length', usage: { inputTokens: 1510, outputTokens: 1216 } });
    // A result with no message at all is still not an answer.
    await expect(workersAiProvider({ run: async () => ({ choices: [] }) }, '@cf/qwen/qwen3.8-27b').complete(request)).rejects.toMatchObject({ code: 'invalid_model_output' });
  });

  it('[MODEL-014] [MODEL-009] such a reply is repaired once with double the limit, and the repaired answer is used', async () => {
    const limits: unknown[] = [];
    const replies = [cutOff, answered];
    const provider = workersAiProvider({ run: async (_m, input) => (limits.push(input.max_completion_tokens), replies.shift()) }, '@cf/qwen/qwen3.8-27b');
    const profile = { callSite: 'intent' as const, effort: 'low', maxOutputTokens: 1216, temperature: 0, structuredOutput: 'json_object' as const, timeoutMs: 10_000, retries: 1 };
    const out = await completeJson({
      task: 'infer intent',
      promptVersion: 'intent-v1',
      target: { provider, profile },
      request: { ...request, json: true, maxOutputTokens: 1216 },
      schema: z.strictObject({ answer: z.string() }),
      redactor: createRedactor([]),
      retention: 'metadata_only',
    });
    expect(out.value).toEqual({ answer: 'ok' });
    expect(limits).toEqual([1216, 2432]);
    expect(out.io.calls.map((c) => c.status)).toEqual(['truncated', 'ok']);
  });
});
