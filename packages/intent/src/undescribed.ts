/**
 * Changes the pull request makes that its title, description and labels do not mention (INTENT-010).
 *
 * Deterministic: a changed file is described when the author's own text names it (its path, a word of its file name, of
 * the component it defines, of a class or id its changed style rules select, or of a package.json script it
 * changes), names a route it reaches, or, for a stylesheet, when a component changed with it is described (the
 * diff's expected visual change follows the described change). Every other changed file that can reach the
 * running site, the build or its configuration is undescribed. Documentation and tests are never listed. A model
 * neither adds nor removes an entry: its items are not author text.
 */
import type { ChangedFile, PullRequestInfo, UndescribedChange } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import { isInertFile } from './impact.ts';
import { isAppModule, isStylePath, normalizePath } from './source-graph.ts';

export type UndescribedArea = UndescribedChange['area'];

/** Whether `text` (lower case) mentions `route`: the route itself, or its last literal segment as a word. */
export const mentions = (text: string, route: string): boolean => {
  if (route.length > 1 && text.includes(route.toLowerCase())) return true;
  const words = route.split('/').filter((s) => s !== '' && !s.startsWith(':') && s !== '*');
  const last = words[words.length - 1];
  return last !== undefined && last.length > 2 && new RegExp(`\\b${last.replace(/[^\w-]/g, '').toLowerCase()}\\b`).test(text);
};

/** Words of a file, component or class name too common to show the author meant this file. */
const GENERIC = new Set(
  (
    'index main app src lib libs util utils helper helpers common shared global globals style styles css scss page pages ' +
    'component components layout layouts root base theme types type config configs json package module modules file files ' +
    'test tests spec new old tmp misc core view views script scripts default the and for with lock'
  ).split(' '),
);

/** Lower-case words of an identifier or path segment: split on non-alphanumerics and camelCase. */
export function fileNameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w));
}

/** A crude stem, so "scrolling" names "scroll" and "notes" names "note"; never shorter than 3 letters. */
function stem(word: string): string {
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) return word.slice(0, -suffix.length);
  }
  return word;
}

const LOCKFILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'npm-shrinkwrap.json']);
const TOOLING_DIRS = new Set(['tools', 'tooling', 'scripts', 'bin', 'build', '.github', '.husky', '.changeset', '.vscode']);
const DEPENDENCY_BLOCKS = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'pnpm']);
const TOOLING_FILE =
  /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|Dockerfile|Makefile|\.eslintrc[^/]*|eslint\.config\.[a-z]+|\.prettierrc[^/]*|\.oxlintrc[^/]*|biome\.jsonc?|\.npmrc|\.nvmrc|\.node-version|\.editorconfig|turbo\.json|nx\.json|[^/]+\.config\.[cm]?[jt]s)$/;

/** What a package.json patch changes: script names, dependency names, and whether anything else changed. */
export interface PackageJsonChange {
  scripts: string[];
  dependencies: string[];
  other: string[];
  /** Changed script lines, to find the files they run. */
  scriptLines: string[];
}

/**
 * Reads the changed keys of a package.json patch by the block they are in (`"scripts": {` in the hunk's
 * context). A key outside any block that reads like a command (`&&`, `node `) counts as a script.
 */
export function packageJsonChange(patch: string): PackageJsonChange {
  const out: PackageJsonChange = { scripts: [], dependencies: [], other: [], scriptLines: [] };
  let block: string | null = null;
  const add = (list: string[], key: string) => {
    if (!list.includes(key)) list.push(key);
  };
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      block = /"([\w-]+)"\s*:\s*\{\s*$/.exec(raw)?.[1] ?? null;
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const mark = raw[0];
    const line = raw.slice(1);
    const opens = /^\s*"([\w-]+)"\s*:\s*\{\s*$/.exec(line);
    if (opens) {
      block = opens[1]!;
      if (mark === '+' || mark === '-') add(out.other, opens[1]!);
      continue;
    }
    if (/^\s*\},?\s*$/.test(line)) {
      if (mark !== '+' && mark !== '-') block = null;
      continue;
    }
    if (mark !== '+' && mark !== '-') continue;
    const key = /^\s*"([^"]+)"\s*:\s*(.*)$/.exec(line);
    if (!key) continue;
    const [, name, value = ''] = key;
    if (block === 'scripts' || (block === null && /&&|\bnode\s|\bnpx\s|\bpnpm\s|\bvite\b|\btsc\b/.test(value))) {
      add(out.scripts, name!);
      out.scriptLines.push(value);
    } else if (block !== null && DEPENDENCY_BLOCKS.has(block)) add(out.dependencies, name!);
    else add(out.other, block ?? name!);
  }
  return out;
}

/** Class and id names selected by the changed lines of a stylesheet patch. */
function changedSelectorNames(patch: string): string[] {
  const names: string[] = [];
  for (const raw of patch.split('\n')) {
    if (!(raw.startsWith('+') || raw.startsWith('-')) || raw.startsWith('+++') || raw.startsWith('---')) continue;
    const selector = raw.slice(1).split('{')[0] ?? '';
    for (const m of selector.matchAll(/[.#]([A-Za-z_][\w-]*)/g)) names.push(m[1]!);
  }
  return names;
}

interface ChangedEntry {
  change: ChangedFile;
  path: string;
  area: UndescribedArea;
  pkg: PackageJsonChange | null;
}

/** The area a changed file belongs to, or null when it never reaches the site, its build or its configuration. */
export function areaOf(path: string, pkg: PackageJsonChange | null): UndescribedArea | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (isInertFile(path)) return null;
  if (LOCKFILES.has(base)) return 'dependencies';
  if (base === 'package.json') {
    if (!pkg) return 'configuration';
    if (pkg.scripts.length > 0) return 'tooling';
    if (pkg.dependencies.length > 0 && pkg.other.length === 0) return 'dependencies';
    return 'configuration';
  }
  const top = path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
  if (TOOLING_DIRS.has(top) || TOOLING_FILE.test(path)) return 'tooling';
  if (isStylePath(path)) return 'styles';
  if (isAppModule(path)) return 'application';
  // Pages and the files the site serves as they are.
  if (/\.html?$/i.test(base) || ['public', 'static', 'assets'].includes(top) || path.includes('/assets/')) return 'application';
  return 'configuration';
}

const AREA_LABEL: Record<UndescribedArea, string> = {
  application: 'Application code',
  styles: 'Styles',
  tooling: 'Build tooling',
  dependencies: 'Dependencies',
  configuration: 'Configuration',
};

const listWords = (parts: string[]): string => (parts.length <= 1 ? (parts[0] ?? '') : parts.length === 2 ? `${parts[0]} and ${parts[1]}` : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`);

/** What happened to one file, as a clause: "tools/build-id.mjs is added", "the build script in package.json changes". */
function clause(e: ChangedEntry): string {
  if (e.pkg && e.pkg.scripts.length > 0 && e.area === 'tooling') {
    const names = e.pkg.scripts.slice(0, 4);
    return `the ${listWords(names)} script${names.length === 1 ? '' : 's'} in ${e.path} change${names.length === 1 ? 's' : ''}`;
  }
  if (e.pkg && e.area === 'dependencies' && e.pkg.dependencies.length > 0) {
    const names = e.pkg.dependencies.slice(0, 4);
    return `${listWords(names)}${e.pkg.dependencies.length > names.length ? ' and others' : ''} change in ${e.path}`;
  }
  switch (e.change.status) {
    case 'added':
      return `${e.path} is added`;
    case 'removed':
      return `${e.path} is removed`;
    case 'renamed':
      return e.change.previousPath ? `${e.change.previousPath} is renamed to ${e.path}` : `${e.path} is renamed`;
    default:
      return `${e.path} changes`;
  }
}

/** The same, as a noun phrase for a question: "the change to the build script in package.json", "the new file tools/build-id.mjs". */
function nounPhrase(e: ChangedEntry): string {
  if (e.pkg && e.pkg.scripts.length > 0 && e.area === 'tooling') {
    const names = e.pkg.scripts.slice(0, 4);
    return `the change to the ${listWords(names)} script${names.length === 1 ? '' : 's'} in ${e.path}`;
  }
  switch (e.change.status) {
    case 'added':
      return `the new file ${e.path}`;
    case 'removed':
      return `the removal of ${e.path}`;
    default:
      return `the change to ${e.path}`;
  }
}

export interface UndescribedResult {
  changes: UndescribedChange[];
  /** INTENT-011: one question per area the author can answer ("Is ... meant to be part of this pull request?"). */
  questions: string[];
}

/** INTENT-010: changed files the author's text does not cover, grouped by area, with a question for the author. */
export function undescribedChanges(pr: PullRequestInfo, impact: ImpactAnalysis): UndescribedResult {
  const authorText = `${pr.title}\n${pr.body}\n${pr.labels.join('\n')}`;
  const lower = authorText.toLowerCase();
  const authorStems = new Set(
    authorText
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3)
      .map(stem),
  );
  const named = (words: string[]): boolean => words.some((w) => authorStems.has(stem(w)));
  const componentOf = new Map(impact.affectedComponents.filter((c) => c.changeKind !== 'dependency').map((c) => [normalizePath(c.file), c.name]));
  const routesOf = (path: string): string[] => impact.affectedRoutes.filter((r) => r.justification.includes(path)).map((r) => r.path);

  const entries: ChangedEntry[] = [];
  for (const change of pr.files) {
    const path = normalizePath(change.path);
    const base = path.slice(path.lastIndexOf('/') + 1);
    const pkg = base === 'package.json' && change.patch !== undefined ? packageJsonChange(change.patch) : null;
    const area = areaOf(path, pkg);
    if (area !== null) entries.push({ change, path, area, pkg });
  }
  // A file a changed package.json script runs is part of that tooling change, wherever it lives.
  const scriptText = entries.flatMap((e) => e.pkg?.scriptLines ?? []).join('\n');
  for (const e of entries) if (e.area !== 'tooling' && !e.pkg && scriptText.includes(e.path)) e.area = 'tooling';

  const ownWords = (e: ChangedEntry): string[] => {
    const base = e.path.slice(e.path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
    const words = [...fileNameWords(base)];
    const component = componentOf.get(e.path);
    if (component) words.push(...fileNameWords(component));
    if (e.area === 'styles' && e.change.patch !== undefined) for (const n of changedSelectorNames(e.change.patch)) words.push(...fileNameWords(n));
    if (e.pkg) for (const s of [...e.pkg.scripts, ...e.pkg.dependencies]) words.push(...fileNameWords(s));
    return words;
  };
  // A path the author writes out names the file, however generic its words ("src/styles/base.css").
  const namesPath = (path: string): boolean => new RegExp(`(?<![\\w/.-])${path.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-]|\\.\\w)`).test(lower);
  const describedByText = (e: ChangedEntry): boolean => namesPath(e.path) || named(ownWords(e)) || routesOf(e.path).some((r) => mentions(lower, r));
  const described = new Set(entries.filter(describedByText).map((e) => e.path));
  // The diff's expected visual change of a stylesheet (or of design tokens) follows the components changed with
  // it: when one of them is described, so is the stylesheet.
  const describedComponents = entries.some((e) => e.area === 'application' && described.has(e.path) && componentOf.get(e.path));
  const describedDependents = impact.affectedComponents.some((c) => c.changeKind === 'dependency' && c.name !== null && named(fileNameWords(c.name)));
  if (describedComponents || describedDependents) for (const e of entries) if (e.area === 'styles') described.add(e.path);

  const order: UndescribedArea[] = ['application', 'styles', 'tooling', 'dependencies', 'configuration'];
  const changes: UndescribedChange[] = [];
  const questions: string[] = [];
  for (const area of order) {
    const open = entries.filter((e) => e.area === area && !described.has(e.path));
    if (open.length === 0) continue;
    const shown = open.slice(0, 6);
    const more = open.length - shown.length;
    const clauses = shown.map(clause);
    if (more > 0) clauses.push(`${more} more file${more === 1 ? '' : 's'} change`);
    changes.push({ area, summary: `${AREA_LABEL[area]}: ${listWords(clauses)}.`, files: open.map((e) => e.path) });
    const phrases = shown.slice(0, 3).map(nounPhrase);
    if (open.length > 3) phrases.push(`${open.length - 3} other change${open.length - 3 === 1 ? '' : 's'}`);
    questions.push(`${phrases.length === 1 ? 'Is' : 'Are'} ${listWords(phrases)} meant to be part of this pull request?`);
  }
  return { changes, questions };
}
