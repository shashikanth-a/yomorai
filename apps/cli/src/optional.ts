import type { PerformanceProvider } from '@yomorai/core';
import type { EngineDeps } from '@yomorai/engine';
import type { LocalEngine } from '@yomorai/adapters-node';
import type { ReviewReport, TestCandidate } from '@yomorai/schemas';

/**
 * Parts of the product that live in other packages and may not be installed
 * or built in every checkout. Each loader returns null when the part is
 * absent, and the caller says so instead of substituting something else.
 */

type Fn = (...args: never[]) => unknown;

/**
 * The import failed because the module itself does not exist. Node names the missing module first
 * ("Cannot find module '/path/perf.js' imported from ..."); a module that exists but whose own dependency is
 * missing names that dependency instead ("Cannot find package 'lighthouse' imported from /path/perf.js").
 */
const missing = (error: unknown, specifier: string): boolean => {
  const code = (error as { code?: string } | null)?.code;
  const text = error instanceof Error ? error.message : String(error);
  const path = decodeURIComponent(new URL(specifier).pathname);
  return (code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module/.test(text)) && new RegExp(`^Cannot find module ['"]${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(text);
};

/**
 * Imports the first of `candidates` that exists. List the npm bundle's sibling first: from an installed package,
 * a clone-relative path points into the user's own project. A candidate that exists but fails to load is an error, reported with its cause.
 */
export async function loadFirst(candidates: string[]): Promise<{ mod: Record<string, unknown> } | { mod: null; error: string | null }> {
  for (const relative of candidates) {
    const specifier = sibling(relative);
    try {
      return { mod: (await import(/* @vite-ignore */ specifier)) as Record<string, unknown> };
    } catch (error) {
      if (!missing(error, specifier)) return { mod: null, error: (error instanceof Error ? error.message : String(error)).split('\n')[0]! };
    }
  }
  return { mod: null, error: null };
}

const fn = <T extends Fn>(mod: Record<string, unknown> | null, name: string): T | null => (mod && typeof mod[name] === 'function' ? (mod[name] as T) : null);
const sibling = (relative: string): string => new URL(relative, import.meta.url).href;

export interface Reporting {
  renderText: ((report: ReviewReport) => string) | null;
  renderJson: ((report: ReviewReport) => unknown) | null;
  renderHtml: ((report: ReviewReport) => string | Promise<string>) | null;
  /** CLI-004, CLI-007: the exit code the printed report states. */
  exitCodeFor: ((report: ReviewReport) => { code: number }) | null;
}

export async function loadReporting(): Promise<Reporting> {
  const mod = (await import('@yomorai/reporting')) as Record<string, unknown>;
  return { renderText: fn(mod, 'renderText'), renderJson: fn(mod, 'renderJson'), renderHtml: fn(mod, 'renderHtml'), exitCodeFor: fn(mod, 'exitCodeFor') };
}

/** The Lighthouse runner, when the performance application is present and its dependencies load. */
export async function loadLighthouse(): Promise<{ provider: PerformanceProvider | null; detail: string }> {
  // From the npm package: perf.js beside the bundle (scripts/build-npm.ts). From a clone: the application's source.
  const found = await loadFirst(['./perf.js', '../../perf-runner/src/lighthouse.ts']);
  const make = fn<(options?: Record<string, unknown>) => PerformanceProvider>(found.mod, 'lighthousePerformanceProvider');
  if (!make)
    return { provider: null, detail: found.mod === null && found.error ? 'the Lighthouse runner could not be loaded: ' + found.error : 'the Lighthouse runner is not part of this installation' };
  try {
    const provider = make();
    return { provider, detail: 'provider ' + provider.name };
  } catch (error) {
    return { provider: null, detail: 'the Lighthouse runner could not be created: ' + (error instanceof Error ? error.message : String(error)) };
  }
}

export interface TestGen {
  createTestGenerator: ((options: Record<string, unknown>) => EngineDeps['generateTests']) | null;
  exportCandidates: ((input: { candidates: TestCandidate[]; mode: 'files' | 'patch'; directory: string; actor?: string }) => unknown) | null;
}

export async function loadTestGen(): Promise<TestGen> {
  const mod = (await import('@yomorai/testgen')) as Record<string, unknown>;
  return { createTestGenerator: fn(mod, 'createTestGenerator'), exportCandidates: fn(mod, 'exportCandidates') };
}

export interface LocalServer {
  url: string;
  token: string;
  close(): Promise<void>;
}
export type StartLocalServer = (options: { engine: LocalEngine; port?: number; host?: string; token?: string; staticDir?: string; readOnlyRepositories?: string[] }) => Promise<LocalServer>;

export async function loadLocalServer(): Promise<StartLocalServer | null> {
  const adapters = (await import('@yomorai/adapters-node')) as Record<string, unknown>;
  const direct = fn<StartLocalServer>(adapters, 'startLocalServer');
  if (direct) return direct;
  const found = await loadFirst(['../../../packages/adapters-node/src/server.ts']);
  if (!found.mod && found.error) throw new Error('the local API server could not be loaded: ' + found.error);
  return fn<StartLocalServer>(found.mod, 'startLocalServer');
}
