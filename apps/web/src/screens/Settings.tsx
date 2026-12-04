import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { NavLink, useParams } from 'react-router';
import type { ConfigResponse, ValidateConfigResponse } from '@yomorai/schemas';
import { isApiFailure, repoPath, sendJson } from '../api/client.ts';
import { keys, useConfig } from '../api/queries.ts';
import { CopyButton, ErrorPanel, Notice, PageHead, SkeletonRows } from '../components/ui.tsx';
import { dateTime } from '../lib/format.ts';
import { useRepoName, useRights } from '../lib/repo.ts';
import { toYaml } from '../lib/yaml.ts';
import { Form, type FormCtx } from './settings/fields.tsx';
import { SETTINGS_SECTIONS, type SectionId } from './settings/sections.ts';
import { Analysis, AuthProfiles, Budgets, Environments, General, Precapture, Retention, Routes, Tokens, Trust } from './settings/Sections.tsx';

/** DASH-013: the models section and its catalogue are downloaded when the section is opened. */
const Models = lazy(() => import('./settings/Models.tsx'));

type Issue = { path: string; message: string };

const getAt = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);

function setAt(obj: unknown, parts: string[], value: unknown): unknown {
  const [k, ...rest] = parts;
  if (k === undefined) return value;
  const isIndex = /^\d+$/.test(k);
  const base: Record<string, unknown> | unknown[] = Array.isArray(obj) ? [...obj] : obj && typeof obj === 'object' ? { ...(obj as Record<string, unknown>) } : isIndex ? [] : {};
  const child = (base as Record<string, unknown>)[k];
  const next = setAt(child, rest, value);
  if (next === undefined && !Array.isArray(base)) delete (base as Record<string, unknown>)[k];
  else (base as Record<string, unknown>)[k] = next;
  return base;
}

/** A section's slice of the configuration, for the YAML pane. */
function slice(config: unknown, keysOf: readonly string[]): unknown {
  if (!keysOf.length) return config;
  return Object.fromEntries(keysOf.map((k) => [k, (config as Record<string, unknown>)[k]]).filter(([, v]) => v !== undefined));
}

export function Settings() {
  const repository = useRepoName();
  const { section = 'general' } = useParams();
  const rights = useRights(repository);
  const config = useConfig(repository);
  const client = useQueryClient();
  const [draft, setDraft] = useState<unknown>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [validating, setValidating] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const current = SETTINGS_SECTIONS.find((s) => s.id === section) ?? SETTINGS_SECTIONS[0];
  const readOnly = !rights.settings;

  useEffect(() => {
    if (config.data && draft === null) setDraft(structuredClone(config.data.config));
  }, [config.data, draft]);
  const dirty = useMemo(() => draft !== null && config.data && JSON.stringify(draft) !== JSON.stringify(config.data.config), [draft, config.data]);

  // Validate the draft against the server's schema shortly after each change (DASH-002).
  const seq = useRef(0);
  useEffect(() => {
    if (!dirty || readOnly) {
      if (!dirty) setIssues([]);
      return;
    }
    const n = ++seq.current;
    setValidating(true);
    const t = setTimeout(() => {
      sendJson<ValidateConfigResponse>('POST', repoPath(repository) + '/config/validate', { config: draft })
        .then((r) => {
          if (n === seq.current) setIssues(r.ok ? [] : r.issues);
        })
        .catch((e: unknown) => {
          if (n === seq.current) setIssues([{ path: '', message: isApiFailure(e) ? e.message : 'Validation could not be run.' }]);
        })
        .finally(() => n === seq.current && setValidating(false));
    }, 350);
    return () => clearTimeout(t);
  }, [draft, dirty, readOnly, repository]);

  const save = useMutation({
    mutationFn: () => sendJson<ConfigResponse>('PUT', repoPath(repository) + '/config', { config: draft }),
    onSuccess: (r) => {
      client.setQueryData(keys.config(repository), r);
      setDraft(structuredClone(r.config));
      setIssues([]);
      setSaveError(null);
      setSaved('Saved version ' + r.version + '.');
      void client.invalidateQueries({ queryKey: keys.repo(repository) });
      // DASH-013: the models in effect follow the saved configuration.
      void client.invalidateQueries({ queryKey: keys.models(repository) });
    },
    onError: (e) => {
      setSaved(null);
      if (isApiFailure(e) && e.issues.length) setIssues(e.issues);
      setSaveError(isApiFailure(e) ? e.message + ' (HTTP ' + e.status + ' · ' + e.code + ')' : 'The configuration could not be saved.');
    },
  });

  const errors = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const i of issues) m.set(i.path, [...(m.get(i.path) ?? []), i.message]);
    return m;
  }, [issues]);
  const ctx: FormCtx = {
    get: (p) => getAt(draft, p),
    set: (p, v) => {
      setSaved(null);
      setDraft((d: unknown) => setAt(d, p.split('.'), v));
    },
    errors,
    readOnly,
  };

  const yaml = draft === null ? '' : !dirty && config.data ? config.data.yaml : toYaml(draft);
  const sectionYaml = draft === null ? '' : current.keys.length ? toYaml(slice(draft, current.keys)) : '';
  const sectionIssues = issues.filter((i) => current.keys.some((k) => i.path === k || i.path.startsWith(k + '.')));
  const otherIssues = issues.filter((i) => !sectionIssues.includes(i));

  const body = () => {
    switch (current.id as SectionId) {
      case 'general':
        return <General />;
      case 'trust':
        return <Trust />;
      case 'environments':
        return <Environments />;
      case 'routes':
        return <Routes />;
      case 'auth':
        return <AuthProfiles repository={repository} />;
      case 'analysis':
        return <Analysis />;
      case 'models':
        return (
          <Suspense fallback={<SkeletonRows rows={6} label="Loading the models section" />}>
            <Models repository={repository} saved={config.data?.config.models as Record<string, unknown> | undefined} />
          </Suspense>
        );
      case 'retention':
        return <Retention />;
      case 'budgets':
        return <Budgets />;
      case 'tokens':
        return <Tokens repository={repository} enabled={rights.settings} />;
      case 'precapture':
        return null;
    }
  };

  return (
    <div className="page">
      <PageHead
        title="Settings"
        meta={
          config.data ? (
            <span>
              Configuration version <span className="mono">{config.data.version}</span> saved by <span className="mono">{config.data.author}</span> on {dateTime(config.data.savedAt)}
            </span>
          ) : null
        }
      />
      {rights.loaded && readOnly && !config.error && (
        <div style={{ marginBottom: 16 }} data-testid="read-only-notice">
          <Notice title="Read only">
            {rights.reason || 'Settings are changed only by maintainers signed in to the dashboard.'} Values are shown; every control that changes them is disabled, and the server refuses changes from
            you.
          </Notice>
        </div>
      )}
      <div className="settings">
        <nav className="settings-nav" aria-label="Settings sections">
          {SETTINGS_SECTIONS.map((s) => (
            <NavLink key={s.id} to={'/' + repository + '/settings/' + s.id}>
              {s.title}
            </NavLink>
          ))}
        </nav>
        {current.id === 'precapture' ? (
          <div className="settings-form">
            <Precapture repository={repository} enabled={rights.loaded && rights.settings} reason={rights.reason || 'Settings are changed only by maintainers signed in to the dashboard.'} />
          </div>
        ) : (
          <div>
            {config.isPending && <SkeletonRows rows={6} label="Loading configuration" />}
            {config.error && (
              <ErrorPanel
                error={config.error}
                retry={() => void config.refetch()}
                title={
                  isApiFailure(config.error) && config.error.notFound
                    ? 'This repository has no configuration yet'
                    : isApiFailure(config.error) && config.error.forbidden
                      ? 'You are not authorised to see these settings'
                      : undefined
                }
              />
            )}
            {draft !== null && (
              <Form.Provider value={ctx}>
                <div className="settings-body">
                  <form
                    className="settings-form"
                    aria-labelledby="section-h"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!readOnly) save.mutate();
                    }}
                  >
                    <h2 id="section-h" className="sr-only">
                      {current.title}
                    </h2>
                    {body()}
                    {current.id !== 'tokens' && current.id !== 'auth' && (
                      <div className="save-bar">
                        <button type="submit" className="btn primary" disabled={readOnly || !dirty || save.isPending} data-testid="save-config">
                          Save configuration
                        </button>
                        <button type="button" className="btn" disabled={readOnly || !dirty} onClick={() => setDraft(structuredClone(config.data!.config))}>
                          Discard changes
                        </button>
                        <span className="small muted" aria-live="polite">
                          {readOnly
                            ? 'Read only'
                            : validating
                              ? 'Validating…'
                              : dirty
                                ? issues.length
                                  ? issues.length + ' problem' + (issues.length === 1 ? '' : 's')
                                  : 'Valid · not saved'
                                : (saved ?? 'No changes')}
                        </span>
                        {saveError && (
                          <span className="err" role="alert">
                            {saveError}
                          </span>
                        )}
                        {otherIssues.length > 0 && (
                          <ul className="issue-list" style={{ flexBasis: '100%' }}>
                            {otherIssues.map((i, n) => (
                              <li key={n}>
                                <code>{i.path || '(root)'}</code> {i.message}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </form>
                  {current.id !== 'tokens' && (
                    <aside className="yaml-pane" aria-label="Equivalent yomorai.config.yaml">
                      <div className="section-title">
                        <span>yomorai.config.yaml {dirty ? '· draft' : ''}</span>
                        <CopyButton text={yaml} label="Copy file" />
                      </div>
                      <pre className="code-block" tabIndex={0} data-testid="yaml">
                        {sectionYaml || yaml}
                      </pre>
                      {sectionYaml && (
                        <details>
                          <summary className="small muted">Whole file</summary>
                          <pre className="code-block" tabIndex={0}>
                            {yaml}
                          </pre>
                        </details>
                      )}
                    </aside>
                  )}
                </div>
              </Form.Provider>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
