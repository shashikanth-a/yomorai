import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./check-boundaries.mjs', import.meta.url));
const run = (root: string) => spawnSync(process.execPath, [script, root], { encoding: 'utf8' });

describe('dependency boundaries', () => {
  it('[DEPLOYOPS-003] rejects a Cloudflare import inside a core package', () => {
    const r = run(fileURLToPath(new URL('./fixtures/violations', import.meta.url)));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('imports "cloudflare:workers"');
    expect(r.stderr).toContain('core may depend only on');
  });

  it('[DEPLOYOPS-003] rejects a value import of the full schemas in the dashboard, which keeps zod out of its main bundle', () => {
    const r = run(fileURLToPath(new URL('./fixtures/violations', import.meta.url)));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('apps/web/src/heavy.ts: imports values from "@yomorai/schemas"');
    expect(r.stderr).toContain('apps/web/src/deep.ts: imports values from "@yomorai/schemas/src/review.ts"');
  });

  it('[DEPLOYOPS-003] passes on the real repository', () => {
    const r = run(fileURLToPath(new URL('..', import.meta.url)));
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
