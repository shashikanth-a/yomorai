/**
 * DEPLOYOPS-011: the check run of an installed repository that has no configuration. It says so, carries a
 * suggested `yomorai.config.yaml` and links to the dashboard's configuration page. Pure string building.
 *
 * GH-003: the suggestion is built from what the installation can read (the repository's GitHub deployments,
 * the environments they name, and its homepage), all of it untrusted. A value is used only after it passed a
 * strict check (an https origin rebuilt by the URL parser, an environment name of plain characters); anything
 * else is left out and the line stays a marked placeholder. The YAML sits in a fenced code block that no
 * accepted value can close.
 */
import type { GitHubDeploymentInfo } from '@yomorai/core';
import { code, link, safeUrl } from './markdown.ts';

export const UNCONFIGURED_TITLE = 'Yomorai is installed but not configured for this repository';
/** One check run per commit: a redelivered or repeated event updates it instead of adding another. */
export const UNCONFIGURED_EXTERNAL_ID = 'yomorai:unconfigured';
/** How many of the newest deployments the suggestion reads. */
export const SUGGESTION_DEPLOYMENTS = 30;

export interface UnconfiguredCheckInput {
  repository: string;
  /** The repository's homepage as its settings give it. Untrusted. */
  homepage: string | null;
  /** The newest deployments of any commit, each with its latest status. Untrusted names and URLs. */
  deployments: readonly GitHubDeploymentInfo[];
  dashboardUrl: string | null;
}

export interface UnconfiguredCheck {
  title: string;
  summary: string;
  text: string;
  /** The dashboard's configuration page of the repository, when the dashboard URL is known. */
  configUrl: string | null;
  /** The suggested configuration file (YAML), for tests and the dashboard. */
  suggestion: string;
}

const PLACEHOLDER_PRODUCTION = 'https://app.example.com';
const PLACEHOLDER_PREVIEW = 'https://preview.example.com';

/** An https origin (no credentials, no path), rebuilt by the URL parser; null for anything else. */
export function safeOrigin(input: string | null | undefined): string | null {
  if (!input || input.length > 2048) return null;
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    // The parser lower-cases and punycodes the host; anything beyond DNS characters is refused.
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** An environment name of plain characters only: no quotes, backticks, glob or YAML syntax. */
export function safeEnvironmentName(input: string | null | undefined): string | null {
  if (!input) return null;
  return /^[A-Za-z0-9][A-Za-z0-9 ._()/-]{0,62}$/.test(input) && !/\s$/.test(input) ? input : null;
}

const isProduction = (name: string) => /^(prod|production|live)$/i.test(name) || /\(production\)$/i.test(name) || /^production\b/i.test(name);

interface Seen {
  name: string;
  origin: string | null;
}

/** Environments in the order of their newest deployment, each with the origin of its newest successful one. */
function environmentsOf(deployments: readonly GitHubDeploymentInfo[]): Seen[] {
  const sorted = [...deployments].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id - a.id));
  const byName = new Map<string, Seen>();
  for (const d of sorted) {
    const name = safeEnvironmentName(d.environment);
    if (!name) continue;
    const seen = byName.get(name) ?? { name, origin: null };
    byName.set(name, seen);
    if (seen.origin) continue;
    const latest = d.statuses.at(-1);
    if (latest?.state === 'success') seen.origin = safeOrigin(latest.environmentUrl);
  }
  return [...byName.values()];
}

/**
 * DEPLOYOPS-011: the environments the suggestion uses, chosen by name alone (newest first): production, and the
 * preview environment. Their statuses are the only ones the suggestion needs to read.
 */
export function suggestionEnvironments(deployments: readonly GitHubDeploymentInfo[]): { production: string | null; preview: string | null } {
  const { production, preview } = pickEnvironments(environmentsOf(deployments));
  return { production: production?.name ?? null, preview: preview?.name ?? null };
}

function pickEnvironments(envs: Seen[]): { production: Seen | null; preview: Seen | null } {
  const production = envs.find((e) => isProduction(e.name)) ?? null;
  const preview = envs.find((e) => e !== production && /preview/i.test(e.name)) ?? envs.find((e) => e !== production) ?? null;
  return { production, preview };
}

/** The suggested `yomorai.config.yaml`. Every line that needs a person's decision says `EDIT`. */
export function suggestConfig(input: Pick<UnconfiguredCheckInput, 'homepage' | 'deployments'>): string {
  const { production, preview } = pickEnvironments(environmentsOf(input.deployments));
  const homepage = safeOrigin(input.homepage);

  const prodOrigin = homepage ?? production?.origin ?? null;
  const prodWhy = homepage ? 'from the repository homepage' : production?.origin ? `from the latest "${production.name}" deployment` : null;
  const prodLine = prodOrigin ? `${prodOrigin}  # ${prodWhy}` : `${PLACEHOLDER_PRODUCTION}  # EDIT: your production origin`;
  const prodUrl = prodOrigin ?? PLACEHOLDER_PRODUCTION;

  const previewLine = preview?.origin
    ? `${preview.origin}  # EDIT: seen on the latest "${preview.name}" deployment; list every host your previews use`
    : `${PLACEHOLDER_PREVIEW}  # EDIT: the origin of your preview deployments`;
  const previewDiscovery = preview
    ? ['      - type: github-deployments', `        environment: "${preview.name}"`]
    : ['      # EDIT: no deployment was found; other ways: comment, cloudflare-pages, cloudflare-workers, static', '      - type: github-deployments'];

  return [
    '# Suggested by Yomorai from what this installation can read: the repository',
    '# homepage and its GitHub deployments. Lines marked EDIT need your values.',
    '# Commit it to the default branch as yomorai.config.yaml.',
    'version: 1',
    '',
    'trust:',
    '  # Pull requests by authors with write permission run without a separate approval.',
    '  autoApproveAuthors: write',
    '',
    'environments:',
    '  production:',
    '    origins:',
    `      - ${prodLine}`,
    '    discovery:',
    '      - type: static',
    `        url: ${prodUrl}`,
    '  preview:',
    '    origins:',
    `      - ${previewLine}`,
    '    discovery:',
    ...previewDiscovery,
    '    # readiness:',
    '    #   buildIdPath: /build-id   # EDIT: a path returning the deployed commit SHA',
    '',
    'routes:',
    '  include:',
    '    - path: /',
    '      critical: true',
    '',
  ].join('\n');
}

/** A code fence longer than any run of backticks in `body`, so the body cannot close it. */
function fenced(body: string, info: string): string {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${body}${body.endsWith('\n') ? '' : '\n'}${fence}`;
}

/** The repository's configuration page in the dashboard, or null when the dashboard URL is not known. */
export function configPageUrl(repository: string, dashboardUrl: string | null): string | null {
  const base = safeUrl(dashboardUrl);
  if (!base || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)) return null;
  return safeUrl(base.replace(/\/+$/, '') + '/' + repository.split('/').map(encodeURIComponent).join('/') + '/settings/general');
}

export function renderUnconfiguredCheck(input: UnconfiguredCheckInput): UnconfiguredCheck {
  const suggestion = suggestConfig(input);
  const configUrl = configPageUrl(input.repository, input.dashboardUrl);
  const summary = [
    `Yomorai found no ${code('yomorai.config.yaml')} on the default branch and no configuration saved in the dashboard, so it did not review this commit.`,
    '',
    `To start: commit the suggested configuration below to the default branch as ${code('yomorai.config.yaml')}, or save one in the ${link("dashboard's configuration page", configUrl)}. Reviews start with the next commit pushed after that.`,
    '',
    'Yomorai never commits to this repository; the suggestion is only text.',
  ].join('\n');
  const text = ['### Suggested configuration', '', fenced(suggestion, 'yaml')].join('\n');
  return { title: UNCONFIGURED_TITLE, summary, text, configUrl, suggestion };
}
