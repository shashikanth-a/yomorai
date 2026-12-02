import { describe, expect, it } from 'vitest';
import { DEFAULT_REPO_SETTINGS, type AuditInput, type RepoSettings } from '@yomorai/schemas';
import { setPrecapture } from './precapture.ts';

function fakeStore() {
  let settings: RepoSettings = structuredClone(DEFAULT_REPO_SETTINGS);
  const audit: AuditInput[] = [];
  return {
    audit,
    store: {
      getRepoSettings: async () => structuredClone(settings),
      putRepoSettings: async (_r: string, s: RepoSettings, a?: AuditInput) => {
        settings = s;
        if (a) audit.push(a);
      },
      appendAudit: async (a: AuditInput) => (audit.push(a), { ...a, seq: audit.length, timestamp: '', prevHash: '', hash: '' }) as never,
    },
  };
}

describe('pre-capture setting', () => {
  it('[AUTHZ-008] is off by default and only a maintainer turns it on; both outcomes are audited', async () => {
    const f = fakeStore();
    expect(DEFAULT_REPO_SETTINGS.precapture.enabled).toBe(false);
    expect(await setPrecapture({ store: f.store, repository: 'acme/shop', enabled: true, actor: 'dev-dan', permission: 'write', maintainer: false, nowIso: '2026-11-30T10:00:00.000Z' })).toEqual({
      ok: false,
      reason: 'not_maintainer',
    });
    expect((await f.store.getRepoSettings()).precapture.enabled).toBe(false);
    const on = await setPrecapture({ store: f.store, repository: 'acme/shop', enabled: true, actor: 'ana', permission: 'maintain', maintainer: true, nowIso: '2026-11-30T10:00:00.000Z' });
    expect(on).toEqual({ ok: true, settings: { precapture: { enabled: true, changedBy: 'ana', changedAt: '2026-11-30T10:00:00.000Z' } } });
    expect(f.audit.map((a) => [a.actor.id, a.outcome])).toEqual([
      ['dev-dan', 'denied'],
      ['ana', 'success'],
    ]);
    // The audit record states what turning it on means.
    expect(f.audit[1]!.reason).toContain('before and independently of pull-request approval');
  });
});
