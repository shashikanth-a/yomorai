import { useId, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { CatalogueModel, EffectiveModelRole, ModelSettingRole, ModelSettingsResponse, ModelTestResponse, ResolvedProfileView } from '@yomorai/schemas/light';
import { isApiFailure, repoPath, sendJson } from '../../api/client.ts';
import { useModelSettings } from '../../api/queries.ts';
import { ErrorPanel, SkeletonRows } from '../../components/ui.tsx';
import { NumberField, SelectField, TextField, errorsAt, useForm } from './fields.tsx';

/**
 * DASH-013, DASH-014: the models section. Each role shows the model in effect and where it comes from, a choice
 * from the documented models or a custom one (with its price), a fallback, per-call settings and a test.
 * Loaded on demand, so the rest of the dashboard does not carry it.
 */

type Ref = { provider: 'workers-ai' | 'deepseek' | 'openai-compatible'; model: string; endpoint?: string; apiKeySecret?: string };
type RoleDraft = Ref & { maxOutputTokens?: number; fallback?: Ref };
type Price = { inputPerMTok: number; outputPerMTok: number };
type Prices = { date: string; browserHourUsd: number; perfRunnerHourUsd: number; storageGbMonthUsd: number; models: Record<string, Price> };

const PROVIDERS = ['workers-ai', 'deepseek', 'openai-compatible'] as const;
const ROLE_INFO: Record<ModelSettingRole, { title: string; does: string }> = {
  reasoning: { title: 'Reasoning model', does: 'Reads the pull request’s intent and proposes how each difference is classified; deterministic rules decide.' },
  visual: { title: 'Visual model', does: 'Describes visual differences in words. Needs image input.' },
  linker: { title: 'Linker model', does: 'Proposes links from differences still unlinked to intent items; code verifies every quote.' },
  judge: { title: 'Judge model', does: 'Scores reviews in evaluations. Its family must differ from the reasoning model’s.' },
};
const SOURCE_LABEL: Record<EffectiveModelRole['source'], string> = { configured: 'configured', plan_default: 'plan default', derived: 'from reasoning model', none: 'not set' };
const SITE_LABEL: Record<string, string> = {
  intent: 'Intent',
  classify: 'Classification',
  repair: 'Repair retries',
  fallback: 'Fallback model calls',
  draft: 'Drafting',
  visual: 'Visual descriptions',
  judge: 'Judging',
  intent_link: 'Intent links',
};

const money = (n: number): string => '$' + (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2));
const priceText = (p: { inputPerMTok: number; outputPerMTok: number } | null | undefined): string => (p ? money(p.inputPerMTok) + ' in · ' + money(p.outputPerMTok) + ' out per M tokens' : 'no price');
const imageText = (v: boolean | null): string => (v === true ? 'Text and images' : v === false ? 'Text only' : 'Text only (image input not documented)');
const today = (): string => new Date().toISOString().slice(0, 10);

/** Draft value of a role, without empty strings. */
const refOf = (v: unknown): RoleDraft | undefined => (v && typeof v === 'object' && typeof (v as Ref).model === 'string' ? (v as RoleDraft) : undefined);

export function Models({ repository, saved }: { repository: string; saved: Record<string, unknown> | undefined }) {
  const settings = useModelSettings(repository);
  const f = useForm();
  if (settings.isPending) return <SkeletonRows rows={6} label="Loading the models in effect" />;
  if (settings.error) return <ErrorPanel error={settings.error} retry={() => void settings.refetch()} title="The models in effect could not be read" />;
  const s = settings.data;
  const draftVisual = refOf(f.get('models.visual'));
  const draftReasoning = refOf(f.get('models.reasoning'));
  return (
    <>
      <PlanNote s={s} configuresOwn={Boolean(draftVisual || draftReasoning)} />
      {(['reasoning', 'visual', 'linker', 'judge'] as const).map((role) => (
        <RoleSection key={role} role={role} s={s} repository={repository} saved={refOf(saved?.[role])} />
      ))}
      <fieldset>
        <legend>Model data</legend>
        <div className="form-grid models-grid">
          <SelectField path="models.retention" label="Keep model inputs and outputs" options={['full', 'metadata_only', 'none']} />
          <NumberField path="models.maxRetries" label="Retries" step="1" min={0} max={3} hint="Attempts after the first, unless a call sets its own." />
        </div>
      </fieldset>
    </>
  );
}

function PlanNote({ s, configuresOwn }: { s: ModelSettingsResponse; configuresOwn: boolean }) {
  if (!s.plan) {
    return (
      <p className="small muted" data-testid="plan-note">
        This deployment has no plan with default models: a role runs only with a model configured here. Prices are from the table of {s.priceTable.date}.
      </p>
    );
  }
  return (
    <p className="small muted" data-testid="plan-note">
      This deployment runs the <b>{s.plan}</b> plan. While the repository configures neither a reasoning nor a visual model, reviews use the plan’s default models shown below.
      {configuresOwn ? ' Configuring either one turns the plan’s reasoning, visual and judge defaults off; the linker still defaults.' : ''} Prices are from the table of {s.priceTable.date}.
    </p>
  );
}

type Mode = 'default' | 'catalogue' | 'custom';

function RoleSection({ role, s, repository, saved }: { role: ModelSettingRole; s: ModelSettingsResponse; repository: string; saved: RoleDraft | undefined }) {
  const f = useForm();
  const id = useId();
  const base = 'models.' + role;
  const draft = refOf(f.get(base));
  const effective = s.roles.find((r) => r.role === role)!;
  const inCatalogue = (m: string) => s.catalogue.find((c) => c.id === m);
  const [customChosen, setCustomChosen] = useState(false);
  const mode: Mode = !draft ? 'default' : !customChosen && inCatalogue(draft.model) && !draft.endpoint ? 'catalogue' : 'custom';
  const choices = s.catalogue.filter((c) => !c.unverified && (role !== 'visual' || c.imageInput !== false));
  const keepExtras = (d: RoleDraft | undefined): Partial<RoleDraft> =>
    role === 'judge' || !d ? {} : { ...(d.maxOutputTokens !== undefined ? { maxOutputTokens: d.maxOutputTokens } : {}), ...(d.fallback ? { fallback: d.fallback } : {}) };
  const setMode = (m: Mode) => {
    setCustomChosen(m === 'custom');
    if (m === 'default') f.set(base, undefined);
    else if (m === 'catalogue') {
      const first = (draft && inCatalogue(draft.model)) ?? (effective.model && inCatalogue(effective.model.model)) ?? choices[0]!;
      f.set(base, { provider: first.provider, model: first.id, ...keepExtras(draft) });
    } else
      f.set(base, {
        provider: draft?.provider ?? 'openai-compatible',
        model: draft?.model ?? '',
        ...(draft?.endpoint ? { endpoint: draft.endpoint } : {}),
        ...(draft?.apiKeySecret ? { apiKeySecret: draft.apiKeySecret } : {}),
        ...keepExtras(draft),
      });
  };
  const modelId = draft?.model ?? effective.model?.model ?? null;
  const facts = modelId ? inCatalogue(modelId) : undefined;
  const unsaved = JSON.stringify(draft ?? null) !== JSON.stringify(saved ?? null);
  const defaultLabel = role === 'linker' ? (s.plan ? 'Plan default' : 'Reasoning model') : s.plan ? 'Plan default' : 'Not set';

  return (
    <fieldset data-testid={'model-role-' + role} aria-describedby={id + '-does'}>
      <legend>{ROLE_INFO[role].title}</legend>
      <p id={id + '-does'} className="small muted">
        {ROLE_INFO[role].does}
      </p>
      <InEffect effective={effective} unsaved={unsaved} />
      <fieldset className="field multi">
        <legend className="field-label">Model for this role</legend>
        <div className="btn-row" role="radiogroup" aria-label={ROLE_INFO[role].title + ': where the model comes from'}>
          {(['default', 'catalogue', 'custom'] as const).map((m) => (
            <label key={m} className="check">
              <input type="radio" name={id + '-mode'} value={m} checked={mode === m} disabled={f.readOnly} onChange={() => setMode(m)} data-testid={role + '-mode-' + m} />
              <span>{m === 'default' ? defaultLabel : m === 'catalogue' ? 'Documented model' : 'Custom model'}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'catalogue' && draft && <CataloguePicker role={role} draft={draft} choices={choices} set={(c) => f.set(base, { provider: c.provider, model: c.id, ...keepExtras(draft) })} />}
      {mode === 'custom' && draft && <CustomModel base={base} s={s} />}
      {facts && <Facts c={facts} />}
      {role !== 'judge' && draft && <Fallback base={base} s={s} />}
      <Advanced role={role} s={s} modelId={modelId} draft={draft} effective={effective} />
      <TestButton role={role} s={s} repository={repository} target={draft ?? effective.model ?? undefined} />
    </fieldset>
  );
}

function InEffect({ effective, unsaved }: { effective: EffectiveModelRole; unsaved: boolean }) {
  const none = effective.role === 'reasoning' ? 'No model: findings are classified by deterministic rules alone.' : 'No model: this role does not run.';
  const m = effective.model;
  return (
    <div className="model-effect" data-testid="in-effect">
      <span className="small muted">In effect</span>
      {m ? (
        <span className="mono small break" data-testid="in-effect-model">
          {m.model}
        </span>
      ) : (
        <span className="small">{none}</span>
      )}
      <span className={'tag' + (effective.source === 'configured' ? ' intended' : '')} data-testid="source-badge">
        {SOURCE_LABEL[effective.source]}
      </span>
      {m && <span className="small muted">{m.provider}</span>}
      {m && (
        <span className={'small' + (effective.price ? ' muted' : ' tone-caution')} data-testid="in-effect-price">
          {effective.price ? priceText(effective.price) : 'no price: calls are refused (unpriced_operation)'}
        </span>
      )}
      {effective.fallback && <span className="small muted">fallback {effective.fallback.model}</span>}
      {unsaved && <span className="tag caution">changed · not saved</span>}
    </div>
  );
}

function CataloguePicker({ role, draft, choices, set }: { role: ModelSettingRole; draft: RoleDraft; choices: CatalogueModel[]; set: (c: CatalogueModel) => void }) {
  const f = useForm();
  const id = useId();
  const errs = errorsAt(f.errors, 'models.' + role, true);
  return (
    <div className="field">
      <label htmlFor={id}>Documented model</label>
      <select
        id={id}
        className="select"
        value={draft.model}
        disabled={f.readOnly}
        data-testid={role + '-catalogue'}
        onChange={(e) => {
          const c = choices.find((x) => x.id === e.target.value);
          if (c) set(c);
        }}
      >
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.id} · {c.price ? money(c.price.inputPerMTok) + '/' + money(c.price.outputPerMTok) : 'no price'} · {c.imageInput ? 'images' : 'text'} · {c.efforts.join('/')}
          </option>
        ))}
      </select>
      <span className="hint">Price per million input/output tokens, image input and reasoning levels.</span>
      {errs.length > 0 && (
        <span className="err" role="alert" data-testid="field-error">
          {errs.join(' ')}
        </span>
      )}
    </div>
  );
}

function Facts({ c }: { c: CatalogueModel }) {
  const sampling = c.sampling ? Object.entries(c.sampling).filter(([k]) => k !== 'source') : [];
  return (
    <dl className="kv compact" data-testid="model-facts">
      <dt>Family</dt>
      <dd>{c.family}</dd>
      <dt>Input</dt>
      <dd>{imageText(c.imageInput)}</dd>
      <dt>Reasoning</dt>
      <dd className="mono small">
        {c.efforts.join(' · ')}
        {c.defaultEffort ? ' (model default ' + c.defaultEffort + ')' : ''}
      </dd>
      <dt>Structured</dt>
      <dd className="mono small">{c.structuredOutput.join(' · ') || 'none documented'}</dd>
      <dt>Price</dt>
      <dd className={c.priced ? '' : 'tone-caution'}>
        {priceText(c.price)}
        {!c.priced && ' · not in the price table: calls are refused until a price is configured'}
      </dd>
      {sampling.length > 0 && (
        <>
          <dt>Sampling</dt>
          <dd className="mono small">recommended {sampling.map(([k, v]) => k + ' ' + String(v)).join(', ')}</dd>
        </>
      )}
      {c.paidOnly && (
        <>
          <dt>Plan</dt>
          <dd>needs a paid provider plan</dd>
        </>
      )}
    </dl>
  );
}

/** A custom model: provider, id, endpoint, key secret name, and its price under `budgets.prices`. */
function CustomModel({ base, s }: { base: string; s: ModelSettingsResponse }) {
  const f = useForm();
  const model = (f.get(base + '.model') as string | undefined) ?? '';
  const prices = f.get('budgets.prices') as Prices | undefined;
  const own = model ? prices?.models[model] : undefined;
  const known = s.catalogue.find((c) => c.id === model && c.priced);
  const setPrice = (k: keyof Price, v: number | undefined) => {
    if (!model) return;
    const next: Prices = prices ?? {
      date: today(),
      browserHourUsd: s.priceTable.browserHourUsd,
      perfRunnerHourUsd: s.priceTable.perfRunnerHourUsd,
      storageGbMonthUsd: s.priceTable.storageGbMonthUsd,
      models: {},
    };
    const current = next.models[model] ?? { inputPerMTok: 0, outputPerMTok: 0 };
    const models = { ...next.models };
    if (v === undefined && (k === 'inputPerMTok' ? current.outputPerMTok : current.inputPerMTok) === 0) delete models[model];
    else models[model] = { ...current, [k]: v ?? 0 };
    f.set('budgets.prices', { ...next, models });
  };
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="form-grid models-grid">
        <SelectField path={base + '.provider'} label="Provider" options={PROVIDERS} />
        <TextField path={base + '.model'} label="Model id" mono hint="As the provider names it. Availability is verified when a review runs." />
        <TextField path={base + '.endpoint'} label="Endpoint" mono placeholder="https://…" hint="Needed for openai-compatible." />
        <TextField path={base + '.apiKeySecret'} label="API key secret name" mono placeholder="MODEL_API_KEY" hint="The name of a deployment secret, never the key." />
      </div>
      <fieldset className="field multi">
        <legend className="field-label">Price (USD per million tokens)</legend>
        <div className="form-grid models-grid">
          <PriceInput label="Input" value={own?.inputPerMTok} disabled={!model} onChange={(v) => setPrice('inputPerMTok', v)} />
          <PriceInput label="Output" value={own?.outputPerMTok} disabled={!model} onChange={(v) => setPrice('outputPerMTok', v)} />
        </div>
        {model && !own && !known && (
          <div className="notice warn" role="status" data-testid="price-warning">
            <div className="grow">
              <div className="notice-title">No price for {model}</div>A model outside the price table is refused before any call (unpriced_operation). Give its prices here; they are saved under
              budgets.prices.
            </div>
          </div>
        )}
        {own && <span className="hint">Saved under budgets.prices (dated {prices?.date}).</span>}
      </fieldset>
    </div>
  );
}

function PriceInput({ label, value, onChange, disabled }: { label: string; value: number | undefined; onChange: (v: number | undefined) => void; disabled: boolean }) {
  const f = useForm();
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        className="input mono"
        step="any"
        min={0}
        value={value ?? ''}
        disabled={f.readOnly || disabled}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
        data-testid={'price-' + label.toLowerCase()}
      />
    </div>
  );
}

/** MODEL-011: a model used only when the role's own is unavailable through its attempts. */
function Fallback({ base, s }: { base: string; s: ModelSettingsResponse }) {
  const f = useForm();
  const id = useId();
  const path = base + '.fallback';
  const on = f.get(path) !== undefined;
  const listId = id + '-models';
  return (
    <div className="stack" style={{ gap: 10 }}>
      <label className="check">
        <input type="checkbox" checked={on} disabled={f.readOnly} onChange={(e) => f.set(path, e.target.checked ? { provider: 'workers-ai', model: '' } : undefined)} />
        <span>Use a fallback model when this one is unavailable</span>
      </label>
      {on && (
        <div className="form-grid models-grid">
          <SelectField path={path + '.provider'} label="Fallback provider" options={PROVIDERS} />
          <div className="field">
            <label htmlFor={id}>Fallback model</label>
            <input
              id={id}
              className="input mono"
              list={listId}
              value={(f.get(path + '.model') as string | undefined) ?? ''}
              disabled={f.readOnly}
              aria-invalid={errorsAt(f.errors, path + '.model').length > 0}
              data-path={path + '.model'}
              onChange={(e) => f.set(path + '.model', e.target.value)}
            />
            <datalist id={listId}>
              {s.catalogue.map((c) => (
                <option key={c.id} value={c.id} />
              ))}
            </datalist>
            {errorsAt(f.errors, path, true).length > 0 && (
              <span className="err" role="alert">
                {errorsAt(f.errors, path, true).join(' ')}
              </span>
            )}
          </div>
          <TextField path={path + '.endpoint'} label="Fallback endpoint" mono />
          <TextField path={path + '.apiKeySecret'} label="Fallback key secret name" mono />
        </div>
      )}
    </div>
  );
}

/** MODEL-014: per call site settings; what is left empty comes from the defaults shown as placeholders. */
function Advanced({ role, s, modelId, draft, effective }: { role: ModelSettingRole; s: ModelSettingsResponse; modelId: string | null; draft: RoleDraft | undefined; effective: EffectiveModelRole }) {
  const f = useForm();
  const sites = s.callSites.filter((c) => c.role === role && (c.callSite !== 'fallback' || draft?.fallback || effective.fallback));
  const facts = modelId ? s.catalogue.find((c) => c.id === modelId) : undefined;
  const efforts = facts?.efforts ?? ['none'];
  const modes = facts?.structuredOutput ?? ['json_object', 'none'];
  const accepts = (p: 'top_p' | 'top_k') => !facts?.samplingParameters || facts.samplingParameters.includes(p);
  const has = (k: string) => s.profileFields.includes(k);
  const set = Object.keys((f.get('models.profiles') as Record<string, unknown> | undefined) ?? {}).filter((k) => sites.some((x) => x.callSite === k)).length;
  if (sites.length === 0) return null;
  return (
    <details className="advanced" data-testid={role + '-advanced'}>
      <summary>Advanced: per-call settings{set > 0 ? ' (' + set + ' set)' : ''}</summary>
      <div className="stack" style={{ gap: 18, marginTop: 10 }}>
        <p className="small muted">
          Empty fields use the defaults shown. Reasoning effort offers only the levels {modelId ?? 'the model'} documents{facts ? '' : ' (none: no reasoning control is sent)'}.
        </p>
        {draft && 'maxOutputTokens' in draft && draft.maxOutputTokens !== undefined && (
          <div className="form-grid models-grid">
            <NumberField
              path={'models.' + role + '.maxOutputTokens'}
              label="Output limit for every call of this role"
              step="1"
              min={64}
              max={32000}
              hint="Overrides the measured per-call limits; clear it to use them."
            />
          </div>
        )}
        {sites.map(({ callSite }) => {
          const p = 'models.profiles.' + callSite;
          const resolved: ResolvedProfileView | undefined = effective.profiles.find((x) => x.callSite === callSite);
          const effortNow = f.get(p + '.effort') as string | undefined;
          return (
            <fieldset key={callSite} className="field multi" data-testid={'profile-' + callSite}>
              <legend className="field-label">
                {SITE_LABEL[callSite] ?? callSite} <span className="mono small muted">{callSite}</span>
              </legend>
              <div className="form-grid models-grid">
                <SelectField
                  path={p + '.effort'}
                  label="Reasoning effort"
                  options={effortNow && !efforts.includes(effortNow) ? [...efforts, effortNow] : efforts}
                  allowUnset={'Default (' + (efforts[0] ?? 'none') + ')'}
                />
                {has('temperature') && (
                  <ProfileNumber path={p + '.temperature'} label="Temperature" placeholder={String(resolved?.temperature ?? facts?.sampling?.temperature ?? 0)} step="0.05" min={0} max={2} />
                )}
                {has('topP') && accepts('top_p') && (
                  <ProfileNumber path={p + '.topP'} label="Top P" placeholder={facts?.sampling?.topP !== undefined ? String(facts.sampling.topP) : 'provider default'} step="0.05" min={0} max={1} />
                )}
                {has('topK') && accepts('top_k') && (
                  <ProfileNumber path={p + '.topK'} label="Top K" placeholder={facts?.sampling?.topK !== undefined ? String(facts.sampling.topK) : 'provider default'} step="1" min={1} />
                )}
                <ProfileNumber path={p + '.maxOutputTokens'} label="Max output tokens" placeholder={String(resolved?.maxOutputTokens ?? '')} step="1" min={64} max={32000} />
                <ProfileNumber path={p + '.timeoutMs'} label="Timeout (ms)" placeholder={String(resolved?.timeoutMs ?? '')} step="1000" min={1000} max={600000} />
                <SelectField
                  path={p + '.structuredOutput'}
                  label="Structured output"
                  options={modes}
                  allowUnset={'Default (' + (resolved?.structuredOutput ?? (modes.includes('json_schema') ? 'json_schema' : 'json_object')) + ')'}
                />
                <ProfileNumber path={p + '.retries'} label="Retries" placeholder={String(resolved?.retries ?? '')} step="1" min={0} max={3} />
              </div>
            </fieldset>
          );
        })}
      </div>
    </details>
  );
}

/** A number in a call profile, with the default it falls back to as its placeholder. */
function ProfileNumber({ path, label, placeholder, step, min, max }: { path: string; label: string; placeholder: string; step: string; min?: number; max?: number }) {
  const f = useForm();
  const id = useId();
  const errs = errorsAt(f.errors, path);
  const v = f.get(path);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        className="input mono"
        value={typeof v === 'number' ? v : ''}
        placeholder={placeholder}
        step={step}
        min={min}
        max={max}
        disabled={f.readOnly}
        aria-invalid={errs.length > 0}
        aria-describedby={errs.length ? id + '-e' : undefined}
        data-path={path}
        onChange={(e) => f.set(path, e.target.value === '' ? undefined : Number(e.target.value))}
      />
      {errs.length > 0 && (
        <span id={id + '-e'} className="err" role="alert" data-testid="field-error">
          {errs.join(' ')}
        </span>
      )}
    </div>
  );
}

/** DASH-014: one tiny request to the role's model with the deployment's keys. */
function TestButton({ role, s, repository, target }: { role: ModelSettingRole; s: ModelSettingsResponse; repository: string; target: Ref | undefined }) {
  const f = useForm();
  const prices = f.get('budgets.prices') as Prices | undefined;
  const test = useMutation({
    mutationFn: () => {
      const model: Ref = {
        provider: target!.provider,
        model: target!.model,
        ...(target!.endpoint ? { endpoint: target!.endpoint } : {}),
        ...(target!.apiKeySecret ? { apiKeySecret: target!.apiKeySecret } : {}),
      };
      const price = prices?.models[model.model];
      return sendJson<ModelTestResponse>('POST', repoPath(repository) + '/models/test', { role, model, ...(price ? { price } : {}) });
    },
  });
  const ready = Boolean(target?.model);
  let result: ReactNode = null;
  if (test.data) {
    const r = test.data;
    result = (
      <span className={r.ok ? 'tone-intended' : 'tone-caution'} data-testid="test-result">
        {r.ok ? 'Answered' : 'Failed'}
        {r.latencyMs !== null ? ' in ' + r.latencyMs + ' ms' : ''}
        {r.errorCode ? ' · ' + r.errorCode : ''}
        {r.ok && !r.validJson ? ' · reply was not the JSON asked for' : ''} · {r.message}
        {r.costMicros > 0 ? ' · cost $' + (r.costMicros / 1_000_000).toFixed(6) : ''}
      </span>
    );
  } else if (test.error) {
    result = (
      <span className="err" data-testid="test-result">
        {isApiFailure(test.error) ? test.error.message + ' (' + test.error.code + ')' : 'The test could not be run.'}
      </span>
    );
  }
  return (
    <div className="btn-row">
      <button
        type="button"
        className="btn small"
        disabled={f.readOnly || !ready || !s.testAvailable || test.isPending}
        onClick={() => test.mutate()}
        data-testid={role + '-test'}
        aria-describedby={role + '-test-note'}
      >
        {test.isPending ? 'Testing…' : 'Test ' + role + ' model'}
      </button>
      <span id={role + '-test-note'} className="small muted">
        {s.testAvailable
          ? 'Sends one tiny request' + (role === 'visual' ? ' with a 1-pixel image' : '') + ' with this deployment’s keys; it is charged to the budget.'
          : 'This deployment cannot test models from the dashboard.'}
      </span>
      <span className="small" role="status" aria-live="polite">
        {result}
      </span>
    </div>
  );
}

export default Models;
