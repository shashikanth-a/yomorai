import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { AxeResult, AxTree, DomSnapshot, EvidenceView, FocusOrder, ResourceTiming, RuntimeEvent, StepOutcomes } from '@yomorai/schemas';
import { isApiFailure } from '../api/client.ts';
import { useEvidenceImage, useEvidenceJson, useFinding, useFindings, useReview, useReviewEvidence } from '../api/queries.ts';
import { MODES, Stage, type MaskedBox, type StageHandle, type StageMode } from '../components/Stage.tsx';
import { Cls, ErrorPanel, SkeletonRows, Tabs, severityTone, tabPanelProps } from '../components/ui.tsx';
import { pick, regionsOf, viewportWidth, type Box, type Checkpoint } from '../lib/evidence.ts';
import { dateTime, pct, prHeading, prLabel, sha7 } from '../lib/format.ts';
import { useRepoName } from '../lib/repo.ts';
import { MemoryMatch, RememberFinding } from './Memory.tsx';
import { AccessibilityTab, DomTab } from './viewer/Trees.tsx';
import { AssessmentBlock, ObservedBlock } from './viewer/Observed.tsx';
import { ConsoleTab, DiffTab, PerfTab, ProvenanceTab, StepsTab } from './viewer/Other.tsx';

const TABS = [
  { id: 'observed', label: 'Observed' },
  { id: 'ai', label: 'AI assessment' },
  { id: 'dom', label: 'DOM' },
  { id: 'a11y', label: 'Accessibility' },
  { id: 'steps', label: 'Steps' },
  { id: 'console', label: 'Console & network' },
  { id: 'perf', label: 'Perf' },
  { id: 'diff', label: 'PR diff' },
  { id: 'provenance', label: 'Provenance' },
];

function useNarrow(px = 900): boolean {
  const [narrow, set] = useState(() => window.matchMedia('(max-width: ' + px + 'px)').matches);
  useEffect(() => {
    const m = window.matchMedia('(max-width: ' + px + 'px)');
    const on = () => set(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [px]);
  return narrow;
}

/** Find a masked element's box in a DOM snapshot from a simple selector (`[attr="v"]`, `#id`, `.class`, `tag`). */
function boxesFor(selector: string, dom: DomSnapshot | undefined): Box[] {
  if (!dom) return [];
  const attr = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(selector.trim());
  const match = (n: DomSnapshot['nodes'][number]) => {
    if (attr) return attr[2] === undefined ? attr[1]! in n.attrs : n.attrs[attr[1]!] === attr[2];
    if (selector.startsWith('#')) return n.attrs.id === selector.slice(1);
    if (selector.startsWith('.')) return (n.attrs.class ?? '').split(/\s+/).includes(selector.slice(1));
    return n.tag === selector.toLowerCase();
  };
  return dom.nodes.filter((n) => n.box && n.visible && match(n)).map((n) => n.box!);
}

/** The panel that replaces the stage when the captures cannot be shown as evidence (STORE-002). */
function IntegrityPanel({ items, error }: { items: EvidenceView[]; error: unknown }) {
  const bad = items.filter((e) => e.status !== 'verified');
  const expired = bad.length > 0 && bad.every((e) => e.status === 'expired');
  const failure = isApiFailure(error) ? error : null;
  return (
    <div className="integrity-panel" role="alert" data-testid="integrity-panel">
      <div className="label tone-signal">{expired || failure?.expired ? 'Evidence expired' : 'Evidence integrity failure'}</div>
      <h2>{expired || failure?.expired ? 'The captures behind this finding have passed their retention period.' : 'Stored evidence no longer matches its recorded hash.'}</h2>
      <p>
        {expired || failure?.expired
          ? 'Expired evidence is deleted and cannot be shown. The finding is kept, marked unsupported.'
          : 'The bytes are not served and nothing derived from them is displayed. This finding is shown as unsupported until the review is run again.'}
      </p>
      {bad.length > 0 && (
        <ul className="ruled small">
          {bad.map((e) => (
            <li key={e.id}>
              <span className="tag signal">{e.status.replace(/_/g, ' ')}</span> <span className="mono">{e.kind.replace(/_/g, ' ')}</span> · {e.metadata.environment} ·{' '}
              <span className="mono break">sha256 {e.sha256}</span>
              {e.expiresAt && e.status === 'expired' ? ' · expired ' + dateTime(e.expiresAt) : ''}
            </li>
          ))}
        </ul>
      )}
      {failure && (
        <p className="code mono small">
          HTTP {failure.status} · {failure.code}
        </p>
      )}
    </div>
  );
}

export function EvidenceViewer() {
  const { id = '', fid = '' } = useParams();
  const repository = useRepoName();
  const navigate = useNavigate();
  const narrow = useNarrow();
  const fd = useFinding(id, fid);
  const review = useReview(id);
  const all = useReviewEvidence(id);
  const list = useFindings(id);
  const [mode, setMode] = useState<StageMode>(() => (window.matchMedia('(max-width: 900px)').matches ? 'swipe' : 'side'));
  const [swapped, setSwapped] = useState(false);
  const [tab, setTab] = useState('observed');
  const [region, setRegion] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [highlight, setHighlight] = useState<{ box: Box; env: 'production' | 'preview' } | null>(null);
  const [provFocus, setProvFocus] = useState<string | null>(null);
  const stage = useRef<StageHandle>(null);
  const stageEl = useRef<HTMLDivElement>(null);

  const f = fd.data?.finding;
  const at: Checkpoint | null = f ? { scenarioId: f.observation.scenarioId, checkpoint: f.observation.checkpoint } : null;
  const items = useMemo(() => (fd.data ? [...fd.data.productionEvidence, ...fd.data.previewEvidence] : []), [fd.data]);
  const source = all.data ?? items;
  const shotProd = pick(items, 'screenshot', 'production', at) ?? pick(source, 'screenshot', 'production', at);
  const shotPrev = pick(items, 'screenshot', 'preview', at) ?? pick(source, 'screenshot', 'preview', at);
  const maskEv = pick(source, 'diff_mask', 'preview', at);
  const usable = (e: EvidenceView | null) => (e && e.status === 'verified' ? e : null);
  const imgProd = useEvidenceImage(usable(shotProd));
  const imgPrev = useEvidenceImage(usable(shotPrev));
  const imgMask = useEvidenceImage(usable(maskEv));
  const domProd = useEvidenceJson<DomSnapshot>(usable(pick(source, 'dom_snapshot', 'production', at)));
  const domPrev = useEvidenceJson<DomSnapshot>(usable(pick(source, 'dom_snapshot', 'preview', at)));
  const lazy = (kind: Parameters<typeof pick>[1], env: 'production' | 'preview', when: boolean) => (when ? usable(pick(source, kind, env, at)) : null);
  const a11y = tab === 'a11y';
  const axProd = useEvidenceJson<AxTree>(lazy('ax_tree', 'production', a11y));
  const axPrev = useEvidenceJson<AxTree>(lazy('ax_tree', 'preview', a11y));
  const axeProd = useEvidenceJson<AxeResult>(lazy('axe', 'production', a11y));
  const axePrev = useEvidenceJson<AxeResult>(lazy('axe', 'preview', a11y));
  const focusProd = useEvidenceJson<FocusOrder>(lazy('focus_order', 'production', a11y));
  const focusPrev = useEvidenceJson<FocusOrder>(lazy('focus_order', 'preview', a11y));
  const steps = tab === 'steps';
  const cons = tab === 'console';
  const stepsProd = useEvidenceJson<StepOutcomes>(lazy('step_outcomes', 'production', steps));
  const stepsPrev = useEvidenceJson<StepOutcomes>(lazy('step_outcomes', 'preview', steps));
  const rtProd = useEvidenceJson<{ events: RuntimeEvent[] }>(lazy('runtime_events', 'production', steps || cons));
  const rtPrev = useEvidenceJson<{ events: RuntimeEvent[] }>(lazy('runtime_events', 'preview', cons));
  const netProd = useEvidenceJson<ResourceTiming>(lazy('resource_timing', 'production', cons));
  const netPrev = useEvidenceJson<ResourceTiming>(lazy('resource_timing', 'preview', cons));

  const regions = useMemo(() => {
    if (!f) return [];
    const own = regionsOf(f);
    if (own.length) return own;
    // An axe finding names a CSS target, not a box: locate it in the preview DOM when the selector is simple.
    const target = (f.observation.facts as Record<string, unknown>).target;
    if (typeof target !== 'string') return own;
    return boxesFor(target, domPrev.data).map((box, i) => ({ box, label: 'Preview: ' + target + (i ? ' (' + (i + 1) + ')' : ''), env: 'preview' as const, kind: 'finding' as const }));
  }, [f, domPrev.data]);
  const masked = useMemo<MaskedBox[]>(() => {
    const report = review.data?.report;
    if (!f || !report) return [];
    return report.maskedRegions.filter((m) => m.route === f.route && m.viewport === f.viewport).flatMap((m) => boxesFor(m.selector, domPrev.data).map((box) => ({ box, reason: m.reason })));
  }, [f, review.data, domPrev.data]);

  const findings = review.data?.report?.findings ?? list.data ?? [];
  const idx = findings.findIndex((x) => x.id === fid);
  const prevF = idx > 0 ? findings[idx - 1] : null;
  const nextF = idx >= 0 && idx < findings.length - 1 ? findings[idx + 1] : null;
  const base = '/' + repository + '/reviews/' + id;

  const goRegion = useCallback(
    (i: number) => {
      if (!regions.length) return;
      const n = (i + regions.length) % regions.length;
      setRegion(n);
      stage.current?.focusBox(regions[n]!.box);
    },
    [regions],
  );

  useEffect(() => {
    setRegion(0);
    setHighlight(null);
  }, [fid]);

  // Keyboard: 1–4 modes, [ ] regions, + − zoom, 0 fit, S swap, arrows pan when the stage has focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable], dialog, [role="tablist"]')) return;
      const m = MODES.find((x) => x.key === e.key);
      if (m) setMode(m.id);
      else if (e.key === '[') goRegion(region - 1);
      else if (e.key === ']') goRegion(region + 1);
      else if (e.key === '+' || e.key === '=') stage.current?.zoom(1.25);
      else if (e.key === '-' || e.key === '_') stage.current?.zoom(0.8);
      else if (e.key === '0') stage.current?.fit();
      else if (e.key === 's' || e.key === 'S') setSwapped((v) => !v);
      else if (e.key.startsWith('Arrow') && stageEl.current?.contains(t)) {
        const d = e.shiftKey ? 200 : 60;
        stage.current?.pan(e.key === 'ArrowLeft' ? d : e.key === 'ArrowRight' ? -d : 0, e.key === 'ArrowUp' ? d : e.key === 'ArrowDown' ? -d : 0);
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goRegion, region]);

  if (fd.isPending) {
    return (
      <div className="page">
        <SkeletonRows rows={8} label="Loading finding" />
      </div>
    );
  }
  if (fd.error || !fd.data || !f) {
    return (
      <div className="page">
        <ErrorPanel error={fd.error} retry={() => void fd.refetch()} />
      </div>
    );
  }
  const d = fd.data;
  const imageError = imgProd.error ?? imgPrev.error;
  const stageBroken = !d.supported || (shotProd && shotProd.status !== 'verified') || (shotPrev && shotPrev.status !== 'verified') || !!imageError;
  const scenario = review.data?.scenarios.find((s) => s.id === f.observation.scenarioId);
  const head = review.data?.review.target.headSha;
  const baseSha = review.data?.review.target.baseSha;
  const cssWidth = domPrev.data?.viewport.width ?? viewportWidth(f.viewport);
  const perf = (review.data?.report?.performance ?? []).filter((p) => p.route === f.route);

  const tabContent = () => {
    switch (tab) {
      case 'observed':
        return <ObservedBlock fd={d} />;
      case 'ai':
        return (
          <AssessmentBlock
            fd={d}
            review={review.data}
            onEvidence={(eid) => {
              setProvFocus(eid);
              setTab('provenance');
              requestAnimationFrame(() => document.getElementById('prov-' + eid)?.focus());
            }}
          />
        );
      case 'dom':
        return stageBroken ? (
          <p className="muted">Not shown: the evidence of this finding failed verification.</p>
        ) : (
          <DomTab
            prod={domProd.data}
            prev={domPrev.data}
            selector={f.observation.selector}
            onHighlight={(h) => {
              setHighlight(h);
              if (h) stage.current?.focusBox(h.box);
            }}
          />
        );
      case 'a11y':
        return (
          <AccessibilityTab
            prodAx={axProd.data}
            prevAx={axPrev.data}
            prodAxe={axeProd.data}
            prevAxe={axePrev.data}
            prodFocus={focusProd.data}
            prevFocus={focusPrev.data}
            domPrev={domPrev.data}
            onHighlight={(h) => {
              setHighlight(h);
              if (h) stage.current?.focusBox(h.box);
            }}
          />
        );
      case 'steps':
        return <StepsTab scenario={scenario} prod={stepsProd.data} prev={stepsPrev.data} prodEvents={rtProd.data?.events} />;
      case 'console':
        return <ConsoleTab prod={rtProd.data?.events} prev={rtPrev.data?.events} prodNet={netProd.data} prevNet={netPrev.data} ignored={review.data?.report?.ignoredRuntimeEvents ?? []} />;
      case 'perf':
        return <PerfTab comparisons={perf} status={review.data?.report?.categories.performance} />;
      case 'diff':
        return <DiffTab diff={d.diff} />;
      case 'provenance':
        return <ProvenanceTab items={items} focus={provFocus} />;
      default:
        return null;
    }
  };

  return (
    <div className={'viewer' + (narrow ? ' narrow' : '')}>
      <header className="viewer-head">
        <div className="vh-main">
          <div className="vh-crumbs mono small">
            <Link to={base}>← {review.data ? prLabel(review.data.summary) + ' ' + prHeading(review.data.summary) : 'review'}</Link>
          </div>
          <h1 className="vh-title">
            <span className="mono vh-id">{f.id}</span>
            <Cls value={f.classification} />
            <span className={'tag ' + severityTone(f.severity)}>{f.severity}</span>
            {!d.supported && (
              <span className="tag signal" data-testid="unsupported">
                unsupported
              </span>
            )}
          </h1>
          <p className="vh-summary">{f.observation.summary}</p>
          <p className="vh-meta mono small">
            <span>confidence {pct(f.confidence)}</span>
            <span>evidence {pct(f.evidenceCompleteness)}</span>
            <span>{f.route}</span>
            <span>{f.viewport}</span>
            <span>{f.category}</span>
            {f.environmentalCause && <span>cause {f.environmentalCause.replace(/_/g, ' ')}</span>}
          </p>
          <MemoryMatch finding={f} repository={repository} />
        </div>
        <RememberFinding finding={f} repository={repository} reviewId={id} />
        <nav className="vh-nav btn-row" aria-label="Findings">
          <span className="mono small muted">{idx >= 0 ? idx + 1 + ' / ' + findings.length : ''}</span>
          <button type="button" className="btn small" disabled={!prevF} onClick={() => prevF && navigate(base + '/findings/' + prevF.id)}>
            ← Previous
          </button>
          <button type="button" className="btn small" disabled={!nextF} onClick={() => nextF && navigate(base + '/findings/' + nextF.id)}>
            Next →
          </button>
        </nav>
      </header>
      <div className="viewer-grid">
        <section className="stage-col" aria-label="Stage: production and preview">
          {stageBroken ? (
            <IntegrityPanel items={items} error={imageError} />
          ) : !shotProd || !shotPrev ? (
            <div className="state-panel">
              <h2>No screenshots for this finding</h2>
              <p>
                This {f.category} finding was observed without a {!shotProd ? 'production' : 'preview'} capture at checkpoint <code>{f.observation.checkpoint}</code>. Its facts are under Observed and
                in the other tabs.
              </p>
            </div>
          ) : (
            <>
              <div className="stage-bar">
                <div className="seg" role="radiogroup" aria-label="Comparison mode">
                  {MODES.map((m) => (
                    <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} onClick={() => setMode(m.id)} data-testid={'mode-' + m.id}>
                      {m.label}
                      <kbd aria-hidden="true">{m.key}</kbd>
                    </button>
                  ))}
                </div>
                <div className="btn-row zoom-ctrl">
                  <button type="button" className="btn small" onClick={() => stage.current?.zoom(0.8)} aria-label="Zoom out" aria-keyshortcuts="-">
                    −
                  </button>
                  <span className="mono small zoom-readout" data-testid="zoom-readout" aria-live="off">
                    {Math.round(zoom * 100)}%
                  </span>
                  <button type="button" className="btn small" onClick={() => stage.current?.zoom(1.25)} aria-label="Zoom in" aria-keyshortcuts="+">
                    +
                  </button>
                  <button type="button" className="btn small" onClick={() => stage.current?.fit()} aria-keyshortcuts="0">
                    Fit
                  </button>
                  <button type="button" className="btn small" aria-pressed={swapped} onClick={() => setSwapped((v) => !v)} aria-keyshortcuts="S">
                    Swap
                  </button>
                </div>
              </div>
              <div
                ref={stageEl}
                className="stage-focus"
                tabIndex={0}
                role="group"
                aria-roledescription="evidence stage"
                aria-label={'Production and preview captures, ' + MODES.find((m) => m.id === mode)!.label + ' mode. Drag or use arrow keys to pan; plus and minus to zoom; 0 to fit.'}
              >
                {imgProd.data && imgPrev.data ? (
                  <Stage
                    handle={stage}
                    production={{ url: imgProd.data, label: 'PRODUCTION · ' + sha7(baseSha) }}
                    preview={{ url: imgPrev.data, label: 'PREVIEW · ' + sha7(head) }}
                    mask={imgMask.data ?? null}
                    cssWidth={cssWidth}
                    regions={regions}
                    activeRegion={region}
                    masked={masked}
                    highlight={highlight}
                    mode={mode}
                    swapped={swapped}
                    onZoomChange={setZoom}
                    narrow={narrow}
                    initialBox={regions[0]?.box ?? null}
                    key={regions.length ? 'r' : 'n'}
                  />
                ) : (
                  <div className="stage stage-loading-box">
                    <span className="skel" role="status" aria-label="Loading captures" style={{ height: '100%' }} />
                  </div>
                )}
              </div>
              <div className="region-strip" role="group" aria-label="Regions">
                <span className="label">Regions</span>
                {regions.length === 0 && <span className="muted small">This finding names no region.</span>}
                {regions.map((r, i) => (
                  <button key={i} type="button" className={'region-chip' + (i === region ? ' active' : '')} aria-pressed={i === region} onClick={() => goRegion(i)}>
                    <span className={'chip-swatch k-' + r.kind} aria-hidden="true" />
                    {r.label}
                  </button>
                ))}
                {masked.length > 0 && <span className="small muted">· {masked.length} masked area(s), hatched</span>}
                <span className="kbd-help small muted">
                  <kbd>[</kbd> <kbd>]</kbd> regions · <kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd> zoom · <kbd>S</kbd> swap
                </span>
              </div>
            </>
          )}
        </section>
        <section className="inspector" aria-label="Inspector">
          <Tabs tabs={TABS} value={tab} onChange={setTab} label="Inspector" idBase="insp" />
          <div className="inspector-body" {...tabPanelProps('insp', tab)}>
            {tabContent()}
          </div>
        </section>
      </div>
    </div>
  );
}
