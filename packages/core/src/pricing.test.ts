import { describe, expect, it } from 'vitest';
import { DOCUMENTED_MODELS } from '@yomorai/schemas';
import { assertPriced, meterMicros, modelCallMicros, modelPrice, PRICE_TABLE, priceBook } from './pricing.ts';

describe('dated price table', () => {
  it('[BUDGET-007] costs are integer micro-dollars, each entry rounded up: 1,234 input tokens at $0.35 per million cost 432', () => {
    expect(modelCallMicros({ inputPerMTokMicros: 350_000, outputPerMTokMicros: 0, source: 'x' }, { input: 1234, cachedInput: 0, output: 0, reasoning: 0 })).toBe(432);
    // An entry is rounded once: 0.4 + 0.4 micro-dollars is 1, not two components rounded up to 1 each.
    expect(modelCallMicros({ inputPerMTokMicros: 400_000, outputPerMTokMicros: 400_000, source: 'x' }, { input: 1, cachedInput: 0, output: 1, reasoning: 0 })).toBe(1);
    expect(Number.isInteger(meterMicros(PRICE_TABLE, 'browser', 1234))).toBe(true);
  });

  it('[BUDGET-007] cached input is charged at the cached rate, reasoning is part of the output, zero usage costs nothing', () => {
    const qwen = assertPriced(PRICE_TABLE, 'workers-ai', '@cf/qwen/qwen3.8-27b');
    // 1,000,000 input of which 400,000 cached: 600,000 × 0.45 + 400,000 × 0.05 = $0.29.
    expect(modelCallMicros(qwen, { input: 1_000_000, cachedInput: 400_000, output: 0, reasoning: 0 })).toBe(290_000);
    // Reasoning tokens are already in the output count the provider reports; they are not charged twice.
    expect(modelCallMicros(qwen, { input: 0, cachedInput: 0, output: 1000, reasoning: 800 })).toBe(modelCallMicros(qwen, { input: 0, cachedInput: 0, output: 1000, reasoning: 0 }));
    expect(modelCallMicros(qwen, { input: 0, cachedInput: 0, output: 0, reasoning: 0 })).toBe(0);
    expect(meterMicros(PRICE_TABLE, 'storage', 0)).toBe(0);
    // A browser hour is $0.09; one second rounds up to the next micro-dollar.
    expect(meterMicros(PRICE_TABLE, 'browser', 3_600_000)).toBe(90_000);
    expect(meterMicros(PRICE_TABLE, 'browser', 1000)).toBe(25);
  });

  it('[BUDGET-007] the table is dated and versioned with its sources; the free allocation is noted, not subtracted; no gpt-oss', () => {
    expect(PRICE_TABLE.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(PRICE_TABLE.version).toContain(PRICE_TABLE.date);
    expect(PRICE_TABLE.sources).toContain('https://developers.cloudflare.com/workers-ai/platform/pricing/');
    expect(PRICE_TABLE.freeAllocation).toContain('10,000 neurons per day');
    for (const p of Object.values(PRICE_TABLE.models)) {
      expect(Number.isInteger(p.inputPerMTokMicros) && Number.isInteger(p.outputPerMTokMicros)).toBe(true);
      expect(p.source).toMatch(/^https:\/\//);
    }
    expect(Object.keys(PRICE_TABLE.models).join()).not.toMatch(/gpt-oss/i);
    // Repository prices replace the defaults they name, and the version says so.
    const own = priceBook({ date: '2026-12-05', browserHourUsd: 0.1, perfRunnerHourUsd: 0.2, storageGbMonthUsd: 0.02, models: { 'my-model': { inputPerMTok: 0.35, outputPerMTok: 1 } } });
    expect(own.version).toBe(PRICE_TABLE.version + '+config-2026-12-05');
    expect(modelPrice(own, 'openai-compatible', 'my-model')).toMatchObject({ inputPerMTokMicros: 350_000 });
  });

  it("[BUDGET-007] the Workers AI rows are the model catalogue's prices: mistral-small-3.1 at $0.351 / $0.555 per million tokens", () => {
    const priced = Object.values(DOCUMENTED_MODELS).filter((d) => d.price);
    expect(priced.map((d) => d.id)).toContain('@cf/mistralai/mistral-small-3.1-24b-instruct');
    for (const d of priced) {
      const p = assertPriced(PRICE_TABLE, 'workers-ai', d.id);
      expect([p.inputPerMTokMicros, p.outputPerMTokMicros, p.cachedInputPerMTokMicros], d.id).toEqual([
        Math.round(d.price!.inputPerMTok * 1e6),
        Math.round(d.price!.outputPerMTok * 1e6),
        d.price!.cachedInputPerMTok === undefined ? undefined : Math.round(d.price!.cachedInputPerMTok * 1e6),
      ]);
      expect(d.verifiedOn <= PRICE_TABLE.date, d.id).toBe(true);
    }
    expect(assertPriced(PRICE_TABLE, 'workers-ai', '@cf/mistralai/mistral-small-3.1-24b-instruct')).toMatchObject({ inputPerMTokMicros: 351_000, outputPerMTokMicros: 555_000 });
    // Every verified catalogue model has a price, so a default can never be an unpriced operation.
    for (const d of Object.values(DOCUMENTED_MODELS).filter((x) => !x.unverified)) expect(d.price, d.id).toBeDefined();
  });

  it('[BUDGET-007] an unpriced model is refused with unpriced_operation; in-process replays cost nothing', () => {
    expect(() => assertPriced(PRICE_TABLE, 'openai-compatible', 'unknown-model')).toThrow(expect.objectContaining({ code: 'unpriced_operation' }));
    expect(modelPrice(PRICE_TABLE, 'scripted', 'anything')).toMatchObject({ inputPerMTokMicros: 0, outputPerMTokMicros: 0 });
  });
});
