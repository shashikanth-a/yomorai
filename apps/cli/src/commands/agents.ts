import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { YomoraiError } from '@yomorai/schemas';
import { EXIT, CliExit } from '../io.ts';
import { loadFirst } from '../optional.ts';
import type { Ctx } from './context.ts';

export function registerMcp(program: Command, _ctx: Ctx): void {
  program
    .command('mcp')
    .description('Start the MCP server for coding agents on stdio (YOMORAI_URL and YOMORAI_TOKEN select the remote backend)')
    .action(async () => {
      // From the npm package: mcp.js beside the bundle. From a clone: the MCP application's entry.
      const found = await loadFirst(['./mcp.js', '../../mcp/src/main.ts']);
      if (!found.mod) throw new YomoraiError('invalid_config', 'The MCP server could not be started: ' + (found.error ?? 'it is not part of this installation') + '.');
      // The server owns stdin and stdout; the command ends when the client closes the connection.
      await new Promise<void>((resolve) => process.stdin.once('close', resolve).once('end', resolve));
    });
}

export function registerInstallBrowser(program: Command, ctx: Ctx): void {
  program
    .command('install-browser')
    .description('Install the Chromium build that the Playwright version reviews run with expects (once per machine)')
    .option('--with-deps', 'also install the system libraries Chromium needs (Linux; may ask for sudo)')
    .action((flags: { withDeps?: boolean }) => {
      // cli.js is not in Playwright's exports; it sits beside its package.json.
      const cli = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
      const r = spawnSync(process.execPath, [cli, 'install', ...(flags.withDeps ? ['--with-deps'] : []), 'chromium'], { stdio: 'inherit', env: ctx.io.env as NodeJS.ProcessEnv });
      if (r.error) throw new YomoraiError('browser_unavailable', 'Could not start the Playwright installer: ' + r.error.message);
      if (r.status !== 0) throw new CliExit(EXIT.incomplete, 'The Playwright installer ' + (r.signal ? 'was stopped by ' + r.signal : 'exited with ' + r.status) + '; its output is above.');
    });
}
