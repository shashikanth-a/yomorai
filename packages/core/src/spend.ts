import { SPEND_NOTICE, type SpendEntry, type SpendEntryInput, type SpendView } from '@yomorai/schemas';
import type { MetadataStore, SpendSummary } from './io.ts';
import { PRICE_TABLE, type PriceBook } from './pricing.ts';

/**
 * Spend views (BUDGET-008), computed from the ledger (BUDGET-006) alone. Each view names the price table
 * and states that the amounts are estimates. A ledger that fails audit verification is reported as
 * unverified, never silently totalled.
 */

const add = (m: Record<string, number>, k: string, v: number) => void (m[k] = (m[k] ?? 0) + v);

/** The totals of a list of entries, as `MetadataStore.spendSummary` computes them in the database. */
export function summarizeEntries(entries: readonly SpendEntry[]): SpendSummary {
  const s: SpendSummary = { totalMicros: 0, entries: entries.length, byCategory: {}, byModel: {}, byStage: {}, byDay: {}, byMonth: {}, priceTableVersions: [] };
  for (const e of entries) {
    s.totalMicros += e.costMicros;
    add(s.byCategory, e.category, e.costMicros);
    if (e.model) add(s.byModel, e.model, e.costMicros);
    add(s.byStage, e.stage ?? 'none', e.costMicros);
    add(s.byDay, e.at.slice(0, 10), e.costMicros);
    add(s.byMonth, e.at.slice(0, 7), e.costMicros);
  }
  s.priceTableVersions = [...new Set(entries.map((e) => e.priceTableVersion))];
  return s;
}

export function summarizeSpend(entries: readonly SpendEntry[]): SpendView['totals'] {
  return totalsOf(summarizeEntries(entries));
}

const totalsOf = (s: SpendSummary): SpendView['totals'] => ({ totalMicros: s.totalMicros, byCategory: s.byCategory, byModel: s.byModel, byStage: s.byStage, entries: s.entries });

const modelCall = (e: SpendEntry): SpendView['modelCalls'][number] => ({
  id: e.id,
  stage: e.stage,
  purpose: e.purpose,
  provider: e.provider,
  model: e.model,
  effort: e.effort,
  tokens: e.tokens,
  latencyMs: e.latencyMs,
  status: e.status,
  cached: e.cached,
  costMicros: e.costMicros,
});

/**
 * The date of a price table version (BUDGET-007): the given table's own date for its version; else the date the
 * version names, since a version is its table's date and a sequence (`2026-12-01.1`), and a table with prices from
 * a repository's configuration is `<version>+config-<date>` dated by that configuration; else `unknown`. Never
 * another table's date.
 */
export function priceTableDateOf(version: string, book: Pick<PriceBook, 'version' | 'date'> = PRICE_TABLE): string {
  if (version === book.version) return book.date;
  const config = /\+config-(\d{4}-\d{2}-\d{2})$/.exec(version);
  if (config) return config[1]!;
  const own = /^(\d{4}-\d{2}-\d{2})(?:\.\d+)?$/.exec(version);
  return own ? own[1]! : 'unknown';
}

/**
 * BUDGET-008: the price table a view names. The entries say which table priced them: one version is shown with
 * its own date; entries priced by several tables are shown as mixed versions, each with its own date, never one
 * version beside another's date. A view without entries names the current table.
 */
export function priceTableOfEntries(versions: readonly string[], book: Pick<PriceBook, 'version' | 'date'> = PRICE_TABLE): SpendView['priceTable'] {
  if (versions.length === 0) return { version: book.version, date: book.date };
  if (versions.length === 1) return { version: versions[0]!, date: priceTableDateOf(versions[0]!, book) };
  return { version: 'mixed versions: ' + versions.join(', '), date: versions.map((v) => priceTableDateOf(v, book)).join(', ') };
}

/** A view over entries already in hand. */
export function spendView(input: { scope: SpendView['scope']; entries: readonly SpendEntry[]; verified: boolean; book?: Pick<PriceBook, 'version' | 'date'> }): SpendView {
  return spendViewOf({ scope: input.scope, summary: summarizeEntries(input.entries), modelEntries: input.entries, verified: input.verified, ...(input.book ? { book: input.book } : {}) });
}

/** A view from database totals (BUDGET-010) and, for a review, its model-call entries. */
export function spendViewOf(input: {
  scope: SpendView['scope'];
  summary: SpendSummary;
  modelEntries: readonly SpendEntry[];
  verified: boolean;
  stillWriting?: boolean;
  book?: Pick<PriceBook, 'version' | 'date'>;
}): SpendView {
  const book = input.book ?? PRICE_TABLE;
  const review = input.scope.kind === 'review';
  return {
    scope: input.scope,
    totals: totalsOf(input.summary),
    byDay: review ? {} : input.summary.byDay,
    byMonth: review ? {} : input.summary.byMonth,
    modelCalls: review ? input.modelEntries.filter((e) => e.category === 'model').map(modelCall) : [],
    priceTable: priceTableOfEntries(input.summary.priceTableVersions, book),
    verified: input.verified,
    ...(!input.verified && input.stillWriting ? { stillWriting: true as const } : {}),
    notice: SPEND_NOTICE,
  };
}

/** Entries are read in pages of this many for a review's model calls. */
const SPEND_PAGE = 1000;

/**
 * A spend view straight from the store, verified against the ledger's hash chain. Totals, days and months are
 * summed by the database over every entry (BUDGET-010); only a review's model calls are read as entries, page
 * by page.
 */
export async function readSpendView(
  store: Pick<MetadataStore, 'listSpend' | 'spendSummary' | 'verifySpend'>,
  scope: SpendView['scope'],
  book?: Pick<PriceBook, 'version' | 'date'>,
): Promise<SpendView> {
  const filter = scope.kind === 'review' ? { reviewId: scope.id } : scope.kind === 'repository' ? { repository: scope.id } : { installationId: scope.id };
  const where = { ...filter, ...(scope.period ? { period: scope.period } : {}) };
  const summary = await store.spendSummary(where);
  const modelEntries: SpendEntry[] = [];
  if (scope.kind === 'review') {
    for (let afterSeq = 0; ;) {
      const page = await store.listSpend({ ...where, afterSeq, limit: SPEND_PAGE });
      modelEntries.push(...page);
      if (page.length < SPEND_PAGE) break;
      afterSeq = page.at(-1)!.seq;
    }
  }
  const check = await store.verifySpend();
  return spendViewOf({ scope, summary, modelEntries, verified: check.ok, stillWriting: 'growing' in check, ...(book ? { book } : {}) });
}

/**
 * BUDGET-006: record an operation's ledger entries, then settle its reservation with exactly their sum,
 * so that a review's settled total always equals the sum of its entries.
 */
export async function settleOperation(
  ports: { store: Pick<MetadataStore, 'appendSpend'>; ledger: { settle(opId: string, actualUsd: number): Promise<unknown> } },
  opId: string,
  entries: SpendEntryInput[],
): Promise<number> {
  if (entries.some((e) => e.opId !== opId)) throw new Error('every entry of an operation carries its operation id');
  await ports.store.appendSpend(entries);
  const micros = entries.reduce((n, e) => n + e.costMicros, 0);
  await ports.ledger.settle(opId, micros / 1_000_000);
  return micros;
}

/** "$0.012345" style, for terminals and comments. */
export const formatMicros = (micros: number): string => '$' + (micros / 1_000_000).toFixed(micros < 10_000 ? 6 : 4);
