import { describe, expect, it } from 'vitest';
import { Observation } from '@yomorai/schemas';
import type { Box } from '@yomorai/schemas';
import { compareVisual, thirdPartyDiffers } from './compare.ts';
import type { CompareVisualInput } from './compare.ts';
import { rasteriseMask } from './diff.ts';
import { decodePng } from './png.ts';
import { BLUE, RED, png, visualConfig } from './testing.ts';
import { CONTEXT, EVIDENCE, snapshot } from '../../analysis-dom/src/testing.ts';
import type { NodeSpec } from '../../analysis-dom/src/testing.ts';

const W = 400;
const H = 300;
const body: NodeSpec = { tag: 'body', path: 'body', box: { x: 0, y: 0, width: W, height: H } };
const dom = (nodes: NodeSpec[] = []) => snapshot([body, ...nodes]);
const run = (input: Partial<CompareVisualInput> & Pick<CompareVisualInput, 'production' | 'preview'>) =>
  compareVisual({ config: visualConfig(), context: CONTEXT, evidence: EVIDENCE, idPrefix: 'vis', ...input });
const kinds = (r: { observations: Observation[] }) => r.observations.map((o) => o.kind);

describe('compareVisual: pixels', () => {
  it('[VISUAL-001] reports ratio 0 and no difference for identical renders', () => {
    const shot = png(W, H, [{ box: { x: 20, y: 20, width: 100, height: 40 }, colour: BLUE }]);
    const r = run({ production: { png: shot, dom: dom() }, preview: { png: shot, dom: dom() } });
    expect(r).toMatchObject({ diffRatio: 0, observations: [], regions: [], diffMask: null, comparable: true, gaps: [] });
  });

  it('[VISUAL-001] produces a diff ratio, a diff mask and a bounding region for a changed area', () => {
    const box: Box = { x: 40, y: 60, width: 80, height: 30 };
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: png(W, H, [{ box, colour: RED }]), dom: dom() } });
    expect(r.diffRatio).toBeCloseTo((80 * 30) / (W * H), 10);
    expect(r.regions).toEqual([box]);
    expect(kinds(r)).toEqual(['pixel_change']);
    expect(r.observations[0]).toMatchObject({ id: 'vis-1', region: box, completeness: 1, deterministicFailure: false, environmentalCause: null });
    const mask = decodePng(r.diffMask!());
    expect([mask.width, mask.height]).toEqual([W, H]);
    expect(mask.data[(60 * W + 40) * 4 + 3]).toBe(255);
    expect(mask.data[3]).toBe(0);
    for (const o of r.observations) expect(Observation.parse(o)).toEqual(o);
  });

  it('[VISUAL-001] treats ratios at or below ignoreRatio as identical', () => {
    const dot = png(W, H, [{ box: { x: 10, y: 10, width: 2, height: 2 }, colour: RED }]);
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: dot, dom: dom() } });
    expect(r.diffRatio).toBeGreaterThan(0);
    expect(r.diffRatio).toBeLessThanOrEqual(0.0005);
    expect(r.observations).toEqual([]);
    expect(r.regions).toEqual([]);
  });

  it('[VISUAL-001] honours the per-pixel threshold', () => {
    const faint = png(W, H, [{ box: { x: 40, y: 60, width: 80, height: 30 }, colour: [250, 250, 250] }]);
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: faint, dom: dom() } });
    expect(r.diffRatio).toBe(0);
    const strict = run({ production: { png: png(W, H), dom: dom() }, preview: { png: faint, dom: dom() }, config: visualConfig({ pixelThreshold: 0 }) });
    expect(strict.diffRatio).toBeGreaterThan(0);
  });

  it('[VISUAL-001] separates distant changes into regions and merges near ones', () => {
    const preview = png(W, H, [
      { box: { x: 10, y: 10, width: 20, height: 20 }, colour: RED },
      { box: { x: 40, y: 10, width: 20, height: 20 }, colour: RED },
      { box: { x: 300, y: 200, width: 20, height: 20 }, colour: RED },
    ]);
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: preview, dom: dom() } });
    expect(r.regions).toEqual([
      { x: 10, y: 10, width: 50, height: 20 },
      { x: 300, y: 200, width: 20, height: 20 },
    ]);
  });

  it('[VISUAL-001] pads differently sized screenshots and reports the size change', () => {
    const r = run({
      production: { png: png(W, H), dom: dom() },
      preview: { png: png(W, H + 100), dom: snapshot([body], { document: { width: W, height: H + 100 } }) },
    });
    expect(kinds(r)).toEqual(['document_size_change']);
    expect(r.observations[0]!.facts).toMatchObject({ production: { width: W, height: H }, preview: { width: W, height: H + 100 }, dh: 100, paddedTo: { width: W, height: H + 100 } });
    expect(r.diffRatio).toBeCloseTo(100 / (H + 100), 10);
    expect(r.regions).toEqual([{ x: 0, y: H, width: W, height: 100 }]);
  });

  it('[VISUAL-001] compares tall screenshots tile by tile without losing changes at tile edges', () => {
    const tall = 4100;
    const rects = [
      { box: { x: 10, y: 100, width: 30, height: 30 }, colour: RED },
      { box: { x: 10, y: 1990, width: 30, height: 20 }, colour: RED },
      { box: { x: 10, y: 4050, width: 30, height: 30 }, colour: RED },
    ];
    const tallDom = () => snapshot([{ ...body, box: { x: 0, y: 0, width: W, height: tall } }]);
    const r = run({ production: { png: png(W, tall), dom: tallDom() }, preview: { png: png(W, tall, rects), dom: tallDom() } });
    expect(r.regions).toEqual(rects.map((x) => x.box));
    expect(r.diffRatio).toBeCloseTo((900 + 600 + 900) / (W * tall), 10);
  });

  it('[VISUAL-001] reports regions in CSS pixels at device scale factor 2', () => {
    const preview = png(W * 2, H * 2, [{ box: { x: 80, y: 120, width: 160, height: 60 }, colour: RED }]);
    const r = run({ production: { png: png(W * 2, H * 2), dom: dom() }, preview: { png: preview, dom: dom() } });
    expect(r.regions).toEqual([{ x: 40, y: 60, width: 80, height: 30 }]);
  });

  it('[VISUAL-001] summarises unexplained regions beyond the thirty largest in one observation instead of dropping them', () => {
    const dots = Array.from({ length: 40 }, (_, i) => ({ box: { x: 10 + (i % 8) * 48, y: 10 + Math.floor(i / 8) * 48, width: i < 30 ? 6 : 4, height: 4 }, colour: RED }));
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: png(W, H, dots), dom: dom() } });
    expect(r.regions).toHaveLength(40);
    expect(r.observations).toHaveLength(31);
    const summary = r.observations.find((o) => o.facts.aggregated === true)!;
    expect(summary.facts).toMatchObject({ regionCount: 10, diffPixels: 160 });
    expect(r.observations.every((o) => o.kind === 'pixel_change')).toBe(true);
  });

  it('[CLASS-004] returns a gap and no visual observation when a screenshot is missing or unreadable', () => {
    const missing = run({ production: { png: png(W, H), dom: dom() }, preview: { png: null, dom: dom() } });
    expect(missing).toMatchObject({ observations: [], comparable: false, diffRatio: 0, diffMask: null });
    expect(missing.gaps).toEqual([{ kind: 'screenshot', environment: 'preview', reason: expect.any(String) }]);
    const broken = run({ production: { png: new Uint8Array([1, 2, 3]), dom: dom() }, preview: { png: png(W, H), dom: dom() } });
    expect(broken.comparable).toBe(false);
    expect(broken.gaps[0]).toMatchObject({ kind: 'screenshot', environment: 'production' });
    expect(
      run({ production: null, preview: null })
        .gaps.map((g) => g.kind)
        .sort(),
    ).toEqual(['dom_snapshot', 'dom_snapshot', 'screenshot', 'screenshot']);
  });
});

describe('compareVisual: masking', () => {
  const clock: Box = { x: 20, y: 250, width: 120, height: 20 };
  const footer = (text: string): NodeSpec => ({ tag: 'time', text, box: clock, path: 'body/footer[1]/time[1]' });

  it('[VISUAL-002] masks a timestamp region, excludes it from the ratio and lists it', () => {
    const r = run({
      production: { png: png(W, H, [{ box: clock, colour: BLUE }]), dom: dom([footer('10:41:07')]) },
      preview: { png: png(W, H, [{ box: clock, colour: RED }]), dom: dom([footer('10:42:31')]) },
    });
    expect(r.diffRatio).toBe(0);
    expect(r.observations).toEqual([]);
    expect(r.masked).toEqual([{ selector: 'body/footer[1]/time[1]', reason: 'dynamic content: <time> element', box: clock }]);
  });

  it('[VISUAL-010] leaves out the anti-aliased edge a masked clock paints one pixel past its box', () => {
    // Linux Chromium paints the seconds digit "4" one pixel past the <time> box's right edge, which
    // falls on a whole pixel; "2" does not. Elsewhere the page changed, so regions are reported.
    const other: Box = { x: 20, y: 100, width: 50, height: 50 };
    const edge = (x: number, y: number): Box => ({ x, y, width: 1, height: 1 });
    const right = clock.x + clock.width;
    const r = run({
      production: { png: png(W, H, [{ box: clock, colour: BLUE }]), dom: dom([footer('10:41:02')]) },
      preview: {
        png: png(W, H, [
          { box: clock, colour: RED },
          { box: edge(right, 261), colour: RED },
          { box: edge(clock.x - 1, 255), colour: RED },
          { box: edge(60, clock.y - 1), colour: RED },
          { box: edge(90, clock.y + clock.height), colour: RED },
          { box: other, colour: RED },
        ]),
        dom: dom([footer('10:41:04')]),
      },
    });
    expect(r.regions).toEqual([other]);
    expect(r.observations.map((o) => o.region)).toEqual([other]);
    expect(r.masked).toEqual([{ selector: 'body/footer[1]/time[1]', reason: 'dynamic content: <time> element', box: clock }]);
  });

  it('[VISUAL-010] the padding is one device pixel only: a real one-pixel change two device pixels past a masked edge is reported, one exactly adjacent is absorbed', () => {
    // The trade-off the padding makes: a change confined to the single device pixel next to a masked
    // element cannot be told from that element's anti-aliased ink, so it is not compared. One pixel
    // further out it is compared like any other pixel.
    // As in the run that found VISUAL-010, the masked clock and the page elsewhere changed too, so regions are reported.
    const other: Box = { x: 20, y: 100, width: 50, height: 50 };
    const right = clock.x + clock.width;
    const pixel = (x: number): Box => ({ x, y: 261, width: 1, height: 1 });
    const production = { png: png(W, H, [{ box: clock, colour: BLUE }]), dom: dom([footer('10:41:02')]) };
    const changedAt = (x: number) =>
      run({
        production,
        preview: {
          png: png(W, H, [
            { box: clock, colour: RED },
            { box: pixel(x), colour: RED },
            { box: other, colour: RED },
          ]),
          dom: dom([footer('10:41:02')]),
        },
      });

    const beyond = changedAt(right + 1);
    expect(beyond.regions).toContainEqual(pixel(right + 1));
    expect(beyond.observations.map((o) => o.region)).toContainEqual(pixel(right + 1));

    const adjacent = changedAt(right);
    expect(adjacent.regions).toEqual([other]);
    expect(adjacent.observations.map((o) => o.region)).toEqual([other]);
  });

  it('[VISUAL-010] pads a mask by one device pixel at any device scale, and no further', () => {
    const box: Box = { x: 10.5, y: 4, width: 5, height: 2 };
    for (const scale of [1, 2]) {
      const width = 40 * scale;
      const mask = rasteriseMask(width, 20 * scale, [{ box, scale }]);
      const row = (y: number) => [...mask.subarray(y * width, (y + 1) * width)].map((v, x) => (v ? x : -1)).filter((x) => x >= 0);
      const x0 = Math.floor(box.x * scale) - 1;
      const x1 = Math.ceil((box.x + box.width) * scale) + 1;
      const cols = Array.from({ length: x1 - x0 }, (_, i) => x0 + i);
      expect(row(box.y * scale - 2), `scale ${scale}`).toEqual([]);
      expect(row(box.y * scale - 1), `scale ${scale}`).toEqual(cols);
      expect(row((box.y + box.height) * scale), `scale ${scale}`).toEqual(cols);
      expect(row((box.y + box.height) * scale + 1), `scale ${scale}`).toEqual([]);
    }
    // Clipped at the canvas edges.
    const corner = rasteriseMask(4, 4, [{ box: { x: 0, y: 0, width: 4, height: 4 }, scale: 1 }]);
    expect([...corner].every((v) => v === 1)).toBe(true);
  });

  it('[VISUAL-002] counts the same change when detectors are off', () => {
    const r = run({
      production: { png: png(W, H, [{ box: clock, colour: BLUE }]), dom: dom([footer('10:41:07')]) },
      preview: { png: png(W, H, [{ box: clock, colour: RED }]), dom: dom([footer('10:42:31')]) },
      config: visualConfig({ dynamicDetectors: false }),
    });
    expect(r.masked).toEqual([]);
    expect(r.diffRatio).toBeCloseTo((120 * 20) / (W * H), 10);
  });

  it('[VISUAL-002] masks configured selectors with their reason and keeps changes elsewhere', () => {
    const ticker: Box = { x: 200, y: 20, width: 150, height: 30 };
    const other: Box = { x: 20, y: 100, width: 50, height: 50 };
    const nodes: NodeSpec[] = [{ tag: 'div', attrs: { class: 'ticker' }, box: ticker, path: 'body/div[1]' }];
    const r = run({
      production: { png: png(W, H, [{ box: ticker, colour: BLUE }]), dom: dom(nodes) },
      preview: {
        png: png(W, H, [
          { box: ticker, colour: RED },
          { box: other, colour: RED },
        ]),
        dom: dom(nodes),
      },
      config: visualConfig({
        masks: [
          { selector: 'div.ticker', reason: 'live prices' },
          { selector: 'ul > li', reason: 'unsupported' },
        ],
      }),
    });
    expect(r.masked).toEqual([{ selector: 'div.ticker', reason: 'live prices', box: ticker }]);
    expect(r.regions).toEqual([other]);
    // The masked area is the ticker plus its one-pixel edge (VISUAL-010).
    expect(r.diffRatio).toBeCloseTo(2500 / (W * H - 152 * 32), 10);
    expect(r.note).toContain('ul > li');
  });

  it('[VISUAL-002] emits no structural observation for elements inside a masked region', () => {
    const r = run({
      production: {
        png: png(W, H),
        dom: dom([
          { tag: 'div', attrs: { 'aria-live': 'polite' }, box: { x: 0, y: 100, width: 200, height: 40 }, path: 'body/div[1]' },
          { tag: 'span', parent: 1, text: 'Saved', box: { x: 0, y: 100, width: 60, height: 20 }, path: 'body/div[1]/span[1]' },
        ]),
      },
      preview: {
        png: png(W, H),
        dom: dom([
          { tag: 'div', attrs: { 'aria-live': 'polite' }, box: { x: 0, y: 160, width: 200, height: 40 }, path: 'body/div[1]' },
          { tag: 'span', parent: 1, text: 'Saving', box: { x: 0, y: 160, width: 60, height: 20 }, path: 'body/div[1]/span[1]' },
        ]),
      },
    });
    expect(r.observations).toEqual([]);
    expect(r.masked).toHaveLength(2);
  });
});

describe('compareVisual: structure and causes', () => {
  const button = (y: number): NodeSpec => ({
    tag: 'button',
    role: 'button',
    name: 'Pay now',
    text: 'Pay now',
    interactive: true,
    attrs: { id: 'pay' },
    box: { x: 40, y, width: 120, height: 40 },
    path: 'body/button[1]',
  });

  it('[VISUAL-003] reports a moved button as a layout shift with both boxes and its selector, not as unexplained pixels', () => {
    const before = button(100).box as Box;
    const after = button(124).box as Box;
    const r = run({
      production: { png: png(W, H, [{ box: before, colour: BLUE }]), dom: dom([button(100)]) },
      preview: { png: png(W, H, [{ box: after, colour: BLUE }]), dom: dom([button(124)]) },
    });
    expect(kinds(r)).toEqual(['layout_shift']);
    const o = r.observations[0]!;
    expect(o.selector).toBe('button#pay');
    expect(o.facts).toMatchObject({ productionBox: before, previewBox: after, dx: 0, dy: 24, selector: 'button#pay' });
    expect(o.facts.pixelRegionCount).toBeGreaterThan(0);
    expect(o.summary).toContain('24px down');
    expect(Observation.parse(o)).toEqual(o);
  });

  it('[VISUAL-003] reports a pixel region no structural difference accounts for as pixel_change', () => {
    const stray: Box = { x: 300, y: 20, width: 40, height: 40 };
    const r = run({
      production: { png: png(W, H, [{ box: button(100).box as Box, colour: BLUE }]), dom: dom([button(100)]) },
      preview: {
        png: png(W, H, [
          { box: button(124).box as Box, colour: BLUE },
          { box: stray, colour: RED },
        ]),
        dom: dom([button(124)]),
      },
    });
    expect(kinds(r)).toEqual(['pixel_change', 'layout_shift']);
    expect(r.observations[0]!.region).toEqual(stray);
  });

  it('[CLASS-009] marks a rendered text difference under identical structure as data_only', () => {
    const name: Box = { x: 250, y: 10, width: 100, height: 20 };
    const user = (text: string): NodeSpec => ({ tag: 'span', attrs: { class: 'user-name' }, text, box: name, path: 'body/span[1]' });
    const r = run({
      production: { png: png(W, H, [{ box: { x: 250, y: 10, width: 60, height: 20 }, colour: BLUE }]), dom: dom([user('Alice')]) },
      preview: { png: png(W, H, [{ box: { x: 250, y: 10, width: 90, height: 20 }, colour: BLUE }]), dom: dom([user('Bartholomew')]) },
    });
    expect(kinds(r)).toEqual(['text_change']);
    expect(r.observations[0]).toMatchObject({ environmentalCause: 'data_only', severityHint: 'info', selector: 'body/span[1]' });
  });

  it('[CLASS-010] marks a region that also differs between two production captures as self_variance', () => {
    const banner: Box = { x: 0, y: 0, width: W, height: 60 };
    const change: Box = { x: 40, y: 200, width: 80, height: 40 };
    const r = run({
      production: { png: png(W, H, [{ box: banner, colour: BLUE }]), dom: dom() },
      productionSecondPass: { png: png(W, H, [{ box: banner, colour: RED }]), dom: dom() },
      preview: {
        png: png(W, H, [
          { box: banner, colour: [20, 160, 60] },
          { box: change, colour: RED },
        ]),
        dom: dom(),
      },
    });
    expect(r.observations.map((o) => [o.kind, o.environmentalCause, o.severityHint, o.region])).toEqual([
      ['pixel_change', 'self_variance', 'info', banner],
      ['pixel_change', null, 'medium', change],
    ]);
    expect(r.note).toBeUndefined();
  });

  // CLASS-009: a heading set in a hosted font, and the font style sheet the two environments were served in two versions.
  const headline: Box = { x: 0, y: 0, width: W, height: 30 };
  const heading = (family = '"Display", sans-serif'): NodeSpec => ({ tag: 'h1', text: 'Autumn sale', box: headline, styles: { 'font-family': family }, path: 'body/h1[1]' });
  const FONT_CSS = { resource: 'fonts.example-cdn.com/css2', kind: 'stylesheet' as const, families: ['display'] };

  it('[CLASS-009] puts pixels on text set in a font served in two versions down to that file; a changed element is still reported', () => {
    const r = run({
      production: { png: png(W, H, [{ box: button(100).box as Box, colour: BLUE }]), dom: dom([heading(), button(100)]) },
      productionSecondPass: { png: png(W, H, [{ box: button(100).box as Box, colour: BLUE }]), dom: dom([heading(), button(100)]) },
      preview: {
        png: png(W, H, [
          { box: button(124).box as Box, colour: BLUE },
          { box: headline, colour: RED },
        ]),
        dom: dom([heading(), button(124)]),
      },
      thirdPartyDiffers: [FONT_CSS],
    });
    const pixel = r.observations.find((o) => o.kind === 'pixel_change')!;
    expect(pixel).toMatchObject({ environmentalCause: 'third_party_resource', severityHint: 'info', region: headline });
    expect(pixel.summary).toContain('text set in display');
    expect(pixel.summary).toContain('served different versions of fonts.example-cdn.com/css2');
    expect(pixel.facts).toMatchObject({ thirdPartyDiffers: ['fonts.example-cdn.com/css2'], fontFamilies: ['display'] });
    // The button that moved is the pull request's, whatever the font provider served.
    expect(r.observations.find((o) => o.kind === 'layout_shift')!.environmentalCause).toBeNull();
  });

  it("[CLASS-009] a real pixel change where the differing font is not used is still the pull request's", () => {
    const picture: Box = { x: 40, y: 120, width: 120, height: 80 };
    const banner: Box = { x: 220, y: 120, width: 120, height: 80 };
    const nodes = (): NodeSpec[] => [
      heading(),
      // A background picture, and a banner whose text is in another font: neither is the provider's to change.
      { tag: 'div', attrs: { class: 'hero' }, box: picture, path: 'body/div[1]' },
      { tag: 'p', text: 'Free delivery', box: banner, styles: { 'font-family': 'Georgia, serif' }, path: 'body/p[1]' },
    ];
    const r = run({
      production: { png: png(W, H), dom: dom(nodes()) },
      productionSecondPass: { png: png(W, H), dom: dom(nodes()) },
      preview: {
        png: png(W, H, [
          { box: headline, colour: RED },
          { box: picture, colour: BLUE },
          { box: banner, colour: BLUE },
        ]),
        dom: dom(nodes()),
      },
      thirdPartyDiffers: [FONT_CSS, { resource: 'widgets.example-chat.com/widget.css', kind: 'stylesheet', families: [] }],
    });
    const byRegion = (b: Box) => r.observations.find((o) => o.kind === 'pixel_change' && o.region?.x === b.x && o.region?.y === b.y)!;
    expect(byRegion(headline).environmentalCause).toBe('third_party_resource');
    for (const b of [picture, banner]) {
      expect(byRegion(b)).toMatchObject({ environmentalCause: null, severityHint: 'medium' });
      expect(byRegion(b).summary).not.toContain('served different versions');
    }
  });

  it('[CLASS-009] text over an image is not put down to a font: the image may be what changed', () => {
    const photo: Box = { x: 0, y: 0, width: 200, height: 30 };
    const nodes = (): NodeSpec[] => [heading(), { tag: 'img', attrs: { src: '/hero.jpg', alt: 'Hero' }, box: photo, path: 'body/img[1]' }];
    const r = run({
      production: { png: png(W, H), dom: dom(nodes()) },
      productionSecondPass: { png: png(W, H), dom: dom(nodes()) },
      preview: { png: png(W, H, [{ box: headline, colour: RED }]), dom: dom(nodes()) },
      thirdPartyDiffers: [FONT_CSS],
    });
    expect(r.observations.filter((o) => o.kind === 'pixel_change').map((o) => o.environmentalCause)).toEqual([null]);
  });

  it('[CLASS-009] a style sheet that is not a font, or text in a family no differing file serves, accounts for nothing', () => {
    const base = {
      production: { png: png(W, H), dom: dom([heading()]) },
      productionSecondPass: { png: png(W, H), dom: dom([heading()]) },
      preview: { png: png(W, H, [{ box: headline, colour: RED }]), dom: dom([heading()]) },
    };
    const widget = run({ ...base, thirdPartyDiffers: [{ resource: 'widgets.example-chat.com/widget.css', kind: 'stylesheet', families: [] }] });
    expect(widget.observations.map((o) => o.environmentalCause)).toEqual([null]);
    const other = run({ ...base, thirdPartyDiffers: [{ ...FONT_CSS, families: ['body serif'] }] });
    expect(other.observations.map((o) => o.environmentalCause)).toEqual([null]);
    // Without both DOM snapshots nothing says what the pixels are: an evidence gap is never put down to a provider.
    const blind = run({ ...base, production: { png: png(W, H), dom: null }, thirdPartyDiffers: [FONT_CSS] });
    expect(blind.observations.filter((o) => o.kind === 'pixel_change').map((o) => o.environmentalCause)).toEqual([null]);
  });

  it('[CLASS-009] lists a third-party URL only when both captures loaded it with different content, by host and path, with the families it serves', () => {
    const at = (url: string, sha: string, families?: string[]) => ({ url, kind: 'font' as const, sha256: sha.repeat(64), ...(families ? { families } : {}) });
    const v1 = at('https://fonts.example-cdn.com/s/display/v8.woff2?key=k1', 'a', ['display']);
    expect(thirdPartyDiffers([v1], [at(v1.url, 'b', ['Display'])])).toEqual([{ resource: 'fonts.example-cdn.com/s/display/v8.woff2', kind: 'font', families: ['display'] }]);
    expect(thirdPartyDiffers([v1], [at(v1.url, 'b')])[0]!.families).toEqual(['display']);
    expect(thirdPartyDiffers([at(v1.url, 'a')], [at(v1.url, 'b')])[0]!.families).toEqual([]);
    expect(thirdPartyDiffers([v1], [v1])).toEqual([]);
    // A file only one environment loaded is a change of the page, not of what the provider served.
    expect(thirdPartyDiffers([v1], [at('https://fonts.example-cdn.com/s/display/v9.woff2', 'b')])).toEqual([]);
    expect(thirdPartyDiffers([], [v1])).toEqual([]);
  });

  it('[CLASS-010] says so when same-environment variance was not measured', () => {
    const r = run({ production: { png: png(W, H), dom: dom() }, preview: { png: png(W, H), dom: dom() } });
    expect(r.note).toContain('variance was not measured');
  });

  it('[VISUAL-003] still reports structural differences when the screenshots cannot be compared, at lower completeness', () => {
    const r = run({ production: { png: null, dom: dom([button(100)]) }, preview: { png: png(W, H), dom: dom([button(124)]) } });
    expect(kinds(r)).toEqual(['layout_shift']);
    expect(r.observations[0]!.completeness).toBe(0.5);
    expect(r.comparable).toBe(false);
  });

  it('[VISUAL-009] margin read differently on an element that did not move or change is not a visible change; colour is', () => {
    const box: Box = { x: 60, y: 40, width: 200, height: 100 };
    const block = (styles: Record<string, string>): NodeSpec => ({ tag: 'div', path: 'body>div', attrs: { class: 'sticky' }, box, styles });
    const shot = png(W, H, [{ box, colour: BLUE }]);
    // The same box and pixels; only the computed margin differs (a centred element read mid-animation).
    const centred = (m: string) => block({ 'margin-left': m, 'margin-right': m });
    const same = run({ production: { png: shot, dom: dom([centred('0px')]) }, preview: { png: shot, dom: dom([centred('60px')]) } });
    expect(kinds(same)).toEqual([]);
    // One side only, or a vertical margin (it moves what follows), is reported even without pixels on the element.
    const oneSide = run({
      production: { png: shot, dom: dom([block({ 'margin-left': '0px', 'margin-right': '0px' })]) },
      preview: { png: shot, dom: dom([block({ 'margin-left': '60px', 'margin-right': '0px' })]) },
    });
    expect(kinds(oneSide)).toContain('spacing_change');
    const below = run({ production: { png: shot, dom: dom([block({ 'margin-bottom': '64px' })]) }, preview: { png: shot, dom: dom([block({ 'margin-bottom': '96px' })]) } });
    expect(kinds(below)).toContain('spacing_change');
    // Pixels changed on it: the spacing change is reported.
    const moved = run({
      production: { png: shot, dom: dom([block({ 'margin-left': '0px' })]) },
      preview: {
        png: png(W, H, [
          { box, colour: BLUE },
          { box: { x: 70, y: 50, width: 20, height: 20 }, colour: RED },
        ]),
        dom: dom([block({ 'margin-left': '60px' })]),
      },
    });
    expect(kinds(moved)).toContain('spacing_change');
    // A colour change is never held to pixel support.
    const colour = run({ production: { png: shot, dom: dom([block({ color: 'rgb(0, 0, 0)' })]) }, preview: { png: shot, dom: dom([block({ color: 'rgb(1, 1, 1)' })]) } });
    expect(kinds(colour)).toContain('colour_change');
  });
});
