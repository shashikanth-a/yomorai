/**
 * MODEL-019: where a model's key may go. A model reference names the secret holding its key and, optionally, the
 * endpoint the key is sent to; both come from the repository's configuration. So that configuration cannot send a
 * deployment's own secrets anywhere, the rules below are applied when a configuration is validated, when a
 * provider is built for a review, and by the dashboard's model test (DASH-014).
 *
 * Two policies. Without a `DeploymentKeyPolicy` (a local run: the CLI, the MCP server, the local dashboard, which
 * read the user's own environment) the rule is a denylist plus transport: no deployment secret as a key, the
 * Cloudflare token only to Cloudflare, https except to this machine, no credentials in the URL. On a deployment,
 * where one Worker's keys serve every repository it reviews, it is an allowlist as well: only model key names
 * resolve, the Cloudflare token goes only to the deployment's own account (and its configured gateway),
 * `DEEPSEEK_API_KEY` only to DeepSeek, and every other key only to the provider's default endpoint or an endpoint
 * the operator listed in `MODEL_ENDPOINTS`.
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
/** The DeepSeek API's host, the one place `DEEPSEEK_API_KEY` is sent on a deployment, and its default endpoint. */
const DEEPSEEK_HOST = 'api.deepseek.com';
const DEEPSEEK_DEFAULT = 'https://' + DEEPSEEK_HOST;

/**
 * MODEL-019: a deployment's own limits on where its model keys go, from its variables. `MODEL_KEY_NAMES` names the
 * secrets beyond the defaults that hold model keys; `MODEL_ENDPOINTS` lists the endpoints (URL prefixes) a key other
 * than the Cloudflare token and the DeepSeek key may be sent to besides its provider's default.
 */
export interface DeploymentKeyPolicy {
  /** `CLOUDFLARE_ACCOUNT_ID`: the only account the Cloudflare token is used for. Null: none, so only the default path. */
  cloudflareAccountId: string | null;
  /** `MODEL_ENDPOINTS`, parsed. */
  endpoints: readonly string[];
  /** `MODEL_KEY_NAMES`, parsed: model key names beyond `MODEL_KEY_SECRETS`. */
  keyNames: readonly string[];
}

const listOf = (value: string | undefined): string[] => (value ?? '').split(/[\s,]+/).filter((v) => v !== '');

/** MODEL-019: the policy a deployment's variables set (`CLOUDFLARE_ACCOUNT_ID`, `MODEL_ENDPOINTS`, `MODEL_KEY_NAMES`). */
export function deploymentKeyPolicy(settings: Record<string, string | undefined>): DeploymentKeyPolicy {
  return {
    cloudflareAccountId: settings.CLOUDFLARE_ACCOUNT_ID?.trim() || null,
    endpoints: listOf(settings.MODEL_ENDPOINTS),
    keyNames: listOf(settings.MODEL_KEY_NAMES).filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n)),
  };
}

/** MODEL-019: the secret names a deployment resolves as model keys: the defaults and `MODEL_KEY_NAMES`, never a deployment secret. */
export const modelKeyNames = (policy: Pick<DeploymentKeyPolicy, 'keyNames'>): string[] => [...new Set([...MODEL_KEY_SECRETS, ...policy.keyNames])].filter((n) => !isDeploymentSecret(n));

const isDeploymentSecret = (name: string): boolean => (DEPLOYMENT_SECRETS as readonly string[]).includes(name) || DEPLOYMENT_PREFIXES.test(name);

/** The path of a URL with one trailing slash, so `/v1` is a prefix of `/v1/chat` and not of `/v10`. */
const dirOf = (url: URL): string => (url.pathname.endsWith('/') ? url.pathname : url.pathname + '/');

/** Whether `url` is under `prefix`: the same origin, and the prefix's path a whole-segment prefix of its path. */
export function endpointUnder(url: URL, prefix: string): boolean {
  let p: URL;
  try {
    p = new URL(prefix);
  } catch {
    return false;
  }
  if (p.username || p.password || p.search || p.hash) return false;
  return p.protocol === url.protocol && p.host === url.host && dirOf(url).startsWith(dirOf(p));
}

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
 * to correct. Refused everywhere: a deployment secret as the key; an endpoint over plain HTTP other than this
 * machine; an endpoint with credentials in it; the Cloudflare API token to any host but Cloudflare's. With a
 * deployment's policy, also: a key name that is not a model key of the deployment; the Cloudflare token anywhere
 * but its own account's Workers AI API and gateway (`gatewayId`, the configuration's `models.gateway.id`);
 * `DEEPSEEK_API_KEY` anywhere but DeepSeek's API; any other key anywhere but its provider's default endpoint or an
 * endpoint listed in `MODEL_ENDPOINTS`.
 */
export function modelKeyIssue(ref: ModelKeyRef, deployment?: { policy: DeploymentKeyPolicy; gatewayId?: string | null | undefined }): { field: 'apiKeySecret' | 'endpoint'; message: string } | null {
  const key = modelKeyName(ref);
  if (isDeploymentSecret(key)) {
    return {
      field: 'apiKeySecret',
      message: 'secret ' + key + ' belongs to the deployment itself and is never sent to a model provider; store the model key under a name of its own (for example ACME_API_KEY)',
    };
  }
  if (deployment && !modelKeyNames(deployment.policy).includes(key)) {
    return {
      field: 'apiKeySecret',
      message: 'secret ' + key + ' is not a model key of this deployment; the operator lists the names of model keys beyond ' + MODEL_KEY_SECRETS.join(', ') + ' in the variable MODEL_KEY_NAMES',
    };
  }
  let url: URL | null = null;
  if (ref.endpoint !== undefined) {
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
  }
  return deployment ? deploymentIssue(ref, key, url, deployment.policy, deployment.gatewayId ?? null) : null;
}

/** MODEL-019 on a deployment: where each kind of key may go. `url` is the explicit endpoint, null for the provider's default. */
function deploymentIssue(ref: ModelKeyRef, key: string, url: URL | null, policy: DeploymentKeyPolicy, gatewayId: string | null): { field: 'apiKeySecret' | 'endpoint'; message: string } | null {
  // A provider's default endpoint: DeepSeek's API, or this deployment's own Cloudflare account (built from
  // CLOUDFLARE_ACCOUNT_ID and the configured gateway, never from the configuration's text).
  const target = url ?? (ref.provider === 'deepseek' ? new URL(DEEPSEEK_DEFAULT) : null);
  const ownCloudflare = url === null && ref.provider === 'workers-ai';
  if (key === 'CLOUDFLARE_API_TOKEN') {
    if (ownCloudflare) return null;
    // Both are path segments of the allowed URLs, so only plain identifiers count.
    const segment = /^[A-Za-z0-9_-]{1,64}$/;
    const account = policy.cloudflareAccountId && segment.test(policy.cloudflareAccountId) ? policy.cloudflareAccountId : null;
    const gateway = gatewayId !== null && segment.test(gatewayId) ? gatewayId : null;
    const allowed = account
      ? ['https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/', ...(gateway ? ['https://gateway.ai.cloudflare.com/v1/' + account + '/' + gateway + '/workers-ai/'] : [])]
      : [];
    if (target && allowed.some((a) => endpointUnder(target, a))) return null;
    return {
      field: 'endpoint',
      message:
        'CLOUDFLARE_API_TOKEN is sent only to this deployment’s own Cloudflare account: its Workers AI API' +
        (gateway ? ' and its AI Gateway "' + gateway + '" (models.gateway.id)' : '') +
        '; leave the endpoint empty to use them, or name another key in apiKeySecret',
    };
  }
  if (key === 'DEEPSEEK_API_KEY') {
    if (target?.protocol === 'https:' && target.hostname === DEEPSEEK_HOST) return null;
    return { field: 'endpoint', message: 'DEEPSEEK_API_KEY is sent only to DeepSeek’s API (' + DEEPSEEK_DEFAULT + '); name another key in apiKeySecret for this endpoint' };
  }
  if (ownCloudflare || url === null) return null;
  if ((url.protocol === 'https:' && url.hostname === DEEPSEEK_HOST) || policy.endpoints.some((e) => endpointUnder(url, e))) return null;
  return {
    field: 'endpoint',
    message:
      'this deployment sends ' +
      key +
      ' only to its provider’s default endpoint or to endpoints its operator allows; to allow ' +
      url.origin +
      url.pathname +
      ', add it to the deployment variable MODEL_ENDPOINTS',
  };
}

type Ref = ModelKeyRef & { fallback?: ModelKeyRef | undefined };

/** MODEL-019: the issues of every model reference of a configuration's `models`, with their paths. */
export function modelKeyConfigIssues(
  models: {
    visual?: Ref | undefined;
    reasoning?: Ref | undefined;
    linker?: Ref | undefined;
    judge?: ModelKeyRef | undefined;
    gateway?: { id: string } | undefined;
  },
  policy?: DeploymentKeyPolicy,
): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  const deployment = policy ? { policy, gatewayId: models.gateway?.id ?? null } : undefined;
  const check = (path: string[], ref: ModelKeyRef | undefined) => {
    const problem = ref ? modelKeyIssue(ref, deployment) : null;
    if (problem) out.push({ path: ['models', ...path, problem.field], message: problem.message });
  };
  for (const role of ['visual', 'reasoning', 'linker'] as const) {
    check([role], models[role]);
    check([role, 'fallback'], models[role]?.fallback);
  }
  check(['judge'], models.judge);
  return out;
}

/**
 * MODEL-019: on a deployment, the issues its own key policy finds in a configuration's models, with dotted paths,
 * for configuration checks (API validate and save, the webhook's check, review preparation). Null policy (a local
 * run): none, since validation already applied the rule every configuration meets.
 */
export function deploymentModelKeyIssues(models: Parameters<typeof modelKeyConfigIssues>[0], policy: DeploymentKeyPolicy | null | undefined): { path: string; message: string }[] {
  if (!policy) return [];
  return modelKeyConfigIssues(models, policy).map((i) => ({ path: i.path.join('.'), message: i.message }));
}
