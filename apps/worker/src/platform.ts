import { d1Driver, envSecretStore, perfRunnerProvider, R2BlobStore, secretValues } from '@yomorai/adapters-cloudflare';
import { systemClock, type GitHubPort, type PerformanceProvider } from '@yomorai/core';
import { createAppAuth, createGitHubClient } from '@yomorai/github';
import { SqlMetadataStore } from '@yomorai/storage';
import { consoleSink, createLogger, type Logger } from '@yomorai/telemetry';
import { liveRedaction, storedAppResolver, withStoredSecretValues } from './app-credentials.ts';
import type { Env } from './env.ts';
import { SECRET_NAMES } from './review-run.ts';

/** Ports built from bindings. Shared by the fetch handler, the agent, the ledger and the workflow. */

export const clock = systemClock;

/**
 * Values removed from logs, stored records, evidence and model input: the secrets in `env`, and the
 * secret values of stored GitHub App credentials this isolate has read (DEPLOYOPS-010), whichever
 * environment the caller holds.
 */
export const redactedValues = (env: Env): string[] => withStoredSecretValues(secretValues(env, SECRET_NAMES));

/** The values are read at every log line and every audit append, so credentials that become known later are covered. */
export function loggerOf(env: Env, base: Record<string, unknown> = {}): Logger {
  return createLogger({ sink: consoleSink, redact: liveRedaction(secretValues(env, SECRET_NAMES)), base });
}

export const storeOf = (env: Env): SqlMetadataStore => new SqlMetadataStore(d1Driver(env.DB), { clock, secretValues: () => redactedValues(env) });

export const evidenceOf = (env: Env): R2BlobStore => new R2BlobStore(env.EVIDENCE);

/** Prepared review inputs, kept apart from evidence so that retention never has to reason about them. */
export const inputsOf = (env: Env): R2BlobStore => new R2BlobStore(env.EVIDENCE, 'review-inputs/sha256/');

export const secretsOf = (env: Env) => envSecretStore(env);

/**
 * DEPLOYOPS-010 (design D6): a found App is trusted for a minute, after which the record is read again (a
 * replaced or deleted record takes effect within that minute); "none" for 15 seconds; and when reading again
 * fails, a found App is still served for up to 15 minutes after its last successful read.
 */
const resolveStoredApp = storedAppResolver({
  now: () => clock.now(),
  ttlMs: 60_000,
  noneTtlMs: 15_000,
  maxStaleMs: 15 * 60_000,
  onStale: (error, ageMs) => console.warn(JSON.stringify({ level: 'warn', event: 'stored_app_stale', ageMs, error: error instanceof Error ? error.name : 'error' })),
});

/** Forget what this isolate knows about the stored App: the setup page has just stored one. */
export const forgetStoredApp = (env: Env): void => resolveStoredApp.forget(env);

/**
 * The environment with the GitHub App's credentials: the Worker's secrets when
 * hold the App's id and key, otherwise the credentials the setup page stored
 * (DEPLOYOPS-010) under the same names. All five App values come from one
 * source, never a mix of the two. While the record is unchanged the same object is returned, so
 * caches keyed by it survive. Throws `invalid_config` when a stored record
 * cannot be decrypted, `schema_out_of_date` when the table does not exist yet.
 */
export const appEnvOf = (env: Env): Promise<Env> => resolveStoredApp(env, d1Driver(env.DB));

/** `appEnvOf`, or `env` itself when the stored credentials cannot be read: for paths that must work either way (redaction, retention). */
export const appEnvOrBase = (env: Env): Promise<Env> => appEnvOf(env).catch(() => env);

const clients = new WeakMap<Env, Map<string, GitHubPort>>();

/**
 * A GitHub client for one installation of the customer's App (GH-003). The
 * installation token is cached inside the client and refreshed before it expires.
 */
export async function githubOf(base: Env, installationId: string): Promise<GitHubPort | null> {
  const env = await appEnvOf(base);
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  let byInstallation = clients.get(env);
  if (!byInstallation) clients.set(env, (byInstallation = new Map()));
  let client = byInstallation.get(installationId);
  if (!client) {
    const auth = createAppAuth({ appId: env.GITHUB_APP_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY, installationId, fetch: (input, init) => fetch(input, init), clock });
    client = createGitHubClient({ auth, fetch: (input, init) => fetch(input, init), app: { id: Number(env.GITHUB_APP_ID) } });
    byInstallation.set(installationId, client);
  }
  return client;
}

export function performanceOf(env: Env): PerformanceProvider | null {
  if (!env.PERF_RUNNER_TOKEN) return null;
  return perfRunnerProvider({
    token: env.PERF_RUNNER_TOKEN,
    ...(env.PERF_RUNNER_URL ? { serviceUrl: env.PERF_RUNNER_URL } : {}),
    ...(env.PERF_RUNNER ? { container: env.PERF_RUNNER as unknown as NonNullable<Parameters<typeof perfRunnerProvider>[0]['container']> } : {}),
    fetch: (input, init) => fetch(input, init),
  });
}

/** Agents are named by repository, lower-cased so that every spelling reaches the same object. */
export const agentName = (repository: string): string => repository.toLowerCase();
