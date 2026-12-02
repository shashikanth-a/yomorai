import { describe, expect, it } from 'vitest';
import { decideRequest, isSafeListed, isTelemetry, requestLabel, wouldBeGuardedInProduction, type GuardPolicy } from './guard.ts';

const prod: GuardPolicy = {
  environment: 'production',
  allowedOrigins: ['https://app.example.com'],
  safeRequests: [{ method: 'POST', url: 'https://app.example.com/api/search*', reason: 'read-only search' }],
};
const prev: GuardPolicy = { environment: 'preview', allowedOrigins: ['https://preview.example.com'], safeRequests: [] };
const req = (method: string, url: string, isMainFrameNavigation = false) => ({ method, url, isMainFrameNavigation });

describe('telemetry (SCEN-012)', () => {
  const withIgnored: GuardPolicy = { ...prod, ignoredRequests: [{ method: 'POST', url: 'https://app.example.com/api/telemetry*', reason: 'our analytics' }] };

  it('[SCEN-012, SCEN-003] blocks Cloudflare Web Analytics and ignoredRequests (never sent) and marks them as telemetry', () => {
    for (const [r, policy] of [
      [req('POST', 'https://app.example.com/cdn-cgi/rum?'), prod],
      [req('POST', 'https://app.example.com/api/telemetry/v1'), withIgnored],
    ] as const) {
      expect(decideRequest(r, policy), r.url).toMatchObject({ action: 'block', by: 'production_guard', telemetry: true });
    }
  });

  it('[SCEN-012, SCEN-003] everything else that changes state is blocked without the telemetry mark, exactly as before', () => {
    for (const url of ['https://app.example.com/api/orders', 'https://app.example.com/cdn-cgi/rum-not', 'https://app.example.com/x/cdn-cgi/rum', 'https://app.example.com/api/telemetry/v1']) {
      const d = decideRequest(req('POST', url), prod);
      expect(d, url).toMatchObject({ action: 'block', by: 'production_guard' });
      expect('telemetry' in d && d.telemetry, url).toBeFalsy();
    }
    // ignoredRequests match method and URL exactly like safeRequests.
    expect(isTelemetry({ method: 'PUT', url: 'https://app.example.com/api/telemetry/v1' }, withIgnored.ignoredRequests)).toBe(false);
  });

  it('[SCEN-012, SCEN-008] a navigation (a form submission) is never telemetry, even on a listed path', () => {
    for (const url of ['https://app.example.com/api/telemetry/v1', 'https://app.example.com/cdn-cgi/rum']) {
      expect(isTelemetry({ method: 'POST', url, isNavigation: true }, withIgnored.ignoredRequests), url).toBe(false);
      const d = decideRequest({ method: 'POST', url, isMainFrameNavigation: true, isNavigation: true }, withIgnored);
      expect('telemetry' in d && d.telemetry, url).toBeFalsy();
    }
  });

  it('[SCEN-012] safe-listed requests are still sent, and preview is still never blocked', () => {
    expect(decideRequest(req('POST', 'https://app.example.com/api/search?q=mug'), withIgnored)).toEqual({ action: 'allow' });
    expect(decideRequest(req('POST', 'https://preview.example.com/cdn-cgi/rum?'), prev)).toEqual({ action: 'allow' });
  });

  it("[SCEN-012, SCEN-008] the preview's prediction does not stop production for telemetry, and still does for anything else", () => {
    const production = { productionOrigin: 'https://app.example.com', safeRequests: prod.safeRequests, ignoredRequests: withIgnored.ignoredRequests! };
    const previews = ['https://preview.example.com'];
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/cdn-cgi/rum?' }, previews, production)).toBe(false);
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/api/telemetry/x' }, previews, production)).toBe(false);
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/api/telemetry/x', isNavigation: true }, previews, production)).toBe(true);
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/api/orders' }, previews, production)).toBe(true);
  });

  it('[SCEN-013] names a request by method and path, never its query', () => {
    expect(requestLabel('post', 'https://app.example.com/api/orders?token=secret')).toBe('POST /api/orders');
    expect(requestLabel('DELETE', 'not a url?x=1')).toBe('DELETE not a url');
  });
});

describe('request guard', () => {
  it('[SCEN-003] blocks every state-changing method to production origins', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'CONNECT', 'PROPFIND', 'MADEUP']) {
      expect(decideRequest(req(m, 'https://app.example.com/api/orders'), prod), m).toMatchObject({ action: 'block', by: 'production_guard' });
    }
    for (const m of ['GET', 'HEAD', 'OPTIONS', 'get']) expect(decideRequest(req(m, 'https://app.example.com/api/orders'), prod), m).toEqual({ action: 'allow' });
  });

  it('[SCEN-003] lets through only the exact method and URL pattern on the safe-request allowlist', () => {
    expect(decideRequest(req('POST', 'https://app.example.com/api/search?q=mug'), prod)).toEqual({ action: 'allow' });
    expect(decideRequest(req('PUT', 'https://app.example.com/api/search?q=mug'), prod).action).toBe('block');
    expect(decideRequest(req('POST', 'https://app.example.com/api/orders?next=/api/search'), prod).action).toBe('block');
    expect(isSafeListed('POST', 'https://evil.example.net/api/search', prod.safeRequests)).toBe(false);
  });

  it('[SCEN-003] does not block preview, nor third-party requests from production pages', () => {
    expect(decideRequest(req('POST', 'https://preview.example.com/api/orders'), prev)).toEqual({ action: 'allow' });
    expect(decideRequest(req('POST', 'https://analytics.example.net/collect'), prod)).toEqual({ action: 'allow' });
  });

  it('[BROWSER-007] confines top-level navigation to the allowlist in both environments', () => {
    expect(decideRequest(req('GET', 'https://evil.example.net/', true), prev)).toMatchObject({ action: 'block', by: 'navigation_allowlist' });
    expect(decideRequest(req('GET', 'https://app.example.com.evil.example.net/', true), prod).action).toBe('block');
    expect(decideRequest(req('GET', 'javascript:alert(1)', true), prev).action).toBe('block');
    expect(decideRequest(req('GET', 'data:text/html,<h1>x</h1>', true), prev).action).toBe('block');
    expect(decideRequest(req('GET', 'https://preview.example.com/pricing', true), prev)).toEqual({ action: 'allow' });
    // Sub-resources from other origins are allowed.
    expect(decideRequest(req('GET', 'https://cdn.example.net/app.js'), prev)).toEqual({ action: 'allow' });
  });

  it('[SCEN-008] judges a preview request as production would', () => {
    const production = { productionOrigin: 'https://app.example.com', safeRequests: prod.safeRequests };
    const origins = ['https://preview.example.com'];
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/api/orders' }, origins, production)).toBe(true);
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://preview.example.com/api/search?q=a' }, origins, production)).toBe(false);
    expect(wouldBeGuardedInProduction({ method: 'GET', url: 'https://preview.example.com/api/orders' }, origins, production)).toBe(false);
    expect(wouldBeGuardedInProduction({ method: 'POST', url: 'https://analytics.example.net/collect' }, origins, production)).toBe(false);
  });
});
