import type { Box, DomNode, DomSnapshot } from '@yomorai/schemas';
import { clip, describeNode, hasAncestor, indexNodes, isDataOnlyTextChange, matchNodes, selectorFor } from '@yomorai/analysis-dom';
import type { NodeMatch, ObservationDraft } from '@yomorai/analysis-dom';
import { area, coveredRatio, intersection } from './geometry.ts';

/** A structural observation before pixels are taken into account. */
export interface StructuralDraft extends ObservationDraft {
  /** Element boxes (CSS pixels) this observation accounts for, in either environment. */
  boxes: Box[];
  /** Kept only when a differing pixel region overlaps one of the boxes. */
  needsPixelSupport?: boolean;
}

export interface StructuralOptions {
  shiftPx: number;
  maskedProduction?: Set<number>;
  maskedPreview?: Set<number>;
  match?: NodeMatch;
}

const TYPOGRAPHY = (k: string) => k === 'font-family' || k === 'font-size' || k === 'font-weight' || k === 'line-height';
const COLOUR = (k: string) => k === 'color' || k === 'background-color';
const SPACING = (k: string) => /^(margin|padding)(-|$)/.test(k);
const RADIUS = (k: string) => /^border(-[a-z]+)*-radius$/.test(k);
const POSITIONED = new Set(['fixed', 'absolute', 'sticky']);

type StyleDiff = Record<string, { production: string; preview: string }>;

/** Properties captured on both sides whose values differ. A property missing on one side is not a difference. */
function styleDiff(a: DomNode, b: DomNode, wanted: (k: string) => boolean): StyleDiff | null {
  const out: StyleDiff = {};
  for (const key of Object.keys(a.styles).filter(wanted).sort()) {
    const before = a.styles[key];
    const after = b.styles[key];
    if (before === undefined || after === undefined || before === after) continue;
    out[key] = { production: before, preview: after };
  }
  return Object.keys(out).length > 0 ? out : null;
}

const stripOrigin = (url: string): string => url.replace(/https?:\/\/[^/\s,]+/g, '');
const stripHashes = (url: string): string => url.replace(/[0-9a-f]{8,}/gi, '#').replace(/([._-])[A-Za-z0-9_-]{8,}(?=\.[a-z0-9]+(?:[?\s,]|$))/g, '$1#');

const px = (n: number): number => Math.round(n * 100) / 100;
/** A computed length in CSS pixels (`16px`), or null when it was not captured or is not in pixels. */
const pxValue = (v: string | undefined): number | null => {
  const m = v === undefined ? null : /^(-?\d+(?:\.\d+)?)px$/.exec(v.trim());
  return m ? Number(m[1]) : null;
};
/** Own text of an element and of the listed descendants, in document order, whitespace-collapsed and capped. */
function subtreeText(top: DomNode, descendantIds: number[], byId: Map<number, DomNode>): string {
  const parts = [top, ...[...descendantIds].sort((a, b) => a - b).map((d) => byId.get(d))].map((x) => x?.text.trim() ?? '').filter((t) => t !== '');
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 500);
}
const paintable = (n: DomNode): n is DomNode & { box: Box } => n.visible && n.box !== null && n.box.width > 0 && n.box.height > 0;
const overlaps = (a: Box, b: Box): Box | null => {
  const i = intersection(a, b);
  return i && i.width > 1 && i.height > 1 ? i : null;
};

/**
 * VISUAL-003: differences in geometry, presence, stacking and computed style
 * between matched elements of two snapshots. Elements inside masked regions
 * produce nothing.
 */
/** Only margin-left and margin-right changed, each from the same value to the same value. */
const centringOnly = (diff: StyleDiff): boolean => {
  const keys = Object.keys(diff);
  const l = diff['margin-left'];
  const r = diff['margin-right'];
  return keys.length === 2 && !!l && !!r && l.production === r.production && l.preview === r.preview;
};
const sameBox = (x: Box | null, y: Box | null): boolean => x !== null && y !== null && x.x === y.x && x.y === y.y && x.width === y.width && x.height === y.height;

export function structuralSignals(production: DomSnapshot, preview: DomSnapshot, options: StructuralOptions): StructuralDraft[] {
  const prodById = indexNodes(production);
  const prevById = indexNodes(preview);
  const match = options.match ?? matchNodes(production, preview);
  const maskedProd = options.maskedProduction ?? new Set<number>();
  const maskedPrev = options.maskedPreview ?? new Set<number>();
  const drafts: StructuralDraft[] = [];
  const prodFor = new Map<number, number>();

  const pairs: { a: DomNode; b: DomNode }[] = [];
  for (const [prodId, prevId] of match.pairs) {
    prodFor.set(prevId, prodId);
    const a = prodById.get(prodId);
    const b = prevById.get(prevId);
    if (a && b && !maskedProd.has(a.id) && !maskedPrev.has(b.id)) pairs.push({ a, b });
  }
  pairs.sort((p, q) => p.a.depth - q.a.depth || p.a.id - q.a.id);
  const visiblePairs = pairs.filter((p): p is { a: DomNode & { box: Box }; b: DomNode & { box: Box } } => paintable(p.a) && paintable(p.b));

  /** Walks up the production tree to the nearest ancestor for which `pick` returns a value. */
  const nearest = <T>(node: DomNode, pick: (id: number) => T | undefined): T | undefined => {
    let current = node.parent;
    let guard = 0;
    while (current !== null && guard++ < 10_000) {
      const hit = pick(current);
      if (hit !== undefined) return hit;
      current = prodById.get(current)?.parent ?? null;
    }
    return undefined;
  };

  // --- layout shift: report the top-most moved element, count the ones it carried along.
  const moved = new Map<number, { dx: number; dy: number; root: number }>();
  const carried = new Map<number, number>();
  for (const { a, b } of visiblePairs) {
    const dx = b.box.x - a.box.x;
    const dy = b.box.y - a.box.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < options.shiftPx || (dx === 0 && dy === 0)) continue;
    const parent = nearest(a, (id) => moved.get(id));
    const inherited = parent !== undefined && Math.abs(parent.dx - dx) <= 1 && Math.abs(parent.dy - dy) <= 1;
    const root = inherited ? parent.root : a.id;
    moved.set(a.id, { dx, dy, root });
    if (inherited) carried.set(root, (carried.get(root) ?? 0) + 1);
  }
  for (const { a, b } of visiblePairs) {
    const m = moved.get(a.id);
    if (!m || m.root !== a.id) continue;
    const direction = [m.dy !== 0 ? `${px(Math.abs(m.dy))}px ${m.dy > 0 ? 'down' : 'up'}` : '', m.dx !== 0 ? `${px(Math.abs(m.dx))}px ${m.dx > 0 ? 'right' : 'left'}` : '']
      .filter(Boolean)
      .join(' and ');
    drafts.push({
      category: 'visual',
      kind: 'layout_shift',
      severityHint: b.interactive ? 'medium' : 'low',
      selector: selectorFor(b),
      region: b.box,
      boxes: [a.box, b.box],
      summary: `${describeNode(b)} moved ${direction}`,
      // CLASS-018: where the moved element sits in each document (path and document-order index), so a
      // displacement can be traced to an element added before it or inside it.
      facts: {
        productionBox: a.box,
        previewBox: b.box,
        dx: m.dx,
        dy: m.dy,
        selector: selectorFor(b),
        affectedDescendants: carried.get(a.id) ?? 0,
        productionPath: a.path,
        previewPath: b.path,
        productionIndex: a.id,
        previewIndex: b.id,
      },
    });
  }

  // --- presence: top-most visible elements that exist on one side only.
  const presence = (ids: number[], byId: Map<number, DomNode>, masked: Set<number>, kind: 'missing_element' | 'added_element') => {
    const set = new Set(
      ids.filter((id) => {
        const n = byId.get(id);
        return n !== undefined && paintable(n) && !masked.has(id);
      }),
    );
    const descendants = new Map<number, number>();
    const members = new Map<number, number[]>();
    const tops: number[] = [];
    for (const id of set) {
      const n = byId.get(id);
      if (!n) continue;
      let top: number | null = null;
      let current = n.parent;
      let guard = 0;
      while (current !== null && guard++ < 10_000) {
        if (set.has(current)) top = current;
        current = byId.get(current)?.parent ?? null;
      }
      if (top === null) tops.push(id);
      else {
        descendants.set(top, (descendants.get(top) ?? 0) + 1);
        members.set(top, [...(members.get(top) ?? []), id]);
      }
    }
    for (const id of tops) {
      const n = byId.get(id);
      if (!n || !n.box) continue;
      const missing = kind === 'missing_element';
      drafts.push({
        category: 'visual',
        kind,
        severityHint: missing ? 'medium' : 'low',
        selector: selectorFor(n),
        region: n.box,
        boxes: [n.box],
        summary: `${describeNode(n)} is visible in ${missing ? 'production' : 'preview'} and absent in ${missing ? 'preview' : 'production'}`,
        facts: {
          [missing ? 'productionBox' : 'previewBox']: n.box,
          tag: n.tag,
          role: n.role,
          name: n.name,
          text: n.text,
          descendants: descendants.get(id) ?? 0,
          // CLASS-017: the text of the whole added or removed subtree, in document order, so a note wrapped in
          // a container is still found by its words.
          subtreeText: subtreeText(n, members.get(id) ?? [], byId),
          // CLASS-018: where the element sits (path, document-order index) and the vertical space it takes,
          // with its margins when they were captured, in the snapshot it exists in.
          path: n.path,
          index: n.id,
          marginTop: pxValue(n.styles['margin-top']),
          marginBottom: pxValue(n.styles['margin-bottom']),
        },
      });
    }
    return set;
  };
  const missingIds = presence(match.onlyProduction, prodById, maskedProd, 'missing_element');
  const addedIds = presence(match.onlyPreview, prevById, maskedPrev, 'added_element');

  // --- size: report the innermost resized elements; ancestors that merely grew or shrank with them are left out.
  const resized = new Map<number, { dw: number; dh: number }>();
  for (const { a, b } of visiblePairs) {
    const dw = b.box.width - a.box.width;
    const dh = b.box.height - a.box.height;
    if ((dw !== 0 || dh !== 0) && Math.max(Math.abs(dw), Math.abs(dh)) >= options.shiftPx) resized.set(a.id, { dw, dh });
  }
  const derived = new Set<number>();
  for (const id of resized.keys()) {
    const p = prodById.get(id)?.parent;
    if (p !== null && p !== undefined) derived.add(p);
  }
  for (const id of missingIds) {
    const p = prodById.get(id)?.parent;
    if (p !== null && p !== undefined) derived.add(p);
  }
  for (const id of addedIds) {
    const p = prevById.get(id)?.parent;
    const q = p === null || p === undefined ? undefined : prodFor.get(p);
    if (q !== undefined) derived.add(q);
  }
  for (const { a, b } of visiblePairs) {
    const r = resized.get(a.id);
    if (!r || derived.has(a.id) || a.tag === 'html' || a.tag === 'body') continue;
    drafts.push({
      category: 'visual',
      kind: 'size_change',
      severityHint: 'low',
      selector: selectorFor(b),
      region: b.box,
      boxes: [a.box, b.box],
      summary: `${describeNode(b)} changed size from ${px(a.box.width)}×${px(a.box.height)} to ${px(b.box.width)}×${px(b.box.height)}`,
      facts: { productionBox: a.box, previewBox: b.box, dw: r.dw, dh: r.dh },
    });
  }

  // --- computed style: one observation for the top-most element carrying a change.
  const styleKinds: [kind: string, wanted: (k: string) => boolean, label: string][] = [
    ['typography_change', TYPOGRAPHY, 'Typography'],
    ['colour_change', COLOUR, 'Colour'],
    ['spacing_change', SPACING, 'Spacing'],
    ['border_radius_change', RADIUS, 'Border radius'],
  ];
  for (const [kind, wanted, label] of styleKinds) {
    const changed = new Map<number, { signature: string; root: number }>();
    const inherited = new Map<number, number>();
    const own: { a: DomNode; b: DomNode & { box: Box }; diff: StyleDiff }[] = [];
    for (const { a, b } of visiblePairs) {
      const diff = styleDiff(a, b, wanted);
      if (!diff) continue;
      const signature = JSON.stringify(diff);
      const parent = nearest(a, (id) => {
        const c = changed.get(id);
        return c && c.signature === signature ? c : undefined;
      });
      const root = parent ? parent.root : a.id;
      changed.set(a.id, { signature, root });
      if (parent) inherited.set(root, (inherited.get(root) ?? 0) + 1);
      else own.push({ a, b, diff });
    }
    for (const { a, b, diff } of own) {
      const what = Object.entries(diff)
        .map(([k, v]) => `${k} ${v.production} → ${v.preview}`)
        .join('; ');
      drafts.push({
        category: 'visual',
        kind,
        severityHint: 'low',
        selector: selectorFor(b),
        region: b.box,
        boxes: [b.box],
        summary: `${label} of ${describeNode(b)} changed: ${clip(what, 120)}`,
        facts: { changed: diff, productionBox: a.box, previewBox: b.box, affectedDescendants: inherited.get(a.id) ?? 0 },
        // VISUAL-009: equal left and right margins on an element whose box did not move are auto-centring read
        // differently, not a visible change; they count only with pixels that changed there. A vertical margin is
        // never held to this (it moves what follows), nor is colour (a subtle change can fall under the threshold).
        ...(kind === 'spacing_change' && sameBox(a.box, b.box) && centringOnly(diff) ? { needsPixelSupport: true } : {}),
      });
    }
  }

  // --- images and text.
  for (const { a, b } of visiblePairs) {
    if (a.tag === 'img' && b.tag === 'img') {
      const changed: Record<string, { production: string | null; preview: string | null }> = {};
      let hashOnly = true;
      for (const attr of ['src', 'srcset']) {
        const before = a.attrs[attr] ?? null;
        const after = b.attrs[attr] ?? null;
        if (stripOrigin(before ?? '') === stripOrigin(after ?? '')) continue;
        changed[attr] = { production: before, preview: after };
        if (stripHashes(stripOrigin(before ?? '')) !== stripHashes(stripOrigin(after ?? ''))) hashOnly = false;
      }
      if (Object.keys(changed).length > 0) {
        drafts.push({
          category: 'visual',
          kind: 'image_change',
          severityHint: 'low',
          selector: selectorFor(b),
          region: b.box,
          boxes: [a.box, b.box],
          // A build hash in the file name changes on every build; that alone is a difference only if the pixels differ too.
          needsPixelSupport: hashOnly,
          summary: `Image source of ${describeNode(b)} changed`,
          facts: { changed, fileNameHashOnly: hashOnly, productionBox: a.box, previewBox: b.box },
        });
      }
    }
    if (a.text.trim() !== b.text.trim()) {
      const dataOnly = isDataOnlyTextChange(a, b);
      drafts.push({
        category: 'visual',
        kind: 'text_change',
        severityHint: dataOnly ? 'info' : 'low',
        environmentalCause: dataOnly ? 'data_only' : null,
        selector: selectorFor(b),
        region: b.box,
        boxes: [a.box, b.box],
        needsPixelSupport: true,
        summary: `Text of ${selectorFor(b)} renders differently: "${clip(a.text.trim(), 40)}" became "${clip(b.text.trim(), 40)}"`,
        facts: { text: { production: a.text, preview: b.text }, structureIdentical: dataOnly, productionBox: a.box, previewBox: b.box },
      });
    }
  }

  // --- overlays: a positioned element newly covering a control.
  const controls = preview.nodes.filter((n): n is DomNode & { box: Box } => n.interactive && paintable(n) && !maskedPrev.has(n.id));
  for (const e of preview.nodes) {
    if (!paintable(e) || maskedPrev.has(e.id) || !POSITIONED.has(e.styles['position'] ?? '') || e.styles['pointer-events'] === 'none') continue;
    const prodE = prodById.get(prodFor.get(e.id) ?? -1);
    const covered: { selector: string; box: Box; intersection: Box; coveredRatio: number }[] = [];
    for (const c of controls) {
      if (c.id === e.id || hasAncestor(c, e.id, prevById) || hasAncestor(e, c.id, prevById)) continue;
      const hit = overlaps(e.box, c.box);
      if (!hit) continue;
      const prodC = prodById.get(prodFor.get(c.id) ?? -1);
      const existed = prodE !== undefined && prodC !== undefined && paintable(prodE) && paintable(prodC) && POSITIONED.has(prodE.styles['position'] ?? '') && overlaps(prodE.box, prodC.box) !== null;
      if (existed) continue;
      covered.push({ selector: selectorFor(c), box: c.box, intersection: hit, coveredRatio: coveredRatio(c.box, e.box) });
    }
    if (covered.length === 0) continue;
    const worst = Math.max(...covered.map((c) => c.coveredRatio));
    drafts.push({
      category: 'visual',
      kind: 'overlay',
      severityHint: worst >= 0.5 ? 'high' : 'medium',
      selector: selectorFor(e),
      region: e.box,
      boxes: [e.box],
      summary: `${describeNode(e)} (position ${e.styles['position']}) overlaps ${covered.length} control(s) in preview that it does not overlap in production`,
      facts: { overlayBox: e.box, position: e.styles['position'], controls: covered, newElement: prodE === undefined },
    });
  }

  return drafts.filter((d) => d.boxes.every((b) => area(b) > 0));
}
