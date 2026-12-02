/**
 * CLI-008: what `yomorai init` can learn about the repository it is run in. Only a Cloudflare Pages project is
 * detected for now: from a `wrangler pages deploy ... --project-name <name>` in package.json scripts, or from a
 * Wrangler configuration with `pages_build_output_dir`. Wrangler, when it is installed and signed in, lists the
 * project's domains: its `pages.dev` subdomain and any custom domain.
 *
 * Every value read here ends up in YAML, so each is checked against a strict shape first; anything else is
 * treated as not detected.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isExactOrigin } from '@yomorai/schemas';
import type { CommandResult, CommandRunner } from './io.ts';
import { parseJsonc } from './worker-config.ts';

/** A detected value and where it was read, so `init` can say both. */
export interface Found<T> {
  value: T;
  from: string;
}

export interface PagesProject {
  project: Found<string>;
  accountId: Found<string> | null;
  /** The project's `pages.dev` host, e.g. `shop-1x2.pages.dev`. Previews are `<hash>.<host>`. */
  subdomain: Found<string> | null;
  /** Custom domains, the production origins (`https://<domain>`). */
  production: Found<string[]> | null;
  /** Why Wrangler could not list the domains, when it could not. */
  domainsUnavailable: string | null;
}

/** Cloudflare Pages project names: lower-case letters, digits and hyphens (at most 58). */
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,57}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const DEPLOY_COMMAND = /\bwrangler\s+pages\s+deploy\b[^&|;]*?--project-name(?:=|\s+)(["']?)([A-Za-z0-9-]+)\1/;

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/** The `--project-name` of a `wrangler pages deploy` in package.json scripts. */
function fromPackageJson(dir: string): Found<string> | null {
  const text = readText(join(dir, 'package.json'));
  if (text === null) return null;
  let scripts: unknown;
  try {
    scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
  } catch {
    return null;
  }
  if (!scripts || typeof scripts !== 'object') return null;
  for (const [name, command] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof command !== 'string') continue;
    const m = DEPLOY_COMMAND.exec(command);
    const project = m?.[2]?.toLowerCase();
    if (project && PROJECT_NAME.test(project)) return { value: project, from: 'package.json script "' + name + '"' };
  }
  return null;
}

/** A top-level `key = "value"` of a TOML file (before the first table). */
function tomlString(text: string, key: string): string | null {
  const top = text.split(/^\s*\[/m)[0] ?? '';
  const m = new RegExp('^\\s*' + key + '\\s*=\\s*["\']([^"\'\\n]*)["\']', 'm').exec(top);
  return m ? m[1]! : null;
}

/** A Wrangler configuration of a Pages project: its `name` and `account_id`. */
function fromWranglerConfig(dir: string): { project: Found<string>; accountId: string | null } | null {
  const toml = readText(join(dir, 'wrangler.toml'));
  if (toml !== null && /^\s*pages_build_output_dir\s*=/m.test(toml)) {
    const name = tomlString(toml, 'name')?.toLowerCase();
    if (name && PROJECT_NAME.test(name)) return { project: { value: name, from: 'wrangler.toml (pages_build_output_dir)' }, accountId: tomlString(toml, 'account_id') };
  }
  for (const file of ['wrangler.jsonc', 'wrangler.json']) {
    const text = readText(join(dir, file));
    if (text === null) continue;
    let config: { name?: unknown; pages_build_output_dir?: unknown; account_id?: unknown };
    try {
      config = parseJsonc(text) as typeof config;
    } catch {
      continue;
    }
    const name = typeof config.name === 'string' ? config.name.toLowerCase() : '';
    if (config.pages_build_output_dir !== undefined && PROJECT_NAME.test(name))
      return { project: { value: name, from: file + ' (pages_build_output_dir)' }, accountId: typeof config.account_id === 'string' ? config.account_id : null };
  }
  return null;
}

/** The account id from a Wrangler configuration, whatever kind of project it is for. */
function accountIdFromConfig(dir: string): Found<string> | null {
  const toml = readText(join(dir, 'wrangler.toml'));
  const id = toml === null ? null : tomlString(toml, 'account_id');
  if (id && ACCOUNT_ID.test(id)) return { value: id, from: 'wrangler.toml' };
  for (const file of ['wrangler.jsonc', 'wrangler.json']) {
    const text = readText(join(dir, file));
    if (text === null) continue;
    try {
      const value = (parseJsonc(text) as { account_id?: unknown }).account_id;
      if (typeof value === 'string' && ACCOUNT_ID.test(value)) return { value, from: file };
    } catch {
      /* not JSONC */
    }
  }
  return null;
}

/**
 * The domains Wrangler lists for `project` (`wrangler pages project list --json`): each row has
 * "Project Name" and "Project Domains", a comma-separated list.
 */
export function parseProjectList(stdout: string, project: string): string[] | null {
  const start = stdout.indexOf('[');
  if (start < 0) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const row = rows.find((r): r is Record<string, unknown> => !!r && typeof r === 'object' && (r as Record<string, unknown>)['Project Name'] === project);
  if (!row) return null;
  const domains = row['Project Domains'];
  if (typeof domains !== 'string') return null;
  return domains
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0 && isExactOrigin('https://' + d));
}

/** How long `init` waits for Wrangler to list the Pages projects before treating the domains as not detected. */
export const WRANGLER_TIMEOUT_MS = 20_000;

/** CLI-008: the Cloudflare Pages project in `dir`, or null when there is none. */
export async function detectPagesProject(input: { dir: string; env: Record<string, string | undefined>; run: CommandRunner; timeoutMs?: number }): Promise<PagesProject | null> {
  const wrangler = fromWranglerConfig(input.dir);
  const project = fromPackageJson(input.dir) ?? wrangler?.project ?? null;
  if (!project) return null;
  const configured = wrangler?.accountId && ACCOUNT_ID.test(wrangler.accountId) ? { value: wrangler.accountId, from: wrangler.project.from.split(' ')[0]! } : accountIdFromConfig(input.dir);
  const envAccount = input.env.CLOUDFLARE_ACCOUNT_ID;
  const accountId = configured ?? (envAccount && ACCOUNT_ID.test(envAccount) ? { value: envAccount, from: 'CLOUDFLARE_ACCOUNT_ID' } : null);

  const result: PagesProject = { project, accountId, subdomain: null, production: null, domainsUnavailable: null };
  const timeoutMs = input.timeoutMs ?? WRANGLER_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The runner stops the program at the deadline; the race also covers a runner that does not.
  const deadline = new Promise<CommandResult>((resolve) => {
    timer = setTimeout(() => resolve({ code: 124, stdout: '', stderr: 'timed out' }), timeoutMs);
  });
  const listed = await Promise.race([
    input
      .run('wrangler', ['pages', 'project', 'list', '--json'], { cwd: input.dir, timeoutMs })
      .catch((error: unknown): CommandResult => ({ code: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) })),
    deadline,
  ]).finally(() => clearTimeout(timer));
  if (listed.code !== 0) {
    result.domainsUnavailable =
      listed.code === 124
        ? '`wrangler pages project list` did not answer within ' + Math.round(timeoutMs / 1000) + ' s'
        : /not (logged|signed) in|authenticat|wrangler login|CLOUDFLARE_API_TOKEN/i.test(listed.stderr + listed.stdout)
          ? 'Wrangler is not signed in (`wrangler login`), so `wrangler pages project list` could not run'
          : '`wrangler pages project list` did not run (exit ' + listed.code + '; is Wrangler installed and signed in?)';
    return result;
  }
  const domains = parseProjectList(listed.stdout, project.value);
  if (domains === null) {
    result.domainsUnavailable = '`wrangler pages project list` does not list the project "' + project.value + '"';
    return result;
  }
  const from = '`wrangler pages project list`';
  const sub = domains.find((d) => d.endsWith('.pages.dev') && d.split('.').length === 3);
  if (sub) result.subdomain = { value: sub, from };
  const custom = domains.filter((d) => !d.endsWith('.pages.dev'));
  if (custom.length > 0) result.production = { value: custom, from };
  return result;
}
