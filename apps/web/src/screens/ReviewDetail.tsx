import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import type { EvidenceView, Finding, ReviewDetail, ReviewEvent, Scenario, StageRecord, StartReviewResponse } from '@yomorai/schemas';
import { getBlob, isApiFailure, repoPath, sendJson } from '../api/client.ts';
import { subscribeReviewEvents } from '../api/events.ts';
import { keys, useEvidenceImage, useFindings, useRepo, useReview, useReviewEvidence, useReviewSpend } from '../api/queries.ts';
import { Amount, Breakdown, ModelCalls, SPEND_CATEGORIES, SpendNotice } from '../components/Spend.tsx';
import { Cls, Dialog, ErrorPanel, Notice, ReviewState, Sha, SkeletonRows, severityTone, useAnnouncer, useNow } from '../components/ui.tsx';
import {
  CATEGORY_LABEL,
  CLASSIFICATIONS,
  CLASS_META,
  SEVERITIES,
  STAGE_LABEL,
  TERMINAL,
  age,
  dateOnly,
  dateTime,
  downloadBlob,
  duration,
  pct,
  prHeading,
  prLabel,
  sentence,
  sha7,
  usd,
  usdMicros,
} from '../lib/format.ts';
import { pick, supportedBy, viewportWidth } from '../lib/evidence.ts';
import { useRepoName, useRights } from '../lib/repo.ts';
import { ApproveButton } from './ReviewList.tsx';

type Live = { connected: boolean; lastUpdate: number };

/** Keeps the cached review current from the event stream; reports whether the stream is up. */
function useLiveReview(id: string, terminal: boolean, announce: (m: string) => void): Live {
  const client = useQueryClient();
  const [live, setLive] = useState<Live>({ connected: false, lastUpdate: Date.now() });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeReviewEvents(id, {
      onOpen: () => setLive({ connected: true, lastUpdate: Date.now() }),
      onClose: () => {
        setLive((l) => ({ ...l, connected: false }));
        // Reconnect with a pause; polling covers the gap.
        retry = setTimeout(() => setAttempt((a) => a + 1), 5_000);
      },
      onEvent: (event: ReviewEvent) => {
        setLive({ connected: true, lastUpdate: Date.now() });
        if (event.type === 'heartbeat') return;
        const prev = client.getQueryData<ReviewDetail>(keys.review(id));
        if (event.type === 'stage') {
          announce((STAGE_LABEL[event.stage] ?? event.stage) + ': ' + event.status + (event.errorCode ? ' (' + event.errorCode + ')' : ''));
          if (prev) {
            client.setQueryData<ReviewDetail>(keys.review(id), {
              ...prev,
              review: {
                ...prev.review,
                stages: prev.review.stages.map((s) =>
                  s.stage === event.stage ? { ...s, status: event.status as StageRecord['status'], attempts: event.attempt, errorCode: (event.errorCode as StageRecord['errorCode']) ?? null } : s,
                ),
              },
            });
          }
          return;
        }
        if (prev) {
          const finished = !TERMINAL.has(prev.review.state) && TERMINAL.has(event.review.state);
          client.setQueryData<ReviewDetail>(keys.review(id), {
            ...prev,
            review: event.review,
            summary: { ...prev.summary, state: event.review.state, partial: event.review.partial, updatedAt: event.review.updatedAt },
          });
          if (prev.review.state !== event.review.state) announce('Review ' + event.review.state.replace(/_/g, ' '));
          if (finished || event.review.stages.some((s, i) => s.status !== prev.review.stages[i]?.status && s.status === 'succeeded')) {
            void client.invalidateQueries({ queryKey: keys.review(id) });
            void client.invalidateQueries({ queryKey: keys.findings(id) });
            void client.invalidateQueries({ queryKey: keys.evidence(id) });
          }
        }
      },
    });
    return () => {
      stop();
      if (retry) clearTimeout(retry);
    };
  }, [id, client, announce, attempt, terminal]);
  return live;
}

const STAGE_GLYPH: Record<StageRecord['status'], { g: string; tone: string; label: string }> = {
  pending: { g: '○', tone: 'muted', label: 'pending' },
  running: { g: '◐', tone: 'text', label: 'running' },
  succeeded: { g: '✓', tone: 'text', label: 'succeeded' },
  failed: { g: '✕', tone: 'signal', label: 'failed' },
  skipped: { g: '–', tone: 'muted', label: 'skipped' },
};

function Timeline({ stages, live, terminal }: { stages: StageRecord[]; live: Live; terminal: boolean }) {
  const now = useNow(1000);
  const ago = Math.max(0, Math.round((now - live.lastUpdate) / 1000));
  return (
    <section aria-labelledby="run-h" className="run">
      <h2 id="run-h" className="section-title">
        <span>Run</span>
        {live.connected ? (
          <span className="live" data-testid="live-indicator">
            <span className="live-dot" aria-hidden="true" /> LIVE
          </span>
        ) : (
          <span className="live off" data-testid="live-indicator">
            {terminal ? 'final · ' : 'polling · '}updated {ago}s ago
          </span>
        )}
      </h2>
      <ol className="timeline" data-testid="timeline">
        {stages.map((s) => {
          const m = STAGE_GLYPH[s.status];
          return (
            <li key={s.stage} className={'tl-item tl-' + s.status} data-stage={s.stage} data-status={s.status}>
              <span className={'tl-glyph ' + (m.tone === 'text' ? '' : 'tone-' + m.tone)} aria-hidden="true">
                {m.g}
              </span>
              <div className="tl-main">
                <div className="tl-line">
                  <span className="tl-name">{STAGE_LABEL[s.stage] ?? s.stage}</span>
                  <span className="sr-only">: {m.label}</span>
                  <span className="tl-dur mono">{s.status === 'running' ? 'running' : duration(s.startedAt, s.endedAt)}</span>
                </div>
                {s.attempts > 1 && <div className="tl-sub mono">attempt {s.attempts}</div>}
                {s.status === 'failed' && (
                  <div className="tl-err">
                    <code>{s.errorCode ?? 'error'}</code> {s.message}
                  </div>
                )}
                {s.status === 'skipped' && s.message && <div className="tl-sub">{s.message}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function IntentBlock({ detail }: { detail: ReviewDetail }) {
  const intent = detail.intent;
  if (!intent) {
    const s = detail.review.stages.find((x) => x.stage === 'analyze_intent');
    return (
      <section aria-labelledby="intent-h" className="side-block">
        <h2 id="intent-h" className="section-title">
          Intent
        </h2>
        <p className="muted small">
          {s?.status === 'failed' ? 'Intent analysis failed: ' + (s.message ?? s.errorCode) : s?.status === 'skipped' ? 'Skipped: ' + (s.message ?? 'no reason recorded') : 'Not analysed yet.'}
        </p>
      </section>
    );
  }
  const intended = intent.items.filter((i) => i.kind !== 'must_remain_unchanged' && i.kind !== 'invariant');
  const unchanged = intent.items.filter((i) => i.kind === 'must_remain_unchanged' || i.kind === 'invariant');
  return (
    <section aria-labelledby="intent-h" className="side-block" data-testid="intent">
      <h2 id="intent-h" className="section-title">
        <span>Intent</span>
        <span className="mono" style={{ textTransform: 'none', letterSpacing: 0 }}>
          {intent.inferredBy.model ? 'inferred by ' + intent.inferredBy.model : 'deterministic'}
        </span>
      </h2>
      <p className="intent-summary serif">{intent.summary}</p>
      {intended.length > 0 && (
        <>
          <h3 className="label sub-h">Intended changes</h3>
          <ul className="intent-list">
            {intended.map((i) => (
              <li key={i.id}>
                <span className="mono intent-id">{i.id}</span>
                <span className="serif intent-text">{i.statement}</span>
                <span className="intent-basis mono">
                  {i.kind.replace(/_/g, ' ')} · from {i.basis}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {unchanged.length > 0 && (
        <details className="sub-details">
          <summary>
            <span className="label">Must stay unchanged</span> <span className="mono muted">{unchanged.length}</span>
          </summary>
          <ul className="intent-list">
            {unchanged.map((i) => (
              <li key={i.id}>
                <span className="mono intent-id">{i.id}</span>
                <span className="serif intent-text">{i.statement}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <h3 className="label sub-h">Uncertainty · {intent.uncertainty.level}</h3>
      {intent.uncertainty.reasons.length + intent.uncertainty.openQuestions.length === 0 ? (
        <p className="muted small">No reasons given.</p>
      ) : (
        <ul className="plain-list small">
          {intent.uncertainty.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
          {intent.uncertainty.openQuestions.map((q) => (
            <li key={q} className="muted">
              Open question: {q}
            </li>
          ))}
        </ul>
      )}
      {intent.affectedRoutes.length > 0 && (
        <>
          <h3 className="label sub-h">Affected routes</h3>
          <ul className="chips">
            {intent.affectedRoutes.map((r) => (
              <li key={r.path} className="mono small">
                {r.path} <span className={'tag' + (r.impact === 'direct' ? '' : ' caution')}>{r.impact}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {intent.suspiciousContent.length > 0 && (
        <Notice tone="warn" title="The pull request text tried to instruct the reviewer">
          <ul className="plain-list small">
            {intent.suspiciousContent.map((s, i) => (
              <li key={i}>
                {s.where}: <q>{s.excerpt}</q>
              </li>
            ))}
          </ul>
        </Notice>
      )}
    </section>
  );
}

const SCEN_STATUS: Record<Scenario['status'], string> = {
  planned: 'planned',
  compared: 'compared',
  preview_only: 'preview only',
  reduced_for_safety: 'reduced for safety',
  precondition_unavailable: 'precondition unavailable',
  not_authorized: 'not authorised',
  skipped_limit: 'skipped: limit',
  not_affected: 'not affected',
  per_route_limit: 'skipped: per-route limit',
  route_not_changed: 'skipped: route not changed',
  failed: 'failed',
  invalid: 'invalid',
};

function Coverage({ detail }: { detail: ReviewDetail }) {
  const run = detail.scenarios.filter((s) => s.status === 'compared' || s.status === 'reduced_for_safety' || s.status === 'preview_only');
  const skipped = detail.scenarios.filter((s) => !run.includes(s) && s.status !== 'planned');
  const previewOnly = detail.scenarios.filter((s) => s.productionStopBefore !== null || s.removedInProduction.length > 0);
  const cats = detail.report ? Object.entries(detail.report.categories) : [];
  return (
    <section aria-labelledby="cov-h" className="side-block" data-testid="coverage">
      <h2 id="cov-h" className="section-title">
        Coverage
      </h2>
      <dl className="cov-stats">
        <div>
          <dt>Scenarios run</dt>
          <dd className="mono">{run.length}</dd>
        </div>
        <div>
          <dt>Skipped</dt>
          <dd className="mono">{skipped.length}</dd>
        </div>
        <div>
          <dt>Evidence gaps</dt>
          <dd className={'mono' + (detail.evidenceGaps.length ? ' tone-caution' : '')}>{detail.evidenceGaps.length}</dd>
        </div>
      </dl>
      <h3 className="label sub-h">Scenarios</h3>
      {detail.scenarios.length === 0 ? (
        <p className="muted small">No scenarios planned yet.</p>
      ) : (
        <ul className="scen-list">
          {detail.scenarios.map((s) => (
            <li key={s.id}>
              <span className="trunc" title={s.name}>
                {s.name}
              </span>
              <span className={'tag' + (s.status === 'compared' ? '' : s.status === 'failed' || s.status === 'invalid' ? ' signal' : ' caution')}>{SCEN_STATUS[s.status]}</span>
              <span className="scen-meta mono">
                {s.route} · {s.viewport} · {s.sources.map((x) => x.replace(/_/g, ' ')).join(', ')}
              </span>
              {s.notes.map((n) => (
                <span key={n} className="scen-note">
                  {n}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      {previewOnly.length > 0 && (
        <>
          <h3 className="label sub-h">Preview-only steps</h3>
          <ul className="plain-list small">
            {previewOnly.map((s) => (
              <li key={s.id}>
                {s.name}: {s.productionStopBefore !== null ? 'production stops before step ' + (s.productionStopBefore + 1) : ''}
                {s.removedInProduction.length > 0 ? ' steps ' + s.removedInProduction.map((i) => i + 1).join(', ') + ' not run in production' : ''}
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="label sub-h">Evidence gaps</h3>
      {detail.evidenceGaps.length === 0 ? (
        <p className="muted small">None recorded.</p>
      ) : (
        <ul className="plain-list small" data-testid="gaps">
          {detail.evidenceGaps.map((g, i) => (
            <li key={i}>
              <span className="mono">{g.kind.replace(/_/g, ' ')}</span> · {g.environment} · {g.scenarioId}: {g.reason}
            </li>
          ))}
        </ul>
      )}
      {cats.length > 0 && (
        <>
          <h3 className="label sub-h">Analyses</h3>
          <ul className="cat-list small">
            {cats.map(([k, v]) => (
              <li key={k}>
                <span>{CATEGORY_LABEL[k] ?? k}</span>
                <span className={'mono' + (v.status === 'completed' ? '' : ' tone-caution')}>{v.status.replace(/_/g, ' ')}</span>
                {v.reason && <span className="cat-reason muted">{v.reason}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {detail.report && detail.report.maskedRegions.length > 0 && (
        <>
          <h3 className="label sub-h">Masked regions</h3>
          <ul className="plain-list small">
            {detail.report.maskedRegions.map((m, i) => (
              <li key={i}>
                <code>{m.selector}</code> · {m.viewport}: {m.reason}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** A 96px crop of the preview capture around the finding, or the fact that stands for it. */
function Thumb({ f, evidence }: { f: Finding; evidence: EvidenceView[] | undefined }) {
  const o = f.observation;
  const facts = o.facts as Record<string, unknown>;
  const at = { scenarioId: o.scenarioId, checkpoint: o.checkpoint };
  const shot = o.region && (f.category === 'visual' || f.category === 'dom') ? pick(evidence, 'screenshot', 'preview', at) : null;
  const img = useEvidenceImage(shot && shot.status === 'verified' ? shot : null);
  if (f.category === 'accessibility' && typeof facts.ruleId === 'string') {
    return (
      <div className="thumb thumb-text">
        <span className="mono">{facts.ruleId}</span>
        <span className="small muted">{String(facts.impact ?? '')}</span>
      </div>
    );
  }
  if (f.category === 'performance' && typeof facts.metric === 'string') {
    return (
      <div className="thumb thumb-text">
        <span className="mono">{facts.metric}</span>
        <span className="small">{typeof facts.delta === 'number' ? (facts.delta > 0 ? '+' : '') + Math.round(facts.delta) : ''}</span>
      </div>
    );
  }
  if (shot && shot.status !== 'verified') {
    return (
      <div className="thumb thumb-text tone-signal">
        <span className="mono small">{shot.status.replace(/_/g, ' ')}</span>
      </div>
    );
  }
  if (!o.region || !img.data) {
    return (
      <div className="thumb thumb-text">
        <span className="mono small muted">{o.kind.replace(/_/g, ' ')}</span>
      </div>
    );
  }
  const vw = viewportWidth(o.viewport) ?? 1440;
  const r = o.region;
  const pad = 12;
  const w = r.width + pad * 2;
  const h = r.height + pad * 2;
  const scale = Math.min(96 / w, 64 / h);
  return (
    <div className="thumb" aria-hidden="true">
      <img
        className="thumb-img"
        src={img.data}
        alt=""
        style={{ width: vw * scale, transform: 'translate(' + (-(r.x - pad) * scale + (96 - w * scale) / 2) + 'px,' + (-(r.y - pad) * scale + (64 - h * scale) / 2) + 'px)' }}
      />
      <span className="thumb-box" style={{ left: (96 - r.width * scale) / 2, top: (64 - r.height * scale) / 2, width: r.width * scale, height: r.height * scale }} />
    </div>
  );
}

function FindingRow({ f, base, evidence, index }: { f: Finding; base: string; evidence: EvidenceView[] | undefined; index: Map<string, EvidenceView> | null }) {
  const supported = supportedBy(f, index);
  return (
    <li className="finding-row" data-testid="finding-row" data-finding={f.id}>
      <Link to={base + '/findings/' + f.id} className="finding-link">
        <span className="f-cls">
          <Cls value={f.classification} />
        </span>
        <span className="f-main">
          <span className="f-summary">{f.observation.summary}</span>
          <span className="f-meta mono">
            {f.id} · {f.observation.kind.replace(/_/g, ' ')} · {f.route} · {f.viewport}
          </span>
        </span>
        <span className="f-nums mono">
          <span title="Confidence">conf {pct(f.confidence)}</span>
          <span title="Evidence completeness">evid {pct(f.evidenceCompleteness)}</span>
          {supported === false && <span className="tag signal">unsupported</span>}
          {f.memory && (
            <span className="tag" data-testid="memory-tag" title={'Matched memory entry ' + f.memory.id + ', created by ' + f.memory.createdBy + ', expires ' + dateOnly(f.memory.expiresAt)}>
              memory {f.memory.id} · {f.memory.createdBy} · until {dateOnly(f.memory.expiresAt)}
            </span>
          )}
          {f.assessment ? <span className="tag">AI</span> : null}
        </span>
        <Thumb f={f} evidence={evidence} />
      </Link>
    </li>
  );
}

function Findings({ detail, findings, base }: { detail: ReviewDetail; findings: Finding[]; base: string }) {
  const evidence = useReviewEvidence(detail.review.id);
  const index = useMemo(() => (evidence.data ? new Map(evidence.data.map((e) => [e.id, e])) : null), [evidence.data]);
  const [filter, setFilter] = useState<Set<string>>(new Set());
  const counts = useMemo(() => {
    const c = Object.fromEntries(CLASSIFICATIONS.map((k) => [k, 0])) as Record<string, number>;
    for (const f of findings) c[f.classification]!++;
    return c;
  }, [findings]);
  const shown = filter.size ? findings.filter((f) => filter.has(f.classification)) : findings;
  const groups = SEVERITIES.map((sev) => {
    const ofSev = shown.filter((f) => f.severity === sev);
    const cats = [...new Set(ofSev.map((f) => f.category))].sort((a, b) => Object.keys(CATEGORY_LABEL).indexOf(a) - Object.keys(CATEGORY_LABEL).indexOf(b));
    return { sev, total: ofSev.length, cats: cats.map((c) => ({ cat: c, items: ofSev.filter((f) => f.category === c) })) };
  }).filter((g) => g.total > 0);
  const toggle = (c: string) =>
    setFilter((s) => {
      const n = new Set(s);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });
  return (
    <section aria-labelledby="findings-h" className="findings">
      <div className="summary-bar" role="group" aria-label="Filter findings by classification">
        <h2 id="findings-h" className="summary-title">
          Findings <span className="mono muted">{findings.length}</span>
        </h2>
        {CLASSIFICATIONS.map((c) => {
          const m = CLASS_META[c];
          const n = counts[c] ?? 0;
          return (
            <button key={c} type="button" className={'sum-btn' + (n === 0 ? ' zero' : '')} aria-pressed={filter.has(c)} onClick={() => toggle(c)} disabled={n === 0}>
              <span className={'cls tone-' + m.tone}>
                <span className="g" aria-hidden="true">
                  {m.glyph}
                </span>
                {m.label}
              </span>
              <span className="mono">{n}</span>
            </button>
          );
        })}
        {filter.size > 0 && (
          <button type="button" className="btn small ghost" onClick={() => setFilter(new Set())}>
            Clear
          </button>
        )}
      </div>
      {findings.length === 0 && (
        <p className="muted findings-empty">
          {TERMINAL.has(detail.review.state)
            ? 'No differences were found between production and preview in what was compared.'
            : 'No findings yet. They appear when the comparison and classification stages finish.'}
        </p>
      )}
      {groups.map((g) => (
        <div key={g.sev} className="sev-group">
          <h3 className={'sev-h tone-' + severityTone(g.sev)}>
            {sentence(g.sev)} <span className="mono muted">{g.total}</span>
          </h3>
          {g.cats.map((c) => (
            <div key={c.cat} className="cat-group">
              <h4 className="cat-h label">{CATEGORY_LABEL[c.cat] ?? c.cat}</h4>
              <ul className="finding-list">
                {c.items.map((f) => (
                  <FindingRow key={f.id} f={f} base={base} evidence={evidence.data} index={index} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}

/** BUDGET-008: what this review cost, by category, model and stage, and every model call it made. */
function CostPanel({ reviewId, terminal }: { reviewId: string; terminal: boolean }) {
  const spend = useReviewSpend(reviewId, terminal ? false : 5_000);
  const v = spend.data;
  return (
    <section aria-labelledby="cost-h" className="cost-panel" id="cost" data-testid="cost-panel">
      <h2 id="cost-h" className="section-title">
        <span>Cost {terminal ? '' : 'so far'}</span>
        {v && <Amount micros={v.totals.totalMicros} verified={v.verified} stillWriting={v.stillWriting} testId="cost-panel-total" />}
      </h2>
      {spend.isPending && <SkeletonRows rows={3} label="Loading cost" />}
      {spend.error && <ErrorPanel error={spend.error} retry={() => void spend.refetch()} />}
      {v && (
        <>
          <SpendNotice view={v} />
          <dl className="cost-cats" data-testid="cost-categories">
            {SPEND_CATEGORIES.map((c) => {
              const micros = v.totals.byCategory[c.id] ?? 0;
              return (
                <div key={c.id} className={micros === 0 ? 'zero' : undefined} data-category={c.id}>
                  <dt>{c.label}</dt>
                  <dd>{usdMicros(micros)}</dd>
                </div>
              );
            })}
            <div data-category="total">
              <dt>Total</dt>
              <dd>{usdMicros(v.totals.totalMicros)}</dd>
            </div>
          </dl>
          <div className="spend-grid">
            <Breakdown title="By model" kind="model" values={v.totals.byModel} total={v.totals.totalMicros} testId="review-by-model" empty="No model was called." />
            <Breakdown title="By stage" kind="stage" values={v.totals.byStage} total={v.totals.totalMicros} testId="review-by-stage" empty="Nothing was spent yet." />
          </div>
          <h3 className="section-title">
            <span>Model calls</span>
            <span className="mono">{v.modelCalls.length}</span>
          </h3>
          <ModelCalls calls={v.modelCalls} />
        </>
      )}
    </section>
  );
}

interface RerunNotice {
  reviewId: string;
  outcome: NonNullable<StartReviewResponse['outcome']>;
  message: string;
}

/** For a server that does not describe the outcome itself. */
function rerunFallback(res: StartReviewResponse, prNumber: number): string {
  if (res.state === 'pending_approval') return 'The review of #' + prNumber + ' is waiting for a maintainer to approve it.';
  if (res.created) return 'A new review of #' + prNumber + ' started.';
  return 'A review of the head of #' + prNumber + ' is already ' + res.state.replace(/_/g, ' ') + '; nothing new was started.';
}

function Actions({ detail, repository }: { detail: ReviewDetail; repository: string }) {
  const rights = useRights(repository);
  const client = useQueryClient();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState('');
  const r = detail.review;
  const terminal = TERMINAL.has(r.state);
  const fail = (e: unknown) => setError(isApiFailure(e) ? e.message + ' (' + e.code + ')' : 'The request failed.');
  const done = () => {
    setError(null);
    void client.invalidateQueries();
  };
  const revoke = useMutation({ mutationFn: () => sendJson('POST', '/api/reviews/' + encodeURIComponent(r.id) + '/revoke'), onSuccess: done, onError: fail });
  const cancel = useMutation({
    mutationFn: () => sendJson('POST', '/api/reviews/' + encodeURIComponent(r.id) + '/cancel', { reason: reason.trim() || 'cancelled from the dashboard' }),
    onSuccess: () => {
      setCancelOpen(false);
      done();
    },
    onError: fail,
  });
  // DASH-010: a re-run always says what happened: started, waiting for approval, or already running. The answer is
  // carried to the review it names, which the dashboard opens when it is not this one.
  const location = useLocation();
  const carried = (location.state as { rerun?: RerunNotice } | null)?.rerun ?? null;
  const [notice, setNotice] = useState<RerunNotice | null>(null);
  const shownNotice = notice?.reviewId === r.id ? notice : carried?.reviewId === r.id ? carried : null;
  const rerun = useMutation({
    mutationFn: () => sendJson<StartReviewResponse>('POST', repoPath(repository) + '/reviews', { prNumber: r.target.prNumber }),
    onSuccess: (res) => {
      done();
      const next: RerunNotice = { reviewId: res.reviewId, outcome: res.outcome ?? (res.created ? 'started' : 'already_running'), message: res.message ?? rerunFallback(res, r.target.prNumber) };
      setNotice(next);
      if (res.reviewId !== r.id) navigate('/' + repository + '/reviews/' + res.reviewId, { state: { rerun: next } });
    },
    onError: fail,
  });
  const exportTar = useMutation({
    mutationFn: async () => downloadBlob(await getBlob('/api/reviews/' + encodeURIComponent(r.id) + '/export'), 'yomorai-' + r.id + '.tar'),
    onError: fail,
  });
  const approvalActive = r.approval && !r.approval.revokedAt;
  return (
    <div className="actions">
      <div className="btn-row">
        {r.state === 'pending_approval' && <ApproveButton review={{ ...detail.summary, canApprove: detail.summary.canApprove && rights.maintainer }} size="normal" />}
        {approvalActive && !terminal && (
          <button
            type="button"
            className="btn"
            disabled={!rights.maintainer || revoke.isPending}
            title={rights.maintainer ? 'Revoke the approval of ' + sha7(r.approval!.headSha) : rights.reason}
            onClick={() => revoke.mutate()}
          >
            Revoke approval
          </button>
        )}
        {!terminal && (
          <button type="button" className="btn danger" disabled={!rights.write} title={rights.write ? 'Cancel this review' : 'Needs write permission.'} onClick={() => setCancelOpen(true)}>
            Cancel
          </button>
        )}
        {terminal && (
          <button
            type="button"
            className="btn"
            disabled={!rights.write || rerun.isPending || r.target.prNumber === 0}
            title={
              r.target.prNumber === 0
                ? 'A local review has no pull request to re-run; run `yomorai review` again.'
                : rights.write
                  ? 'Review the current head of #' + r.target.prNumber + ' again'
                  : 'Needs write permission.'
            }
            onClick={() => rerun.mutate()}
          >
            Re-run
          </button>
        )}
        <button type="button" className="btn" onClick={() => exportTar.mutate()} disabled={exportTar.isPending} title="Download the review and its evidence as a tar archive">
          Export
        </button>
      </div>
      {(!rights.maintainer || !rights.write) && rights.loaded && <p className="why">{rights.reason}</p>}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {shownNotice && (
        <p className="small" role="status" data-testid="rerun-notice" data-outcome={shownNotice.outcome}>
          {shownNotice.message}
        </p>
      )}
      <Dialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title={'Cancel the review of ' + sha7(r.target.headSha)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCancelOpen(false)}>
              Keep running
            </button>
            <button type="button" className="btn danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel review
            </button>
          </>
        }
      >
        <p>Browsers are stopped and nothing further is published. The cancellation is recorded in the audit log.</p>
        <div className="field">
          <label htmlFor="cancel-reason">Reason</label>
          <input id="cancel-reason" className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="cancelled from the dashboard" />
        </div>
      </Dialog>
    </div>
  );
}

function HumanAuthBanner({ detail, repository }: { detail: ReviewDetail; repository: string }) {
  const h = detail.humanAuth!;
  const now = useNow(1000);
  const rights = useRights(repository);
  const client = useQueryClient();
  const left = Math.max(0, Math.round((Date.parse(h.expiresAt) - now) / 1000));
  const complete = useMutation({
    mutationFn: () => sendJson('POST', '/api/reviews/' + encodeURIComponent(detail.review.id) + '/human-auth/complete'),
    onSuccess: () => void client.invalidateQueries(),
  });
  return (
    <div className="blocking-banner" role="alert" data-testid="human-auth">
      <div>
        <div className="label">Waiting for a person to log in</div>
        <p>
          A protected page needs a human login before the review can continue.{' '}
          {h.sessionUrl ? (
            <a href={h.sessionUrl} target="_blank" rel="noreferrer noopener">
              Open the login session
            </a>
          ) : (
            <span className="muted">No session link is available from this deployment.</span>
          )}
        </p>
        <p className="small muted">
          Expires in{' '}
          <span className="mono">
            {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
          </span>{' '}
          ({dateTime(h.expiresAt)}) · Notified: {h.notified.length ? h.notified.join(', ') : 'nobody'}
        </p>
      </div>
      <button type="button" className="btn" disabled={!rights.maintainer || complete.isPending} title={rights.maintainer ? '' : rights.reason} onClick={() => complete.mutate()}>
        I have logged in
      </button>
    </div>
  );
}

function Header({ detail, repository }: { detail: ReviewDetail; repository: string }) {
  const r = detail.review;
  const s = detail.summary;
  const baseline = detail.report?.baseline ?? null;
  return (
    <header className="review-head">
      <div className="rh-top">
        <div className="rh-title">
          <div className="rh-crumbs mono">
            <Link to={'/' + repository + '/reviews'}>{repository}</Link> · {r.target.prNumber > 0 ? 'PR #' + r.target.prNumber : 'branch ' + prLabel(s)} · {r.id}
          </div>
          <h1 className="serif rh-h1">{prHeading(s)}</h1>
          <div className="rh-meta">
            <ReviewState summary={s} />
            <span className="mono small">
              <span className="muted">base</span> <Sha value={r.target.baseSha} label="base" /> <span aria-hidden="true">←</span>
              <span className="sr-only">from</span> <span className="muted">head</span> <Sha value={r.target.headSha} label="head" />
            </span>
            <span className="small muted">by {r.author || s.author || 'unknown'}</span>
            <span className="small muted">
              cost {TERMINAL.has(r.state) ? '' : 'so far '}
              <span className="mono" data-testid="review-cost">
                {usd(s.costUsd)}
              </span>
            </span>
            <span className="small muted">updated {age(r.updatedAt)}</span>
          </div>
        </div>
        <Actions detail={detail} repository={repository} />
      </div>
      <div className="deployments">
        {(['production', 'preview'] as const).map((env) => {
          const d = detail.deployments.find((x) => x.environment === env);
          return (
            <div key={env} className="dep">
              <span className="label">{env}</span>
              {d ? (
                <>
                  <a className="mono small trunc" href={d.url} target="_blank" rel="noreferrer noopener">
                    {d.url}
                  </a>
                  <span className="mono small muted trunc">
                    {d.deploymentId} · {d.provider} · {d.sha ? sha7(d.sha) : 'sha not reported'}
                  </span>
                  {env === 'production' && baseline && (
                    <span className={'tag' + (baseline === 'matches_base' ? ' intended' : ' caution')}>
                      {baseline === 'matches_base' ? 'matches base' : baseline === 'differs_from_base' ? 'differs from base' : 'base unknown'}
                    </span>
                  )}
                </>
              ) : (
                <span className="small muted">Not discovered yet.</span>
              )}
            </div>
          );
        })}
      </div>
    </header>
  );
}

export function ReviewDetailScreen() {
  const { id = '' } = useParams();
  const repository = useRepoName();
  const { announce, region } = useAnnouncer();
  const [polling, setPolling] = useState(false);
  const review = useReview(id, polling ? 3_000 : false);
  const terminal = review.data ? TERMINAL.has(review.data.review.state) : false;
  const live = useLiveReview(id, terminal, announce);
  const pollRef = useRef(polling);
  useEffect(() => {
    const p = !live.connected && !terminal;
    if (p !== pollRef.current) {
      pollRef.current = p;
      setPolling(p);
    }
  }, [live.connected, terminal]);
  const findings = useFindings(id);
  const repo = useRepo(repository);
  const [pollUpdated, setPollUpdated] = useState(Date.now());
  useEffect(() => {
    if (review.dataUpdatedAt) setPollUpdated(review.dataUpdatedAt);
  }, [review.dataUpdatedAt]);

  if (review.isPending) {
    return (
      <div className="page">
        <SkeletonRows rows={8} label="Loading review" />
      </div>
    );
  }
  if (review.error || !review.data) {
    return (
      <div className="page">
        <ErrorPanel error={review.error} retry={() => void review.refetch()} />
      </div>
    );
  }
  const d = review.data;
  const list = d.report?.findings ?? findings.data ?? [];
  const base = '/' + repository + '/reviews/' + d.review.id;
  const partial = d.review.partial || d.report?.partial;
  const reasons = d.report?.partialReasons ?? [];
  const missingAnalyses = d.report ? Object.entries(d.report.categories).filter(([, v]) => v.status !== 'completed' && v.status !== 'not_requested') : [];
  const shownLive = live.connected ? live : { connected: false, lastUpdate: Math.max(live.lastUpdate, pollUpdated) };
  return (
    <div className="page review-page">
      {region}
      {d.review.state === 'superseded' && (
        <Notice
          tone="warn"
          title="This review was superseded"
          action={
            d.review.supersededBy ? (
              <Link className="btn small" to={'/' + repository + '/reviews/' + d.review.supersededBy}>
                Open the newer review
              </Link>
            ) : null
          }
        >
          A newer commit was pushed to #{d.review.target.prNumber}. Results here describe {sha7(d.review.target.headSha)} only.
        </Notice>
      )}
      {d.humanAuth && <HumanAuthBanner detail={d} repository={repository} />}
      <Header detail={d} repository={repository} />
      <div className="review-grid">
        <aside className="review-side" aria-label="Run, intent and coverage">
          <Timeline stages={d.review.stages} live={shownLive} terminal={terminal} />
          {d.review.failure && (
            <Notice tone="signal" title={'Failed: ' + d.review.failure.code}>
              {d.review.failure.message}
              {d.review.failure.stage ? ' (stage ' + (STAGE_LABEL[d.review.failure.stage] ?? d.review.failure.stage) + ')' : ''}
            </Notice>
          )}
          {d.review.cancelReason && <Notice title="Cancelled">{d.review.cancelReason}</Notice>}
          <IntentBlock detail={d} />
          <Coverage detail={d} />
          {repo.data && (
            <section aria-labelledby="int-h" className="side-block" data-testid="integrations">
              <h2 id="int-h" className="section-title">
                Integrations
              </h2>
              <ul className="cat-list small">
                {repo.data.integrations.map((x) => (
                  <li key={x.name}>
                    <span>{x.name.replace(/_/g, ' ')}</span>
                    <span className={'mono' + (x.available ? '' : ' tone-caution')}>{x.available ? 'available' : 'unavailable'}</span>
                    <span className="cat-reason muted">{x.detail}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
        <div className="review-main">
          {(partial || d.review.state === 'failed') && (
            <div data-testid="partial-notice">
              <Notice tone="warn" title={partial ? 'Partial review: these results do not cover everything planned' : 'This review did not finish'}>
                <ul className="plain-list small">
                  {reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                  {missingAnalyses.map(([k, v]) => (
                    <li key={k}>
                      {CATEGORY_LABEL[k] ?? k} analysis {v.status.replace(/_/g, ' ')}
                      {v.reason ? ': ' + v.reason : ''}
                    </li>
                  ))}
                  {d.evidenceGaps.length > 0 && <li>{d.evidenceGaps.length} evidence gap(s), listed under Coverage.</li>}
                  {reasons.length + missingAnalyses.length + d.evidenceGaps.length === 0 && <li>The server did not say what is missing.</li>}
                </ul>
              </Notice>
            </div>
          )}
          {!partial && missingAnalyses.length > 0 && (
            <p className="small muted not-run">
              <span className="label">Not run </span>
              {missingAnalyses.map(([k, v], i) => (
                <span key={k}>
                  {i > 0 ? ' · ' : ''}
                  {CATEGORY_LABEL[k] ?? k}: {v.reason ?? v.status.replace(/_/g, ' ')}
                </span>
              ))}
            </p>
          )}
          <Findings detail={d} findings={list} base={base} />
          {d.report && (d.report.ignoredRuntimeEvents.length > 0 || d.report.testCandidates > 0) && (
            <p className="small muted" style={{ marginTop: 16 }}>
              {d.report.testCandidates > 0 && (
                <Link to={'/' + repository + '/tests'}>
                  {d.report.testCandidates} test candidate{d.report.testCandidates === 1 ? '' : 's'} proposed
                </Link>
              )}
              {d.report.ignoredRuntimeEvents.length > 0 && ' · ' + d.report.ignoredRuntimeEvents.length + ' runtime event(s) ignored by rule'}
            </p>
          )}
          <CostPanel reviewId={d.review.id} terminal={terminal} />
        </div>
      </div>
    </div>
  );
}
