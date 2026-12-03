import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Classification, Finding, ReviewSummary } from '@yomorai/schemas';
import { isApiFailure } from '../api/client.ts';
import { CLASSIFICATIONS, CLASS_META, STATE_LABEL, copyText, sha7 } from '../lib/format.ts';

/** A classification: its glyph and its text label, together. */
export function Cls({ value, short = false }: { value: Classification; short?: boolean }) {
  const m = CLASS_META[value];
  return (
    <span className={'cls tone-' + m.tone}>
      <span className="g" aria-hidden="true">
        {m.glyph}
      </span>
      {short ? m.short : m.label}
    </span>
  );
}

/** Finding counts by classification; zero counts are dimmed but still readable. */
export function Counts({ counts }: { counts: Record<Classification, number> | null }) {
  if (!counts) return <span className="muted mono">—</span>;
  return (
    <span className="counts">
      {CLASSIFICATIONS.map((c) => {
        const m = CLASS_META[c];
        const n = counts[c] ?? 0;
        return (
          <span key={c} className={'count ' + (n === 0 ? 'zero' : 'tone-' + m.tone)} title={m.label + ': ' + n}>
            <span aria-hidden="true">{m.glyph}</span>
            <span className="sr-only">{m.label} </span>
            {n}
          </span>
        );
      })}
    </span>
  );
}

const STATE_MARK: Record<string, { glyph: string; tone: string }> = {
  pending_approval: { glyph: '◇', tone: 'caution' },
  queued: { glyph: '○', tone: 'muted' },
  running: { glyph: '◐', tone: 'text' },
  awaiting_human_auth: { glyph: '◇', tone: 'caution' },
  succeeded: { glyph: '✓', tone: 'text' },
  failed: { glyph: '✕', tone: 'signal' },
  cancelled: { glyph: '⊘', tone: 'muted' },
  superseded: { glyph: '↷', tone: 'muted' },
  budget_exhausted: { glyph: '✕', tone: 'signal' },
};

/** Review state as glyph and label, with the check conclusion and "partial" when they apply. */
export function ReviewState({ summary }: { summary: Pick<ReviewSummary, 'state' | 'partial' | 'conclusion'> }) {
  const mark = STATE_MARK[summary.state] ?? { glyph: '·', tone: 'muted' };
  return (
    <span className="cls" style={{ gap: 8 }}>
      <span className={mark.tone === 'text' ? '' : 'tone-' + mark.tone}>
        <span className="g" aria-hidden="true">
          {mark.glyph}
        </span>{' '}
        {STATE_LABEL[summary.state] ?? summary.state}
      </span>
      {summary.conclusion === 'failure' && <span className="tag signal">check failed</span>}
      {summary.conclusion === 'neutral' && <span className="tag">check neutral</span>}
      {summary.partial && <span className="tag caution">partial</span>}
    </span>
  );
}

export function Sha({ value, label }: { value: string | null | undefined; label?: string }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="mono muted">—</span>;
  return (
    <button
      type="button"
      className="sha"
      title={copied ? 'Copied' : 'Copy ' + value}
      aria-label={(label ? label + ' ' : '') + 'commit ' + sha7(value) + ', copy full SHA'}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(value).then((ok) => {
          setCopied(ok);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? 'copied ' : sha7(value)}
    </button>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn small"
      onClick={() =>
        void copyText(text).then((ok) => {
          setCopied(ok);
          setTimeout(() => setCopied(false), 1400);
        })
      }
    >
      {copied ? 'Copied' : label}
    </button>
  );
}

export function SkeletonRows({ rows = 6, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="skel-rows" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i}>
          <span className="skel" style={{ width: 90 }} />
          <span className="skel" style={{ width: 30 + ((i * 37) % 40) + '%' }} />
          <span className="skel" style={{ width: 60, marginLeft: 'auto' }} />
        </div>
      ))}
    </div>
  );
}

/** An error with its code and a way to try again. 403 and 404 say what they mean. */
export function ErrorPanel({ error, retry, title }: { error: unknown; retry?: () => void; title?: string }) {
  const failure = isApiFailure(error) ? error : null;
  const heading =
    title ??
    (failure?.forbidden
      ? 'You are not authorised to see this'
      : failure?.notFound
        ? 'Not found'
        : failure?.unreadable
          ? 'The server sent something the dashboard cannot read'
          : failure?.loadFailed
            ? 'Part of the dashboard could not load'
            : failure?.status === 0
              ? 'The server could not be reached'
              : 'This could not be loaded');
  return (
    <div className="state-panel" role="alert">
      <h2>{heading}</h2>
      <p>{error instanceof Error ? error.message : 'An unexpected error occurred.'}</p>
      {failure && (
        <p className="code">
          {failure.status > 0 ? 'HTTP ' + failure.status + ' · ' : ''}
          {failure.code}
        </p>
      )}
      {retry && (
        <div className="btn-row">
          <button type="button" className="btn" onClick={retry}>
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state-panel">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Notice({ tone = 'info', title, children, action }: { tone?: 'info' | 'warn' | 'signal'; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={'notice ' + (tone === 'info' ? '' : tone)} role={tone === 'info' ? 'note' : 'status'}>
      <div className="grow">
        {title && <div className="notice-title">{title}</div>}
        {children}
      </div>
      {action}
    </div>
  );
}

/** A modal on the native dialog element: focus is moved in, kept in, and returned by the browser. */
export function Dialog({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      style={wide ? { width: 'min(820px, calc(100vw - 24px))' } : undefined}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <>
          <div className="dialog-head">
            <h2 id={id}>{title}</h2>
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              ✕
            </button>
          </div>
          <div className="dialog-body">{children}</div>
          {footer && <div className="dialog-foot">{footer}</div>}
        </>
      )}
    </dialog>
  );
}

export interface TabDef {
  id: string;
  label: string;
  count?: number | null;
}

/** A tab list with arrow-key movement; the panel is rendered by the caller with `tabPanelProps`. */
export function Tabs({ tabs, value, onChange, label, idBase }: { tabs: TabDef[]; value: string; onChange: (id: string) => void; label: string; idBase: string }) {
  const onKey = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === value);
    let next = i;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    const t = tabs[next]!;
    onChange(t.id);
    requestAnimationFrame(() => document.getElementById(idBase + '-tab-' + t.id)?.focus());
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKey}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={idBase + '-tab-' + t.id}
          aria-selected={t.id === value}
          aria-controls={idBase + '-panel'}
          tabIndex={t.id === value ? 0 : -1}
          className="tab"
          onClick={() => onChange(t.id)}
        >
          {t.label}
          {t.count !== undefined && t.count !== null && <span className="tab-n">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}
export const tabPanelProps = (idBase: string, tab: string) => ({ role: 'tabpanel' as const, id: idBase + '-panel', 'aria-labelledby': idBase + '-tab-' + tab, tabIndex: 0 });

/** Committed, reserved and remaining of one budget as a thin bar with its numbers. */
export function BudgetBar({ committed, reserved = 0, limit, warning, compact, label }: { committed: number; reserved?: number; limit: number; warning?: boolean; compact?: boolean; label: string }) {
  const used = committed + reserved;
  const w = (v: number) => (limit > 0 ? Math.min(100, (v / limit) * 100) : 0) + '%';
  const state = limit > 0 && used >= limit ? 'over' : warning ? 'warn' : '';
  return (
    <div className={'meter ' + state} role="img" aria-label={label}>
      <div className="meter-bar">
        <span className="committed" style={{ width: w(committed) }} />
        <span className="reserved" style={{ width: w(reserved) }} />
      </div>
      {!compact && <span className="meter-text">{label}</span>}
    </div>
  );
}

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** One polite announcement at a time for assistive technology. */
export function useAnnouncer(): { announce: (message: string) => void; region: ReactNode } {
  const [message, setMessage] = useState('');
  const announce = useCallback((m: string) => setMessage(m), []);
  return {
    announce,
    region: (
      <div className="sr-only" aria-live="polite" aria-atomic="true" data-testid="announcer">
        {message}
      </div>
    ),
  };
}

export const severityTone = (s: Finding['severity']): string => (s === 'critical' || s === 'high' ? 'signal' : s === 'medium' ? 'caution' : 'muted');

export function PageHead({ title, meta, actions }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-head-main">
        <h1>{title}</h1>
        {meta && <div className="page-meta">{meta}</div>}
      </div>
      {actions && <div className="btn-row">{actions}</div>}
    </header>
  );
}
