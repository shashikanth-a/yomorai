import type { ApiError as ApiErrorBody } from '@yomorai/schemas';

/**
 * A small typed client for the Yomorai HTTP API (packages/schemas/src/api.ts).
 *
 * Two ways of being signed in are supported: the session cookie the Worker
 * sets after GitHub sign-in, and a bearer token for a local server. The token
 * arrives once in the URL fragment (`#token=…`), is kept in `sessionStorage`
 * and is removed from the address bar.
 */
const TOKEN_KEY = 'yomorai.token';

function readFragmentToken(): string | null {
  const m = /(?:^#|&)token=([^&]+)/.exec(window.location.hash);
  if (!m) return null;
  const token = decodeURIComponent(m[1]!);
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage may be unavailable; the token still works for this page load.
  }
  history.replaceState(null, '', window.location.pathname + window.location.search);
  return token;
}

let token: string | null = readFragmentToken();
if (token === null) {
  try {
    token = sessionStorage.getItem(TOKEN_KEY);
  } catch {
    token = null;
  }
}

export const hasToken = (): boolean => token !== null;
export function clearToken(): void {
  token = null;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // nothing to clear
  }
}

const UNREADABLE = 'unreadable_response';
const LOAD_FAILED = 'dashboard_load_failed';

/**
 * A module loaded on first use, downloaded again after a failed download (a deploy replaced it, the network
 * dropped): the failure is an ApiFailure that says to reload, never a raw TypeError.
 */
export function onDemand<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | null = null;
  return () =>
    (loading ??= load().catch(() => {
      loading = null;
      throw new ApiFailure(0, {
        code: 'internal',
        retryable: true,
        message: 'Part of the dashboard could not be downloaded. Reload the page if this persists.',
        details: { reason: LOAD_FAILED },
      });
    }));
}

/** A failed request: the HTTP status and the API's error body. */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  constructor(status: number, body: Partial<ApiErrorBody> & { message?: string }) {
    super(body.message ?? 'The request failed (HTTP ' + status + ').');
    this.name = 'ApiFailure';
    this.status = status;
    this.code = body.code ?? (status === 0 ? 'network' : 'http_' + status);
    this.retryable = body.retryable ?? (status === 0 || status >= 500);
    this.details = body.details ?? {};
  }
  /** The server answered, but with a body the dashboard's schema refuses: trying again will not help. */
  get unreadable(): boolean {
    return this.details.reason === UNREADABLE;
  }
  /** Part of the dashboard itself (a code chunk) could not be downloaded: reloading the page fetches it again. */
  get loadFailed(): boolean {
    return this.details.reason === LOAD_FAILED;
  }
  get unauthenticated(): boolean {
    return this.status === 401;
  }
  get forbidden(): boolean {
    return this.status === 403;
  }
  get notFound(): boolean {
    return this.status === 404;
  }
  get integrityFailed(): boolean {
    return this.status === 409 && this.code === 'evidence_integrity_failed';
  }
  get expired(): boolean {
    return this.status === 410;
  }
  get schemaOutOfDate(): boolean {
    return this.status === 503 && this.code === 'schema_out_of_date';
  }
  /** Field-level issues the server attached (configuration and request validation). */
  get issues(): { path: string; message: string }[] {
    const raw = this.details.issues;
    return Array.isArray(raw) ? (raw as { path: string; message: string }[]) : [];
  }
}

export const isApiFailure = (e: unknown): e is ApiFailure => e instanceof ApiFailure;

type Listener = (failure: ApiFailure) => void;
const listeners = new Set<Listener>();
/** Called for every 401 and 503 `schema_out_of_date`, so the shell can show the right screen. */
export function onGlobalFailure(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function authHeaders(): Record<string, string> {
  return token ? { authorization: 'Bearer ' + token } : {};
}

async function failureOf(response: Response): Promise<ApiFailure> {
  let body: Partial<ApiErrorBody> = {};
  try {
    body = (await response.json()) as Partial<ApiErrorBody>;
  } catch {
    // Not JSON: the status alone describes the failure.
  }
  return new ApiFailure(response.status, body);
}

export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...authHeaders(), ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiFailure(0, { message: 'The server could not be reached.' });
  }
  if (response.ok) return response;
  const failure = await failureOf(response);
  if (failure.unauthenticated || failure.schemaOutOfDate) for (const l of listeners) l(failure);
  throw failure;
}

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return (await (await request(path, signal ? { signal } : {})).json()) as T;
}

/** A schema from packages/schemas, as far as reading a response needs one. */
export interface ResponseSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/**
 * Typed boundary: a response read through its schema. One that does not match is a failed request, never
 * data shown as though it were well-formed (a half-read "verified" must not turn into a pass).
 */
export async function getParsed<T>(schema: ResponseSchema<T>, path: string, signal?: AbortSignal): Promise<T> {
  const parsed = schema.safeParse(await getJson<unknown>(path, signal));
  if (!parsed.success)
    throw new ApiFailure(0, { code: 'internal', retryable: false, message: 'The server sent a response for ' + path + ' that the dashboard cannot read.', details: { reason: UNREADABLE } });
  return parsed.data;
}

export async function sendJson<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return (await (await request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json()) as T;
}

/** Typed boundary for a write: its response read through its schema, as `getParsed` reads one. */
export async function sendParsed<T>(schema: ResponseSchema<T>, method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const parsed = schema.safeParse(await sendJson<unknown>(method, path, body));
  if (!parsed.success)
    throw new ApiFailure(0, { code: 'internal', retryable: false, message: 'The server sent a response for ' + path + ' that the dashboard cannot read.', details: { reason: UNREADABLE } });
  return parsed.data;
}

export async function getBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  return (await request(path, { headers: { accept: '*/*' }, ...(signal ? { signal } : {}) })).blob();
}

export const repoPath = (repository: string): string => '/api/repos/' + repository.split('/').map(encodeURIComponent).join('/');
