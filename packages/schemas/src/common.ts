import { z } from 'zod';
import { ID_PATTERN, ISO_TIME_MESSAGE, ISO_TIME_PATTERN } from './light.ts';

export const Sha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a full 40-character commit SHA');
export type Sha = z.infer<typeof Sha>;

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'expected a SHA-256 hex digest');
export const IsoTime = z.string().regex(ISO_TIME_PATTERN, ISO_TIME_MESSAGE);
export const Id = z.string().min(1).max(64).regex(ID_PATTERN);

/** True for an HTTPS origin (http only for localhost), with no path, query or fragment. */
export function isExactOrigin(v: string): boolean {
  try {
    const u = new URL(v);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    // A `*` is a valid host code point to the URL parser; it is never part of an exact origin.
    return (u.protocol === 'https:' || (u.protocol === 'http:' && local)) && u.origin === v && !u.hostname.includes('*');
  } catch {
    return false;
  }
}

/** An HTTPS origin (http only for localhost), with no path, query or fragment. */
export const Origin = z.string().refine(isExactOrigin, 'expected an https origin such as https://app.example.com (http is allowed for localhost only)');

/** One DNS label: letters, digits and inner hyphens, at most 63 characters, lower case as URLs normalise it. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATTERN_PREFIX = 'https://*.';

/**
 * DEPLOY-007: the host a preview origin pattern `https://*.<host>` stands for, or null when `v` is not such a
 * pattern. `<host>` has at least two labels, no port, and is written as the URL parser normalises it.
 */
export function originPatternHost(v: string): string | null {
  if (!v.startsWith(PATTERN_PREFIX)) return null;
  const host = v.slice(PATTERN_PREFIX.length);
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => DNS_LABEL.test(l))) return null;
  try {
    // The host must already be in the form the URL parser gives it, so matching compares like with like.
    if (new URL('https://x.' + host).origin !== 'https://x.' + host) return null;
  } catch {
    return null;
  }
  return host;
}

export const isOriginPattern = (v: string): boolean => originPatternHost(v) !== null;

/**
 * DEPLOY-007: hosting domains on which anyone can publish a site under a name of their own. A pattern on one of
 * them, or on any name under it (`https://*.pages.dev`, `https://*.us-east-1.amazonaws.com`), could admit
 * another customer's site, so it is refused, except one level below the domains in
 * `PROJECT_SCOPED_SUFFIXES`, where that label is the customer's own (`https://*.shop.pages.dev`). Not the
 * Public Suffix List: this is the providers a preview is commonly hosted on. Add a provider here when its
 * previews are configured as patterns. Vercel's previews are single labels under `vercel.app`, so no Vercel
 * pattern is accepted: list the preview origins exactly, or use a custom preview domain.
 */
export const SHARED_HOSTING_SUFFIXES: readonly string[] = [
  'pages.dev',
  'workers.dev',
  'vercel.app',
  'vercel.dev',
  'now.sh',
  'netlify.app',
  'netlify.com',
  'github.io',
  'gitlab.io',
  'web.app',
  'firebaseapp.com',
  'onrender.com',
  'fly.dev',
  'herokuapp.com',
  'azurestaticapps.net',
  'azurewebsites.net',
  'amplifyapp.com',
  'surge.sh',
  'ngrok.app',
  'ngrok-free.app',
  'ngrok.io',
  'trycloudflare.com',
  'railway.app',
  'up.railway.app',
  'deno.dev',
  'glitch.me',
  'replit.app',
  'appspot.com',
  'cloudfront.net',
  'amazonaws.com',
  's3.amazonaws.com',
  'elasticbeanstalk.com',
  'run.app',
  'cloudfunctions.net',
  'web.core.windows.net',
  'blob.core.windows.net',
  'pythonanywhere.com',
];

/**
 * DEPLOY-007: shared domains where the one label below the domain belongs to a single customer (a Pages project,
 * a Workers account), so a pattern on that name (`https://*.shop.pages.dev`) admits only that customer's sites.
 */
export const PROJECT_SCOPED_SUFFIXES: readonly string[] = ['pages.dev', 'workers.dev'];

/** Second-level labels that registries use under a country code (`co.uk`, `com.au`, `ac.jp`). */
const COUNTRY_SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'ltd', 'ne', 'net', 'nic', 'or', 'org', 'plc', 'sch']);

/**
 * DEPLOY-007: why a pattern's host is too broad to allowlist, or null. Refused: a shared hosting domain itself,
 * and a two-label registry suffix under a country code (`co.uk`, `com.au`). Without the full Public Suffix List
 * other public suffixes are not recognised; a pattern still matches only one label below its host.
 */
export function sharedPatternHost(host: string): string | null {
  for (const suffix of SHARED_HOSTING_SUFFIXES) {
    if (host === suffix) return host + ' is a shared hosting domain: anyone can publish a site under it';
    if (!host.endsWith('.' + suffix)) continue;
    // One label below a project-scoped domain is the customer's own name; deeper is more specific still.
    if (PROJECT_SCOPED_SUFFIXES.includes(suffix)) continue;
    return host + ' is under the shared hosting domain ' + suffix + ': other customers can publish sites there';
  }
  const labels = host.split('.');
  if (labels.length === 2 && COUNTRY_SECOND_LEVEL.has(labels[0]!) && /^[a-z]{2}$/.test(labels[1]!)) return host + ' is a public registry suffix';
  return null;
}

/**
 * DEPLOY-007: whether the origin `origin` is allowed by the allowlist entry `entry`. An exact entry allows that
 * origin only. A pattern `https://*.<host>` allows `https://<label>.<host>` for exactly one DNS label: not
 * `<host>` itself, not a deeper name, not another port or scheme, and not a host that merely ends in `<host>`.
 */
export function originMatches(origin: string, entry: string): boolean {
  if (!isExactOrigin(origin)) return false;
  const host = originPatternHost(entry);
  if (host === null) return origin === entry;
  // Configuration refuses such a pattern; it never matches either, wherever the list came from.
  if (sharedPatternHost(host) !== null) return false;
  const u = new URL(origin);
  if (u.protocol !== 'https:' || u.port !== '') return false;
  const suffix = '.' + host;
  if (!u.hostname.endsWith(suffix)) return false;
  return DNS_LABEL.test(u.hostname.slice(0, -suffix.length));
}

/** DEPLOY-006, DEPLOY-007: whether any entry of the allowlist allows `origin`. */
export const originAllowed = (origin: string, entries: readonly string[]): boolean => entries.some((e) => originMatches(origin, e));

/**
 * The exact origins a browser may use for one deployment: every exact entry, plus the deployment's own origin
 * when a pattern allows it. Patterns never reach the browser's navigation allowlist or the production guard,
 * which compare origins exactly.
 */
export function concreteOrigins(entries: readonly string[], deploymentUrl?: string): string[] {
  const out = entries.filter((e) => !isOriginPattern(e));
  if (deploymentUrl === undefined) return out;
  let origin: string;
  try {
    origin = new URL(deploymentUrl).origin;
  } catch {
    return out;
  }
  if (!out.includes(origin) && originAllowed(origin, entries)) out.push(origin);
  return out;
}

/**
 * An entry of an environment's origin allowlist: an exact origin, or (DEPLOY-007) a preview pattern
 * `https://*.<host>`. That a pattern appears only under `preview` is checked with the whole configuration.
 */
export const OriginEntry = z
  .string()
  .refine(
    (v) => isExactOrigin(v) || isOriginPattern(v),
    'expected an https origin such as https://app.example.com (http is allowed for localhost only), or for preview a pattern such as https://*.shop.pages.dev',
  );

export const Environment = z.enum(['production', 'preview']);
export type Environment = z.infer<typeof Environment>;

export const Category = z.enum(['visual', 'dom', 'accessibility', 'functional', 'performance', 'runtime']);
export type Category = z.infer<typeof Category>;

export const Severity = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export type Severity = z.infer<typeof Severity>;
export const SEVERITY_ORDER: Severity[] = ['info', 'low', 'medium', 'high', 'critical'];
export const severityAtLeast = (a: Severity, b: Severity) => SEVERITY_ORDER.indexOf(a) >= SEVERITY_ORDER.indexOf(b);

export const Classification = z.enum(['intended_change', 'confirmed_regression', 'unintended_change', 'environmental_difference', 'inconclusive']);
export type Classification = z.infer<typeof Classification>;

export const Permission = z.enum(['none', 'read', 'triage', 'write', 'maintain', 'admin']);
export type Permission = z.infer<typeof Permission>;
export const PERMISSION_ORDER: Permission[] = ['none', 'read', 'triage', 'write', 'maintain', 'admin'];
export const permissionAtLeast = (a: Permission, b: Permission) => PERMISSION_ORDER.indexOf(a) >= PERMISSION_ORDER.indexOf(b);

/** Stable error codes shared by the API, CLI and MCP (MCP-003). */
export const ErrorCode = z.enum([
  'not_found',
  'not_authorized',
  'invalid_input',
  'invalid_config',
  'budget_exhausted',
  'preview_not_found_for_sha',
  'deployment_identity_mismatch',
  'deployment_not_ready',
  'origin_not_allowed',
  'provider_unavailable',
  'browser_unavailable',
  'model_unavailable',
  'invalid_model_output',
  'prompt_blocked',
  'auth_challenge_detected',
  'human_auth_timeout',
  'production_guard_failed',
  'stale_review',
  'cancelled',
  'duration_limit',
  'schema_out_of_date',
  'evidence_integrity_failed',
  /** BUDGET-007: the price table has no price for this operation, so it does not start. */
  'unpriced_operation',
  /** MODEL-009: the model refused, or its reply was withheld by a content filter. */
  'model_refused',
  /** MODEL-009: the reply was cut off by the output limit, also after the repair. */
  'model_output_truncated',
  /** MODEL-008: the sensitive regions of an image could not be determined, so it was not sent. */
  'image_not_redactable',
  /** CLASS-014: a deterministic failure cannot be remembered as accepted. */
  'deterministic_failure_not_acceptable',
  /** DASH-014: too many requests of a rate-limited kind (HTTP 429); try again after the window. */
  'rate_limited',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ApiError = z.object({
  code: ErrorCode,
  message: z.string(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ApiError = z.infer<typeof ApiError>;

/** Error carrying a stable code; `retryable` drives stage retry (LIFE-005). */
export class YomoraiError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, opts: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'YomoraiError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
  }
  toJSON(): ApiError {
    return { code: this.code, message: this.message, retryable: this.retryable, ...(this.details ? { details: this.details } : {}) };
  }
}
