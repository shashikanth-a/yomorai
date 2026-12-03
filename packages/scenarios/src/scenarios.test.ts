import { describe, expect, it } from 'vitest';
import { RepoConfig, Scenario, type DomNode, type DomSnapshot, type IntentRecord, type RepoConfigInput } from '@yomorai/schemas';
import { sampleConfig } from '../../schemas/src/testing.ts';
import {
  applyDenylist,
  applyGuardedStep,
  countsAsPartial,
  deriveFromPage,
  equivalence,
  isDestructive,
  limitDerived,
  planScenarios,
  prioritise,
  profileFor,
  runnableIn,
  validateProposed,
  type KnownRoute,
} from './index.ts';

const cfg = (over: Partial<RepoConfigInput> = {}) => RepoConfig.parse(sampleConfig(over));

const intent = (routes: { path: string; impact: 'direct' | 'speculative' }[]): IntentRecord => ({
  summary: '',
  items: [],
  affectedRoutes: routes.map((r) => ({ ...r, justification: [], source: 'filesystem' as const })),
  affectedComponents: [],
  dataDependencies: [],
  navigation: [],
  uncertainty: { level: 'low', reasons: [], openQuestions: [] },
  suspiciousContent: [],
  inferredBy: { model: null, promptVersion: null },
});

const routes: KnownRoute[] = [{ path: '/' }, { path: '/products' }, { path: '/checkout' }, { path: '/pricing', critical: true }, { path: '/products/:id', visit: '/products/stoneware-mug' }];

let id = 0;
const node = (over: Partial<DomNode> & { tag: string }): DomNode => ({
  id: id++,
  parent: null,
  depth: 1,
  attrs: {},
  text: '',
  box: { x: 0, y: 0, width: 100, height: 30 },
  visible: true,
  interactive: false,
  role: null,
  name: null,
  styles: {},
  path: 'body/' + over.tag + '[' + id + ']',
  ...over,
});
const snapshot = (nodes: DomNode[]): DomSnapshot => ({
  url: 'https://preview.example.com/',
  title: 't',
  viewport: { width: 1440, height: 900 },
  document: { width: 1440, height: 2000 },
  nodes,
  truncated: false,
});

describe('scenario definition', () => {
  it('[SCEN-001] every planned scenario validates against the schema and records its sources', () => {
    const plan = planScenarios({ config: cfg(), intent: intent([{ path: '/checkout', impact: 'direct' }]), routes });
    expect(plan.scenarios.length).toBeGreaterThan(0);
    for (const s of plan.scenarios) {
      expect(Scenario.parse(s)).toEqual(s);
      expect(s.sources.length).toBeGreaterThan(0);
      expect(s.steps[0]).toMatchObject({ action: 'navigate' });
    }
  });

  it('[SCEN-001] a proposed scenario with a step outside the vocabulary is rejected and recorded, not executed', () => {
    const proposed = [
      { name: 'ok', route: '/products', steps: [{ action: 'click', target: { role: 'button', name: 'Open filters' } }] },
      { name: 'eval', route: '/products', steps: [{ action: 'evaluate', script: 'fetch("/api/orders", {method:"POST"})' }] },
      { name: 'elsewhere', route: '/admin', steps: [{ action: 'click', target: { text: 'x' } }] },
      { name: 'escape', route: '/products', steps: [{ action: 'navigate', path: '/admin/delete-all' }] },
      { name: 'extra field', route: '/products', steps: [{ action: 'click', target: { text: 'x' }, script: 'alert(1)' }] },
    ];
    const r = validateProposed(proposed, routes, cfg());
    expect(new Set(r.valid.map((s) => s.name))).toEqual(new Set(['ok']));
    expect(r.invalid.map((i) => i.index)).toEqual([1, 2, 3, 4]);
    expect(r.valid[0]!.sources).toContain('model_proposed');
    const plan = planScenarios({ config: cfg(), intent: null, routes, proposed });
    expect(plan.invalid).toHaveLength(4);
    expect(plan.scenarios.some((s) => s.name === 'eval')).toBe(false);
  });
});

describe('equivalence and preconditions', () => {
  const a = { scenarioId: 's', viewport: 'desktop-1440', browserVersion: '140.0', authenticated: false };

  it('[SCEN-002] compares only executions with the same scenario, viewport, browser version and auth mode', () => {
    expect(equivalence(a, { ...a })).toEqual({ comparable: true });
    expect(equivalence(a, { ...a, viewport: 'mobile-390' })).toMatchObject({ comparable: false });
    expect(equivalence(a, { ...a, browserVersion: '141.0' })).toMatchObject({ comparable: false });
    expect(equivalence(a, { ...a, authenticated: true })).toMatchObject({ comparable: false });
  });

  it('[SCEN-009] a scenario whose seed set an environment does not provide does not run there', () => {
    const config = cfg();
    config.environments.preview.seedSets = ['demo-orders'];
    const s = planScenarios({ config, intent: intent([{ path: '/checkout', impact: 'direct' }]), routes: [{ path: '/checkout', requires: ['demo-orders'] }] }).scenarios[0]!;
    expect(s.requires).toEqual(['demo-orders']);
    expect(runnableIn(s, 'preview', config, { isFork: false })).toEqual({ run: true });
    expect(runnableIn(s, 'production', config, { isFork: false })).toMatchObject({ run: false, status: 'precondition_unavailable' });
  });

  it('[AUTHZ-005] a fork pull request does not use an authenticated profile unless the policy allows it', () => {
    const profile = { mode: 'human_assisted' as const, environment: 'preview' as const, origins: ['https://preview.example.com'] };
    const config = cfg({ authProfiles: { member: profile } });
    const s = planScenarios({ config, intent: intent([{ path: '/account', impact: 'direct' }]), routes: [{ path: '/account', authProfile: 'member' }] }).scenarios[0]!;
    expect(s.authProfile).toBe('member');
    expect(runnableIn(s, 'preview', config, { isFork: true })).toMatchObject({ run: false, status: 'not_authorized' });
    expect(runnableIn(s, 'preview', config, { isFork: false })).toEqual({ run: true });
    const open = cfg({ authProfiles: { member: profile }, trust: { forks: { allow: true, allowAuthenticatedProfiles: true } } });
    expect(runnableIn(s, 'preview', open, { isFork: true })).toEqual({ run: true });
  });
});

describe('signed-in comparison', () => {
  it('[SCEN-002, AUTH-001] a scenario naming one profile signs in with its counterpart in the other environment, and is compared', () => {
    const login = { path: '/login', steps: [{ action: 'click' as const, target: { role: 'button', name: 'Sign in' } }], success: '#account' };
    const config = cfg({
      authProfiles: {
        member: { mode: 'authenticated', environment: 'preview', origins: ['https://preview.example.com'], login, counterpart: 'member-prod' },
        'member-prod': { mode: 'authenticated', environment: 'production', origins: ['https://app.example.com'], login, readOnly: true },
      },
    });
    const s = planScenarios({ config, intent: intent([{ path: '/account', impact: 'direct' }]), routes: [{ path: '/account', authProfile: 'member' }] }).scenarios[0]!;
    expect(runnableIn(s, 'preview', config, { isFork: false })).toEqual({ run: true });
    expect(runnableIn(s, 'production', config, { isFork: false })).toEqual({ run: true });
    expect(profileFor(s, 'preview', config)).toBe('member');
    expect(profileFor(s, 'production', config)).toBe('member-prod');
    // Without a counterpart the scenario cannot be signed in to production.
    const lone = cfg({ authProfiles: { member: { mode: 'authenticated', environment: 'preview', origins: ['https://preview.example.com'], login } } });
    expect(runnableIn(s, 'production', lone, { isFork: false })).toMatchObject({ run: false, status: 'precondition_unavailable' });
  });

  it('[DASH-002] a counterpart must exist and belong to the other environment', () => {
    const login = { path: '/login', steps: [{ action: 'click' as const, target: { text: 'x' } }], success: '#a' };
    const bad = RepoConfig.safeParse(
      sampleConfig({
        authProfiles: {
          a: { mode: 'authenticated', environment: 'preview', origins: ['https://preview.example.com'], login, counterpart: 'b' },
          b: { mode: 'authenticated', environment: 'preview', origins: ['https://preview.example.com'], login },
        },
      }),
    );
    expect(bad.success).toBe(false);
    const missing = RepoConfig.safeParse(
      sampleConfig({ authProfiles: { a: { mode: 'authenticated', environment: 'preview', origins: ['https://preview.example.com'], login, counterpart: 'ghost' } } }),
    );
    expect(missing.success).toBe(false);
  });
});

describe('production safety', () => {
  const denylist = cfg().analysis.destructiveDenylist;

  it("[SCEN-004] removes a step that activates a destructive control, whatever the scenario's origin", () => {
    expect(isDestructive('Delete account', denylist)).toBe(true);
    expect(isDestructive('Place order', denylist)).toBe(true);
    expect(isDestructive('Send message', denylist)).toBe(true);
    expect(isDestructive('Open filters', denylist)).toBe(false);
    // Fragments match whole words only: "Payment details" is not "pay".
    expect(isDestructive('Payment details', denylist)).toBe(false);
    expect(isDestructive('Resend-free newsletter', denylist)).toBe(false);

    const config = cfg({
      scenarios: [
        {
          id: 'account',
          route: '/account',
          steps: [
            { action: 'click', target: { role: 'button', name: 'Order history' } },
            { action: 'click', target: { role: 'button', name: 'Delete account' } },
            { action: 'assert', expect: { kind: 'url', matches: '^/login' } },
          ],
        },
      ],
    });
    const s = planScenarios({ config, intent: null, routes: [] }).scenarios[0]!;
    expect(s).toMatchObject({ status: 'reduced_for_safety', removedInProduction: [2], productionStopBefore: 2 });
    expect(s.notes.join(' ')).toContain('destructive');
  });

  it("[SCEN-004] resolves a control's name from the page when the step uses a test id", () => {
    const base = planScenarios({ config: cfg(), intent: intent([{ path: '/account', impact: 'direct' }]), routes: [{ path: '/account' }] }).scenarios[0]!;
    const withStep = { ...base, steps: [...base.steps, { action: 'click' as const, target: { testId: 'btn-7' } }] };
    expect(applyDenylist(withStep, denylist).removedInProduction).toEqual([]);
    expect(applyDenylist(withStep, denylist, () => 'Delete account').removedInProduction).toEqual([1]);
  });

  it('[SCEN-008] production stops before the first state-changing step that preview revealed', () => {
    const base = planScenarios({ config: cfg(), intent: intent([{ path: '/contact', impact: 'direct' }]), routes: [{ path: '/contact' }] }).scenarios[0]!;
    expect(applyGuardedStep(base, null)).toBe(base);
    const guarded = applyGuardedStep({ ...base, productionStopBefore: 6 }, 4);
    expect(guarded.productionStopBefore).toBe(4);
    expect(guarded.notes.join(' ')).toContain('preview-only');
    expect(applyGuardedStep({ ...base, productionStopBefore: 2 }, 4).productionStopBefore).toBe(2);
    // SCEN-013: the note names the request when it is known.
    expect(applyGuardedStep(base, 0, 'POST /api/orders').notes.at(-1)).toBe(
      'step 1 changes state (POST /api/orders seen in preview; production would block it); production runs up to it and the rest is preview-only',
    );
  });
});

describe('selection', () => {
  it('[SCEN-005] orders direct impact, then configured, then speculative, and lists what the limit left out', () => {
    const many = intent([
      ...Array.from({ length: 12 }, (_, i) => ({ path: '/direct-' + i, impact: 'direct' as const })),
      ...Array.from({ length: 12 }, (_, i) => ({ path: '/maybe-' + i, impact: 'speculative' as const })),
    ]);
    const config = cfg({ budgets: { limits: { maxScenarios: 25, maxViewports: 1 } }, defaultViewports: ['desktop-1440'] });
    const critical = Array.from({ length: 16 }, (_, i) => ({ path: '/critical-' + i, critical: true }));
    const plan = planScenarios({ config, intent: many, routes: critical });
    expect(plan.scenarios).toHaveLength(25);
    expect(plan.omitted).toHaveLength(15);
    expect(plan.scenarios.slice(0, 12).every((s) => s.impact === 'direct')).toBe(true);
    expect(plan.scenarios.slice(12).every((s) => s.impact === 'configured')).toBe(true);
    expect(plan.omitted.every((s) => s.status === 'skipped_limit')).toBe(true);
    expect(plan.omitted.filter((s) => s.impact === 'speculative')).toHaveLength(12);
    expect(prioritise(plan.scenarios, 3).scenarios.map((s) => s.id)).toEqual(plan.scenarios.slice(0, 3).map((s) => s.id));
  });

  it('[SCEN-005, BUDGET-004] runs each scenario in the configured viewports, up to the viewport limit', () => {
    const plan = planScenarios({ config: cfg({ budgets: { limits: { maxViewports: 2 } } }), intent: intent([{ path: '/checkout', impact: 'direct' }]), routes });
    expect(
      plan.scenarios
        .filter((s) => s.route === '/checkout')
        .map((s) => s.viewport)
        .sort(),
    ).toEqual(['desktop-1440', 'mobile-390']);
    const one = planScenarios({ config: cfg({ budgets: { limits: { maxViewports: 1 } } }), intent: intent([{ path: '/checkout', impact: 'direct' }]), routes });
    expect(one.scenarios.filter((s) => s.route === '/checkout')).toHaveLength(1);
  });

  it('[INTENT-002] does not plan visits for routes the change does not reach', () => {
    const plan = planScenarios({ config: cfg(), intent: intent([{ path: '/checkout', impact: 'direct' }]), routes });
    expect(new Set(plan.scenarios.map((s) => s.route))).toEqual(new Set(['/checkout', '/pricing']));
  });

  it('visits a parameterised route through its concrete path, and skips one that has none', () => {
    const plan = planScenarios({
      config: cfg(),
      intent: intent([
        { path: '/products/:id', impact: 'direct' },
        { path: '/orders/:id', impact: 'direct' },
      ]),
      routes,
    });
    expect(plan.scenarios.some((s) => s.route === '/products/stoneware-mug')).toBe(true);
    expect(plan.scenarios.some((s) => s.route.includes(':'))).toBe(false);
  });
});

describe('scenario sources', () => {
  it('[SCEN-007] derives scenarios from forms, controls and links found on the page, recording the source', () => {
    id = 0;
    const form = node({ tag: 'form', name: 'Search' });
    const dom = snapshot([
      form,
      node({ tag: 'input', parent: form.id, attrs: { type: 'search', name: 'q' }, role: 'searchbox', name: 'Search products', interactive: true }),
      node({ tag: 'button', parent: form.id, attrs: { type: 'submit' }, role: 'button', name: 'Search', interactive: true }),
      node({ tag: 'button', role: 'button', name: 'Open filters', attrs: { 'aria-haspopup': 'dialog' }, interactive: true }),
      node({ tag: 'button', role: 'button', name: 'Delete account', attrs: { 'aria-expanded': 'false' }, interactive: true }),
      node({ tag: 'button', role: 'button', name: 'Hidden menu', attrs: { 'aria-expanded': 'false' }, visible: false, interactive: true }),
      node({ tag: 'a', role: 'link', name: 'Checkout', attrs: { href: '/checkout' }, interactive: true }),
      node({ tag: 'a', role: 'link', name: 'Elsewhere', attrs: { href: 'https://evil.example.net/' }, interactive: true }),
      node({ tag: 'a', role: 'link', name: 'Unaffected', attrs: { href: '/about' }, interactive: true }),
    ]);
    const base = planScenarios({ config: cfg(), intent: intent([{ path: '/products', impact: 'direct' }]), routes }).scenarios.find((s) => s.route === '/products')!;
    const derived = deriveFromPage({ base, dom, config: cfg(), affectedPaths: ['/products', '/checkout'] });
    const by = (source: string) => derived.filter((s) => s.sources.includes(source as never));

    expect(by('discovered_form')).toHaveLength(1);
    expect(by('discovered_form')[0]!.steps.map((s) => s.action)).toEqual(['navigate', 'type', 'checkpoint', 'submit']);
    expect(by('discovered_control').map((s) => s.name)).toEqual(['Activate: Open filters', 'Activate: Delete account']);
    expect(by('discovered_navigation').map((s) => s.name)).toEqual(['Navigate to /checkout via "Checkout"']);
    // The destructive control is still planned for preview, and removed from the production run.
    expect(derived.find((s) => s.name === 'Activate: Delete account')).toMatchObject({ status: 'reduced_for_safety', productionStopBefore: 1 });
    for (const s of derived) expect(Scenario.parse(s)).toEqual(s);
  });

  it('[SCEN-007] configured scenarios keep their source and take priority over a plain visit', () => {
    const config = cfg({ scenarios: [{ id: 'filters', route: '/products', steps: [{ action: 'click', target: { role: 'button', name: 'Open filters' } }] }] });
    const plan = planScenarios({ config, intent: intent([{ path: '/products', impact: 'speculative' }]), routes });
    const configured = plan.scenarios.find((s) => s.sources.includes('configured') && s.route === '/products')!;
    const visit = plan.scenarios.find((s) => s.sources.includes('changed_route') && s.route === '/products')!;
    expect(configured.priority).toBeGreaterThan(visit.priority);
  });
});

describe('diff-scoped planning', () => {
  it('[SCEN-010] a footer change rendered on 3 of 11 routes plans those 3 and the critical route; the others are listed as not affected, never as passed', () => {
    const all: KnownRoute[] = [...['/', '/a', '/b', '/c', '/d', '/e', '/f', '/g', '/h', '/i'].map((path): KnownRoute => ({ path })), { path: '/pricing', critical: true }];
    const plan = planScenarios({
      config: cfg({ defaultViewports: ['desktop-1440'] }),
      intent: intent([
        { path: '/a', impact: 'direct' },
        { path: '/b', impact: 'direct' },
        { path: '/c', impact: 'direct' },
      ]),
      routes: all,
    });
    expect(new Set(plan.scenarios.map((s) => s.route))).toEqual(new Set(['/a', '/b', '/c', '/pricing']));
    const notAffected = plan.omitted.filter((s) => s.status === 'not_affected');
    expect(notAffected.map((s) => s.route).sort()).toEqual(['/', '/d', '/e', '/f', '/g', '/h', '/i']);
    for (const s of notAffected) expect(s.notes.join(' ')).toContain('does not affect');
    // Scoping is listed, but does not make a review partial; the scenario limit does.
    expect(notAffected.every((s) => !countsAsPartial(s))).toBe(true);
    expect(countsAsPartial({ status: 'skipped_limit' })).toBe(true);
  });

  it('[SCEN-014] a route inside the change scope is visited, never listed as untouched; a global change reaches every route', () => {
    const all: KnownRoute[] = ['/', '/privacy', '/terms', '/support'].map((path): KnownRoute => ({ path }));
    const config = cfg({ defaultViewports: ['desktop-1440'] });
    // A stylesheet change the import graph traces to no page: the scope is every route.
    const global = planScenarios({ config, intent: { ...intent([]), changeScope: { allRoutes: 'a stylesheet changed', routes: [], global: true } }, routes: all });
    expect(new Set(global.scenarios.map((s) => s.route))).toEqual(new Set(['/', '/privacy', '/terms', '/support']));
    expect(global.omitted.filter((s) => s.status === 'not_affected')).toEqual([]);
    // A scoped change: routes in the scope are visited; only those outside it are untouched.
    const scoped = planScenarios({ config, intent: { ...intent([]), changeScope: { allRoutes: null, routes: ['/terms'] } }, routes: all });
    expect(scoped.scenarios.map((s) => s.route)).toEqual(['/terms']);
    expect(
      scoped.omitted
        .filter((s) => s.status === 'not_affected')
        .map((s) => s.route)
        .sort(),
    ).toEqual(['/', '/privacy', '/support']);
  });

  it('[SCEN-014] in-scope routes beyond the scenario limit are left out by the limit, which makes the review partial, never untouched', () => {
    const all: KnownRoute[] = Array.from({ length: 12 }, (_, i): KnownRoute => ({ path: '/p' + i }));
    const config = cfg({ budgets: { limits: { maxScenarios: 5, maxViewports: 1 } }, defaultViewports: ['desktop-1440'] });
    const plan = planScenarios({ config, intent: { ...intent([]), changeScope: { allRoutes: 'the application shell changed', routes: [], global: true } }, routes: all });
    expect(plan.scenarios).toHaveLength(5);
    expect(plan.omitted.filter((s) => s.status === 'not_affected')).toEqual([]);
    expect(plan.omitted).toHaveLength(7);
    for (const s of plan.omitted) expect(countsAsPartial(s)).toBe(true);
  });

  it('[SCEN-014] under a tight limit, a route the import graph reached outranks one only inside a global scope; a critical route stays configured', () => {
    const all: KnownRoute[] = [{ path: '/a' }, { path: '/b' }, { path: '/z' }, { path: '/pricing', critical: true }];
    const config = cfg({ budgets: { limits: { maxScenarios: 2, maxViewports: 1 } }, defaultViewports: ['desktop-1440'] });
    const plan = planScenarios({ config, intent: { ...intent([{ path: '/z', impact: 'speculative' }]), changeScope: { allRoutes: 'a stylesheet changed', routes: [], global: true } }, routes: all });
    expect(plan.scenarios.map((s) => s.route).sort()).toEqual(['/pricing', '/z']);
    expect(plan.scenarios.find((s) => s.route === '/pricing')!.impact).toBe('configured');
    expect(plan.omitted.map((s) => s.route).sort()).toEqual(['/a', '/b']);
    for (const s of plan.omitted) expect(countsAsPartial(s)).toBe(true);
  });

  it('[SCEN-010] at most maxDerivedPerRoute derived scenarios per route and viewport, taken in turn from each kind; the rest are listed with reason per_route_limit', () => {
    const base = planScenarios({ config: cfg(), intent: intent([{ path: '/products', impact: 'direct' }]), routes }).scenarios.find((s) => s.route === '/products' && s.steps.length === 1)!;
    const form = node({ tag: 'form', name: 'Search' });
    const dom = snapshot([
      form,
      node({ tag: 'input', parent: form.id, attrs: { type: 'search', id: 'q' }, interactive: true }),
      node({ tag: 'button', parent: form.id, attrs: { type: 'submit' }, role: 'button', name: 'Search', interactive: true }),
      node({ tag: 'button', attrs: { 'aria-expanded': 'false' }, role: 'button', name: 'Open filters', interactive: true }),
      node({ tag: 'button', attrs: { 'aria-haspopup': 'menu' }, role: 'button', name: 'Sort menu', interactive: true }),
    ]);
    const derived = deriveFromPage({ base, dom, config: cfg(), affectedPaths: [] });
    expect(derived).toHaveLength(3);
    const limited = limitDerived(derived, 2);
    expect(limited.kept.map((s) => s.sources[0])).toEqual(['discovered_form', 'discovered_control']);
    expect(limited.omitted).toHaveLength(1);
    expect(limited.omitted[0]).toMatchObject({ status: 'per_route_limit', name: 'Activate: Sort menu' });
    expect(limitDerived(derived, 0).kept).toEqual([]);
    expect(limitDerived(derived, 10).kept).toHaveLength(3);
  });
});
