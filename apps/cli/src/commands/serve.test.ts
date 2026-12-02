import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dashboardDir, dashboardLink } from './serve.ts';

describe('serve', () => {
  it('[CLI-006] finds the first built dashboard: beside the bundle before the clone', () => {
    const root = mkdtempSync(join(tmpdir(), 'yomorai-dash-'));
    try {
      const empty = join(root, 'empty') + '/';
      const built = join(root, 'web') + '/';
      const other = join(root, 'other') + '/';
      for (const d of [empty, built, other]) mkdirSync(d);
      writeFileSync(built + 'index.html', '<div id="root"></div>');
      writeFileSync(other + 'index.html', '<div id="root"></div>');
      expect(dashboardDir([pathToFileURL(empty), pathToFileURL(built), pathToFileURL(other)])).toBe(built);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('[CLI-006] reports no dashboard when none is built, so the API runs alone with a note', () => {
    const root = mkdtempSync(join(tmpdir(), 'yomorai-dash-'));
    try {
      expect(dashboardDir([pathToFileURL(root + '/')])).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('[CLI-006] links to the cookie sign-in, on a reachable address', () => {
    expect(dashboardLink('http://127.0.0.1:4319', 'a b')).toBe('http://127.0.0.1:4319/?token=a%20b');
    expect(dashboardLink('http://0.0.0.0:4319', 't')).toBe('http://127.0.0.1:4319/?token=t');
    expect(dashboardLink('http://[::]:4319', 't')).toBe('http://127.0.0.1:4319/?token=t');
  });
});
