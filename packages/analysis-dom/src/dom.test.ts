import { describe, expect, it } from 'vitest';
import { Observation } from '@yomorai/schemas';
import { compareDom, MAX_COUNTED_PATHS } from './dom.ts';
import { CONTEXT, EVIDENCE, snapshot } from './testing.ts';
import type { NodeSpec } from './testing.ts';

const run = (production: NodeSpec[], preview: NodeSpec[]) => compareDom({ production: snapshot(production), preview: snapshot(preview), context: CONTEXT, evidence: EVIDENCE, idPrefix: 'dom' });
const kinds = (r: { observations: Observation[] }) => r.observations.map((o) => o.kind);

const page: NodeSpec[] = [
  { tag: 'body', path: 'body' },
  { tag: 'nav', role: 'navigation', name: 'Main', path: 'body/nav[1]' },
  { tag: 'h1', role: 'heading', name: 'Checkout', text: 'Checkout', path: 'body/h1[1]' },
  { tag: 'button', role: 'button', name: 'Sign in', text: 'Sign in', interactive: true, path: 'body/button[1]' },
  { tag: 'p', text: 'Welcome back', path: 'body/p[1]' },
];

describe('compareDom', () => {
  it('[DOM-001] reports nothing for identical snapshots', () => {
    expect(run(page, page)).toEqual({ observations: [], gaps: [] });
  });

  it('[DOM-001] reports a removed control with the production element', () => {
    const r = run(
      page,
      page.filter((n) => n.name !== 'Sign in'),
    );
    expect(kinds(r)).toEqual(['missing_control']);
    const o = r.observations[0]!;
    expect(o.id).toBe('dom-1');
    expect(o.severityHint).toBe('high');
    expect(o.productionEvidence).toEqual(['ev-prod-1']);
    expect(o.facts.production).toMatchObject({ role: 'button', name: 'Sign in' });
    expect(Observation.parse(o)).toEqual(o);
  });

  it('[DOM-001] reports added controls, missing headings and missing landmarks', () => {
    const preview = [...page.filter((n) => n.tag !== 'h1' && n.tag !== 'nav'), { tag: 'a', role: 'link', name: 'Help', interactive: true, path: 'body/a[1]' }];
    expect(kinds(run(page, preview)).sort()).toEqual(['added_control', 'missing_heading', 'missing_landmark']);
  });

  it('[DOM-001] reports heading level, semantic, ARIA and visibility changes of matched elements', () => {
    const preview: NodeSpec[] = [
      page[0]!,
      { ...page[1]!, attrs: { 'aria-label': 'Primary' } },
      { ...page[2]!, tag: 'h2', path: 'body/h2[1]' },
      { ...page[3]!, visible: false },
      { ...page[4]!, tag: 'div', attrs: { 'data-testid': 'welcome' } },
    ];
    const production = page.map((n) => (n.tag === 'p' ? { ...n, attrs: { 'data-testid': 'welcome' } } : n));
    const r = run(production, preview);
    expect(kinds(r).sort()).toEqual(['aria_change', 'heading_level_change', 'semantic_change', 'semantic_change', 'visibility_change']);
    const level = r.observations.find((o) => o.kind === 'heading_level_change')!;
    expect(level.facts.level).toEqual({ production: 1, preview: 2 });
    expect(r.observations.find((o) => o.kind === 'visibility_change')!.severityHint).toBe('high');
    expect(r.observations.find((o) => o.kind === 'aria_change')!.category).toBe('accessibility');
  });

  it('[CLASS-009] marks a text-only change under identical structure as data_only', () => {
    const r = run(
      page,
      page.map((n) => (n.tag === 'p' ? { ...n, text: 'Welcome back, Bob' } : n)),
    );
    expect(kinds(r)).toEqual(['text_change']);
    expect(r.observations[0]!.environmentalCause).toBe('data_only');
    expect(r.observations[0]!.severityHint).toBe('info');
  });

  it('[CLASS-009] does not call a text change data_only when the structure changed too', () => {
    const r = run(
      page,
      page.map((n) => (n.tag === 'p' ? { ...n, text: 'Hello', attrs: { class: 'lead' } } : n)),
    );
    expect(r.observations[0]!.kind).toBe('text_change');
    expect(r.observations[0]!.environmentalCause).toBeNull();
  });

  it('[DOM-001] summarises non-semantic additions and removals in one observation', () => {
    const r = run(page, [...page.filter((n) => n.tag !== 'p'), { tag: 'div', path: 'body/div[1]' }, { tag: 'span', path: 'body/span[1]' }]);
    expect(kinds(r)).toEqual(['structure_change']);
    expect(r.observations[0]!.facts).toMatchObject({ removed: 1, added: 2 });
    expect(r.observations[0]!.severityHint).toBe('info');
  });

  it('[CLASS-021] records the paths of the elements it counts, up to a maximum, so the count can be traced to them', () => {
    const r = run(page, [...page.filter((n) => n.tag !== 'p'), { tag: 'div', path: 'body/div[1]' }, { tag: 'span', path: 'body/div[1]/span[1]' }]);
    expect(r.observations[0]!.facts).toMatchObject({ removed: 1, added: 2, removedPaths: ['body/p[1]'], addedPaths: ['body/div[1]', 'body/div[1]/span[1]'] });
    const many: NodeSpec[] = Array.from({ length: MAX_COUNTED_PATHS + 5 }, (_, i) => ({ tag: 'div', path: `body/div[${i + 1}]` }));
    const big = run(page, [...page, ...many]).observations[0]!.facts;
    expect(big.added).toBe(MAX_COUNTED_PATHS + 5);
    expect((big.addedPaths as string[]).length).toBe(MAX_COUNTED_PATHS);
  });

  it('[CLASS-021] a count from a truncated snapshot is marked incomplete, so it cannot be linked as an aggregate', () => {
    const preview = [...page, { tag: 'div', path: 'body/div[1]' }];
    expect(run(page, preview).observations[0]!.completeness).toBe(1);
    for (const truncated of ['production', 'preview'] as const) {
      const r = compareDom({
        production: snapshot(page, { truncated: truncated === 'production' }),
        preview: snapshot(preview, { truncated: truncated === 'preview' }),
        context: CONTEXT,
        evidence: EVIDENCE,
        idPrefix: 'dom',
      });
      const counted = r.observations.find((o) => o.kind === 'structure_change')!;
      expect(counted.completeness).toBe(0.5);
      expect(r.gaps.map((g) => g.environment)).toEqual([truncated]);
    }
  });

  it('[CLASS-004] returns a gap and no observation when a snapshot is missing', () => {
    const r = compareDom({ production: snapshot(page), preview: null, context: CONTEXT, evidence: EVIDENCE, idPrefix: 'dom' });
    expect(r.observations).toEqual([]);
    expect(r.gaps).toEqual([{ kind: 'dom_snapshot', environment: 'preview', reason: expect.any(String) }]);
  });

  it('[CLASS-004] lowers completeness of absence claims when a snapshot was truncated', () => {
    const r = compareDom({
      production: snapshot(page),
      preview: snapshot(page.slice(0, 3), { truncated: true }),
      context: CONTEXT,
      evidence: EVIDENCE,
      idPrefix: 'dom',
    });
    expect(r.observations.find((o) => o.kind === 'missing_control')!.completeness).toBe(0.5);
    expect(r.gaps).toHaveLength(1);
  });

  it('[DOM-001] orders observations by position and assigns stable ids', () => {
    const preview = page.filter((n) => n.tag !== 'h1' && n.tag !== 'button');
    const first = run(page, preview);
    expect(first.observations.map((o) => [o.id, o.kind])).toEqual([
      ['dom-1', 'missing_heading'],
      ['dom-2', 'missing_control'],
    ]);
    expect(run(page, preview)).toEqual(first);
  });
});
