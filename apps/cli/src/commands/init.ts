import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Command } from 'commander';
import { appManifest } from '@yomorai/github';
import { YomoraiError } from '@yomorai/schemas';
import { CliExit, EXIT } from '../io.ts';
import { abs, assertRepository, PROJECT_FILE, writeProject } from '../project.ts';
import { detectPagesProject, type PagesProject } from '../detect.ts';
import { capturingRunner, defaultConfirm, defaultRunner } from '../system.ts';
import type { Ctx } from './context.ts';

/** A marked placeholder for a value `init` could not detect; `doctor` warns while one is left. */
export const ACCOUNT_ID_PLACEHOLDER = 'EDIT-your-cloudflare-account-id';

/** What the starter configuration is written from (CLI-008). */
export interface StarterInput {
  pages: PagesProject | null;
}

const HEADER = `# Yomorai configuration. Data only: nothing in this file is executed.
# It is read from the default branch, never from a pull request's head.
version: 1
`;

/** AUTHZ-009: a pull request by an author with at least this permission starts without a separate approval. */
const TRUST = `
trust:
  # Pull requests from branches of this repository whose author has write access or more start without a
  # separate approval. Everyone else, and every fork, waits for a maintainer's \`/yomorai approve <sha>\`.
  autoApproveAuthors: write
`;

const PRODUCTION_COMMENTS = `    # Requests that change nothing and may be sent in production (all others are blocked):
    # safeRequests:
    #   - method: POST
    #     url: https://app.example.com/api/search*
    #     reason: search is read-only
    # Your own telemetry: blocked in production, never sent, without stopping the visit
    # (Cloudflare Web Analytics, /cdn-cgi/rum, is handled without listing it):
    # ignoredRequests:
    #   - method: POST
    #     url: https://app.example.com/api/telemetry*
    #     reason: our analytics
`;

const REST = `
routes:
  # Routes are discovered from the source tree; list the ones that matter most.
  include:
    - path: /
      critical: true

# Viewport profiles used when a route does not name its own. Built in: desktop-1440, laptop-1280, mobile-390.
defaultViewports:
  - desktop-1440
  - mobile-390

# Models are optional. No model is assumed: name one and \`yomorai doctor\` verifies it exists.
# models:
#   reasoning:
#     provider: deepseek
#     model: <model id>
#   visual:
#     provider: openai-compatible
#     endpoint: https://models.example.com/v1
#     model: <model id>
#     apiKeySecret: MODEL_API_KEY

report:
  # Regressions and unintended changes at or above this severity fail the check.
  failOn: high

budgets:
  perReviewUsd: 1
  perRepositoryMonthlyUsd: 50
  perInstallationMonthlyUsd: 200
  limits:
    maxScenarios: 25
    maxViewports: 2
    maxPerformanceRoutes: 3
    maxDurationMinutes: 30
`;

const GENERIC_ENVIRONMENTS = `
environments:
  production:
    # EDIT: the origins a review may visit in production. Everything else is blocked.
    origins:
      - https://app.example.com
    discovery:
      - type: static
        url: https://app.example.com
${PRODUCTION_COMMENTS}  preview:
    # EDIT: the origins of your preview deployments. A pattern https://*.<host> matches one label, for hosts that
    # change with every deployment.
    origins:
      - https://preview.example.com
    discovery:
      # How the preview for a pull request is found. Alternatives: comment, cloudflare-pages, cloudflare-workers, static.
      - type: github-deployments
    # readiness:
    #   buildIdPath: /build-id   # a path returning the deployed commit SHA (required with static preview discovery)
`;

/** The environments of a Cloudflare Pages project, with every detected value and a marked placeholder for the rest. */
function pagesEnvironments(p: PagesProject): string {
  const host = p.subdomain?.value ?? p.project.value + '.pages.dev';
  const production = p.production?.value.map((d) => 'https://' + d) ?? (p.subdomain ? ['https://' + p.subdomain.value] : null);
  const productionLines = production
    ? `    # Detected from ${p.production?.from ?? p.subdomain!.from}: ${p.production ? "the project's custom domains" : "the project's pages.dev domain (no custom domain is listed)"}.
    origins:
${production.map((o) => '      - ' + o).join('\n')}
    discovery:
      - type: static
        url: ${production[0]}
`
    : `    # EDIT: the origins a review may visit in production (the project's custom domain could not be listed).
    origins:
      - https://app.example.com
    discovery:
      - type: static
        url: https://app.example.com
`;
  const account = p.accountId ? p.accountId.value : ACCOUNT_ID_PLACEHOLDER;
  return `
environments:
  production:
${productionLines}${PRODUCTION_COMMENTS}  preview:
    # Every Pages deployment has its own host, https://<hash>.${host}; the pattern matches exactly one label.
${p.subdomain ? '' : `    # EDIT if needed: ${host} is assumed from the project name; Pages adds a suffix when the name was taken.\n`}    origins:
      - https://*.${host}
    discovery:
      # Cloudflare Pages project "${p.project.value}" (detected from ${p.project.from}). Finds the deployment built from the
      # pull request's head commit. The Worker needs the secret CLOUDFLARE_API_TOKEN (Account, Cloudflare Pages: Read).
      - type: cloudflare-pages
${p.accountId ? `        # From ${p.accountId.from}.\n` : '        # EDIT: your Cloudflare account id (dashboard, Workers & Pages, Account details).\n'}        accountId: ${account}
        project: ${p.project.value}
`;
}

/** CLI-008: the configuration \`init\` writes. */
export function starterConfig(input: StarterInput = { pages: null }): string {
  return HEADER + TRUST + (input.pages ? pagesEnvironments(input.pages) : GENERIC_ENVIRONMENTS) + REST;
}

/** The configuration written when nothing is detected. */
export const STARTER_CONFIG = starterConfig();

/** What \`init\` says it detected, and where each value came from. */
export function detectionLines(p: PagesProject | null): string[] {
  if (!p) return ['No Cloudflare Pages project was detected (package.json scripts, wrangler.toml); the origins are placeholders to edit.'];
  const lines = ['Detected Cloudflare Pages project "' + p.project.value + '" from ' + p.project.from + '.'];
  const host = p.subdomain?.value ?? p.project.value + '.pages.dev';
  lines.push(
    p.subdomain ? 'Preview origin https://*.' + host + ' (the project domain from ' + p.subdomain.from + ').' : 'Preview origin https://*.' + host + ' (assumed from the project name; check it).',
  );
  if (p.production) lines.push('Production origin ' + p.production.value.map((d) => 'https://' + d).join(', ') + ' (custom domain, from ' + p.production.from + ').');
  else if (p.subdomain) lines.push('Production origin https://' + p.subdomain.value + ' (no custom domain is listed; from ' + p.subdomain.from + ').');
  else lines.push('Production origin not detected' + (p.domainsUnavailable ? ': ' + p.domainsUnavailable : '') + '. Edit environments.production.');
  lines.push(p.accountId ? 'Cloudflare account id from ' + p.accountId.from + '.' : 'Cloudflare account id not detected: replace ' + ACCOUNT_ID_PLACEHOLDER + ' in the configuration.');
  lines.push('Pages discovery needs the Worker secret CLOUDFLARE_API_TOKEN (Account, Cloudflare Pages: Read): `wrangler secret put CLOUDFLARE_API_TOKEN` in apps/worker.');
  return lines;
}

export interface ProvisionStep {
  id: string;
  title: string;
  /** True when running the step creates or changes something in the cloud account. */
  creates: boolean;
  command: { program: string; args: string[]; cwd: string } | null;
  note: string;
  /** CLI-009: the secret's value is generated here and given to the command on stdin, never shown. */
  generate?: GeneratedSecret;
}

/** CLI-009: a secret `init --cloudflare` generates. `file` keeps a copy readable only by the user. */
export interface GeneratedSecret {
  name: 'SETUP_TOKEN' | 'SESSION_SECRET' | 'YOMORAI_CREDENTIALS_KEY';
  file: string | null;
  what: string;
}

const WORKER_DIR = 'apps/worker';

/** The secrets the Worker needs before its setup page opens (DEPLOYOPS-008, DEPLOYOPS-010). Each is 32 random bytes in hex. */
export const GENERATED_SECRETS: readonly GeneratedSecret[] = [
  { name: 'SETUP_TOKEN', file: 'setup-token', what: 'opens the setup page, where the GitHub App is created; remove it afterwards' },
  { name: 'SESSION_SECRET', file: null, what: 'encrypts the dashboard sign-in cookie' },
  { name: 'YOMORAI_CREDENTIALS_KEY', file: 'credentials-key', what: 'encrypts the GitHub App credentials stored in D1; without it they cannot be read' },
];

/** 32 bytes from the operating system's CSPRNG, as 64 lower-case hex characters. */
export const generateSecretValue = (): string => randomBytes(32).toString('hex');

/** Where the copies of the setup token and the credentials key are kept: one directory per Worker, mode 0700. */
export function secretsDir(env: Record<string, string | undefined>, home: string, name: string): string {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  return join(base, 'yomorai', name);
}

/**
 * The value of a generated secret: the copy saved by an earlier run when there is one, so running `init` again
 * never replaces the key that sealed stored credentials; otherwise a new value, saved first (mode 0600) so the
 * Worker never holds a key of which no copy exists.
 */
export function secretValue(secret: GeneratedSecret, dir: string): { value: string; reused: boolean; path: string | null } {
  if (!secret.file) return { value: generateSecretValue(), reused: false, path: null };
  const path = join(dir, secret.file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (existsSync(path)) {
    const value = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(value)) throw new YomoraiError('invalid_config', path + ' does not hold 64 lower-case hex characters; move it away and run the step again.');
    chmodSync(path, 0o600);
    return { value, reused: true, path };
  }
  const value = generateSecretValue();
  writeFileSync(path, value + '\n', { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
  return { value, reused: false, path };
}

/** The command that copies a file to the clipboard on this platform. */
export function copyCommand(path: string, platform: NodeJS.Platform = process.platform): string {
  const quoted = "'" + path.replace(/'/g, "'\\''") + "'";
  if (platform === 'darwin') return 'pbcopy < ' + quoted;
  if (platform === 'win32') return 'Get-Content -Raw "' + path + '" | Set-Clipboard';
  return 'xclip -selection clipboard < ' + quoted + '   (or: wl-copy < ' + quoted + ')';
}

/** DEPLOYOPS-002, CLI-009: every step of a self-hosted installation, in order. */
export function provisioningSteps(input: { name: string; workerUrl: string; secretsDir?: string }): { manifest: ReturnType<typeof appManifest>; steps: ProvisionStep[] } {
  const manifest = appManifest({
    name: input.name,
    url: input.workerUrl,
    webhookUrl: input.workerUrl + '/webhooks/github',
    redirectUrl: input.workerUrl + '/auth/github/callback',
    variant: 'default',
    description: 'Reviews frontend pull requests by comparing the preview deployment with production.',
  });
  const wrangler = (args: string[]) => ({ program: 'wrangler', args, cwd: WORKER_DIR });
  const kept = input.secretsDir ?? '~/.config/yomorai/' + input.name;
  const steps: ProvisionStep[] = [
    {
      id: 'd1',
      title: 'Create the D1 database',
      creates: true,
      command: wrangler(['d1', 'create', input.name]),
      note: 'Copy the printed database_id into the d1_databases binding in ' + WORKER_DIR + '/wrangler.jsonc (or databaseId in the values file of `yomorai deploy-config`).',
    },
    {
      id: 'r2',
      title: 'Create the R2 bucket for evidence',
      creates: true,
      command: wrangler(['r2', 'bucket', 'create', input.name + '-evidence']),
      note: 'Evidence objects are content-addressed and write-once.',
    },
    ...GENERATED_SECRETS.map((secret): ProvisionStep => ({
      id: 'secret-' + secret.name.toLowerCase(),
      title: 'Generate and set the secret ' + secret.name,
      creates: true,
      command: wrangler(['secret', 'put', secret.name]),
      note:
        'Generated here (32 random bytes, hex) and passed to wrangler on stdin; it ' +
        secret.what +
        '. The value is never printed' +
        (secret.file ? '; a copy is kept in ' + kept + '/' + secret.file + ' (mode 0600), and reused if the step runs again.' : '.'),
      generate: secret,
    })),
    {
      id: 'model-secrets',
      title: 'Set model API keys, if models are configured',
      creates: true,
      command: null,
      note:
        'For each model role in yomorai.config.yaml run `wrangler secret put <apiKeySecret>` in ' + WORKER_DIR + ' (for example DEEPSEEK_API_KEY). Workers AI needs no key: it uses the AI binding.',
    },
    {
      id: 'migrations',
      title: 'Apply database migrations',
      creates: true,
      command: wrangler(['d1', 'migrations', 'apply', input.name, '--remote']),
      note: 'Migrations are ordered and forward-only; the Worker refuses to serve when the schema is behind.',
    },
    {
      id: 'deploy',
      title: 'Deploy the Worker',
      creates: true,
      command: wrangler(['deploy']),
      note: 'Deploying also creates the bindings declared in wrangler.jsonc: Workflows, Durable Objects, Browser Run and Workers AI.',
    },
    {
      id: 'setup',
      title: 'Create the GitHub App on the setup page',
      creates: false,
      command: null,
      note:
        'Open ' +
        input.workerUrl +
        '/setup and paste SETUP_TOKEN (copy it with: ' +
        copyCommand(kept + '/setup-token') +
        '). The page creates the App from the manifest and stores its credentials, encrypted with YOMORAI_CREDENTIALS_KEY. GitHub asks you to confirm the creation and the installation.',
    },
    {
      id: 'doctor',
      title: 'Check the installation',
      creates: false,
      command: { program: 'yomorai', args: ['doctor', '--url', input.workerUrl], cwd: '.' },
      note: 'Every check must pass before the first review.',
    },
  ];
  return { manifest, steps };
}

interface InitFlags {
  dir?: string;
  force?: boolean;
  repo?: string;
  cloudflare?: boolean;
  dryRun?: boolean;
  run?: boolean;
  name: string;
  workerUrl?: string;
  yes?: boolean;
  json?: boolean;
}

const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function registerInit(program: Command, ctx: Ctx): void {
  program
    .command('init')
    .description('Write a starter configuration from what the repository shows; with --cloudflare, walk through a self-hosted installation')
    .option('--dir <dir>', 'directory to initialise (default: the working directory)')
    .option('--force', 'overwrite an existing configuration')
    .option('--repo <owner/name>', 'repository to record in the project file')
    .option('--cloudflare', 'also provision a self-hosted deployment on Cloudflare')
    .option('--dry-run', 'with --cloudflare: print every step and run nothing')
    .option('--run', 'with --cloudflare: run the steps, generating the secrets (the default without --dry-run)')
    .option('--name <name>', 'name of the Worker, database and GitHub App', 'yomorai')
    .option('--worker-url <url>', 'public URL of the Worker, e.g. https://yomorai.<subdomain>.workers.dev')
    .option('--yes', 'do not ask before steps that create cloud resources')
    .option('--json', 'machine-readable output')
    .action(async (flags: InitFlags) => {
      const { io, out } = ctx;
      if (flags.run && flags.dryRun) throw new YomoraiError('invalid_input', '--run and --dry-run exclude each other.');
      if (!WORKER_NAME.test(flags.name)) throw new YomoraiError('invalid_input', '--name takes lower-case letters, digits and hyphens.');
      const dir = abs(io, flags.dir ?? '.');
      const configPath = join(dir, 'yomorai.config.yaml');
      const written: string[] = [];
      const kept: string[] = [];
      const log = (text: string) => (flags.json ? out.err(text) : out.out(text));
      const run = io.run ?? defaultRunner(io);
      let detected: PagesProject | null = null;
      if (!flags.dryRun) {
        mkdirSync(dir, { recursive: true });
        if (existsSync(configPath) && !flags.force) {
          if (!flags.cloudflare) throw new YomoraiError('invalid_config', configPath + ' already exists. Pass --force to overwrite it.');
          kept.push(configPath);
        } else {
          // CLI-008: the configuration says what was detected; the rest stays a marked placeholder.
          detected = await detectPagesProject({ dir, env: io.env, run: io.run ?? capturingRunner(io) });
          writeFileSync(configPath, starterConfig({ pages: detected }));
          written.push(configPath);
          for (const line of detectionLines(detected)) log(line);
        }
        const projectPath = join(dir, PROJECT_FILE);
        if (!existsSync(projectPath) || flags.force || flags.repo) written.push(writeProject(io, flags.repo ? { repository: assertRepository(flags.repo) } : {}, dir));
        else kept.push(projectPath);
        for (const w of written) log('Wrote ' + w);
        for (const k of kept) log('Kept ' + k);
        if (written.includes(configPath)) log(detected ? 'Check yomorai.config.yaml, then run `yomorai doctor`.' : 'Edit the origins in yomorai.config.yaml, then run `yomorai doctor`.');
      }
      const detection = detected
        ? {
            pagesProject: detected.project,
            accountId: detected.accountId?.from ?? null,
            previewHost: detected.subdomain ?? null,
            production: detected.production ?? null,
            domainsUnavailable: detected.domainsUnavailable,
          }
        : null;
      if (!flags.cloudflare) {
        if (flags.json) out.json({ written, kept, detected: detection });
        return;
      }

      const workerUrl = (flags.workerUrl ?? 'https://' + flags.name + '.<your-subdomain>.workers.dev').replace(/\/+$/, '');
      const home = io.home ?? io.env.HOME ?? homedir();
      const keep = secretsDir(io.env, home, flags.name);
      const { manifest, steps } = provisioningSteps({ name: flags.name, workerUrl, secretsDir: keep });
      const results: { id: string; status: 'listed' | 'done' | 'skipped' | 'manual' | 'failed'; detail?: string }[] = [];
      const manifestPath = join(dir, '.yomorai', 'github-app-manifest.json');
      log('');
      log(flags.dryRun ? 'Dry run: these are the steps of a self-hosted installation. Nothing is executed.' : 'Self-hosted installation on Cloudflare:');
      if (!flags.dryRun) {
        if (!flags.workerUrl)
          throw new YomoraiError('invalid_input', 'Pass --worker-url <url> (the public URL of the Worker) so the GitHub App manifest points at it. Use --dry-run to see the steps first.');
        mkdirSync(dirname(manifestPath), { recursive: true });
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
        log('Wrote ' + manifestPath + ' (the setup page posts the same manifest; it is needed only to create the App by hand)');
      } else {
        log('');
        log('GitHub App manifest (the setup page posts it for you):');
        log(JSON.stringify(manifest, null, 2));
      }
      const confirm = io.confirm ?? defaultConfirm(io);
      const saved: { name: string; path: string; reused: boolean }[] = [];
      let n = 0;
      for (const step of steps) {
        const line = step.command ? '(in ' + step.command.cwd + ') ' + step.command.program + ' ' + step.command.args.join(' ') + (step.generate ? '   (value generated, on stdin)' : '') : '(manual)';
        log('');
        log(++n + '. ' + step.title);
        log('   ' + line);
        log('   ' + step.note);
        if (flags.dryRun) {
          results.push({ id: step.id, status: 'listed' });
          continue;
        }
        if (!step.command) {
          results.push({ id: step.id, status: 'manual' });
          continue;
        }
        // Each step that creates a cloud resource is confirmed on its own.
        if (step.creates && !flags.yes && !(await confirm('Run this step now?'))) {
          log('   Skipped.');
          results.push({ id: step.id, status: 'skipped' });
          continue;
        }
        let input: string | undefined;
        if (step.generate) {
          const secret = secretValue(step.generate, keep);
          // Nothing this command prints afterwards may contain the value, whatever echoes it.
          out.protect(secret.value);
          input = secret.value + '\n';
          if (secret.path) saved.push({ name: step.generate.name, path: secret.path, reused: secret.reused });
        }
        const r = await run(step.command.program, step.command.args, { cwd: abs(io, join(flags.dir ?? '.', step.command.cwd)), ...(input === undefined ? {} : { input }) });
        if (r.code !== 0) {
          results.push({ id: step.id, status: 'failed', detail: 'exit ' + r.code });
          log('   Failed (exit ' + r.code + '). Fix the problem and run `yomorai init --cloudflare` again; finished steps can be skipped.');
          if (flags.json) out.json({ written, kept, detected: detection, manifest, steps: steps.map((s, i) => ({ ...s, ...results[i] })) });
          throw new CliExit(EXIT.incomplete);
        }
        results.push({ id: step.id, status: 'done' });
        log('   Done.');
      }
      if (!flags.dryRun) {
        log('');
        for (const s of saved) log(s.name + (s.reused ? ': reused the copy in ' : ': a copy is in ') + s.path + ' (readable only by you). Keep it.');
        const token = saved.find((s) => s.name === 'SETUP_TOKEN');
        log('Next: open ' + workerUrl + '/setup and paste SETUP_TOKEN.' + (token ? ' Copy it with: ' + copyCommand(token.path) : ''));
      }
      if (flags.json)
        out.json({
          dryRun: Boolean(flags.dryRun),
          written,
          kept,
          detected: detection,
          manifest,
          setupUrl: workerUrl + '/setup',
          secretFiles: saved,
          steps: steps.map((s, i) => ({ ...s, status: results[i]?.status ?? 'listed' })),
        });
    });
}
