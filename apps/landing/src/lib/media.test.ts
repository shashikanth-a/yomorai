import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { MEDIA_FILES, PRODUCTION_MEDIA_BASE, mediaUrls } from './media';

describe('media base', () => {
  it('[LAND-010] no base, or a blank one, means no videos', () => {
    expect(mediaUrls(undefined)).toBeNull();
    expect(mediaUrls(null)).toBeNull();
    expect(mediaUrls('')).toBeNull();
    expect(mediaUrls('   ')).toBeNull();
  });

  it('[LAND-010] every file comes from the one configured base', () => {
    for (const base of ['https://media.example/landing', 'https://media.example/landing/']) {
      const m = mediaUrls(base)!;
      expect(m.origin).toBe('https://media.example');
      for (const [k, name] of Object.entries(MEDIA_FILES)) expect(m[k as keyof typeof MEDIA_FILES]).toBe(`https://media.example/landing/${name}`);
    }
    const local = mediaUrls('/media')!;
    expect(local.origin).toBeNull();
    expect(local.explainer1080).toBe('/media/yomorai-explainer-1080p.mp4');
  });

  it('[LAND-010] a base that is not an http(s) URL or a site path fails the build', () => {
    for (const bad of ['media.example/landing', 'javascript:alert(1)', 'ftp://media.example/', '//media.example/', 'https://user:pw@media.example/', 'https://media.example/?v=1']) {
      expect(() => mediaUrls(bad), bad).toThrow(/PUBLIC_MEDIA_BASE/);
    }
  });

  it('[LAND-010] the deploy build points at the production media host, which the build accepts', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['deploy:pages']).toContain(`PUBLIC_MEDIA_BASE=\${PUBLIC_MEDIA_BASE:-${PRODUCTION_MEDIA_BASE}}`);
    expect(mediaUrls(PRODUCTION_MEDIA_BASE)!.origin).toBe('https://media.yomorai.com');
  });
});
