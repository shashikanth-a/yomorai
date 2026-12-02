import { describe, expect, it } from 'vitest';
import { ManualClock, type BrowserProvider, type ExecutionRequest, type ExecutionResult, type StoredAuthProfile } from '@yomorai/core';
import { RepoConfig, type AuditInput, type RepoConfigInput } from '@yomorai/schemas';
import { generateKeyHex } from '@yomorai/security';
import { createAuthResolver, substituteCredentials, type AuthResolverDeps, type HumanAuthChannel, type HumanAuthRequest } from './resolver.ts';
import { loadProfileSecret, saveProfileSecret, secretValuesOf } from './secrets.ts';

const REPO = 'acme/shop';
const PREVIEW = 'https://preview.example.com';
const PRODUCTION = 'https://app.example.com';
const PASSWORD = 'correct-horse-battery';
const EMAIL = 'tester@example.com';
const COOKIE = 'sess-7f3a9c1e5b';
const KEY = generateKeyHex();

const login: NonNullable<NonNullable<RepoConfigInput['authProfiles']>[string]['login']> = {
  path: '/login',
  steps: [
    { action: 'type', target: { label: 'Email' }, text: '{{credentials.email}}' },
    { action: 'type', target: { label: 'Password' }, text: '{{ credentials.password }}' },
    { action: 'click', target: { role: 'button', name: 'Sign in' } },
  ],
  success: '#account',
};

const config = (profiles: RepoConfigInput['authProfiles']) =>
  RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: [PRODUCTION], discovery: [{ type: 'static', url: PRODUCTION }] },
      preview: { origins: [PREVIEW, 'https://other.example.com'], discovery: [{ type: 'github-deployments' }] },
    },
    authProfiles: profiles,
  });

function memoryStore() {
  const rows = new Map<string, StoredAuthProfile>();
  const k = (r: string, e: string, p: string) => [r, e, p].join('\n');
  return {
    rows,
    putAuthProfile: async (p: StoredAuthProfile) => void rows.set(k(p.repository, p.environment, p.profileId), p),
    getAuthProfile: async (r: string, e: 'production' | 'preview', p: string) => rows.get(k(r, e, p)) ?? null,
  };
}

const stateWith = (value: string) => ({
  cookies: [
    { name: 'session', value, domain: 'preview.example.com', path: '/' },
    { name: 'tracker', value: 'elsewhere-cookie', domain: 'ads.example.net', path: '/' },
    { name: 'parent', value: 'parent-domain-cookie', domain: '.example.com', path: '/' },
  ],
  origins: [
    { origin: PREVIEW, localStorage: [{ name: 'token', value: 'local-token-1' }] },
    { origin: 'https://other.example.com', localStorage: [{ name: 'token', value: 'local-token-2' }] },
  ],
});

function fakeBrowser(script: (req: ExecutionRequest) => Partial<ExecutionResult>) {
  const requests: ExecutionRequest[] = [];
  const provider: BrowserProvider = {
    name: 'fake-browser',
    async execute(req) {
      requests.push(req);
      const over = script(req);
      const ran = req.stopBefore ?? req.scenario.steps.length;
      return {
        executionId: req.executionId,
        environment: req.environment,
        scenarioId: req.scenario.id,
        browserProvider: 'fake-browser',
        browserVersion: '1.0',
        startedAt: '2026-11-30T10:00:00.000Z',
        endedAt: '2026-11-30T10:00:01.000Z',
        steps: {
          steps: req.scenario.steps.map((s, index) => ({
            index,
            action: s.action,
            outcome: index < ran ? ('succeeded' as const) : ('not_run' as const),
            url: req.baseUrl,
            dialogOpen: false,
            durationMs: 1,
          })),
          completed: req.stopBefore === null,
          stoppedBefore: req.stopBefore,
        },
        checkpoints: [],
        runtime: [],
        resources: { entries: [] },
        blocked: [],
        firstGuardedStep: null,
        authChallenge: null,
        browserSeconds: 1,
        ...(req.captureStorageState ? { storageState: stateWith(COOKIE) } : {}),
        ...over,
      };
    },
    close: async () => {},
  };
  return { provider, requests };
}

function setup(over: Partial<AuthResolverDeps> & { profiles?: RepoConfigInput['authProfiles']; script?: (req: ExecutionRequest) => Partial<ExecutionResult> } = {}) {
  const { profiles, script, ...rest } = over;
  const cfg = config(profiles ?? { tester: { mode: 'authenticated', environment: 'preview', origins: [PREVIEW], login } });
  const store = memoryStore();
  const browser = fakeBrowser(script ?? (() => ({})));
  const audits: AuditInput[] = [];
  const clock = new ManualClock();
  const waits: string[] = [];
  const sleeps: number[] = [];
  const registered: string[] = [];
  const deps: AuthResolverDeps = {
    config: cfg,
    store,
    secrets: { get: async (name) => (name === 'YOMORAI_PROFILE_KEY' ? KEY : null) },
    browser: browser.provider,
    coordinator: { awaitHumanAuth: async (id) => (waits.push(id), { ok: true }) },
    audit: async (r) => void audits.push(r),
    clock,
    // Never resolves unless a test replaces it: the timeout does not fire by accident.
    sleep: (ms) => (sleeps.push(ms), new Promise(() => {})),
    analysis: cfg.analysis,
    registerSecrets: (v) => void registered.push(...v),
    ...rest,
  };
  const save = (payload: Parameters<typeof saveProfileSecret>[0]['payload'], ref: { repository?: string; environment?: 'production' | 'preview'; profileId?: string } = {}) =>
    saveProfileSecret({ store, keyHex: KEY, keyVersion: 'k1', repository: REPO, environment: 'preview', profileId: 'tester', payload, clock, ...ref });
  return { resolver: createAuthResolver(deps), deps, store, browser, audits, clock, waits, sleeps, registered, save };
}

const ask = (over: Partial<Parameters<ReturnType<typeof createAuthResolver>['stateFor']>[0]> = {}) => ({
  reviewId: 'rev-1',
  repository: REPO,
  environment: 'preview' as const,
  profileId: 'tester',
  baseUrl: PREVIEW,
  executionId: 'ex-1',
  ...over,
});
const text = (v: unknown) => JSON.stringify(v) + (v instanceof Error ? v.message + JSON.stringify((v as { details?: unknown }).details ?? null) : '');

describe('encrypted profile secrets', () => {
  it('[AUTH-004] stores only ciphertext and decrypts it for the same repository, environment and profile', async () => {
    const s = setup();
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    const row = [...s.store.rows.values()][0]!;
    expect(row).toMatchObject({ repository: REPO, environment: 'preview', profileId: 'tester', keyVersion: 'k1', updatedAt: '2026-11-30T10:00:00.000Z' });
    expect(row.encrypted).not.toContain(PASSWORD);
    expect(row.encrypted).not.toContain(EMAIL);
    expect(JSON.parse(row.encrypted)).toMatchObject({ v: 1, keyVersion: 'k1' });
    expect(await loadProfileSecret({ store: s.store, keyHex: KEY, repository: REPO, environment: 'preview', profileId: 'tester' })).toEqual({ credentials: { email: EMAIL, password: PASSWORD } });
    expect(await loadProfileSecret({ store: s.store, keyHex: KEY, repository: REPO, environment: 'preview', profileId: 'nobody' })).toBeNull();
  });

  it('[AUTH-004] a blob moved to another repository, environment or profile, or read with another key, does not decrypt', async () => {
    const s = setup();
    await s.save({ credentials: { password: PASSWORD } });
    const row = [...s.store.rows.values()][0]!;
    for (const moved of [{ repository: 'evil/fork' }, { environment: 'production' as const }, { profileId: 'admin' }]) {
      const target = { repository: REPO, environment: 'preview' as const, profileId: 'tester', ...moved };
      await s.store.putAuthProfile({ ...row, ...target });
      const error = await loadProfileSecret({ store: s.store, keyHex: KEY, ...target }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'invalid_config' });
      expect(text(error)).not.toContain(PASSWORD);
    }
    await expect(loadProfileSecret({ store: s.store, keyHex: generateKeyHex(), repository: REPO, environment: 'preview', profileId: 'tester' })).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('[AUTH-004] secretValuesOf lists credential, cookie and stored values for the redactor', () => {
    expect(secretValuesOf({ credentials: { email: EMAIL, password: PASSWORD, pin: '12' }, storageState: stateWith(COOKIE) }).sort()).toEqual(
      [EMAIL, PASSWORD, COOKIE, 'elsewhere-cookie', 'parent-domain-cookie', 'local-token-1', 'local-token-2'].sort(),
    );
    expect(secretValuesOf(null)).toEqual([]);
    expect(secretValuesOf({ storageState: 'not-a-state' })).toEqual([]);
  });
});

describe('profile selection', () => {
  it('[AUTH-001] an unknown profile or one for the other environment is a configuration error and loads nothing', async () => {
    const s = setup();
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await expect(s.resolver.stateFor(ask({ profileId: 'missing' }))).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(s.resolver.stateFor(ask({ profileId: 'constructor' }))).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(s.resolver.stateFor(ask({ environment: 'production', baseUrl: PRODUCTION }))).rejects.toMatchObject({ code: 'invalid_config' });
    expect(s.browser.requests).toEqual([]);
    expect(s.audits).toEqual([]);
  });

  it('[AUTH-005] a production profile without readOnly: true is refused at run time even if validation was bypassed', async () => {
    const profiles = { prod: { mode: 'authenticated' as const, environment: 'production' as const, origins: [PRODUCTION], readOnly: true, login } };
    expect(() => config({ prod: { ...profiles.prod, readOnly: false } })).toThrow(/readOnly/);
    const s = setup({ profiles });
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } }, { environment: 'production', profileId: 'prod' });
    s.deps.config.authProfiles.prod!.readOnly = false;
    await expect(s.resolver.stateFor(ask({ environment: 'production', profileId: 'prod', baseUrl: PRODUCTION }))).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('readOnly'),
    });
    expect(s.browser.requests).toEqual([]);
    expect(s.audits).toEqual([]);
    // Declared read-only, it loads, and the login keeps production's request guard settings.
    s.deps.config.authProfiles.prod!.readOnly = true;
    await s.resolver.stateFor(ask({ environment: 'production', profileId: 'prod', baseUrl: PRODUCTION }));
    expect(s.browser.requests.at(-1)).toMatchObject({ environment: 'production', allowedOrigins: [PRODUCTION], safeRequests: [] });
  });

  it('[AUTH-006] credentials are not used on an origin the profile does not declare', async () => {
    const s = setup();
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await expect(s.resolver.stateFor(ask({ baseUrl: 'https://other.example.com' }))).rejects.toMatchObject({ code: 'origin_not_allowed' });
    expect(s.browser.requests).toEqual([]);
  });

  it('[AUTH-006, DEPLOY-007] a preview host matched by a pattern is said to be why the profile was not applied', async () => {
    const s = setup();
    s.deps.config.environments.preview.origins.push('https://*.shop.pages.dev');
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await expect(s.resolver.stateFor(ask({ baseUrl: 'https://3f2a1b9c.shop.pages.dev/' }))).rejects.toMatchObject({
      code: 'origin_not_allowed',
      message: expect.stringContaining('not applied: the preview host https://3f2a1b9c.shop.pages.dev was matched by a pattern'),
    });
    expect(s.browser.requests).toEqual([]);
  });
});

describe('authenticated mode', () => {
  it('[AUTH-001, AUTH-006] a stored browser state is returned restricted to the declared origins, without a login', async () => {
    const s = setup();
    await s.save({ storageState: stateWith(COOKIE) });
    const state = await s.resolver.stateFor(ask());
    expect(s.browser.requests).toEqual([]);
    expect(state).toEqual({
      origins: [PREVIEW],
      storageState: {
        cookies: [{ name: 'session', value: COOKIE, domain: 'preview.example.com', path: '/' }],
        origins: [{ origin: PREVIEW, localStorage: [{ name: 'token', value: 'local-token-1' }] }],
      },
    });
  });

  it('[AUTH-001, AUTH-004] runs the login flow in the same environment with credentials substituted, and does not persist the captured state', async () => {
    const s = setup();
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    const before = [...s.store.rows.values()].map((r) => r.encrypted);
    const state = await s.resolver.stateFor(ask());
    const [probe, run] = s.browser.requests;
    // First a look at the page that stops before anything is typed, then the flow itself.
    expect(probe).toMatchObject({ executionId: 'ex-1-login-probe', stopBefore: 1, captureStorageState: false, auth: null });
    expect(run).toMatchObject({
      executionId: 'ex-1-login',
      environment: 'preview',
      baseUrl: PREVIEW,
      stopBefore: null,
      captureStorageState: true,
      auth: null,
      allowedOrigins: [PREVIEW, 'https://other.example.com'],
    });
    expect(run!.scenario.steps).toEqual([
      { action: 'navigate', path: '/login' },
      { action: 'type', target: { label: 'Email' }, text: EMAIL, clear: true },
      { action: 'type', target: { label: 'Password' }, text: PASSWORD, clear: true },
      { action: 'click', target: { role: 'button', name: 'Sign in' } },
      { action: 'waitFor', target: { css: '#account' }, state: 'visible', timeoutMs: 15000 },
    ]);
    expect(state!.origins).toEqual([PREVIEW]);
    expect((state!.storageState as { cookies: { domain: string }[] }).cookies.map((c) => c.domain)).toEqual(['preview.example.com']);
    expect((state!.storageState as { origins: { origin: string }[] }).origins.map((o) => o.origin)).toEqual([PREVIEW]);
    expect([...s.store.rows.values()].map((r) => r.encrypted)).toEqual(before);
    // The host learns what to redact: the typed values and the new session cookie.
    expect(s.registered).toEqual(expect.arrayContaining([EMAIL, PASSWORD, COOKIE]));
  });

  it('[AUDIT-001, AUTH-004] every load is audited with profile, review and execution, and without the secret', async () => {
    const s = setup();
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await s.resolver.stateFor(ask({ reviewId: 'rev-9', executionId: 'ex-9' }));
    expect(s.audits).toEqual([
      {
        actor: { type: 'system', id: 'auth-profiles' },
        action: 'credential_accessed',
        target: { repository: REPO, reviewId: 'rev-9', executionId: 'ex-9', subject: 'auth-profile:tester:preview' },
        outcome: 'success',
        reason: 'credentials_loaded',
        timestamp: '2026-11-30T10:00:00.000Z',
      },
    ]);
    for (const secret of [EMAIL, PASSWORD, COOKIE, KEY]) expect(JSON.stringify(s.audits)).not.toContain(secret);
    // A load that fails is recorded too.
    const none = setup();
    await expect(none.resolver.stateFor(ask())).rejects.toMatchObject({ code: 'invalid_config' });
    expect(none.audits).toMatchObject([{ action: 'credential_accessed', outcome: 'failure', reason: 'profile_load_failed' }]);
    const keyless = setup({ secrets: { get: async () => null } });
    await keyless.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await expect(keyless.resolver.stateFor(ask())).rejects.toMatchObject({ code: 'invalid_config', message: expect.stringContaining('YOMORAI_PROFILE_KEY') });
    expect(keyless.audits).toMatchObject([{ outcome: 'failure' }]);
  });

  it('[AUTH-003] a challenge on the sign-in page stops the login before anything is typed', async () => {
    for (const kind of ['captcha', 'mfa'] as const) {
      const s = setup({ script: () => ({ authChallenge: kind }) });
      await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
      const error = await s.resolver.stateFor(ask()).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'auth_challenge_detected', retryable: false, details: { challenge: kind } });
      // Only the look at the page ran; the execution that types was never started.
      expect(s.browser.requests.map((r) => r.stopBefore)).toEqual([1]);
      expect(text(error)).not.toContain(PASSWORD);
    }
  });

  it('[AUTH-003] a challenge that appears after submitting ends with auth_challenge_detected and no state', async () => {
    const s = setup({ script: (req) => (req.stopBefore === null ? { authChallenge: 'mfa', steps: { steps: [], completed: false, stoppedBefore: null } } : {}) });
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    await expect(s.resolver.stateFor(ask())).rejects.toMatchObject({ code: 'auth_challenge_detected' });
    expect(s.browser.requests).toHaveLength(2);
  });

  it('[AUTH-004] a failed login reports the step, never the typed text or the browser message', async () => {
    const s = setup({
      script: (req) =>
        req.stopBefore === null
          ? {
              steps: {
                completed: false,
                stoppedBefore: null,
                steps: req.scenario.steps.map((st, index) => ({
                  index,
                  action: st.action,
                  outcome: index === 4 ? ('error' as const) : ('succeeded' as const),
                  url: PREVIEW,
                  dialogOpen: false,
                  durationMs: 1,
                  ...(index === 4 ? { message: 'locator.fill("' + PASSWORD + '") timed out' } : {}),
                })),
              },
            }
          : {},
    });
    await s.save({ credentials: { email: EMAIL, password: PASSWORD } });
    const error = await s.resolver.stateFor(ask()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'not_authorized', message: expect.stringContaining('success selector did not appear') });
    expect(text(error)).not.toContain(PASSWORD);
    expect(text(error)).not.toContain(EMAIL);
  });

  it('[AUTH-004] placeholders are replaced only in typed text, and an unknown credential name is a configuration error', () => {
    const steps = substituteCredentials(
      [
        { action: 'type', target: { label: 'x' }, text: 'a-{{credentials.a}}-{{credentials.a}}', clear: true },
        { action: 'navigate', path: '/{{credentials.a}}' },
      ],
      { a: 'VALUE' },
      'p',
    );
    expect(steps).toEqual([
      { action: 'type', target: { label: 'x' }, text: 'a-VALUE-VALUE', clear: true },
      { action: 'navigate', path: '/{{credentials.a}}' },
    ]);
    expect(() => substituteCredentials([{ action: 'type', target: { label: 'x' }, text: '{{credentials.toString}}', clear: true }], { a: 'VALUE' }, 'p')).toThrow(/credential "toString"/);
  });
});

describe('human-assisted mode', () => {
  const profiles = { sso: { mode: 'human_assisted' as const, environment: 'preview' as const, origins: [PREVIEW], login: { ...login, path: '/sso' }, humanTimeoutMinutes: 20 } };
  function channel() {
    const opened: HumanAuthRequest[] = [];
    let finish: (r: { storageState: unknown } | null) => void = () => {};
    let signal: AbortSignal | null = null;
    const c: HumanAuthChannel = {
      open: async (input) => {
        opened.push(input);
        return { sessionUrl: 'https://live.example.net/s/one-time-link', expiresAt: input.expiresAt, waitForCompletion: (s) => ((signal = s), new Promise((resolve) => (finish = resolve))) };
      },
    };
    return { c, opened, finish: (r: { storageState: unknown } | null) => finish(r), signal: () => signal };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('[AUTH-002] pauses the review, opens a time-limited session, resumes on completion and uses the state for that execution only', async () => {
    const ch = channel();
    const notified: unknown[] = [];
    const resumed: string[] = [];
    const s = setup({
      profiles,
      humanAuth: ch.c,
      notify: async (i) => void notified.push(i),
      coordinator: { awaitHumanAuth: async () => ({ ok: true }), resumeFromHumanAuth: async (id) => (resumed.push(id), { ok: true }) },
    });
    const pending = s.resolver.stateFor(ask({ profileId: 'sso' }));
    await tick();
    expect(ch.opened).toEqual([
      {
        reviewId: 'rev-1',
        executionId: 'ex-1',
        repository: REPO,
        environment: 'preview',
        profileId: 'sso',
        loginUrl: PREVIEW + '/sso',
        successSelector: '#account',
        origins: [PREVIEW],
        expiresAt: '2026-11-30T10:20:00.000Z',
      },
    ]);
    expect(notified).toEqual([{ reviewId: 'rev-1', profileId: 'sso', environment: 'preview', sessionUrl: 'https://live.example.net/s/one-time-link', expiresAt: '2026-11-30T10:20:00.000Z' }]);
    expect(s.sleeps).toEqual([20 * 60_000]);
    expect(s.audits.map((a) => a.action)).toEqual(['human_auth_requested']);
    ch.finish({ storageState: stateWith(COOKIE) });
    const state = await pending;
    expect(state!.origins).toEqual([PREVIEW]);
    expect((state!.storageState as { cookies: { value: string }[] }).cookies.map((c) => c.value)).toEqual([COOKIE]);
    expect(resumed).toEqual(['rev-1']);
    expect(s.audits.map((a) => [a.action, a.outcome])).toEqual([
      ['human_auth_requested', 'success'],
      ['human_auth_completed', 'success'],
    ]);
    // No stored secret was read or written, the session link is not in the audit log, and the session is closed.
    expect(s.store.rows.size).toBe(0);
    expect(JSON.stringify(s.audits)).not.toContain('one-time-link');
    expect(JSON.stringify(s.audits)).not.toContain(COOKIE);
    expect(ch.signal()!.aborted).toBe(true);
    expect(s.browser.requests).toEqual([]);
  });

  it('[AUTH-002] times out to human_auth_timeout after the configured period and closes the session', async () => {
    const ch = channel();
    let expire: () => void = () => {};
    const s = setup({ profiles, humanAuth: ch.c, sleep: () => new Promise<void>((r) => (expire = r)) });
    const pending = s.resolver.stateFor(ask({ profileId: 'sso' })).catch((e: unknown) => e);
    await tick();
    expire();
    expect(await pending).toMatchObject({ code: 'human_auth_timeout', message: expect.stringContaining('20 minutes') });
    expect(s.audits.map((a) => [a.action, a.outcome, a.reason])).toEqual([
      ['human_auth_requested', 'success', expect.any(String)],
      ['human_auth_completed', 'failure', 'human_auth_timeout'],
    ]);
    expect(ch.signal()!.aborted).toBe(true);
  });

  it('[AUTH-002] a session that ends without a login, a review that cannot pause and a host without a channel all fail without state', async () => {
    const ch = channel();
    const s = setup({ profiles, humanAuth: ch.c });
    const pending = s.resolver.stateFor(ask({ profileId: 'sso' })).catch((e: unknown) => e);
    await tick();
    ch.finish(null);
    expect(await pending).toMatchObject({ code: 'human_auth_timeout', details: { reason: 'session_ended_without_login' } });

    const refused = setup({ profiles, humanAuth: channel().c, coordinator: { awaitHumanAuth: async () => ({ ok: false, reason: 'illegal_transition' }) } });
    await expect(refused.resolver.stateFor(ask({ profileId: 'sso' }))).rejects.toMatchObject({ code: 'stale_review' });
    await expect(setup({ profiles }).resolver.stateFor(ask({ profileId: 'sso' }))).rejects.toMatchObject({ code: 'invalid_config' });
  });
});
