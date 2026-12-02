import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { createLocalEngine } from '@yomorai/adapters-node';
import { YomoraiError } from '@yomorai/schemas';
import { envSecrets, LOCAL_REPOSITORY, modelsFromConfig } from '../local.ts';
import { loadLighthouse, loadLocalServer } from '../optional.ts';
import { localRepository } from '../git.ts';
import { dataDirFor, findConfigFile, readConfigFile } from '../project.ts';
import type { Ctx } from './context.ts';

/**
 * The built dashboard: `web/` beside the bundle in the npm package, or apps/web/dist when running from the
 * sources of a clone (after `pnpm --filter @yomorai/web build`). The clone's path is only considered from the
 * sources: from the bundle it would point outside the package. Null when there is none; the API then runs alone.
 */
const FROM_SOURCES = fileURLToPath(import.meta.url).endsWith(join('apps', 'cli', 'src', 'commands', 'serve.ts'));
export function dashboardDir(candidates = FROM_SOURCES ? [new URL('../../../web/dist/', import.meta.url)] : [new URL('./web/', import.meta.url)]): string | null {
  for (const url of candidates) {
    const dir = fileURLToPath(url);
    if (existsSync(dir + 'index.html')) return dir;
  }
  return null;
}

/**
 * The link that opens the dashboard signed in: the server answers `/?token=…` by setting an HttpOnly cookie
 * and redirecting to `/` (packages/adapters-node/src/server.ts). An unspecified bind address becomes 127.0.0.1.
 */
export function dashboardLink(serverUrl: string, token: string): string {
  const url = new URL(serverUrl);
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = '127.0.0.1';
  url.pathname = '/';
  url.search = '?token=' + encodeURIComponent(token);
  return url.href;
}

export function registerServe(program: Command, ctx: Ctx): void {
  program
    .command('serve')
    .description('Start the local API server and dashboard for the local data directory')
    .option('--port <port>', 'port to listen on (default: 4319; 0 picks a free port)')
    .option('--host <host>', 'address to bind', '127.0.0.1')
    .option('--data-dir <dir>', 'local data directory (default: .yomorai/data)')
    .option('--config <path>', 'configuration file')
    .option('--json', 'machine-readable output')
    .action(async (flags: { port?: string; host: string; dataDir?: string; config?: string; json?: boolean }) => {
      const { io, out } = ctx;
      const start = await loadLocalServer();
      if (!start)
        throw new YomoraiError(
          'invalid_config',
          'The local API server is not available in this installation (the server module of packages/adapters-node could not be loaded). Use `yomorai status`, `findings` and `evidence export` to read local reviews.',
        );
      const port = flags.port === undefined ? undefined : Number(flags.port);
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new YomoraiError('invalid_input', '--port takes a port number.');
      const configPath = findConfigFile(io, flags.config);
      if (!configPath) throw new YomoraiError('invalid_config', 'No configuration file found; run `yomorai init` first.');
      const loaded = await readConfigFile(configPath);
      const notes: string[] = [];
      const picked = await modelsFromConfig(loaded.config, io, notes);
      const engine = await createLocalEngine({
        // CLI-010: the repository local reviews are recorded under (the linked project's, else the one git names).
        repository: await localRepository(io),
        config: loaded.config,
        configVersion: loaded.version,
        dataDir: dataDirFor(io, flags.dataDir),
        models: picked.models,
        secretValues: picked.secretValues,
        performance: (await loadLighthouse()).provider,
        secrets: envSecrets(io.env),
      });
      const staticDir = dashboardDir();
      // Reviews recorded as `local/review` before CLI-010 stay listed, read-only.
      const server = await start({ engine, ...(port === undefined ? {} : { port }), host: flags.host, ...(staticDir ? { staticDir } : {}), readOnlyRepositories: [LOCAL_REPOSITORY] });
      // The token is generated for this run and shown once, to the person who started the server.
      const dashboard = staticDir ? dashboardLink(server.url, server.token) : null;
      if (!staticDir) out.err('note: The dashboard is not built in this installation; the API is available. In a clone: pnpm --filter @yomorai/web build.');
      if (flags.json) io.stdout.write(JSON.stringify({ url: server.url, token: server.token, dashboard }, null, 2) + '\n');
      else {
        io.stdout.write('Yomorai is serving ' + dataDirFor(io, flags.dataDir) + '\n  URL:       ' + server.url + '\n  Token:     ' + server.token + '\n');
        io.stdout.write(dashboard ? '  Dashboard: ' + dashboard + '\n' : '');
        for (const n of notes) out.err('note: ' + n);
        out.err('Press Ctrl+C to stop.');
      }
      await new Promise<void>((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
      await server.close();
      await engine.close();
    });
}
