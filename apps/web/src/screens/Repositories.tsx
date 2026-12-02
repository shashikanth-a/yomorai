import { Link } from 'react-router';
import { useRepos } from '../api/queries.ts';
import { BudgetBar, Counts, Empty, ErrorPanel, PageHead, ReviewState, Sha, SkeletonRows } from '../components/ui.tsx';
import { age, prHeading, prLabel, usd } from '../lib/format.ts';

/** §3.1: every repository the caller can read, as a ruled list. */
export function Repositories() {
  const repos = useRepos();
  return (
    <div className="page">
      <PageHead title="Repositories" meta={repos.data ? <span>{repos.data.length === 1 ? '1 repository' : repos.data.length + ' repositories'} you can read</span> : null} />
      {repos.isPending && <SkeletonRows rows={3} label="Loading repositories" />}
      {repos.error && <ErrorPanel error={repos.error} retry={() => void repos.refetch()} />}
      {repos.data && repos.data.length === 0 && (
        <Empty title="No repositories yet">
          <p>Yomorai shows a repository here once its GitHub App is installed on it and you have at least read permission. Nothing has been reviewed yet.</p>
          <ol className="steps">
            <li>
              <strong>Deploy Yomorai into your own account.</strong>
              <p className="muted">
                Follow the self-hosting guide in the repository (<code>docs/self-hosting.md</code>), then run <code>yomorai doctor</code>.
              </p>
            </li>
            <li>
              <strong>Install the GitHub App on a repository.</strong>
              <p className="muted">Only repositories the app is installed on, and that you can read on GitHub, appear here.</p>
            </li>
            <li>
              <strong>Add a configuration.</strong>
              <p className="muted">
                Run <code>yomorai init</code> to write <code>yomorai.config.yaml</code> on the default branch; every key is described in <code>docs/configuration.md</code>.
              </p>
            </li>
          </ol>
        </Empty>
      )}
      {repos.data && repos.data.length > 0 && (
        <ul className="repo-list" aria-label="Repositories">
          {repos.data.map((r) => {
            const last = r.lastReview;
            const warn = r.monthBudgetUsd !== null && r.monthBudgetUsd > 0 && r.monthSpendUsd >= 0.8 * r.monthBudgetUsd;
            return (
              <li key={r.repository} className="repo-row" data-testid="repo-row">
                <div>
                  <Link className="repo-name" to={'/' + r.repository + '/reviews'}>
                    {r.repository}
                  </Link>
                  <div className="pr-sub">{r.permission} permission</div>
                </div>
                <div className="repo-last">
                  {last ? (
                    <>
                      <Link to={'/' + r.repository + '/reviews/' + last.id} className="pr-title" style={{ textDecoration: 'none' }}>
                        <span className="mono muted" style={{ fontFamily: 'var(--mono)', fontSize: 12.5, marginRight: 8 }}>
                          {prLabel(last)}
                        </span>
                        {prHeading(last)}
                      </Link>
                      <div className="line">
                        <ReviewState summary={last} />
                        <Sha value={last.headSha} label="head" />
                        <Counts counts={last.findings} />
                        <span>{age(last.updatedAt)}</span>
                      </div>
                    </>
                  ) : (
                    <span className="muted">No reviews yet.</span>
                  )}
                </div>
                <div className="repo-wait">
                  <span className="cell-label">Awaiting approval</span>
                  <span className={'mono' + (r.awaitingApproval === 0 ? ' muted' : ' tone-caution')}>{r.awaitingApproval} awaiting</span>
                </div>
                <div className="repo-spend">
                  {r.monthBudgetUsd === null ? (
                    <span className="muted small">{usd(r.monthSpendUsd)} this month · no budget configured</span>
                  ) : (
                    <BudgetBar committed={r.monthSpendUsd} limit={r.monthBudgetUsd} warning={warn} label={usd(r.monthSpendUsd) + ' of ' + usd(r.monthBudgetUsd) + ' this month'} />
                  )}
                </div>
                <div>
                  {r.configured ? (
                    <Link className="btn small" to={'/' + r.repository + '/reviews'}>
                      Open
                    </Link>
                  ) : (
                    <Link className="btn small primary" to={'/' + r.repository + '/settings/general'}>
                      Configure
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
