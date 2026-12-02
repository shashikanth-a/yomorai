import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ApiTokenView, AuthProfileView, CreateTokenResponse, RepoConfig, RepoSettings } from '@yomorai/schemas';
import { isApiFailure, repoPath, sendJson } from '../../api/client.ts';
import { keys, useAuthProfiles, useRepoSettings, useTokens } from '../../api/queries.ts';
import { CopyButton, Dialog, ErrorPanel, SkeletonRows } from '../../components/ui.tsx';
import { dateOnly, dateTime } from '../../lib/format.ts';
import { CheckField, MultiCheck, NumberField, ObjectList, SelectField, StringList, TextField, useForm } from './fields.tsx';

export function General() {
  return (
    <>
      <fieldset>
        <legend>Triggers</legend>
        <MultiCheck path="triggers.events" label="Pull request events that start a review" options={['opened', 'reopened', 'ready_for_review', 'synchronize']} />
        <CheckField path="triggers.includeDrafts" label="Review draft pull requests" />
        <StringList path="triggers.baseBranches" label="Base branches" hint="Globs. Empty means every base branch." placeholder="main" />
        <StringList path="triggers.paths" label="Changed paths" hint="Globs. Empty means any change." placeholder="src/**" />
        <StringList path="triggers.labels" label="Required labels" placeholder="needs-review" />
      </fieldset>
      <fieldset>
        <legend>Check result</legend>
        <div className="form-grid">
          <SelectField
            path="report.failOn"
            label="Fail the check at severity"
            options={['critical', 'high', 'medium', 'low', 'info']}
            hint="Regressions and unintended changes at or above this fail the check."
          />
          <NumberField path="report.minCompletenessForHigh" label="Completeness for high severity" step="0.05" min={0} max={1} hint="0–1" />
          <NumberField path="report.minConfidenceForHigh" label="Confidence for high severity" step="0.05" min={0} max={1} hint="0–1" />
        </div>
      </fieldset>
    </>
  );
}

export function Trust() {
  return (
    <fieldset>
      <legend>Trust and approval</legend>
      <p className="small muted">Every review needs an approval of the exact head commit: a maintainer's, or the policy below for authors you trust. Fork pull requests always need a maintainer.</p>
      <div className="form-grid">
        <SelectField
          path="trust.minApproverPermission"
          label="Minimum approver permission"
          options={['write', 'maintain', 'admin']}
          allowUnset="Default (maintain on organisations, admin otherwise)"
        />
        <SelectField
          path="trust.autoApproveAuthors"
          label="Approve authors' own pull requests by policy"
          options={['write', 'maintain', 'admin']}
          allowUnset="Off (every review waits for a maintainer)"
        />
      </div>
      <CheckField path="trust.allowSelfApproval" label="Allow authors to approve their own pull requests" />
      <CheckField path="trust.forks.allow" label="Review pull requests from forks" />
      <CheckField
        path="trust.forks.allowAuthenticatedProfiles"
        label="Use authentication profiles on fork pull requests"
        hint="Off is strongly recommended: fork code would run with your test identities."
      />
    </fieldset>
  );
}

function Discovery({ env }: { env: 'production' | 'preview' }) {
  const f = useForm();
  const list = (f.get('environments.' + env + '.discovery') as RepoConfig['environments']['production']['discovery'] | undefined) ?? [];
  return (
    <div className="field">
      <span className="field-label">Discovery</span>
      <ul className="ruled small">
        {list.map((d, i) => (
          <li key={i}>
            <span className="tag">{d.type}</span>{' '}
            {d.type === 'static' ? (
              <TextField path={'environments.' + env + '.discovery.' + i + '.url'} label="URL" mono />
            ) : (
              <span className="mono">{JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'type')))}</span>
            )}
          </li>
        ))}
      </ul>
      <span className="hint">Other discovery sources are edited in the configuration file.</span>
    </div>
  );
}

export function Environments() {
  return (
    <>
      {(['production', 'preview'] as const).map((env) => (
        <fieldset key={env}>
          <legend>{env}</legend>
          <StringList
            path={'environments.' + env + '.origins'}
            label="Origin allowlist"
            hint="HTTPS origins only (http for localhost), no path. Browsers may navigate and send requests only to these."
            placeholder="https://app.example.com"
            addLabel="Add origin"
          />
          <Discovery env={env} />
          <StringList path={'environments.' + env + '.readiness.paths'} label="Readiness paths" placeholder="/" />
          <div className="form-grid">
            <NumberField path={'environments.' + env + '.readiness.timeoutSeconds'} label="Readiness timeout (s)" step="1" min={5} max={1800} />
            <TextField path={'environments.' + env + '.readiness.buildIdPath'} label="Build ID path" mono placeholder="/build-id" />
          </div>
          <ObjectList
            path={'environments.' + env + '.safeRequests'}
            label="Safe mutating requests"
            empty="None: every POST, PUT, PATCH and DELETE is blocked in production."
            fields={[
              { key: 'method', label: 'Method', options: ['POST', 'PUT', 'PATCH', 'DELETE'] },
              { key: 'url', label: 'URL glob', mono: true },
              { key: 'reason', label: 'Reason' },
            ]}
            make={() => ({ method: 'POST', url: '', reason: '' })}
          />
          <StringList path={'environments.' + env + '.seedSets'} label="Seed sets" />
        </fieldset>
      ))}
    </>
  );
}

export function Routes() {
  const f = useForm();
  const scenarios = (f.get('scenarios') as unknown[] | undefined) ?? [];
  const viewports = (f.get('viewports') as Record<string, unknown> | undefined) ?? {};
  return (
    <>
      <fieldset>
        <legend>Route discovery</legend>
        <MultiCheck path="routes.discover" label="Discover routes from" options={['filesystem', 'sitemap']} />
        <div className="form-grid">
          <SelectField path="routes.framework" label="Framework" options={['auto', 'next', 'react-router', 'astro', 'sveltekit', 'none']} />
          <TextField path="routes.appDir" label="App directory" mono />
        </div>
        <ObjectList
          path="routes.include"
          label="Routes always reviewed"
          fields={[
            { key: 'path', label: 'Path', mono: true },
            { key: 'name', label: 'Name' },
            { key: 'authProfile', label: 'Auth profile', mono: true },
            { key: 'critical', label: 'Critical', type: 'checkbox' },
            { key: 'performance', label: 'Measure performance', type: 'checkbox' },
          ]}
          make={() => ({ path: '/', critical: false, performance: false, requires: [] })}
        />
        <StringList path="routes.exclude" label="Excluded routes" placeholder="/admin/**" />
      </fieldset>
      <fieldset>
        <legend>Viewports</legend>
        <StringList path="defaultViewports" label="Default viewports" hint="Built in: desktop-1440, laptop-1280, mobile-390." placeholder="desktop-1440" />
        <p className="small muted">
          Custom profiles: {Object.keys(viewports).length ? Object.keys(viewports).join(', ') : 'none'}. Scenarios configured: {scenarios.length}. Both are edited in the configuration file.
        </p>
      </fieldset>
    </>
  );
}

export function Analysis() {
  return (
    <>
      <fieldset>
        <legend>Visual</legend>
        <div className="form-grid">
          <NumberField path="analysis.visual.pixelThreshold" label="Pixel threshold" step="0.01" min={0} max={1} hint="Per-pixel colour distance, 0–1." />
          <NumberField path="analysis.visual.ignoreRatio" label="Ignore ratio" step="0.0001" min={0} max={1} hint="Diffs at or below this are identical." />
          <NumberField path="analysis.visual.shiftPx" label="Layout shift (px)" step="1" min={0} />
          <NumberField path="analysis.visual.maxScreenshotHeight" label="Max capture height" step="100" min={1000} max={20000} />
        </div>
        <CheckField path="analysis.visual.dynamicDetectors" label="Detect and mask dynamic content (clocks, carousels)" />
        <ObjectList
          path="analysis.visual.masks"
          label="Masks"
          fields={[
            { key: 'selector', label: 'Selector', mono: true },
            { key: 'reason', label: 'Reason' },
          ]}
          make={() => ({ selector: '', reason: '' })}
        />
      </fieldset>
      <fieldset>
        <legend>Performance</legend>
        <div className="form-grid">
          <NumberField path="analysis.performance.runs" label="Runs per environment" step="1" min={1} max={15} />
          <NumberField path="analysis.performance.thresholds.lcpMs" label="LCP (ms)" step="10" min={0} />
          <NumberField path="analysis.performance.thresholds.fcpMs" label="FCP (ms)" step="10" min={0} />
          <NumberField path="analysis.performance.thresholds.tbtMs" label="TBT (ms)" step="10" min={0} />
          <NumberField path="analysis.performance.thresholds.speedIndexMs" label="Speed Index (ms)" step="10" min={0} />
          <NumberField path="analysis.performance.thresholds.inpMs" label="INP (ms)" step="10" min={0} />
          <NumberField path="analysis.performance.thresholds.cls" label="CLS" step="0.01" min={0} />
          <NumberField path="analysis.performance.thresholds.bytesRatio" label="Bytes ratio" step="0.01" min={0} />
        </div>
      </fieldset>
      <fieldset>
        <legend>Runtime and safety</legend>
        <ObjectList
          path="analysis.runtime.ignore"
          label="Ignored runtime events"
          fields={[
            { key: 'pattern', label: 'Pattern', mono: true },
            { key: 'reason', label: 'Reason' },
          ]}
          make={() => ({ pattern: '', reason: '' })}
        />
        <StringList path="analysis.destructiveDenylist" label="Controls never activated in production" hint="Accessible-name fragments." />
      </fieldset>
    </>
  );
}

function ModelRole({ role }: { role: 'visual' | 'reasoning' }) {
  const f = useForm();
  const on = f.get('models.' + role) !== undefined;
  return (
    <fieldset>
      <legend>{role} model</legend>
      <label className="check">
        <input
          type="checkbox"
          checked={on}
          disabled={f.readOnly}
          onChange={(e) => f.set('models.' + role, e.target.checked ? { provider: 'workers-ai', model: '', maxOutputTokens: 2000 } : undefined)}
        />
        <span>Use a {role} model</span>
      </label>
      {on ? (
        <div className="form-grid">
          <SelectField path={'models.' + role + '.provider'} label="Provider" options={['workers-ai', 'deepseek', 'openai-compatible']} />
          <TextField path={'models.' + role + '.model'} label="Model" mono hint="Availability is verified at review time." />
          <TextField path={'models.' + role + '.endpoint'} label="Endpoint" mono />
          <TextField path={'models.' + role + '.apiKeySecret'} label="API key secret name" mono hint="The name of a deployment secret, never the key." placeholder="DEEPSEEK_API_KEY" />
          <NumberField path={'models.' + role + '.maxOutputTokens'} label="Max output tokens" step="1" min={64} max={32000} />
        </div>
      ) : (
        <p className="small muted">
          Not configured. {role === 'reasoning' ? 'Findings are classified by deterministic rules alone and nothing is called intended.' : 'Visual differences are not described in words.'}
        </p>
      )}
    </fieldset>
  );
}

export function Models() {
  return (
    <>
      <ModelRole role="reasoning" />
      <ModelRole role="visual" />
      <fieldset>
        <legend>Model data</legend>
        <div className="form-grid">
          <SelectField path="models.retention" label="Keep model inputs and outputs" options={['full', 'metadata_only', 'none']} />
          <NumberField path="models.maxRetries" label="Retries" step="1" min={0} max={3} />
        </div>
      </fieldset>
    </>
  );
}

export function Retention() {
  return (
    <fieldset>
      <legend>Retention (days)</legend>
      <div className="form-grid">
        <NumberField path="retention.screenshotsDays" label="Screenshots" step="1" min={1} />
        <NumberField path="retention.domDays" label="DOM and accessibility" step="1" min={1} />
        <NumberField path="retention.performanceDays" label="Performance" step="1" min={1} />
        <NumberField path="retention.modelIoDays" label="Model inputs and outputs" step="1" min={1} />
        <NumberField path="retention.auditDays" label="Audit log" step="1" min={90} hint="Never below 90." />
      </div>
    </fieldset>
  );
}

export function Budgets() {
  const f = useForm();
  const prices = f.get('budgets.prices') as RepoConfig['budgets']['prices'];
  return (
    <>
      <fieldset>
        <legend>Budgets (USD)</legend>
        <div className="form-grid">
          <NumberField path="budgets.perReviewUsd" label="Per review" step="0.01" min={0} />
          <NumberField path="budgets.perRepositoryMonthlyUsd" label="Per repository, monthly" step="1" min={0} />
          <NumberField path="budgets.perInstallationMonthlyUsd" label="Per installation, monthly" step="1" min={0} />
        </div>
        <p className="small muted">A warning appears at 80% of any budget, counting reserved spend. Work that would exceed a budget is not started.</p>
      </fieldset>
      <fieldset>
        <legend>Limits</legend>
        <div className="form-grid">
          <NumberField path="budgets.limits.maxScenarios" label="Scenarios per review" step="1" min={1} max={200} />
          <NumberField path="budgets.limits.maxViewports" label="Viewports" step="1" min={1} max={10} />
          <NumberField path="budgets.limits.maxPerformanceRoutes" label="Performance routes" step="1" min={0} max={50} />
          <NumberField path="budgets.limits.maxDurationMinutes" label="Duration (minutes)" step="1" min={1} max={240} />
        </div>
      </fieldset>
      <fieldset>
        <legend>Price table</legend>
        <p className="small muted">{prices ? 'Prices checked on ' + prices.date + '.' : 'Not set in the configuration: the built-in price table applies; its date is shown on the usage page.'}</p>
      </fieldset>
    </>
  );
}

function SecretForm({ p, repository, readOnly }: { p: AuthProfileView; repository: string; readOnly: boolean }) {
  const client = useQueryClient();
  const [pairs, setPairs] = useState<{ k: string; v: string }[]>([
    { k: 'username', v: '' },
    { k: 'password', v: '' },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const put = useMutation({
    mutationFn: () =>
      sendJson<AuthProfileView>('PUT', repoPath(repository) + '/auth-profiles/' + p.environment + '/' + encodeURIComponent(p.profileId), {
        credentials: Object.fromEntries(pairs.filter((x) => x.k).map((x) => [x.k, x.v])),
      }),
    onSuccess: () => {
      setPairs((ps) => ps.map((x) => ({ ...x, v: '' })));
      setError(null);
      setSaved(true);
      void client.invalidateQueries({ queryKey: keys.authProfiles(repository) });
    },
    onError: (e) => setError(isApiFailure(e) ? e.message + ' (' + e.code + ')' : 'The secret could not be stored.'),
  });
  return (
    <form
      className="stack"
      style={{ gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        put.mutate();
      }}
    >
      {pairs.map((x, i) => (
        <div key={i} className="row-edit">
          <div className="row-fields">
            <input
              className="input mono"
              aria-label={'Credential name ' + (i + 1)}
              value={x.k}
              disabled={readOnly}
              onChange={(e) => setPairs(pairs.map((y, j) => (j === i ? { ...y, k: e.target.value } : y)))}
            />
            <input
              className="input mono"
              type="password"
              autoComplete="new-password"
              aria-label={'Value of ' + (x.k || 'credential ' + (i + 1))}
              value={x.v}
              disabled={readOnly}
              placeholder="write-only"
              onChange={(e) => setPairs(pairs.map((y, j) => (j === i ? { ...y, v: e.target.value } : y)))}
            />
          </div>
          <button type="button" className="btn small" disabled={readOnly} onClick={() => setPairs(pairs.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      <div className="btn-row">
        <button type="button" className="btn small" disabled={readOnly} onClick={() => setPairs([...pairs, { k: '', v: '' }])}>
          Add field
        </button>
        <button type="submit" className="btn small primary" disabled={readOnly || put.isPending || pairs.every((x) => !x.v)}>
          {p.secretSetAt ? 'Replace secret' : 'Store secret'}
        </button>
        {saved && <span className="small muted">Stored. The value is not shown again.</span>}
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function AuthProfiles({ repository }: { repository: string }) {
  const f = useForm();
  const profiles = useAuthProfiles(repository);
  return (
    <fieldset>
      <legend>Authentication profiles</legend>
      <p className="small muted">Profiles are declared in the configuration file. Their secrets are write-only: stored encrypted, never returned, never shown.</p>
      {profiles.isPending && <SkeletonRows rows={2} />}
      {profiles.error && <ErrorPanel error={profiles.error} retry={() => void profiles.refetch()} />}
      {profiles.data?.length === 0 && <p className="muted">No authentication profiles are configured.</p>}
      <ul className="ruled">
        {profiles.data?.map((p) => (
          <li key={p.environment + p.profileId} className="stack" style={{ gap: 8 }}>
            <div className="btn-row">
              <b className="mono">{p.profileId}</b>
              <span className="tag">{p.environment}</span>
              <span className="tag">{p.mode.replace(/_/g, ' ')}</span>
              {p.readOnly && <span className="tag">read-only identity</span>}
              <span className="small" data-testid="secret-status">
                {p.secretSetAt ? 'Secret set on ' + dateOnly(p.secretSetAt) : <span className="tone-caution">No secret stored</span>}
              </span>
            </div>
            <p className="mono small muted">{p.origins.join(', ')}</p>
            {p.mode === 'authenticated' && <SecretForm p={p} repository={repository} readOnly={f.readOnly} />}
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

export function Tokens({ repository, enabled }: { repository: string; enabled: boolean }) {
  const client = useQueryClient();
  const tokens = useTokens(repository, enabled);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['read', 'review']);
  const [created, setCreated] = useState<CreateTokenResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => sendJson<CreateTokenResponse>('POST', repoPath(repository) + '/tokens', { name: name.trim(), scopes }),
    onSuccess: (r) => {
      setCreated(r);
      setName('');
      setError(null);
      void client.invalidateQueries({ queryKey: keys.tokens(repository) });
    },
    onError: (e) => setError(isApiFailure(e) ? e.message + ' (' + e.code + ')' : 'The token could not be created.'),
  });
  const revoke = useMutation({
    mutationFn: (t: ApiTokenView) => sendJson('DELETE', repoPath(repository) + '/tokens/' + encodeURIComponent(t.id)),
    onSuccess: () => void client.invalidateQueries({ queryKey: keys.tokens(repository) }),
    onError: (e) => setError(isApiFailure(e) ? e.message + ' (' + e.code + ')' : 'The token could not be revoked.'),
  });
  if (!enabled) {
    return (
      <fieldset>
        <legend>API tokens</legend>
        <p className="muted">API tokens are managed by maintainers signed in to the dashboard. You can see that they exist only with that permission.</p>
      </fieldset>
    );
  }
  return (
    <fieldset>
      <legend>API tokens</legend>
      <p className="small muted">For the CLI and the MCP server. A token is valid for this repository only, with the scopes it is given.</p>
      {created && (
        <div className="notice warn" role="status" data-testid="token-secret">
          <div className="grow">
            <div className="notice-title">Copy this token now. It is shown once.</div>
            <code className="break">{created.secret}</code>
          </div>
          <CopyButton text={created.secret} />
        </div>
      )}
      <form
        className="row-edit"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <div className="row-fields">
          <div className="field">
            <label htmlFor="tok-name">Name</label>
            <input id="tok-name" className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="ci" />
          </div>
          <fieldset className="field multi">
            <legend className="field-label">Scopes</legend>
            <div className="btn-row">
              {['read', 'review', 'approve'].map((s) => (
                <label key={s} className="check">
                  <input type="checkbox" checked={scopes.includes(s)} onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))} />
                  <span className="mono small">{s}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        <button type="submit" className="btn primary" disabled={!name.trim() || scopes.length === 0 || create.isPending} style={{ alignSelf: 'end' }}>
          Create token
        </button>
      </form>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {tokens.isPending && <SkeletonRows rows={2} />}
      {tokens.error && <ErrorPanel error={tokens.error} retry={() => void tokens.refetch()} />}
      {tokens.data && tokens.data.length === 0 && <p className="muted small">No tokens.</p>}
      {tokens.data && tokens.data.length > 0 && (
        <div className="table-wrap" tabIndex={0}>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Scopes</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((t) => (
                <tr key={t.id}>
                  <td>
                    {t.name} <span className="mono small muted">{t.id}</span>
                  </td>
                  <td className="mono small">{t.scopes.join(', ')}</td>
                  <td className="mono small">{dateTime(t.createdAt)}</td>
                  <td className="mono small">{t.lastUsedAt ? dateTime(t.lastUsedAt) : 'never'}</td>
                  <td className="right">
                    {t.revokedAt ? (
                      <span className="tag">revoked {dateOnly(t.revokedAt)}</span>
                    ) : (
                      <button type="button" className="btn small danger" onClick={() => revoke.mutate(t)} disabled={revoke.isPending}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </fieldset>
  );
}

/** The statement the setting carries wherever it is offered (AUTHZ-008). */
export const PRECAPTURE_STATEMENT = 'Pre-capture executes against production before and independently of pull-request approval.';

/**
 * AUTHZ-008: capture production baselines when the default branch deploys. Off by default; turning it on or
 * off needs maintainer permission and is audited. Held by the deployment, not the configuration file.
 */
export function Precapture({ repository, enabled: canChange, reason }: { repository: string; enabled: boolean; reason: string }) {
  const client = useQueryClient();
  const settings = useRepoSettings(repository);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (enabled: boolean) => sendJson<RepoSettings>('PUT', repoPath(repository) + '/settings/precapture', { enabled }),
    onSuccess: (r) => {
      setError(null);
      setConfirm(false);
      client.setQueryData(keys.repoSettings(repository), r);
      void client.invalidateQueries({ queryKey: keys.audit(repository) });
    },
    onError: (e) => {
      setConfirm(false);
      setError(isApiFailure(e) ? e.message + ' (HTTP ' + e.status + ' · ' + e.code + ')' : 'The setting could not be changed.');
    },
  });
  const p = settings.data?.precapture;
  return (
    <fieldset data-testid="precapture">
      <legend>Production pre-capture</legend>
      <div className="precapture-statement" data-testid="precapture-statement">
        <p>
          <strong>{PRECAPTURE_STATEMENT}</strong>
        </p>
        <p className="small muted">
          When on, each deploy of the default branch runs the configured production scenarios at the deployed commit, under the production guard and within the budget, so a later review whose
          production is that commit can reuse those captures. It never runs preview deployments or pull-request code. Off by default; turning it on or off needs maintainer permission and is recorded
          in the audit log.
        </p>
      </div>
      {settings.isPending && <SkeletonRows rows={1} label="Loading the pre-capture setting" />}
      {settings.error && (
        <ErrorPanel
          error={settings.error}
          retry={() => void settings.refetch()}
          title={isApiFailure(settings.error) && settings.error.forbidden ? 'You are not authorised to see this setting' : undefined}
        />
      )}
      {p && (
        <div className="field">
          <label className="check">
            <input
              type="checkbox"
              role="switch"
              checked={p.enabled}
              disabled={!canChange || change.isPending}
              aria-describedby="precapture-state"
              onChange={(e) => (e.target.checked ? setConfirm(true) : change.mutate(false))}
              data-testid="precapture-toggle"
            />
            <span>Capture production when the default branch deploys</span>
          </label>
          <span className="hint" id="precapture-state" data-testid="precapture-state">
            {p.enabled ? 'On' : 'Off'}
            {p.changedBy && p.changedAt ? ' · last changed by ' + p.changedBy + ' on ' + dateTime(p.changedAt) : ' · never changed (off by default)'}
          </span>
          {!canChange && <span className="hint">{reason}</span>}
        </div>
      )}
      {error && (
        <p className="err" role="alert" data-testid="precapture-error">
          {error}
        </p>
      )}
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Turn on production pre-capture"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(false)}>
              Keep it off
            </button>
            <button type="button" className="btn primary" disabled={change.isPending} onClick={() => change.mutate(true)}>
              Turn on pre-capture
            </button>
          </>
        }
      >
        <p>
          <strong>{PRECAPTURE_STATEMENT}</strong>
        </p>
        <p className="small muted">
          From the next deploy of the default branch, configured production scenarios run at the deployed commit without anyone approving a pull request. The change is recorded in the audit log under
          your name.
        </p>
      </Dialog>
    </fieldset>
  );
}
