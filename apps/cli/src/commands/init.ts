import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { appManifest } from '@yomorai/github';
import { YomoraiError } from '@yomorai/schemas';
import { CliExit, EXIT } from '../io.ts';
import { abs, assertRepository, PROJECT_FILE, writeProject } from '../project.ts';
import { defaultConfirm, defaultRunner } from '../system.ts';
import type { Ctx } from './context.ts';

export const STARTER_CONFIG = `# Yomorai configuration. Data only: nothing in this file is executed.
# It is read from the default branch, never from a pull request's head.
version: 1

environments:
  production:
    # EDIT: the origins a review may visit in production. Everything else is blocked.
    origins:
      - https://app.example.com
    discovery:
      - type: static
        url: https://app.example.com
    # Requests that change nothing and may be sent in production (all others are blocked):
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
  preview:
    # EDIT: the origins of your preview deployments.
    origins:
      - https://preview.example.com
    discovery:
      # How the preview for a pull request is found. Alternatives: comment, cloudflare-pages, cloudflare-workers, static.
      - type: github-deployments
    # readiness:
    #   buildIdPath: /build-id   # a path returning the deployed commit SHA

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

export interface ProvisionStep {
  id: string;
  title: string;
  /** True when running the step creates or changes something in the cloud account. */
  creates: boolean;
  command: { program: string; args: string[]; cwd: string } | null;
  note: string;
}

const WORKER_DIR = 'apps/worker';
export const SECRETS = [
  ['GITHUB_APP_ID', 'the App ID shown after the GitHub App is created'],
  ['GITHUB_APP_PRIVATE_KEY', 'the private key (PEM) generated for the GitHub App'],
  ['GITHUB_WEBHOOK_SECRET', 'the webhook secret of the GitHub App'],
  ['GITHUB_CLIENT_ID', 'the OAuth client ID of the GitHub App, for dashboard sign-in'],
  ['GITHUB_CLIENT_SECRET', 'the OAuth client secret of the GitHub App'],
  ['YOMORAI_PROFILE_KEY', 'a new random 32-byte key (64 hex characters) that encrypts authentication profiles'],
  ['SESSION_SECRET', 'at least 32 random characters; protects the dashboard session cookie'],
  ['PERF_RUNNER_TOKEN', 'at least 16 random characters; the bearer token the performance runner container requires'],
] as const;

/** DEPLOYOPS-002: every step of a self-hosted installation, in order. */
export function provisioningSteps(input: { name: string; workerUrl: string }): { manifest: ReturnType<typeof appManifest>; steps: ProvisionStep[] } {
  const manifest = appManifest({
    name: input.name,
    url: input.workerUrl,
    webhookUrl: input.workerUrl + '/webhooks/github',
    redirectUrl: input.workerUrl + '/auth/github/callback',
    variant: 'default',
    description: 'Reviews frontend pull requests by comparing the preview deployment with production.',
  });
  const wrangler = (args: string[]) => ({ program: 'wrangler', args, cwd: WORKER_DIR });
  const steps: ProvisionStep[] = [
    {
      id: 'github-app',
      title: 'Create the GitHub App from the manifest',
      creates: true,
      command: null,
      note: 'Open https://github.com/settings/apps/new (or https://github.com/organizations/<org>/settings/apps/new) and submit the manifest written to .yomorai/github-app-manifest.json; GitHub returns the App ID, private key, webhook secret and OAuth client.',
    },
    {
      id: 'd1',
      title: 'Create the D1 database',
      creates: true,
      command: wrangler(['d1', 'create', input.name]),
      note: 'Copy the printed database_id into the d1_databases binding in ' + WORKER_DIR + '/wrangler.jsonc.',
    },
    {
      id: 'r2',
      title: 'Create the R2 bucket for evidence',
      creates: true,
      command: wrangler(['r2', 'bucket', 'create', input.name + '-evidence']),
      note: 'Evidence objects are content-addressed and write-once.',
    },
    ...SECRETS.map(([name, what]): ProvisionStep => ({
      id: 'secret-' + name.toLowerCase(),
      title: 'Set the secret ' + name,
      creates: true,
      command: wrangler(['secret', 'put', name]),
      note: 'Value: ' + what + '. wrangler asks for it; it is never written to a file or shown here.',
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
  name: string;
  workerUrl?: string;
  yes?: boolean;
  json?: boolean;
}

export function registerInit(program: Command, ctx: Ctx): void {
  program
    .command('init')
    .description('Write a starter configuration; with --cloudflare, walk through a self-hosted installation')
    .option('--dir <dir>', 'directory to initialise (default: the working directory)')
    .option('--force', 'overwrite an existing configuration')
    .option('--repo <owner/name>', 'repository to record in the project file')
    .option('--cloudflare', 'also provision a self-hosted deployment on Cloudflare')
    .option('--dry-run', 'with --cloudflare: print every step and run nothing')
    .option('--name <name>', 'name of the Worker, database and GitHub App', 'yomorai')
    .option('--worker-url <url>', 'public URL of the Worker, e.g. https://yomorai.<subdomain>.workers.dev')
    .option('--yes', 'do not ask before steps that create cloud resources')
    .option('--json', 'machine-readable output')
    .action(async (flags: InitFlags) => {
      const { io, out } = ctx;
      const dir = abs(io, flags.dir ?? '.');
      const configPath = join(dir, 'yomorai.config.yaml');
      const written: string[] = [];
      const kept: string[] = [];
      const log = (text: string) => (flags.json ? out.err(text) : out.out(text));
      if (!flags.dryRun) {
        mkdirSync(dir, { recursive: true });
        if (existsSync(configPath) && !flags.force) {
          if (!flags.cloudflare) throw new YomoraiError('invalid_config', configPath + ' already exists. Pass --force to overwrite it.');
          kept.push(configPath);
        } else {
          writeFileSync(configPath, STARTER_CONFIG);
          written.push(configPath);
        }
        const projectPath = join(dir, PROJECT_FILE);
        if (!existsSync(projectPath) || flags.force || flags.repo) written.push(writeProject(io, flags.repo ? { repository: assertRepository(flags.repo) } : {}, dir));
        else kept.push(projectPath);
        for (const w of written) log('Wrote ' + w);
        for (const k of kept) log('Kept ' + k);
        if (written.includes(configPath)) log('Edit the origins in yomorai.config.yaml, then run `yomorai doctor`.');
      }
      if (!flags.cloudflare) {
        if (flags.json) out.json({ written, kept });
        return;
      }

      const workerUrl = (flags.workerUrl ?? 'https://' + flags.name + '.<your-subdomain>.workers.dev').replace(/\/+$/, '');
      const { manifest, steps } = provisioningSteps({ name: flags.name, workerUrl });
      const results: { id: string; status: 'listed' | 'done' | 'skipped' | 'manual' | 'failed'; detail?: string }[] = [];
      const manifestPath = join(dir, '.yomorai', 'github-app-manifest.json');
      log('');
      log(flags.dryRun ? 'Dry run: these are the steps of a self-hosted installation. Nothing is executed.' : 'Self-hosted installation on Cloudflare:');
      if (!flags.dryRun) {
        if (!flags.workerUrl)
          throw new YomoraiError('invalid_input', 'Pass --worker-url <url> (the public URL of the Worker) so the GitHub App manifest points at it. Use --dry-run to see the steps first.');
        mkdirSync(dirname(manifestPath), { recursive: true });
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
        log('Wrote ' + manifestPath);
      } else {
        log('');
        log('GitHub App manifest:');
        log(JSON.stringify(manifest, null, 2));
      }
      const run = io.run ?? defaultRunner(io);
      const confirm = io.confirm ?? defaultConfirm(io);
      let n = 0;
      for (const step of steps) {
        const line = step.command ? '(in ' + step.command.cwd + ') ' + step.command.program + ' ' + step.command.args.join(' ') : '(manual)';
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
        const r = await run(step.command.program, step.command.args, { cwd: abs(io, join(flags.dir ?? '.', step.command.cwd)) });
        if (r.code !== 0) {
          results.push({ id: step.id, status: 'failed', detail: 'exit ' + r.code });
          log('   Failed (exit ' + r.code + '). Fix the problem and run `yomorai init --cloudflare` again; finished steps can be skipped.');
          if (flags.json) out.json({ written, kept, manifest, steps: steps.map((s, i) => ({ ...s, ...results[i] })) });
          throw new CliExit(EXIT.incomplete);
        }
        results.push({ id: step.id, status: 'done' });
        log('   Done.');
      }
      if (flags.json) out.json({ dryRun: Boolean(flags.dryRun), written, kept, manifest, steps: steps.map((s, i) => ({ ...s, status: results[i]?.status ?? 'listed' })) });
    });
}
