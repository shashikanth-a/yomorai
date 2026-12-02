import type { IntentModelOutput, IntentRecord, PullRequestInfo } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import { analyzeImpact } from './impact.ts';
import { buildIntentRecord } from './intent.ts';
import type { DiscoveredRoute, RoutesConfigValue } from './routes.ts';
import { discoverRoutes } from './routes.ts';
import { buildImportGraph } from './source-graph.ts';

export * from './source-graph.ts';
export * from './routes.ts';
export * from './impact.ts';
export * from './intent.ts';
export * from './undescribed.ts';
export { cssPatchChanges, cssVarNames, scanCss } from './css.ts';
export type { CssFacts, CssTokenUse } from './css.ts';
export { tokenize } from './scan.ts';
export type { ModuleFacts, Token } from './scan.ts';

export interface AnalyzePullRequestInput {
  pr: PullRequestInfo;
  /** Repository-relative paths to file contents at the head commit. */
  files: Record<string, string>;
  routesConfig: RoutesConfigValue;
  modelOutput?: IntentModelOutput | null;
  model?: { model: string; promptVersion: string } | null;
  /** Paths from `routesFromSitemap`, used when the configuration enables sitemap discovery. */
  sitemapPaths?: string[];
  aliases?: Record<string, string>;
}

export interface PullRequestAnalysis {
  routes: DiscoveredRoute[];
  impact: ImpactAnalysis;
  intent: IntentRecord;
}

/** Route discovery, impact analysis and intent record in one call. */
export function analyzePullRequest(input: AnalyzePullRequestInput): PullRequestAnalysis {
  const graph = buildImportGraph(input.files, input.aliases ? { aliases: input.aliases } : {});
  const routes = discoverRoutes(input.files, input.routesConfig, { graph, ...(input.sitemapPaths ? { sitemapPaths: input.sitemapPaths } : {}) });
  const impact = analyzeImpact({ files: input.files, changed: input.pr.files, routes, graph });
  const intent = buildIntentRecord({ pr: input.pr, impact, routes, modelOutput: input.modelOutput ?? null, model: input.model ?? null, graph });
  return { routes, impact, intent };
}
