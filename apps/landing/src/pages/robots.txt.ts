import type { APIRoute } from 'astro';

/**
 * robots.txt (LAND-007): everything is public, for search engines and agents alike. The sitemap is the one Astro
 * generates (sitemap-index.xml, through Starlight's sitemap integration), from this build's site.
 */
export const GET: APIRoute = ({ site }) =>
  new Response(`User-agent: *\nAllow: /\n\nSitemap: ${new URL('/sitemap-index.xml', site).href}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
