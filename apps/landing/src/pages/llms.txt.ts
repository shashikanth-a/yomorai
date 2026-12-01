import type { APIRoute } from 'astro';
import text from '../llms.txt?raw';

/** llms.txt (LAND-007), with this build's site in place of the default one. */
export const GET: APIRoute = ({ site }) =>
  new Response(text.replaceAll('https://yomorai.com/', new URL('/', site).href).replaceAll('https://yomorai.com', new URL('/', site).origin), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
