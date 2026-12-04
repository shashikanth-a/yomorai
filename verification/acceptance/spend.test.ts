import { describe, expect, it } from 'vitest';
import { formatMicros, monthKey, PRICE_TABLE, priceBook, readSpendView, spendView, spendViewOf, type SpendSummary } from '@yomorai/core';
import { SPEND_NOTICE } from '@yomorai/schemas';
import { classifier, scriptedReview } from './scripted-review.ts';

describe('spend ledger', () => {
  it('[BUDGET-006] every model call and every metered operation of a review has a priced entry, and the review cost is their sum', async () => {
    const c = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    const { engine, outcome } = await scriptedReview({ models: { reasoning: c.model } });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const entries = await engine.store.listSpend({ reviewId: outcome.reviewId });
    const models = entries.filter((e) => e.category === 'model');
    expect(models.map((e) => e.purpose).sort()).toEqual(['classify', 'intent']);
    for (const e of models) {
      expect(e).toMatchObject({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', effort: 'low', status: 'ok', cached: false, priceTableVersion: '2026-12-04.1' });
      expect(e.tokens!.input).toBeGreaterThan(0);
      expect(e.latencyMs).not.toBeNull();
      expect(e.profile).toMatchObject({ effort: 'low', structuredOutput: 'json_schema' });
    }
    expect(new Set(entries.map((e) => e.category))).toEqual(new Set(['model', 'browser', 'storage']));
    const total = entries.reduce((n, e) => n + e.costMicros, 0);
    expect(Math.round(outcome.report!.costUsd! * 1_000_000)).toBe(total);
    // Settlement used the same entries: the review's budget scope committed exactly that.
    expect(Math.round(engine.ledger.usage('review:' + outcome.reviewId)!.committedUsd * 1_000_000)).toBe(total);
    expect(engine.ledger.usage('review:' + outcome.reviewId)!.reservedUsd).toBe(0);
  });

  it('[BUDGET-006] a call cut off and repaired leaves two entries, truncated and ok, and the settled amount is their sum', async () => {
    const c = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    let cut = false;
    const inner = c.model.complete.bind(c.model);
    c.model.complete = async (r) => {
      const res = await inner(r);
      if (!r.system.includes('state what this pull request intends') && !cut) {
        cut = true;
        return { ...res, text: res.text.slice(0, 10), finishReason: 'length' as const };
      }
      return res;
    };
    const { engine, outcome } = await scriptedReview({ models: { reasoning: c.model } });
    const classify = (await engine.store.listSpend({ reviewId: outcome.reviewId })).filter((e) => e.purpose === 'classify');
    expect(classify.map((e) => e.status)).toEqual(['truncated', 'ok']);
    const settled = classify.map((e) => Math.round(engine.ledger.snapshot().reservations[e.opId]!.settled));
    expect(settled).toEqual(classify.map((e) => e.costMicros));
  });
});

describe('spend visibility', () => {
  it('[BUDGET-008] a review view lists each model call and totals by category, model and stage, with the price table date and the estimate notice', async () => {
    const c = classifier('@cf/qwen/qwen3.8-27b', 'workers-ai');
    const { engine, outcome } = await scriptedReview({ models: { reasoning: c.model } });
    const view = await readSpendView(engine.store, { kind: 'review', id: outcome.reviewId, period: null });
    expect(view.notice).toBe(SPEND_NOTICE);
    expect(view.notice).toMatch(/estimate/i);
    expect(view.notice).toMatch(/billing is authoritative/);
    expect(view.priceTable).toEqual({ version: '2026-12-04.1', date: '2026-12-04' });
    expect(view.verified).toBe(true);
    expect(view.modelCalls.map((m) => m.purpose).sort()).toEqual(['classify', 'intent']);
    expect(Object.keys(view.totals.byCategory).sort()).toEqual(['browser', 'model', 'storage']);
    expect(Object.keys(view.totals.byModel)).toEqual(['@cf/qwen/qwen3.8-27b']);
    expect(view.totals.byStage.classify).toBeGreaterThan(0);
    const repo = await readSpendView(engine.store, { kind: 'repository', id: 'acme/shop', period: monthKey(Date.now()) });
    expect(repo.modelCalls).toEqual([]);
    // Per day and per month.
    const all = await readSpendView(engine.store, { kind: 'installation', id: 'local', period: null });
    expect(Object.values(all.byMonth).reduce((a, b) => a + b, 0)).toBe(all.totals.totalMicros);
    expect(Object.values(all.byDay).reduce((a, b) => a + b, 0)).toBe(all.totals.totalMicros);
    expect(formatMicros(1234)).toBe('$0.001234');
    expect(spendView({ scope: { kind: 'review', id: 'r', period: null }, entries: [], verified: true }).totals.totalMicros).toBe(0);
  });

  it('[BUDGET-008] a view names the price table versions its entries were priced with, each with its own date, never the current date beside an older version', () => {
    const scope = { kind: 'repository' as const, id: 'acme/shop', period: null };
    const summary = (priceTableVersions: string[]): SpendSummary => ({
      totalMicros: 10,
      entries: priceTableVersions.length,
      byCategory: {},
      byModel: {},
      byStage: {},
      byDay: {},
      byMonth: {},
      priceTableVersions,
    });
    const view = (versions: string[]) => spendViewOf({ scope, summary: summary(versions), modelEntries: [], verified: true }).priceTable;
    // The current table's version starts with its date: that is what dates an older entry's version.
    expect(PRICE_TABLE.version.startsWith(PRICE_TABLE.date + '.')).toBe(true);
    // Entries priced by an older table: its version with its own date, not today's table's.
    expect(view(['2026-12-01.1'])).toEqual({ version: '2026-12-01.1', date: '2026-12-01' });
    expect(view([PRICE_TABLE.version])).toEqual({ version: PRICE_TABLE.version, date: PRICE_TABLE.date });
    // A range over two tables says so, and pairs each version with its own date, in the same order.
    expect(view(['2026-12-01.1', PRICE_TABLE.version])).toEqual({ version: 'mixed versions: 2026-12-01.1, ' + PRICE_TABLE.version, date: '2026-12-01, ' + PRICE_TABLE.date });
    // Prices from a repository's configuration are dated by that configuration.
    const configured = priceBook({ date: '2026-11-20', models: {}, browserHourUsd: 0.09, perfRunnerHourUsd: 0.25, storageGbMonthUsd: 0.015 });
    expect(view([configured.version])).toEqual({ version: configured.version, date: '2026-11-20' });
    // A version that names no date is not given one.
    expect(view(['legacy'])).toEqual({ version: 'legacy', date: 'unknown' });
    // No entries: the current table.
    expect(view([])).toEqual({ version: PRICE_TABLE.version, date: PRICE_TABLE.date });
    // Entries in hand take the same path.
    expect(spendView({ scope, entries: [], verified: true, book: { version: '2026-12-01.1', date: '2026-12-01' } }).priceTable).toEqual({ version: '2026-12-01.1', date: '2026-12-01' });
  });
});
