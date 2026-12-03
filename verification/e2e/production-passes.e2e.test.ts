import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserProvider } from '@yomorai/core';
import { PRODUCTION_PASS_GAP_MS } from '@yomorai/engine';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { fixtureModel } from './fixture-model.ts';
import { reviewVariant, type VariantReview } from './review.ts';

/**
 * BROWSER-017: production's second pass overlaps the first, starting the gap after it, on a real browser against
 * the sample application, whose footer clock changes every second (CLASS-010). Production stays busy for a while
 * after its first pass has captured, as a slow production page would keep it, so that the second pass starts while
 * the first still runs.
 */

/** A timer may fire up to a millisecond early as Date.now() sees it; nothing else is allowed for. */
const TIMER_SLACK_MS = 2;
const HOLD_MS = PRODUCTION_PASS_GAP_MS + 800;

let inner: BrowserProvider;
const open: VariantReview[] = [];
beforeAll(() => {
  inner = localChromiumProvider();
});
afterAll(async () => {
  await Promise.all(open.map((r) => r.close()));
  await inner.close();
});

describe('production passes', () => {
  it('[BROWSER-017, CLASS-010, SCEN-008] pass 2 starts the gap after pass 1 and overlaps it, after its preview; the per-second clock is still not a change', async () => {
    const spans = new Map<string, { start: number; end: number }>();
    const browser: BrowserProvider = {
      name: inner.name,
      async execute(req) {
        const key = req.scenario.id + ':' + req.environment + ':' + (req.capture === 'variance' ? 2 : 1);
        const start = Date.now();
        const result = await inner.execute(req);
        if (req.environment === 'production' && req.capture !== 'variance') await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
        spans.set(key, { start, end: Date.now() });
        return result;
      },
      close: async () => {},
    };
    // The same build on both sides: only environmental differences may appear, and the clock is one of them.
    const r = await reviewVariant('noise-only', {
      browser,
      models: { reasoning: fixtureModel('noise-only') },
      config: { routes: { framework: 'react-router', include: [{ path: '/', critical: true }] } },
      only: { routes: ['/'] },
    });
    open.push(r);
    expect(r.outcome.status, r.outcome.reason).toBe('succeeded');
    const report = r.outcome.report!;
    const compared = report.scenarios.filter((s) => s.status === 'compared');
    expect(compared.length).toBeGreaterThan(0);
    for (const s of compared) {
      const preview = spans.get(s.id + ':preview:1')!;
      const first = spans.get(s.id + ':production:1')!;
      const second = spans.get(s.id + ':production:2')!;
      expect(second, s.id).toBeDefined();
      expect(first.start).toBeGreaterThanOrEqual(preview.end);
      expect(second.start - first.start).toBeGreaterThanOrEqual(PRODUCTION_PASS_GAP_MS - TIMER_SLACK_MS);
      expect(second.start).toBeLessThan(first.end);
    }
    const findings = report.findings;
    expect(findings.filter((f) => f.classification !== 'environmental_difference').map((f) => f.observation.kind + ': ' + f.observation.summary)).toEqual([]);
    expect(findings.some((f) => f.environmentalCause === 'masked_dynamic' || f.environmentalCause === 'self_variance') || report.maskedRegions.length > 0).toBe(true);
  }, 180_000);
});
