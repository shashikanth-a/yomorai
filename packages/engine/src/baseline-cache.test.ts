import { describe, expect, it } from 'vitest';
import { BUILTIN_VIEWPORTS, RepoConfig } from '@yomorai/schemas';
import { baselineCacheKey, productionCommitNow, type CacheKeyInput } from './baseline-cache.ts';

const config = RepoConfig.parse({
  version: 1,
  environments: {
    production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
    preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
  },
});

const base: CacheKeyInput = {
  repository: 'acme/shop',
  productionCommit: 'a'.repeat(40),
  scenario: { route: '/', viewport: 'desktop-1440', steps: [{ action: 'navigate', path: '/' }], productionStopBefore: null },
  viewport: BUILTIN_VIEWPORTS['desktop-1440']!,
  browserVersion: '131.0',
  authProfile: 'none',
  analysis: config.analysis,
  guard: { origins: ['https://app.example.com'], safeRequests: [], ignoredRequests: [] },
  pass: 1,
};

describe('production-baseline cache key', () => {
  it('[STORE-006, BROWSER-014, SCEN-012] is stable for identical inputs and changes with every component of the key, the device pixel ratio and the guard lists included', async () => {
    const key = await baselineCacheKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await baselineCacheKey({ ...base })).toBe(key);
    const variants: Partial<CacheKeyInput>[] = [
      { repository: 'acme/other' },
      { productionCommit: 'c'.repeat(40) },
      {
        scenario: {
          ...base.scenario,
          steps: [
            { action: 'navigate', path: '/' },
            { action: 'click', target: { role: 'button', name: 'Buy' } },
          ],
        },
      },
      { scenario: { ...base.scenario, productionStopBefore: 1 } },
      { scenario: { ...base.scenario, viewport: 'mobile-390' } },
      { viewport: { ...base.viewport, deviceScaleFactor: 3 } },
      { browserVersion: '132.0' },
      { authProfile: 'shopper@k1:2026-11-30T10:00:00.000Z' },
      { analysis: { ...config.analysis, visual: { ...config.analysis.visual, masks: [{ selector: '.carousel', reason: 'rotates' }] } } },
      { guard: { origins: ['https://app.example.com', 'https://cdn.example.com'], safeRequests: [], ignoredRequests: [] } },
      { guard: { origins: ['https://app.example.com'], safeRequests: [{ method: 'POST', url: 'https://app.example.com/api/search*', reason: 'read-only' }], ignoredRequests: [] } },
      { guard: { origins: ['https://app.example.com'], safeRequests: [], ignoredRequests: [{ method: 'POST', url: 'https://app.example.com/api/telemetry*', reason: 'analytics' }] } },
      { pass: 2 },
    ];
    const keys = await Promise.all(variants.map((v) => baselineCacheKey({ ...base, ...v })));
    expect(new Set([key, ...keys]).size).toBe(variants.length + 1);
  });

  it('[STORE-006] production is re-read through its build identifier; without one nothing can be verified', async () => {
    const fetcher = (async (url: string) =>
      new Response(url.endsWith('/build-id') ? JSON.stringify({ sha: 'c'.repeat(40) }) : 'no', { status: url.endsWith('/build-id') ? 200 : 404 })) as unknown as typeof fetch;
    expect(await productionCommitNow(fetcher, 'https://app.example.com', '/build-id')).toBe('c'.repeat(40));
    expect(await productionCommitNow(fetcher, 'https://app.example.com', undefined)).toBeNull();
    expect(await productionCommitNow(fetcher, 'https://app.example.com', '/missing')).toBeNull();
  });
});
