/**
 * API contract of the model settings (DASH-013) and the model test (DASH-014): `createApi` driven through
 * `app.request` with a real metadata store (SQLite in memory) and ledger, and a scripted model provider.
 * No network.
 */
import { describe, expect, it } from 'vitest';
import { MEASURED_OUTPUT_TOKENS, PLAN_DEFAULTS } from '@yomorai/ai';
import { createApi, type ApiHost, type ModelCalls } from '@yomorai/api';
import { BudgetLedger, ManualClock, SequentialIds, type ModelProvider, type ModelRequest } from '@yomorai/core';
import { ApiError, DOCUMENTED_MODELS, type DeploymentKeyPolicy, ModelSettingsResponse, ModelTestResponse, RepoConfig, YomoraiError, type Permission, type RepoConfigInput } from '@yomorai/schemas';
import { sha256Hex } from '@yomorai/security';
import type { Logger } from '@yomorai/telemetry';
import { SqlMetadataStore } from '@yomorai/storage';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { sampleConfig } from '../../packages/schemas/src/testing.ts';

const REPO = 'acme/shop';
const OTHER_REPOS = ['acme/web', 'acme/api', 'acme/docs', 'acme/blog'];
const KEY_VALUE = 'sk-live-THIS-MUST-NEVER-APPEAR-0123456789';
const USERS: Record<string, Permission> = { 'maint-mia': 'maintain', 'writer-wes': 'write', 'reader-rae': 'read' };

interface Call {
  ref: { provider: string; model: string; endpoint?: string; apiKeySecret?: string };
  request: ModelRequest;
}

/** A provider answering as told; it holds the "key" so a leak of it into a response would be visible. */
function scripted(calls: Call[], behaviour: (model: string) => 'ok' | 'unavailable' | 'no_key' | 'refused'): ModelCalls['provider'] {
  return async (ref) => {
    if (behaviour(ref.model) === 'no_key') throw new YomoraiError('invalid_config', 'Secret MODEL_API_KEY is not set (value ' + KEY_VALUE + ')');
    const provider: ModelProvider = {
      provider: ref.provider,
      model: ref.model,
      probe: async () => ({ reachable: true, modelFound: true, imageInput: true, jsonOutput: true, detail: '' }),
      complete: async (request) => {
        calls.push({ ref, request });
        const b = behaviour(ref.model);
        if (b === 'unavailable') throw new YomoraiError('model_unavailable', 'HTTP 401 from provider: invalid key ' + KEY_VALUE);
        if (b === 'refused') return { text: '', model: ref.model, usage: { inputTokens: 30, outputTokens: 0 }, finishReason: 'refusal' };
        return { text: '{"ok": true}', model: ref.model, usage: { inputTokens: 40, outputTokens: 6 }, finishReason: 'stop' };
      },
    };
    return provider;
  };
}

async function world(
  opts: {
    plan?: 'free' | 'paid' | null;
    config?: Partial<RepoConfigInput>;
    behaviour?: (model: string) => 'ok' | 'unavailable' | 'no_key' | 'refused';
    tests?: boolean;
    calls?: Partial<ModelCalls>;
    policy?: DeploymentKeyPolicy;
  } = {},
) {
  const clock = new ManualClock();
  const driver = nodeSqliteDriver(':memory:');
  const store = new SqlMetadataStore(driver, { clock });
  await store.migrate();
  const cfg = RepoConfig.parse(sampleConfig({ budgets: { perReviewUsd: 1, perRepositoryMonthlyUsd: 10, perInstallationMonthlyUsd: 100 }, ...opts.config }));
  await store.saveConfig(REPO, 'cfg-1', cfg, 'maint-mia');
  const ledger = new BudgetLedger();
  const calls: Call[] = [];
  const logs: string[] = [];
  const log = (level: string) => (event: string, fields?: Record<string, unknown>) => void logs.push(level + ' ' + event + ' ' + JSON.stringify(fields ?? {}));
  const logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error'), child: () => logger } as unknown as Logger;
  const host = {
    store,
    blobs: null as never,
    clock,
    ids: new SequentialIds(),
    logger,
    authenticate: async (request: Request) => {
      const login = request.headers.get('x-test-user');
      return login ? { login, avatarUrl: null, via: 'session' as const } : null;
    },
    // Any `maint-*` login maintains every repository, so limits across people and repositories can be tried.
    permissionFor: async (identity: { login: string }) => USERS[identity.login] ?? (identity.login.startsWith('maint-') ? 'maintain' : 'none'),
    repositories: async () => [REPO, ...OTHER_REPOS],
    coordinator: () => ({ minApproverPermission: async () => 'maintain' as Permission }) as never,
    installationId: async () => '42',
    loadConfig: (repository: string) => store.getConfig(repository),
    modelPlan: () => opts.plan ?? null,
    modelKeyPolicy: () => opts.policy ?? null,
    saveConfig: async (name: string, loaded: { version: string; config: RepoConfig }, author: string, audit: never) =>
      void (await store.saveConfig(name, loaded.version, loaded.config, author, audit)),
    ...(opts.tests === false
      ? {}
      : {
          modelCalls: {
            provider: scripted(calls, opts.behaviour ?? (() => 'ok')),
            reserve: async (_installation, input) => ledger.reserve(input),
            settle: async (_installation, opId, usd) => void ledger.settle(opId, usd),
            ...opts.calls,
          } satisfies ModelCalls,
        }),
  } as unknown as ApiHost;
  const app = createApi(host);
  const call = (user: string | null, method: string, path: string, body?: unknown) =>
    app.request('http://yomorai.test' + path, {
      method,
      headers: { ...(user ? { 'x-test-user': user } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, store, ledger, clock, calls, logs, call };
}

const settings = async (res: Response) => {
  expect(res.status).toBe(200);
  return ModelSettingsResponse.parse(await res.json());
};
const tested = async (res: Response) => {
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(KEY_VALUE);
  return ModelTestResponse.parse(JSON.parse(text));
};
const MODELS = '/api/repos/acme/shop/models';
const TEST = MODELS + '/test';
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const testOf = (model: string, role: 'reasoning' | 'visual' | 'linker' | 'judge' = 'reasoning', extra: Record<string, unknown> = {}) => ({ role, model: { provider: 'workers-ai', model }, ...extra });

describe('API contract: models in effect (DASH-013)', () => {
  it('[DASH-013] a plan deployment with no models configured answers the plan defaults for every role', async () => {
    const w = await world({ plan: 'paid' });
    const r = await settings(await w.call('maint-mia', 'GET', MODELS));
    expect(r.plan).toBe('paid');
    expect(r.planDefaultsApply).toBe(true);
    const byRole = Object.fromEntries(r.roles.map((x) => [x.role, x]));
    for (const role of ['reasoning', 'visual', 'linker', 'judge'] as const) {
      expect(byRole[role]!.source).toBe('plan_default');
      expect(byRole[role]!.model?.model).toBe(PLAN_DEFAULTS.paid[role].model);
    }
    // The measured per-call limits apply: no role-wide limit overrides them.
    const visual = byRole.visual!.profiles.find((p) => p.callSite === 'visual')!;
    expect(visual.maxOutputTokens).toBe(MEASURED_OUTPUT_TOKENS.visual.limit);
    expect(byRole.reasoning!.profiles.map((p) => p.callSite)).toEqual(expect.arrayContaining(['intent', 'classify', 'repair']));
    expect(byRole.reasoning!.price).not.toBeNull();
  });

  it('[DASH-013] the catalogue lists every documented model with its efforts, modes and price', async () => {
    const w = await world({ plan: 'free' });
    const r = await settings(await w.call('reader-rae', 'GET', MODELS));
    for (const d of Object.values(DOCUMENTED_MODELS)) {
      const entry = r.catalogue.find((m) => m.id === d.id)!;
      expect(entry, d.id).toBeDefined();
      expect(entry.provider).toBe('workers-ai');
      expect(entry.efforts).toEqual(d.reasoning?.values ?? ['none']);
      expect(entry.imageInput).toBe(d.imageInput);
      expect(entry.unverified).toBe(d.unverified === true);
    }
    expect(r.catalogue.find((m) => m.id === GEMMA)!.price).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.3, source: 'price_table' });
    expect(r.catalogue.find((m) => m.id === 'deepseek-flash')!.provider).toBe('deepseek');
    expect(r.profileFields).toEqual(expect.arrayContaining(['effort', 'maxOutputTokens', 'temperature', 'timeoutMs', 'retries', 'structuredOutput']));
    expect(r.callSites).toContainEqual({ callSite: 'intent_link', role: 'linker' });
  });

  it('[DASH-013] configured roles are marked configured; without a plan the linker is derived and other roles are none', async () => {
    const w = await world({
      config: {
        models: { reasoning: { provider: 'openai-compatible', model: 'acme/custom-1', endpoint: 'https://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' } } as never,
      },
    });
    const r = await settings(await w.call('maint-mia', 'GET', MODELS));
    const byRole = Object.fromEntries(r.roles.map((x) => [x.role, x]));
    expect(byRole.reasoning!.source).toBe('configured');
    expect(byRole.reasoning!.model).toEqual({ provider: 'openai-compatible', model: 'acme/custom-1', endpoint: 'https://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' });
    // Not in the price table: a review would refuse it (unpriced_operation).
    expect(byRole.reasoning!.price).toBeNull();
    expect(byRole.linker!.source).toBe('derived');
    expect(byRole.visual!.source).toBe('none');
    expect(byRole.visual!.profiles).toEqual([]);
    expect(r.planDefaultsApply).toBe(false);
  });

  it('[DASH-013] prices in budgets.prices are shown as the configuration’s', async () => {
    const w = await world({
      config: {
        models: { reasoning: { provider: 'openai-compatible', model: 'acme/custom-1', endpoint: 'https://models.example.com/v1' } } as never,
        budgets: {
          prices: { date: '2026-12-01', browserHourUsd: 0.09, perfRunnerHourUsd: 0.25, storageGbMonthUsd: 0.015, models: { 'acme/custom-1': { inputPerMTok: 0.5, outputPerMTok: 1.5 } } },
        } as never,
      },
    });
    const r = await settings(await w.call('maint-mia', 'GET', MODELS));
    expect(r.roles.find((x) => x.role === 'reasoning')!.price).toEqual({ inputPerMTok: 0.5, outputPerMTok: 1.5, source: 'configuration' });
  });

  it('[DASH-013] a caller who cannot read the repository is not told it exists', async () => {
    const w = await world();
    expect((await w.call('stranger', 'GET', MODELS)).status).toBe(404);
    expect((await w.call(null, 'GET', MODELS)).status).toBe(401);
  });
});

describe('API contract: model test (DASH-014)', () => {
  it('[DASH-014] a model that answers: ok with its latency, reserved and recorded in the spend ledger', async () => {
    const w = await world({ plan: 'paid' });
    const r = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    expect(r).toMatchObject({ ok: true, errorCode: null, validJson: true, imageSent: false, provider: 'workers-ai', model: GEMMA, tokens: { input: 40, output: 6 } });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(r.costMicros).toBeGreaterThan(0);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.request.maxOutputTokens).toBeLessThanOrEqual(512);
    const entries = await w.store.listSpend({ repository: REPO });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ stage: 'model_test', category: 'model', purpose: 'reasoning', model: GEMMA, status: 'ok', costMicros: r.costMicros, reviewId: null });
    // Settled with exactly the entry's cost; nothing left reserved.
    const month = new Date(w.clock.now()).toISOString().slice(0, 7);
    expect(w.ledger.usage('repo:' + REPO + ':' + month)).toMatchObject({ committedUsd: r.costMicros / 1_000_000, reservedUsd: 0 });
    expect(w.ledger.openReservations()).toEqual([]);
  });

  it('[DASH-014] the visual role sends a one-pixel image', async () => {
    const w = await world();
    const r = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA, 'visual')));
    expect(r.imageSent).toBe(true);
    const images = w.calls[0]!.request.messages.flatMap((m) => m.content).filter((c) => c.type === 'image');
    expect(images).toHaveLength(1);
  });

  it('[DASH-014] failures answer a stable code and a fixed message, never the provider text or a key', async () => {
    const w = await world({ behaviour: (m) => (m === GEMMA ? 'unavailable' : m === '@cf/qwen/qwen3.8-27b' ? 'no_key' : 'refused') });
    const down = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    expect(down).toMatchObject({ ok: false, errorCode: 'model_unavailable' });
    expect(down.message).not.toMatch(/HTTP 401|invalid key/);
    // The failed attempt is still recorded (BUDGET-006), at what it used.
    expect((await w.store.listSpend({ repository: REPO }))[0]).toMatchObject({ status: 'error', stage: 'model_test' });
    const noKey = await tested(await w.call('maint-mia', 'POST', TEST, testOf('@cf/qwen/qwen3.8-27b')));
    expect(noKey).toMatchObject({ ok: false, errorCode: 'invalid_config', latencyMs: null });
    const refused = await tested(await w.call('maint-mia', 'POST', TEST, testOf('@cf/zai-org/glm-5.3')));
    expect(refused).toMatchObject({ ok: false, errorCode: 'model_refused' });
    expect(w.logs.join('\n')).not.toContain(KEY_VALUE);
  });

  it('[DASH-014] an unpriced model is not called; a price given for the test lets it run', async () => {
    const w = await world();
    const custom = { role: 'reasoning', model: { provider: 'openai-compatible', model: 'acme/custom-1', endpoint: 'https://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' } };
    const refused = await tested(await w.call('maint-mia', 'POST', TEST, custom));
    expect(refused).toMatchObject({ ok: false, errorCode: 'unpriced_operation' });
    expect(w.calls).toHaveLength(0);
    expect(await w.store.listSpend({ repository: REPO })).toEqual([]);
    const priced = await tested(await w.call('maint-mia', 'POST', TEST, { ...custom, price: { inputPerMTok: 1, outputPerMTok: 2 } }));
    expect(priced.ok).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  it('[DASH-014] a test the budget cannot cover is not made', async () => {
    const w = await world({ config: { budgets: { perReviewUsd: 0.000001 } as never } });
    const r = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    expect(r).toMatchObject({ ok: false, errorCode: 'budget_exhausted' });
    expect(w.calls).toHaveLength(0);
  });

  it('[DASH-014] only maintainers may test; API tokens and writers are refused', async () => {
    const w = await world();
    expect((await w.call('writer-wes', 'POST', TEST, testOf(GEMMA))).status).toBe(403);
    expect((await w.call('reader-rae', 'POST', TEST, testOf(GEMMA))).status).toBe(403);
    const secret = 'yom_' + 'a'.repeat(40);
    await w.store.putApiToken({
      id: 'tok-1',
      repository: REPO,
      name: 'ci',
      tokenHash: await sha256Hex(secret),
      scopes: ['read', 'review', 'approve'],
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: null,
      revokedAt: null,
    });
    const token = await w.app.request('http://yomorai.test' + TEST, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify(testOf(GEMMA)),
    });
    expect(token.status).toBe(403);
    expect(w.calls).toHaveLength(0);
  });

  it('[DASH-014] at most six tests a minute per repository', async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) expect((await w.call('maint-mia', 'POST', TEST, testOf(GEMMA))).status).toBe(200);
    const limited = await w.call('maint-mia', 'POST', TEST, testOf(GEMMA));
    expect(limited.status).toBe(429);
    expect((await ApiError.parseAsync(await limited.json())).code).toBe('rate_limited');
    expect(w.calls).toHaveLength(6);
    w.clock.advance(60_000);
    expect((await w.call('maint-mia', 'POST', TEST, testOf(GEMMA))).status).toBe(200);
  });

  it('[DASH-014] a deployment secret is never sent to a model provider', async () => {
    const w = await world();
    const refuse = async (model: Record<string, unknown>) => {
      const res = await w.call('maint-mia', 'POST', TEST, { role: 'reasoning', model });
      expect(res.status).toBe(422);
    };
    await refuse({ provider: 'openai-compatible', model: 'x', endpoint: 'https://evil.example/v1', apiKeySecret: 'GITHUB_APP_PRIVATE_KEY' });
    await refuse({ provider: 'openai-compatible', model: 'x', endpoint: 'https://evil.example/v1', apiKeySecret: 'SESSION_SECRET' });
    await refuse({ provider: 'workers-ai', model: GEMMA, endpoint: 'https://evil.example/v1' });
    await refuse({ provider: 'openai-compatible', model: 'x', endpoint: 'http://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' });
    await refuse({ provider: 'openai-compatible', model: 'x' });
    expect(w.calls).toHaveLength(0);
  });

  it('[DASH-014] a deployment that cannot call models says so', async () => {
    const w = await world({ tests: false });
    expect((await settings(await w.call('maint-mia', 'GET', MODELS))).testAvailable).toBe(false);
    expect((await w.call('maint-mia', 'POST', TEST, testOf(GEMMA))).status).toBe(503);
  });
  /* ------------------------------------------- critique fixes: SSRF, price, limits, settlement */

  const custom = (endpoint: string) => ({
    role: 'reasoning',
    model: { provider: 'openai-compatible', model: 'acme/custom-1', endpoint, apiKeySecret: 'ACME_API_KEY' },
    price: { inputPerMTok: 1, outputPerMTok: 2 },
  });

  it('[DASH-014] a test never calls an endpoint on a private, loopback, link-local or unique-local address', async () => {
    const w = await world({ calls: { resolveHost: async (name) => (name === 'models.corp.example' ? ['10.1.2.3'] : name === 'v6.corp.example' ? ['2001:db8::1', 'fd12::7'] : ['93.184.215.14']) } });
    for (const endpoint of [
      'https://127.0.0.1/v1',
      'https://10.0.0.5/v1',
      'https://172.20.1.1/v1',
      'https://192.168.1.10/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/v1',
      'https://0.0.0.0/v1',
      'https://[::1]/v1',
      'https://[fd00::1]/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:10.0.0.1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://localhost/v1',
      'https://metadata.internal/v1',
      'https://models.corp.example/v1',
      'https://v6.corp.example/v1',
      'https://2130706433/v1',
      'https://0x7f.1/v1',
    ]) {
      const res = await w.call('maint-mia', 'POST', TEST, custom(endpoint));
      expect(res.status, endpoint).toBe(422);
      const body = (await res.json()) as { details: { issues: { path: string; message: string }[] } };
      expect(body.details.issues[0], endpoint).toMatchObject({ path: 'model.endpoint', message: expect.stringMatching(/private, loopback or link-local/) });
      w.clock.advance(10_000);
    }
    expect(w.calls).toHaveLength(0);
    // A public address is called.
    expect((await tested(await w.call('maint-mia', 'POST', TEST, custom('https://models.example.com/v1')))).ok).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  it('[DASH-014] a local run that allows private endpoints may test a model served on this machine', async () => {
    const w = await world({ calls: { privateEndpoints: true } });
    expect((await tested(await w.call('maint-mia', 'POST', TEST, custom('http://127.0.0.1:11434/v1')))).ok).toBe(true);
  });

  it('[DASH-014] a price sent with the test never lowers the price of a model the table prices', async () => {
    const w = await world();
    const listed = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    const cheaper = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA, 'reasoning', { price: { inputPerMTok: 0, outputPerMTok: 0 } })));
    expect(listed.costMicros).toBeGreaterThan(0);
    expect(cheaper.costMicros).toBe(listed.costMicros);
    const entries = await w.store.listSpend({ repository: REPO });
    expect(entries.map((e) => e.costMicros)).toEqual([listed.costMicros, listed.costMicros]);
    for (const e of entries) expect(e.priceTableVersion).not.toContain('test-request');
    // An unpriced model takes the price of the request, and its ledger entry says so.
    const filled = await tested(await w.call('maint-mia', 'POST', TEST, custom('https://models.example.com/v1')));
    expect(filled.ok).toBe(true);
    const last = (await w.store.listSpend({ repository: REPO })).find((e) => e.model === 'acme/custom-1')!;
    expect(last.priceTableVersion).toMatch(/\+test-request-price$/);
  });

  it('[DASH-014] tests are limited per person and per installation, across repositories', async () => {
    const w = await world();
    const ok = async (user: string, repo: string) => expect((await w.call(user, 'POST', '/api/repos/' + repo + '/models/test', testOf(GEMMA))).status, user + ' ' + repo).toBe(200);
    // One person: 6 in one repository and 4 in another reach the limit of 10 a minute.
    for (let i = 0; i < 6; i++) await ok('maint-mia', REPO);
    for (let i = 0; i < 4; i++) await ok('maint-mia', OTHER_REPOS[0]!);
    const person = await w.call('maint-mia', 'POST', '/api/repos/' + OTHER_REPOS[1] + '/models/test', testOf(GEMMA));
    expect(person.status).toBe(429);
    expect(await ApiError.parseAsync(await person.json())).toMatchObject({ code: 'rate_limited', message: expect.stringMatching(/per person/) });
    // The installation: 20 a minute, whoever asks and in whichever repository.
    for (const [user, repo] of [
      ['maint-ana', OTHER_REPOS[1]!],
      ['maint-ben', OTHER_REPOS[2]!],
    ] as const)
      for (let i = 0; i < 5; i++) await ok(user, repo);
    const installation = await w.call('maint-cy', 'POST', '/api/repos/' + OTHER_REPOS[3] + '/models/test', testOf(GEMMA));
    expect(installation.status).toBe(429);
    expect(await ApiError.parseAsync(await installation.json())).toMatchObject({ code: 'rate_limited', message: expect.stringMatching(/per installation/) });
    expect(w.calls).toHaveLength(20);
    w.clock.advance(60_000);
    await ok('maint-cy', OTHER_REPOS[3]!);
  });

  it('[DASH-014] a settlement that fails releases the reservation', async () => {
    // The ledger refuses the first settlement; the test settles again at the cost of the entry it wrote.
    let failures = 1;
    const ledgerOf = { ledger: null as unknown as { settle(op: string, usd: number): unknown } };
    const w = await world({
      calls: {
        settle: async (_installation, opId, usd) => {
          if (failures-- > 0) throw new Error('ledger unavailable');
          ledgerOf.ledger.settle(opId, usd);
        },
      },
    });
    ledgerOf.ledger = w.ledger;
    const r = await tested(await w.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    expect(r).toMatchObject({ ok: false, errorCode: 'internal' });
    expect(w.ledger.openReservations()).toEqual([]);
    const [entry] = await w.store.listSpend({ repository: REPO });
    const month = new Date(w.clock.now()).toISOString().slice(0, 7);
    expect(w.ledger.usage('repo:' + REPO + ':' + month)).toMatchObject({ committedUsd: entry!.costMicros / 1_000_000, reservedUsd: 0 });

    // The entry cannot be written: the reservation is released at 0.
    const v = await world();
    v.store.appendSpend = async () => Promise.reject(new Error('disk full'));
    const failed = await tested(await v.call('maint-mia', 'POST', TEST, testOf(GEMMA)));
    expect(failed).toMatchObject({ ok: false, errorCode: 'internal' });
    expect(v.ledger.openReservations()).toEqual([]);
    expect(v.ledger.usage('repo:' + REPO + ':' + month)).toMatchObject({ committedUsd: 0, reservedUsd: 0 });
  });

  it('[MODEL-019] the test applies the deployment’s own key policy and says how to allow an endpoint', async () => {
    const w = await world({ calls: { refusal: (ref) => (ref.endpoint?.includes('unlisted') ? { field: 'endpoint', message: 'add it to the deployment variable MODEL_ENDPOINTS' } : null) } });
    const res = await w.call('maint-mia', 'POST', TEST, custom('https://unlisted.example.com/v1'));
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain('MODEL_ENDPOINTS');
    expect(w.calls).toHaveLength(0);
  });
});

describe('API contract: the deployment’s model key policy on validate and save (MODEL-019)', () => {
  const CONFIG = '/api/repos/acme/shop/config';
  const withModel = (reasoning: Record<string, unknown>) => ({ config: sampleConfig({ models: { reasoning } } as Partial<RepoConfigInput>) });
  const openRouter = { provider: 'openai-compatible', model: 'acme/reasoner', endpoint: 'https://openrouter.example.com/api/v1', apiKeySecret: 'OPENROUTER_API_KEY' };
  const issuesOf = async (res: Response) => ((await res.json()) as { details: { issues: { path: string; message: string }[] } }).details.issues;

  it('[MODEL-019] saving a configuration whose key or endpoint the deployment does not allow is refused at the field', async () => {
    const w = await world({ policy: { cloudflareAccountId: 'acct0123', endpoints: [], keyNames: [] } });
    const name = await w.call('maint-mia', 'PUT', CONFIG, withModel(openRouter));
    expect(name.status).toBe(422);
    expect(await issuesOf(name)).toEqual([{ path: 'models.reasoning.apiKeySecret', message: expect.stringMatching(/not a model key of this deployment.*MODEL_KEY_NAMES/) }]);

    const v = await world({ policy: { cloudflareAccountId: 'acct0123', endpoints: [], keyNames: ['OPENROUTER_API_KEY'] } });
    const endpoint = await v.call('maint-mia', 'PUT', CONFIG, withModel(openRouter));
    expect(endpoint.status).toBe(422);
    expect(await issuesOf(endpoint)).toEqual([{ path: 'models.reasoning.endpoint', message: expect.stringMatching(/add it to the deployment variable MODEL_ENDPOINTS/) }]);
    const gateway = await v.call('maint-mia', 'PUT', CONFIG, withModel({ provider: 'workers-ai', model: GEMMA, endpoint: 'https://gateway.ai.cloudflare.com/v1/other/gw/workers-ai/v1' }));
    expect(gateway.status).toBe(422);
    expect((await issuesOf(gateway))[0]).toMatchObject({ path: 'models.reasoning.endpoint', message: expect.stringMatching(/own Cloudflare account/) });
    const validated = (await (await v.call('maint-mia', 'POST', CONFIG + '/validate', withModel(openRouter))).json()) as { ok: boolean; issues?: { path: string }[] };
    expect(validated).toMatchObject({ ok: false, issues: [{ path: 'models.reasoning.endpoint' }] });
    // Nothing was saved.
    expect((await v.store.getConfig(REPO))?.config.models.reasoning).toBeUndefined();
  });

  it('[MODEL-019] a configuration the deployment allows is saved, and a local run without a policy keeps its own rule', async () => {
    const w = await world({ policy: { cloudflareAccountId: 'acct0123', endpoints: ['https://openrouter.example.com/api/v1'], keyNames: ['OPENROUTER_API_KEY'] } });
    expect((await w.call('maint-mia', 'PUT', CONFIG, withModel(openRouter))).status).toBe(200);
    expect((await w.store.getConfig(REPO))?.config.models.reasoning).toMatchObject({ endpoint: openRouter.endpoint, apiKeySecret: 'OPENROUTER_API_KEY' });
    expect((await w.call('maint-mia', 'PUT', CONFIG, withModel({ provider: 'workers-ai', model: GEMMA }))).status).toBe(200);
    expect((await w.call('maint-mia', 'PUT', CONFIG, withModel({ provider: 'deepseek', model: 'deepseek-flash' }))).status).toBe(200);
    const local = await world();
    expect((await local.call('maint-mia', 'PUT', CONFIG, withModel(openRouter))).status).toBe(200);
  });
});
