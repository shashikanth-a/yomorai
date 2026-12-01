import type { APIRoute } from 'astro';

/** The sitemap (LAND-007), at this build's site. */
export const GET: APIRoute = ({ site }) => {
  const url = (path: string) => `  <url><loc>${new URL(path, site).href}</loc></url>`;
  const body = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', url('/'), url('/tutorial/'), url('/llms.txt'), '</urlset>', ''].join('\n');
  return new Response(body, { headers: { 'content-type': 'application/xml; charset=utf-8' } });
};
