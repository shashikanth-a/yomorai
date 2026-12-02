/**
 * SCEN-013: why a production navigation did not succeed, in words a report can show. The executor records the
 * step's message; a block by the production guard names the request (method and path, never the query).
 */
const GUARD = 'blocked_by_production_guard';

export function describeNavigationFailure(reason: string): string {
  if (reason.startsWith(GUARD)) {
    const request = reason.slice(GUARD.length).replace(/^:\s*/, '').trim();
    const what = request ? request : 'a request that could change data';
    return 'the production guard blocked ' + what + '; if that request changes nothing, add it to the production safeRequests; if it is telemetry, to ignoredRequests';
  }
  // SCEN-008: production stopped before this step because preview saw it change state; that note names the request.
  if (reason.startsWith('not executed in production')) return 'production stops before this step because it changes state';
  return reason.slice(0, 200);
}

/**
 * SCEN-012: the audit records for one execution's blocked requests. Every guard block is recorded (SCEN-003);
 * telemetry, which can repeat on every load and step, is summarised in one record per execution.
 */
export function blockedAuditRecords(
  blocked: readonly { blockedBy?: string; telemetry?: boolean; method?: string; url: string }[],
  redact: (text: string) => string,
): { action: 'navigation_blocked' | 'production_request_blocked'; subject: string; reason: string }[] {
  const records: { action: 'navigation_blocked' | 'production_request_blocked'; subject: string; reason: string }[] = [];
  const telemetry = new Map<string, number>();
  for (const b of blocked) {
    if (b.telemetry) {
      const label = (b.method ?? 'POST').toUpperCase() + ' ' + redact(pathOf(b.url)).slice(0, 120);
      telemetry.set(label, (telemetry.get(label) ?? 0) + 1);
      continue;
    }
    records.push({
      action: b.blockedBy === 'navigation_allowlist' ? 'navigation_blocked' : 'production_request_blocked',
      subject: (b.method ?? '') + ' ' + redact(b.url).slice(0, 200),
      reason: b.blockedBy ?? 'blocked',
    });
  }
  if (telemetry.size) {
    const total = [...telemetry.values()].reduce((a, n) => a + n, 0);
    const kinds = [...telemetry].map(([label, n]) => label + (n > 1 ? ' x' + n : '')).join(', ');
    records.push({ action: 'production_request_blocked', subject: ('telemetry: ' + total + ' request(s): ' + kinds).slice(0, 300), reason: 'production_guard (telemetry, SCEN-012)' });
  }
  return records;
}

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split('?')[0] ?? '';
  }
};
