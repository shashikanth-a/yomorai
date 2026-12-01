import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url);
const json = <T>(path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8')) as T;

describe('release metadata', () => {
  const pkg = json<{ version: string }>('package.json');
  const server = json<{ name: string; description: string; version: string; packages: { identifier: string; version: string; packageArguments: { value: string }[] }[] }>('server.json');

  it('[VERIFY-007] the MCP Registry entry lists the version the release publishes to npm', () => {
    expect(server.version).toBe(pkg.version);
    for (const p of server.packages) expect(p.version).toBe(pkg.version);
  });

  it('[VERIFY-007] the MCP Registry entry names the npm package and its mcp command, within the registry limits', () => {
    expect(server.name).toMatch(/^io\.github\.shashikanth-a\/[a-z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.packages[0]).toMatchObject({ identifier: 'yomorai', packageArguments: [{ value: 'mcp' }] });
  });
});
