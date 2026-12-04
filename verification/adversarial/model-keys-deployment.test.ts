/**
 * Model keys on the deployment:
 * - MODEL-004: a key stored under a name the repository chose (`apiKeySecret`), for any role, fallback or the
 *   judge, is redacted like the deployment's own secrets: in the review's redactor (which model I/O records, evidence
 *   and traces pass through), in loggers built before the review read it, and in stores that refuse secret values.
 * - DASH-014: the dashboard's model test builds its provider exactly as a review does (one function): REST with
 *   `CLOUDFLARE_API_TOKEN` when it is set, the Workers AI binding otherwise, and never past a MODEL-019 refusal.
 * - MODEL-014, MODEL-015: on a deployment with a plan, a profile the plan's default model does not document is
 *   refused when the configuration is validated or saved, and before a review runs, not when the review calls it.
 */
import { describe, expect, it } from 'vitest';
import { planProfileIssues } from '@yomorai/ai';
import type { ModelProvider, SecretStore } from '@yomorai/core';
import { RepoConfig, YomoraiError, type RepoConfigInput } from '@yomorai/schemas';
import { createRedactor } from '@yomorai/security';
import { SqlMetadataStore } from '@yomorai/storage';
import { createLogger, memorySink } from '@yomorai/telemetry';
import { liveRedaction, withStoredSecretValues } from '../../apps/worker/src/app-credentials.ts';
import { deploymentModelProvider, modelCallsOf, modelKeyValues } from '../../apps/worker/src/model-provider.ts';
import { engineDeps, prepareReview, type EnginePorts } from '../../apps/worker/src/review-run.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/index.ts';
import { startLocalServer } from '../../packages/adapters-node/src/server.ts';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';

const secretsOf = (values: Record<string, string>): SecretStore => ({ get: async (name) => values[name] ?? null });

const configWith = (models: RepoConfigInput['models']): RepoConfig => RepoConfig.parse({ ...sampleConfig(), models });

/** The ports `engineDeps` reads while building a review's dependencies; nothing here runs a review. */
function ports(over: Partial<EnginePorts>): EnginePorts {
  const unused = new Proxy({}, { get: () => () => Promise.reject(new Error('not used in this test')) });
  return {
    store: unused as never,
    blobs: unused as never,
    secrets: secretsOf({}),
    github: null,
    browser: unused as never,
    performance: null,
    coordinator: unused as never,
    ledger: unused as never,
    clock: { now: () => Date.parse('2026-12-04T00:00:00Z') },
    logger: createLogger({ sink: () => {} }),
    fetch: () => Promise.reject(new Error('no network in this test')),
    installationId: 'inst-1',
    secretValues: [],
    settings: {},
    dashboardUrl: null,
    ...over,
  };
}

/* ------------------------------------------------------------------ MODEL-004 */

const KEYS = {
  ACME_VISUAL_KEY: 'visual-key-value-0123456789',
  ACME_VISUAL_FALLBACK: 'visual-fallback-value-0123456789',
  ACME_REASONING_KEY: 'reasoning-key-value-0123456789',
  ACME_REASONING_FALLBACK: 'reasoning-fallback-value-0123456789',
  ACME_LINKER_KEY: 'linker-key-value-0123456789',
  ACME_LINKER_FALLBACK: 'linker-fallback-value-0123456789',
  ACME_JUDGE_KEY: 'judge-key-value-0123456789',
  MODEL_API_KEY: 'default-named-value-0123456789',
};

const ref = (model: string, apiKeySecret?: string) => ({ provider: 'openai-compatible' as const, model, endpoint: 'https://models.example.com/v1', ...(apiKeySecret ? { apiKeySecret } : {}) });

/** Every reference names a key: each role and its fallback a custom one, the judge its own, the linker's fallback the default. */
const everyRole = configWith({
  visual: { ...ref('vision-model', 'ACME_VISUAL_KEY'), fallback: ref('vision-fallback', 'ACME_VISUAL_FALLBACK') },
  reasoning: { ...ref('reasoning-model', 'ACME_REASONING_KEY'), fallback: ref('reasoning-fallback', 'ACME_REASONING_FALLBACK') },
  linker: { ...ref('linker-model', 'ACME_LINKER_KEY'), fallback: ref('linker-fallback') },
  judge: ref('judge-model', 'ACME_JUDGE_KEY'),
});

describe('model keys on the deployment', () => {
  it('[MODEL-004] the values of every model key a configuration names, custom names included, are read for redaction', async () => {
    const values = await modelKeyValues(everyRole.models, secretsOf(KEYS));
    // The linker's fallback has no name of its own: its provider's default, MODEL_API_KEY.
    const expected = Object.values(KEYS).filter((v) => v !== KEYS.ACME_LINKER_FALLBACK);
    expect(values.sort()).toEqual(expected.sort());
  });

  it('[MODEL-004] a review on the deployment redacts custom-named model keys from model I/O records, logs and stored records', async () => {
    // A logger and a store built before the review, from an environment whose known secrets do not include these names.
    const { sink, events } = memorySink();
    const logger = createLogger({ sink, redact: liveRedaction([]) });
    const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock: { now: () => Date.parse('2026-12-04T00:00:00Z') }, secretValues: () => withStoredSecretValues([]) });
    await store.migrate();

    const deps = await engineDeps(ports({ secrets: secretsOf(KEYS), logger, models: { visual: null, reasoning: null } }), everyRole);

    const keys = Object.values(KEYS).filter((v) => v !== KEYS.ACME_LINKER_FALLBACK);
    for (const key of keys) expect(deps.secretValues).toContain(key);

    // Model I/O records and evidence are written through a redactor built from these values (pipeline.ts storeJson).
    const record = { task: 'classify', request: { system: 'x', echo: KEYS.ACME_REASONING_KEY }, response: { text: 'leaked ' + KEYS.ACME_JUDGE_KEY } };
    const stored = JSON.stringify(createRedactor(deps.secretValues).redactValue(record));
    for (const key of keys) expect(stored).not.toContain(key);

    // An error that carries a key, logged after the review read it.
    logger.error('model_not_available', { error: 'provider said ' + KEYS.ACME_VISUAL_FALLBACK + ' is wrong', detail: KEYS.ACME_LINKER_KEY });
    expect(JSON.stringify(events)).not.toContain(KEYS.ACME_VISUAL_FALLBACK);
    expect(JSON.stringify(events)).not.toContain(KEYS.ACME_LINKER_KEY);

    // A store refuses an audit record that carries one.
    await expect(
      store.appendAudit({ actor: { type: 'system', id: 'review' }, action: 'config_changed', target: {}, outcome: 'success', reason: 'leaked ' + KEYS.ACME_REASONING_FALLBACK }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  /* ---------------------------------------------------------------- DASH-014 */

  /** A Workers AI binding and a REST endpoint that record which one was called. */
  function routes() {
    const calls: string[] = [];
    const ai = {
      run: async (model: string) => {
        calls.push('binding ' + model);
        return { response: '{"ok": true}', usage: { prompt_tokens: 3, completion_tokens: 4 } };
      },
    };
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push('rest ' + new URL(url).host);
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok": true}' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { calls, ai, fetcher };
  }

  const ask = (p: ModelProvider) => p.complete({ system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], json: true, maxOutputTokens: 64, temperature: 0 });
  const MODEL = '@cf/google/gemma-4-26b-a4b-it';
  const workersAi = { provider: 'workers-ai' as const, model: MODEL };
  const ledger = { idFromName: (n: string) => n, get: () => ({ reserve: async () => ({ ok: true }), settle: async () => undefined }) };

  it('[DASH-014] the model test and a review resolve a Workers AI model the same way: REST with CLOUDFLARE_API_TOKEN set', async () => {
    const r = routes();
    const env = { LEDGER: ledger, AI: r.ai, CLOUDFLARE_API_TOKEN: 'cf-token-value-0123456789' };
    const settings = { CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' };
    await ask(await modelCallsOf(env, settings, r.fetcher).provider(workersAi, undefined));
    const deps = await engineDeps(ports({ secrets: secretsOf({ CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN }), settings, fetch: r.fetcher, ai: r.ai }), configWith({ reasoning: workersAi }));
    await ask(deps.models.reasoning!);
    expect(r.calls).toEqual(['rest api.cloudflare.com', 'rest api.cloudflare.com']);
  });

  it('[DASH-014] the model test and a review resolve a Workers AI model the same way: the binding without a token', async () => {
    const r = routes();
    const settings = { CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' };
    await ask(await modelCallsOf({ LEDGER: ledger, AI: r.ai }, settings, r.fetcher).provider(workersAi, undefined));
    const deps = await engineDeps(ports({ settings, fetch: r.fetcher, ai: r.ai }), configWith({ reasoning: workersAi }));
    await ask(deps.models.reasoning!);
    expect(r.calls).toEqual(['binding ' + MODEL, 'binding ' + MODEL]);
  });

  it('[DASH-014] a key MODEL-019 refuses is never turned into a binding call, in the test or in a review', async () => {
    const r = routes();
    const refused = { ...workersAi, apiKeySecret: 'SESSION_SECRET' };
    await expect(deploymentModelProvider(refused, { secrets: secretsOf({}), fetch: r.fetcher, ai: r.ai })).rejects.toBeInstanceOf(YomoraiError);
    await expect(modelCallsOf({ LEDGER: ledger, AI: r.ai }, {}, r.fetcher).provider(refused, undefined)).rejects.toMatchObject({ code: 'invalid_config' });
    // A review leaves the role without a model (deterministic analysis only) rather than calling the binding.
    const deps = await engineDeps(ports({ fetch: r.fetcher, ai: r.ai }), { ...configWith({}), models: { ...configWith({}).models, reasoning: refused } });
    expect(deps.models.reasoning).toBeNull();
    expect(r.calls).toEqual([]);
  });

  /* ------------------------------------------------------ MODEL-014, MODEL-015 */

  const highEffort = configWith({ profiles: { classify: { effort: 'high' } } });

  it('[MODEL-015] a profile the plan’s default model does not document is an issue on that plan, and not without one', () => {
    // The Free plan's reasoning model, qwen3.8-27b, documents low, medium and xhigh; the Paid plan's glm-5.3 documents high.
    expect(planProfileIssues(highEffort.models, 'free')).toEqual([
      {
        path: 'models.profiles.classify.effort',
        message: 'model "@cf/qwen/qwen3.8-27b" documents no reasoning effort "high" (accepted: low, medium, xhigh) (the free plan’s default model for this call site)',
      },
    ]);
    expect(planProfileIssues(highEffort.models, 'paid')).toEqual([]);
    expect(planProfileIssues(highEffort.models, null)).toEqual([]);
    // top_k for the vision default is accepted; json_schema for every default too.
    expect(planProfileIssues(configWith({ profiles: { visual: { topK: 20, structuredOutput: 'json_schema' } } }).models, 'free')).toEqual([]);
    // A profile for a model the configuration names is checked by validation already and not repeated here.
    const own = { ...highEffort.models, reasoning: { provider: 'workers-ai' as const, model: '@cf/zai-org/glm-5.3' } };
    expect(planProfileIssues(own, 'free')).toEqual([]);
  });

  it('[MODEL-015] on a deployment with the Free plan, validating and saving such a configuration is refused at the field', async () => {
    const engine = await createLocalEngine({
      repository: 'acme/shop',
      configVersion: 't',
      config: RepoConfig.parse(sampleConfig()),
      browser: { name: 'none', execute: async () => Promise.reject(new Error('no browser')), close: async () => {} },
    });
    const call = (server: { url: string; token: string }, method: string, path: string, body: unknown) =>
      fetch(server.url + path, { method, headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const free = await startLocalServer({ engine, port: 0, plan: 'free' });
    try {
      const saved = await call(free, 'PUT', '/api/repos/acme/shop/config', { config: highEffort });
      expect(saved.status).toBe(422);
      const body = (await saved.json()) as { details: { issues: { path: string; message: string }[] } };
      expect(body.details.issues).toEqual([{ path: 'models.profiles.classify.effort', message: expect.stringMatching(/documents no reasoning effort "high".*free plan/) }]);
      const validated = (await (await call(free, 'POST', '/api/repos/acme/shop/config/validate', { config: highEffort })).json()) as { ok: boolean; issues?: unknown[] };
      expect(validated).toMatchObject({ ok: false, issues: [{ path: 'models.profiles.classify.effort' }] });
    } finally {
      await free.close();
    }
    // The same file is accepted on the Paid plan, whose glm-5.3 documents `high`, and without a plan.
    for (const plan of ['paid', undefined] as const) {
      const server = await startLocalServer({ engine, port: 0, ...(plan ? { plan } : {}) });
      try {
        expect((await call(server, 'PUT', '/api/repos/acme/shop/config', { config: highEffort })).status, String(plan)).toBe(200);
      } finally {
        await server.close();
      }
    }
    await engine.close();
  });

  it('[MODEL-015] a review on a deployment with the Free plan stops before it runs, naming the profile', async () => {
    const github = {
      getRepository: async () => ({ defaultBranch: 'main', isOrgRepo: false }),
      getFile: async (_r: string, name: string) => (name === 'yomorai.config.json' ? JSON.stringify(highEffort) : null),
    };
    const store = { getConfig: async () => null, saveConfig: async () => undefined };
    const review = { target: { repository: 'acme/shop', prNumber: 7, headSha: 'a'.repeat(40) } };
    const prepared = await prepareReview({ github: github as never, store, inputs: null as never, logger: createLogger({ sink: () => {} }), plan: 'free' }, review as never);
    expect(prepared).toMatchObject({ ok: false, code: 'invalid_config' });
    expect(prepared.ok === false && prepared.message).toMatch(/models\.profiles\.classify\.effort: model "@cf\/qwen\/qwen3\.8-27b" documents no reasoning effort "high"/);
  });

  it('[MODEL-019] a review on a deployment whose policy refuses the configuration’s key stops before it runs, naming the field', async () => {
    const shared = configWith({ reasoning: { provider: 'openai-compatible', model: 'acme/reasoner', endpoint: 'https://models.example.com/v1' } });
    const github = {
      getRepository: async () => ({ defaultBranch: 'main', isOrgRepo: false }),
      getFile: async (_r: string, name: string) => (name === 'yomorai.config.json' ? JSON.stringify(shared) : null),
    };
    const store = { getConfig: async () => null, saveConfig: async () => undefined };
    const review = { target: { repository: 'acme/shop', prNumber: 7, headSha: 'a'.repeat(40) } };
    const ctx = { github: github as never, store, inputs: null as never, logger: createLogger({ sink: () => {} }) };
    const prepared = await prepareReview({ ...ctx, keyPolicy: { cloudflareAccountId: null, endpoints: [], keyNames: [] } }, review as never);
    expect(prepared).toMatchObject({ ok: false, code: 'invalid_config' });
    expect(prepared.ok === false && prepared.message).toMatch(/models\.reasoning\.endpoint: .*MODEL_ENDPOINTS/);
    // Listed by the operator, the same configuration passes this check (and fails later only for want of a pull request here).
    const listed = await prepareReview({ ...ctx, keyPolicy: { cloudflareAccountId: null, endpoints: ['https://models.example.com/v1'], keyNames: [] } }, review as never).catch((e: unknown) => e);
    expect(listed).not.toMatchObject({ ok: false, code: 'invalid_config' });
  });
});
