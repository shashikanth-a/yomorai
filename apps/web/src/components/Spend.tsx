import type { SpendView } from '@yomorai/schemas';
import { STAGE_LABEL, ms, num, usdMicros } from '../lib/format.ts';
import { Notice } from './ui.tsx';

/** BUDGET-008: what a cost is for, in the order the specification lists them. */
export const SPEND_CATEGORIES = [
  { id: 'model', label: 'Models' },
  { id: 'browser', label: 'Browsers' },
  { id: 'performance_runner', label: 'Performance runner' },
  { id: 'storage', label: 'Storage' },
] as const;

/**
 * Every spend view states that its amounts are estimates at a dated price table, and says plainly when the
 * ledger failed its hash-chain check, so the totals cannot be trusted (BUDGET-006, BUDGET-008).
 */
export function SpendNotice({ view }: { view: SpendView }) {
  return (
    <div className="stack">
      {view.stillWriting ? (
        <div data-testid="spend-still-writing">
          <Notice title="Still being written">Entries were being added while the ledger was checked, so the newest ones are not verified yet. They are checked again on the next refresh.</Notice>
        </div>
      ) : (
        !view.verified && (
          <div data-testid="spend-unverified">
            <Notice tone="signal" title="Totals cannot be verified">
              The spend ledger failed its hash-chain check: an entry was changed, removed or inserted after it was written. The amounts below are what the ledger holds now and may not be what was
              spent.
            </Notice>
          </div>
        )
      )}
      <div data-testid="spend-notice">
        <Notice title="Estimated cost">
          {view.notice} Price table <span className="mono">{view.priceTable.version}</span> dated{' '}
          <span className="mono" data-testid="price-table-date">
            {view.priceTable.date}
          </span>
          .
        </Notice>
      </div>
    </div>
  );
}

/** An amount, marked when the ledger behind it is unverified, or not yet verified because it is being written. */
export function Amount({ micros, verified, stillWriting, testId }: { micros: number; verified: boolean; stillWriting?: boolean; testId?: string }) {
  return (
    <span className="spend-amount">
      <span className="mono" data-testid={testId} title={num(micros) + ' micro-dollars'}>
        {usdMicros(micros)}
      </span>
      {!verified && (stillWriting ? <span className="tag">being written</span> : <span className="tag signal">unverified</span>)}
    </span>
  );
}

const rowLabel = (kind: 'category' | 'model' | 'stage' | 'day' | 'month', key: string): string => {
  if (kind === 'category') return SPEND_CATEGORIES.find((c) => c.id === key)?.label ?? key;
  if (kind === 'stage') return key === 'none' ? 'Outside a stage' : (STAGE_LABEL[key] ?? key);
  return key;
};

/** Amounts by one key, largest first (dates in order), each with its share of the total as a thin bar. */
export function Breakdown({
  title,
  kind,
  values,
  total,
  testId,
  empty,
  keepOrder,
}: {
  title: string;
  kind: 'category' | 'model' | 'stage' | 'day' | 'month';
  values: Record<string, number>;
  total: number;
  testId: string;
  empty: string;
  keepOrder?: string[];
}) {
  const keys = keepOrder ?? (kind === 'day' || kind === 'month' ? Object.keys(values).sort() : Object.keys(values).sort((a, b) => (values[b] ?? 0) - (values[a] ?? 0)));
  const headId = testId + '-h';
  return (
    <section aria-labelledby={headId} className="spend-block" data-testid={testId}>
      <h3 id={headId} className="section-title">
        {title}
      </h3>
      {keys.length === 0 ? (
        <p className="muted small spend-empty">{empty}</p>
      ) : (
        <table className="table spend-table">
          <thead>
            <tr>
              <th scope="col">{kind === 'day' ? 'Day' : kind === 'month' ? 'Month' : kind === 'category' ? 'Category' : kind === 'model' ? 'Model' : 'Stage'}</th>
              <th scope="col" className="hide-sm">
                Share
              </th>
              <th scope="col" className="right">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => {
              const v = values[k] ?? 0;
              const share = total > 0 ? v / total : 0;
              return (
                <tr key={k} data-key={k} className={v === 0 ? 'zero-row' : undefined}>
                  <td className={kind === 'model' || kind === 'day' || kind === 'month' ? 'mono small' : undefined}>{rowLabel(kind, k)}</td>
                  <td className="hide-sm share-cell">
                    <span className="share-bar" aria-hidden="true">
                      <span style={{ width: Math.min(100, share * 100) + '%' }} />
                    </span>
                    <span className="mono small muted">{Math.round(share * 100)}%</span>
                  </td>
                  <td className="num">{usdMicros(v)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

const STATUS_TONE: Record<string, string> = { ok: '', truncated: ' caution', retried: ' caution', refused: ' signal', error: ' signal' };

/** Each model call of a review: what it was for, what it used and what it cost (BUDGET-008). */
export function ModelCalls({ calls }: { calls: SpendView['modelCalls'] }) {
  if (calls.length === 0) return <p className="muted small spend-empty">No model was called in this review.</p>;
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Model calls">
      <table className="table" data-testid="model-calls">
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">Purpose</th>
            <th scope="col">Model</th>
            <th scope="col">Effort</th>
            <th scope="col" className="right">
              Tokens
            </th>
            <th scope="col" className="right">
              Latency
            </th>
            <th scope="col">Status</th>
            <th scope="col">Cached</th>
            <th scope="col" className="right">
              Cost
            </th>
          </tr>
        </thead>
        <tbody>
          {calls.map((c) => (
            <tr key={c.id} data-testid="model-call" data-call={c.id}>
              <td className="small">{c.stage ? (STAGE_LABEL[c.stage] ?? c.stage) : '—'}</td>
              <td className="mono small">{c.purpose}</td>
              <td className="mono small">
                {c.model ?? '—'}
                <span className="muted"> · {c.provider}</span>
              </td>
              <td className="mono small">{c.effort ?? '—'}</td>
              <td className="num small">
                {c.tokens ? (
                  <span className="tokens">
                    <span title="Input tokens">in {num(c.tokens.input)}</span>
                    {c.tokens.cachedInput > 0 && <span title="Cached input tokens">cached {num(c.tokens.cachedInput)}</span>}
                    <span title="Output tokens">out {num(c.tokens.output)}</span>
                    {c.tokens.reasoning > 0 && <span title="Reasoning tokens">reasoning {num(c.tokens.reasoning)}</span>}
                  </span>
                ) : (
                  <span className="muted">not reported</span>
                )}
              </td>
              <td className="num">{c.latencyMs === null ? '—' : ms(c.latencyMs)}</td>
              <td>
                <span className={'tag' + (STATUS_TONE[c.status] ?? '')}>{c.status}</span>
              </td>
              <td className="small">{c.cached ? <span className="tag intended">cached</span> : <span className="muted">no</span>}</td>
              <td className="num">{usdMicros(c.costMicros)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
