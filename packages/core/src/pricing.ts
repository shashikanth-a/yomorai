import { DOCUMENTED_MODELS, YomoraiError, type PriceTable, type SpendCategory } from '@yomorai/schemas';

/**
 * The dated, versioned price table (BUDGET-007). Every amount is an integer number of micro-dollars, and
 * every cost is computed in integer arithmetic and rounded up to the next micro-dollar per ledger entry.
 * An operation without a price never starts (`unpriced_operation`), so an unknown model cannot bypass the
 * budget.
 *
 * Amounts are estimates at this table's date; the provider's billing is authoritative.
 */

export interface ModelPrice {
  /** Micro-dollars per million input tokens. */
  inputPerMTokMicros: number;
  /** Micro-dollars per million output tokens. Reasoning tokens are counted in the output tokens the provider reports. */
  outputPerMTokMicros: number;
  /** Micro-dollars per million cached input tokens; absent: cached input is charged as input. */
  cachedInputPerMTokMicros?: number;
  source: string;
}

export interface PriceBook {
  version: string;
  /** Date the prices were read from their sources. */
  date: string;
  sources: string[];
  /** Free allocations are noted, never subtracted. */
  freeAllocation: string;
  browserHourMicros: number;
  perfRunnerHourMicros: number;
  storageGbMonthMicros: number;
  /** Keyed by model id. */
  models: Record<string, ModelPrice>;
}

const WORKERS_AI_PRICING = 'https://developers.cloudflare.com/workers-ai/platform/pricing/';

const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);

/**
 * The Workers AI prices of the model catalogue (`DOCUMENTED_MODELS[id].price`), so the price shown with a model
 * and the price the ledger charges are one number. Each was read from the pricing page on its entry's date.
 */
const catalogued: Record<string, ModelPrice> = Object.fromEntries(
  Object.values(DOCUMENTED_MODELS).flatMap((d) =>
    d.price
      ? [
          [
            d.id,
            {
              inputPerMTokMicros: usdToMicros(d.price.inputPerMTok),
              outputPerMTokMicros: usdToMicros(d.price.outputPerMTok),
              ...(d.price.cachedInputPerMTok === undefined ? {} : { cachedInputPerMTokMicros: usdToMicros(d.price.cachedInputPerMTok) }),
              source: WORKERS_AI_PRICING,
            },
          ] as const,
        ]
      : [],
  ),
);

/**
 * Prices read on the date shown (the newest catalogue entry's). Change them only together with the version and
 * the date: 2026-12-04.1 adds `mistral-small-3.1-24b-instruct` ($0.351 / $0.555 per million tokens); the other
 * prices are unchanged from 2026-12-01.1.
 */
export const PRICE_TABLE: PriceBook = {
  version: '2026-12-04.1',
  date: '2026-12-04',
  sources: [WORKERS_AI_PRICING, 'https://developers.cloudflare.com/browser-run/pricing/', 'https://developers.cloudflare.com/r2/pricing/', 'https://api-docs.deepseek.com/quick_start/pricing'],
  freeAllocation: 'Workers AI includes 10,000 neurons per day at no charge (Free and Paid plans); Browser Run includes 10 browser hours per month on the Paid plan. Neither is subtracted here.',
  browserHourMicros: 90_000,
  perfRunnerHourMicros: 250_000,
  storageGbMonthMicros: 15_000,
  models: {
    ...catalogued,
    'deepseek-flash': { inputPerMTokMicros: 300_000, outputPerMTokMicros: 1_200_000, source: 'https://api-docs.deepseek.com/quick_start/pricing' },
    'deepseek-v4-pro': { inputPerMTokMicros: 1_320_000, outputPerMTokMicros: 3_960_000, source: 'https://api-docs.deepseek.com/quick_start/pricing' },
  },
};

/** Providers that never leave the process (recorded replies in tests and evaluations) cost nothing. */
const IN_PROCESS_PROVIDERS = new Set(['scripted']);

/**
 * The table used for a repository. Prices in the repository's configuration (`budgets.prices`) replace
 * the defaults they name; the version and date then say so.
 */
export function priceBook(override?: PriceTable | null): PriceBook {
  if (!override) return PRICE_TABLE;
  const models: Record<string, ModelPrice> = { ...PRICE_TABLE.models };
  for (const [id, p] of Object.entries(override.models)) {
    models[id] = { inputPerMTokMicros: usdToMicros(p.inputPerMTok), outputPerMTokMicros: usdToMicros(p.outputPerMTok), source: 'repository configuration (' + override.date + ')' };
  }
  return {
    ...PRICE_TABLE,
    version: PRICE_TABLE.version + '+config-' + override.date,
    date: override.date,
    sources: [...PRICE_TABLE.sources, 'repository configuration'],
    browserHourMicros: usdToMicros(override.browserHourUsd),
    perfRunnerHourMicros: usdToMicros(override.perfRunnerHourUsd),
    storageGbMonthMicros: usdToMicros(override.storageGbMonthUsd),
    models,
  };
}

/** The price of a model, or null when the table has none. */
export function modelPrice(book: PriceBook, provider: string, model: string): ModelPrice | null {
  if (IN_PROCESS_PROVIDERS.has(provider)) return { inputPerMTokMicros: 0, outputPerMTokMicros: 0, source: 'in-process replay' };
  return book.models[model] ?? null;
}

/** BUDGET-007: refuse, before it starts, a call whose model has no price. */
export function assertPriced(book: PriceBook, provider: string, model: string): ModelPrice {
  const price = modelPrice(book, provider, model);
  if (!price) {
    throw new YomoraiError('unpriced_operation', 'No price for model "' + model + '" in price table ' + book.version + '; add it to budgets.prices before using it.', {
      details: { model, priceTableVersion: book.version },
    });
  }
  return price;
}

/** ceil(numerator / denominator) for non-negative integers, exactly. */
const ceilDiv = (numerator: bigint, denominator: bigint): number => Number((numerator + denominator - 1n) / denominator);
const int = (n: number, what: string): bigint => {
  if (!Number.isInteger(n) || n < 0) throw new YomoraiError('internal', what + ' must be a non-negative integer');
  return BigInt(n);
};

export interface TokenUsage {
  input: number;
  /** Part of `input` served from the provider's prompt cache. */
  cachedInput: number;
  output: number;
  /** Part of `output` spent on reasoning; informational, already counted in `output`. */
  reasoning: number;
}

/** BUDGET-007: one model call's cost in micro-dollars, rounded up once for the entry. */
export function modelCallMicros(price: ModelPrice, tokens: TokenUsage): number {
  const cached = int(Math.min(tokens.cachedInput, tokens.input), 'cached input tokens');
  const uncached = int(tokens.input, 'input tokens') - cached;
  const numerator =
    uncached * int(price.inputPerMTokMicros, 'price') +
    cached * int(price.cachedInputPerMTokMicros ?? price.inputPerMTokMicros, 'price') +
    int(tokens.output, 'output tokens') * int(price.outputPerMTokMicros, 'price');
  return ceilDiv(numerator, 1_000_000n);
}

/** BUDGET-007: a metered quantity's cost: browser or runner milliseconds, or bytes stored for a month. */
export function meterMicros(book: PriceBook, category: Exclude<SpendCategory, 'model'>, amount: number): number {
  const n = int(Math.round(amount), 'quantity');
  switch (category) {
    case 'browser':
      return ceilDiv(n * int(book.browserHourMicros, 'price'), 3_600_000n);
    case 'performance_runner':
      return ceilDiv(n * int(book.perfRunnerHourMicros, 'price'), 3_600_000n);
    case 'storage':
      return ceilDiv(n * int(book.storageGbMonthMicros, 'price'), 1_000_000_000n);
  }
}

/** Upper bound of a model call's cost, for its reservation (BUDGET-002). */
export function modelCallEstimateMicros(book: PriceBook, provider: string, model: string, inputTokens: number, maxOutputTokens: number): number {
  return modelCallMicros(assertPriced(book, provider, model), { input: Math.ceil(inputTokens), cachedInput: 0, output: Math.ceil(maxOutputTokens), reasoning: 0 });
}
