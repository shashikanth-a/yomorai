import { describe, expect, it } from 'vitest';
import { readSpendView } from '@yomorai/core';
import { classifier, configWith, scriptedReview } from '../acceptance/scripted-review.ts';

/**
 * BUDGET-006 (critical): the spend ledger cannot be edited unnoticed. BUDGET-007 (critical): a model with
 * no price never runs, so an unknown model cannot get past the budget.
 */

describe('spend ledger and price table (adversarial)', () => {
  it('[BUDGET-006] an entry changed in storage is detected by audit verification, and the review totals are reported unverifiable', async () => {
    const c = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    const { engine, outcome } = await scriptedReview({ models: { reasoning: c.model } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const before = await readSpendView(engine.store, { kind: 'review', id: outcome.reviewId, period: null });
    expect(before.verified).toBe(true);
    expect(before.totals.totalMicros).toBeGreaterThan(0);
    const db = (engine.store as unknown as { db: { run(sql: string, p?: unknown[]): Promise<unknown> } }).db;
    // Someone with database access removes the guard and rewrites a model call to cost nothing.
    await db.run('DROP TRIGGER spend_no_update');
    await db.run("UPDATE spend_entries SET cost_micros = 0, doc = json_set(doc, '$.costMicros', 0) WHERE category = 'model'");
    expect((await engine.store.verifySpend()).ok).toBe(false);
    const after = await readSpendView(engine.store, { kind: 'review', id: outcome.reviewId, period: null });
    expect(after.verified).toBe(false);
  });

  it('[BUDGET-006] a removed entry is detected as well', async () => {
    const c = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    const { engine } = await scriptedReview({ models: { reasoning: c.model } });
    const db = (engine.store as unknown as { db: { run(sql: string): Promise<unknown> } }).db;
    await db.run('DROP TRIGGER spend_no_delete');
    await db.run('DELETE FROM spend_entries WHERE seq = 2');
    expect(await engine.store.verifySpend()).toMatchObject({ ok: false, brokenAtSeq: 2 });
  });

  it('[BUDGET-007] a model with no price in the table is never called; the review reports unpriced_operation', async () => {
    const c = classifier('brand-new-model', 'openai-compatible');
    const { engine, outcome } = await scriptedReview({ models: { reasoning: c.model } });
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('unpriced_operation');
    expect(c.model.requests).toHaveLength(0);
    expect((await engine.store.getReview(outcome.reviewId))!.failure).toMatchObject({ code: 'unpriced_operation' });
    // Nothing was spent, and no browser ran.
    expect(await engine.store.listSpend({ reviewId: outcome.reviewId })).toEqual([]);
  });

  it('[BUDGET-007] a fallback model with no price is refused just the same', async () => {
    const primary = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    const fallback = classifier('unpriced-fallback', 'openai-compatible');
    const { outcome } = await scriptedReview({ models: { reasoning: primary.model }, fallback: fallback.model });
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('unpriced_operation');
    expect(primary.model.requests).toHaveLength(0);
  });

  it('[BUDGET-007] a price for the model in the repository configuration lets it run, at that price', async () => {
    const c = classifier('brand-new-model', 'openai-compatible', { inputTokens: 1234, outputTokens: 0 });
    const config = configWith({
      budgets: { prices: { date: '2026-12-01', browserHourUsd: 0.09, perfRunnerHourUsd: 0.25, storageGbMonthUsd: 0.015, models: { 'brand-new-model': { inputPerMTok: 0.35, outputPerMTok: 1 } } } },
    });
    const { engine, outcome } = await scriptedReview({ config, models: { reasoning: c.model } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    // The classification call reported 1,234 input tokens and no output: 431.9 micro-dollars, rounded up.
    const calls = (await engine.store.listSpend({ reviewId: outcome.reviewId })).filter((e) => e.purpose === 'classify');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map((e) => [e.costMicros, e.priceTableVersion])).toEqual(calls.map(() => [432, '2026-12-04.1+config-2026-12-01']));
  });
});
