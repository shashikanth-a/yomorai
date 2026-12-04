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
import { DEPLOYMENT_SECRETS, MODEL_KEY_SECRETS, modelKeyIssue, RepoConfig, YomoraiError, type RepoConfigInput } from '@yomorai/schemas';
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
