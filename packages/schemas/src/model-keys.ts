/**
 * MODEL-019: where a model's key may go. A model reference names the secret holding its key and, optionally, the
 * endpoint the key is sent to; both come from the repository's configuration. So that configuration cannot send a
 * deployment's own secrets anywhere, the one rule below is applied when a configuration is validated, when a
 * provider is built for a review, and by the dashboard's model test (DASH-014).
 */

/** Secrets that hold model API keys, and the provider each is the default key of. */
export const MODEL_KEY_SECRETS = ['DEEPSEEK_API_KEY', 'MODEL_API_KEY', 'CLOUDFLARE_API_TOKEN'] as const;

/**
 * Every other secret a Yomorai deployment holds (the Worker's `Env` secrets, docs/self-hosting.md). A test keeps
 * this list equal to the Worker's secrets minus `MODEL_KEY_SECRETS`, so a secret added there is refused here too.
 */
export const DEPLOYMENT_SECRETS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'SESSION_SECRET',
  'YOMORAI_PROFILE_KEY',
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'PERF_RUNNER_TOKEN',
  'SETUP_TOKEN',
  'YOMORAI_CREDENTIALS_KEY',
  'SELFTEST_TOKEN',
] as const;

/** Name families the deployment uses for its own settings and secrets; a later secret of these families is refused too. */
const DEPLOYMENT_PREFIXES = /^(GITHUB_|YOMORAI_|SESSION_|SETUP_|SELFTEST_|LANGFUSE_|OTEL_|PERF_RUNNER_)/;

/** Hosts the Cloudflare API token may be sent to: the Workers AI REST API and AI Gateway. */
const CLOUDFLARE_HOSTS = new Set(['api.cloudflare.com', 'gateway.ai.cloudflare.com']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ModelKeyRef {
  provider: string;
  endpoint?: string | undefined;
  apiKeySecret?: string | undefined;
}

/** The secret a model reference's key is read from: its own, else its provider's default. */
export const modelKeyName = (ref: ModelKeyRef): string =>
  ref.apiKeySecret ?? (ref.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : ref.provider === 'workers-ai' ? 'CLOUDFLARE_API_TOKEN' : 'MODEL_API_KEY');

/**
 * MODEL-019: what is wrong with where this reference would send its key, or null. `field` is the configuration field
 * to correct. Refused: a deployment secret as the key; the Cloudflare API token to any host but Cloudflare's API; an
 * endpoint over plain HTTP other than this machine; an endpoint with credentials in it.
 */
export function modelKeyIssue(ref: ModelKeyRef): { field: 'apiKeySecret' | 'endpoint'; message: string } | null {
  const key = modelKeyName(ref);
  if ((DEPLOYMENT_SECRETS as readonly string[]).includes(key) || DEPLOYMENT_PREFIXES.test(key)) {
    return {
      field: 'apiKeySecret',
      message: 'secret ' + key + ' belongs to the deployment itself and is never sent to a model provider; store the model key under a name of its own (for example ACME_API_KEY)',
    };
  }
  if (ref.endpoint === undefined) return null;
  let url: URL;
  try {
    url = new URL(ref.endpoint);
  } catch {
    return { field: 'endpoint', message: 'the endpoint is not a URL' };
  }
  if (url.username || url.password) return { field: 'endpoint', message: 'the endpoint must not carry credentials; name the key in apiKeySecret' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    return { field: 'endpoint', message: 'the endpoint must use https (plain http is allowed only for localhost and 127.0.0.1), so the key is never sent unencrypted' };
  }
  if (key === 'CLOUDFLARE_API_TOKEN' && !CLOUDFLARE_HOSTS.has(url.hostname)) {
    return {
      field: 'endpoint',
      message: 'CLOUDFLARE_API_TOKEN is sent only to Cloudflare (api.cloudflare.com, gateway.ai.cloudflare.com), not to ' + url.hostname + '; name the key for this endpoint in apiKeySecret',
    };
  }
  return null;
}

type Ref = ModelKeyRef & { fallback?: ModelKeyRef | undefined };

/** MODEL-019: the issues of every model reference of a configuration's `models`, with their paths. */
export function modelKeyConfigIssues(models: {
  visual?: Ref | undefined;
  reasoning?: Ref | undefined;
  linker?: Ref | undefined;
  judge?: ModelKeyRef | undefined;
}): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  const check = (path: string[], ref: ModelKeyRef | undefined) => {
    const problem = ref ? modelKeyIssue(ref) : null;
    if (problem) out.push({ path: ['models', ...path, problem.field], message: problem.message });
  };
  for (const role of ['visual', 'reasoning', 'linker'] as const) {
    check([role], models[role]);
    check([role, 'fallback'], models[role]?.fallback);
  }
  check(['judge'], models.judge);
  return out;
}
