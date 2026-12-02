import { appManifest, type AppManifest } from '@yomorai/github';
import { ManifestConversion, SetupAppForm, SetupCallbackQuery, SetupTokenForm, YomoraiError, type AuditInput, type StoredAppCredentials } from '@yomorai/schemas';
import { escapeHtml, fromHex, hmacSha256Hex, sha256Hex, timingSafeEqual, toHex, utf8 } from '@yomorai/security';
import type { SqlDriver } from '@yomorai/storage';
import type { Logger } from '@yomorai/telemetry';
import {
  anyAppSecret,
  appInSecrets,
  configurationFailure,
  credentialsKeyOf,
  KEY_VERSION,
  openCredentials,
  readSealed,
  rememberSecretValues,
  sealCredentials,
  writeSealed,
  type SealedRecord,
} from './app-credentials.ts';
import { cookieOf, secureOf, setCookie } from './session.ts';

/**
 * The setup page of a deployment made with the "Deploy to Cloudflare" button
 * (DEPLOYOPS-008, DEPLOYOPS-009). It creates the deployment's GitHub App with
 * GitHub's App manifest flow and stores the App's credentials, encrypted, in
 * the deployment's own D1 database (app-credentials.ts).
 *
 *   GET  /setup                   the token form, or, with a setup cookie, the App form
 *   POST /setup                   check SETUP_TOKEN; on success set the setup cookie
 *   POST /setup/app               the manifest, in a form that posts it to GitHub
 *   GET  /setup/github/callback   GitHub's redirect: check the state, convert the code, store
 *
 * Every route answers 404 once an App is configured, by secrets or stored
 * credentials. Until then they need `SETUP_TOKEN` (exactly 64 lower-case hex
 * characters, `openssl rand -hex 32`), compared in constant time. The setup cookie proves the token was presented
 * without containing it: an expiry, when the token was entered, and a nonce,
 * MACed with the token. It is
 * SameSite=Lax, not Strict: GitHub's redirect to the callback is a top-level
 * cross-site navigation, and a Strict cookie would not come with it. The
 * callback's CSRF defence is the manifest flow's `state`, a MAC of the
 * cookie's nonce, so a callback is accepted only in the browser that started
 * it. The form posts are refused when they come from another site (`Origin`,
 * `Sec-Fetch-Site`), and a Lax cookie is not sent with a cross-site post
 * anyway. Neither the token, the code nor anything GitHub returns is logged.
 *
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */

/** The setup cookie's name on HTTPS (every deployment); `yomorai_setup` on plain-HTTP development servers. */
export const SETUP_COOKIE = '__Host-yomorai_setup';
const setupCookieName = (request: Request): string => (secureOf(request) ? SETUP_COOKIE : 'yomorai_setup');
/**
 * Lifetime of the setup cookie: an hour. It is issued again, for a fresh hour, when the owner continues to GitHub
 * (`POST /setup/app`), so the session outlives the code GitHub then issues (valid for an hour), but never past
 * SETUP_SESSION_MAX_MS from entering the token.
 */
export const SETUP_COOKIE_TTL_MS = 60 * 60_000;
/** The absolute limit of a setup session: renewing the cookie never takes it past two hours from entering the token. */
export const SETUP_SESSION_MAX_MS = 2 * 60 * 60_000;
/** DEPLOYOPS-008 (design D7): what `openssl rand -hex 32` prints, and nothing else. */
export const SETUP_TOKEN_FORMAT = /^[0-9a-f]{64}$/;

/**
 * DEPLOYOPS-008: why `token` cannot open the setup page, or null. It must be exactly 64 lower-case hex
 * characters, the output of `openssl rand -hex 32`: a format, not a strength estimate. Whether the value is
 * random is the owner's to ensure; the documented command makes it 256 random bits.
 */
export function setupTokenProblem(token: string): string | null {
  if (token === '') return 'SETUP_TOKEN is not set.';
  if (!SETUP_TOKEN_FORMAT.test(token)) return 'SETUP_TOKEN must be exactly 64 lower-case hex characters (the output of openssl rand -hex 32).';
  return null;
}

export interface SetupDeps {
  /** String settings and secrets of the deployment. */
  settings: Record<string, string | undefined>;
  /** The deployment's D1 database. */
  driver: SqlDriver;
  /**
   * DEPLOYOPS-010: whether an App is configured, by secrets or stored credentials: the resolver production uses
   * (platform.ts `appEnvOf`). Throws `invalid_config` when a stored record cannot be used.
   */
  configured(): Promise<boolean>;
  schemaUpToDate(): Promise<boolean>;
  fetch: typeof fetch;
  now(): number;
  logger: Logger;
  audit?(record: AuditInput): Promise<unknown>;
  githubUrl?: string;
  apiUrl?: string;
  /** Base delay between attempts at storing or reading back the credentials (default 250 ms, times the attempt number). */
  retryDelayMs?: number;
  /** Called once the credentials are stored, so the isolate stops trusting its cached "no App". */
  onStored?(): void;
}

/** DEPLOYOPS-009: what the owner does when the code was (probably) converted but the answer could not be used. */
const APP_PROBABLY_CREATED =
  'GitHub probably created the App, but this deployment could not use its answer, and the code it sent can be used only once. ' +
  'Delete the new App in your <a href="https://github.com/settings/apps">GitHub App settings</a> (for an organization: the organization\'s settings, Developer settings, GitHub Apps; then the App, Advanced, Delete), then start again at <a href="/setup">/setup</a>.';

export const isSetupPath = (path: string): boolean => path === '/setup' || path.startsWith('/setup/');

/* ------------------------------------------------------------ helpers */

const mac = hmacSha256Hex;

/** Constant-time equality of two strings of any length: their SHA-256 digests are compared. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  return timingSafeEqual(fromHex(await sha256Hex('yomorai-setup|' + a)), fromHex(await sha256Hex('yomorai-setup|' + b)));
}

/**
 * The setup cookie: its expiry, when the token was entered, and the session's nonce, MACed with the token. It expires
 * an hour after it is issued, and never later than SETUP_SESSION_MAX_MS after the token was entered, however often it
 * is renewed.
 */
export async function issueSetupCookie(token: string, nowMs: number, nonce: string = toHex(crypto.getRandomValues(new Uint8Array(16))), enteredAtMs: number = nowMs): Promise<string> {
  const exp = Math.min(nowMs + SETUP_COOKIE_TTL_MS, enteredAtMs + SETUP_SESSION_MAX_MS);
  return 'v2.' + exp + '.' + enteredAtMs + '.' + nonce + '.' + (await mac(token, 'yomorai-setup-cookie|' + exp + '|' + enteredAtMs + '|' + nonce));
}

/** The session of a valid, unexpired setup cookie (its nonce, and when the token was entered); null otherwise. */
export async function openSetupSession(token: string, value: string | null, nowMs: number): Promise<{ nonce: string; enteredAtMs: number; expiresAtMs: number } | null> {
  const m = /^v2\.(\d{13})\.(\d{13})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!m) return null;
  const exp = Number(m[1]);
  const enteredAtMs = Number(m[2]);
  if (exp <= nowMs || exp > nowMs + SETUP_COOKIE_TTL_MS || enteredAtMs > nowMs || exp > enteredAtMs + SETUP_SESSION_MAX_MS) return null;
  const expected = await mac(token, 'yomorai-setup-cookie|' + m[1] + '|' + m[2] + '|' + m[3]);
  return timingSafeEqual(utf8(expected), utf8(m[4]!)) ? { nonce: m[3]!, enteredAtMs, expiresAtMs: exp } : null;
}

/** The manifest flow's `state` for the setup session with this nonce. */
export const setupState = (token: string, nonce: string): Promise<string> => mac(token, 'yomorai-setup-state|' + nonce);

/** Lax (session.ts `setCookie`), so that the redirect back from GitHub to the callback, a top-level cross-site GET, carries it. */
const setupCookie = (request: Request, value: string, maxAgeSeconds: number): string => setCookie(request, setupCookieName(request), value, maxAgeSeconds);

/** GitHub App names are at most 34 characters, letters, digits, spaces, dashes and dots. */
export function defaultAppName(origin: string): string {
  const labels = new URL(origin).hostname.split('.');
  // On <worker>.<account>.workers.dev the account's subdomain says whose App it is.
  const workersDev = labels.length >= 4 && labels.slice(-2).join('.') === 'workers.dev';
  const label = ((workersDev && labels[0] === 'yomorai' ? labels[1] : labels[0]) ?? '').replace(/[^A-Za-z0-9-]/g, '');
  return ('Yomorai ' + (label && label !== 'yomorai' ? label : 'reviewer')).slice(0, 34).trim();
}

/** DEPLOYOPS-009: the default manifest (GH-004) pointed at this Worker. */
export function setupManifest(origin: string, name: string): AppManifest {
  return appManifest({
    name,
    url: origin,
    description: 'Yomorai reviews frontend pull requests in real browsers. Self-hosted at ' + origin + '.',
    webhookUrl: origin + '/webhooks/github',
    redirectUrl: origin + '/setup/github/callback',
    callbackUrls: [origin + '/auth/github/callback'],
    variant: 'default',
  });
}

/** Where the manifest form posts: a personal account's App, or an organization's. */
export function manifestTarget(githubUrl: string, organization: string | null, state: string): string {
  const base = githubUrl.replace(/\/+$/, '');
  const path = organization ? '/organizations/' + encodeURIComponent(organization) + '/settings/apps/new' : '/settings/apps/new';
  return base + path + '?state=' + encodeURIComponent(state);
}

/** The form fields of a urlencoded post, at most 8 KiB, as a plain object for the form schemas. */
async function formOf(request: Request): Promise<Record<string, string>> {
  if (!(request.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return {};
  const text = await request.text();
  return text.length > 8192 ? {} : Object.fromEntries(new URLSearchParams(text));
}

/**
 * DEPLOYOPS-008: a form post from another site (or a sibling subdomain) is
 * refused before the cookie is looked at: browsers send `Origin` with every
 * POST and `Sec-Fetch-Site` with every request. `Origin: null` (an opaque
 * origin: a sandboxed frame, or a page whose referrer policy is `no-referrer`)
 * proves nothing, so such a post is accepted only when the browser marks it
 * same-origin.
 */
export function crossSite(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin === 'null') return site !== 'same-origin';
  if (origin !== null && origin !== new URL(request.url).origin) return true;
  return site !== null && site !== 'same-origin' && site !== 'none';
}

/* --------------------------------------------------------------- pages */

const STYLE = `
:root{color-scheme:dark light;--bg:#0A0C0B;--surface:#0F1211;--rule:#232927;--text:#E6E9E4;--muted:#9AA39D;--signal:#FF4A1C;--ok:#5FD0A0;--primary-bg:#E6E9E4;--primary-fg:#0A0C0B}
@media (prefers-color-scheme:light){:root{--bg:#ECEEEA;--surface:#F3F4F1;--rule:#C9CEC8;--text:#0F1412;--muted:#56605A;--signal:#B8330A;--ok:#1F7A55;--primary-bg:#0F1412;--primary-fg:#ECEEEA}}
@font-face{font-family:'Geist';src:url('/fonts/geist-var.woff2') format('woff2');font-weight:100 900;font-display:swap}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 'Geist',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}
main{max-width:40rem;margin:0 auto;padding:3rem 1rem}
h1{font-size:1.75rem;font-weight:600;letter-spacing:-.01em;margin:0 0 1rem}
p,li{color:var(--muted)} strong,code{color:var(--text)}
code{font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:.9em}
form{margin:1.5rem 0;padding:1.25rem;border:1px solid var(--rule);border-radius:4px;background:var(--surface)}
label{display:block;font-weight:500;margin:0 0 .35rem}
.hint{display:block;font-size:.875rem;color:var(--muted);margin:-.15rem 0 .5rem}
input[type=text],input[type=password]{width:100%;padding:.6rem .7rem;margin:0 0 1rem;border:1px solid var(--rule);border-radius:4px;background:var(--bg);color:var(--text);font:inherit}
input:invalid{box-shadow:none}
input:user-invalid,input[aria-invalid=true]{border-color:var(--signal)}
button{padding:.6rem 1rem;border:0;border-radius:4px;background:var(--primary-bg);color:var(--primary-fg);font:inherit;font-weight:600;cursor:pointer}
:focus-visible{outline:2px solid var(--signal);outline-offset:2px}
input:focus-visible{outline-color:var(--text)}
a{color:var(--text)}
.error{color:var(--signal)} .ok{color:var(--ok)}
`;

function page(status: number, title: string, body: string, extraHeaders: Record<string, string> = {}, formAction = "'self'"): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
    '<title>' +
    escapeHtml(title) +
    ' · Yomorai setup</title><style>' +
    STYLE +
    '</style></head><body><main><h1>' +
    escapeHtml(title) +
    '</h1>' +
    body +
    '</main></body></html>';
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // same-origin: no referrer leaves the page (GitHub included), and the page's own form posts carry its Origin.
      // no-referrer made Chrome send `Origin: null` with them, which the cross-site check refused.
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action " + formAction + "; base-uri 'none'; frame-ancestors 'none'",
      ...extraHeaders,
    },
  });
}

const notFound = (): Response => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/**
 * The token field is marked invalid only once there is something to say: after the browser refused a submit
 * (`:user-invalid`) or when the server answered with a message. An empty field on first view is not an error.
 */
const tokenForm = (message = ''): string =>
  (message ? '<p class="error" role="alert" id="token-error">' + escapeHtml(message) + '</p>' : '') +
  '<p>This deployment has no GitHub App yet. Enter the <code>SETUP_TOKEN</code> you set when you deployed it, then create the App on GitHub.</p>' +
  '<form method="post" action="/setup"><label for="token">Setup token</label>' +
  '<input id="token" name="token" type="password" autocomplete="off" required minlength="64" maxlength="64" autofocus' +
  (message ? ' aria-invalid="true" aria-describedby="token-error"' : '') +
  '>' +
  '<button type="submit">Continue</button></form>';

function appForm(origin: string): string {
  return (
    '<p>Yomorai creates a private GitHub App for this deployment. GitHub shows you its permissions before anything is created: ' +
    'checks and pull requests (write), issues (write, for the review comment and maintainer commands), contents, deployments and metadata (read).</p>' +
    '<form method="post" action="/setup/app">' +
    '<label for="name">App name</label><span class="hint" id="name-hint">Unique on GitHub; you can change it on the next page.</span>' +
    '<input id="name" name="name" type="text" required maxlength="34" aria-describedby="name-hint" value="' +
    escapeHtml(defaultAppName(origin)) +
    '">' +
    '<label for="organization">Organization (optional)</label><span class="hint" id="org-hint">Leave empty to create the App on your personal account.</span>' +
    '<input id="organization" name="organization" type="text" maxlength="39" autocomplete="off" aria-describedby="org-hint">' +
    '<button type="submit">Continue to GitHub</button></form>'
  );
}

/* --------------------------------------------------------------- routes */

/** A 503 asking to try again, for a database read that failed and may succeed later; null for a permanent failure. */
function databaseUnavailable(error: unknown): Response | null {
  if (!configurationFailure(error).retryable) return null;
  return page(503, 'Try again shortly', '<p>This deployment could not read its database just now. Reload this page in a moment.</p>', { 'retry-after': '30' });
}

export async function handleSetup(request: Request, deps: SetupDeps): Promise<Response> {
  const url = new URL(request.url);
  const route = url.pathname.replace(/\/+$/, '') || '/';
  const known =
    (route === '/setup' && (request.method === 'GET' || request.method === 'POST')) ||
    (route === '/setup/app' && request.method === 'POST') ||
    (route === '/setup/github/callback' && request.method === 'GET');
  if (!known) return notFound();
  // Secrets configure the App: closed without touching the database.
  if (appInSecrets(deps.settings)) return notFound();

  // Every database read below goes through the API's mapping (`configurationFailure`): a read that fails is a 503
  // asking to try again, with retry-after, never a bare 500.
  // DEPLOYOPS-008: closed for good once an App is configured, by secrets or by stored credentials. Checked first,
  // through the resolver's cache, so a configured deployment answers without reading the database again.
  try {
    if (await deps.configured()) return notFound();
  } catch (error) {
    const unavailable = databaseUnavailable(error);
    if (unavailable) return unavailable;
    // A stored record that does not decrypt is an App that exists: the page stays closed. /healthz says why. No
    // table yet (schema_out_of_date) is no App: the schema check below says what to do.
    if (!(error instanceof YomoraiError && error.code === 'schema_out_of_date')) return notFound();
  }
  try {
    if (!(await deps.schemaUpToDate())) {
      return page(503, 'Database not ready', '<p>The database schema is behind this release. Apply the migrations (the deploy command does) and reload this page.</p>');
    }
  } catch (error) {
    return databaseUnavailable(error) ?? page(503, 'Database not ready', '<p>The database schema could not be checked. Apply the migrations (the deploy command does) and reload this page.</p>');
  }
  // DEPLOYOPS-008: no App configured, yet some App secrets are set: an App created here would be mixed with them.
  if (anyAppSecret(deps.settings)) {
    return page(
      503,
      'Setup is not available',
      '<p>Some of the GitHub App Worker secrets (<code>GITHUB_APP_ID</code>, <code>GITHUB_APP_PRIVATE_KEY</code>, <code>GITHUB_WEBHOOK_SECRET</code>, <code>GITHUB_CLIENT_ID</code>, <code>GITHUB_CLIENT_SECRET</code>) are set, but not all of them. ' +
        'Either set all five for your App, or delete them with <code>wrangler secret delete</code> and reload this page to create the App here.</p>',
    );
  }

  const token = deps.settings.SETUP_TOKEN ?? '';
  const weak = setupTokenProblem(token);
  if (weak) {
    return page(
      503,
      'Setup is not enabled',
      '<p>' + escapeHtml(weak) + ' Set the Worker secret <code>SETUP_TOKEN</code> to the output of <code>openssl rand -hex 32</code>, then reload this page.</p>',
    );
  }
  let credentialsKey: string;
  try {
    credentialsKey = credentialsKeyOf(deps.settings);
  } catch (error) {
    return page(503, 'Setup is not enabled', '<p>' + escapeHtml(error instanceof Error ? error.message : 'YOMORAI_CREDENTIALS_KEY is not usable.') + '</p>');
  }

  const now = deps.now();
  const session = await openSetupSession(token, cookieOf(request, setupCookieName(request)), now);
  const nonce = session?.nonce ?? null;
  const github = (deps.githubUrl ?? 'https://github.com').replace(/\/+$/, '');
  const api = (deps.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');

  if (route === '/setup' && request.method === 'GET') {
    return nonce ? page(200, 'Create the GitHub App', appForm(url.origin)) : page(200, 'Set up Yomorai', tokenForm());
  }

  if (route === '/setup' && request.method === 'POST') {
    if (crossSite(request)) return page(403, 'Set up Yomorai', tokenForm('The form must be sent from this page.'));
    const form = SetupTokenForm.safeParse(await formOf(request));
    if (!form.success || !(await sameSecret(form.data.token, token))) {
      deps.logger.warn('setup_token_rejected', {});
      return page(403, 'Set up Yomorai', tokenForm('That is not the setup token of this deployment.'));
    }
    return new Response(null, {
      status: 303,
      headers: { location: '/setup', 'cache-control': 'no-store', 'set-cookie': setupCookie(request, await issueSetupCookie(token, now), Math.floor(SETUP_COOKIE_TTL_MS / 1000)) },
    });
  }

  if (!nonce) {
    // A callback without a session: GitHub may well have created the App already (the session expired, another browser).
    if (route === '/setup/github/callback')
      return page(403, 'Setup not completed', '<p class="error" role="alert">Your setup session has expired or was started in another browser. ' + APP_PROBABLY_CREATED + '</p>');
    return page(403, 'Set up Yomorai', tokenForm('Your setup session has expired or was not started in this browser. Enter the token again.'));
  }

  if (route === '/setup/app') {
    if (crossSite(request)) return page(403, 'Create the GitHub App', appForm(url.origin));
    // Less than an hour left before the session's absolute limit: a renewal would be a short session. Start afresh.
    if (sessionLeftMs(session!, now) < SETUP_COOKIE_TTL_MS) {
      return page(403, 'Set up Yomorai', tokenForm('Your setup session has less than an hour left. Enter the token again to start a fresh session.'), {
        'set-cookie': setupCookie(request, '', 0),
      });
    }
    const form = SetupAppForm.safeParse(await formOf(request));
    if (!form.success)
      return page(400, 'Create the GitHub App', '<p class="error" role="alert">' + escapeHtml(form.error.issues[0]?.message ?? 'The form is not valid.') + '</p>' + appForm(url.origin));
    const { name, organization } = form.data;
    const manifest = setupManifest(url.origin, name);
    const target = manifestTarget(github, organization, await setupState(token, nonce));
    return page(
      200,
      'Create the GitHub App',
      '<p>GitHub will show the App <strong>' +
        escapeHtml(name) +
        '</strong>' +
        (organization ? ' for the organization <strong>' + escapeHtml(organization) + '</strong>' : ' on your personal account') +
        '. Create it there; GitHub then sends you back here and the deployment stores its credentials, encrypted.</p>' +
        '<form method="post" action="' +
        escapeHtml(target) +
        '"><input type="hidden" name="manifest" value="' +
        escapeHtml(JSON.stringify(manifest)) +
        '"><button type="submit">Create the App on GitHub</button></form>' +
        '<p class="hint">You have an hour from here to create the App on GitHub and come back.</p>',
      // The session starts again now, for an hour from creating the App on GitHub (the guard above leaves at least
      // that much under SETUP_SESSION_MAX_MS); the state stays the same.
      { 'set-cookie': await renewedCookie(request, token, now, session!) },
      "'self' " + new URL(github).origin,
    );
  }

  // route === '/setup/github/callback'
  const query = SetupCallbackQuery.safeParse(Object.fromEntries(url.searchParams));
  const state = url.searchParams.get('state') ?? '';
  // DEPLOYOPS-009: the state must be the one issued to this browser's setup session; nothing reaches GitHub otherwise.
  if (!(await sameSecret(state, await setupState(token, nonce)))) {
    deps.logger.warn('setup_state_rejected', {});
    return page(403, 'Setup not completed', '<p class="error" role="alert">This answer from GitHub does not belong to the setup started in this browser. ' + APP_PROBABLY_CREATED + '</p>');
  }
  if (!query.success) return page(400, 'Setup not completed', '<p class="error" role="alert">GitHub did not send a usable code. Start again at <a href="/setup">/setup</a>.</p>');

  let conversion: ManifestConversion;
  try {
    const res = await deps.fetch(api + '/app-manifests/' + query.data.code + '/conversions', {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'yomorai' },
    });
    const parsed = ManifestConversion.safeParse(res.ok ? await res.json().catch(() => null) : null);
    if (!parsed.success) {
      deps.logger.warn('setup_conversion_failed', { status: res.status });
      // A 2xx answer means GitHub converted the code, so the App probably exists although its answer is not usable.
      if (res.ok) return page(502, 'Setup not completed', '<p class="error" role="alert">' + APP_PROBABLY_CREATED + '</p>');
      return page(502, 'Setup not completed', '<p class="error" role="alert">GitHub did not accept the code. A code is valid once, for one hour. Start again at <a href="/setup">/setup</a>.</p>');
    }
    conversion = parsed.data;
  } catch (error) {
    // Never the bodies: GitHub's answer holds the private key.
    deps.logger.warn('setup_conversion_failed', { error: error instanceof Error ? error.name : 'error' });
    return page(502, 'Setup not completed', '<p class="error" role="alert">' + APP_PROBABLY_CREATED + '</p>');
  }

  const credentials: StoredAppCredentials = {
    appId: String(conversion.id),
    slug: conversion.slug,
    privateKeyPem: conversion.pem,
    webhookSecret: conversion.webhook_secret,
    clientId: conversion.client_id,
    clientSecret: conversion.client_secret,
    htmlUrl: conversion.html_url,
    owner: conversion.owner?.login ?? null,
    createdAt: new Date(now).toISOString(),
  };
  // From here the only copy of the private key is in memory: redact it everywhere, then store it with retries.
  rememberSecretValues(credentials);
  // The deployment's logger redacts values remembered here from now on (liveRedaction, app-credentials.ts).
  const logger = deps.logger;
  const sealed = await sealCredentials(credentialsKey, KEY_VERSION, credentials);
  const { outcome: stored, attempts, cause } = await storeSealed(deps, sealed, logger);
  if (stored === 'failed') return recoveryPage(credentials, attempts, cause);
  if (stored === 'exists') {
    // Another setup stored first, or an earlier attempt of ours did after all. Only a record positively read back
    // decides which: a different App gets the "finished first" page; one that cannot be read, the unconfirmed page.
    const existing = await existingApp(deps, credentialsKey, logger);
    if (existing === 'unknown') return unconfirmedPage(credentials);
    if (existing.appId !== credentials.appId) return concurrentPage(credentials, existing);
  }
  deps.onStored?.();
  logger.info('github_app_created', { appId: credentials.appId, slug: credentials.slug });
  try {
    await deps.audit?.({
      actor: { type: 'system', id: 'setup' },
      action: 'config_changed',
      target: { subject: 'github_app:' + credentials.slug },
      outcome: 'success',
      reason: 'GitHub App ' + credentials.slug + ' (id ' + credentials.appId + ') created by the setup page; credentials stored encrypted (key version ' + sealed.keyVersion + ').',
    });
  } catch (error) {
    // The credentials are stored: a failed audit write must not turn that into an error page.
    logger.error('setup_audit_failed', { appId: credentials.appId, error: error instanceof Error ? error.name : 'error' });
  }
  return page(
    200,
    'GitHub App created',
    '<p class="ok" role="status">The App <strong>' +
      escapeHtml(credentials.slug) +
      '</strong> exists and its credentials are stored, encrypted, in this deployment’s database. This page is now closed.</p>' +
      '<ol><li><a href="' +
      escapeHtml(credentials.htmlUrl + '/installations/new') +
      '">Install the App</a> on the repositories to review.</li>' +
      '<li>Add a <code>yomorai.config.yaml</code> to their default branch.</li>' +
      '<li><a href="/">Open the dashboard</a> and sign in with GitHub.</li></ol>' +
      '<p>You can remove the <code>SETUP_TOKEN</code> secret now.</p>',
    { 'set-cookie': setupCookie(request, '', 0) },
  );
}

/* ------------------------------------------------------- storing, recovery */

/** Attempts at storing the record before the setup gives up and shows the recovery page. */
export const STORE_ATTEMPTS = 3;

/** Write the sealed record, retrying failed writes. `exists`: another setup stored a record first. */
async function storeSealed(
  deps: SetupDeps,
  sealed: SealedRecord,
  logger: Logger,
): Promise<{ outcome: 'written' | 'exists'; attempts: number; cause?: never } | { outcome: 'failed'; attempts: number; cause: StoreFailure }> {
  for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt++) {
    try {
      return { outcome: (await writeSealed(deps.driver, sealed)) ? 'written' : 'exists', attempts: attempt };
    } catch (error) {
      logger.warn('setup_store_failed', { attempt, error: error instanceof YomoraiError ? error.code : error instanceof Error ? error.name : 'error' });
      // A YomoraiError is not a database failure (a record that does not validate, for instance): retrying cannot help.
      if (error instanceof YomoraiError) return { outcome: 'failed', attempts: attempt, cause: 'invalid_record' };
      if (attempt < STORE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, (deps.retryDelayMs ?? 250) * attempt));
    }
  }
  logger.error('setup_store_gave_up', { attempts: STORE_ATTEMPTS });
  return { outcome: 'failed', attempts: STORE_ATTEMPTS, cause: 'database' };
}

/** Why the credentials were not stored: the database kept failing, or the record GitHub returned could not be stored. */
type StoreFailure = 'database' | 'invalid_record';

/** Time left before the session's absolute limit (SETUP_SESSION_MAX_MS from entering the token). */
const sessionLeftMs = (session: { enteredAtMs: number }, now: number): number => session.enteredAtMs + SETUP_SESSION_MAX_MS - now;

/** The setup cookie issued again at `POST /setup/app`, for a full hour: only called with at least an hour left. */
async function renewedCookie(request: Request, token: string, now: number, session: { nonce: string; enteredAtMs: number }): Promise<string> {
  const value = await issueSetupCookie(token, now, session.nonce, session.enteredAtMs);
  return setupCookie(request, value, Math.floor(SETUP_COOKIE_TTL_MS / 1000));
}

/** The App stored now, read back with retries; `unknown` when no attempt could read and decrypt it. */
async function existingApp(deps: SetupDeps, key: string, logger: Logger): Promise<StoredAppCredentials | 'unknown'> {
  for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt++) {
    try {
      const sealed = await readSealed(deps.driver);
      if (sealed) return await openCredentials(key, sealed);
      logger.warn('setup_readback_empty', { attempt });
    } catch (error) {
      logger.warn('setup_readback_failed', { attempt, error: error instanceof Error ? error.name : 'error' });
    }
    if (attempt < STORE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, (deps.retryDelayMs ?? 250) * attempt));
  }
  return 'unknown';
}

/**
 * The write said a record exists, but it could not be read back. It may be this App's (an earlier attempt
 * landed) or another tab's. Nothing is to be deleted until the owner has checked.
 */
function unconfirmedPage(created: StoredAppCredentials): Response {
  return page(
    500,
    'Setup outcome not confirmed',
    '<p class="error" role="alert">GitHub created the App <strong>' +
      escapeHtml(created.slug) +
      '</strong> (id ' +
      escapeHtml(created.appId) +
      '), and the database reports that credentials are stored, but they could not be read back to confirm whose they are.</p>' +
      '<p>Do not delete any App yet. Wait a minute, then open <a href="/setup">/setup</a>: if it answers “Not found”, an App is configured. ' +
      'Install <a href="' +
      escapeHtml(created.htmlUrl + '/installations/new') +
      '">this App</a> on a test repository and open a pull request: if a Yomorai check appears, this App is the one in use. ' +
      'If <code>/healthz</code> reports a configuration error instead, see “Rotating the credentials” in docs/self-hosting.md.</p>',
  );
}

/** Another tab finished first. Its App is the deployment's; the one just created is unused. */
function concurrentPage(created: StoredAppCredentials, existing: StoredAppCredentials | null): Response {
  return page(
    409,
    'Another setup finished first',
    '<p class="error" role="alert">While GitHub was creating the App <strong>' +
      escapeHtml(created.slug) +
      '</strong> (id ' +
      escapeHtml(created.appId) +
      '), a setup in another tab or browser stored ' +
      (existing ? 'the App <strong>' + escapeHtml(existing.slug) + '</strong> (id ' + escapeHtml(existing.appId) + ')' : 'another App') +
      '. This deployment uses that one; nothing was changed.</p>' +
      '<p>The App <strong>' +
      escapeHtml(created.slug) +
      '</strong> is not used by anything. Delete it from its settings on GitHub (<a href="' +
      escapeHtml(created.htmlUrl) +
      '">' +
      escapeHtml(created.htmlUrl) +
      '</a>, then App settings, Advanced).</p>',
  );
}

/**
 * DEPLOYOPS-009: the App exists on GitHub but its credentials could not be
 * stored. The page does not show the private key or the secrets (design.md,
 * D3): each can be generated again on the App's settings page, so the owner
 * finishes the installation with Worker secrets and no page ever displays a
 * credential.
 */
function recoveryPage(created: StoredAppCredentials, attempts: number, cause: StoreFailure): Response {
  const why =
    cause === 'database'
      ? 'this deployment could not store its credentials in the database after ' + attempts + (attempts === 1 ? ' attempt' : ' attempts') + '.'
      : 'the record GitHub returned for it could not be stored (it did not pass validation; the database was not at fault, and trying again would not help).';
  const code = (text: string) => '<code>' + escapeHtml(text) + '</code>';
  return page(
    500,
    'App created, credentials not stored',
    '<p class="error" role="alert">GitHub created the App <strong>' +
      escapeHtml(created.slug) +
      '</strong>, but ' +
      why +
      ' The code GitHub sent cannot be used again, so finish the installation with Worker secrets:</p>' +
      '<ol>' +
      '<li>Open the App on GitHub (<a href="' +
      escapeHtml(created.htmlUrl) +
      '">' +
      escapeHtml(created.htmlUrl) +
      '</a>, then App settings). Generate a new private key, set a new webhook secret, and generate a new client secret.</li>' +
      '<li>Set them as Worker secrets (<code>wrangler secret put NAME</code>): ' +
      code('GITHUB_APP_ID') +
      ' = ' +
      code(created.appId) +
      ', ' +
      code('GITHUB_CLIENT_ID') +
      ' = ' +
      code(created.clientId) +
      ', and ' +
      code('GITHUB_APP_PRIVATE_KEY') +
      ', ' +
      code('GITHUB_WEBHOOK_SECRET') +
      ', ' +
      code('GITHUB_CLIENT_SECRET') +
      ' with the values from step 1. Secrets take precedence over stored credentials.</li>' +
      '<li>Install the App on your repositories and open <a href="/">the dashboard</a>.</li>' +
      '</ol>' +
      '<p>Or delete the App on GitHub and start again at <a href="/setup">/setup</a> once the database works.</p>',
  );
}
