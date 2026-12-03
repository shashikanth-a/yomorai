import { useState } from 'react';
import { useSpend, type SpendScope } from '../api/queries.ts';
import { Amount, Breakdown, SPEND_CATEGORIES, SpendNotice } from '../components/Spend.tsx';
import { ErrorPanel, PageHead, SkeletonRows } from '../components/ui.tsx';
import { num } from '../lib/format.ts';
import { useRepoName } from '../lib/repo.ts';

const today = () => new Date().toISOString().slice(0, 10);

/** BUDGET-008: spend from the ledger for a repository or its whole installation, for a month or a day. */
export function Spend() {
  const repository = useRepoName();
  const [scope, setScope] = useState<SpendScope>('repository');
  const [unit, setUnit] = useState<'month' | 'day'>('month');
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [day, setDay] = useState(today);
  const period = unit === 'month' ? month : day;
  const spend = useSpend(repository, period, scope);
  const v = spend.data;
  const categoryOrder = v ? [...SPEND_CATEGORIES.map((c) => c.id as string), ...Object.keys(v.totals.byCategory).filter((k) => !SPEND_CATEGORIES.some((c) => c.id === k))] : [];
  return (
    <div className="page">
      <PageHead
        title="Spend"
        meta={
          v ? (
            <span>
              {v.scope.kind === 'installation' ? 'Installation' : 'Repository'} <span className="mono">{v.scope.id}</span> · {unit === 'month' ? 'month' : 'day'} <span className="mono">{period}</span>{' '}
              · price table dated <span className="mono">{v.priceTable.date}</span>
            </span>
          ) : null
        }
        actions={
          <div className="toolbar spend-toolbar">
            <div className="field">
              <span className="field-label label" id="scope-l">
                Scope
              </span>
              <div className="seg" role="radiogroup" aria-labelledby="scope-l">
                {(['repository', 'installation'] as const).map((s) => (
                  <button key={s} type="button" role="radio" aria-checked={scope === s} onClick={() => setScope(s)} data-testid={'scope-' + s}>
                    {s === 'repository' ? 'Repository' : 'Installation'}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <span className="field-label label" id="unit-l">
                Period
              </span>
              <div className="seg" role="radiogroup" aria-labelledby="unit-l">
                {(['month', 'day'] as const).map((u) => (
                  <button key={u} type="button" role="radio" aria-checked={unit === u} onClick={() => setUnit(u)}>
                    {u === 'month' ? 'Month' : 'Day'}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              {unit === 'month' ? (
                <>
                  <label htmlFor="spend-month" className="label">
                    Month
                  </label>
                  <input id="spend-month" type="month" className="input mono" value={month} max={today().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} />
                </>
              ) : (
                <>
                  <label htmlFor="spend-day" className="label">
                    Day
                  </label>
                  <input id="spend-day" type="date" className="input mono" value={day} max={today()} onChange={(e) => e.target.value && setDay(e.target.value)} />
                </>
              )}
            </div>
          </div>
        }
      />
      {spend.isPending && <SkeletonRows rows={6} label="Loading spend" />}
      {spend.error && <ErrorPanel error={spend.error} retry={() => void spend.refetch()} />}
      {v && (
        <div className="stack-lg">
          <SpendNotice view={v} />
          <dl className="spend-stats" data-testid="spend-total">
            <div>
              <dt>Total</dt>
              <dd>
                <Amount micros={v.totals.totalMicros} verified={v.verified} stillWriting={v.stillWriting} testId="spend-total-amount" />
              </dd>
            </div>
            <div>
              <dt>Ledger entries</dt>
              <dd className="mono">{num(v.totals.entries)}</dd>
            </div>
            <div>
              <dt>{v.scope.kind === 'installation' ? 'Installation' : 'Repository'}</dt>
              <dd className="mono trunc">{v.scope.id}</dd>
            </div>
          </dl>
          {v.totals.entries === 0 ? (
            <p className="muted" data-testid="spend-empty">
              Nothing was spent {scope === 'installation' ? 'in this installation' : 'in ' + repository} in {period}.
            </p>
          ) : (
            <>
              <div className="spend-grid">
                <Breakdown title="By category" kind="category" values={v.totals.byCategory} total={v.totals.totalMicros} testId="by-category" empty="" keepOrder={categoryOrder} />
                <Breakdown title="By model" kind="model" values={v.totals.byModel} total={v.totals.totalMicros} testId="by-model" empty="No model was called." />
                <Breakdown title="By stage" kind="stage" values={v.totals.byStage} total={v.totals.totalMicros} testId="by-stage" empty="" />
                <div className="stack-lg">
                  <Breakdown title="By day" kind="day" values={v.byDay} total={v.totals.totalMicros} testId="by-day" empty="" />
                  <Breakdown title="By month" kind="month" values={v.byMonth} total={v.totals.totalMicros} testId="by-month" empty="" />
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
