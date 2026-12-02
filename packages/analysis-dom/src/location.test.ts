import { describe, expect, it } from 'vitest';
import type { DomNode, DomSnapshot } from '@yomorai/schemas';
import { sampleObservation } from '../../schemas/src/testing.ts';
import { anchorOf, locationOf, placeObservation } from './location.ts';

let next = 0;
const node = (over: Partial<DomNode> & Pick<DomNode, 'tag'>): DomNode => ({
  id: next++,
  parent: null,
  depth: 0,
  attrs: {},
  text: '',
  box: { x: 0, y: 0, width: 1000, height: 1000 },
  visible: true,
  interactive: false,
  role: null,
  name: null,
  styles: {},
  path: '',
  ...over,
});

function page(): DomSnapshot {
  next = 0;
  const body = node({ tag: 'body', path: 'body' });
  const main = node({ tag: 'main', parent: body.id, depth: 1, path: 'body/main' });
  const hero = node({ tag: 'section', parent: main.id, depth: 2, attrs: { id: 'hero' }, path: 'body/main/section[1]', box: { x: 0, y: 0, width: 1000, height: 400 } });
  const h1 = node({ tag: 'h1', parent: hero.id, depth: 3, text: 'Find the role worth moving for.', role: 'heading', path: 'body/main/section[1]/h1', box: { x: 100, y: 100, width: 600, height: 60 } });
  const note = node({
    tag: 'p',
    parent: hero.id,
    depth: 3,
    attrs: { role: 'note' },
    text: 'Free while in beta — every feature, no card',
    path: 'body/main/section[1]/p[2]',
    box: { x: 100, y: 180, width: 600, height: 30 },
  });
  const steps = node({ tag: 'section', parent: main.id, depth: 2, path: 'body/main/section[2]', box: { x: 0, y: 400, width: 1000, height: 400 } });
  const h2 = node({ tag: 'h2', parent: steps.id, depth: 3, text: 'How it works', role: 'heading', path: 'body/main/section[2]/h2', box: { x: 100, y: 420, width: 600, height: 40 } });
  const more = node({ tag: 'a', parent: steps.id, depth: 3, text: 'Learn more', role: 'link', path: 'body/main/section[2]/a[1]', box: { x: 100, y: 500, width: 100, height: 20 } });
  const more2 = node({ tag: 'a', parent: steps.id, depth: 3, text: 'Learn more', role: 'link', path: 'body/main/section[2]/a[2]', box: { x: 100, y: 540, width: 100, height: 20 } });
  return {
    url: 'https://x.example/',
    title: 'X',
    viewport: { width: 1000, height: 800 },
    document: { width: 1000, height: 1000 },
    nodes: [body, main, hero, h1, note, steps, h2, more, more2],
    truncated: false,
  };
}

describe('element location', () => {
  it('[GH-009] names the page, the section by its id or heading and the element by role and text', () => {
    const dom = page();
    expect(locationOf(dom, '/', { selector: 'body/main/section[1]/p[2]' })).toBe('Home › Hero ("Find the role worth moving for.") › note "Free while in beta — every feature, no…"');
    expect(locationOf(dom, '/pricing', { selector: 'body/main/section[2]/a[1]' })).toBe('/pricing › Section ("How it works") › link "Learn more"');
    // Without a selector, the smallest element that holds the region.
    expect(locationOf(dom, '/', { region: { x: 110, y: 185, width: 50, height: 10 } })).toContain('note "Free while in beta');
    expect(locationOf(dom, '/', { selector: 'body/nowhere' })).toBeNull();
  });

  it('[GH-009] anchors by unique text, by the nearest id when the text repeats, and by nothing otherwise', () => {
    const dom = page();
    expect(anchorOf(dom, { selector: 'body/main/section[1]/h1' })).toEqual({ text: 'Find the role worth moving for.', textEnd: null, id: 'hero' });
    // "Learn more" occurs twice: no text fragment, and no id on the way up.
    expect(anchorOf(dom, { selector: 'body/main/section[2]/a[2]' })).toEqual({ text: null, textEnd: null, id: null });
    expect(anchorOf(dom, { selector: 'body/main/section[1]/p[2]' })).toMatchObject({ text: 'Free while in beta — every feature, no card', id: 'hero' });
  });

  it('[CLASS-020, GH-009] the element names are recorded for every observation, also one that already has a location', () => {
    const dom = page();
    dom.nodes.find((n) => n.path === 'body/main/section[1]/p[2]')!.attrs = { role: 'note', class: 'hero-note muted', 'data-testid': 'beta-note' };
    const names = { id: null, testId: 'beta-note', classes: ['hero-note', 'muted'], name: null };
    const located = sampleObservation({ selector: 'body/main/section[1]/p[2]', location: 'Home › Hero › note', facts: {} });
    const placed = placeObservation(located, '/', dom, null, null);
    expect(placed.facts['elementNames']).toEqual(names);
    // The location it had is kept, and nothing else is recomputed for it.
    expect(placed.location).toBe('Home › Hero › note');
    expect(placed.anchors).toEqual(located.anchors);
    // Without a location: location, anchors and names.
    const fresh = placeObservation(sampleObservation({ selector: 'body/main/section[1]/p[2]', facts: {} }), '/', dom, null, null);
    expect(fresh).toMatchObject({
      location: 'Home › Hero ("Find the role worth moving for.") › note "Free while in beta — every feature, no…"',
      anchors: { preview: { id: 'hero' } },
      facts: { elementNames: names },
    });
    // Names already recorded are kept; production is searched by its own region when the preview lacks the element.
    expect(placeObservation(sampleObservation({ selector: 'x', facts: { elementNames: { id: 'kept' } } }), '/', dom, dom, null).facts['elementNames']).toEqual({ id: 'kept' });
    expect(placeObservation(sampleObservation({ selector: 'body/gone', location: 'L', facts: {} }), '/', null, dom, { x: 110, y: 185, width: 50, height: 10 }).facts['elementNames']).toEqual(names);
  });

  it('[GH-011] names an element without text or role by its class or id, else by the text it holds, never as a bare "element"', () => {
    const at = (attrs: Record<string, string>, children: { tag: string; text?: string; role?: string }[] = [], tag = 'div') => {
      const dom = page();
      const hero = dom.nodes.find((n) => n.attrs['id'] === 'hero')!;
      const box = { x: 100, y: 250, width: 600, height: 100 };
      const el = node({ tag, parent: hero.id, depth: 3, attrs, path: 'body/main/section[1]/div[1]', box });
      dom.nodes.push(
        el,
        ...children.map((c, i) =>
          node({ tag: c.tag, parent: el.id, depth: 4, text: c.text ?? '', role: c.role ?? null, path: `body/main/section[1]/div[1]/${c.tag}[${i + 1}]`, box: { ...box, height: 20 } }),
        ),
      );
      return locationOf(dom, '/', { selector: 'body/main/section[1]/div[1]' })!.split(' › ').at(-1);
    };
    expect(at({ class: 'hero__content flex flex-col' })).toBe('content block (hero__content)');
    expect(at({ class: 'mt-4 flex md:grid pricing-card--active' })).toBe('card (pricing-card)');
    expect(at({ class: 'heroActions' })).toBe('actions (heroActions)');
    expect(at({ id: 'signup-panel' })).toBe('panel (signup-panel)');
    // Utility and generated class names say nothing: the first text inside names it.
    expect(
      at({ class: 'flex items-center gap-4 css-1x2y3z sc-AxjAm' }, [
        { tag: 'a', text: 'Start mapping', role: 'link' },
        { tag: 'a', text: 'How it works' },
      ]),
    ).toBe('block containing "Start mapping"');
    expect(at({ class: 'px-2 text-center' })).toBe('empty block');
    // A tag that names what it is, and an element with text of its own, keep their nouns.
    expect(at({}, [], 'nav')).toBe('navigation');
    for (const attrs of [{ class: 'hero__content' }, { class: 'flex' }, {}] as Record<string, string>[]) expect(at(attrs, [{ tag: 'span', text: 'x' }])).not.toBe('element');
  });
});
