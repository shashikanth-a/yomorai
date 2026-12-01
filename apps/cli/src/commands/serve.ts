import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { createLocalEngine } from '@yomorai/adapters-node';
import { YomoraiError } from '@yomorai/schemas';
import { envSecrets, LOCAL_REPOSITORY, modelsFromConfig } from '../local.ts';
import { loadLighthouse, loadLocalServer } from '../optional.ts';
import { dataDirFor, findConfigFile, readConfigFile, readProject } from '../project.ts';
import type { Ctx } from './context.ts';

/**
 * The built dashboard: `web/` beside the bundle in the npm package, or apps/web/dist in a clone (after
 * `pnpm --filter @yomorai/web build`). Null when neither exists; the API then runs without it.
 */
export function dashboardDir(candidates = [new URL('./web/', import.meta.url), new URL('../../../web/dist/', import.meta.url)]): string | null {
  for (const url of candidates) {
    const dir = fileURLToPath(url);
    if (existsSync(dir + 'index.html')) return dir;
  }
  return null;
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
        repository: readProject(io).repository ?? LOCAL_REPOSITORY,
        config: loaded.config,
        configVersion: loaded.version,
        dataDir: dataDirFor(io, flags.dataDir),
        models: picked.models,
        secretValues: picked.secretValues,
        performance: (await loadLighthouse()).provider,
        secrets: envSecrets(io.env),
      });
      const staticDir = dashboardDir();
      const server = await start({ engine, ...(port === undefined ? {} : { port }), host: flags.host, ...(staticDir ? { staticDir } : {}) });
      // The token is generated for this run and shown once, to the person who started the server.
      // The dashboard reads the token from the URL fragment once, which never reaches the server or its logs.
      const dashboard = staticDir ? server.url.replace(/\/?$/, '/') + '#token=' + server.token : null;
      if (flags.json) io.stdout.write(JSON.stringify({ url: server.url, token: server.token, dashboard }, null, 2) + '\n');
      else {
        io.stdout.write('Yomorai is serving ' + dataDirFor(io, flags.dataDir) + '\n  URL:       ' + server.url + '\n  Token:     ' + server.token + '\n');
        io.stdout.write(dashboard ? '  Dashboard: ' + dashboard + '\n' : '');
        if (!staticDir) out.err('note: The dashboard is not built in this installation; the API is available. In a clone: pnpm --filter @yomorai/web build.');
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
