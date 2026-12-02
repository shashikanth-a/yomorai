import type { DomNode, DomSnapshot, Observation } from '@yomorai/schemas';
import { indexNodes, isDataOnlyTextChange, looksRandom, matchNodes, selectorFor } from './matcher.ts';
import type { NodeMatch } from './matcher.ts';
import { clip, finalizeObservations } from './observation.ts';
import type { AnalysisContext, AnalysisGap, EvidenceRefs, ObservationDraft } from './observation.ts';

const LANDMARK_ROLES = new Set(['banner', 'navigation', 'main', 'contentinfo', 'complementary', 'search', 'form', 'region']);
const LANDMARK_TAGS = new Set(['nav', 'main', 'aside']);
/** CLASS-021: how many paths of counted (non-semantic) elements a structure change records on each side. */
export const MAX_COUNTED_PATHS = 50;

export const isHeading = (n: DomNode): boolean => /^h[1-6]$/.test(n.tag) || n.role === 'heading';
export const isLandmark = (n: DomNode): boolean => (n.role !== null ? LANDMARK_ROLES.has(n.role) : LANDMARK_TAGS.has(n.tag));

export function headingLevel(n: DomNode): number | null {
  const aria = Number(n.attrs['aria-level']);
  if (n.attrs['aria-level'] !== undefined && Number.isInteger(aria) && aria > 0) return aria;
  const m = /^h([1-6])$/.exec(n.tag);
  return m ? Number(m[1]) : null;
}

/** A short human label: role (or tag) and accessible name (or text). */
export function describeNode(n: DomNode): string {
  const label = (n.name ?? '').trim() || n.text.trim();
  return label === '' ? `<${n.tag}>` : `${n.role ?? n.tag} "${clip(label, 48)}"`;
}

/** The parts of a node worth recording as a fact. */
export const nodeFacts = (n: DomNode): Record<string, unknown> => ({
  tag: n.tag,
  role: n.role,
  name: n.name,
  text: n.text,
  box: n.box,
  visible: n.visible,
  path: n.path,
});

function ariaDiff(a: DomNode, b: DomNode): Record<string, { production: string | null; preview: string | null }> {
  const changed: Record<string, { production: string | null; preview: string | null }> = {};
  const keys = [...new Set([...Object.keys(a.attrs), ...Object.keys(b.attrs)])].filter((k) => k.startsWith('aria-')).sort();
  for (const key of keys) {
    const before = a.attrs[key] ?? null;
    const after = b.attrs[key] ?? null;
    if (before === after) continue;
    // Generated id references differ on every load and say nothing about the PR.
    if (before !== null && after !== null && looksRandom(before) && looksRandom(after)) continue;
    changed[key] = { production: before, preview: after };
  }
  return changed;
}

export interface CompareDomInput {
  production: DomSnapshot | null;
  preview: DomSnapshot | null;
  context: AnalysisContext;
  evidence: EvidenceRefs;
  idPrefix: string;
  /** A match computed earlier for the same two snapshots, to avoid matching twice. */
  match?: NodeMatch;
}

export interface CompareDomResult {
  observations: Observation[];
  gaps: AnalysisGap[];
}

/**
 * DOM-001: semantic differences between two DOM snapshots. Purely structural;
 * geometry and style differences are the visual analysis's job.
 */
export function compareDom(input: CompareDomInput): CompareDomResult {
  const { production, preview } = input;
  const gaps: AnalysisGap[] = [];
  if (!production) gaps.push({ kind: 'dom_snapshot', environment: 'production', reason: 'production DOM snapshot is missing' });
  if (!preview) gaps.push({ kind: 'dom_snapshot', environment: 'preview', reason: 'preview DOM snapshot is missing' });
  if (!production || !preview) return { observations: [], gaps };

  const prodById = indexNodes(production);
  const prevById = indexNodes(preview);
  const match = input.match ?? matchNodes(production, preview);
  const drafts: ObservationDraft[] = [];
  // A truncated snapshot cannot prove an element is absent.
  const presence = production.truncated || preview.truncated ? 0.5 : 1;
  if (production.truncated) gaps.push({ kind: 'dom_snapshot', environment: 'production', reason: 'production DOM snapshot was truncated; added and removed elements are uncertain' });
  if (preview.truncated) gaps.push({ kind: 'dom_snapshot', environment: 'preview', reason: 'preview DOM snapshot was truncated; added and removed elements are uncertain' });

  // CLASS-021: the paths of the elements counted, so the count can be traced to the elements it is made of.
  const other = { removed: 0, added: 0, addedHeadings: [] as string[], addedLandmarks: [] as string[], removedPaths: [] as string[], addedPaths: [] as string[] };

  for (const id of match.onlyProduction) {
    const n = prodById.get(id);
    if (!n) continue;
    const base = { category: 'dom' as const, selector: selectorFor(n), region: n.box, completeness: presence, facts: { production: nodeFacts(n) } };
    if (n.interactive) {
      drafts.push({ ...base, kind: 'missing_control', severityHint: n.visible ? 'high' : 'low', summary: `Control ${describeNode(n)} is present in production and absent in preview` });
    } else if (isHeading(n)) {
      drafts.push({
        ...base,
        kind: 'missing_heading',
        severityHint: 'medium',
        summary: `Heading ${describeNode(n)} is present in production and absent in preview`,
        facts: { ...base.facts, level: headingLevel(n) },
      });
    } else if (isLandmark(n)) {
      drafts.push({ ...base, kind: 'missing_landmark', severityHint: 'medium', summary: `Landmark ${describeNode(n)} is present in production and absent in preview` });
    } else {
      other.removed += 1;
      if (other.removedPaths.length < MAX_COUNTED_PATHS) other.removedPaths.push(n.path);
    }
  }

  for (const id of match.onlyPreview) {
    const n = prevById.get(id);
    if (!n) continue;
    if (n.interactive) {
      drafts.push({
        category: 'dom',
        kind: 'added_control',
        severityHint: 'low',
        selector: selectorFor(n),
        region: n.box,
        completeness: presence,
        summary: `Control ${describeNode(n)} is present in preview and absent in production`,
        facts: { preview: nodeFacts(n) },
      });
    } else {
      other.added += 1;
      if (other.addedPaths.length < MAX_COUNTED_PATHS) other.addedPaths.push(n.path);
      if (isHeading(n)) other.addedHeadings.push(describeNode(n));
      else if (isLandmark(n)) other.addedLandmarks.push(describeNode(n));
    }
  }

  for (const [prodId, prevId] of match.pairs) {
    const a = prodById.get(prodId);
    const b = prevById.get(prevId);
    if (!a || !b) continue;
    const base = { selector: selectorFor(b), region: b.box ?? a.box };
    const both = { production: nodeFacts(a), preview: nodeFacts(b) };

    if (a.tag !== b.tag || a.role !== b.role) {
      drafts.push({
        ...base,
        category: 'dom',
        kind: 'semantic_change',
        severityHint: 'medium',
        summary: `${describeNode(a)} changed from <${a.tag}> role ${a.role ?? 'none'} to <${b.tag}> role ${b.role ?? 'none'}`,
        facts: { ...both, tag: { production: a.tag, preview: b.tag }, role: { production: a.role, preview: b.role } },
      });
    }
    if (isHeading(a) && isHeading(b)) {
      const before = headingLevel(a);
      const after = headingLevel(b);
      if (before !== after) {
        drafts.push({
          ...base,
          category: 'dom',
          kind: 'heading_level_change',
          severityHint: 'low',
          summary: `Heading ${describeNode(a)} changed level from ${before ?? 'unknown'} to ${after ?? 'unknown'}`,
          facts: { ...both, level: { production: before, preview: after } },
        });
      }
    }
    if (a.text.trim() !== b.text.trim()) {
      const dataOnly = isDataOnlyTextChange(a, b);
      drafts.push({
        ...base,
        category: 'dom',
        kind: 'text_change',
        severityHint: dataOnly ? 'info' : 'low',
        environmentalCause: dataOnly ? 'data_only' : null,
        summary: `Text of ${selectorFor(b)} changed from "${clip(a.text.trim(), 40)}" to "${clip(b.text.trim(), 40)}"`,
        facts: { ...both, text: { production: a.text, preview: b.text }, structureIdentical: dataOnly },
      });
    }
    const aria = ariaDiff(a, b);
    if (Object.keys(aria).length > 0) {
      drafts.push({
        ...base,
        category: 'accessibility',
        kind: 'aria_change',
        severityHint: 'medium',
        summary: `ARIA attributes of ${describeNode(a)} changed: ${Object.keys(aria).join(', ')}`,
        facts: { ...both, changed: aria },
      });
    }
    if (a.visible !== b.visible) {
      drafts.push({
        ...base,
        category: 'dom',
        kind: 'visibility_change',
        severityHint: !b.visible ? (a.interactive ? 'high' : 'medium') : 'low',
        summary: `${describeNode(a)} is ${a.visible ? 'visible' : 'hidden'} in production and ${b.visible ? 'visible' : 'hidden'} in preview`,
        facts: { ...both, visible: { production: a.visible, preview: b.visible } },
      });
    }
  }

  if (other.removed > 0 || other.added > 0) {
    drafts.push({
      category: 'dom',
      kind: 'structure_change',
      severityHint: 'info',
      completeness: presence,
      summary: `${other.removed} non-semantic element(s) removed and ${other.added} added in preview`,
      facts: {
        removed: other.removed,
        added: other.added,
        addedHeadings: other.addedHeadings,
        addedLandmarks: other.addedLandmarks,
        // CLASS-021: at most MAX_COUNTED_PATHS of each; a list shorter than its count is incomplete.
        removedPaths: other.removedPaths,
        addedPaths: other.addedPaths,
        productionNodes: production.nodes.length,
        previewNodes: preview.nodes.length,
      },
    });
  }

  return { observations: finalizeObservations(drafts, input.context, input.evidence, input.idPrefix), gaps };
}
