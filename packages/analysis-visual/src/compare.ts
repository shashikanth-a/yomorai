import type { Box, DomSnapshot, Observation, RepoConfig, ThirdPartyResource } from '@yomorai/schemas';
import { finalizeObservations, matchNodes } from '@yomorai/analysis-dom';
import type { AnalysisContext, AnalysisGap, EvidenceRefs, ObservationDraft } from '@yomorai/analysis-dom';
import { diffRasters, rasteriseMask, toCss } from './diff.ts';
import type { PixelDiff } from './diff.ts';
import { area, coveredRatio, overlapArea, sameBox } from './geometry.ts';
import { collectMasks } from './masks.ts';
import type { MaskedRegion } from './masks.ts';
import { decodePng, encodePng, pngSize } from './png.ts';
import type { Raster } from './png.ts';
import { structuralSignals } from './structural.ts';
import type { StructuralDraft } from './structural.ts';

/** `AnalysisConfig['visual']`: thresholds, masks and detector switch. */
export type VisualConfig = RepoConfig['analysis']['visual'];

export interface VisualCapture {
  /** Screenshot PNG bytes; null when capture failed. */
  png: Uint8Array | null;
  dom: DomSnapshot | null;
}

export interface CompareVisualInput {
  production: VisualCapture | null;
  /** Second production capture of the same checkpoint, to measure same-environment variance (CLASS-010). */
  productionSecondPass?: VisualCapture | null;
  preview: VisualCapture | null;
  /**
   * CLASS-009: third-party style sheets and fonts both captures loaded from the same URL with different content
   * (`host/path`, no query). Pixels no structural difference accounts for are then put down to them.
   */
  thirdPartyDiffers?: string[];
  config: VisualConfig;
  context: AnalysisContext;
  evidence: EvidenceRefs;
  idPrefix: string;
}

export interface CompareVisualResult {
  observations: Observation[];
  /** Differing pixels over unmasked pixels; 0 when `comparable` is false. */
  diffRatio: number;
  /**
   * Encodes the difference mask as PNG: red where pixels differ, transparent elsewhere. Null when nothing
   * differs. Encoding is deferred to the caller, who stores the mask only when it supports an observation
   * (VISUAL-006).
   */
  diffMask: (() => Uint8Array) | null;
  /** Bounding boxes of changed areas, CSS pixels. Empty when the ratio is within `ignoreRatio`. */
  regions: Box[];
  masked: MaskedRegion[];
  gaps: AnalysisGap[];
  /** False when the two screenshots could not be compared pixel by pixel. */
  comparable: boolean;
  note?: string;
}

/** Unexplained regions beyond this many are summarised in one observation instead of one each. */
const MAX_PIXEL_OBSERVATIONS = 30;

type Size = { width: number; height: number };

/** A pixel comparison's outcome, however it was computed. */
export interface DiffOutcome {
  width: number;
  height: number;
  diffPixels: number;
  diffRatio: number;
  regions: PixelDiff['regions'];
  padded: boolean;
  /** The difference mask as PNG, encoded on demand; null when nothing differs. */
  encode: (() => Uint8Array) | null;
}

/**
 * VISUAL-006: a pixel comparison done elsewhere (inside the browser), given PNG bytes. It must apply the
 * reference algorithm (`diffCore`); only where it runs differs.
 */
export type PixelEngine = (req: { a: Uint8Array; b: Uint8Array; maskBoxes: { box: Box; scale: number }[]; threshold: number; scale: number; mask: boolean }) => Promise<{
  width: number;
  height: number;
  diffPixels: number;
  diffRatio: number;
  regions: PixelDiff['regions'];
  padded: boolean;
  maskPng: Uint8Array | null;
}>;

function decode(capture: VisualCapture | null | undefined, environment: 'production' | 'preview', label: string, gaps: AnalysisGap[]): Raster | null {
  if (!capture || !capture.png) {
    gaps.push({ kind: 'screenshot', environment, reason: `${label} screenshot is missing` });
    return null;
  }
  try {
    return decodePng(capture.png);
  } catch (error) {
    gaps.push({ kind: 'screenshot', environment, reason: `${label} screenshot could not be decoded: ${error instanceof Error ? error.message : String(error)}` });
    return null;
  }
}

/** The image's size from its header alone; a gap when there is no usable image. */
function sizeOf(capture: VisualCapture | null | undefined, environment: 'production' | 'preview', label: string, gaps: AnalysisGap[]): Size | null {
  if (!capture || !capture.png) {
    gaps.push({ kind: 'screenshot', environment, reason: `${label} screenshot is missing` });
    return null;
  }
  const size = pngSize(capture.png);
  if (!size) gaps.push({ kind: 'screenshot', environment, reason: `${label} screenshot could not be decoded: not a PNG image` });
  return size;
}

const scaleOf = (raster: Size | null, dom: DomSnapshot | null): number | null => (raster && dom && dom.viewport.width > 0 ? raster.width / dom.viewport.width : null);

interface Prepared {
  gaps: AnalysisGap[];
  notes: string[];
  prodDom: DomSnapshot | null;
  prevDom: DomSnapshot | null;
  secondDom: DomSnapshot | null;
  prodMasks: ReturnType<typeof collectMasks> | null;
  prevMasks: ReturnType<typeof collectMasks> | null;
  secondMasks: ReturnType<typeof collectMasks> | null;
  masked: MaskedRegion[];
  prodScale: number;
  prevScale: number;
  maskBoxes: { box: Box; scale: number }[];
  prod: Size | null;
  prev: Size | null;
  second: Size | null;
}

function prepare(input: CompareVisualInput, gaps: AnalysisGap[], sizes: { prod: Size | null; prev: Size | null; second: Size | null }): Prepared {
  const { config } = input;
  const notes: string[] = [];
  const prodDom = input.production?.dom ?? null;
  const prevDom = input.preview?.dom ?? null;
  const secondDom = input.productionSecondPass?.dom ?? null;
  if (!prodDom) gaps.push({ kind: 'dom_snapshot', environment: 'production', reason: 'production DOM snapshot is missing; masks and structural signals are incomplete' });
  if (!prevDom) gaps.push({ kind: 'dom_snapshot', environment: 'preview', reason: 'preview DOM snapshot is missing; masks and structural signals are incomplete' });

  // --- masks (VISUAL-002)
  const prodMasks = prodDom ? collectMasks(prodDom, config) : null;
  const prevMasks = prevDom ? collectMasks(prevDom, config) : null;
  const secondMasks = secondDom ? collectMasks(secondDom, config) : null;
  const masked: MaskedRegion[] = [];
  for (const m of [...(prodMasks?.masked ?? []), ...(prevMasks?.masked ?? []), ...(secondMasks?.masked ?? [])]) {
    if (!masked.some((k) => k.selector === m.selector && k.reason === m.reason && sameBox(k.box, m.box))) masked.push(m);
  }
  masked.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x || (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0));
  const unsupported = [...new Set([...(prodMasks?.unsupportedSelectors ?? []), ...(prevMasks?.unsupportedSelectors ?? [])])];
  if (unsupported.length > 0) notes.push(`mask selectors outside the supported subset were not applied: ${unsupported.join(', ')}`);

  const prodScale = scaleOf(sizes.prod, prodDom) ?? scaleOf(sizes.prev, prevDom) ?? 1;
  const prevScale = scaleOf(sizes.prev, prevDom) ?? prodScale;
  if (prodScale !== prevScale) notes.push(`device scale differs: production ${prodScale}, preview ${prevScale}`);
  const scaled = (list: MaskedRegion[] | undefined, scale: number) => (list ?? []).map((m) => ({ box: m.box, scale }));
  const maskBoxes = [...scaled(prodMasks?.masked, prodScale), ...scaled(prevMasks?.masked, prevScale), ...scaled(secondMasks?.masked, prodScale)];
  return { gaps, notes, prodDom, prevDom, secondDom, prodMasks, prevMasks, secondMasks, masked, prodScale, prevScale, maskBoxes, ...sizes };
}

const outcomeOf = (d: PixelDiff): DiffOutcome => ({
  width: d.width,
  height: d.height,
  diffPixels: d.diffPixels,
  diffRatio: d.diffRatio,
  regions: d.regions,
  padded: d.padded,
  encode: d.diffPixels > 0 ? maskEncoder(d) : null,
});

/**
 * VISUAL-001..003: pixel comparison with masking, plus structural signals from
 * the two DOM snapshots. Missing input yields gaps, never observations.
 */
export function compareVisual(input: CompareVisualInput): CompareVisualResult {
  const { config } = input;
  const gaps: AnalysisGap[] = [];
  const prod = decode(input.production, 'production', 'production', gaps);
  const prev = decode(input.preview, 'preview', 'preview', gaps);
  const second = input.productionSecondPass ? decode(input.productionSecondPass, 'production', 'second-pass production', gaps) : null;
  const p = prepare(input, gaps, { prod, prev, second });
  const run = (a: Raster, b: Raster, scale: number): PixelDiff =>
    diffRasters(a, b, p.maskBoxes.length > 0 ? rasteriseMask(Math.max(a.width, b.width), Math.max(a.height, b.height), p.maskBoxes) : null, { threshold: config.pixelThreshold, scale });
  const main = prod && prev ? outcomeOf(run(prod, prev, p.prevScale)) : null;
  const self = prod && second ? outcomeOf(run(prod, second, p.prodScale)) : null;
  return interpret(input, p, main, self);
}

/**
 * VISUAL-006: the same comparison with the pixel work done by `engine` (inside the browser). Images are
 * not decoded here at all: their sizes come from the PNG headers.
 */
export async function compareVisualWith(input: CompareVisualInput, engine: PixelEngine): Promise<CompareVisualResult> {
  const { config } = input;
  const gaps: AnalysisGap[] = [];
  const prodSize = sizeOf(input.production, 'production', 'production', gaps);
  const prevSize = sizeOf(input.preview, 'preview', 'preview', gaps);
  const secondSize = input.productionSecondPass ? sizeOf(input.productionSecondPass, 'production', 'second-pass production', gaps) : null;
  const p = prepare(input, gaps, { prod: prodSize, prev: prevSize, second: secondSize });
  const run = async (a: Uint8Array, b: Uint8Array, scale: number, mask: boolean): Promise<DiffOutcome> => {
    const r = await engine({ a, b, maskBoxes: p.maskBoxes, threshold: config.pixelThreshold, scale, mask });
    const png = r.maskPng;
    return { width: r.width, height: r.height, diffPixels: r.diffPixels, diffRatio: r.diffRatio, regions: r.regions, padded: r.padded, encode: png ? () => png : null };
  };
  const [main, self] = await Promise.all([
    prodSize && prevSize ? run(input.production!.png!, input.preview!.png!, p.prevScale, true) : Promise.resolve(null),
    prodSize && secondSize ? run(input.production!.png!, input.productionSecondPass!.png!, p.prodScale, false) : Promise.resolve(null),
  ]);
  return interpret(input, p, main, self);
}

function interpret(input: CompareVisualInput, p: Prepared, main: DiffOutcome | null, self: DiffOutcome | null): CompareVisualResult {
  const { config } = input;
  const { gaps, notes, prodDom, prevDom, secondDom, prodMasks, prevMasks, secondMasks, masked, prodScale, prevScale } = p;
  const prod = p.prod;
  const prev = p.prev;

  // --- pixels (VISUAL-001)
  const comparable = prod !== null && prev !== null;
  const drafts: ObservationDraft[] = [];
  const diff: DiffOutcome | null = main;
  let regions: { box: Box; diffPixels: number }[] = [];
  let sizeBands: Box[] = [];
  if (prod && prev && diff) {
    if (diff.diffRatio > config.ignoreRatio) regions = diff.regions.map((r) => ({ box: toCss(r.box, prevScale), diffPixels: r.diffPixels }));
    if (diff.padded) {
      const before = { width: prod.width / prodScale, height: prod.height / prodScale };
      const after = { width: prev.width / prevScale, height: prev.height / prevScale };
      const canvas = { width: diff.width / prevScale, height: diff.height / prevScale };
      const commonW = Math.min(before.width, after.width);
      const commonH = Math.min(before.height, after.height);
      sizeBands = [
        { x: 0, y: commonH, width: canvas.width, height: canvas.height - commonH },
        { x: commonW, y: 0, width: canvas.width - commonW, height: commonH },
      ].filter((b) => area(b) > 0);
      drafts.push({
        category: 'visual',
        kind: 'document_size_change',
        severityHint: 'low',
        position: { y: commonH, x: 0 },
        region: sizeBands[0] ?? null,
        summary: `Page size changed from ${before.width}×${before.height} to ${after.width}×${after.height} CSS pixels`,
        facts: {
          production: before,
          preview: after,
          dw: after.width - before.width,
          dh: after.height - before.height,
          paddedTo: canvas,
          productionDocument: prodDom?.document ?? null,
          previewDocument: prevDom?.document ?? null,
        },
        completeness: prodDom && prevDom ? 1 : 0.5,
      });
    }
  }

  // --- same-environment variance (CLASS-010)
  let selfRegions: Box[] = [];
  if (self) selfRegions = self.regions.map((r) => toCss(r.box, prodScale));
  else if (!input.productionSecondPass) notes.push('no second production capture: same-environment variance was not measured');
  const selfVariant = (box: Box): boolean => area(box) > 0 && selfRegions.reduce((sum, s) => sum + overlapArea(box, s), 0) / area(box) > 0.5;

  // --- structure (VISUAL-003)
  let structural: StructuralDraft[] = [];
  if (prodDom && prevDom) {
    structural = structuralSignals(prodDom, prevDom, {
      shiftPx: config.shiftPx,
      maskedProduction: prodMasks?.maskedNodeIds,
      maskedPreview: prevMasks?.maskedNodeIds,
      match: matchNodes(prodDom, prevDom),
    });
    if (secondDom) {
      const noise = new Set(
        structuralSignals(prodDom, secondDom, {
          shiftPx: config.shiftPx,
          maskedProduction: prodMasks?.maskedNodeIds,
          maskedPreview: secondMasks?.maskedNodeIds,
        }).map((d) => `${d.kind}\u0000${d.selector ?? ''}`),
      );
      for (const d of structural) {
        if (!noise.has(`${d.kind}\u0000${d.selector ?? ''}`)) continue;
        d.environmentalCause = 'self_variance';
        d.severityHint = 'info';
        d.facts = { ...d.facts, selfVariance: true };
      }
    }
  }

  // --- tie pixel regions to the structural observations that account for them.
  const explained = new Set<number>();
  const attached = new Map<StructuralDraft, Box[]>();
  regions.forEach((region, i) => {
    if (selfVariant(region.box)) return;
    if (sizeBands.some((band) => coveredRatio(region.box, band) >= 0.5)) {
      explained.add(i);
      return;
    }
    let best: { draft: StructuralDraft; size: number } | null = null;
    for (const draft of structural) {
      for (const box of draft.boxes) {
        if (coveredRatio(region.box, box) >= 0.5 && (!best || area(box) < best.size)) best = { draft, size: area(box) };
      }
    }
    if (!best) return;
    explained.add(i);
    attached.set(best.draft, [...(attached.get(best.draft) ?? []), region.box]);
  });
  for (const draft of structural) {
    const touching = regions.filter((r) => draft.boxes.some((b) => overlapArea(r.box, b) > 0)).map((r) => r.box);
    if (draft.needsPixelSupport && touching.length === 0) continue;
    const pixelRegions = attached.get(draft) ?? touching;
    const { boxes: _boxes, needsPixelSupport: _support, ...rest } = draft;
    drafts.push({
      ...rest,
      facts: { ...rest.facts, pixelRegions: pixelRegions.slice(0, 5), pixelRegionCount: pixelRegions.length },
      completeness: comparable ? 1 : 0.5,
    });
  }

  // CLASS-009: the environments were served different versions of a third-party style sheet or font. Only pixels no
  // structural difference accounts for are put down to it; a changed element is still reported as such.
  const vendor = (input.thirdPartyDiffers ?? []).slice(0, 5);
  const vendorNote = vendor.length ? `; the two environments were served different versions of ${vendor.join(', ')}` : '';
  const pixelDraft = (box: Box, facts: Record<string, unknown>, noise: boolean): ObservationDraft => ({
    category: 'visual',
    kind: 'pixel_change',
    region: box,
    severityHint: noise || vendor.length ? 'info' : diff && area(box) * prevScale * prevScale >= 0.02 * diff.width * diff.height ? 'medium' : 'low',
    environmentalCause: noise ? 'self_variance' : vendor.length ? 'third_party_resource' : null,
    summary: noise
      ? `Pixels differ at ${Math.round(box.x)},${Math.round(box.y)} (${Math.round(box.width)}×${Math.round(box.height)}); the same area also differs between two production captures`
      : `Pixels differ at ${Math.round(box.x)},${Math.round(box.y)} (${Math.round(box.width)}×${Math.round(box.height)}) with no structural difference accounting for it` + vendorNote,
    facts: { ...facts, diffRatio: diff?.diffRatio ?? null, selfVariance: noise, ...(vendor.length && !noise ? { thirdPartyDiffers: vendor } : {}) },
    completeness: prodDom && prevDom ? 1 : 0.5,
  });
  const unexplained: { box: Box; diffPixels: number }[] = [];
  regions.forEach((region, i) => {
    if (selfVariant(region.box)) drafts.push(pixelDraft(region.box, { diffPixels: region.diffPixels }, true));
    else if (!explained.has(i)) unexplained.push(region);
  });
  const largest = [...unexplained].sort((a, b) => b.diffPixels - a.diffPixels).slice(0, MAX_PIXEL_OBSERVATIONS);
  for (const region of unexplained) {
    if (largest.includes(region)) drafts.push(pixelDraft(region.box, { diffPixels: region.diffPixels }, false));
  }
  const rest = unexplained.filter((r) => !largest.includes(r));
  if (rest.length > 0) {
    const x = Math.min(...rest.map((r) => r.box.x));
    const y = Math.min(...rest.map((r) => r.box.y));
    const bounds = { x, y, width: Math.max(...rest.map((r) => r.box.x + r.box.width)) - x, height: Math.max(...rest.map((r) => r.box.y + r.box.height)) - y };
    const draft = pixelDraft(bounds, { aggregated: true, regionCount: rest.length, diffPixels: rest.reduce((n, r) => n + r.diffPixels, 0) }, false);
    drafts.push({ ...draft, summary: `${rest.length} further small areas differ with no structural difference accounting for them` + vendorNote });
  }

  return {
    observations: finalizeObservations(drafts, input.context, input.evidence, input.idPrefix),
    diffRatio: diff?.diffRatio ?? 0,
    diffMask: diff?.encode ?? null,
    regions: regions.map((r) => r.box),
    masked,
    gaps,
    comparable,
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}

/**
 * CLASS-009: the third-party style sheets and fonts the two captures loaded from the same URL with different content,
 * as `host/path` (the query is left out: it can carry a key). A URL only one capture loaded is a change of the page,
 * not of what the provider served, and is not listed.
 */
export function thirdPartyDiffers(production: readonly ThirdPartyResource[], preview: readonly ThirdPartyResource[]): string[] {
  const byUrl = (list: readonly ThirdPartyResource[]) => {
    const m = new Map<string, Set<string>>();
    for (const r of list) m.set(r.url, (m.get(r.url) ?? new Set()).add(r.sha256));
    return m;
  };
  const a = byUrl(production);
  const b = byUrl(preview);
  const out = new Set<string>();
  for (const [url, hashes] of a) {
    const other = b.get(url);
    if (!other || (hashes.size === other.size && [...hashes].every((h) => other.has(h)))) continue;
    try {
      const u = new URL(url);
      out.add(u.host + u.pathname);
    } catch {
      // Not a URL the browser could have loaded.
    }
  }
  return [...out].sort();
}

function maskEncoder(diff: PixelDiff): () => Uint8Array {
  let png: Uint8Array | null = null;
  return () => (png ??= encodePng({ width: diff.width, height: diff.height, data: diff.output }));
}
