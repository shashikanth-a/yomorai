/**
 * apps/github-action/action.yml, generated from the action.yml at the repository root (which GitHub Marketplace
 * lists): the same action, used as `owner/yomorai/apps/github-action@ref`, the path v0.0.1 published. Its paths
 * are relative to apps/github-action instead of the repository root.
 *
 *   tsx scripts/action-twin.ts     writes it; a test checks it is up to date
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function twinOfRootAction(root: string): string {
  const header = '# GENERATED from the action.yml at the repository root by scripts/action-twin.ts: edit that one.\n';
  return (
    header +
    root
      .replace(/\$\{\{ github\.action_path \}\}\/apps\/github-action/g, '${{ github.action_path }}')
      .replace(/working-directory: \$\{\{ github\.action_path \}\}\n(\s+run: \|\n\s+npx --yes pnpm)/g, 'working-directory: ${{ github.action_path }}/../..\n$1')
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = new URL('..', import.meta.url);
  writeFileSync(new URL('apps/github-action/action.yml', dir), twinOfRootAction(readFileSync(new URL('action.yml', dir), 'utf8')));
}
