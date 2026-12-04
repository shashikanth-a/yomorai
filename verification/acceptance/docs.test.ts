import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@yomorai/core';
import { appManifest } from '@yomorai/github';
import { parseRepoConfig } from '@yomorai/schemas';
import { parse as parseYaml } from 'yaml';
import { buildProgram } from '../../apps/cli/src/program.ts';
import { referenceIsCurrent } from '../../docs/scripts/generate-config-reference.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

function walk(dir: string, keep: (path: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}

const isMarkdown = (p: string) => p.endsWith('.md');
/** Every document the user reads: the docs, the root README, the examples and the action's README. */
const documents = [join(root, 'README.md'), ...walk(join(root, 'docs'), isMarkdown), ...walk(join(root, 'examples'), isMarkdown), join(root, 'apps', 'github-action', 'README.md')].filter(existsSync);
/** The documents this change owns; the design and research records are checked for links and secrets only. */
const userDocs = documents.filter((p) => !/docs\/(design|research|security\/threat-model|gate-approval)/.test(relative(root, p)));
const text = (p: string) => readFileSync(p, 'utf8');
const rel = (p: string) => relative(root, p);

const exampleConfigs = walk(join(root, 'examples'), (p) => /yomorai\.config\.ya?ml$/.test(p));

/** Code in a Markdown document: fenced blocks and inline code spans. */
function codeOf(markdown: string): string[] {
  const out: string[] = [];
  const withoutFences = markdown.replace(/^```[^\n]*\n([\s\S]*?)^```/gm, (_all, body: string) => {
    out.push(...body.split('\n'));
    return '';
  });
  for (const m of withoutFences.matchAll(/`([^`\n]+)`/g)) out.push(m[1]!);
  return out;
}

interface Invocation {
  file: string;
  words: string[];
  flags: string[];
}

/** `yomorai <command> [subcommand] [--flags]`, also when written as `node apps/cli/src/bin.ts <command>`. Not `/yomorai …` comment commands. */
function invocations(file: string): Invocation[] {
  const out: Invocation[] = [];
  for (const line of codeOf(text(file))) {
    for (const m of line.matchAll(/(?<![\w/.@-])(?:yomorai|apps\/cli\/src\/bin\.ts)\s+([a-z][a-z-]*)([^\n]*)/g)) {
      // The rest of this command: up to a shell pipe, a command separator or a comment.
      const rest = (m[2] ?? '').split(/\s\|\s|&&|;|\s#/)[0]!;
      const next = /^\s+([a-z][a-z-]*)(?=\s|$)/.exec(rest)?.[1];
      out.push({ file, words: next ? [m[1]!, next] : [m[1]!], flags: [...rest.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((f) => f[0]) });
    }
  }
  return out;
}

const longFlags = (c: Command): Set<string> => new Set(['--help', '--json', '--version', ...c.options.map((o) => o.long).filter((l): l is string => Boolean(l))]);

describe('documentation', () => {
  it('[DASH-002] every example configuration parses with loadConfig', async () => {
    expect(exampleConfigs.map(rel).sort()).toEqual([
      'examples/authenticated-app/yomorai.config.yaml',
      'examples/generic-preview-urls/yomorai.config.yaml',
      'examples/nextjs-cloudflare-pages/yomorai.config.yaml',
    ]);
    for (const file of exampleConfigs) await expect(loadConfig(text(file)), rel(file)).resolves.toMatchObject({ config: { version: 1 } });
  });

  it('[DASH-002] every YAML example in docs/models.md is a valid configuration fragment', () => {
    // Fragments name only `models`, `budgets` and the like; the minimal file of docs/configuration.md completes them.
    const base = {
      version: 1,
      environments: {
        production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
        preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'github-deployments' }] },
      },
    };
    const blocks = [...text(join(root, 'docs', 'models.md')).matchAll(/^```ya?ml\n([\s\S]*?)^```/gm)].map((m) => m[1]!);
    expect(blocks.length).toBeGreaterThanOrEqual(10);
    const problems: string[] = [];
    blocks.forEach((block, i) => {
      const fragment = parseYaml(block) as Record<string, unknown>;
      const result = parseRepoConfig({ ...base, ...fragment });
      if (!result.ok) problems.push('example ' + (i + 1) + ': ' + result.issues.map((x) => x.path + ': ' + x.message).join('; '));
    });
    expect(problems).toEqual([]);
  });

  it('[DASH-002] the configuration reference in docs/configuration.md is up to date with the schema', () => {
    expect(referenceIsCurrent()).toBe(true);
  });

  it('[CLI-001] every `yomorai <command>` and flag the documents mention exists in the CLI', () => {
    const program = buildProgram({ stdout: { write: () => true }, stderr: { write: () => true }, env: {}, cwd: root, fetch });
    const found = userDocs.flatMap(invocations);
    expect(found.length).toBeGreaterThan(20);
    const problems: string[] = [];
    for (const inv of found) {
      const where = rel(inv.file) + ': yomorai ' + inv.words.join(' ');
      const command = program.commands.find((c) => c.name() === inv.words[0]);
      if (!command) {
        problems.push(where + ' (no such command)');
        continue;
      }
      let target = command;
      if (command.commands.length > 0) {
        const sub = command.commands.find((c) => c.name() === inv.words[1]);
        if (!sub) {
          problems.push(where + ' (needs one of: ' + command.commands.map((c) => c.name()).join(', ') + ')');
          continue;
        }
        target = sub;
      }
      const known = longFlags(target);
      for (const flag of inv.flags) if (!known.has(flag)) problems.push(where + ' ' + flag + ' (no such flag)');
    }
    expect(problems).toEqual([]);
  });

  it('[CLI-001] every CLI command is documented in docs/cli.md', () => {
    const program = buildProgram({ stdout: { write: () => true }, stderr: { write: () => true }, env: {}, cwd: root, fetch });
    const documented = new Set(invocations(join(root, 'docs', 'cli.md')).map((i) => i.words.join(' ')));
    const missing: string[] = [];
    for (const c of program.commands) {
      if (c.commands.length === 0) {
        if (![...documented].some((d) => d.split(' ')[0] === c.name())) missing.push(c.name());
      } else for (const s of c.commands) if (!documented.has(c.name() + ' ' + s.name())) missing.push(c.name() + ' ' + s.name());
    }
    expect(missing).toEqual([]);
  });

  it('[VERIFY-006] every relative link in the documents resolves to an existing file', () => {
    const broken: string[] = [];
    for (const file of documents) {
      const body = text(file).replace(/^```[\s\S]*?^```/gm, '');
      for (const m of body.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = m[1]!;
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        const path = decodeURI(target.split('#')[0]!);
        if (!existsSync(resolve(dirname(file), path))) broken.push(rel(file) + ' -> ' + target);
      }
    }
    expect(broken).toEqual([]);
  });

  it('[GH-004] the permissions and events listed in docs/self-hosting.md equal the default GitHub App manifest', () => {
    const doc = text(join(root, 'docs', 'self-hosting.md'));
    const block = (name: string) => {
      const m = new RegExp('<!-- BEGIN ' + name + ' -->([\\s\\S]*?)<!-- END ' + name + ' -->').exec(doc);
      expect(m, name + ' block').not.toBeNull();
      return m![1]!;
    };
    const permissions = Object.fromEntries([...block('permissions').matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*`?(read|write)`?\s*\|/gm)].map((m) => [m[1]!, m[2]!]));
    const events = [...block('events').matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]!);
    const manifest = appManifest({ name: 'yomorai', url: 'https://yomorai.example.com', webhookUrl: 'https://yomorai.example.com/webhooks/github', variant: 'default' });
    expect(permissions).toEqual(manifest.default_permissions);
    expect(events.sort()).toEqual([...manifest.default_events].sort());
  });

  it('[DEPLOYOPS-002] no document contains a secret-shaped string or a secret value from the local .env file', () => {
    const shapes: [string, RegExp][] = [
      ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
      ['AWS key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
      ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
      ['provider key', /\b(sk|pk|rk)-(lf-|live-|test-|proj-)?[A-Za-z0-9-]{20,}\b/],
      ['Slack token', /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/],
      ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
      ['bearer credential', /\b(Bearer|Basic)\s+(?!<)[A-Za-z0-9._~+/=-]{20,}/],
    ];
    const envFile = join(root, '.env');
    const envValues = existsSync(envFile)
      ? text(envFile)
          .split('\n')
          .map((l) => /^\s*([A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\s*=\s*"?([^"\n]*)"?\s*$/.exec(l)?.[3] ?? '')
          .filter((v) => v.length >= 8)
      : [];
    const files = [...documents, ...exampleConfigs, join(root, 'examples', 'workflows', 'yomorai.yml'), join(root, 'action.yml'), join(root, 'server.json'), join(root, 'docker', 'Dockerfile')];
    const hits: string[] = [];
    for (const file of files) {
      const body = text(file);
      for (const [what, re] of shapes) if (re.test(body)) hits.push(rel(file) + ': ' + what);
      for (const v of envValues) if (body.includes(v)) hits.push(rel(file) + ': a value from .env');
    }
    expect(hits).toEqual([]);
  });

  it('[AUTHZ-008] the documentation states that pre-capture is off by default, maintainer-only and audited, and executes against production before and independently of pull-request approval', () => {
    const flat = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\s+/g, ' ');
    for (const file of ['docs/self-hosting.md', 'docs/concepts.md']) {
      expect(flat(file), file).toContain('executes against production before and independently of pull-request approval');
    }
    const hosting = flat('docs/self-hosting.md');
    expect(hosting).toContain('Production-baseline pre-capture (off by default)');
    expect(hosting).toMatch(/refused attempt by someone who is not a maintainer, is audited/);
    expect(hosting).toContain('never runs pull-request code');
  });
});
