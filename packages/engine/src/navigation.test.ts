import { describe, expect, it } from 'vitest';
import { describeNavigationFailure } from './navigation.ts';

describe('navigation failure reasons', () => {
  it('[SCEN-013] a guard block names the request and how to resolve it', () => {
    const text = describeNavigationFailure('blocked_by_production_guard: POST /cdn-cgi/rum');
    expect(text).toContain('the production guard blocked POST /cdn-cgi/rum');
    expect(text).toContain('safeRequests');
    expect(text).toContain('ignoredRequests');
  });

  it('[SCEN-013] a block recorded before requests were named still reads sensibly; other reasons pass through, bounded', () => {
    expect(describeNavigationFailure('blocked_by_production_guard')).toContain('the production guard blocked a request that could change data');
    expect(describeNavigationFailure('timeout')).toBe('timeout');
    expect(describeNavigationFailure('not executed in production: follows a state-changing step')).toBe('production stops before this step because it changes state');
    expect(describeNavigationFailure('x'.repeat(500))).toHaveLength(200);
  });

  it('[SCEN-003, SCEN-012] every guard block is audited; telemetry once per execution with counts', async () => {
    const { blockedAuditRecords } = await import('./navigation.ts');
    const records = blockedAuditRecords(
      [
        { blockedBy: 'production_guard', telemetry: true, method: 'POST', url: 'https://a.example/cdn-cgi/rum?x=1' },
        { blockedBy: 'production_guard', telemetry: true, method: 'POST', url: 'https://a.example/cdn-cgi/rum?x=2' },
        { blockedBy: 'production_guard', method: 'POST', url: 'https://a.example/api/orders?token=t' },
        { blockedBy: 'navigation_allowlist', method: 'GET', url: 'https://evil.example/' },
      ],
      (t) => t.replace('token=t', 'token=[REDACTED]'),
    );
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({ action: 'production_request_blocked', subject: 'POST https://a.example/api/orders?token=[REDACTED]', reason: 'production_guard' });
    expect(records[1]).toMatchObject({ action: 'navigation_blocked' });
    expect(records[2]).toMatchObject({ action: 'production_request_blocked', subject: 'telemetry: 2 request(s): POST /cdn-cgi/rum x2', reason: 'production_guard (telemetry, SCEN-012)' });
  });
});
