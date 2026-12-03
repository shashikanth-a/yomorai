import type { Observation } from '@yomorai/schemas';

/**
 * Collapse repeated observations so that one change produces one finding.
 *
 * 1. The same element showing the same change in several scenarios of one
 *    route (every scenario starts by visiting the route, and one that
 *    navigated records the page it ended on) is reported once; so is the same
 *    page-level structure or accessibility count.
 * 2. Many elements showing an identical change (a colour token, a radius, a
 *    uniform shift) become one observation that records how many and which.
 *
 * Nothing is dropped: merged observations keep the union of evidence and a
 * count, and an observation that is a deterministic failure is never merged
 * into one that is not.
 */

const signature = (o: Observation): string => {
  const f = o.facts as { changed?: unknown; dx?: unknown; dy?: unknown; ruleId?: unknown; normalizedMessage?: unknown; path?: unknown };
  if (f.changed !== undefined) return JSON.stringify(f.changed);
  if (f.dx !== undefined || f.dy !== undefined) return 'd:' + String(f.dx) + ',' + String(f.dy);
  if (f.ruleId !== undefined) return 'rule:' + String(f.ruleId);
  if (f.normalizedMessage !== undefined) return 'msg:' + String(f.normalizedMessage) + '@' + String(f.path ?? '');
  return o.summary;
};

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

export function aggregateObservations(observations: Observation[]): Observation[] {
  // Pass 1: the same element and change, seen from several scenarios.
  const byElement = new Map<string, Observation>();
  for (const o of observations) {
    // CLASS-022: a page-level structure or accessibility count has no element; on one page and viewport it is the
    // same difference whichever scenario reached the page. A functional or runtime outcome stays per scenario.
    // Its facts (which paths, headings, landmarks) say what changed, so only identical facts are the same difference.
    const pageLevel = o.category === 'dom' || o.category === 'accessibility' ? 'page:' + JSON.stringify(o.facts) : o.id;
    const element = o.selector ?? (typeof o.facts.target === 'string' ? o.facts.target : pageLevel);
    const key = [o.category, o.kind, o.route, o.viewport, element, signature(o), o.environmentalCause ?? '', o.deterministicFailure, o.previewOnly].join('|');
    const prior = byElement.get(key);
    if (!prior) byElement.set(key, o);
    else
      byElement.set(key, {
        ...prior,
        productionEvidence: union(prior.productionEvidence, o.productionEvidence),
        previewEvidence: union(prior.previewEvidence, o.previewEvidence),
        completeness: Math.max(prior.completeness, o.completeness),
      });
  }

  // Pass 2: many elements, one identical change.
  const groups = new Map<string, Observation[]>();
  for (const o of byElement.values()) {
    const mergeable = o.kind === 'axe_violation' || (o.selector !== null && (o.category === 'visual' || o.environmentalCause !== null));
    const key = mergeable ? [o.category, o.kind, o.route, o.viewport, signature(o), o.environmentalCause ?? '', o.deterministicFailure, o.previewOnly, o.severityHint].join('|') : 'single|' + o.id;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const out: Observation[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    if (group.length === 1) {
      out.push(first);
      continue;
    }
    out.push({
      ...first,
      summary: first.summary + ' (and ' + (group.length - 1) + ' more element' + (group.length === 2 ? '' : 's') + ' with the same change)',
      facts: {
        ...first.facts,
        instances: group.length,
        selectors: group
          .map((g) => g.selector ?? (typeof g.facts.target === 'string' ? g.facts.target : null))
          .filter(Boolean)
          .slice(0, 12),
      },
      productionEvidence: group.reduce((acc, g) => union(acc, g.productionEvidence), [] as string[]),
      previewEvidence: group.reduce((acc, g) => union(acc, g.previewEvidence), [] as string[]),
      completeness: Math.min(...group.map((g) => g.completeness)),
    });
  }
  return mergeByElement(out);
}

/** Which kind names a merged finding when one element changed in several ways: the most telling first. */
const KIND_RANK = [
  'overlay',
  'missing_element',
  'missing_control',
  'broken_accessible_name',
  'layout_shift',
  'size_change',
  'spacing_change',
  'typography_change',
  'colour_change',
  'border_radius_change',
  'image_change',
  'text_change',
];
const SEVERITY_RANK = ['info', 'low', 'medium', 'high', 'critical'];
const rank = (o: Observation) => [-SEVERITY_RANK.indexOf(o.severityHint), KIND_RANK.includes(o.kind) ? KIND_RANK.indexOf(o.kind) : KIND_RANK.length];

/**
 * 3. One element that changed in several ways (moved, resized, re-spaced,
 *    now covering a control) is one finding, named by its most telling
 *    change, with every other change listed in its facts and summary.
 */
function mergeByElement(observations: Observation[]): Observation[] {
  const groups = new Map<string, Observation[]>();
  const order: string[] = [];
  for (const o of observations) {
    const mergeable = o.category === 'visual' && o.selector !== null && !o.environmentalCause && !o.previewOnly && typeof o.facts.instances !== 'number';
    const key = mergeable ? [o.route, o.viewport, o.selector].join('|') : 'single|' + o.id;
    if (!groups.has(key)) order.push(key);
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  return order.map((key) => {
    const group = groups.get(key)!;
    if (group.length === 1) return group[0]!;
    const sorted = [...group].sort((a, b) => {
      const [sa, ka] = rank(a);
      const [sb, kb] = rank(b);
      return sa! - sb! || ka! - kb!;
    });
    const primary = sorted[0]!;
    const others = sorted.slice(1);
    return {
      ...primary,
      summary: primary.summary + '; also ' + others.map((o) => o.kind.replace(/_/g, ' ')).join(', '),
      facts: { ...primary.facts, alsoChanged: others.map((o) => ({ kind: o.kind, summary: o.summary, facts: o.facts })) },
      deterministicFailure: group.some((o) => o.deterministicFailure),
      productionEvidence: group.reduce((acc, g) => union(acc, g.productionEvidence), [] as string[]),
      previewEvidence: group.reduce((acc, g) => union(acc, g.previewEvidence), [] as string[]),
      completeness: Math.min(...group.map((g) => g.completeness)),
    };
  });
}
