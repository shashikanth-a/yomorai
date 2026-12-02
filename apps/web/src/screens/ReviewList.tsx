import { useMemo, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import type { ApproveResponse, ReviewSummary } from '@yomorai/schemas';
import { isApiFailure, sendJson } from '../api/client.ts';
import { fetchReviews, keys } from '../api/queries.ts';
import { Counts, Empty, ErrorPanel, PageHead, ReviewState, Sha, SkeletonRows } from '../components/ui.tsx';
import { STATE_LABEL, age, pct, prHeading, prLabel, sha7, usd } from '../lib/format.ts';
import { useRepoName, useRights } from '../lib/repo.ts';

export function ApproveButton({ review, onDone, size = 'small' }: { review: Pick<ReviewSummary, 'id' | 'headSha' | 'canApprove' | 'state'>; onDone?: () => void; size?: 'small' | 'normal' }) {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const approve = useMutation({
    mutationFn: () => sendJson<ApproveResponse>('POST', '/api/reviews/' + encodeURIComponent(review.id) + '/approve', { sha: review.headSha }),
    onSuccess: () => {
      setError(null);
      void client.invalidateQueries();
      onDone?.();
    },
    onError: (e) => setError(isApiFailure(e) ? e.message + ' (' + e.code + ')' : 'The approval failed.'),
  });
  const reason =
    review.state !== 'pending_approval'
      ? 'This review is not awaiting approval.'
      : !review.canApprove
        ? 'You cannot approve this review: it needs the configured approver permission, and authors cannot approve their own pull requests.'
        : null;
  return (
    <span className="approve">
      <button
        type="button"
        className={'btn primary' + (size === 'small' ? ' small' : '')}
        disabled={!!reason || approve.isPending}
        title={reason ?? 'Approve exactly commit ' + review.headSha}
        aria-describedby={reason ? 'why-' + review.id : undefined}
        onClick={(e) => {
          e.stopPropagation();
          approve.mutate();
        }}
      >
        Approve <span className="mono">{sha7(review.headSha)}</span>
      </button>
      {reason && (
        <span id={'why-' + review.id} className="sr-only">
          {reason}
        </span>
      )}
      {error && (
        <span className="err" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** §3.2 */
export function ReviewList() {
  const repository = useRepoName();
  const rights = useRights(repository);
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const author = params.get('author') ?? '';
  const regression = params.get('regression') === '1';
  const awaiting = params.get('awaiting') === '1';
  const reviews = useInfiniteQuery({
    queryKey: keys.reviews(repository),
    queryFn: ({ pageParam, signal }) => fetchReviews(repository, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: 10_000,
  });
  const all = useMemo(() => reviews.data?.pages.flatMap((p) => p.items) ?? [], [reviews.data]);
  const authors = useMemo(() => [...new Set(all.map((r) => r.author).filter(Boolean))].sort(), [all]);
  const rows = all.filter(
    (r) => (!status || r.state === status) && (!author || r.author === author) && (!regression || (r.findings?.confirmed_regression ?? 0) > 0) && (!awaiting || r.state === 'pending_approval'),
  );
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const filtered = !!(status || author || regression || awaiting);

  return (
    <div className="page">
      <PageHead title="Reviews" meta={<span className="mono">{repository}</span>} />
      {all.length > 0 && (
        <div className="toolbar" role="group" aria-label="Filters">
          <div className="field">
            <label htmlFor="f-status">Status</label>
            <select id="f-status" className="select" value={status} onChange={(e) => set('status', e.target.value)}>
              <option value="">Any</option>
              {Object.entries(STATE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="f-author">Author</label>
            <select id="f-author" className="select" value={author} onChange={(e) => set('author', e.target.value)}>
              <option value="">Anyone</option>
              {authors.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>
          <label className="check">
            <input type="checkbox" checked={regression} onChange={(e) => set('regression', e.target.checked ? '1' : '')} />
            <span>Has regression</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={awaiting} onChange={(e) => set('awaiting', e.target.checked ? '1' : '')} />
            <span>Awaiting approval</span>
          </label>
          <span className="spacer muted small" aria-live="polite">
            {rows.length} of {all.length} shown
          </span>
        </div>
      )}
      {reviews.isPending && <SkeletonRows rows={6} label="Loading reviews" />}
      {reviews.error && <ErrorPanel error={reviews.error} retry={() => void reviews.refetch()} />}
      {reviews.data && all.length === 0 && (
        <Empty title="No reviews yet">
          <p>This repository has not been reviewed. A review starts when a pull request is opened or updated and a maintainer approves its head commit.</p>
          <ol className="steps">
            <li>
              <strong>Check the configuration.</strong>
              <p className="muted">
                Production and preview origins and discovery are set under <Link to={'/' + repository + '/settings/environments'}>Settings · Environments</Link>.
              </p>
            </li>
            <li>
              <strong>Open or update a pull request.</strong>
              <p className="muted">Yomorai posts a check asking for approval of the exact head commit.</p>
            </li>
            <li>
              <strong>Approve it.</strong>
              <p className="muted">
                Comment <code>/yomorai approve &lt;sha&gt;</code> on the pull request, or approve it here once it appears.
              </p>
            </li>
          </ol>
        </Empty>
      )}
      {filtered && rows.length === 0 && all.length > 0 && <p className="muted">No review matches these filters.</p>}
      {rows.length > 0 && (
        <div className="table-wrap" tabIndex={0}>
          <table className="table reviews-table">
            <caption className="sr-only">Reviews of {repository}</caption>
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Pull request</th>
                <th scope="col">Head</th>
                <th scope="col">Findings</th>
                <th scope="col" className="right hide-md">
                  Evidence
                </th>
                <th scope="col" className="right hide-md">
                  Cost
                </th>
                <th scope="col" className="right">
                  Age
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-testid="review-row">
                  <td>
                    <ReviewState summary={r} />
                  </td>
                  <td>
                    <div className="pr-cell">
                      <Link to={'/' + repository + '/reviews/' + r.id}>
                        <span className="mono muted" style={{ marginRight: 8 }}>
                          {prLabel(r)}
                        </span>
                        <span className="pr-title">{prHeading(r)}</span>
                      </Link>
                      <span className="pr-sub">by {r.author || 'unknown'}</span>
                    </div>
                  </td>
                  <td>
                    <Sha value={r.headSha} label="head" />
                  </td>
                  <td>
                    <Counts counts={r.findings} />
                  </td>
                  <td className="num hide-md">{pct(r.evidenceCompleteness)}</td>
                  <td className="num hide-md">{usd(r.costUsd)}</td>
                  <td className="num">
                    <time dateTime={r.updatedAt}>{age(r.updatedAt)}</time>
                  </td>
                  <td className="right">{r.state === 'pending_approval' && <ApproveButton review={{ ...r, canApprove: r.canApprove && rights.maintainer }} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {reviews.hasNextPage && (
        <div className="btn-row" style={{ marginTop: 16 }}>
          <button type="button" className="btn" disabled={reviews.isFetchingNextPage} onClick={() => void reviews.fetchNextPage()}>
            Load older reviews
          </button>
        </div>
      )}
    </div>
  );
}
