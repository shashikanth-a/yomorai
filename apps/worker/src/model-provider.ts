import { providerForRole } from '@yomorai/ai';
import { envSecretStore, modelKeyStore, workersAiProvider, type WorkersAiBindingLike } from '@yomorai/adapters-cloudflare';
import type { ModelCalls } from '@yomorai/api';
import type { ModelProvider, SecretStore } from '@yomorai/core';
import { deploymentKeyPolicy, modelKeyIssue, modelKeyName, modelKeyNames, YomoraiError, type DeploymentKeyPolicy, type ModelRole, type RepoConfig } from '@yomorai/schemas';

/** What the deployment needs to build a model provider: its secrets, its account and its Workers AI binding. */
export interface DeploymentModelEnv {
  secrets: SecretStore;
  fetch: typeof fetch;
  /** The deployment's `CLOUDFLARE_ACCOUNT_ID`, for Workers AI over REST. */
  cloudflareAccountId?: string | undefined;
  /** The Worker's `AI` binding, used for a Workers AI model when no API token is set. */
  ai?: WorkersAiBindingLike | null | undefined;
  /**
   * MODEL-019: where the deployment's model keys may go (`deploymentKeyPolicy` of its variables). Default: only the
   * default key names, to their providers' default endpoints and this account.
   */
  policy?: DeploymentKeyPolicy | undefined;
}

/** MODEL-019: the policy a deployment applies: its own, else the strictest (no extra key names or endpoints). */
const policyOf = (env: Pick<DeploymentModelEnv, 'policy' | 'cloudflareAccountId'>): DeploymentKeyPolicy =>
  env.policy ?? { cloudflareAccountId: env.cloudflareAccountId ?? null, endpoints: [], keyNames: [] };

/** MODEL-019: what the deployment's policy refuses about this reference, or null; the same check a provider build makes. */
export function deploymentKeyIssue(role: Ref, env: Pick<DeploymentModelEnv, 'policy' | 'cloudflareAccountId'>, gateway?: RepoConfig['models']['gateway']) {
  return modelKeyIssue(role, { policy: policyOf(env), gatewayId: gateway?.id ?? null });
}

type Ref = Pick<ModelRole, 'provider' | 'model' | 'endpoint' | 'apiKeySecret'>;

/**
 * MODEL-001, DASH-014: the one way a deployment builds a model provider, for a review and for the dashboard's model
 * test alike. A key MODEL-019 refuses (with the deployment's policy) is refused here, before anything else, and the
 * provider reads its key from a store that resolves only the deployment's model key names. Otherwise the provider speaks REST with
 * the role's key (`CLOUDFLARE_API_TOKEN` for Workers AI, so through `models.gateway` when one is configured); a
 * Workers AI model with no endpoint whose REST provider cannot be built (no token, no account id) uses the Worker's
 * binding instead. Any other failure is thrown.
 */
export async function deploymentModelProvider(role: Ref, env: DeploymentModelEnv, gateway?: RepoConfig['models']['gateway']): Promise<ModelProvider> {
  const refused = deploymentKeyIssue(role, env, gateway);
  if (refused) throw new YomoraiError('invalid_config', 'models: ' + refused.message + '.');
  try {
    return await providerForRole(role, {
      secrets: modelKeyStore(env.secrets, modelKeyNames(policyOf(env))),
      fetch: env.fetch,
      ...(env.cloudflareAccountId ? { cloudflareAccountId: env.cloudflareAccountId } : {}),
      ...(gateway ? { gateway } : {}),
    });
  } catch (error) {
    if (role.provider === 'workers-ai' && !role.endpoint && env.ai) return workersAiProvider(env.ai, role.model, gateway ? { gateway: { id: gateway.id } } : {});
    throw error;
  }
}

/** Every model reference of a configuration: each role, each fallback and the judge. */
export function modelRefs(models: RepoConfig['models']): Ref[] {
  const out: Ref[] = [];
  for (const role of [models.visual, models.reasoning, models.linker]) {
    if (!role) continue;
    out.push(role);
    if (role.fallback) out.push(role.fallback);
  }
  if (models.judge) out.push(models.judge);
  return out;
}

/**
 * MODEL-004: the values of every model key the configuration names (its own `apiKeySecret` or its provider's
 * default), for the redactor. A key under a name of the repository's choosing is as secret as the defaults.
 * Values shorter than 6 characters are left out, as everywhere else: redacting them would mangle ordinary text.
 */
export async function modelKeyValues(models: RepoConfig['models'], secrets: SecretStore): Promise<string[]> {
  const names = [...new Set(modelRefs(models).map(modelKeyName))];
  const values = await Promise.all(names.map((name) => secrets.get(name)));
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length >= 6))];
}

/** The parts of the Worker's environment a model test needs: the ledger namespace and the Workers AI binding. */
export interface ModelTestEnv {
  LEDGER: {
    idFromName(name: string): unknown;
    get(id: unknown, options?: { locationHint?: string }): { reserve(input: unknown): Promise<unknown>; settle(opId: string, usd: number): Promise<unknown> };
  };
  AI?: WorkersAiBindingLike | undefined;
  /** DEPLOYOPS-014: options a ledger is first created with (its location hint). Absent: none. */
  ledgerOptions?: () => Promise<{ locationHint?: string }>;
}

/**
 * DASH-014: model tests from the dashboard. The provider is built by `deploymentModelProvider`, exactly as a review's
 * `modelFor` builds it; the installation's ledger reserves and settles the call.
 */
export function modelCallsOf(env: ModelTestEnv, settings: Record<string, string | undefined>, fetcher: typeof fetch = (input, init) => fetch(input, init)): ModelCalls {
  const ledger = async (installationId: string) => env.LEDGER.get(env.LEDGER.idFromName(installationId), env.ledgerOptions ? await env.ledgerOptions() : undefined);
  const policy = deploymentKeyPolicy(settings);
  return {
    refusal: (ref, gateway) => deploymentKeyIssue(ref, { policy }, gateway),
    provider: (ref, gateway) =>
      deploymentModelProvider(ref, { secrets: envSecretStore(env), fetch: fetcher, cloudflareAccountId: settings.CLOUDFLARE_ACCOUNT_ID, ai: env.AI ?? null, policy }, gateway),
    reserve: async (installationId, input) => (await (await ledger(installationId)).reserve(input)) as Awaited<ReturnType<ModelCalls['reserve']>>,
    settle: async (installationId, opId, usd) => void (await (await ledger(installationId)).settle(opId, usd)),
  };
}
