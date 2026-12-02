import type { Box, Category, Environment, EnvironmentalCause, EvidenceKind, Observation, Severity } from '@yomorai/schemas';

/** Where an observation was made. Copied onto every observation. */
export interface AnalysisContext {
  route: string;
  viewport: string;
  scenarioId: string;
  checkpoint: string;
}

/** Evidence item IDs an analysis cites for its inputs. */
export interface EvidenceRefs {
  productionEvidence: string[];
  previewEvidence: string[];
}

/** Evidence an analysis needed but did not get. Never an observation (CLASS-004). */
export interface AnalysisGap {
  kind: EvidenceKind;
  environment: Environment;
  reason: string;
}

/** An observation before it is given an id and its context. */
export interface ObservationDraft {
  category: Category;
  kind: string;
  summary: string;
  severityHint: Severity;
  selector?: string | null;
  region?: Box | null;
  component?: string | null;
  facts?: Record<string, unknown>;
  deterministicFailure?: boolean;
  environmentalCause?: EnvironmentalCause | null;
  completeness?: number;
  previewOnly?: boolean;
  /** Sort position; defaults to the region's top-left corner. Drafts without one sort last. */
  position?: { y: number; x: number };
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Orders drafts by position, then selector, then kind, and turns them into
 * observations with ids `<idPrefix>-<n>`. The order depends only on the drafts,
 * so the same evidence always yields the same ids.
 */
export function finalizeObservations(drafts: ObservationDraft[], context: AnalysisContext, evidence: EvidenceRefs, idPrefix: string): Observation[] {
  const keyed = drafts.map((draft, index) => ({
    draft,
    index,
    y: draft.position?.y ?? draft.region?.y ?? Number.POSITIVE_INFINITY,
    x: draft.position?.x ?? draft.region?.x ?? Number.POSITIVE_INFINITY,
  }));
  keyed.sort(
    (a, b) =>
      (a.y === b.y ? 0 : a.y < b.y ? -1 : 1) ||
      (a.x === b.x ? 0 : a.x < b.x ? -1 : 1) ||
      compareText(a.draft.selector ?? '', b.draft.selector ?? '') ||
      compareText(a.draft.kind, b.draft.kind) ||
      a.index - b.index,
  );
  return keyed.map(({ draft }, n) => {
    const previewOnly = draft.previewOnly ?? false;
    return {
      id: `${idPrefix}-${n + 1}`,
      category: draft.category,
      kind: draft.kind,
      summary: draft.summary,
      route: context.route,
      viewport: context.viewport,
      scenarioId: context.scenarioId,
      checkpoint: context.checkpoint,
      component: draft.component ?? null,
      selector: draft.selector ?? null,
      region: draft.region ?? null,
      facts: draft.facts ?? {},
      productionEvidence: previewOnly ? [] : [...evidence.productionEvidence],
      previewEvidence: [...evidence.previewEvidence],
      deterministicFailure: draft.deterministicFailure ?? false,
      environmentalCause: draft.environmentalCause ?? null,
      severityHint: draft.severityHint,
      completeness: draft.completeness ?? 1,
      previewOnly,
    };
  });
}

/** Shortens text for one-line summaries, at a word boundary when there is one in the second half (GH-009). */
export const clip = (text: string, max = 60): string => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.search(/\s\S*$/);
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.—–-]+$/, '') + '…';
};
