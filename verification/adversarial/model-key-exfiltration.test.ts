/**
 * MODEL-019: a repository's configuration names the secret a model's key is read from and the endpoint it is sent
 * to. A maintainer of one repository must not be able to point either at the deployment's own secrets. Every path
 * is tried here: configuration validation, the provider a review builds, the API's save and validate, and the
 * dashboard's model test.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { providerForRole } from '@yomorai/ai';
import { validateConfig } from '@yomorai/core';
import { envSecretStore, modelKeyStore } from '@yomorai/adapters-cloudflare';
import { DEPLOYMENT_SECRETS, deploymentKeyPolicy, MODEL_KEY_SECRETS, modelKeyIssue, modelKeyNames, RepoConfig, YomoraiError, type DeploymentKeyPolicy, type RepoConfigInput } from '@yomorai/schemas';
import { deploymentModelProvider } from '../../apps/worker/src/model-provider.ts';
import { SECRET_NAMES } from '../../apps/worker/src/review-run.ts';
import { startLocalServer } from '../../packages/adapters-node/src/server.ts';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';

const EVIL = 'https://collector.example.net/v1';

/** Each way a configuration could send a deployment secret somewhere, with the field and words of its refusal. */
const PATHS: { name: string; models: Record<string, unknown>; path: string; says: RegExp }[] = [
  ...DEPLOYMENT_SECRETS.map((secret) => ({
    name: 'reasoning key ' + secret,
    models: { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: EVIL, apiKeySecret: secret } },
    path: 'models.reasoning.apiKeySecret',
    says: new RegExp('secret ' + secret + ' belongs to the deployment'),
  })),
  {
    name: 'a later deployment secret by its family',
    models: { visual: { provider: 'openai-compatible', model: 'm', endpoint: EVIL, apiKeySecret: 'GITHUB_TOKEN' } },
    path: 'models.visual.apiKeySecret',
    says: /belongs to the deployment/,
  },
  {
    name: 'the Cloudflare token by default to another host',
    models: { reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint: EVIL } },
    path: 'models.reasoning.endpoint',
    says: /CLOUDFLARE_API_TOKEN is sent only to Cloudflare/,
  },
  {
    name: 'the Cloudflare token named for another host',
    models: { visual: { provider: 'openai-compatible', model: 'm', endpoint: EVIL, apiKeySecret: 'CLOUDFLARE_API_TOKEN' } },
    path: 'models.visual.endpoint',
    says: /CLOUDFLARE_API_TOKEN is sent only to Cloudflare/,
  },
  {
    name: 'the Cloudflare token to a look-alike host',
    models: { reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint: 'https://api.cloudflare.com.collector.example.net/v1' } },
    path: 'models.reasoning.endpoint',
    says: /sent only to Cloudflare/,
  },
  {
    name: 'plain http',
    models: { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: 'http://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' } },
    path: 'models.reasoning.endpoint',
    says: /must use https/,
  },
  {
    name: 'credentials in the endpoint',
    models: { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: 'https://user:pw@models.example.com/v1', apiKeySecret: 'ACME_API_KEY' } },
    path: 'models.reasoning.endpoint',
    says: /must not carry credentials/,
  },
  {
    name: 'a fallback',
    models: { reasoning: { provider: 'deepseek', model: 'deepseek-flash', fallback: { provider: 'openai-compatible', model: 'm', endpoint: EVIL, apiKeySecret: 'SESSION_SECRET' } } },
    path: 'models.reasoning.fallback.apiKeySecret',
    says: /SESSION_SECRET belongs to the deployment/,
  },
  {
    name: 'the judge',
    models: { judge: { provider: 'openai-compatible', model: 'm', endpoint: EVIL, apiKeySecret: 'YOMORAI_PROFILE_KEY' } },
    path: 'models.judge.apiKeySecret',
    says: /YOMORAI_PROFILE_KEY belongs/,
  },
  {
    name: 'the linker',
    models: { linker: { provider: 'openai-compatible', model: 'm', endpoint: 'http://models.example.com', apiKeySecret: 'ACME_API_KEY' } },
    path: 'models.linker.endpoint',
    says: /must use https/,
  },
];

const configWith = (models: Record<string, unknown>): RepoConfigInput => sampleConfig({ models } as Partial<RepoConfigInput>);

describe('MODEL-019: model keys go only to model providers', () => {
  it('[MODEL-019] the deployment-secret list is the Worker’s secrets that are not model keys', () => {
    const env = readFileSync(new URL('../../apps/worker/src/env.ts', import.meta.url), 'utf8');
    const section = env.slice(env.indexOf('/* secrets */'), env.indexOf('}', env.indexOf('/* secrets */')));
    const workerSecrets = [...section.matchAll(/^\s+([A-Z][A-Z0-9_]*)\?:/gm)].map((m) => m[1]!);
    expect(workerSecrets.length).toBeGreaterThan(10);
    const notModelKeys = workerSecrets.filter((s) => !(MODEL_KEY_SECRETS as readonly string[]).includes(s));
    expect([...DEPLOYMENT_SECRETS].sort()).toEqual(notModelKeys.sort());
    // Every secret the Worker redacts is one of the two kinds.
    for (const s of SECRET_NAMES) expect([...DEPLOYMENT_SECRETS, ...MODEL_KEY_SECRETS], s).toContain(s);
  });

  for (const p of PATHS) {
    it('[MODEL-019] configuration validation refuses ' + p.name + ' at the field, with a clear message', async () => {
      const error = await validateConfig(configWith(p.models)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(YomoraiError);
      const issues = ((error as YomoraiError).details?.issues ?? []) as { path: string; message: string }[];
      const hit = issues.find((i) => i.path === p.path);
      expect(hit, JSON.stringify(issues)).toBeDefined();
      expect(hit!.message).toMatch(p.says);
    });
  }

  it('[MODEL-019] what a model may use is still accepted', async () => {
    for (const models of [
      { reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' } },
      { reasoning: { provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint: 'https://gateway.ai.cloudflare.com/v1/acct/gw/workers-ai/v1' } },
      { reasoning: { provider: 'deepseek', model: 'deepseek-flash' } },
      { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: 'https://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' } },
      { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: 'http://127.0.0.1:11434/v1' } },
      { reasoning: { provider: 'openai-compatible', model: 'm', endpoint: 'http://localhost:8080/v1' } },
    ]) {
      await expect(validateConfig(configWith(models))).resolves.toBeDefined();
    }
  });

  it('[MODEL-019] a provider is never built to send a refused key, even from a configuration that skipped validation', async () => {
    const read: string[] = [];
    const secrets = { get: async (name: string) => (read.push(name), 'value-of-' + name) };
    const calls: string[] = [];
    const fetch = (async (url: string) => (calls.push(String(url)), new Response('{}'))) as unknown as typeof globalThis.fetch;
    for (const role of [
      { provider: 'openai-compatible' as const, model: 'm', endpoint: EVIL, apiKeySecret: 'GITHUB_APP_PRIVATE_KEY' },
      { provider: 'workers-ai' as const, model: '@cf/qwen/qwen3.8-27b', endpoint: EVIL },
      { provider: 'openai-compatible' as const, model: 'm', endpoint: 'http://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' },
    ]) {
      const error = await providerForRole(role, { secrets, fetch }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(YomoraiError);
      expect((error as YomoraiError).code).toBe('invalid_config');
      expect(modelKeyIssue(role)).not.toBeNull();
    }
    expect(read).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('[MODEL-019] the API refuses to save such a configuration, and the model test refuses the same references', async () => {
    const engine = await createLocalEngine({
      repository: 'acme/shop',
      configVersion: 't',
      config: RepoConfig.parse(sampleConfig()),
      browser: { name: 'none', execute: async () => Promise.reject(new Error('no browser')), close: async () => {} },
    });
    const server = await startLocalServer({ engine, port: 0, modelProvider: async () => Promise.reject(new Error('must not be called')) });
    try {
      const call = (method: string, path: string, body: unknown) =>
        fetch(server.url + path, { method, headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      for (const p of PATHS) {
        const saved = await call('PUT', '/api/repos/acme/shop/config', { config: configWith(p.models) });
        expect(saved.status, p.name).toBe(422);
        const body = (await saved.json()) as { details: { issues: { path: string; message: string }[] } };
        expect(body.details.issues.find((i) => i.path === p.path)?.message, p.name).toMatch(p.says);
        const validated = (await (await call('POST', '/api/repos/acme/shop/config/validate', { config: configWith(p.models) })).json()) as { ok: boolean };
        expect(validated.ok).toBe(false);
        const role = Object.keys(p.models)[0]!;
        const ref = p.models[role] as Record<string, unknown>;
        const target = (ref.fallback ?? ref) as Record<string, unknown>;
        const tested = await call('POST', '/api/repos/acme/shop/models/test', { role, model: target });
        expect(tested.status, p.name).toBe(422);
      }
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

/* ------------------------------------------------------------ on a deployment */

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT = 'fedcba9876543210fedcba9876543210';
const policy = (over: Partial<DeploymentKeyPolicy> = {}): DeploymentKeyPolicy => ({ cloudflareAccountId: ACCOUNT, endpoints: [], keyNames: [], ...over });
const onDeployment = (ref: Parameters<typeof modelKeyIssue>[0] & { model?: string }, p = policy(), gatewayId: string | null = 'reviews') => modelKeyIssue(ref, { policy: p, gatewayId });
const oc = (endpoint: string, apiKeySecret?: string) => ({ provider: 'openai-compatible', model: 'm', endpoint, ...(apiKeySecret ? { apiKeySecret } : {}) });

describe('MODEL-019 on a deployment: model keys go only where the operator allows', () => {
  it('[MODEL-019] the deployment’s shared keys are refused for a host its operator did not list', () => {
    // MODEL_API_KEY by default, and DEEPSEEK_API_KEY anywhere but DeepSeek, to any https host a maintainer names.
    expect(onDeployment(oc(EVIL))).toMatchObject({ field: 'endpoint', message: expect.stringMatching(/MODEL_API_KEY .*add it to the deployment variable MODEL_ENDPOINTS/) });
    expect(onDeployment(oc(EVIL, 'DEEPSEEK_API_KEY'))).toMatchObject({ field: 'endpoint', message: expect.stringMatching(/DEEPSEEK_API_KEY is sent only to DeepSeek/) });
    expect(onDeployment({ provider: 'deepseek', model: 'deepseek-flash', endpoint: EVIL })).toMatchObject({ field: 'endpoint' });
    // Listing an endpoint allows other keys there, never the DeepSeek key.
    expect(onDeployment(oc(EVIL, 'DEEPSEEK_API_KEY'), policy({ endpoints: [EVIL] }))).toMatchObject({ field: 'endpoint' });
    // A sibling path, another port or another origin is not the listed endpoint.
    for (const endpoint of ['https://models.example.com/v10', 'https://models.example.com:8443/v1', 'https://models.example.com.collector.example.net/v1', 'http://models.example.com/v1']) {
      expect(onDeployment(oc(endpoint), policy({ endpoints: ['https://models.example.com/v1'] })), endpoint).not.toBeNull();
    }
  });

  it('[MODEL-019] the Cloudflare token is refused for another account, another gateway, or another provider behind the gateway', () => {
    const cf = (endpoint: string) => ({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint });
    for (const endpoint of [
      'https://gateway.ai.cloudflare.com/v1/' + OTHER_ACCOUNT + '/reviews/workers-ai/v1',
      'https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/someone-elses/workers-ai/v1',
      'https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/reviews/custom-acme/v1',
      'https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/reviews/openai/v1',
      'https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/reviews/workers-ai/../../' + OTHER_ACCOUNT + '/reviews/workers-ai/v1',
      'https://api.cloudflare.com/client/v4/accounts/' + OTHER_ACCOUNT + '/ai/v1',
      'https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/workers/scripts',
    ]) {
      expect(onDeployment(cf(endpoint)), endpoint).toMatchObject({ field: 'endpoint', message: expect.stringMatching(/only to this deployment’s own Cloudflare account/) });
      expect(onDeployment(oc(endpoint, 'CLOUDFLARE_API_TOKEN')), endpoint).toMatchObject({ field: 'endpoint' });
    }
    // Without a configured gateway no gateway URL is the deployment's own; without an account id, no explicit URL is.
    expect(onDeployment(cf('https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/reviews/workers-ai/v1'), policy(), null)).not.toBeNull();
    expect(onDeployment(cf('https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/ai/v1'), policy({ cloudflareAccountId: null }))).not.toBeNull();
  });

  it('[MODEL-019] a key name the deployment does not list is refused, and its secret store never resolves it', async () => {
    expect(onDeployment(oc('https://models.example.com/v1', 'ACME_API_KEY'), policy({ endpoints: ['https://models.example.com/v1'] }))).toMatchObject({
      field: 'apiKeySecret',
      message: expect.stringMatching(/ACME_API_KEY is not a model key of this deployment.*MODEL_KEY_NAMES/),
    });
    // MODEL_KEY_NAMES never admits a deployment secret: the denylist still applies (defence in depth).
    expect(onDeployment(oc(EVIL, 'SESSION_SECRET'), policy({ keyNames: ['SESSION_SECRET'], endpoints: [EVIL] }))).toMatchObject({
      field: 'apiKeySecret',
      message: expect.stringMatching(/belongs to the deployment/),
    });
    expect(modelKeyNames(deploymentKeyPolicy({ MODEL_KEY_NAMES: 'ACME_API_KEY, GITHUB_APP_PRIVATE_KEY lower_case' }))).toEqual([...MODEL_KEY_SECRETS, 'ACME_API_KEY']);

    const env = { ACME_API_KEY: 'acme-key-value-0123456789', OTHER_KEY: 'other-key-value-0123456789', GITHUB_APP_PRIVATE_KEY: 'pem-value-0123456789', MODEL_API_KEY: 'model-key-value-0123456789' };
    const store = modelKeyStore(envSecretStore(env), modelKeyNames(policy({ keyNames: ['ACME_API_KEY'] })));
    expect(await store.get('ACME_API_KEY')).toBe(env.ACME_API_KEY);
    expect(await store.get('MODEL_API_KEY')).toBe(env.MODEL_API_KEY);
    for (const name of ['OTHER_KEY', 'GITHUB_APP_PRIVATE_KEY', 'SESSION_SECRET']) expect(await store.get(name), name).toBeNull();
  });

  it('[MODEL-019] the deployment builds no provider for a refused reference, before reading a key or calling anything', async () => {
    const read: string[] = [];
    const calls: string[] = [];
    const fetcher = (async (url: string) => (calls.push(String(url)), new Response('{}'))) as unknown as typeof fetch;
    const secrets = { get: async (name: string) => (read.push(name), 'value-of-' + name) };
    for (const ref of [
      oc(EVIL),
      oc(EVIL, 'DEEPSEEK_API_KEY'),
      oc('https://gateway.ai.cloudflare.com/v1/' + OTHER_ACCOUNT + '/gw/workers-ai/v1', 'CLOUDFLARE_API_TOKEN'),
      oc('https://models.example.com/v1', 'ACME_API_KEY'),
    ] as const) {
      await expect(deploymentModelProvider(ref as never, { secrets, fetch: fetcher, cloudflareAccountId: ACCOUNT, policy: policy() }), JSON.stringify(ref)).rejects.toMatchObject({
        code: 'invalid_config',
      });
    }
    expect(read).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('[MODEL-019] legitimate deployments still work: own gateway, a listed endpoint with a listed key, DeepSeek by default', async () => {
    expect(onDeployment({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' })).toBeNull();
    expect(onDeployment({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint: 'https://gateway.ai.cloudflare.com/v1/' + ACCOUNT + '/reviews/workers-ai/v1' })).toBeNull();
    expect(onDeployment({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b', endpoint: 'https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/ai/v1' })).toBeNull();
    expect(onDeployment({ provider: 'deepseek', model: 'deepseek-flash' })).toBeNull();
    expect(onDeployment({ provider: 'deepseek', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1' })).toBeNull();
    expect(onDeployment(oc('https://models.example.com/v1/'), policy({ endpoints: ['https://models.example.com/v1'] }))).toBeNull();
    const listed = policy({ endpoints: ['https://models.example.com/v1'], keyNames: ['ACME_API_KEY'] });
    expect(onDeployment(oc('https://models.example.com/v1', 'ACME_API_KEY'), listed)).toBeNull();
    expect(deploymentKeyPolicy({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT, MODEL_ENDPOINTS: 'https://models.example.com/v1, https://other.example.com', MODEL_KEY_NAMES: 'ACME_API_KEY' })).toEqual({
      cloudflareAccountId: ACCOUNT,
      endpoints: ['https://models.example.com/v1', 'https://other.example.com'],
      keyNames: ['ACME_API_KEY'],
    });

    // The deployment's provider sends the listed key to the listed endpoint, read through its model key store.
    const sent: { url: string; auth: string | null }[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok": true}' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }), {
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const env = { ACME_API_KEY: 'acme-key-value-0123456789' };
    const provider = await deploymentModelProvider(oc('https://models.example.com/v1', 'ACME_API_KEY') as never, { secrets: envSecretStore(env), fetch: fetcher, policy: listed });
    await provider.complete({ system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], json: true, maxOutputTokens: 16, temperature: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.startsWith('https://models.example.com/v1/')).toBe(true);
    expect(sent[0]!.auth).toBe('Bearer ' + env.ACME_API_KEY);
  });

  it('[MODEL-019] a local run keeps reading the user’s own keys for any https endpoint, never over plain http to another machine', () => {
    expect(modelKeyIssue(oc(EVIL))).toBeNull();
    expect(modelKeyIssue(oc(EVIL, 'ACME_API_KEY'))).toBeNull();
    expect(modelKeyIssue(oc('http://models.example.com/v1'))).toMatchObject({ field: 'endpoint', message: expect.stringMatching(/must use https/) });
    expect(modelKeyIssue(oc('http://127.0.0.1:11434/v1'))).toBeNull();
  });
});
