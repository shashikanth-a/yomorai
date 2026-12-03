/**
 * Deterministic impact analysis (INTENT-002, INTENT-006): which components and
 * routes a set of changed files can affect, the request targets involved and
 * the links that lead to the affected routes.
 *
 * A route is affected only when there is a concrete reason: a chain of imports
 * from the module that renders it (or from a layout/shell rendered around it)
 * to a changed file, ownership of the changed file, or use of a changed design
 * token. Routes are never marked merely because they exist.
 */
import type { AffectedRoute, ChangedFile, IntentRecord } from '@yomorai/schemas';
import { cssPatchChanges } from './css.ts';
import type { DiscoveredRoute } from './routes.ts';
import { bestRouteFor, matchRoutePath } from './routes.ts';
import type { ImportGraph } from './source-graph.ts';
import { isAppModule, isStylePath, normalizePath } from './source-graph.ts';

export type AffectedComponent = IntentRecord['affectedComponents'][number];
export type DataDependency = Exclude<IntentRecord['dataDependencies'], 'undiscoverable'>[number];
export type NavigationLink = IntentRecord['navigation'][number];

export interface ImpactInput {
  /** Kept for symmetry with the other entry points; the graph already holds the sources. */
  files: Record<string, string>;
  changed: ChangedFile[];
  routes: DiscoveredRoute[];
  graph: ImportGraph;
}

export interface ImpactAnalysis {
  affectedComponents: AffectedComponent[];
  affectedRoutes: AffectedRoute[];
  /**
   * Request targets of the changed modules and of the functions they import.
   * The literal `'undiscoverable'` is returned for the whole field only when a
   * changed module clearly performs requests and not a single target could be
   * resolved; otherwise the resolved targets are listed and the modules with
   * unresolved targets are named in `unresolvedDataModules`.
   */
  dataDependencies: DataDependency[] | 'undiscoverable';
  navigation: NavigationLink[];
  /** Custom properties whose definitions changed (including ones derived from them). */
  changedTokens: string[];
  /** Modules that perform requests whose target is built at run time. */
  unresolvedDataModules: string[];
  /** Number of changed files that belong to the application (not docs, tests, config). */
  appFilesChanged: number;
  /**
   * SCEN-011: routes with a changed file in their transitive import graph; `allRoutes` says why every route
   * counts as changed (a global, configuration or unplaceable change), or is null.
   */
  changeScope?: { allRoutes: string | null; routes: string[]; global?: boolean };
}

/** Shared application state (stores, contexts): conservatively, a change there changes every route. */
const STATE_STORE = /(^|\/)(stores?|state|redux|contexts?)(\/|\.)/i;
/** Files that never reach the running application: documentation, licences, tests and stories. */
export function isInertFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (/\.(md|mdx|markdown|txt|rst|adoc)$/i.test(base) || /^(LICENSE|LICENCE|NOTICE|AUTHORS|CODEOWNERS|CHANGELOG)(\.|$)/i.test(base)) return true;
  if (/\.(test|spec|stories|story|bench|e2e)\.[a-z]+$/.test(base)) return true;
  const dirs = '/' + path.slice(0, path.lastIndexOf('/') + 1);
  return ['/docs/', '/__tests__/', '/__mocks__/', '/e2e/', '/cypress/', '/test/', '/tests/', '/.storybook/'].some((d) => dirs.includes(d));
}

const GLOBAL_STYLESHEET = 'global stylesheet';
const AROUND_ROUTE = 'rendered around the route';

export function analyzeImpact(input: ImpactInput): ImpactAnalysis {
  const { changed, routes, graph } = input;
  const tables = new Set<string>();
  const owners = new Set<string>();
  for (const route of routes) {
    if (route.definedIn !== undefined) tables.add(route.definedIn);
    if (route.file !== null) owners.add(route.file);
    for (const file of route.via ?? []) owners.add(file);
  }

  const components = new Map<string, AffectedComponent>();
  const affected = new Map<string, AffectedRoute>();
  const mark = (route: DiscoveredRoute, impact: 'direct' | 'speculative', justification: string[]): void => {
    const current = affected.get(route.path);
    const better = !current || (current.impact === 'speculative' && impact === 'direct') || (current.impact === impact && justification.length < current.justification.length);
    if (better) affected.set(route.path, { path: route.path, impact, justification, source: route.source });
  };

  /** Reverse breadth-first search over runtime imports; `parent` points back towards `start`. */
  const reverseCache = new Map<string, Map<string, string | null>>();
  const reverse = (start: string, stopAtOwners: boolean): Map<string, string | null> => {
    const key = (stopAtOwners ? '1' : '0') + start;
    const cached = reverseCache.get(key);
    if (cached) return cached;
    const parent = new Map<string, string | null>([[start, null]]);
    const queue = [start];
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      // Everything a route table imports would otherwise reach the application shell through it.
      if (tables.has(cur)) continue;
      if (stopAtOwners && cur !== start && owners.has(cur)) continue;
      for (const importer of graph.importersOf(cur)) {
        if (parent.has(importer) || !isAppModule(importer)) continue;
        parent.set(importer, cur);
        queue.push(importer);
      }
    }
    reverseCache.set(key, parent);
    return parent;
  };
  const chainFrom = (parent: Map<string, string | null>, node: string): string[] => {
    const chain: string[] = [];
    for (let cur: string | null | undefined = node; cur != null; cur = parent.get(cur)) chain.push(cur);
    return chain;
  };

  const propagate = (start: string, impact: 'direct' | 'speculative', notes: string[], change?: ChangedFile): void => {
    const css = isStylePath(start);
    const around = css ? GLOBAL_STYLESHEET : AROUND_ROUTE;
    const parent = reverse(start, false);
    // A route table imports every page, so being reached through one proves nothing about a route.
    const reached = (file: string): boolean => parent.has(file) && (file === start || !tables.has(file));
    for (const route of routes) {
      if (route.file !== null && reached(route.file)) {
        mark(route, impact, [...notes, ...chainFrom(parent, route.file)]);
        continue;
      }
      let best: string[] | null = null;
      for (const file of route.via ?? []) {
        if (!reached(file)) continue;
        const chain = chainFrom(parent, file);
        if (best === null || chain.length < best.length) best = chain;
      }
      if (best !== null) mark(route, impact, [...notes, around, ...best]);
    }
    if (tables.has(start)) {
      const own = routes.filter((r) => r.definedIn === start);
      let hit = own;
      if (change?.patch !== undefined) {
        const lines = change.patch.split('\n').filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'));
        const named = own.filter((r) => {
          const last = r.path.slice(r.path.lastIndexOf('/') + 1);
          const forms = [r.path, r.path.slice(1), last].filter((f) => f !== '');
          return lines.some((l) => forms.some((f) => l.includes(`'${f}'`) || l.includes(`"${f}"`) || l.includes('`' + f + '`')));
        });
        if (named.length > 0) hit = named;
      }
      for (const route of hit) mark(route, impact, [...notes, 'route table changed', start]);
      return;
    }
    if (owners.has(start)) return;
    // Imported by a route table module but by none of its routes: part of the shell it renders.
    const shell = reverse(start, true);
    for (const table of tables) {
      if (!shell.has(table)) continue;
      const chain = chainFrom(shell, table);
      for (const route of routes) if (route.definedIn === table) mark(route, impact, [...notes, around, ...chain]);
    }
  };

  const addDependency = (file: string, impact: 'direct' | 'speculative'): void => {
    const current = components.get(file);
    if (current && (current.changeKind !== 'dependency' || current.impact === 'direct')) return;
    components.set(file, { file, name: graph.facts(file)?.componentName ?? null, impact, changeKind: 'dependency' });
  };

  let appFilesChanged = 0;
  const changedTokens = new Set<string>();
  const changedScripts: string[] = [];
  for (const change of changed) {
    const path = normalizePath(change.path);
    if (!isAppModule(path)) continue;
    if (!graph.has(path)) {
      if (change.status === 'removed') {
        appFilesChanged++;
        components.set(path, { file: path, name: null, impact: 'direct', changeKind: 'removed' });
      }
      continue;
    }
    appFilesChanged++;
    const facts = graph.facts(path);
    components.set(path, { file: path, name: facts?.componentName ?? null, impact: 'direct', changeKind: change.status });
    let wholeFile = true;
    if (isStylePath(path)) {
      if (change.patch !== undefined && change.status === 'modified') {
        const diff = cssPatchChanges(change.patch);
        for (const token of diff.tokens) changedTokens.add(token);
        wholeFile = diff.other;
      } else {
        // Without a patch the old values are unknown: every token the file defines may have changed.
        for (const token of graph.tokensDefinedIn(path)) changedTokens.add(token);
      }
    } else if (facts?.kind === 'script') changedScripts.push(path);
    if (wholeFile) propagate(path, 'direct', [], change);
  }

  const allTokens = graph.expandTokens([...changedTokens]);
  for (const token of allTokens) {
    const note = `token ${token}`;
    for (const usage of graph.tokenUsages(token)) {
      if (!isAppModule(usage.file)) continue;
      if (usage.kind === 'source') {
        addDependency(usage.file, 'direct');
        propagate(usage.file, 'direct', [note]);
        continue;
      }
      if (usage.global) {
        for (const route of routes) mark(route, 'direct', [note, GLOBAL_STYLESHEET, usage.file]);
        continue;
      }
      let attributed = false;
      for (const cls of usage.classes) {
        for (const ref of graph.filesReferencingClass(cls)) {
          if (!isAppModule(ref.file)) continue;
          attributed = true;
          const impact = ref.exact ? 'direct' : 'speculative';
          addDependency(ref.file, impact);
          propagate(ref.file, impact, [`${note} styles .${cls} in ${usage.file}`]);
        }
      }
      // No module names the class (CSS modules, generated names): fall back to who loads the stylesheet.
      if (!attributed) propagate(usage.file, 'direct', [note]);
    }
  }

  // ---- data dependencies ------------------------------------------------------------------
  const deps = new Map<string, DataDependency>();
  const unresolvedModules = new Set<string>();
  const addDep = (endpoint: string, usedBy: string, impact: 'direct' | 'speculative'): void => {
    const key = endpoint + '\u0000' + usedBy;
    const current = deps.get(key);
    if (!current || (current.impact === 'speculative' && impact === 'direct')) deps.set(key, { endpoint, usedBy, impact });
  };
  const joinUrl = (prefix: string, url: string): string => (prefix === '' ? url : prefix.endsWith('/') && url.startsWith('/') ? prefix + url.slice(1) : prefix + url);
  /** Resolved request targets of a module, each with the top-level function issuing it. */
  const endpointsOf = (file: string): { url: string; fn: string | null }[] => {
    const facts = graph.facts(file);
    if (!facts) return [];
    const out = [...facts.requests.endpoints];
    for (const call of facts.requests.urlCalls) {
      let wrapper = facts.requests.wrappers.get(call.callee);
      if (!wrapper) {
        const binding = facts.bindings.get(call.callee);
        const target = binding ? graph.resolveBinding(file, call.callee) : null;
        if (binding && target !== null && target !== file) {
          wrapper = graph.facts(target)?.requests.wrappers.get(binding.imported === 'default' ? call.callee : binding.imported);
        }
      }
      if (wrapper && wrapper.index === call.index) out.push({ url: joinUrl(wrapper.prefix, call.url), fn: call.fn });
    }
    return out;
  };
  for (const file of changedScripts) {
    const facts = graph.facts(file)!;
    for (const endpoint of endpointsOf(file)) addDep(endpoint.url, file, 'direct');
    if (facts.requests.unresolved.length > 0) unresolvedModules.add(file);
    for (const [local, binding] of facts.bindings) {
      if (binding.typeOnly) continue;
      const target = graph.resolveBinding(file, local);
      if (target === null || target === file || !isAppModule(target)) continue;
      const targetFacts = graph.facts(target);
      if (!targetFacts || targetFacts.kind !== 'script') continue;
      const endpoints = endpointsOf(target);
      if (binding.imported === '*') {
        for (const endpoint of endpoints) addDep(endpoint.url, file, 'speculative');
        if (targetFacts.requests.unresolved.length > 0) unresolvedModules.add(target);
        continue;
      }
      const exported = binding.imported === 'default' ? 'default' : binding.imported;
      const fn = targetFacts.localExports.get(exported) ?? binding.imported;
      for (const endpoint of endpoints) if (endpoint.fn === fn) addDep(endpoint.url, file, 'direct');
      if (targetFacts.requests.unresolved.some((u) => u.fn === fn)) unresolvedModules.add(target);
    }
  }
  const dataDependencies = [...deps.values()].sort((a, b) => (a.endpoint !== b.endpoint ? (a.endpoint < b.endpoint ? -1 : 1) : a.usedBy < b.usedBy ? -1 : a.usedBy > b.usedBy ? 1 : 0));

  // ---- navigation -------------------------------------------------------------------------
  const navigation = new Map<string, NavigationLink>();
  if (affected.size > 0) {
    const pathsByFile = new Map<string, string[]>();
    for (const route of routes) {
      if (route.file !== null) pathsByFile.set(route.file, [...(pathsByFile.get(route.file) ?? []), route.path]);
    }
    for (const file of graph.files) {
      const targets = graph.facts(file)?.navTargets;
      if (!targets || targets.length === 0 || !isAppModule(file)) continue;
      for (const target of new Set(targets)) {
        const route = bestRouteFor(routes, target);
        if (!route || !affected.has(route.path)) continue;
        for (const from of pathsByFile.get(file) ?? [file]) {
          if (from !== route.path) navigation.set(from + '\u0000' + route.path, { from, to: route.path });
        }
      }
    }
  }

  // ---- change scope (SCEN-011) ------------------------------------------------------------
  // Conservative: a route counts as changed when a changed file is anywhere in its transitive import graph
  // (its own module, or a layout rendered for it); anything global or that the mapping cannot place
  // changes every route. Only routes no changed file can reach are left out.
  const scopeRoutes = new Set<string>();
  let allRoutes: string | null = null;
  // CLASS-019: a file the graph cannot place or trace may reach any element, exactly as a global one may: it is
  // never evidence that an element's difference comes from somewhere else (production drift). So every reason
  // to change every route also makes the change global.
  // SCEN-015: whether every reason is a stylesheet or design tokens, which change how pages look but not what their
  // links and controls do; any code, configuration or unplaceable module may change both.
  let codeCause = false;
  const everywhere = (reason: string, style = false) => {
    allRoutes ??= reason;
    if (!style) codeCause = true;
  };
  for (const change of changed) {
    const path = normalizePath(change.path);
    if (!isAppModule(path) && !isStylePath(path)) {
      if (!isInertFile(path)) everywhere('the pull request changes ' + path + ', a file outside the application modules (configuration, manifest, build or other) that may affect every route');
      continue;
    }
    if (!graph.has(path)) {
      everywhere('the pull request changes ' + path + ', which the import graph cannot place', isStylePath(path));
      continue;
    }
    if (tables.has(path)) {
      everywhere('the pull request changes the route table ' + path);
      continue;
    }
    if (STATE_STORE.test(path)) {
      everywhere('the pull request changes ' + path + ', which looks like shared application state');
      continue;
    }
    if (isStylePath(path) && change.patch !== undefined && cssPatchChanges(change.patch).tokens.length > 0) {
      everywhere('the pull request changes design tokens in ' + path, true);
      continue;
    }
    const parent = reverse(path, false);
    const reachedHere = routes.filter((r) => (r.file !== null && parent.has(r.file) && (r.file === path || !tables.has(r.file))) || (r.via ?? []).some((f) => parent.has(f)));
    // Imported by a route table outside every route's own modules: part of the shell around every route.
    const shell = !owners.has(path) && [...tables].some((t) => reverse(path, true).has(t));
    if (shell) everywhere('the pull request changes ' + path + ', part of the application shell rendered around every route', isStylePath(path));
    else if (reachedHere.length === 0) everywhere('the pull request changes ' + path + ', which no route can be traced to', isStylePath(path));
    else if (routes.length > 1 && reachedHere.length === routes.length && isStylePath(path)) everywhere('the pull request changes the global stylesheet ' + path, true);
    else for (const r of reachedHere) scopeRoutes.add(r.path);
  }

  const byKey =
    <T>(key: (v: T) => string) =>
    (a: T, b: T): number =>
      key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  return {
    changeScope: { allRoutes, routes: [...scopeRoutes].sort(), global: allRoutes !== null, ...(allRoutes !== null ? { styleOnly: !codeCause } : {}) },
    affectedComponents: [...components.values()].sort(byKey((c) => c.file)),
    affectedRoutes: [...affected.values()].sort(byKey((r) => r.path)),
    dataDependencies: dataDependencies.length === 0 && unresolvedModules.size > 0 ? 'undiscoverable' : dataDependencies,
    navigation: [...navigation.values()].sort(byKey((l) => l.from + '\u0000' + l.to)),
    changedTokens: allTokens,
    unresolvedDataModules: [...unresolvedModules].sort(),
    appFilesChanged,
  };
}

/**
 * SCEN-011: why a route's own source does not count as changed, or null when it does. Derived from the
 * recorded impact (`sourceChanged` and the kept justification).
 */
export function routeNotChangedReason(path: string, scope: { allRoutes: string | null; routes: string[] } | undefined): string | null {
  // Without a recorded scope (an older record) nothing is known to be unchanged.
  if (!scope || scope.allRoutes) return null;
  if (scope.routes.some((r) => r === path || ((r.includes(':') || r.includes('*')) && matchRoutePath(r, path) >= 0))) return null;
  return "no file the pull request changes is in this route's import graph";
}
