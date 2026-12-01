import type { APIRoute } from 'astro';
import { DEFAULT_REPO_URL } from '../../lib/repo.ts';

/** RFC 9116 security.txt (LAND-007): reports go to the repository's private vulnerability reporting. */
export const GET: APIRoute = ({ site }) => {
  const repo = import.meta.env.PUBLIC_REPO_URL || DEFAULT_REPO_URL;
  const expires = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 1)).toISOString();
  const lines = [
    `Contact: ${repo}/security/advisories/new`,
    `Policy: ${repo}/blob/main/SECURITY.md`,
    'Preferred-Languages: en',
    `Canonical: ${new URL('/.well-known/security.txt', site).href}`,
    `Expires: ${expires}`,
    '',
  ];
  return new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
