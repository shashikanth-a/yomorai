import { describe, expect, it } from 'vitest';
import { appManifest } from '@yomorai/github';
import type { StoredAppCredentials } from '@yomorai/schemas';
import { appInSecrets, credentialsKeyOf, openCredentials, sealCredentials } from './app-credentials.ts';
import { SECRET_NAMES } from './review-run.ts';
import { defaultAppName, issueSetupCookie, manifestTarget, openSetupSession, sameSecret, SETUP_COOKIE_TTL_MS, setupManifest, setupState } from './setup.ts';

const TOKEN = 't'.repeat(40);
const KEY = '0f'.repeat(32);
const NOW = Date.UTC(2026, 11, 2);
const creds: StoredAppCredentials = {
  appId: '7',
  slug: 'yomorai-x',
  privateKeyPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
  webhookSecret: 'webhook-secret-value',
  clientId: 'Iv1.client',
  clientSecret: 'client-secret-value',
  htmlUrl: 'https://github.com/apps/yomorai-x',
  owner: null,
  createdAt: '2026-12-02T00:00:00.000Z',
};

describe('setup page primitives', () => {
  it('[DEPLOYOPS-008] tokens are compared whole, and the setup cookie is bounded to 60 minutes, the life of the code GitHub sends, and bound to the token', async () => {
    expect(await sameSecret(TOKEN, TOKEN)).toBe(true);
    expect(await sameSecret(TOKEN, TOKEN.slice(1))).toBe(false);
    expect(await sameSecret('', TOKEN)).toBe(false);
    const cookie = await issueSetupCookie(TOKEN, NOW);
    expect(cookie).not.toContain(TOKEN);
    expect((await openSetupSession(TOKEN, cookie, NOW))?.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(await openSetupSession(TOKEN, cookie, NOW + SETUP_COOKIE_TTL_MS)).toBeNull();
    expect(await openSetupSession('u'.repeat(40), cookie, NOW)).toBeNull();
    expect(SETUP_COOKIE_TTL_MS).toBeLessThanOrEqual(60 * 60_000);
    expect(SECRET_NAMES).toContain('SETUP_TOKEN');
  });

  it('[DEPLOYOPS-009] the manifest is the default App manifest for this Worker, and the state depends on the session', async () => {
    const origin = 'https://yomorai.team.workers.dev';
    const m = setupManifest(origin, defaultAppName(origin));
    expect(m.name).toBe('Yomorai team');
    expect(m.default_permissions).toEqual(appManifest({ name: 'x', url: origin, webhookUrl: origin + '/webhooks/github', variant: 'default' }).default_permissions);
    expect(m).toMatchObject({
      public: false,
      redirect_url: origin + '/setup/github/callback',
      callback_urls: [origin + '/auth/github/callback'],
      hook_attributes: { url: origin + '/webhooks/github' },
    });
    expect(manifestTarget('https://github.com', null, 's')).toBe('https://github.com/settings/apps/new?state=s');
    expect(manifestTarget('https://github.com', 'acme', 's')).toBe('https://github.com/organizations/acme/settings/apps/new?state=s');
    expect(await setupState(TOKEN, 'a'.repeat(32))).not.toBe(await setupState(TOKEN, 'b'.repeat(32)));
  });

  it('[DEPLOYOPS-010] credentials round-trip under AES-256-GCM, fail under another key, and secrets take precedence', async () => {
    const sealed = await sealCredentials(KEY, 'v1', creds);
    expect(sealed.ciphertext).not.toContain(Buffer.from('client-secret-value').toString('hex'));
    expect(await openCredentials(KEY, sealed)).toEqual(creds);
    await expect(openCredentials('1e'.repeat(32), sealed)).rejects.toMatchObject({ code: 'invalid_config' });
    expect(() => credentialsKeyOf({ YOMORAI_CREDENTIALS_KEY: 'short' })).toThrow();
    expect(appInSecrets({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'k' })).toBe(true);
    expect(appInSecrets({ GITHUB_APP_ID: '1' })).toBe(false);
    expect(SECRET_NAMES).toContain('YOMORAI_CREDENTIALS_KEY');
  });
});
