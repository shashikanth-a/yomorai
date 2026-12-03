import {
  BUILTIN_VIEWPORTS,
  Scenario,
  ScenarioStep,
  type DomNode,
  type DomSnapshot,
  type Environment,
  type IntentRecord,
  type RepoConfig,
  type ScenarioSource,
  type Target,
  type ViewportProfile,
} from '@yomorai/schemas';

/**
 * Scenario planning (SCEN-001, SCEN-002, SCEN-004, SCEN-005, SCEN-007..009).
 *
 * A scenario is data: a list of steps from a closed vocabulary. The same
 * definition runs against production and preview; only the origin differs.
 * Planning is deterministic. Scenarios proposed by a model are validated
 * against the same schema and are otherwise treated like any other.
 */

export interface KnownRoute {
  path: string;
  /** Concrete path to visit when the route has parameters. */
  visit?: string;
  authProfile?: string;
  viewports?: string[];
  critical?: boolean;
  requires?: string[];
}

export interface PlanInput {
  config: RepoConfig;
  intent: IntentRecord | null;
  routes: KnownRoute[];
  /** Scenarios a model proposed, already parsed as JSON but not yet validated. */
  proposed?: unknown[];
}

export interface Plan {
  scenarios: Scenario[];
  /** Scenarios dropped by the per-review limit, in priority order (SCEN-005). */
  omitted: Scenario[];
  /** Proposals that did not validate (SCEN-001). */
  invalid: { index: number; reason: string }[];
}

const PRIORITY = { direct: 300, configured: 200, speculative: 100 } as const;

const slug = (s: string) =>
  s
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 40) || 'root';
const scenarioId = (kind: string, route: string, viewport: string, extra = '') =>
  ['sc', slug(kind), slug(route), slug(extra), slug(viewport)]
    .filter((x) => (x && x !== 'root') || x === slug(route))
    .join('-')
    .slice(0, 64);

export function viewportProfiles(config: RepoConfig): Record<string, ViewportProfile> {
  return { ...BUILTIN_VIEWPORTS, ...config.viewports };
}

function viewportsFor(config: RepoConfig, specific?: string[]): string[] {
  return (specific?.length ? specific : config.defaultViewports).slice(0, config.budgets.limits.maxViewports);
}

function make(input: {
  kind: string;
  name: string;
  route: string;
  viewport: string;
  authProfile?: string | null;
  sources: ScenarioSource[];
  impact: Scenario['impact'];
  requires?: string[];
  steps: ScenarioStep[];
  bonus?: number;
  extra?: string;
}): Scenario {
  return Scenario.parse({
    id: scenarioId(input.kind, input.route, input.viewport, input.extra),
    name: input.name,
    route: input.route,
    viewport: input.viewport,
    authProfile: input.authProfile ?? null,
    sources: input.sources,
    impact: input.impact,
    priority: PRIORITY[input.impact] + (input.bonus ?? 0),
    requires: input.requires ?? [],
    steps: input.steps,
  });
}

/** SCEN-001: validate scenarios from an untrusted source against the step vocabulary. */
export function validateProposed(proposed: unknown[], known: KnownRoute[], config: RepoConfig): { valid: Scenario[]; invalid: Plan['invalid'] } {
  const valid: Scenario[] = [];
  const invalid: Plan['invalid'] = [];
  const paths = new Set(known.map((r) => r.visit ?? r.path));
  proposed.forEach((raw, index) => {
    const p = raw as { name?: unknown; route?: unknown; steps?: unknown };
    if (typeof p?.route !== 'string' || !paths.has(p.route)) return void invalid.push({ index, reason: 'route is not one of the known routes' });
    if (!Array.isArray(p.steps) || p.steps.length === 0 || p.steps.length > 20) return void invalid.push({ index, reason: 'steps must be a list of 1 to 20 steps' });
    const steps: ScenarioStep[] = [];
    for (const s of p.steps) {
      const parsed = ScenarioStep.safeParse(s);
      if (!parsed.success) return void invalid.push({ index, reason: 'step is not in the scenario vocabulary: ' + parsed.error.issues[0]!.message.slice(0, 120) });
      // A proposed scenario stays on its route's origin; it may navigate only to known routes.
      if (parsed.data.action === 'navigate' && !paths.has(parsed.data.path.split('?')[0]!)) return void invalid.push({ index, reason: 'navigates to an unknown route' });
      steps.push(parsed.data);
    }
    const route = known.find((r) => (r.visit ?? r.path) === p.route)!;
    for (const viewport of viewportsFor(config, route.viewports)) {
      valid.push(
        make({
          kind: 'proposed-' + index,
          name: typeof p.name === 'string' ? p.name.slice(0, 120) : 'Proposed scenario ' + (index + 1),
          route: p.route as string,
          viewport,
          authProfile: route.authProfile,
          sources: ['model_proposed', 'pr_description'],
          impact: 'speculative',
          requires: route.requires,
          steps: steps[0]?.action === 'navigate' ? steps : [{ action: 'navigate', path: p.route as string }, ...steps],
          bonus: 20,
        }),
      );
    }
  });
  return { valid, invalid };
}

/** Initial plan: configured scenarios, plus a visit of every affected and every critical route. */
export function planScenarios(input: PlanInput): Plan {
  const { config, intent } = input;
  const out: Scenario[] = [];
  const byPath = new Map(input.routes.map((r) => [r.path, r]));

  for (const s of config.scenarios) {
    for (const viewport of viewportsFor(config, s.viewports)) {
      out.push(
        make({
          kind: 'configured',
          extra: s.id,
          name: s.name ?? s.id,
          route: s.route,
          viewport,
          authProfile: s.authProfile,
          sources: ['configured'],
          impact: 'configured',
          requires: s.requires,
          steps: s.steps[0]?.action === 'navigate' ? s.steps : [{ action: 'navigate', path: s.route }, ...s.steps],
          bonus: s.critical ? 50 : 0,
        }),
      );
    }
  }

  const visit = (route: KnownRoute, impact: Scenario['impact'], source: ScenarioSource, bonus = 0) => {
    const path = route.visit ?? route.path;
    if (path.includes(':') || path.includes('*')) return; // a parameterised route with no concrete path cannot be visited
    for (const viewport of viewportsFor(config, route.viewports)) {
      out.push(
        make({
          kind: 'visit',
          name: 'Visit ' + path,
          route: path,
          viewport,
          authProfile: route.authProfile,
          sources: [source],
          impact,
          requires: route.requires,
          steps: [{ action: 'navigate', path }],
          bonus,
        }),
      );
    }
  };
  for (const affected of intent?.affectedRoutes ?? []) {
    const route = byPath.get(affected.path) ?? { path: affected.path };
    visit(route, affected.impact === 'direct' ? 'direct' : 'speculative', 'changed_route');
  }
  for (const route of input.routes) if (route.critical) visit(route, 'configured', 'configured');
  // SCEN-014: a route inside the change's scope is visited, never called untouched: a global change (a
  // stylesheet, the shell, configuration, or files the import graph cannot place) reaches every route.
  const scope = intent?.changeScope;
  if (scope) {
    const inScope = new Set(scope.routes);
    for (const route of input.routes) {
      const path = route.visit ?? route.path;
      // Below a route the import graph reached, so the limit drops these first.
      if (scope.allRoutes !== null || inScope.has(route.path) || inScope.has(path)) visit(route, 'speculative', 'changed_route', -5);
    }
  }

  const proposed = validateProposed(input.proposed ?? [], input.routes, config);
  out.push(...proposed.valid);

  const { scenarios, omitted } = prioritise(
    dedupe(out).map((s) => applyDenylist(s, config.analysis.destructiveDenylist)),
    config.budgets.limits.maxScenarios,
  );
  // SCEN-010: a known route that is neither affected, in the change's scope, nor critical is listed as not planned,
  // with the reason.
  const visited = new Set(out.map((s) => s.route));
  const notAffected: Scenario[] = [];
  for (const route of input.routes) {
    const path = route.visit ?? route.path;
    if (visited.has(path) || path.includes(':') || path.includes('*')) continue;
    for (const viewport of viewportsFor(config, route.viewports)) {
      const configured = config.routes.include.some((r) => r.path === route.path);
      const s = make({
        kind: 'visit',
        name: 'Visit ' + path,
        route: path,
        viewport,
        authProfile: route.authProfile,
        sources: [configured ? 'configured' : 'discovered_navigation'],
        impact: 'speculative',
        requires: route.requires,
        steps: [{ action: 'navigate', path }],
      });
      notAffected.push({ ...s, status: 'not_affected', notes: ['not planned: the pull request does not affect this route and it is not configured as critical'] });
    }
  }
  return { scenarios, omitted: [...omitted, ...notAffected], invalid: proposed.invalid };
}

/**
 * SCEN-010: at most `max` derived scenarios per route and viewport, taken in turn from each kind of
 * discovered control (form, control, select, link) so that one kind cannot crowd out the others.
 * The rest is returned with status `per_route_limit`.
 */
export function limitDerived(derived: Scenario[], max: number): { kept: Scenario[]; omitted: Scenario[] } {
  const kindOf = (s: Scenario) => s.id.split('-')[1] ?? '';
  const byKind = new Map<string, Scenario[]>();
  for (const s of derived) byKind.set(kindOf(s), [...(byKind.get(kindOf(s)) ?? []), s]);
  const kept: Scenario[] = [];
  for (let round = 0; kept.length < max; round++) {
    let any = false;
    for (const list of byKind.values()) {
      if (round >= list.length) continue;
      any = true;
      if (kept.length < max) kept.push(list[round]!);
    }
    if (!any) break;
  }
  const keep = new Set(kept.map((s) => s.id));
  const omitted = derived
    .filter((s) => !keep.has(s.id))
    .map((s) => ({ ...s, status: 'per_route_limit' as const, notes: [...s.notes, 'not run: at most ' + max + ' derived scenario(s) per route and viewport (budgets.limits.maxDerivedPerRoute)'] }));
  return { kept: derived.filter((s) => keep.has(s.id)), omitted };
}

/** Whether an omitted scenario makes a review partial: left out by the limit, yes; left out by scoping (SCEN-010), no. */
export const countsAsPartial = (s: Pick<Scenario, 'status'>): boolean => s.status !== 'not_affected' && s.status !== 'per_route_limit' && s.status !== 'route_not_changed';

/** Merge scenarios that are the same steps on the same route and viewport, keeping every source. */
export function dedupe(scenarios: Scenario[]): Scenario[] {
  const map = new Map<string, Scenario>();
  for (const s of scenarios) {
    const key = s.route + '|' + s.viewport + '|' + (s.authProfile ?? '') + '|' + JSON.stringify(s.steps);
    const prior = map.get(key);
    if (!prior) map.set(key, s);
    else {
      const stronger = prior.priority >= s.priority ? prior : s;
      map.set(key, { ...stronger, sources: [...new Set([...prior.sources, ...s.sources])] });
    }
  }
  return [...map.values()];
}

/** SCEN-005: direct impact first, then configured, then speculative; truncate to the limit and say what was left out. */
export function prioritise(scenarios: Scenario[], limit: number): { scenarios: Scenario[]; omitted: Scenario[] } {
  const sorted = [...scenarios].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  return { scenarios: sorted.slice(0, limit), omitted: sorted.slice(limit).map((s) => ({ ...s, status: 'skipped_limit' as const })) };
}

/* ------------------------------------------------------------- production safety */

const targetText = (t: Target | undefined): string => {
  if (!t) return '';
  if ('role' in t) return t.name ?? '';
  if ('label' in t) return t.label;
  if ('text' in t) return t.text;
  if ('testId' in t) return t.testId.replace(/[-_]/g, ' ');
  if ('placeholder' in t) return t.placeholder;
  return t.css.replace(/[#.\-_[\]="']/g, ' ');
};

export function isDestructive(name: string, denylist: string[]): boolean {
  const n = ' ' + name.toLowerCase().replace(/\s+/g, ' ').trim() + ' ';
  return denylist.some((d) => new RegExp('(^|[^a-z])' + d.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z]|$)').test(n));
}

/**
 * SCEN-004: steps that would activate a destructive control are removed from
 * the production run, whatever the scenario's origin. Production stops before
 * the first of them, because later steps assume it happened.
 */
export function applyDenylist(scenario: Scenario, denylist: string[], names?: (target: Target) => string | null): Scenario {
  const removed: number[] = [];
  scenario.steps.forEach((step, i) => {
    if (step.action !== 'click' && step.action !== 'submit' && step.action !== 'check' && step.action !== 'press') return;
    if (!step.target) return;
    const name = (names?.(step.target) ?? '') + ' ' + targetText(step.target);
    if (isDestructive(name, denylist)) removed.push(i);
  });
  if (!removed.length) return scenario;
  const first = Math.min(...removed);
  return {
    ...scenario,
    removedInProduction: [...new Set([...scenario.removedInProduction, ...removed])].sort((a, b) => a - b),
    productionStopBefore: scenario.productionStopBefore === null ? first : Math.min(scenario.productionStopBefore, first),
    status: 'reduced_for_safety',
    notes: [...scenario.notes, 'steps ' + removed.map((i) => i + 1).join(', ') + ' activate a destructive control and are not executed in production'],
  };
}

/** SCEN-008: once preview shows which step sends a guarded request, production stops before it. */
export function applyGuardedStep(scenario: Scenario, firstGuardedStep: number | null, request: string | null = null): Scenario {
  if (firstGuardedStep === null) return scenario;
  const stop = scenario.productionStopBefore === null ? firstGuardedStep : Math.min(scenario.productionStopBefore, firstGuardedStep);
  if (stop === scenario.productionStopBefore) return scenario;
  return {
    ...scenario,
    productionStopBefore: stop,
    notes: [
      ...scenario.notes,
      'step ' +
        (firstGuardedStep + 1) +
        ' changes state' +
        (request ? ' (' + request + ' seen in preview; production would block it)' : '') +
        '; production runs up to it and the rest is preview-only',
    ],
  };
}

export type Runnable = { run: true } | { run: false; status: 'precondition_unavailable' | 'not_authorized'; reason: string };

/** SCEN-009 and AUTHZ-005: may this scenario run in this environment at all? */
export function runnableIn(scenario: Scenario, environment: Environment, config: RepoConfig, review: { isFork: boolean }): Runnable {
  const missing = scenario.requires.filter((seed) => !config.environments[environment].seedSets.includes(seed));
  if (missing.length) return { run: false, status: 'precondition_unavailable', reason: environment + ' does not provide seed set ' + missing.join(', ') };
  if (scenario.authProfile) {
    if (review.isFork && !config.trust.forks.allowAuthenticatedProfiles) return { run: false, status: 'not_authorized', reason: 'authenticated profiles are not used for pull requests from forks' };
    if (profileFor(scenario, environment, config) === null)
      return { run: false, status: 'precondition_unavailable', reason: 'authentication profile ' + scenario.authProfile + ' has no counterpart for ' + environment };
  }
  return { run: true };
}

/**
 * The profile a scenario signs in with in one environment: the named profile
 * when it belongs to that environment, otherwise its declared counterpart.
 * Returns null when the scenario cannot be signed in there.
 */
export function profileFor(scenario: Pick<Scenario, 'authProfile'>, environment: Environment, config: RepoConfig): string | null {
  const name = scenario.authProfile;
  if (!name) return null;
  const profile = config.authProfiles[name];
  if (!profile) return null;
  if (profile.environment === environment) return name;
  const counterpart = profile.counterpart ?? Object.entries(config.authProfiles).find(([, p]) => p.counterpart === name)?.[0];
  return counterpart && config.authProfiles[counterpart]?.environment === environment ? counterpart : null;
}

/**
 * SCEN-002: two executions may be compared only if they ran the same scenario
 * under the same viewport, browser version and authentication mode.
 */
export function equivalence(
  production: { scenarioId: string; viewport: string; browserVersion: string; authenticated: boolean },
  preview: { scenarioId: string; viewport: string; browserVersion: string; authenticated: boolean },
): { comparable: true } | { comparable: false; reason: string } {
  for (const k of ['scenarioId', 'viewport', 'browserVersion', 'authenticated'] as const) {
    if (production[k] !== preview[k]) return { comparable: false, reason: k + ' differs: production ' + production[k] + ', preview ' + preview[k] };
  }
  return { comparable: true };
}

/* ------------------------------------------------------- discovered interactions */

const SAMPLE: Record<string, string> = { email: 'test@example.com', tel: '5550100', url: 'https://example.com', number: '1', search: 'test', password: 'Test-passw0rd', text: 'Test' };

const stableTarget = (n: DomNode): Target | null => {
  if (n.attrs['data-testid']) return { testId: n.attrs['data-testid'] };
  if (n.role && n.name) return { role: n.role, name: n.name, exact: true };
  if (n.attrs.id) return { css: '#' + n.attrs.id.replace(/[^a-zA-Z0-9_-]/g, '\\$&') };
  if (n.attrs.name) return { css: n.tag + '[name="' + n.attrs.name.replace(/"/g, '') + '"]' };
  return null;
};

/**
 * SCEN-007: derive scenarios from what a visit actually found on the page:
 * forms, disclosure controls, selects and same-origin links to other affected
 * routes. Only visible, enabled elements with a stable locator are used.
 */
export function deriveFromPage(input: { base: Scenario; dom: DomSnapshot; config: RepoConfig; affectedPaths: string[]; perRoute?: { forms: number; controls: number; links: number } }): Scenario[] {
  const { base, dom, config } = input;
  const limit = input.perRoute ?? { forms: 2, controls: 4, links: 3 };
  const nodes = dom.nodes;
  const children = new Map<number, DomNode[]>();
  for (const n of nodes) if (n.parent !== null) children.set(n.parent, [...(children.get(n.parent) ?? []), n]);
  const descendants = (id: number): DomNode[] => (children.get(id) ?? []).flatMap((c) => [c, ...descendants(c.id)]);
  const usable = (n: DomNode) => n.visible && n.attrs.disabled === undefined;
  const out: Scenario[] = [];
  const visit: ScenarioStep = { action: 'navigate', path: base.route };
  const mk = (kind: string, extra: string, name: string, source: ScenarioSource, steps: ScenarioStep[]) =>
    out.push(
      make({
        kind,
        extra,
        name,
        route: base.route,
        viewport: base.viewport,
        authProfile: base.authProfile,
        sources: [source],
        impact: base.impact,
        requires: base.requires,
        steps: [visit, ...steps],
        bonus: -10,
      }),
    );

  // Forms: fill every field with a harmless sample value, then submit.
  let forms = 0;
  for (const form of nodes.filter((n) => n.tag === 'form' && n.visible)) {
    if (forms >= limit.forms) break;
    const inside = descendants(form.id).filter(usable);
    // A sign-in form needs a real test identity (an authentication profile); made-up credentials only produce noise.
    if (inside.some((n) => n.tag === 'input' && n.attrs.type === 'password')) continue;
    const steps: ScenarioStep[] = [];
    for (const f of inside) {
      const target = stableTarget(f);
      if (!target) continue;
      if (f.tag === 'textarea') steps.push({ action: 'type', target, text: 'Test message', clear: true });
      else if (f.tag === 'select') continue;
      else if (f.tag === 'input') {
        const type = f.attrs.type ?? 'text';
        if (type === 'checkbox' || type === 'radio') continue;
        if (type in SAMPLE) steps.push({ action: 'type', target, text: SAMPLE[type]!, clear: true });
      }
    }
    const submit = inside.find((n) => (n.tag === 'button' && (n.attrs.type ?? 'submit') === 'submit') || (n.tag === 'input' && n.attrs.type === 'submit'));
    const submitTarget = submit && stableTarget(submit);
    if (!steps.length || !submitTarget) continue;
    forms++;
    const label = form.name || submit!.name || 'form ' + forms;
    mk('form', label, 'Fill and submit: ' + label, 'discovered_form', [...steps, { action: 'checkpoint', name: 'filled' }, { action: 'submit', target: submitTarget }]);
  }

  // Disclosure controls: buttons that open something.
  let controls = 0;
  const inForm = new Set(nodes.filter((n) => n.tag === 'form').flatMap((f) => descendants(f.id).map((d) => d.id)));
  for (const b of nodes.filter((n) => usable(n) && (n.tag === 'button' || n.role === 'button') && !inForm.has(n.id))) {
    if (controls >= limit.controls) break;
    const opens =
      b.attrs['aria-haspopup'] !== undefined ||
      b.attrs['aria-expanded'] !== undefined ||
      b.attrs['aria-controls'] !== undefined ||
      /\b(open|show|menu|filter|filters|more|details|expand)\b/i.test(b.name ?? '');
    const target = stableTarget(b);
    if (!opens || !target || !b.name) continue;
    controls++;
    mk('control', b.name, 'Activate: ' + b.name, 'discovered_control', [
      { action: 'click', target },
      { action: 'checkpoint', name: 'activated' },
    ]);
  }
  for (const s of nodes.filter((n) => usable(n) && n.tag === 'select' && !inForm.has(n.id))) {
    if (controls >= limit.controls) break;
    const target = stableTarget(s);
    const options = (children.get(s.id) ?? []).filter((o) => o.tag === 'option');
    const second = options[1];
    if (!target || !second) continue;
    controls++;
    mk('select', s.name ?? 'select', 'Choose "' + (second.text || second.attrs.value) + '" in ' + (s.name ?? 'select'), 'discovered_control', [
      { action: 'select', target, value: second.attrs.value ?? second.text },
      { action: 'checkpoint', name: 'selected' },
    ]);
  }

  // Navigation: links from this page to other affected routes.
  let links = 0;
  const seen = new Set<string>();
  for (const a of nodes.filter((n) => usable(n) && n.tag === 'a' && n.attrs.href)) {
    if (links >= limit.links) break;
    const href = a.attrs.href!.split('#')[0]!.split('?')[0]!;
    if (!href.startsWith('/') || href === base.route || seen.has(href) || !input.affectedPaths.includes(href) || !a.name) continue;
    seen.add(href);
    links++;
    mk('nav', href, 'Navigate to ' + href + ' via "' + a.name + '"', 'discovered_navigation', [
      { action: 'click', target: { role: 'link', name: a.name, exact: true } },
      { action: 'assert', expect: { kind: 'url', matches: '^' + href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/?$' } },
    ]);
  }

  const names = (t: Target): string | null => {
    if ('testId' in t) return nodes.find((n) => n.attrs['data-testid'] === t.testId)?.name ?? null;
    if ('css' in t && t.css.startsWith('#')) return nodes.find((n) => '#' + n.attrs.id === t.css)?.name ?? null;
    return null;
  };
  return out.map((s) => applyDenylist(s, config.analysis.destructiveDenylist, names));
}
