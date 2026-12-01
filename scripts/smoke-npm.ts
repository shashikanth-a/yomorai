/**
 * Installs the packed `yomorai` package (pnpm build:npm --pack) into an empty
 * project, as a user would, and checks what it promises: the CLI starts, the
 * MCP server answers initialize and lists its tools, and `doctor` finds the
 * Lighthouse runner the package ships.
 *
 *   pnpm build:npm --pack && tsx scripts/smoke-npm.ts [--install-browser]
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
const tarball = `yomorai-${version}.tgz`;
if (!readdirSync(join(root, 'dist', 'npm')).includes(tarball)) throw new Error(`no dist/npm/${tarball}: run pnpm build:npm --pack first`);

const dir = mkdtempSync(join(tmpdir(), 'yomorai-smoke-'));
const fail = (what: string): never => {
  throw new Error('smoke: ' + what);
};
try {
  writeFileSync(join(dir, 'package.json'), '{"name":"smoke","private":true}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', join(root, 'dist', 'npm', tarball)], { cwd: dir, stdio: 'inherit' });
  const bin = join(dir, 'node_modules', '.bin', 'yomorai');
  const run = (...args: string[]) => execFileSync(bin, args, { cwd: dir, encoding: 'utf8' });

  const printed = run('--version').trim();
  if (printed !== version) fail(`--version printed ${JSON.stringify(printed)}, expected ${version}`);
  if (!run('--help').includes('review')) fail('--help does not list review');
  process.stdout.write(`cli ${printed}: ok\n`);

  // CI starts without a browser: install-browser must fetch the build the package's Playwright launches.
  if (process.argv.includes('--install-browser')) {
    execFileSync(bin, ['install-browser'], { cwd: dir, stdio: 'inherit' });
    process.stdout.write('install-browser: ok\n');
  }

  // doctor exits 1 when a check fails (no browser installed, for example); its JSON is what matters here.
  let doctor: string;
  try {
    doctor = run('doctor', '--json');
  } catch (error) {
    doctor = String((error as { stdout?: string }).stdout ?? '');
  }
  const checks = (JSON.parse(doctor) as { checks?: { name: string; status: string; reason?: string }[] }).checks ?? [];
  const lighthouse = checks.find((c) => c.name === 'lighthouse');
  if (lighthouse?.status !== 'pass') fail('doctor does not find the Lighthouse runner: ' + JSON.stringify(lighthouse ?? checks));
  process.stdout.write('lighthouse runner: found\n');
  // After install-browser, the package's own Playwright must launch the browser it installed.
  if (process.argv.includes('--install-browser')) {
    const chromium = checks.find((c) => c.name === 'chromium');
    if (chromium?.status !== 'pass') fail('Chromium does not launch after install-browser: ' + JSON.stringify(chromium ?? checks));
    process.stdout.write(`chromium: ${chromium?.reason ?? 'launches'}\n`);
  }

  const tools = await new Promise<string[]>((resolve, reject) => {
    const child = spawn(bin, ['mcp'], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => void (err = (err + chunk.toString('utf8')).slice(-4000)));
    // A server that dies at start-up fails at once, with its own output.
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`smoke: the MCP server exited (${signal ?? code}) before listing its tools:\n${err}`));
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('smoke: the MCP server did not answer within 30 s:\n' + err));
    }, 30_000);
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      for (const line of out.split('\n')) {
        try {
          const m = JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } };
          if (m.id === 2 && m.result?.tools) {
            clearTimeout(timer);
            child.kill();
            resolve(m.result.tools.map((t) => t.name));
          }
        } catch {
          // partial line
        }
      }
    });
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
  if (!tools.includes('verify_change')) fail('the MCP server does not list verify_change: ' + tools.join(', '));
  process.stdout.write(`mcp: ${tools.length} tools, verify_change among them\n`);

  // `serve` (after `init`) serves the dashboard and prints a link that opens it with the token.
  run('init');
  const served = await new Promise<{ url: string; dashboard: string | null }>((done, reject) => {
    const child = spawn(bin, ['serve', '--port', '0', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    const timer = setTimeout(() => (child.kill(), reject(new Error('smoke: serve printed no address within 30 s; stderr: ' + stderr))), 30_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`smoke: serve exited (${code}) before answering; stderr: ${stderr}`));
    });
    child.stdout.on('data', (b: Buffer) => {
      text += b.toString();
      try {
        const info = JSON.parse(text) as { url: string; dashboard: string | null };
        clearTimeout(timer);
        void fetch(info.url + '/')
          .then(async (res) => {
            const html = await res.text();
            child.kill();
            if (!res.ok || !html.includes('<div id="root"')) reject(new Error(`smoke: serve answered / with ${res.status}, not the dashboard`));
            else done(info);
          })
          .catch((e: unknown) => (child.kill(), reject(e)));
      } catch {}
    });
  });
  if (!served.dashboard?.includes('/?token=')) fail('serve printed no dashboard link: ' + JSON.stringify(served));
  process.stdout.write('serve: the dashboard loads\n');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
