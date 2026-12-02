import type { Identity } from '@yomorai/api';
import { fromHex, sha256Hex, timingSafeEqual, toHex, utf8, type Bytes } from '@yomorai/security';
import type { Logger } from '@yomorai/telemetry';

/**
 * Dashboard sign-in (DASH-001): the GitHub web flow of the customer's own
 * GitHub App, and a session cookie.
 *
 * The cookie holds the session sealed with AES-256-GCM under a key derived
 * from `SESSION_SECRET`: it cannot be read or altered outside this Worker,
 * and a cookie that does not authenticate is no session. It is HttpOnly and
 * SameSite=Lax, and Secure with the `__Host-` prefix on HTTPS. The session
 * says who the user is; what they may do is asked of GitHub on every request.
 *
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
 */

export interface Session {
  login: string;
  avatarUrl: string | null;
  /** The user's access token for this App; used only to list the installations they can see. */
  token: string;
  /** Expiry in epoch milliseconds. */
  exp: number;
}

export interface SessionConfig {
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  fetch: typeof fetch;
  now(): number;
  logger: Logger;
  /** Session lifetime. GitHub App user tokens last eight hours; the default matches. */
  ttlMs?: number;
  githubUrl?: string;
  apiUrl?: string;
}

const b64u = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const unb64u = (text: string): Uint8Array => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function keyOf(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const raw = fromHex(await sha256Hex('yomorai-session-v1:' + secret));
  return crypto.subtle.importKey('raw', raw as Bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealSession(secret: string, session: Session): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as Bytes }, await keyOf(secret), utf8(JSON.stringify(session)) as Bytes);
  return b64u(iv) + '.' + b64u(new Uint8Array(sealed));
}

/** The session in a cookie value, or null when it was not sealed by this deployment or has expired. */
export async function openSession(secret: string, value: string, nowMs: number): Promise<Session | null> {
  const [iv, sealed] = value.split('.');
  if (!iv || !sealed) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) as Bytes }, await keyOf(secret), unb64u(sealed) as Bytes);
    const s = JSON.parse(new TextDecoder().decode(plain)) as Partial<Session>;
    if (typeof s.login !== 'string' || !s.login || typeof s.token !== 'string' || typeof s.exp !== 'number' || s.exp <= nowMs) return null;
    return { login: s.login, avatarUrl: typeof s.avatarUrl === 'string' ? s.avatarUrl : null, token: s.token, exp: s.exp };
  } catch {
    return null;
  }
}

export function cookieOf(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export const secureOf = (request: Request): boolean => new URL(request.url).protocol === 'https:';
export const sessionCookieName = (request: Request): string => (secureOf(request) ? '__Host-yomorai_session' : 'yomorai_session');
const stateCookieName = (request: Request): string => (secureOf(request) ? '__Host-yomorai_oauth' : 'yomorai_oauth');

/** A Set-Cookie value: Path=/, HttpOnly, SameSite=Lax, and Secure on HTTPS (where the name carries the `__Host-` prefix). */
export function setCookie(request: Request, name: string, value: string, maxAgeSeconds: number): string {
  return name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSeconds + (secureOf(request) ? '; Secure' : '');
}

export function createSessions(config: SessionConfig) {
  const ttl = config.ttlMs ?? 8 * 60 * 60_000;
  const github = (config.githubUrl ?? 'https://github.com').replace(/\/+$/, '');
  const api = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');

  async function read(request: Request): Promise<Session | null> {
    const value = cookieOf(request, sessionCookieName(request));
    return value ? openSession(config.sessionSecret, value, config.now()) : null;
  }

  async function authenticate(request: Request): Promise<Identity | null> {
    const session = await read(request);
    return session ? { login: session.login, avatarUrl: session.avatarUrl, via: 'session' } : null;
  }

  const redirect = (location: string, cookies: string[]): Response => {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    for (const cookie of cookies) headers.append('set-cookie', cookie);
    return new Response(null, { status: 302, headers });
  };
  const refused = (message: string): Response => new Response(JSON.stringify({ code: 'not_authorized', message, retryable: false }), { status: 401, headers: { 'content-type': 'application/json' } });

  /** `/auth/github/login`, `/auth/github/callback` and `POST /auth/logout`; null for any other path. */
  async function handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname === '/auth/github/login' && request.method === 'GET') {
      const state = toHex(crypto.getRandomValues(new Uint8Array(16)));
      const authorize = new URL(github + '/login/oauth/authorize');
      authorize.searchParams.set('client_id', config.clientId);
      authorize.searchParams.set('redirect_uri', url.origin + '/auth/github/callback');
      authorize.searchParams.set('state', state);
      return redirect(authorize.href, [setCookie(request, stateCookieName(request), state, 600)]);
    }

    if (url.pathname === '/auth/github/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state') ?? '';
      const expected = cookieOf(request, stateCookieName(request)) ?? '';
      // The state ties the callback to the browser that started the flow.
      if (!code || !expected || !timingSafeEqual(utf8(state), utf8(expected))) return refused('The sign-in could not be completed. Start again from the dashboard.');
      try {
        const exchange = await config.fetch(github + '/login/oauth/access_token', {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'yomorai' },
          body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: url.origin + '/auth/github/callback' }),
        });
        const grant = (await exchange.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
        if (!exchange.ok || typeof grant?.access_token !== 'string') return refused('GitHub did not accept the sign-in.');
        const me = await config.fetch(api + '/user', { headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + grant.access_token, 'user-agent': 'yomorai' } });
        const user = (await me.json().catch(() => null)) as { login?: unknown; avatar_url?: unknown } | null;
        if (!me.ok || typeof user?.login !== 'string' || !user.login) return refused('GitHub did not say who signed in.');
        const lifetime = typeof grant.expires_in === 'number' ? Math.min(ttl, grant.expires_in * 1000) : ttl;
        const sealed = await sealSession(config.sessionSecret, {
          login: user.login,
          avatarUrl: typeof user.avatar_url === 'string' ? user.avatar_url : null,
          token: grant.access_token,
          exp: config.now() + lifetime,
        });
        return redirect('/', [setCookie(request, sessionCookieName(request), sealed, Math.floor(lifetime / 1000)), setCookie(request, stateCookieName(request), '', 0)]);
      } catch (error) {
        // Never the response bodies: they carry the code and the token.
        config.logger.error('sign_in_failed', { error: error instanceof Error ? error.name : 'error' });
        return refused('The sign-in could not be completed.');
      }
    }

    if (url.pathname === '/auth/logout' && request.method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json', 'set-cookie': setCookie(request, sessionCookieName(request), '', 0) } });
    }
    return null;
  }

  /**
   * Repositories the signed-in user can see among those this App is installed
   * on, with the installation each belongs to.
   * https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token
   */
  async function repositories(request: Request, limit = 300): Promise<{ repository: string; installationId: string }[]> {
    const session = await read(request);
    if (!session) return [];
    const get = async (path: string): Promise<Record<string, unknown> | null> => {
      const res = await config.fetch(api + path, {
        headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + session.token, 'x-github-api-version': '2022-11-28', 'user-agent': 'yomorai' },
      });
      return res.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    };
    const out: { repository: string; installationId: string }[] = [];
    const installations = (await get('/user/installations?per_page=100'))?.installations;
    for (const installation of Array.isArray(installations) ? installations : []) {
      const id = (installation as { id?: unknown }).id;
      if (typeof id !== 'number') continue;
      for (let page = 1; page <= 3 && out.length < limit; page++) {
        const repos = (await get('/user/installations/' + id + '/repositories?per_page=100&page=' + page))?.repositories;
        const list = Array.isArray(repos) ? repos : [];
        for (const repo of list) {
          const name = (repo as { full_name?: unknown }).full_name;
          if (typeof name === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) out.push({ repository: name, installationId: String(id) });
        }
        if (list.length < 100) break;
      }
    }
    return out.slice(0, limit);
  }

  return { authenticate, handle, repositories, read };
}

export type Sessions = ReturnType<typeof createSessions>;
