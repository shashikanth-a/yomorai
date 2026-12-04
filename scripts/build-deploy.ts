/**
 * Builds the self-contained deploy package behind the "Deploy to Cloudflare"
 * button (DEPLOYOPS-007) into dist/deploy. The CI workflow
 * .github/workflows/deploy-branch.yml publishes it as the `deploy` branch.
 *
 * Cloudflare's button clones one directory into the user's account and runs
 * its `deploy` script there, so the directory has to build without this
 * monorepo. It therefore holds build output, not sources:
 *
 *   worker/              the Worker as Wrangler bundles it (index.js and the text modules: axe-core, pixelmatch)
 *   public/              the dashboard (apps/web), served as static assets
 *   migrations/          the D1 migrations of apps/worker/migrations, unchanged
 *   wrangler.jsonc       apps/worker/wrangler.jsonc pointed at the above, without the Lighthouse
 *                        container (the button does not provision containers)
 *   package.json         `deploy`: apply the migrations to the bound database, then deploy;
 *                        `cloudflare.bindings`: what each binding is for, shown by the button
 *   package-lock.json    the committed scripts/deploy-package-lock.json: Wrangler and everything it
 *                        installs, pinned, so identical builds are byte-identical and CI uses `npm ci`
 *   .dev.vars.example    the secrets the button asks for
 *
 *   pnpm build:deploy                 build (the dashboard and the Worker bundle first)
 *   pnpm build:deploy --out <dir>     somewhere else
 *   pnpm build:deploy --lock          regenerate scripts/deploy-package-lock.json (after a Wrangler upgrade);
 *                                     reads package metadata from the npm registry, installs nothing
 *
 * https://developers.cloudflare.com/workers/platform/deploy-buttons/
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from '../apps/cli/src/worker-config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * The deploy script. Migrations go first, by binding name, so the Worker never starts on a schema it does not know
 * (DEPLOYOPS-005). Cloudflare's deploy-button documentation: "The migration command should reference the binding
 * name rather than the database name to ensure migrations are successful", with the example
 * `"db:migrations:apply": "wrangler d1 migrations apply DB_BINDING --remote"` run from the `deploy` script.
 * https://developers.cloudflare.com/workers/platform/deploy-buttons/
 */
export const DEPLOY_SCRIPT = 'wrangler d1 migrations apply DB --remote && wrangler deploy';

/** The secrets the button asks for, in order. Everything else is optional and set later with `wrangler secret put`. */
export const DEPLOY_SECRETS: readonly { name: string; comment: string }[] = [
  { name: 'SETUP_TOKEN', comment: 'Exactly 64 lower-case hex characters (openssl rand -hex 32). Opens /setup, where you create the GitHub App. Remove it afterwards.' },
  { name: 'SESSION_SECRET', comment: 'At least 32 random characters (openssl rand -hex 32). Encrypts the dashboard sign-in cookie.' },
  { name: 'YOMORAI_CREDENTIALS_KEY', comment: 'Exactly 64 hex characters (openssl rand -hex 32). Encrypts the GitHub App credentials stored in D1. Keep a copy.' },
];

/** Shown next to each binding by the button (`cloudflare.bindings` in package.json). */
export const BINDING_DESCRIPTIONS: Readonly<Record<string, string>> = {
  DB: 'D1 database: reviews, findings, evidence records, the audit log, configuration and the encrypted GitHub App credentials.',
  EVIDENCE: 'R2 bucket: screenshots, DOM snapshots and other evidence, content-addressed and written once.',
  REPO_AGENT: 'Durable Object, one per repository: the single writer of review state and approvals.',
  LEDGER: 'Durable Object, one per GitHub App installation: the spend ledger.',
  BATCH_RUNNER: 'Durable Object, one per scenario batch: runs browser work outside the review workflow.',
  REVIEW_WORKFLOW: 'Workflow, one instance per review.',
  PLACEMENT_PROBE: 'Workflow, one step: the operator placement check (/healthz/placement) starts it to see where Workflow steps run.',
  BROWSER: 'Browser Run: the browsers that open production and the preview.',
  AI: 'Workers AI: the default models when a repository configures none.',
  ASSETS: 'The dashboard.',
  SETUP_TOKEN: DEPLOY_SECRETS[0]!.comment,
  SESSION_SECRET: DEPLOY_SECRETS[1]!.comment,
  YOMORAI_CREDENTIALS_KEY: DEPLOY_SECRETS[2]!.comment,
};

type Json = Record<string, unknown>;

/**
 * apps/worker/wrangler.jsonc as the deploy package needs it: the prebuilt
 * bundle instead of sources, the dashboard from `public/`, and no container.
 * Without the container the `PERF_RUNNER` binding goes too, so performance
 * analysis runs only against a runner set with PERF_RUNNER_URL. The class
 * stays exported and in the Durable Object migrations, which must not change.
 */
export function deployWranglerConfig(source: Json): Json {
  const { $schema: _schema, build: _build, rules: _rules, keep_names: _keepNames, containers: _containers, main: _main, ...rest } = source;
  const assets = { ...(source.assets as Json), directory: 'public' };
  const durable = source.durable_objects as { bindings: { name: string; class_name: string }[] };
  // The binding keeps the Worker's default `database_id` (all zeros). The deploy-button documentation: "To ensure
  // successful deployment, please make sure your source repository includes default values for resource names,
  // resource IDs and any other properties for each binding", and "During deployment, Cloudflare will provision any
  // necessary resources and update the Wrangler configuration where applicable" (for "newly created resources (e.g.
  // database IDs and namespace IDs)"). https://developers.cloudflare.com/workers/platform/deploy-buttons/
  const d1 = (source.d1_databases as Json[]).map((db) => ({ ...db, migrations_dir: 'migrations' }));
  return {
    $schema: 'node_modules/wrangler/config-schema.json',
    ...rest,
    main: 'worker/index.js',
    // Already bundled by Wrangler from the monorepo; uploaded as is, with its text modules.
    no_bundle: true,
    base_dir: 'worker',
    find_additional_modules: true,
    rules: [
      { type: 'ESModule', globs: ['**/*.js'], fallthrough: false },
      { type: 'Text', globs: ['**/*.txt'], fallthrough: false },
    ],
    assets,
    d1_databases: d1,
    durable_objects: { ...durable, bindings: durable.bindings.filter((b) => b.name !== 'PERF_RUNNER') },
  };
}

/**
 * The package's manifest. It names no commit: the deploy-branch workflow skips a push when the package is
 * unchanged, and the commit it was built from is in that branch commit's message instead.
 */
export function deployPackageJson(input: { wranglerVersion: string }): Json {
  return {
    name: 'yomorai',
    // Fixed: the lockfile records the version, and a release must not make the committed lockfile stale.
    version: '0.0.0',
    private: true,
    license: 'MIT',
    type: 'module',
    description: 'Yomorai, self-hosted on Cloudflare: the deploy package built from github.com/shashikanth-a/yomorai.',
    scripts: { deploy: DEPLOY_SCRIPT },
    devDependencies: { wrangler: input.wranglerVersion },
    cloudflare: { bindings: Object.fromEntries(Object.entries(BINDING_DESCRIPTIONS).map(([name, description]) => [name, { description }])) },
  };
}

/** dotenv: each secret with an empty value, so the button asks for it instead of offering a default. */
export function devVarsExample(): string {
  return DEPLOY_SECRETS.map((s) => s.name + '= # ' + s.comment).join('\n') + '\n';
}

export const DEPLOY_README = `# Yomorai deploy package

Generated by \`scripts/build-deploy.ts\` in [shashikanth-a/yomorai](https://github.com/shashikanth-a/yomorai) on every
push to \`main\`. Do not edit it here: change the repository and the package is built again.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shashikanth-a/yomorai/tree/deploy)

1. Deploy with the button. It asks for three secrets (\`.dev.vars.example\` explains each), creates the D1 database and
   the R2 bucket, applies the migrations and deploys the Worker with the dashboard.
2. Open \`https://<your worker>/setup\`, enter \`SETUP_TOKEN\`, and create the GitHub App. Its credentials are stored in
   your D1 database, encrypted with \`YOMORAI_CREDENTIALS_KEY\`.
3. Install the App on your repositories and add a \`yomorai.config.yaml\`.

Not included: the Lighthouse container. See "One-click deploy" in
[docs/self-hosting.md](https://github.com/shashikanth-a/yomorai/blob/main/docs/self-hosting.md#one-click-deploy).
`;

const GITIGNORE = 'node_modules/\n.wrangler/\n.dev.vars\n';

/** Every file of the package that is written rather than copied, by path. */
export function generatedFiles(input: { wranglerSource: string; wranglerVersion: string }): Record<string, string> {
  const config = deployWranglerConfig(parseJsonc(input.wranglerSource) as Json);
  return {
    'wrangler.jsonc': '// Generated by scripts/build-deploy.ts from apps/worker/wrangler.jsonc. Holds no secrets and no account identifiers.\n' + JSON.stringify(config, null, 2) + '\n',
    'package.json': JSON.stringify(deployPackageJson(input), null, 2) + '\n',
    '.dev.vars.example': devVarsExample(),
    'README.md': DEPLOY_README,
    '.gitignore': GITIGNORE,
  };
}

/** The D1 migration files, copied unchanged: Wrangler records each by name. */
export const migrationFileNames = (dir: string = join(root, 'apps', 'worker', 'migrations')): string[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

/** The committed lockfile of the deploy package. */
export const LOCKFILE = join(root, 'scripts', 'deploy-package-lock.json');

/** The Wrangler this repository installs: the deploy package pins the same version. */
export const installedWranglerVersion = (): string => (JSON.parse(readFileSync(join(root, 'node_modules', 'wrangler', 'package.json'), 'utf8')) as { version: string }).version;

/** Why the committed lockfile does not fit `pkg`, or null. */
export function lockfileProblem(
  lock: { lockfileVersion?: number; packages?: Record<string, { version?: string; devDependencies?: Record<string, string>; integrity?: string }> },
  pkg: Json,
): string | null {
  const wanted = (pkg.devDependencies as Record<string, string>).wrangler;
  if ((lock.lockfileVersion ?? 0) < 3) return 'lockfile version ' + String(lock.lockfileVersion) + ' (need 3)';
  if (lock.packages?.['']?.devDependencies?.wrangler !== wanted) return 'it pins wrangler ' + String(lock.packages?.['']?.devDependencies?.wrangler) + ', the package wants ' + wanted;
  if (lock.packages?.['node_modules/wrangler']?.version !== wanted) return 'it resolves wrangler ' + String(lock.packages?.['node_modules/wrangler']?.version);
  const unpinned = Object.entries(lock.packages ?? {}).filter(([path, entry]) => path !== '' && !entry.integrity && !path.includes('node_modules/.bin'));
  if (unpinned.length > 0) return unpinned[0]![0] + ' has no integrity hash';
  return null;
}

function writeLockfile(): void {
  const dir = mkdtempSync(join(tmpdir(), 'yomorai-deploy-lock-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(deployPackageJson({ wranglerVersion: installedWranglerVersion() }), null, 2) + '\n');
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' });
    cpSync(join(dir, 'package-lock.json'), LOCKFILE);
    console.log('wrote ' + LOCKFILE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function build(out: string): void {
  const wranglerVersion = installedWranglerVersion();
  const lockText = readFileSync(LOCKFILE, 'utf8');
  const problem = lockfileProblem(JSON.parse(lockText) as Parameters<typeof lockfileProblem>[0], deployPackageJson({ wranglerVersion }));
  if (problem) throw new Error('scripts/deploy-package-lock.json is stale (' + problem + '); run `pnpm build:deploy --lock`.');

  execFileSync('pnpm', ['--filter', '@yomorai/web', 'build'], { cwd: root, stdio: 'inherit' });
  const bundle = mkdtempSync(join(tmpdir(), 'yomorai-worker-'));
  try {
    // The dry run bundles exactly what `wrangler deploy` would upload, without an account.
    execFileSync(join(root, 'node_modules', '.bin', 'wrangler'), ['deploy', '--dry-run', '--outdir', bundle, '--containers-rollout=none'], {
      cwd: join(root, 'apps', 'worker'),
      stdio: 'inherit',
    });
    rmSync(out, { recursive: true, force: true });
    mkdirSync(join(out, 'worker'), { recursive: true });
    for (const file of readdirSync(bundle)) if (file.endsWith('.js') || file.endsWith('.txt')) cpSync(join(bundle, file), join(out, 'worker', file));
  } finally {
    rmSync(bundle, { recursive: true, force: true });
  }
  cpSync(join(root, 'apps', 'web', 'dist'), join(out, 'public'), { recursive: true });
  mkdirSync(join(out, 'migrations'));
  for (const file of migrationFileNames()) cpSync(join(root, 'apps', 'worker', 'migrations', file), join(out, 'migrations', file));
  const files = generatedFiles({ wranglerSource: readFileSync(join(root, 'apps', 'worker', 'wrangler.jsonc'), 'utf8'), wranglerVersion });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(out, path), text);
  writeFileSync(join(out, 'package-lock.json'), lockText);
  console.log('deploy package written to ' + out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const at = process.argv.indexOf('--out');
  if (process.argv.includes('--lock')) writeLockfile();
  else build(at > 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]!) : join(root, 'dist', 'deploy'));
}
