/**
 * `yomorai serve` from the sources, in a fresh project: the API starts and, when the dashboard is built,
 * the printed link signs the browser in with an HttpOnly cookie and `/` serves the dashboard (CLI-006).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/program.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yomorai-serve-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('yomorai serve', () => {
  it('[CLI-006] starts the API, and its printed link opens the dashboard signed in (or says it is not built)', async () => {
    const sink = { write: () => true };
    expect(await runCli(['init'], { stdout: sink, stderr: sink, env: { HOME: join(dir, 'home') }, cwd: dir, fetch })).toBe(0);
    const child = spawn('node', [join(root, 'apps', 'cli', 'src', 'bin.ts'), 'serve', '--port', '0', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = '';
      let err = '';
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      const info = await new Promise<{ url: string; token: string; dashboard: string | null }>((done, reject) => {
        const timer = setTimeout(() => reject(new Error('serve printed nothing within 60 s: ' + err)), 60_000);
        child.on('exit', (code) => reject(new Error(`serve exited (${code}): ${err}`)));
        child.stdout.on('data', (b: Buffer) => {
          out += b.toString();
          try {
            done(JSON.parse(out));
            clearTimeout(timer);
          } catch {}
        });
      });
      // The API answers with the token, whatever the dashboard.
      const api = await fetch(info.url + '/api/me', { headers: { authorization: 'Bearer ' + info.token } });
      expect(api.status).toBe(200);
      if (info.dashboard === null) {
        await new Promise((r) => setTimeout(r, 300));
        expect(err).toContain('The dashboard is not built');
        return;
      }
      expect(info.dashboard).toBe(info.url.replace(/\/?$/, '/') + '?token=' + info.token);
      const signIn = await fetch(info.dashboard, { redirect: 'manual' });
      expect(signIn.status).toBe(302);
      expect(signIn.headers.get('location')).toBe('/');
      const cookie = signIn.headers.get('set-cookie') ?? '';
      expect(cookie).toContain('HttpOnly');
      const page = await fetch(info.url + '/', { headers: { cookie: cookie.split(';')[0]! } });
      expect(await page.text()).toContain('<div id="root"');
      const wrong = await fetch(info.url + '/?token=wrong', { redirect: 'manual' });
      expect(wrong.status).toBe(401);
    } finally {
      child.kill();
    }
  }, 90_000);
});
