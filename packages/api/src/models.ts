import { estimateInputTokens, resolveProfile, roleFor, withPlanDefaults, type AccountPlan } from '@yomorai/ai';
import {
  modelCallEstimateMicros,
  modelCallMicros,
  modelPrice,
  PRICE_TABLE,
  priceBook,
  scopesFor,
  settleOperation,
  type ModelProvider,
  type ModelRequest,
  type MetadataStore,
  type PriceBook,
  type ScopeLimit,
} from '@yomorai/core';
import {
  CallProfileConfig,
  CallSite,
  DOCUMENTED_MODELS,
  effortsFor,
  MODEL_SETTING_ROLES,
  modelFamily,
  structuredModesFor,
  YomoraiError,
  type CatalogueModel,
  type DocumentedModel,
  type EffectiveModelRole,
  type ModelPriceView,
  type ModelRefView,
  type ModelSettingsResponse,
  type ModelTestRequest,
  type ModelTestResponse,
  type PriceTable,
  type RepoConfig,
  type SpendEntryInput,
} from '@yomorai/schemas';

/**
 * DASH-013: the models a repository's reviews would use, and the documented models to choose from.
 * DASH-014: one tiny priced, reserved and recorded call to a chosen model with the deployment's own keys.
 */

/** Facts a catalogue entry may carry beyond `DocumentedModel`; read only where present. */
type DocumentedExtras = {
  sampling?: { temperature?: number; topP?: number; topK?: number; source?: string };
  price?: { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number };
  samplingParameters?: readonly ('temperature' | 'top_p' | 'top_k')[];
};

const usd = (micros: number): number => micros / 1_000_000;

/** The provider a model id is reached through when it is chosen from the catalogue. */
function providerOf(id: string): ModelRefView['provider'] {
  if (id.startsWith('@cf/')) return 'workers-ai';
  return /deepseek/i.test(id) ? 'deepseek' : 'openai-compatible';
}

/** The price a review would charge for the model; null when it would be refused (`unpriced_operation`, BUDGET-007). */
function bookPrice(book: PriceBook, prices: PriceTable | undefined, provider: string, model: string): ModelPriceView | null {
  const p = modelPrice(book, provider, model);
  if (!p) return null;
  return { inputPerMTok: usd(p.inputPerMTokMicros), outputPerMTok: usd(p.outputPerMTokMicros), source: prices?.models[model] ? 'configuration' : 'price_table' };
}

const refOf = (m: { provider: ModelRefView['provider']; model: string; endpoint?: string | undefined; apiKeySecret?: string | undefined } | undefined | null): ModelRefView | null =>
  m ? { provider: m.provider, model: m.model, ...(m.endpoint ? { endpoint: m.endpoint } : {}), ...(m.apiKeySecret ? { apiKeySecret: m.apiKeySecret } : {}) } : null;

function catalogue(book: PriceBook, prices: PriceTable | undefined): CatalogueModel[] {
  const documented = Object.values(DOCUMENTED_MODELS).map((d: DocumentedModel & DocumentedExtras): CatalogueModel => {
    const provider = providerOf(d.id);
    const fromBook = bookPrice(book, prices, provider, d.id);
    const fromDocs: ModelPriceView | null = d.price ? { inputPerMTok: d.price.inputPerMTok, outputPerMTok: d.price.outputPerMTok, source: 'documentation' } : null;
    const sampling = d.sampling
      ? {
          ...(d.sampling.temperature !== undefined ? { temperature: d.sampling.temperature } : {}),
          ...(d.sampling.topP !== undefined ? { topP: d.sampling.topP } : {}),
          ...(d.sampling.topK !== undefined ? { topK: d.sampling.topK } : {}),
          ...(d.sampling.source ? { source: d.sampling.source } : {}),
        }
      : undefined;
    return {
      id: d.id,
      provider,
      family: d.family,
      contextTokens: d.contextTokens,
      imageInput: d.imageInput,
      structuredOutput: [...structuredModesFor(d.id)],
      efforts: [...effortsFor(d.id)],
      defaultEffort: d.reasoning?.default ?? null,
      ...(sampling ? { sampling } : {}),
      ...(d.samplingParameters ? { samplingParameters: [...d.samplingParameters] } : {}),
      price: fromBook ?? fromDocs,
      priced: fromBook !== null,
      paidOnly: d.paidOnly,
      unverified: d.unverified === true,
      source: d.source,
    };
  });
  // Models the price table has that are not documented here (the DeepSeek API's own): usable, with JSON mode at most.
  const priced = Object.keys(book.models)
    .filter((id) => !DOCUMENTED_MODELS[id])
    .map((id): CatalogueModel => {
      const provider = providerOf(id);
      return {
        id,
        provider,
        family: modelFamily(id),
        contextTokens: 0,
        imageInput: null,
        structuredOutput: [...structuredModesFor(id)],
        efforts: [...effortsFor(id)],
        defaultEffort: null,
        price: bookPrice(book, prices, provider, id),
        priced: true,
        paidOnly: false,
        unverified: false,
        source: book.models[id]!.source,
      };
    });
  return [...documented, ...priced];
}

/** DASH-013: the repository's models in effect per role, as a review would resolve them (MODEL-015, CLASS-020). */
export function modelSettings(config: RepoConfig | null, plan: AccountPlan | null, testAvailable: boolean): ModelSettingsResponse {
  const configured: RepoConfig['models'] = config?.models ?? { retention: 'metadata_only', maxRetries: 1, maxConcurrentCalls: 3, profiles: {}, redaction: { selectors: [], patterns: [] } };
  const prices = config?.budgets.prices;
  const book = priceBook(prices ?? null);
  const effective = withPlanDefaults(configured, plan);
  const planDefaultsApply = plan !== null && !configured.visual && !configured.reasoning;
  const roles = MODEL_SETTING_ROLES.map((role): EffectiveModelRole => {
    const own = configured[role];
    const eff = effective[role];
    const source: EffectiveModelRole['source'] = own ? 'configured' : !eff ? 'none' : role === 'linker' && plan === null ? 'derived' : 'plan_default';
    const fallback = eff && 'fallback' in eff ? (eff.fallback ?? null) : null;
    const sites = CallSite.options.filter((s) => roleFor(s) === role && (s !== 'fallback' || fallback !== null));
    const profiles = eff
      ? sites.map((site) => {
          const model = site === 'fallback' && fallback ? fallback.model : eff.model;
          const p = resolveProfile(effective, site, model, 'maxOutputTokens' in eff ? eff : null);
          return {
            callSite: p.callSite,
            effort: p.effort,
            maxOutputTokens: p.maxOutputTokens,
            temperature: p.temperature,
            structuredOutput: p.structuredOutput,
            timeoutMs: p.timeoutMs,
            retries: p.retries,
          };
        })
      : [];
    return { role, source, model: refOf(eff), fallback: refOf(fallback), price: eff ? bookPrice(book, prices, eff.provider, eff.model) : null, profiles };
  });
  return {
    plan,
    planDefaultsApply,
    roles,
    catalogue: catalogue(book, prices),
    callSites: CallSite.options.map((callSite) => ({ callSite, role: roleFor(callSite) })),
    profileFields: Object.keys(CallProfileConfig.shape),
    priceTable: {
      version: book.version,
      date: book.date,
      browserHourUsd: usd(book.browserHourMicros),
      perfRunnerHourUsd: usd(book.perfRunnerHourMicros),
      storageGbMonthUsd: usd(book.storageGbMonthMicros),
    },
    testAvailable,
  };
}

/* ------------------------------------------------------------------ model test */

/** What the API needs from a host to call a model for a test (DASH-014). */
export interface ModelCalls {
  /** A provider for the reference with this deployment's own keys. Throws `invalid_config` when the key is not set. */
  provider(ref: ModelRefView, gateway: RepoConfig['models']['gateway'] | undefined): Promise<ModelProvider>;
  /** BUDGET-002: the installation's ledger. */
  reserve(
    installationId: string,
    input: { opId: string; reviewId: string; amountUsd: number; scopes: ScopeLimit[] },
  ): Promise<{ ok: true } | { ok: false; scope: string; remainingUsd: number; requestedUsd: number }>;
  settle(installationId: string, opId: string, actualUsd: number): Promise<void>;
}

/** Secrets of the deployment itself; a test never sends them to a model provider. */
const DEPLOYMENT_SECRET = /^(GITHUB_|SESSION_|YOMORAI_|SELFTEST_|PERF_RUNNER_|LANGFUSE_|OTEL_|SENTRY_)/;
const KEY_NAME = (ref: ModelRefView): string => ref.apiKeySecret ?? (ref.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : ref.provider === 'workers-ai' ? 'CLOUDFLARE_API_TOKEN' : 'MODEL_API_KEY');

/**
 * DASH-014: refuse a test that would send a deployment secret somewhere it does not belong: a secret of the
 * deployment itself, the Cloudflare token to a host that is not Cloudflare's, or a key over plain HTTP to
 * anything but this machine. Returns the problem, or null.
 */
export function modelTestRefusal(ref: ModelRefView): string | null {
  const key = KEY_NAME(ref);
  if (DEPLOYMENT_SECRET.test(key)) return 'Secret ' + key + ' belongs to the deployment itself and is never sent to a model provider.';
  if (ref.provider === 'openai-compatible' && !ref.endpoint) return 'An openai-compatible model needs an endpoint.';
  if (!ref.endpoint) return null;
  let url: URL;
  try {
    url = new URL(ref.endpoint);
  } catch {
    return 'The endpoint is not a URL.';
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return 'The endpoint must use HTTPS.';
  if (url.username || url.password) return 'The endpoint must not carry credentials.';
  if (key === 'CLOUDFLARE_API_TOKEN' && !/(^|\.)cloudflare\.com$/.test(url.hostname)) return 'CLOUDFLARE_API_TOKEN is sent only to Cloudflare; name another secret for this endpoint.';
  return null;
}

/** A 1 × 1 red PNG. */
const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'), (c) => c.charCodeAt(0));

/** The output limit of a test call: enough for a short JSON reply after the lowest reasoning effort. */
export const MODEL_TEST_MAX_OUTPUT = 512;
const MODEL_TEST_TIMEOUT_MS = 30_000;

/** Fixed messages per error code: the provider's own error text is never passed on (DASH-014). */
const MESSAGES: Record<string, string> = {
  ok: 'The model answered.',
  invalid_config: 'The model could not be called with this deployment: a key secret is not set, or the provider needs settings it lacks.',
  unpriced_operation: 'The model has no price in the price table, so it is not called. Give its prices (budgets.prices) first.',
  budget_exhausted: 'The repository or installation budget cannot cover the test.',
  model_unavailable: 'The provider does not offer this model, or refused the key.',
  provider_unavailable: 'The provider could not be reached or did not answer in time.',
  model_refused: 'The model refused to answer.',
  model_output_truncated: 'The reply was cut off by the output limit.',
  invalid_model_output: 'The model answered, but not with the JSON asked for.',
  internal: 'The test could not be completed.',
};

export interface ModelTestDeps {
  calls: ModelCalls;
  repository: string;
  installationId: string;
  config: RepoConfig | null;
  /** Defaults for budgets when the repository has no configuration. */
  defaultBudgets: RepoConfig['budgets'];
  testId: string;
  now: () => number;
  appendSpend: MetadataStore['appendSpend'];
}

/**
 * DASH-014: one tiny request (a 1-pixel image for the visual role), priced from the repository's table (plus
 * a price given for this test), reserved against the repository and installation budgets before the call
 * (BUDGET-002) and settled with exactly its ledger entry (BUDGET-006). Never throws for a failed call.
 */
export async function runModelTest(d: ModelTestDeps, request: ModelTestRequest): Promise<ModelTestResponse> {
  const ref = request.model;
  const budgets = d.config?.budgets ?? d.defaultBudgets;
  const base = budgets.prices;
  const override: PriceTable | null = request.price
    ? {
        date: base?.date ?? PRICE_TABLE.date,
        browserHourUsd: base?.browserHourUsd ?? usd(PRICE_TABLE.browserHourMicros),
        perfRunnerHourUsd: base?.perfRunnerHourUsd ?? usd(PRICE_TABLE.perfRunnerHourMicros),
        storageGbMonthUsd: base?.storageGbMonthUsd ?? usd(PRICE_TABLE.storageGbMonthMicros),
        models: { ...(base?.models ?? {}), [ref.model]: request.price },
      }
    : (base ?? null);
  const book = priceBook(override);
  const imageSent = request.role === 'visual';
  const result = (errorCode: string | null, extra: Partial<ModelTestResponse> = {}): ModelTestResponse => ({
    ok: errorCode === null,
    provider: ref.provider,
    model: ref.model,
    latencyMs: null,
    errorCode,
    message: MESSAGES[errorCode ?? 'ok'] ?? MESSAGES.internal!,
    validJson: false,
    imageSent,
    tokens: null,
    costMicros: 0,
    ...extra,
  });

  const price = modelPrice(book, ref.provider, ref.model);
  if (!price) return result('unpriced_operation', { imageSent: false });
  let provider: ModelProvider;
  try {
    provider = await d.calls.provider(ref, d.config?.models.gateway);
  } catch (error) {
    return result(error instanceof YomoraiError ? error.code : 'internal', { imageSent: false });
  }

  const efforts = effortsFor(ref.model);
  const modes = structuredModesFor(ref.model);
  const ask: ModelRequest = {
    system: 'You answer briefly, with JSON only.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: imageSent ? 'Reply with the JSON object {"ok": true, "colour": "<the colour of this image>"}.' : 'Reply with the JSON object {"ok": true}.' },
          ...(imageSent ? [{ type: 'image' as const, mediaType: 'image/png' as const, data: PIXEL }] : []),
        ],
      },
    ],
    json: modes.includes('json_object') || modes.includes('json_schema'),
    ...(modes.includes('json_object') ? { structuredOutput: 'json_object' as const } : {}),
    maxOutputTokens: MODEL_TEST_MAX_OUTPUT,
    temperature: 0,
    ...(efforts[0] ? { effort: efforts[0] } : {}),
    timeoutMs: MODEL_TEST_TIMEOUT_MS,
    cache: { skip: true },
  };

  const reviewId = 'modeltest_' + d.testId;
  const opId = reviewId + ':model:test';
  const month = new Date(d.now()).toISOString().slice(0, 7);
  const scopes = scopesFor({ reviewId, repository: d.repository, installationId: d.installationId, nowMs: d.now(), budgets }).filter((s) => !s.scope.startsWith('review:'));
  // A test is charged to the repository and installation, plus a monthly scope of its own as large as one review.
  scopes.unshift({ scope: 'modeltest:' + d.repository + ':' + month, limitUsd: budgets.perReviewUsd });
  const estimate = modelCallEstimateMicros(book, ref.provider, ref.model, estimateInputTokens(ask), MODEL_TEST_MAX_OUTPUT);
  const reserved = await d.calls.reserve(d.installationId, { opId, reviewId, amountUsd: Math.max(1, estimate) / 1_000_000, scopes });
  if (!reserved.ok) return result('budget_exhausted', { imageSent: false });

  const t0 = d.now();
  let errorCode: string | null = null;
  let tokens = { input: 0, cachedInput: 0, output: 0, reasoning: 0 };
  let validJson = false;
  let status: SpendEntryInput['status'] = 'ok';
  try {
    const reply = await provider.complete(ask);
    tokens = { input: reply.usage.inputTokens, cachedInput: reply.usage.cachedInputTokens ?? 0, output: reply.usage.outputTokens, reasoning: reply.usage.reasoningTokens ?? 0 };
    if (reply.finishReason === 'refusal' || reply.finishReason === 'content_filter') {
      errorCode = 'model_refused';
      status = 'refused';
    } else if (reply.finishReason === 'length') {
      errorCode = 'model_output_truncated';
      status = 'truncated';
    } else {
      try {
        const parsed: unknown = JSON.parse(reply.text.trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, ''));
        validJson = typeof parsed === 'object' && parsed !== null && (parsed as { ok?: unknown }).ok === true;
      } catch {
        validJson = false;
      }
    }
  } catch (error) {
    errorCode = error instanceof YomoraiError ? error.code : 'provider_unavailable';
    status = 'error';
  }
  const latencyMs = Math.max(0, Math.round(d.now() - t0));
  const costMicros = modelCallMicros(price, tokens);
  const entry: SpendEntryInput = {
    reviewId: null,
    repository: d.repository,
    installationId: d.installationId,
    opId,
    category: 'model',
    stage: 'model_test',
    purpose: request.role,
    provider: ref.provider,
    model: ref.model,
    effort: ask.effort ?? null,
    tokens,
    quantity: null,
    latencyMs,
    status,
    cached: false,
    costMicros,
    priceTableVersion: book.version,
    profile: {
      callSite: 'model_test',
      effort: ask.effort ?? 'none',
      maxOutputTokens: MODEL_TEST_MAX_OUTPUT,
      temperature: 0,
      structuredOutput: ask.structuredOutput ?? 'none',
      timeoutMs: MODEL_TEST_TIMEOUT_MS,
      retries: 0,
    },
  };
  // BUDGET-006: the entry first, then the settlement with exactly its cost.
  await settleOperation({ store: { appendSpend: d.appendSpend }, ledger: { settle: (op, amount) => d.calls.settle(d.installationId, op, amount) } }, opId, [entry]);
  return result(errorCode, { latencyMs, validJson, tokens: { input: tokens.input, output: tokens.output }, costMicros });
}
