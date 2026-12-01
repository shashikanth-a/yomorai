import type { APIRoute } from 'astro';

/** robots.txt (LAND-007): everything is public, for search engines and agents alike; the sitemap at this build's site. */
export const GET: APIRoute = ({ site }) => new Response(`User-agent: *\nAllow: /\n\nSitemap: ${new URL('/sitemap.xml', site).href}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
