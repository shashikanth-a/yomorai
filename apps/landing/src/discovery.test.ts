import { describe, expect, it } from 'bun:test';
import type { APIContext } from 'astro';
import { readFileSync } from 'node:fs';
import { GET as robots } from './pages/robots.txt.ts';
import { GET as sitemap } from './pages/sitemap.xml.ts';
import { GET as security } from './pages/.well-known/security.txt.ts';

const at = (site: string) => ({ site: new URL(site) }) as unknown as APIContext;
const body = async (r: Response | Promise<Response>) => (await r).text();

describe('discovery files', () => {
  it('[LAND-007] name only the build site, so a fork never points crawlers at another domain', async () => {
    const files = [await body(robots(at('https://fork.example'))), await body(sitemap(at('https://fork.example'))), await body(security(at('https://fork.example')))];
    for (const text of files) {
      expect(text).toContain('https://fork.example/');
      expect(text).not.toContain('yomorai.com');
    }
    expect(files[0]).toContain('Sitemap: https://fork.example/sitemap.xml');
    expect(files[1]).toContain('<loc>https://fork.example/</loc>');
    expect(files[2]).toMatch(/^Expires: \d{4}-\d\d-\d\dT/m);
  });

  it('[LAND-007] llms.txt names its site only through the address the build replaces', () => {
    const text = readFileSync(new URL('./llms.txt', import.meta.url), 'utf8');
    expect(text).toContain('https://yomorai.com');
    expect(text.match(/https?:\/\/[^\s)`]*yomorai\.com[^\s)`]*/g)!.every((u) => u.startsWith('https://yomorai.com'))).toBe(true);
  });
});
