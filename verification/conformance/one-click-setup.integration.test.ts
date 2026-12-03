/**
 * The setup page of a one-click deployment (apps/worker/src/setup.ts) and the
 * GitHub App credentials it stores (apps/worker/src/app-credentials.ts), over
 * a real SQLite database at the current schema and a scripted GitHub.
 *
 * Not covered here: the Worker's fetch entry routing /setup to the handler
 * (index.ts, workerd only), GitHub's own manifest page, and D1 itself.
 */
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { GitHubPort } from '@yomorai/core';
import { appManifest } from '@yomorai/github';
import { createRedactor } from '@yomorai/security';
import { SqlMetadataStore, type SqlDriver } from '@yomorai/storage';
import { YomoraiError, type AuditInput, type StoredAppCredentials } from '@yomorai/schemas';
import { createLogger, memorySink, type LogEvent } from '@yomorai/telemetry';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';
import { secretValues } from '../../packages/adapters-cloudflare/src/secrets.ts';
import { d1Driver, type D1DatabaseLike, type D1PreparedStatementLike } from '../../packages/adapters-cloudflare/src/storage/d1.ts';
import {
  APP_RECORD,
  appInSecrets,
  configurationFailure,
  liveRedaction,
  openCredentials,
  readSealed,
  rememberSecretValues,
  sealCredentials,
  storedAppResolver,
  storedSecretValues,
  withStoredSecretValues,
  writeSealed,
  type SealedRecord,
} from '../../apps/worker/src/app-credentials.ts';
import {
  CREDENTIALS_NOT_SET,
  finishStep,
  githubClient,
  isPermanent,
  precaptureStep,
  prepareStep,
  PROBE_RETRY_MS,
  probeStep,
  readinessDeadlineOf,
  SECRET_NAMES,
  withResolvedGithub,
  type Prepared,
} from '../../apps/worker/src/review-run.ts';
import { codeOfStepError, finishReview, runReviewSteps, withCodeInMessage, type StepRuntime } from '../../apps/worker/src/review-steps.ts';
import {
  crossSite,
  handleSetup,
  issueSetupCookie,
  openSetupSession,
  SETUP_COOKIE,
  SETUP_COOKIE_TTL_MS,
  SETUP_SESSION_MAX_MS,
  setupManifest,
  setupState,
  setupTokenProblem,
  STORE_ATTEMPTS,
  type SetupDeps,
} from '../../apps/worker/src/setup.ts';

const ORIGIN = 'https://yomorai.acme.workers.dev';
const TOKEN = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const KEY = 'a1'.repeat(32);
const OTHER_KEY = 'b2'.repeat(32);
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** D1 on node:sqlite, enough for the Worker's own reads and writes. */
function d1Of(db: DatabaseSync): D1DatabaseLike {
  const bound = new WeakMap<D1PreparedStatementLike, { sql: string; values: unknown[] }>();
  const run = (sql: string, values: unknown[]) => ({ results: [], meta: { changes: Number(db.prepare(sql).run(...(values as SQLInputValue[])).changes) } });
  const statement = (sql: string, values: unknown[] = []): D1PreparedStatementLike => {
    const s: D1PreparedStatementLike = {
      bind: (...v: unknown[]) => statement(sql, v),
      all: async <T>() => ({ results: db.prepare(sql).all(...(values as SQLInputValue[])) as T[], meta: { changes: 0 } }),
      run: async () => run(sql, values),
    };
    bound.set(s, { sql, values });
    return s;
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => run(bound.get(s)!.sql, bound.get(s)!.values));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

/** The production resolver (platform.ts appEnvOf), a fresh one per call so nothing is cached between assertions. */
const appEnv = <E extends object>(env: E, driver: SqlDriver): Promise<E> => storedAppResolver({ now: () => NOW, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 })(env, driver);

const conversion = {
  id: 123456,
  slug: 'yomorai-acme',
  pem: PEM,
  webhook_secret: 'whsec-from-github-0123456789',
  client_id: 'Iv23liClientId0001',
  client_secret: 'client-secret-from-github-0123456789abcdef',
  html_url: 'https://github.com/apps/yomorai-acme',
  owner: { login: 'acme' },
  // GitHub sends more; the schema drops it.
  permissions: { checks: 'write' },
};

const credentials = (over: Partial<StoredAppCredentials> = {}): StoredAppCredentials => ({
  appId: '123456',
  slug: 'yomorai-acme',
  privateKeyPem: PEM,
  webhookSecret: conversion.webhook_secret,
  clientId: conversion.client_id,
  clientSecret: conversion.client_secret,
  htmlUrl: conversion.html_url,
  owner: 'acme',
  createdAt: '2026-12-02T12:00:00.000Z',
  ...over,
});

interface Harness {
  deps: SetupDeps;
  driver: ReturnType<typeof nodeSqliteDriver>;
  calls: { url: string; method: string }[];
  logs: LogEvent[];
  audits: AuditInput[];
  setNow(ms: number): void;
  get(path: string, cookie?: string, headers?: Record<string, string>): Promise<Response>;
  post(path: string, form: Record<string, string>, cookie?: string, headers?: Record<string, string>): Promise<Response>;
}

interface HarnessOptions {
  settings?: Record<string, string | undefined>;
  github?: (url: string, driver: SqlDriver) => Response | Promise<Response>;
  /** Wraps the database the setup page sees (to make writes fail). */
  wrap?: (driver: SqlDriver) => SqlDriver;
  audit?: (record: AuditInput) => Promise<unknown>;
}

async function harness(opts: HarnessOptions = {}): Promise<Harness> {
  const driver = nodeSqliteDriver(':memory:');
  const store = new SqlMetadataStore(driver, { clock: { now: () => NOW } });
  await store.migrate();
  const calls: { url: string; method: string }[] = [];
  // No redaction here: the test shows that the setup code itself never hands a secret to the logger.
  const { sink, events: logs } = memorySink();
  const logger = createLogger({ sink });
  const audits: AuditInput[] = [];
  let now = NOW;
  // The resolver production uses (platform.ts appEnvOf): secrets, then the stored record.
  const resolve = storedAppResolver({ now: () => now, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 });
  const deps: SetupDeps = {
    settings: { SETUP_TOKEN: TOKEN, YOMORAI_CREDENTIALS_KEY: KEY, SESSION_SECRET: 's'.repeat(40), ...opts.settings },
    configured: async () => appInSecrets(await resolve(deps.settings, deps.driver)),
    onStored: () => resolve.forget(deps.settings),
    driver: opts.wrap ? opts.wrap(driver) : driver,
    retryDelayMs: 0,
    // Over the database the page sees, as production's store over D1.
    schemaUpToDate: async () => (await new SqlMetadataStore(deps.driver, { clock: { now: () => NOW } }).schemaStatus()).upToDate,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET' });
      return (opts.github ?? (() => Response.json(conversion, { status: 201 })))(url, driver);
    }) as typeof fetch,
    now: () => now,
    logger,
    audit: opts.audit ?? (async (record) => void audits.push(record)),
  };
  const headersOf = (cookie?: string, extra: Record<string, string> = {}) => ({ ...(cookie ? { cookie: SETUP_COOKIE + '=' + cookie } : {}), ...extra });
  return {
    deps,
    driver,
    calls,
    logs,
    audits,
    setNow: (ms) => void (now = ms),
    get: (path, cookie, headers = {}) => handleSetup(new Request(ORIGIN + path, { headers: headersOf(cookie, headers) }), deps),
    post: (path, form, cookie, headers = {}) =>
      handleSetup(
        new Request(ORIGIN + path, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, ...headersOf(cookie, headers) },
          body: new URLSearchParams(form).toString(),
        }),
        deps,
      ),
  };
}

/** The setup cookie a successful token entry sets, and the cookie's attributes. */
async function signIn(h: Harness): Promise<{ value: string; attributes: string }> {
  const res = await h.post('/setup', { token: TOKEN });
  expect(res.status).toBe(303);
  const header = res.headers.get('set-cookie') ?? '';
  const [pair, ...attributes] = header.split(';');
  return { value: pair!.slice(SETUP_COOKIE.length + 1), attributes: attributes.join(';') };
}

const nonceOf = async (cookie: string): Promise<string> => (await openSetupSession(TOKEN, cookie, NOW))!.nonce;

describe('one-click setup: access (DEPLOYOPS-008)', () => {
  it('[DEPLOYOPS-008] without a SETUP_TOKEN of exactly 64 lower-case hex characters the page is not served', async () => {
    for (const SETUP_TOKEN of [undefined, '', 'short-token', TOKEN.slice(1), TOKEN + '0', TOKEN.toUpperCase(), 'g' + TOKEN.slice(1), ' ' + TOKEN.slice(1)]) {
      const h = await harness({ settings: { SETUP_TOKEN } });
      for (const res of [await h.get('/setup'), await h.post('/setup', { token: SETUP_TOKEN ?? '' })]) {
        expect(res.status).toBe(503);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(await res.text()).not.toContain('name="token"');
      }
    }
  });

  it('[DEPLOYOPS-008] a wrong token is answered 403 without a cookie; the right one sets a short-lived HttpOnly, Secure, SameSite=Lax cookie that does not hold the token', async () => {
    const h = await harness();
    for (const token of ['', TOKEN.slice(0, -1), TOKEN + 'x', TOKEN.toUpperCase()]) {
      const res = await h.post('/setup', { token });
      expect(res.status).toBe(403);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    const { value, attributes } = await signIn(h);
    expect(attributes).toMatch(/HttpOnly/);
    expect(attributes).toMatch(/Secure/);
    // Lax, not Strict: GitHub's redirect back to the callback is a top-level cross-site GET (see the redirect test).
    expect(attributes).toMatch(/SameSite=Lax/);
    expect(attributes).toMatch(/Path=\//);
    expect(Number(/Max-Age=(\d+)/.exec(attributes)?.[1])).toBeLessThanOrEqual(60 * 60);
    expect(value).not.toContain(TOKEN);
    // With the cookie, the page offers the App form; without it, the token form.
    expect(await (await h.get('/setup', value)).text()).toContain('action="/setup/app"');
    expect(await (await h.get('/setup')).text()).toContain('name="token"');
    // The token never reaches the logs.
    expect(JSON.stringify(h.logs)).not.toContain(TOKEN);
  });

  it('[DEPLOYOPS-008] the cookie stops working after 60 minutes, when altered, and when the token changes', async () => {
    const cookie = await issueSetupCookie(TOKEN, NOW);
    expect(await openSetupSession(TOKEN, cookie, NOW + SETUP_COOKIE_TTL_MS - 1)).not.toBeNull();
    expect(await openSetupSession(TOKEN, cookie, NOW + SETUP_COOKIE_TTL_MS)).toBeNull();
    const flipped = cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0');
    expect(await openSetupSession(TOKEN, flipped, NOW)).toBeNull();
    expect(await openSetupSession(TOKEN + '-rotated', cookie, NOW)).toBeNull();
    // An expiry pushed past the lifetime is refused even with a valid MAC (a cookie never lives longer than issued).
    expect(await openSetupSession(TOKEN, await issueSetupCookie(TOKEN, NOW + 60 * 60_000), NOW)).toBeNull();

    const h = await harness();
    h.setNow(NOW + SETUP_COOKIE_TTL_MS + 1);
    const res = await h.post('/setup/app', { name: 'Yomorai acme' }, cookie);
    expect(res.status).toBe(403);
  });

  it('[DEPLOYOPS-008] a form posted from another site is refused', async () => {
    const h = await harness();
    const res = await h.post('/setup', { token: TOKEN }, undefined, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    const { value } = await signIn(h);
    expect((await h.post('/setup/app', { name: 'Yomorai acme' }, value, { origin: 'https://evil.example' })).status).toBe(403);
    // A post without Origin is still refused when the browser marks it cross-site or from a sibling subdomain.
    for (const site of ['cross-site', 'same-site']) {
      const res = await handleSetup(
        new Request(ORIGIN + '/setup/app', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': site, cookie: SETUP_COOKIE + '=' + value },
          body: 'name=Yomorai+acme',
        }),
        h.deps,
      );
      expect(res.status).toBe(403);
    }
  });

  it('[DEPLOYOPS-008] Origin: null is accepted only when the browser marks the post same-origin', () => {
    const post = (headers: Record<string, string>) => new Request(ORIGIN + '/setup', { method: 'POST', headers });
    expect(crossSite(post({ origin: 'null', 'sec-fetch-site': 'same-origin' }))).toBe(false);
    // A sandboxed frame on another site also sends Origin: null; the browser marks it cross-site.
    for (const site of ['cross-site', 'same-site', 'none']) expect(crossSite(post({ origin: 'null', 'sec-fetch-site': site })), site).toBe(true);
    expect(crossSite(post({ origin: 'null' }))).toBe(true);
    expect(crossSite(post({ origin: ORIGIN, 'sec-fetch-site': 'same-origin' }))).toBe(false);
  });

  it('[DEPLOYOPS-008, DEPLOYOPS-009] the redirect back from GitHub, a top-level cross-site GET, carries the Lax cookie and completes; a cross-site POST does not', async () => {
    const h = await harness();
    const { value, attributes } = await signIn(h);
    expect(attributes).toMatch(/SameSite=Lax/);
    const state = await setupState(TOKEN, await nonceOf(value));
    // A browser sends a Lax cookie with a top-level cross-site GET, and only with that among cross-site requests.
    const res = await h.get('/setup/github/callback?code=abc&state=' + state, value, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', referer: 'https://github.com/' });
    expect(res.status).toBe(200);
    expect(await readSealed(h.driver)).not.toBeNull();

    // A cross-site form post is refused by its headers even if a cookie came with it.
    const other = await harness();
    const cookie = (await signIn(other)).value;
    const post = await other.post('/setup/app', { name: 'Yomorai acme' }, cookie, { origin: 'https://github.com', 'sec-fetch-site': 'cross-site' });
    expect(post.status).toBe(403);
    expect(await post.text()).not.toContain('name="manifest"');
  });

  it('[DEPLOYOPS-008] with the App in Worker secrets, /setup answers 404 without touching the database', async () => {
    let touched = 0;
    const h = await harness({
      settings: { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM },
      wrap: () => ({
        run: async () => void touched++ as never,
        all: async () => void touched++ as never,
        batch: async () => void touched++ as never,
      }),
    });
    h.deps.schemaUpToDate = async () => {
      touched++;
      return true;
    };
    expect((await h.get('/setup')).status).toBe(404);
    expect((await h.post('/setup', { token: TOKEN })).status).toBe(404);
    expect(touched).toBe(0);
  });

  it('[DEPLOYOPS-008] once the App is configured, by secrets or stored credentials, every setup route answers 404', async () => {
    const bySecrets = await harness({ settings: { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM } });
    const stored = await harness();
    expect(await writeSealed(stored.driver, await sealCredentials(KEY, 'v1', credentials()))).toBe(true);
    for (const h of [bySecrets, stored]) {
      const cookie = await issueSetupCookie(TOKEN, NOW);
      const state = await setupState(TOKEN, await nonceOf(cookie));
      for (const res of [
        await h.get('/setup'),
        await h.get('/setup', cookie),
        await h.post('/setup', { token: TOKEN }),
        await h.post('/setup/app', { name: 'x' }, cookie),
        await h.get('/setup/github/callback?code=abc&state=' + state, cookie),
      ]) {
        expect(res.status).toBe(404);
        expect(res.headers.get('set-cookie')).toBeNull();
      }
      expect(h.calls).toHaveLength(0);
    }
  });

  it('[DEPLOYOPS-008, DEPLOYOPS-010] a stored record that does not decrypt keeps the page closed', async () => {
    const h = await harness({ settings: { YOMORAI_CREDENTIALS_KEY: OTHER_KEY } });
    await writeSealed(h.driver, await sealCredentials(KEY, 'v1', credentials()));
    expect((await h.get('/setup')).status).toBe(404);
    expect((await h.post('/setup', { token: TOKEN })).status).toBe(404);
  });
});

describe('one-click setup: the App from a manifest (DEPLOYOPS-009)', () => {
  it('[DEPLOYOPS-009, GH-004] the manifest is the default one, pointed at this Worker, with the sign-in callback', () => {
    const manifest = setupManifest(ORIGIN, 'Yomorai acme');
    const base = appManifest({ name: 'Yomorai acme', url: ORIGIN, webhookUrl: ORIGIN + '/webhooks/github', variant: 'default' });
    expect(manifest.default_permissions).toEqual(base.default_permissions);
    expect(manifest.default_events).toEqual(base.default_events);
    expect(manifest).toMatchObject({
      name: 'Yomorai acme',
      url: ORIGIN,
      public: false,
      hook_attributes: { url: ORIGIN + '/webhooks/github', active: true },
      redirect_url: ORIGIN + '/setup/github/callback',
      callback_urls: [ORIGIN + '/auth/github/callback'],
    });
    expect(manifest.default_permissions.contents).toBe('read');
  });

  it('[DEPLOYOPS-009] the App form posts the manifest to GitHub with a state bound to this setup session, for an account or an organization', async () => {
    const h = await harness();
    const { value } = await signIn(h);
    const state = await setupState(TOKEN, await nonceOf(value));
    const decode = (s: string) =>
      s
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

    const personal = await (await h.post('/setup/app', { name: 'Yomorai acme', organization: '' }, value)).text();
    expect(decode(/<form method="post" action="([^"]+)"/.exec(personal)![1]!)).toBe('https://github.com/settings/apps/new?state=' + state);
    const manifest = JSON.parse(decode(/name="manifest" value="([^"]+)"/.exec(personal)![1]!)) as { redirect_url: string };
    expect(manifest).toEqual(setupManifest(ORIGIN, 'Yomorai acme'));

    const org = await h.post('/setup/app', { name: 'Yomorai acme', organization: 'acme-corp' }, value);
    expect(decode(/<form method="post" action="([^"]+)"/.exec(await org.text())![1]!)).toBe('https://github.com/organizations/acme-corp/settings/apps/new?state=' + state);
    expect(org.headers.get('content-security-policy')).toContain('form-action');
    expect(org.headers.get('content-security-policy')).toContain('https://github.com');

    for (const bad of <Record<string, string>[]>[{ name: '' }, { name: 'x'.repeat(35) }, { name: '<script>' }, { name: 'ok', organization: '../../evil' }]) {
      expect((await h.post('/setup/app', bad, value)).status).toBe(400);
    }
    // A second browser's session gets another state.
    const other = await issueSetupCookie(TOKEN, NOW);
    expect(await setupState(TOKEN, await nonceOf(other))).not.toBe(state);
  });

  it('[DEPLOYOPS-009] a callback without the setup cookie or with another state is refused before GitHub is contacted, and nothing is stored', async () => {
    const h = await harness();
    const { value } = await signIn(h);
    const otherCookie = await issueSetupCookie(TOKEN, NOW);
    const foreignState = await setupState(TOKEN, await nonceOf(otherCookie));
    const goodState = await setupState(TOKEN, await nonceOf(value));
    for (const res of [
      await h.get('/setup/github/callback?code=abc&state=' + goodState),
      await h.get('/setup/github/callback?code=abc&state=' + foreignState, value),
      await h.get('/setup/github/callback?code=abc&state=', value),
      await h.get('/setup/github/callback?code=abc', value),
    ]) {
      expect(res.status).toBe(403);
      // GitHub may already have created the App: the page says how to delete it before starting again.
      const text = await res.text();
      expect(text).toMatch(/probably created the App/);
      expect(text).toContain('https://github.com/settings/apps');
    }
    expect(h.calls).toHaveLength(0);
    expect(await readSealed(h.driver)).toBeNull();
    expect(SETUP_COOKIE_TTL_MS).toBe(60 * 60_000);
  });

  it('[DEPLOYOPS-009] a record that does not validate is not retried as a database failure: the recovery page comes at once', async () => {
    let inserts = 0;
    const h = await harness({
      wrap: (driver) => ({
        run: async (sql, params) => {
          if (sql.startsWith('INSERT INTO app_credentials')) {
            inserts++;
            throw new YomoraiError('invalid_config', 'The stored GitHub App credentials record is malformed (key_version).');
          }
          return driver.run(sql, params);
        },
        all: <T>(sql: string, params?: readonly (string | number | null)[]) => driver.all<T>(sql, params),
        batch: (statements) => driver.batch(statements),
      }),
    });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(500);
    expect(inserts).toBe(1);
    // The page says what failed: the record, not the database.
    const text = await res.text();
    expect(text).toContain('the record GitHub returned for it could not be stored');
    expect(text).toContain('the database was not at fault');
    expect(text).not.toMatch(/could not store its credentials in the database/);
    expect(text).toContain('GITHUB_APP_PRIVATE_KEY');
  });

  it('[DEPLOYOPS-008, DEPLOYOPS-010] while some App secrets are set and no App is stored, /setup explains and does not open', async () => {
    for (const settings of [{ GITHUB_WEBHOOK_SECRET: 'other-app-webhook-secret' }, { GITHUB_CLIENT_ID: 'Iv1.other' }, { GITHUB_APP_ID: '42' }, { GITHUB_APP_PRIVATE_KEY: PEM }]) {
      const h = await harness({ settings });
      for (const res of [await h.get('/setup'), await h.post('/setup', { token: TOKEN })]) {
        expect(res.status).toBe(503);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(await res.text()).toMatch(/set all five/);
      }
    }
  });

  it('[DEPLOYOPS-008, DEPLOYOPS-010] a stored App with a stray App secret beside it answers 404: a configured App closes the page before the conflict check', async () => {
    const h = await harness({ settings: { GITHUB_WEBHOOK_SECRET: 'stray-webhook-secret-0123456789' } });
    expect(await writeSealed(h.driver, await sealCredentials(KEY, 'v1', credentials()))).toBe(true);
    for (const res of [await h.get('/setup'), await h.post('/setup', { token: TOKEN })]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('[DEPLOYOPS-008] a database read that fails, the schema check or the check for a stored App, is a 503 asking to try again, with retry-after, never a bare 500', async () => {
    /** The database the page sees, failing every read whose SQL matches. */
    const failingReads =
      (matches: RegExp) =>
      (driver: SqlDriver): SqlDriver => ({
        run: (sql, params) => driver.run(sql, params),
        all: <T>(sql: string, params?: readonly (string | number | null)[]) => (matches.test(sql) ? Promise.reject(new Error('D1_ERROR: network connection lost')) : driver.all<T>(sql, params)),
        batch: (statements) => driver.batch(statements),
      });
    for (const [what, matches, settings] of <[string, RegExp, Record<string, string>][]>[
      ['schema', /schema_version/, {}],
      ['stored App', /FROM app_credentials/, {}],
      // With a stray secret too: the database question comes before the conflict page.
      ['stored App, stray secret', /FROM app_credentials/, { GITHUB_CLIENT_ID: 'Iv1.other' }],
    ]) {
      const h = await harness({ settings, wrap: failingReads(matches) });
      for (const res of [await h.get('/setup'), await h.post('/setup', { token: TOKEN })]) {
        expect(res.status, what).toBe(503);
        expect(res.headers.get('retry-after'), what).toBe('30');
        expect(res.headers.get('set-cookie'), what).toBeNull();
        const text = await res.text();
        expect(text, what).toMatch(/Reload this page in a moment/);
        expect(text, what).not.toContain('D1_ERROR');
        expect(text, what).not.toMatch(/set all five/);
      }
    }
  });

  it('[DEPLOYOPS-008, DEPLOYOPS-009] continuing to GitHub starts the session again: the cookie is issued anew for an hour from creating the App, with the same state', async () => {
    const h = await harness();
    const { value } = await signIn(h);
    const state = await setupState(TOKEN, await nonceOf(value));
    // 50 minutes after signing in, the owner continues to GitHub.
    h.setNow(NOW + 50 * 60_000);
    const res = await h.post('/setup/app', { name: 'Yomorai acme' }, value);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('You have an hour from here to create the App on GitHub');
    const header = res.headers.get('set-cookie') ?? '';
    expect(header).toContain('Max-Age=' + SETUP_COOKIE_TTL_MS / 1000);
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=Lax/i);
    const renewed = header.split(';')[0]!.slice(SETUP_COOKIE.length + 1);
    expect((await openSetupSession(TOKEN, renewed, NOW + 50 * 60_000))?.nonce).toBe(await nonceOf(value));
    // 40 minutes on GitHub: past the first cookie's hour, inside the renewed one; the state still matches.
    h.setNow(NOW + 90 * 60_000);
    expect(await openSetupSession(TOKEN, value, NOW + 90 * 60_000)).toBeNull();
    const back = await h.get('/setup/github/callback?code=abc&state=' + state, renewed);
    expect(back.status).toBe(200);
    expect(await readSealed(h.driver)).not.toBeNull();
  });

  it('[DEPLOYOPS-008] renewal gives a full hour or none: with less than an hour left under the two-hour limit, the App form asks for the token again', async () => {
    const h = await harness();
    let { value } = await signIn(h);
    const nonce = await nonceOf(value);
    const renew = async (at: number) => {
      h.setNow(NOW + at * 60_000);
      const res = await h.post('/setup/app', { name: 'Yomorai acme' }, value);
      const header = res.headers.get('set-cookie') ?? '';
      return { res, text: await res.text(), header, cookie: header.split(';')[0]!.slice(SETUP_COOKIE.length + 1) };
    };
    // 50 minutes after the token: a full hour, stated as such.
    const first = await renew(50);
    expect(first.res.status).toBe(200);
    expect(first.header).toContain('Max-Age=3600');
    expect(first.text).toContain('You have an hour from here');
    value = first.cookie;
    // 61 minutes after the token: only 59 minutes are left under the limit. No short session: enter the token again.
    const second = await renew(61);
    expect(second.res.status).toBe(403);
    expect(second.text).toContain('Enter the token again to start a fresh session');
    expect(second.text).not.toContain('Create the App on GitHub');
    expect(second.header).toContain('Max-Age=0');
    // The token again: a fresh session, and the App form gives a full hour.
    const fresh = await h.post('/setup', { token: TOKEN });
    value = (fresh.headers.get('set-cookie') ?? '').split(';')[0]!.slice(SETUP_COOKIE.length + 1);
    const third = await renew(62);
    expect(third.res.status).toBe(200);
    expect(third.header).toContain('Max-Age=3600');
    expect(third.text).toContain('You have an hour from here');
    // The limit holds in the cookie itself: never past two hours from entering the token, and not forgeable.
    expect(await openSetupSession(TOKEN, await issueSetupCookie(TOKEN, NOW + 100 * 60_000, nonce, NOW), NOW + 100 * 60_000)).toEqual({
      nonce,
      enteredAtMs: NOW,
      expiresAtMs: NOW + SETUP_SESSION_MAX_MS,
    });
    expect(await openSetupSession(TOKEN, await issueSetupCookie(TOKEN, NOW + 100 * 60_000, nonce, NOW), NOW + SETUP_SESSION_MAX_MS)).toBeNull();
    const forged = first.cookie.replace(/^v2\.(\d{13})\.(\d{13})\./, (_m, exp: string) => 'v2.' + exp + '.' + String(NOW + 60 * 60_000) + '.');
    expect(await openSetupSession(TOKEN, forged, NOW + 100 * 60_000)).toBeNull();
    expect(await openSetupSession(TOKEN, await issueSetupCookie(TOKEN, NOW + 100 * 60_000, nonce, NOW - 2 * SETUP_SESSION_MAX_MS), NOW + 100 * 60_000)).toBeNull();
  });

  it('[DEPLOYOPS-008] on a configured deployment, /setup answers from the resolver cache: no database query within its TTL', async () => {
    let queries = 0;
    const counting = (driver: SqlDriver): SqlDriver => ({
      run: (sql, params) => (queries++, driver.run(sql, params)),
      all: <T>(sql: string, params?: readonly (string | number | null)[]) => (queries++, driver.all<T>(sql, params)),
      batch: (statements) => (queries++, driver.batch(statements)),
    });
    const h = await harness({ wrap: counting });
    expect(await writeSealed(h.driver, await sealCredentials(KEY, 'v1', credentials()))).toBe(true);
    // The first request reads the record into the cache.
    expect((await h.get('/setup')).status).toBe(404);
    expect(queries).toBeGreaterThan(0);
    queries = 0;
    h.setNow(NOW + 30_000);
    for (const res of [await h.get('/setup'), await h.get('/setup'), await h.post('/setup', { token: 'x' })]) expect(res.status).toBe(404);
    expect(queries).toBe(0);
  });

  it('[DEPLOYOPS-009, DEPLOYOPS-010] the code is converted once, the credentials are stored encrypted and audited, and the page closes', async () => {
    const h = await harness();
    const { value } = await signIn(h);
    const state = await setupState(TOKEN, await nonceOf(value));
    const res = await h.get('/setup/github/callback?code=code_123-abc&state=' + state, value);
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([{ url: 'https://api.github.com/app-manifests/code_123-abc/conversions', method: 'POST' }]);
    const page = await res.text();
    expect(page).toContain('https://github.com/apps/yomorai-acme/installations/new');
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);

    const sealed = (await readSealed(h.driver))!;
    expect(sealed).toMatchObject({ name: APP_RECORD, keyVersion: 'v1' });
    expect(sealed.iv).toMatch(/^[0-9a-f]{24}$/);
    const raw = JSON.stringify(await h.driver.all('SELECT * FROM app_credentials'));
    for (const secret of [conversion.pem.split('\n')[1]!, conversion.webhook_secret, conversion.client_secret]) expect(raw).not.toContain(secret);
    expect(await openCredentials(KEY, sealed)).toEqual(credentials());

    expect(h.audits).toEqual([expect.objectContaining({ action: 'config_changed', outcome: 'success', target: { subject: 'github_app:yomorai-acme' } })]);
    const logged = JSON.stringify(h.logs) + JSON.stringify(h.audits);
    for (const secret of [TOKEN, KEY, conversion.webhook_secret, conversion.client_secret, 'code_123-abc', conversion.pem.split('\n')[1]!]) expect(logged).not.toContain(secret);

    expect((await h.get('/setup')).status).toBe(404);
    expect((await h.get('/setup/github/callback?code=code_123-abc&state=' + state, value)).status).toBe(404);
    expect(h.calls).toHaveLength(1);
  });

  it('[DEPLOYOPS-009] an answer from GitHub that is not a manifest conversion stores nothing', async () => {
    for (const reply of [
      () => Response.json({ message: 'Not Found' }, { status: 404 }),
      () => Response.json({ ...conversion, pem: 'not a key' }, { status: 201 }),
      () => Response.json({ ...conversion, html_url: 'javascript:alert(1)' }, { status: 201 }),
      () => new Response('<html>', { status: 201 }),
    ]) {
      const h = await harness({ github: reply });
      const { value } = await signIn(h);
      const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
      expect(res.status).toBe(502);
      const text = await res.text();
      // A 2xx answer means GitHub converted the code: the App probably exists and must be deleted before a retry.
      if (reply().ok) expect(text).toMatch(/probably created the App[\s\S]*Delete the new App/);
      else expect(text).toMatch(/did not accept the code/);
      expect(await readSealed(h.driver)).toBeNull();
      expect((await h.get('/setup', value)).status).toBe(200);
    }
  });

  it('[DEPLOYOPS-009] GitHub unreachable: the page says the code is single-use instead of inviting a reload', async () => {
    const h = await harness({
      github: () => {
        throw new TypeError('network down');
      },
    });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toMatch(/reload/i);
    expect(text).toMatch(/used only once/);
  });

  /** A database whose writes to app_credentials fail `failures` times (Infinity: always). */
  const failingWrites =
    (failures: number) =>
    (driver: SqlDriver): SqlDriver & { attempts: number } => {
      const wrapped = {
        attempts: 0,
        all: driver.all.bind(driver),
        batch: driver.batch.bind(driver),
        run: async (sql: string, params?: readonly (string | number | null)[]) => {
          if (sql.startsWith('INSERT INTO app_credentials') && wrapped.attempts++ < failures) throw new Error('D1_ERROR: network connection lost');
          return driver.run(sql, params);
        },
      };
      return wrapped;
    };

  it('[DEPLOYOPS-009] a failed write of the credentials is retried, and the setup completes', async () => {
    const h = await harness({ wrap: failingWrites(2) });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(200);
    expect(await openCredentials(KEY, (await readSealed(h.driver))!)).toEqual(credentials());
    expect(h.logs.filter((e) => e.event === 'setup_store_failed')).toHaveLength(2);
  });

  it('[DEPLOYOPS-009] when the credentials cannot be stored, a no-store page says how to finish with Worker secrets and shows no credential', async () => {
    const h = await harness({ wrap: failingWrites(Infinity) });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).toContain('could not store its credentials in the database after ' + STORE_ATTEMPTS + ' attempts.');
    expect(text).toContain('123456');
    expect(text).toContain('yomorai-acme');
    expect(text).toContain(conversion.client_id);
    for (const name of ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET']) expect(text).toContain(name);
    for (const secret of [conversion.pem.split('\n')[1]!, conversion.webhook_secret, conversion.client_secret]) expect(text).not.toContain(secret);
    expect(await readSealed(h.driver)).toBeNull();
    expect(JSON.stringify(h.logs)).not.toContain(conversion.client_secret);
  });

  it('[DEPLOYOPS-009] when another tab stored an App first, the page names both and changes nothing', async () => {
    const h = await harness({
      // While GitHub converts this code, a setup in another tab stores its own App.
      github: async (_url, driver) => {
        await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials({ appId: '999', slug: 'yomorai-other' })));
        return Response.json(conversion, { status: 201 });
      },
    });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).toContain('yomorai-other');
    expect(text).toContain('yomorai-acme');
    expect(await openCredentials(KEY, (await readSealed(h.driver))!)).toMatchObject({ appId: '999' });
    expect(h.audits).toHaveLength(0);
  });

  it('[DEPLOYOPS-009] a failed audit write after the credentials are stored is logged, not turned into an error', async () => {
    const h = await harness({
      audit: async () => {
        throw new Error('audit chain busy');
      },
    });
    const { value } = await signIn(h);
    const res = await h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(value))), value);
    expect(res.status).toBe(200);
    expect(await readSealed(h.driver)).not.toBeNull();
    expect(h.logs.map((e) => e.event)).toContain('setup_audit_failed');
  });
});

describe('one-click setup: encrypted credentials (DEPLOYOPS-010)', () => {
  it('[DEPLOYOPS-010] a sealed record opens with its key, and every seal uses a fresh IV', async () => {
    const a = await sealCredentials(KEY, 'v1', credentials());
    const b = await sealCredentials(KEY, 'v1', credentials());
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(await openCredentials(KEY, a)).toEqual(credentials());
    expect(await openCredentials(KEY, b)).toEqual(credentials());
  });

  it('[DEPLOYOPS-010] an altered ciphertext or IV, another key, another record name or a relabelled key version fails as invalid_config', async () => {
    const sealed = await sealCredentials(KEY, 'v1', credentials());
    const flip = (hex: string, at: number) => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
    const variants: [string, string, SealedRecord][] = [
      ['ciphertext', KEY, { ...sealed, ciphertext: flip(sealed.ciphertext, 10) }],
      ['tag', KEY, { ...sealed, ciphertext: flip(sealed.ciphertext, sealed.ciphertext.length - 1) }],
      ['iv', KEY, { ...sealed, iv: flip(sealed.iv, 0) }],
      ['key', OTHER_KEY, sealed],
      ['name', KEY, { ...sealed, name: 'other_record' }],
      ['version', KEY, { ...sealed, keyVersion: 'v2' }],
    ];
    for (const [, key, record] of variants) await expect(openCredentials(key, record)).rejects.toMatchObject({ code: 'invalid_config' });

    // Stored, the damaged record is a configuration error, never "not configured".
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, variants[0]![2]);
    await expect(appEnv({ YOMORAI_CREDENTIALS_KEY: KEY }, driver)).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('[DEPLOYOPS-010] the key must be 32 bytes of hex; without one, stored credentials are not read', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()));
    for (const YOMORAI_CREDENTIALS_KEY of [undefined, '', 'abc', 'zz'.repeat(32), KEY + '00']) {
      await expect(appEnv({ YOMORAI_CREDENTIALS_KEY }, driver)).rejects.toMatchObject({ code: 'invalid_config' });
    }
  });

  it('[DEPLOYOPS-010] a record is written once; a second setup cannot replace it', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    expect(await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()))).toBe(true);
    expect(await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials({ appId: '999' })))).toBe(false);
    expect(await appEnv({ YOMORAI_CREDENTIALS_KEY: KEY }, driver)).toMatchObject({ GITHUB_APP_ID: '123456' });
    expect(await openCredentials(KEY, (await readSealed(driver))!)).toMatchObject({ appId: '123456' });
  });

  it('[DEPLOYOPS-010] secrets take precedence: with GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY set, nothing stored is read', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()));
    const env = { GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY: 'env-key', GITHUB_WEBHOOK_SECRET: 'env-webhook-secret', YOMORAI_CREDENTIALS_KEY: OTHER_KEY };
    // The other key would fail to decrypt the record: it is never tried.
    expect(await appEnv(env, driver)).toBe(env);

    const fromStore = await appEnv({ YOMORAI_CREDENTIALS_KEY: KEY, SESSION_SECRET: 'session' }, driver);
    expect(fromStore).toMatchObject({
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: PEM,
      GITHUB_WEBHOOK_SECRET: conversion.webhook_secret,
      GITHUB_CLIENT_ID: conversion.client_id,
      GITHUB_CLIENT_SECRET: conversion.client_secret,
      SESSION_SECRET: 'session',
    });
  });

  it('[DEPLOYOPS-010] the five App values come from one source: a stray secret of another App is never mixed with the stored App', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()));
    const env = { YOMORAI_CREDENTIALS_KEY: KEY, GITHUB_WEBHOOK_SECRET: 'other-app-webhook-secret', GITHUB_CLIENT_ID: 'other-client', GITHUB_CLIENT_SECRET: '' };
    expect(await appEnv(env, driver)).toMatchObject({
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: PEM,
      GITHUB_WEBHOOK_SECRET: conversion.webhook_secret,
      GITHUB_CLIENT_ID: conversion.client_id,
      GITHUB_CLIENT_SECRET: conversion.client_secret,
    });
    // With the App's id and key in secrets, all five come from the secrets.
    const secrets = { YOMORAI_CREDENTIALS_KEY: KEY, GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY: 'k', GITHUB_WEBHOOK_SECRET: 'w' };
    expect(await appEnv(secrets, driver)).toBe(secrets);
  });

  it('[DEPLOYOPS-010] the resolver returns the same derived environment while the record is unchanged, and a new one after it is replaced or removed', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()));
    let now = NOW;
    const resolve = storedAppResolver({ now: () => now, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 });
    const env = { YOMORAI_CREDENTIALS_KEY: KEY };
    const first = await resolve(env, driver);
    expect(first).not.toBe(env);
    now += 30_000;
    expect(await resolve(env, driver)).toBe(first);
    now += 10 * 60_000;
    // Past the TTL the record is read again; unchanged, the same object comes back (caches keyed by it survive).
    expect(await resolve(env, driver)).toBe(first);

    await driver.run('DELETE FROM app_credentials');
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials({ appId: '777' })));
    now += 61_000;
    const second = await resolve(env, driver);
    expect(second).not.toBe(first);
    expect(second).toMatchObject({ GITHUB_APP_ID: '777' });

    await driver.run('DELETE FROM app_credentials');
    now += 61_000;
    expect(await resolve(env, driver)).toBe(env);
    // With the App in secrets the database is not read.
    const secrets = { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'k' };
    expect(await resolve(secrets, { all: () => Promise.reject(new Error('read')) } as unknown as SqlDriver)).toBe(secrets);
  });

  it('[DEPLOYOPS-010] once stored credentials are read, loggers and stores built from the base environment (the agent, retention, self-test) redact them too', async () => {
    const db = new DatabaseSync(':memory:');
    const driver = d1Driver(d1Of(db));
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    const secret = { webhookSecret: 'webhook-secret-for-redaction-test', clientSecret: 'client-secret-for-redaction-test' };
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials(secret)));
    // What platform.ts appEnvOf does, through the D1 driver.
    const derived = await storedAppResolver({ now: () => NOW, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 })({ YOMORAI_CREDENTIALS_KEY: KEY }, driver);
    expect(derived).toMatchObject({ GITHUB_WEBHOOK_SECRET: secret.webhookSecret });
    // A base environment, as a Durable Object or the cron trigger holds it: no App names at all.
    const base = { SESSION_SECRET: 'session-secret-value-0123456789abcdef' };
    // platform.ts: redactedValues(env) = withStoredSecretValues(secretValues(env, SECRET_NAMES)), used by loggerOf and storeOf.
    const values = withStoredSecretValues(secretValues(base, SECRET_NAMES));
    for (const value of [base.SESSION_SECRET, secret.webhookSecret, secret.clientSecret, PEM, PEM.split('\n')[1]!]) expect(values).toContain(value);
    const { sink, events } = memorySink();
    const redactor = createRedactor(values);
    const logger = createLogger({ sink, redact: (t) => redactor.redact(t) });
    logger.error('github_failed', { message: 'webhook ' + secret.webhookSecret + ' key line ' + PEM.split('\n')[2] + ' client ' + secret.clientSecret });
    const logged = JSON.stringify(events);
    for (const value of [secret.webhookSecret, secret.clientSecret, PEM.split('\n')[2]!]) expect(logged).not.toContain(value);
    expect(storedSecretValues()).toContain(secret.clientSecret);
  });

  it('[DEPLOYOPS-010] configuration failures keep their codes; a failed database read is transient and retryable', () => {
    expect(configurationFailure(new YomoraiError('schema_out_of_date', 'behind'))).toMatchObject({ code: 'schema_out_of_date' });
    expect(configurationFailure(new YomoraiError('invalid_config', 'bad key'))).toEqual({ code: 'invalid_config', message: 'bad key', retryable: false });
    expect(configurationFailure(new Error('D1_ERROR: network connection lost'))).toMatchObject({ code: 'provider_unavailable', retryable: true });
  });

  it('[DEPLOYOPS-010] stored credential values are redacted like the secrets they stand for, and so are the setup token and the key', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials()));
    const env = await appEnv({ YOMORAI_CREDENTIALS_KEY: KEY, SETUP_TOKEN: TOKEN }, driver);
    const values = secretValues(env, SECRET_NAMES);
    for (const secret of [PEM, conversion.webhook_secret, conversion.client_secret, TOKEN, KEY]) expect(values).toContain(secret);
    const redactor = createRedactor(values);
    const text = redactor.redact('webhook ' + conversion.webhook_secret + ' client ' + conversion.client_secret + ' token ' + TOKEN + ' key ' + KEY);
    for (const secret of [conversion.webhook_secret, conversion.client_secret, TOKEN, KEY]) expect(text).not.toContain(secret);
  });

  it('[DEPLOYOPS-010, DEPLOYOPS-005] on a database behind schema version 3, stored credentials are a schema error and the setup page waits for the migration', async () => {
    const driver = nodeSqliteDriver(':memory:');
    const store = new SqlMetadataStore(driver, { clock: { now: () => NOW } });
    await driver.run('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    await expect(appEnv({ YOMORAI_CREDENTIALS_KEY: KEY }, driver)).rejects.toMatchObject({ code: 'schema_out_of_date' });
    const h = await harness();
    const res = await handleSetup(new Request(ORIGIN + '/setup'), { ...h.deps, driver, schemaUpToDate: async () => (await store.schemaStatus()).upToDate });
    expect(res.status).toBe(503);
  });
});

describe('one-click setup: hardening', () => {
  const callback = async (h: Harness, cookie: string) => h.get('/setup/github/callback?code=abc&state=' + (await setupState(TOKEN, await nonceOf(cookie))), cookie);

  it('[DEPLOYOPS-009] a record that exists but cannot be read back is reported as unconfirmed, and no App is called unused', async () => {
    let inserted = false;
    const h = await harness({
      wrap: (driver) => ({
        // The insert finds a record (another tab's, or an earlier attempt of ours), and every read of it after that fails.
        run: async (sql, params) => {
          if (!sql.startsWith('INSERT INTO app_credentials')) return driver.run(sql, params);
          inserted = true;
          return { changes: 0 };
        },
        all: async <T>(sql: string, params?: readonly (string | number | null)[]) => {
          if (inserted && sql.includes('FROM app_credentials')) throw new Error('D1_ERROR: network connection lost');
          return driver.all<T>(sql, params);
        },
        batch: (statements) => driver.batch(statements),
      }),
    });
    const { value } = await signIn(h);
    const res = await callback(h, value);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toMatch(/could not be read back/);
    expect(text).toMatch(/Do not delete/);
    expect(text).not.toMatch(/is not used by anything/);
    expect(h.logs.filter((e) => e.event === 'setup_readback_failed')).toHaveLength(3);
    expect(h.audits).toHaveLength(0);
  });

  it('[DEPLOYOPS-009] a read-back that finds this App (an earlier attempt landed) completes the setup', async () => {
    let inserts = 0;
    const h = await harness({
      wrap: (driver) => ({
        run: async (sql, params) => {
          // The first insert lands but its answer is lost; the retry then finds the record.
          if (sql.startsWith('INSERT INTO app_credentials') && inserts++ === 0) {
            await driver.run(sql, params);
            throw new Error('D1_ERROR: network connection lost');
          }
          return driver.run(sql, params);
        },
        all: <T>(sql: string, params?: readonly (string | number | null)[]) => driver.all<T>(sql, params),
        batch: (statements) => driver.batch(statements),
      }),
    });
    const { value } = await signIn(h);
    expect((await callback(h, value)).status).toBe(200);
    expect(h.audits).toHaveLength(1);
  });

  it('[DEPLOYOPS-008] the token rule is a format, the output of openssl rand -hex 32, and a wrong token is logged and refused without any record', async () => {
    expect(setupTokenProblem(TOKEN)).toBeNull();
    expect(setupTokenProblem('')).toMatch(/not set/);
    for (const bad of [TOKEN.toUpperCase(), TOKEN.slice(2), TOKEN + 'ab', 'z'.repeat(64)]) expect(setupTokenProblem(bad)).toMatch(/64 lower-case hex/);
    const h = await harness();
    for (let i = 0; i < 20; i++) expect((await h.post('/setup', { token: 'wrong-' + i })).status).toBe(403);
    expect(h.logs.filter((e) => e.event === 'setup_token_rejected')).toHaveLength(20);
    // Nothing is written for unauthenticated requests, and the right token is accepted at once.
    expect(await h.driver.all("SELECT key FROM host_state WHERE key LIKE 'setup%'")).toEqual([]);
    expect((await h.post('/setup', { token: TOKEN })).status).toBe(303);
  });

  it('[DEPLOYOPS-008] the setup cookie follows the session cookie rules: __Host- and Secure on HTTPS, neither on a plain-HTTP development server', async () => {
    const h = await harness();
    expect((await signIn(h)).attributes).toMatch(/Secure/);
    const local = await handleSetup(
      new Request('http://localhost:8787/setup', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost:8787' }, body: 'token=' + TOKEN }),
      h.deps,
    );
    const header = local.headers.get('set-cookie') ?? '';
    expect(header).toMatch(/^yomorai_setup=/);
    expect(header).not.toMatch(/Secure/);
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Lax/);
  });

  it('[DEPLOYOPS-008] unauthenticated answers of the Worker do not point at the setup page', () => {
    for (const file of ['index.ts', 'host.ts', 'app-credentials.ts', 'platform.ts']) {
      const source = readFileSync(new URL('../../apps/worker/src/' + file, import.meta.url), 'utf8');
      expect(
        (source.match(/['"`][^'"`\n]*\/setup\b[^'"`\n]*['"`]/g) ?? []).filter((s) => !s.includes('./setup.ts')),
        file,
      ).toEqual([]);
    }
  });

  it('[DEPLOYOPS-010] a malformed stored row is a schema error: invalid_config, never decrypted', async () => {
    for (const bad of [{ iv: 'zz'.repeat(12) }, { iv: 'ab' }, { ciphertext: 'abc' }, { key_version: 'v 1' }, { created_at: 'yesterday' }]) {
      const driver = nodeSqliteDriver(':memory:');
      await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
      const sealed = await sealCredentials(KEY, 'v1', credentials());
      const row = { name: sealed.name, iv: sealed.iv, ciphertext: sealed.ciphertext, key_version: sealed.keyVersion, created_at: sealed.createdAt, ...bad };
      await driver.run('INSERT INTO app_credentials (name, iv, ciphertext, key_version, created_at) VALUES (?, ?, ?, ?, ?)', [row.name, row.iv, row.ciphertext, row.key_version, row.created_at]);
      await expect(appEnv({ YOMORAI_CREDENTIALS_KEY: KEY }, driver)).rejects.toMatchObject({ code: 'invalid_config', message: expect.stringContaining('malformed') });
    }
  });

  it('[DEPLOYOPS-010] a store and a logger built before the credentials arrived reject and redact them once known', async () => {
    const driver = nodeSqliteDriver(':memory:');
    const store = new SqlMetadataStore(driver, { clock: { now: () => NOW }, secretValues: () => withStoredSecretValues([]) });
    await store.migrate();
    const { sink, events } = memorySink();
    const logger = createLogger({ sink, redact: liveRedaction([]) });
    const fresh = { privateKeyPem: PEM, webhookSecret: 'late-webhook-secret-0123456789', clientSecret: 'late-client-secret-0123456789' };
    logger.info('before', { note: 'nothing secret' });
    rememberSecretValues(fresh);
    await expect(store.appendAudit({ actor: { type: 'system', id: 'setup' }, action: 'config_changed', target: {}, outcome: 'success', reason: 'leaked ' + fresh.clientSecret })).rejects.toMatchObject(
      {
        code: 'invalid_input',
      },
    );
    logger.warn('after', { detail: 'webhook ' + fresh.webhookSecret });
    expect(JSON.stringify(events)).not.toContain(fresh.webhookSecret);
  });

  it('[DEPLOYOPS-010] the resolver serves a found App through a failed re-read for at most maxStaleMs, never through a decryption failure', async () => {
    const real = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(real, { clock: { now: () => NOW } }).migrate();
    await writeSealed(real, await sealCredentials(KEY, 'v1', credentials()));
    let failing = false;
    const driver: SqlDriver = {
      run: (sql, params) => real.run(sql, params),
      batch: (s) => real.batch(s),
      all: async <T>(sql: string, params?: readonly (string | number | null)[]) => {
        if (failing) throw new Error('D1_ERROR: network connection lost');
        return real.all<T>(sql, params);
      },
    };
    let now = NOW;
    const stale: number[] = [];
    const resolve = storedAppResolver({ now: () => now, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000, onStale: (_e, age) => void stale.push(age) });
    const env = { YOMORAI_CREDENTIALS_KEY: KEY };
    const first = await resolve(env, driver);
    failing = true;
    now += 5 * 60_000;
    expect(await resolve(env, driver)).toBe(first);
    expect(stale).toEqual([5 * 60_000]);
    // During the outage D1 is asked again only once a TTL has passed since the failure, not on every request.
    let asked = 0;
    const counting: SqlDriver = { ...driver, all: <T>(sql: string, params?: readonly (string | number | null)[]) => (asked++, driver.all<T>(sql, params)) };
    now += 10_000;
    expect(await resolve(env, counting)).toBe(first);
    now += 10_000;
    expect(await resolve(env, counting)).toBe(first);
    expect(asked).toBe(0);
    now += 60_000;
    expect(await resolve(env, counting)).toBe(first);
    expect(asked).toBe(1);
    now = NOW + 16 * 60_000;
    await expect(resolve(env, driver)).rejects.toThrow(/D1_ERROR/);

    // A record that no longer decrypts is not bridged.
    failing = false;
    const other = storedAppResolver({ now: () => now, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 });
    const env2 = { YOMORAI_CREDENTIALS_KEY: KEY };
    await other(env2, driver);
    await real.run('DELETE FROM app_credentials');
    await writeSealed(real, await sealCredentials(OTHER_KEY, 'v1', credentials()));
    now += 61_000;
    await expect(other(env2, driver)).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('[DEPLOYOPS-010] before setup, "no App" is cached too, and forgetting it makes a newly stored App visible at once', async () => {
    const real = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(real, { clock: { now: () => NOW } }).migrate();
    let reads = 0;
    const driver: SqlDriver = {
      run: (s, p) => real.run(s, p),
      batch: (s) => real.batch(s),
      all: <T>(s: string, p?: readonly (string | number | null)[]) => {
        reads++;
        return real.all<T>(s, p);
      },
    };
    let now = NOW;
    const resolve = storedAppResolver({ now: () => now, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 });
    const env = { YOMORAI_CREDENTIALS_KEY: KEY };
    expect(await resolve(env, driver)).toBe(env);
    expect(await resolve(env, driver)).toBe(env);
    expect(reads).toBe(1);
    await writeSealed(real, await sealCredentials(KEY, 'v1', credentials()));
    now += 5_000;
    expect(await resolve(env, driver)).toBe(env);
    resolve.forget(env);
    expect(await resolve(env, driver)).toMatchObject({ GITHUB_APP_ID: '123456' });
  });
});

describe('one-click setup: stored credentials in a review run', () => {
  /** The Workflows step runtime, enough for the stage runner: retries up to the limit, never a NonRetryable. */
  const workflowRuntime = (attempts: Map<string, number>): StepRuntime => ({
    async do(name, config, run) {
      for (let attempt = 1; ; attempt++) {
        attempts.set(name, attempt);
        try {
          return await run();
        } catch (error) {
          if ((error as Error).name === 'NonRetryable' || attempt > config.retries.limit) throw error;
        }
      }
    },
    sleep: async () => {},
  });
  const nonRetryable = (e: YomoraiError) => Object.assign(new Error(e.message), { name: 'NonRetryable', code: e.code });
  const d1Blip = () => Promise.reject(new Error('D1_ERROR: network connection lost'));
  const undecryptable = () => Promise.reject(new YomoraiError('invalid_config', 'The stored GitHub App credentials do not decrypt.'));
  const client = { getRepository: async () => ({ defaultBranch: 'main', isOrgRepo: false, private: true }) } as unknown as GitHubPort;
  /** Fails `times` times with a database error, then answers the client. */
  const flaky = (times: number) => {
    let calls = 0;
    return { calls: () => calls, resolve: async () => (++calls <= times ? d1Blip() : client) };
  };

  it('[DEPLOYOPS-010] the one resolver maps every failure: an unreadable database is provider_unavailable and retryable, a record that does not decrypt is invalid_config and permanent', async () => {
    await expect(githubClient(d1Blip)).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(isPermanent(await githubClient(d1Blip).catch((e: unknown) => e))).toBe(false);
    await expect(githubClient(undecryptable)).rejects.toMatchObject({ code: 'invalid_config' });
    expect(isPermanent(await githubClient(undecryptable).catch((e: unknown) => e))).toBe(true);
    // A schema behind the release keeps its own code, as the API reports it.
    await expect(githubClient(() => Promise.reject(new YomoraiError('schema_out_of_date', 'migrate')))).rejects.toMatchObject({ code: 'schema_out_of_date' });
    // Missing credentials stay null, as on main; a client is the client.
    expect(await githubClient(async () => null)).toBeNull();
    expect(await githubClient(async () => client)).toBe(client);
  });

  it('[DEPLOYOPS-010] prepare: missing credentials and a permanent problem answer invalid_config (so fail and finish run); a transient one is thrown for the step to retry', async () => {
    const prepared: Prepared = { ok: true, inputKey: 'k', maxDurationMinutes: 30 };
    const seen: GitHubPort[] = [];
    const run = async (github: GitHubPort) => (seen.push(github), prepared);
    expect(await prepareStep(undecryptable, run)).toEqual({ ok: false, code: 'invalid_config', message: 'The stored GitHub App credentials do not decrypt.' });
    expect(await prepareStep(async () => null, run)).toEqual({ ok: false, code: 'invalid_config', message: CREDENTIALS_NOT_SET });
    expect(seen).toEqual([]);
    expect(await prepareStep(async () => client, run)).toBe(prepared);
    expect(seen).toEqual([client]);
    const thrown = await prepareStep(d1Blip, run).catch((e: unknown) => e);
    expect(thrown).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(isPermanent(thrown)).toBe(false);
  });

  it('[DEPLOYOPS-010] precapture: missing credentials and a permanent problem fail it with their reason; a transient one is thrown; the client is resolved once for the whole step', async () => {
    const used: GitHubPort[] = [];
    const run = async (github: GitHubPort) => (used.push(github), { status: 'succeeded' });
    expect(await precaptureStep(undecryptable, run)).toEqual({ status: 'failed', reason: 'The stored GitHub App credentials do not decrypt.' });
    expect(await precaptureStep(async () => null, run)).toEqual({ status: 'failed', reason: CREDENTIALS_NOT_SET });
    await expect(precaptureStep(d1Blip, run)).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(used).toEqual([]);
    let resolutions = 0;
    expect(await precaptureStep(async () => (resolutions++, client), run)).toEqual({ status: 'succeeded' });
    expect(resolutions).toBe(1);
    expect(used).toEqual([client]);
  });

  it('[DEPLOYOPS-010] the probe: a database blip is "not ready yet" and the durable wait polls again, reaching the real probe once the database is back; a permanent problem probes without a client', async () => {
    const attempts = new Map<string, number>();
    const sleeps: string[] = [];
    const runtime: StepRuntime = { ...workflowRuntime(attempts), sleep: async (name) => void sleeps.push(name) };
    const { sink, events } = memorySink();
    const logger = createLogger({ sink });
    const deadline = NOW + 10 * 60_000;
    let probedWith: (GitHubPort | null)[] = [];
    let stages = 0;
    // The real probe answers ready with a client; without one, ready too (the stage decides, as on main).
    const steps = (resolve: () => Promise<GitHubPort | null>) =>
      runReviewSteps(runtime, {
        probeDeployments: (deadlineMs) =>
          probeStep(
            resolve,
            logger,
            async (github) => (probedWith.push(github), { ready: true as const }),
            readinessDeadlineOf(deadlineMs, async () => deadline),
          ),
        runUntil: async () => (stages++, { status: 'succeeded' }),
        planned: async () => ({ scenarios: [], maxScenarios: 1, maxDerivedPerRoute: 1 }),
        runBatch: async () => ({ derived: {} }),
        chooseDerived: () => [],
        sureDerived: () => [],
        now: () => NOW,
      });
    // D1 down for the first poll, back for the second: one durable wait, then the real probe with the client.
    const blip = flaky(1);
    expect(await steps(blip.resolve)).toMatchObject({ status: 'succeeded' });
    expect(attempts.get('deployments:probe:1')).toBe(1);
    expect(sleeps).toEqual(['deployments:wait:1']);
    expect(attempts.get('deployments:probe:2')).toBe(1);
    expect(probedWith).toEqual([client]);
    expect(stages).toBeGreaterThan(0);
    expect(events.filter((e) => e.event === 'probe_credentials_unavailable').map((e) => (e as unknown as { code: string }).code)).toEqual(['provider_unavailable']);
    // The not-ready answer itself: the probe's interval and the review's deadline, the step not failed.
    expect(
      await probeStep(
        d1Blip,
        logger,
        async () => ({ ready: true as const }),
        readinessDeadlineOf(undefined, async () => deadline),
      ),
    ).toEqual({ ready: false, retryInMs: PROBE_RETRY_MS, deadlineMs: deadline });
    // A permanent problem, or no credentials: probe without a client, at once, as main does.
    for (const resolve of [undecryptable, async () => null]) {
      attempts.clear();
      sleeps.length = 0;
      probedWith = [];
      expect(await steps(resolve)).toMatchObject({ status: 'succeeded' });
      expect(sleeps).toEqual([]);
      expect(probedWith).toEqual([null]);
    }
    expect(events.filter((e) => e.event === 'probe_without_client').map((e) => (e as unknown as { code: string }).code)).toEqual(['invalid_config']);
  });

  it('[DEPLOYOPS-010, LIFE-013] a database outage that outlasts the wait ends it at the deadline fixed by the first probe, though the Workflow replays after every durable sleep', async () => {
    const { sink, events } = memorySink();
    const logger = createLogger({ sink });
    const READINESS_MS = 5 * 60_000;
    let now = NOW;
    // Workflows semantics: a finished step's result is recorded; a durable sleep ends the run, which is replayed
    // from the start once it has elapsed, finished steps answering from the record.
    const record = new Map<string, unknown>();
    class Replay extends Error {}
    const runtime: StepRuntime = {
      async do(name, _config, run) {
        if (!record.has(name)) record.set(name, await run());
        return structuredClone(record.get(name)) as never;
      },
      async sleep(name, ms) {
        if (record.has(name)) return;
        record.set(name, true);
        now += ms;
        throw new Replay();
      },
    };
    let firstDeadlines = 0;
    const run = () =>
      runReviewSteps(runtime, {
        // What workflow.ts does, with the database down for good: the first probe fixes the deadline from "now".
        probeDeployments: (deadlineMs) =>
          probeStep(
            d1Blip,
            logger,
            async () => ({ ready: true as const }),
            readinessDeadlineOf(deadlineMs, async () => (firstDeadlines++, now + READINESS_MS)),
          ),
        runUntil: async () => ({ status: 'failed', reason: 'deployments not found' }),
        planned: async () => ({ scenarios: [], maxScenarios: 1, maxDerivedPerRoute: 1 }),
        runBatch: async () => ({ derived: {} }),
        chooseDerived: () => [],
        sureDerived: () => [],
        now: () => now,
      });
    let outcome: Awaited<ReturnType<typeof run>> | null = null;
    for (let replays = 0; replays < 200 && !outcome; replays++) {
      outcome = await run().catch((error: unknown) => {
        if (error instanceof Replay) return null;
        throw error;
      });
    }
    expect(outcome).toMatchObject({ status: 'failed' });
    // The deadline was computed once, and the wait ended there: not before, and not a poll interval after.
    expect(firstDeadlines).toBe(1);
    expect(now).toBe(NOW + READINESS_MS);
    const probes = [...record.keys()].filter((k) => k.startsWith('deployments:probe:'));
    // One probe per poll interval; the check after the last sleep uses the last recorded answer.
    expect(probes).toHaveLength(READINESS_MS / PROBE_RETRY_MS);
    for (const name of probes) expect(record.get(name)).toEqual({ ready: false, retryInMs: PROBE_RETRY_MS, deadlineMs: NOW + READINESS_MS });
    expect(events.filter((e) => e.event === 'probe_credentials_unavailable')).toHaveLength(probes.length);
  });

  /** The step runtime with the Workflows boundary: a step's error comes back with only its name and message. */
  const boundaryRuntime = (attempts: Map<string, number>): StepRuntime => {
    const inner = workflowRuntime(attempts);
    return {
      do: (name, config, run) =>
        inner.do(name, config, run).catch((error: unknown) => {
          throw Object.assign(new Error((error as Error).message), { name: (error as Error).name });
        }),
      sleep: (name, ms) => inner.sleep(name, ms),
    };
  };

  it('[DEPLOYOPS-010] the final check is its own step after the cleanup: an outage longer than its retries is given up, logged with its code across the step boundary, and the review still ends with its outcome', async () => {
    const { sink, events } = memorySink();
    const logger = createLogger({ sink });
    const attempts = new Map<string, number>();
    let cleanups = 0;
    const published: GitHubPort[] = [];
    // The database stays down for longer than finish:check retries.
    await expect(
      finishReview(
        boundaryRuntime(attempts),
        {
          cleanup: async () => void cleanups++,
          check: () => finishStep(d1Blip, logger, async (github) => void published.push(github)),
        },
        logger,
      ),
    ).resolves.toBeUndefined();
    expect(cleanups).toBe(1);
    expect(attempts.get('finish')).toBe(1);
    expect(attempts.get('finish:check')).toBe(5);
    expect(published).toEqual([]);
    expect(events.filter((e) => e.event === 'check_not_published').map((e) => (e as unknown as { code: string }).code)).toEqual(['provider_unavailable']);
    // A blip shorter than the retries: the check is published; the cleanup is not repeated.
    attempts.clear();
    const blip = flaky(2);
    await finishReview(boundaryRuntime(attempts), { cleanup: async () => void cleanups++, check: () => finishStep(blip.resolve, logger, async (github) => void published.push(github)) }, logger);
    expect(cleanups).toBe(2);
    expect(attempts.get('finish:check')).toBe(3);
    expect(published).toEqual([client]);
  });

  it('[DEPLOYOPS-010] finish and finish:check are independent: a cleanup that fails past its retries is logged and the check is still published', async () => {
    const { sink, events } = memorySink();
    const logger = createLogger({ sink });
    const attempts = new Map<string, number>();
    const published: GitHubPort[] = [];
    // What run() does: finish the review, then return its outcome.
    const run = async () => {
      await finishReview(
        boundaryRuntime(attempts),
        {
          cleanup: () => Promise.reject(new YomoraiError('provider_unavailable', 'ledger unreachable', { retryable: true })),
          check: () =>
            finishStep(
              async () => client,
              logger,
              async (github) => void published.push(github),
            ),
        },
        logger,
      );
      return { status: 'failed', reason: 'stage failed' };
    };
    expect(await run()).toEqual({ status: 'failed', reason: 'stage failed' });
    expect(attempts.get('finish')).toBe(5);
    expect(attempts.get('finish:check')).toBe(1);
    expect(published).toEqual([client]);
    expect(events.filter((e) => e.event === 'release_failed').map((e) => (e as unknown as { code: string }).code)).toEqual(['provider_unavailable']);
    expect(events.filter((e) => e.event === 'check_not_published')).toEqual([]);
    // The code travels in the message, the only part besides the name that crosses the boundary.
    expect(codeOfStepError(withCodeInMessage(new YomoraiError('invalid_config', 'x')))).toBe('invalid_config');
    expect(codeOfStepError(new Error('plain'))).toBe('error');
  });

  it('[DEPLOYOPS-010] a stage step resolves the client eagerly: a database blip is retried by the stage runner, never turned into an internal or permanent failure', async () => {
    const attempts = new Map<string, number>();
    const blip = flaky(2);
    let built = 0;
    const stage = (resolve: () => Promise<GitHubPort | null>) =>
      withResolvedGithub(
        resolve,
        (github) => (built++, { ports: { github }, done: async () => {} }),
        async (ports) => ({ status: ports.github ? ('succeeded' as const) : ('failed' as const) }),
        nonRetryable,
      );
    const run = (resolve: () => Promise<GitHubPort | null>) =>
      runReviewSteps(workflowRuntime(attempts), {
        probeDeployments: async () => ({ ready: true }),
        runUntil: () => stage(resolve),
        planned: async () => ({ scenarios: [], maxScenarios: 1, maxDerivedPerRoute: 1 }),
        runBatch: async () => ({ derived: {} }),
        chooseDerived: () => [],
        sureDerived: () => [],
        now: () => NOW,
      });
    expect(await run(blip.resolve)).toMatchObject({ status: 'succeeded' });
    expect(attempts.get('stage:discover_deployments')).toBe(3);
    expect(blip.calls()).toBe(3);
    // Ports are built once per attempt that resolved: none for the failed attempts.
    expect(built).toBe(1);
    // A database that stays down exhausts the step's retries with the retryable error, not a NonRetryable one.
    attempts.clear();
    const down = await run(d1Blip).catch((e: unknown) => e);
    expect(down).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect((down as Error).name).not.toBe('NonRetryable');
    expect(attempts.get('stage:discover_deployments')).toBe(4);
    // A record that does not decrypt: permanent at once.
    attempts.clear();
    await expect(run(undecryptable)).rejects.toMatchObject({ name: 'NonRetryable', code: 'invalid_config' });
    expect(attempts.get('stage:discover_deployments')).toBe(1);
  });

  it('[DEPLOYOPS-010] the final check: a transient credential problem is thrown, so finish:check retries; a permanent one gives the check up, logged, and never throws', async () => {
    const { sink, events } = memorySink();
    const logger = createLogger({ sink });
    const published: GitHubPort[] = [];
    const publish = async (github: GitHubPort) => void published.push(github);
    // Permanent: given up, logged, no error.
    await finishStep(undecryptable, logger, publish);
    expect(events.filter((e) => e.event === 'check_not_published').map((e) => (e as unknown as { code: string }).code)).toEqual(['invalid_config']);
    // No credentials: nothing to publish.
    await finishStep(async () => null, logger, publish);
    expect(published).toEqual([]);
    // Transient: thrown, retryable, for the step's own retries.
    await expect(finishStep(d1Blip, logger, publish)).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    // Through the step runtime: finish:check's own retries cover a blip, and the check is published.
    const attempts = new Map<string, number>();
    const blip = flaky(2);
    await workflowRuntime(attempts).do('finish:check', { retries: { limit: 4, delay: '5 seconds', backoff: 'exponential' }, timeout: '2 minutes' }, () => finishStep(blip.resolve, logger, publish));
    expect(attempts.get('finish:check')).toBe(3);
    expect(published).toEqual([client]);
  });

  it('[DEPLOYOPS-010] ports built after the resolution carry the stored values in secretValues, in an isolate that had read nothing before', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    const secret = { webhookSecret: 'fresh-isolate-webhook-0123456789', clientSecret: 'fresh-isolate-client-0123456789' };
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials(secret)));
    const base = { YOMORAI_CREDENTIALS_KEY: KEY, SESSION_SECRET: 'session-secret-0123456789abcdef' };
    // A fresh isolate: its own resolver, nothing read, the stored values unknown.
    expect(withStoredSecretValues(secretValues(base, SECRET_NAMES))).not.toContain(secret.webhookSecret);
    const resolve = storedAppResolver({ now: () => NOW, ttlMs: 60_000, noneTtlMs: 15_000, maxStaleMs: 15 * 60_000 });
    // What withEnginePorts does: resolve the client, then build the ports (engine-ports.ts: secretValues = redactedValues(env)).
    const secretValuesOfPorts = await withResolvedGithub(
      async () => (((await resolve(base, driver)) as Record<string, unknown>).GITHUB_APP_ID ? client : null),
      (github) => ({ ports: { github, secretValues: withStoredSecretValues(secretValues(base, SECRET_NAMES)) }, done: async () => {} }),
      async (ports) => (expect(ports.github).toBe(client), ports.secretValues),
      nonRetryable,
    );
    expect(secretValuesOfPorts).toEqual(expect.arrayContaining([secret.webhookSecret, secret.clientSecret, PEM, base.SESSION_SECRET]));
  });

  it('[DEPLOYOPS-010] a logger built before an isolate reads the stored credentials (the repository agent wakes without reading them) redacts them once read', async () => {
    const driver = nodeSqliteDriver(':memory:');
    await new SqlMetadataStore(driver, { clock: { now: () => NOW } }).migrate();
    const secret = { webhookSecret: 'agent-webhook-secret-0123456789', clientSecret: 'agent-client-secret-0123456789' };
    await writeSealed(driver, await sealCredentials(KEY, 'v1', credentials(secret)));
    // The agent's logger and store: built from the base environment, before anything was read.
    const { sink, events } = memorySink();
    const logger = createLogger({ sink, redact: liveRedaction(secretValues({ SESSION_SECRET: 'session-secret-0123456789abcdef' }, SECRET_NAMES)) });
    const store = new SqlMetadataStore(driver, { clock: { now: () => NOW }, secretValues: () => withStoredSecretValues([]) });
    // Something in the isolate reads the record (a review step, the API).
    await appEnv({ YOMORAI_CREDENTIALS_KEY: KEY }, driver);
    logger.error('rpc_failed', { message: 'webhook ' + secret.webhookSecret + ' session session-secret-0123456789abcdef' });
    expect(JSON.stringify(events)).not.toContain(secret.webhookSecret);
    expect(JSON.stringify(events)).not.toContain('session-secret-0123456789abcdef');
    await expect(store.appendAudit({ actor: { type: 'system', id: 'agent' }, action: 'config_changed', target: {}, outcome: 'success', reason: secret.clientSecret })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });
});
