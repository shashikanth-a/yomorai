import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { Page, ReviewSummary } from '@yomorai/schemas';
import { useMe } from '../api/queries.ts';
import { prHeading, prLabel, sha7 } from '../lib/format.ts';
import { currentTheme, setTheme } from '../lib/theme.ts';
import { SETTINGS_SECTIONS } from '../screens/settings/sections.ts';

interface Command {
  id: string;
  group: string;
  title: string;
  hint?: string;
  run: () => void;
}

/** ⌘K / Ctrl+K: every screen of every repository the caller can see, and recent reviews. */
export function CommandPalette({ open, onClose, repository }: { open: boolean; onClose: () => void; repository: string | null }) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const client = useQueryClient();
  const me = useMe();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQuery('');
      setActive(0);
      d.showModal();
      input.current?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    if (!open) return [];
    const go = (to: string) => () => navigate(to);
    const out: Command[] = [{ id: 'repos', group: 'Go to', title: 'Repositories', run: go('/') }];
    const repos = (me.data?.repositories ?? []).map((r) => r.repository);
    const ordered = repository ? [repository, ...repos.filter((r) => r !== repository)] : repos;
    for (const r of ordered) {
      const base = '/' + r;
      for (const [slug, title] of [
        ['reviews', 'Reviews'],
        ['tests', 'Tests'],
        ['usage', 'Usage'],
        ['spend', 'Spend'],
        ['memory', 'Memory'],
        ['audit', 'Audit'],
        ['settings', 'Settings'],
      ] as const) {
        out.push({ id: r + slug, group: r, title, hint: base + '/' + slug, run: go(base + '/' + slug) });
      }
      if (r === repository) {
        for (const s of SETTINGS_SECTIONS) out.push({ id: r + 'set' + s.id, group: r, title: 'Settings · ' + s.title, hint: 'settings/' + s.id, run: go(base + '/settings/' + s.id) });
        const pages = client.getQueriesData<{ pages: Page<ReviewSummary>[] }>({ queryKey: ['reviews', r] });
        const seen = new Set<string>();
        for (const [, data] of pages) {
          for (const page of data?.pages ?? []) {
            for (const review of page.items.slice(0, 20)) {
              if (seen.has(review.id)) continue;
              seen.add(review.id);
              out.push({
                id: review.id,
                group: 'Reviews',
                title: prLabel(review) + ' ' + prHeading(review),
                hint: sha7(review.headSha),
                run: go(base + '/reviews/' + review.id),
              });
            }
          }
        }
      }
    }
    out.push({
      id: 'theme',
      group: 'Appearance',
      title: currentTheme() === 'night' ? 'Switch to paper theme' : 'Switch to night theme',
      run: () => setTheme(currentTheme() === 'night' ? 'paper' : 'night'),
    });
    return out;
  }, [open, me.data, repository, navigate, client]);

  const shown = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = commands.filter((c) => terms.every((t) => (c.group + ' ' + c.title + ' ' + (c.hint ?? '')).toLowerCase().includes(t)));
    // Titles that begin with what was typed come first.
    const q = query.trim().toLowerCase();
    return q ? [...hits.filter((c) => c.title.toLowerCase().startsWith(q)), ...hits.filter((c) => !c.title.toLowerCase().startsWith(q))] : hits;
  }, [commands, query]);
  const index = Math.min(active, Math.max(0, shown.length - 1));

  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  return (
    <dialog
      ref={ref}
      className="palette"
      aria-label="Command palette"
      onCancel={(e) => {
        // Escape: close through state, so a late close event cannot undo a reopen.
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <>
          <input
            ref={input}
            className="palette-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={shown[index] ? 'cmd-' + index : undefined}
            aria-label="Search screens, repositories and reviews"
            placeholder="Jump to…"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive(Math.min(shown.length - 1, index + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive(Math.max(0, index - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                run(shown[index]);
              }
            }}
          />
          <ul id="palette-list" className="palette-list" role="listbox" aria-label="Results">
            {shown.length === 0 && <li className="palette-empty">Nothing matches “{query}”.</li>}
            {shown.map((c, i) => (
              <li
                key={c.id}
                id={'cmd-' + i}
                role="option"
                aria-selected={i === index}
                className="palette-item"
                ref={i === index ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                onMouseMove={() => setActive(i)}
                onClick={() => run(c)}
              >
                <span className="palette-group">{c.group}</span>
                <span className="trunc">{c.title}</span>
                {c.hint && <span className="palette-hint">{c.hint}</span>}
              </li>
            ))}
          </ul>
          <div className="palette-foot">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> move
            </span>
            <span>
              <kbd>↵</kbd> open
            </span>
            <span>
              <kbd>esc</kbd> close
            </span>
          </div>
        </>
      )}
    </dialog>
  );
}
