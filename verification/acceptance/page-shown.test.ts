/**
 * CLASS-022: a difference belongs to the page shown when it was captured. A scenario that starts on /terms and
 * clicks back to the home page shows the home page, so what it sees there is a difference on /, merged with the
 * home page's own visit. A plain visit stays on its route even when the server answers with another page.
 */
import { describe, expect, it } from 'vitest';
import { pageOf } from '@yomorai/analysis-dom';
import { aggregateObservations } from '@yomorai/engine';
import type { DomSnapshot } from '@yomorai/schemas';
import { sampleObservation } from '../../packages/schemas/src/testing.ts';
import { configWith, scriptedReview } from './scripted-review.ts';

const snapshotAt = (url: string) => ({ url }) as DomSnapshot;

describe('the page a difference is on', () => {
  it('[CLASS-022] a scenario that clicks from /terms back to the home page reports its differences on /, once', async () => {
    // The scripted browser always shows the home page, as the "Back to home" link would.
    const config = configWith({ scenarios: [{ id: 'back-home', route: '/terms', steps: [{ action: 'click', target: { role: 'link', name: 'Back home' } }] }] });
    const { outcome, browser } = await scriptedReview({ config });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    expect(browser.executions.some((e) => e.scenario.route === '/terms')).toBe(true);
    const findings = outcome.report!.findings;
    expect(findings.map((f) => f.route)).not.toContain('/terms');
    expect(findings.filter((f) => f.observation.kind === 'added_control').map((f) => f.route)).toEqual(['/']);
  });

  it('[CLASS-022] a plain visit stays on its route, even when the server answers with another page', async () => {
    const config = configWith({
      routes: {
        framework: 'none',
        discover: [],
        include: [
          { path: '/', critical: true },
          { path: '/terms', critical: true },
        ],
      },
    });
    const { outcome } = await scriptedReview({ config });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    expect(
      outcome
        .report!.findings.filter((f) => f.observation.kind === 'added_control')
        .map((f) => f.route)
        .sort(),
    ).toEqual(['/', '/terms']);
  });

  it("[CLASS-022] the deployment's base path is not a page", () => {
    expect(pageOf('/terms', snapshotAt('https://preview.example.com/pr-12/'), 'https://preview.example.com/pr-12/')).toBe('/');
    expect(pageOf('/', snapshotAt('https://preview.example.com/pr-12/'), 'https://preview.example.com/pr-12')).toBe('/');
    expect(pageOf('/', snapshotAt('https://preview.example.com/pr-12/terms'), 'https://preview.example.com/pr-12/')).toBe('/terms');
    expect(pageOf('/terms', snapshotAt('https://preview.example.com/terms/'), 'https://preview.example.com')).toBe('/terms');
    // A path that only starts with the base's letters is not under it.
    expect(pageOf('/', snapshotAt('https://preview.example.com/pr-123/'), 'https://preview.example.com/pr-12')).toBe('/pr-123');
  });

  it('[CLASS-022] a page-level count seen on the same page by several scenarios is one difference; a functional outcome stays per scenario', () => {
    const count = (id: string, scenarioId: string, route = '/') =>
      sampleObservation({
        id,
        scenarioId,
        route,
        category: 'dom',
        kind: 'structure_change',
        selector: null,
        summary: 'Preview has 1 more element',
        facts: { delta: 1 },
        previewEvidence: ['ev_' + id],
      });
    const merged = aggregateObservations([count('a', 'sc-visit-root'), count('b', 'sc-nav-terms'), count('c', 'sc-nav-privacy'), count('d', 'sc-visit-terms', '/terms')]);
    expect(merged.map((o) => o.route).sort()).toEqual(['/', '/terms']);
    expect(merged.find((o) => o.route === '/')!.previewEvidence.sort()).toEqual(['ev_a', 'ev_b', 'ev_c']);
    // The same counts with different elements are different differences.
    const other = sampleObservation({
      id: 'e',
      scenarioId: 'sc-nav-support',
      route: '/',
      category: 'dom',
      kind: 'structure_change',
      selector: null,
      summary: 'Preview has 1 more element',
      facts: { delta: 1, addedPaths: ['footer>div'] },
    });
    expect(aggregateObservations([count('a', 'sc-visit-root'), other])).toHaveLength(2);
    const step = (id: string, scenarioId: string) =>
      sampleObservation({ id, scenarioId, route: '/', category: 'functional', kind: 'step_failed', selector: null, summary: 'Step 2 failed', facts: {} });
    expect(aggregateObservations([step('x', 'sc-a'), step('y', 'sc-b')])).toHaveLength(2);
  });

  it('[SCEN-014] a page visited only because the change is global runs no interaction scenarios; a critical page still does', async () => {
    const config = configWith({ routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true }, { path: '/terms' }] } });
    const { outcome, browser } = await scriptedReview({
      config,
      menu: true,
      categories: ['dom', 'runtime', 'functional'],
      files: [{ path: 'src/global.css', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a{}\n+a{color:red}' }],
    });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const status = Object.fromEntries(outcome.report!.scenarios.map((sc) => [sc.id, sc.status]));
    // Both pages are visited; the menu is opened on the critical home page only.
    expect(status['sc-visit-root-root-desktop-1440']).toBe('compared');
    expect(status['sc-visit-terms-desktop-1440']).toBe('compared');
    expect(status['sc-control-root-open-menu-desktop-1440']).toBe('compared');
    expect(status['sc-control-terms-open-menu-desktop-1440']).toBe('route_not_changed');
    expect(browser.executions.map((e) => e.scenario.id)).not.toContain('sc-control-terms-open-menu-desktop-1440');
    const notRun = outcome.report!.scenarios.filter((sc) => sc.route === '/terms' && sc.status === 'route_not_changed');
    expect(notRun.length).toBeGreaterThan(0);
    for (const sc of notRun) expect(sc.notes.join(' ')).toContain('visited only because a stylesheet change may alter how every page looks');
  });

  it('[SCEN-015] a global change made in code still runs the links and controls on every visited page', async () => {
    const config = configWith({ routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true }, { path: '/terms' }] } });
    const { outcome } = await scriptedReview({
      config,
      menu: true,
      categories: ['dom', 'runtime', 'functional'],
      files: [
        { path: 'src/global.css', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a{}\n+a{color:red}' },
        { path: 'vite.config.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' },
      ],
    });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const status = Object.fromEntries(outcome.report!.scenarios.map((sc) => [sc.id, sc.status]));
    expect(status['sc-control-terms-open-menu-desktop-1440']).toBe('compared');
  });
});
