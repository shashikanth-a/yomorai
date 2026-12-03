import { useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { fetchAudit, keys, useAuditVerify } from '../api/queries.ts';
import { Empty, ErrorPanel, PageHead, SkeletonRows } from '../components/ui.tsx';
import { dateTime, downloadBlob, sha7 } from '../lib/format.ts';
import { useRepoName } from '../lib/repo.ts';

/** §3.7: append-only, newest first. */
export function Audit() {
  const repository = useRepoName();
  const verify = useAuditVerify();
  const [action, setAction] = useState('');
  const [outcome, setOutcome] = useState('');
  const [actor, setActor] = useState('');
  const audit = useInfiniteQuery({
    queryKey: keys.audit(repository),
    queryFn: ({ pageParam, signal }) => fetchAudit(repository, pageParam, signal),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => (last.length === 100 ? last[last.length - 1]!.seq : null),
  });
  const all = useMemo(() => audit.data?.pages.flat() ?? [], [audit.data]);
  const actions = useMemo(() => [...new Set(all.map((r) => r.action))].sort(), [all]);
  const rows = all.filter((r) => (!action || r.action === action) && (!outcome || r.outcome === outcome) && (!actor || (r.actor.type + ':' + r.actor.id).toLowerCase().includes(actor.toLowerCase())));
  const v = verify.data;
  return (
    <div className="page">
      <PageHead
        title="Audit log"
        meta={
          <span data-testid="chain-status">
            {verify.isPending ? (
              'Verifying the hash chain…'
            ) : verify.error ? (
              <span className="tone-caution">The chain could not be verified: {verify.error.message}</span>
            ) : v?.ok ? (
              <span>
                <span aria-hidden="true">✓ </span>Hash chain verified to record <span className="mono">{v.records}</span>
              </span>
            ) : v && 'growing' in v ? (
              <span>
                Hash chain verified to record <span className="mono">{v.verifiedThroughSeq}</span>; newer records were still being written, so verify again once the log is quiet
              </span>
            ) : v ? (
              <span className="tone-signal">
                <span aria-hidden="true">✕ </span>Hash chain broken at record <span className="mono">{v.brokenAtSeq}</span>: {v.reason}
              </span>
            ) : null}
          </span>
        }
        actions={
          <button
            type="button"
            className="btn"
            disabled={all.length === 0}
            onClick={() => downloadBlob(new Blob([all.map((r) => JSON.stringify(r)).join('\n') + '\n'], { type: 'application/x-ndjson' }), 'yomorai-audit-' + repository.replace('/', '-') + '.ndjson')}
          >
            Export loaded records
          </button>
        }
      />
      {all.length > 0 && (
        <div className="toolbar">
          <div className="field">
            <label htmlFor="a-action">Action</label>
            <select id="a-action" className="select" value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="">Any</option>
              {actions.map((a) => (
                <option key={a} value={a}>
                  {a.replace(/_/g, ' ')}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="a-outcome">Outcome</label>
            <select id="a-outcome" className="select" value={outcome} onChange={(e) => setOutcome(e.target.value)}>
              <option value="">Any</option>
              <option>success</option>
              <option>denied</option>
              <option>failure</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="a-actor">Actor</label>
            <input id="a-actor" className="input" value={actor} onChange={(e) => setActor(e.target.value)} placeholder="login or system" />
          </div>
          <span className="spacer small muted">
            {rows.length} of {all.length} loaded
          </span>
        </div>
      )}
      {audit.isPending && <SkeletonRows rows={6} label="Loading audit records" />}
      {audit.error && <ErrorPanel error={audit.error} retry={() => void audit.refetch()} />}
      {audit.data && all.length === 0 && (
        <Empty title="No audit records">
          <p>Approvals, executions, publications, configuration changes and credential use are recorded here as they happen.</p>
        </Empty>
      )}
      {rows.length > 0 && (
        <div className="table-wrap" tabIndex={0}>
          <table className="table audit-table">
            <caption className="sr-only">Audit records of {repository}, newest first</caption>
            <thead>
              <tr>
                <th scope="col" className="right">
                  Seq
                </th>
                <th scope="col">Time</th>
                <th scope="col">Actor</th>
                <th scope="col">Action</th>
                <th scope="col">Target</th>
                <th scope="col">Outcome</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.seq} data-testid="audit-row">
                  <td className="num muted" title={'hash ' + r.hash}>
                    {r.seq}
                  </td>
                  <td className="mono small nowrap">{dateTime(r.timestamp)}</td>
                  <td className="mono small">
                    {r.actor.type === 'user' ? '' : r.actor.type + ':'}
                    {r.actor.id}
                  </td>
                  <td className="small">{r.action.replace(/_/g, ' ')}</td>
                  <td className="mono small">
                    {r.target.prNumber !== undefined && <span>#{r.target.prNumber} </span>}
                    {r.target.sha && <span>{sha7(r.target.sha)} </span>}
                    {r.target.reviewId && <Link to={'/' + repository + '/reviews/' + r.target.reviewId}>{r.target.reviewId}</Link>}
                    {r.target.subject && <span> {r.target.subject}</span>}
                  </td>
                  <td>
                    <span className={'tag' + (r.outcome === 'success' ? '' : r.outcome === 'denied' ? ' caution' : ' signal')}>{r.outcome}</span>
                  </td>
                  <td className="small break">{r.reason.replace(/_/g, ' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {audit.hasNextPage && (
        <div className="btn-row" style={{ marginTop: 16 }}>
          <button type="button" className="btn" disabled={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>
            Load older records
          </button>
        </div>
      )}
    </div>
  );
}
