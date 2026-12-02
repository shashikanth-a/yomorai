import { describe, expect, it } from 'vitest';
import { structuralSignals } from './structural.ts';
import { snapshot } from '../../analysis-dom/src/testing.ts';
import type { NodeSpec } from '../../analysis-dom/src/testing.ts';

const body: NodeSpec = { tag: 'body', path: 'body', box: { x: 0, y: 0, width: 400, height: 600 } };
const signals = (production: NodeSpec[], preview: NodeSpec[], shiftPx = 4) => structuralSignals(snapshot([body, ...production]), snapshot([body, ...preview]), { shiftPx });
const kinds = (production: NodeSpec[], preview: NodeSpec[]) =>
  signals(production, preview)
    .map((d) => d.kind)
    .sort();

const card = (y: number, styles: Record<string, string> = {}): NodeSpec[] => [
  { tag: 'section', attrs: { id: 'card' }, box: { x: 20, y, width: 300, height: 120 }, styles, path: 'body/section[1]' },
  { tag: 'h2', parent: 1, depth: 2, role: 'heading', name: 'Plan', box: { x: 30, y: y + 10, width: 200, height: 30 }, styles, path: 'body/section[1]/h2[1]' },
  { tag: 'button', parent: 1, depth: 2, role: 'button', name: 'Choose', interactive: true, box: { x: 30, y: y + 60, width: 100, height: 40 }, styles, path: 'body/section[1]/button[1]' },
];

describe('structuralSignals', () => {
  it('[VISUAL-003] ignores movement below shiftPx', () => {
    expect(kinds(card(100), card(103))).toEqual([]);
  });

  it('[VISUAL-003] reports the top-most moved element and counts the descendants it carried', () => {
    const drafts = signals(card(100), card(140));
    expect(drafts.map((d) => [d.kind, d.selector])).toEqual([['layout_shift', 'section#card']]);
    expect(drafts[0]!.facts).toMatchObject({ dx: 0, dy: 40, affectedDescendants: 2 });
  });

  it('[CLASS-017, CLASS-018] an added element records its whole text, where it sits and its vertical space; a moved one where it sits in both documents', () => {
    const hero = (note: boolean, up: number): NodeSpec[] => [
      { tag: 'div', path: 'body/div[1]', box: { x: 20, y: 200 - up, width: 300, height: 100 + up } },
      { tag: 'a', parent: 1, depth: 2, role: 'link', name: 'Start', text: 'Start', interactive: true, path: 'body/div[1]/a[1]', box: { x: 20, y: 200 - up, width: 100, height: 40 } },
      ...(note
        ? [
            {
              tag: 'p',
              parent: 1,
              depth: 2,
              path: 'body/div[1]/p[1]',
              text: 'Free while',
              styles: { 'margin-top': '16px', 'margin-bottom': '0px' },
              box: { x: 20, y: 256, width: 300, height: 21.69 },
            },
            { tag: 'span', parent: 3, depth: 3, path: 'body/div[1]/p[1]/span[1]', text: 'in beta', box: { x: 100, y: 256, width: 60, height: 21.69 } },
          ]
        : []),
    ];
    const drafts = signals(hero(false, 0), hero(true, 37.69));
    const added = drafts.find((d) => d.kind === 'added_element')!;
    expect(added.facts).toMatchObject({ text: 'Free while', subtreeText: 'Free while in beta', path: 'body/div[1]/p[1]', index: 3, marginTop: 16, marginBottom: 0, previewBox: { height: 21.69 } });
    const moved = drafts.find((d) => d.kind === 'layout_shift')!;
    expect(moved.facts).toMatchObject({ dy: -37.69, previewPath: 'body/div[1]', productionPath: 'body/div[1]', previewIndex: 1, productionIndex: 1 });
  });

  it('[VISUAL-003] reports a descendant that moved differently from its ancestor on its own', () => {
    const preview = card(140);
    preview[2] = { ...preview[2]!, box: { x: 150, y: 200, width: 100, height: 40 } };
    expect(signals(card(100), preview).map((d) => [d.kind, d.selector, d.facts?.dx])).toEqual([
      ['layout_shift', 'section#card', 0],
      ['layout_shift', 'body/section[1]/button[1]', 120],
    ]);
  });

  it('[VISUAL-003] reports the innermost resized element and not the ancestors that grew with it', () => {
    const preview = card(100);
    preview[0] = { ...preview[0]!, box: { x: 20, y: 100, width: 300, height: 150 } };
    preview[1] = { ...preview[1]!, box: { x: 30, y: 110, width: 200, height: 60 } };
    const drafts = signals(card(100), preview).filter((d) => d.kind === 'size_change');
    expect(drafts.map((d) => [d.selector, d.facts?.dh])).toEqual([['body/section[1]/h2[1]', 30]]);
  });

  it('[VISUAL-003] reports missing and added visible elements at their top-most node', () => {
    const drafts = signals(card(100), [{ tag: 'aside', box: { x: 20, y: 300, width: 100, height: 50 }, path: 'body/aside[1]' }]);
    expect(drafts.map((d) => [d.kind, d.selector, d.facts?.descendants])).toEqual([
      ['missing_element', 'section#card', 2],
      ['added_element', 'body/aside[1]', 0],
    ]);
    const hidden = card(100).map((n) => ({ ...n, visible: false }));
    expect(kinds(hidden, [])).toEqual([]);
  });

  it('[VISUAL-003] reports a positioned element newly covering a control', () => {
    const banner: NodeSpec = { tag: 'div', attrs: { id: 'cookie' }, styles: { position: 'fixed' }, box: { x: 0, y: 150, width: 400, height: 80 }, path: 'body/div[1]' };
    const drafts = signals(card(100), [...card(100), banner]).filter((d) => d.kind === 'overlay');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ selector: 'div#cookie', severityHint: 'high' });
    expect(drafts[0]!.facts).toMatchObject({ newElement: true, controls: [{ selector: 'body/section[1]/button[1]', coveredRatio: 1 }] });
    // The same overlap in production is not new.
    expect(kinds([...card(100), banner], [...card(100), banner])).toEqual([]);
    // A static element, an ancestor, or an element that lets clicks through is not an overlay.
    expect(kinds(card(100), [...card(100), { ...banner, styles: { position: 'static' } }])).toEqual(['added_element']);
    expect(kinds(card(100), [...card(100), { ...banner, styles: { position: 'fixed', 'pointer-events': 'none' } }])).toEqual(['added_element']);
    expect(kinds(card(100), card(100, { position: 'absolute' }))).toEqual([]);
  });

  it('[VISUAL-003] reports typography, colour, spacing and radius changes once for the top-most element', () => {
    const before = { 'font-size': '16px', 'font-family': 'Inter', color: 'rgb(0, 0, 0)', 'padding-top': '8px', 'border-radius': '4px' };
    const after = { 'font-size': '18px', 'font-family': 'Inter', color: 'rgb(40, 40, 40)', 'padding-top': '12px', 'border-radius': '9999px' };
    const drafts = signals(card(100, before), card(100, after));
    expect(drafts.map((d) => [d.kind, d.selector, d.facts?.affectedDescendants])).toEqual([
      ['typography_change', 'section#card', 2],
      ['colour_change', 'section#card', 2],
      ['spacing_change', 'section#card', 2],
      ['border_radius_change', 'section#card', 2],
    ]);
    expect(drafts[0]!.facts?.changed).toEqual({ 'font-size': { production: '16px', preview: '18px' } });
  });

  it('[VISUAL-003] does not treat a style captured on one side only as a change', () => {
    expect(kinds(card(100, { 'font-size': '16px' }), card(100, {}))).toEqual([]);
  });

  it('[VISUAL-003] reports a changed image source, ignoring the origin', () => {
    const img = (src: string): NodeSpec[] => [{ tag: 'img', role: 'img', name: 'Hero', attrs: { src }, box: { x: 0, y: 0, width: 400, height: 200 }, path: 'body/img[1]' }];
    expect(kinds(img('https://app.example.com/img/hero.png'), img('https://preview.example.com/img/hero.png'))).toEqual([]);
    const changed = signals(img('https://app.example.com/img/hero.png'), img('https://preview.example.com/img/hero-v2.png'));
    expect(changed.map((d) => [d.kind, d.needsPixelSupport])).toEqual([['image_change', false]]);
    // Only the build hash in the file name differs: kept only if the pixels differ too.
    const rehashed = signals(img('/assets/hero.3f9a1b2c4d.png'), img('/assets/hero.77aa01bc9d.png'));
    expect(rehashed.map((d) => [d.kind, d.needsPixelSupport])).toEqual([['image_change', true]]);
  });
});
