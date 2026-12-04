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
  modelKeyIssue,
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
  /**
   * MODEL-019: what this deployment's own key policy refuses about the reference (`modelKeyIssue` with its
   * `DeploymentKeyPolicy`), or null. Absent on a local run, whose keys are the user's own.
   */
  refusal?(ref: ModelRefView, gateway: RepoConfig['models']['gateway'] | undefined): { field: 'apiKeySecret' | 'endpoint'; message: string } | null;
  /**
   * DASH-014: a test may call an endpoint on a private, loopback, link-local or unique-local address. Only a local
   * run listening on this machine alone sets it (a model served on localhost); default false.
   */
  privateEndpoints?: boolean;
  /** DASH-014: the addresses a host name resolves to, where the host can resolve names (Node); absent on Workers. */
  resolveHost?(hostname: string): Promise<string[]>;
  /** BUDGET-002: the installation's ledger. */
  reserve(
    installationId: string,
    input: { opId: string; reviewId: string; amountUsd: number; scopes: ScopeLimit[] },
  ): Promise<{ ok: true } | { ok: false; scope: string; remainingUsd: number; requestedUsd: number }>;
  settle(installationId: string, opId: string, actualUsd: number): Promise<void>;
}

/**
 * DASH-014, MODEL-019: refuse a test that would send a key where a review would not: the same rule configuration
 * validation applies (`modelKeyIssue`), and an openai-compatible model needs its endpoint. Returns the problem, or null.
 */
export function modelTestRefusal(ref: ModelRefView): { field: 'apiKeySecret' | 'endpoint'; message: string } | null {
  if (ref.provider === 'openai-compatible' && !ref.endpoint) return { field: 'endpoint', message: 'an openai-compatible model needs an endpoint' };
  return modelKeyIssue(ref);
}

/* ------------------------------------------------------- endpoint addresses */

const v4 = (ip: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
};

/** The eight groups of an IPv6 address (an IPv4 tail allowed), or null. */
const v6 = (ip: string): number[] | null => {
  let text = ip;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const f = v4(tail[1]!);
    if (!f) return null;
    text = text.slice(0, -tail[1]!.length) + ((f[0]! << 8) | f[1]!).toString(16) + ':' + ((f[2]! << 8) | f[3]!).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2 ? [...head, ...Array<string>(Math.max(0, 8 - head.length - rest.length)).fill('0'), ...rest] : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
};

const v4NonPublic = ([a, b]: number[]): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 100 && b! >= 64 && b! <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b! >= 16 && b! <= 31) ||
  (a === 192 && b === 168) ||
  (a === 198 && (b === 18 || b === 19)) ||
  a! >= 224;

/**
 * DASH-014: whether an address (IPv4 or IPv6 text, brackets allowed) is not a public one: unspecified, loopback,
 * private (RFC 1918), shared (100.64/10), link-local, unique-local, site-local, multicast or reserved, or an IPv4
 * address of these inside an IPv6 one (mapped, compatible, NAT64). Text that is not an address answers false.
 */
export function nonPublicAddress(address: string): boolean {
  const ip = address
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  const four = v4(ip);
  if (four) return v4NonPublic(four);
  const g = ip.includes(':') ? v6(ip) : null;
  if (!g) return false;
  const embedded = [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255];
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) {
    // ::, ::1, and IPv4-compatible or IPv4-mapped addresses.
    return (g[5] === 0 && g[6] === 0 && g[7]! <= 1) || v4NonPublic(embedded);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4NonPublic(embedded);
  // fc00::/7 unique-local, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast.
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
}

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)\.?$/i;

/**
 * DASH-014: refuse a test whose endpoint is, or resolves to, an address that is not public, unless the host
 * allows private endpoints. The literal check runs on every host; names are resolved where the host can. A name
 * that does not resolve is left to the call, which then fails as unreachable.
 */
export async function endpointAddressRefusal(ref: ModelRefView, calls: Pick<ModelCalls, 'privateEndpoints' | 'resolveHost'>): Promise<string | null> {
  if (!ref.endpoint || calls.privateEndpoints) return null;
  let host: string;
  try {
    host = new URL(ref.endpoint).hostname;
  } catch {
    return null;
  }
  const refusal = 'the endpoint is on a private, loopback or link-local address, which this deployment does not call';
  if (LOCAL_NAMES.test(host) || nonPublicAddress(host)) return refusal;
  if (!calls.resolveHost || v4(host) || host.startsWith('[')) return null;
  let addresses: string[];
  try {
    addresses = await calls.resolveHost(host);
  } catch {
    return null;
  }
  return addresses.some(nonPublicAddress) ? refusal : null;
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
  // A price given with the request only fills in a model the table does not price; it never replaces a price.
  const priceFromRequest = request.price !== undefined && modelPrice(priceBook(base ?? null), ref.provider, ref.model) === null;
  const override: PriceTable | null =
    priceFromRequest && request.price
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
    // The ledger says when the price came from the test request rather than from the price table.
    priceTableVersion: priceFromRequest ? book.version + '+test-request-price' : book.version,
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
  // BUDGET-006: the entry first, then the settlement with exactly its cost. If either fails, the reservation is
  // released rather than held until the month ends.
  let recorded = false;
  try {
    const store: Pick<MetadataStore, 'appendSpend'> = {
      appendSpend: async (entries) => {
        const written = await d.appendSpend(entries);
        recorded = true;
        return written;
      },
    };
    await settleOperation({ store, ledger: { settle: (op, amount) => d.calls.settle(d.installationId, op, amount) } }, opId, [entry]);
  } catch {
    // Settled once more: at the entry's cost when the entry was written (so the ledger matches it), else at 0.
    await d.calls.settle(d.installationId, opId, recorded ? costMicros / 1_000_000 : 0).catch(() => undefined);
    return result('internal', { latencyMs });
  }
  return result(errorCode, { latencyMs, validJson, tokens: { input: tokens.input, output: tokens.output }, costMicros });
}
