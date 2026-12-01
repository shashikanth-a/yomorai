/**
 * Builds the `yomorai` npm package into dist/npm/yomorai:
 *
 *   npx yomorai review ...      the command-line interface (apps/cli)
 *   npx yomorai mcp             the MCP server for coding agents (apps/mcp), also `yomorai-mcp`
 *
 * The workspace packages are bundled in (they are TypeScript sources, never
 * published on their own). Packages that read their own files or start
 * browsers at run time stay dependencies: Playwright, Lighthouse and
 * chrome-launcher, axe-core and pixelmatch (injected into pages from their
 * installed files), TypeScript and @playwright/test (generated tests are type-checked against them), zod and
 * the MCP SDK. Their versions
 * are the ones the repository is tested with.
 *
 *   pnpm build:npm             build
 *   pnpm build:npm --pack      build, then `npm pack` it (a .tgz to install and try)
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'dist', 'npm', 'yomorai');
// The version the repository installs (node_modules/<name>/package.json; some packages do not export it).
const version = (name: string): string => (JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;

// zod and the MCP SDK stay installed too: bundled, zod's classes initialise out of order ("Class is not a
// constructor" when the MCP server starts).
const RUNTIME = ['playwright', '@playwright/test', 'lighthouse', 'chrome-launcher', 'axe-core', 'pixelmatch', 'typescript', 'zod', '@modelcontextprotocol/sdk'];
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string;
  engines: { node: string };
  repository: { type: string; url: string };
  homepage: string;
  bugs: { url: string };
};

rmSync(join(root, 'dist', 'npm'), { recursive: true, force: true }); // and any older tarball
mkdirSync(out, { recursive: true });

const bun = join(root, 'node_modules', '.bin', 'bun');
for (const [entry, name] of [
  ['apps/cli/src/main.ts', 'cli'],
  ['apps/mcp/src/main.ts', 'mcp'],
  // Lighthouse, loaded by the CLI when present (apps/cli/src/optional.ts).
  ['apps/perf-runner/src/lighthouse.ts', 'perf'],
] as const) {
  execFileSync(bun, ['build', join(root, entry), '--target=node', '--format=esm', '--outfile', join(out, `${name}.js`), ...RUNTIME.flatMap((p) => ['--external', p])], { cwd: root, stdio: 'inherit' });
}

// The dashboard, served by `yomorai serve` from web/ beside the bundle.
execFileSync(join(root, 'apps', 'web', 'node_modules', '.bin', 'vite'), ['build'], { cwd: join(root, 'apps', 'web'), stdio: 'inherit' });
cpSync(join(root, 'apps', 'web', 'dist'), join(out, 'web'), { recursive: true });

// `yomorai mcp` goes straight to the MCP server (no CLI to load first, a clean exit when the client closes);
// everything else, `install-browser` included, is the CLI.
writeFileSync(
  join(out, 'bin.js'),
  `#!/usr/bin/env node
if (process.argv[2] === 'mcp') {
  process.argv.splice(2, 1);
  await import('./mcp.js');
} else await import('./cli.js');
`,
);
writeFileSync(join(out, 'mcp-bin.js'), "#!/usr/bin/env node\nawait import('./mcp.js');\n");
chmodSync(join(out, 'bin.js'), 0o755);
chmodSync(join(out, 'mcp-bin.js'), 0o755);

const pkg = {
  name: 'yomorai',
  version: rootPkg.version,
  description: 'Intent-aware frontend pull-request reviews: compares the preview deployment with production in real browsers, and tells intended changes from regressions.',
  license: 'MIT',
  type: 'module',
  bin: { yomorai: 'bin.js', 'yomorai-mcp': 'mcp-bin.js' },
  files: ['bin.js', 'mcp-bin.js', 'cli.js', 'mcp.js', 'perf.js', 'web', 'README.md', 'LICENSE'],
  engines: { node: rootPkg.engines.node },
  // The repository's own package.json is the one place these are kept.
  repository: rootPkg.repository,
  homepage: rootPkg.homepage,
  bugs: rootPkg.bugs,
  keywords: ['code-review', 'pull-request', 'visual-regression', 'playwright', 'accessibility', 'mcp', 'frontend'],
  // The MCP Registry verifies that this package belongs to the server it lists (server.json at the repository root).
  mcpName: (JSON.parse(readFileSync(join(root, 'server.json'), 'utf8')) as { name: string }).name,
  dependencies: Object.fromEntries(RUNTIME.map((p) => [p, version(p)])),
};
writeFileSync(join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
copyFileSync(join(root, 'apps', 'cli', 'NPM_README.md'), join(out, 'README.md'));

process.stdout.write(`built ${pkg.name}@${pkg.version} in ${out}\n`);
if (process.argv.includes('--pack')) execFileSync('npm', ['pack', '--pack-destination', join(root, 'dist', 'npm')], { cwd: out, stdio: 'inherit' });
