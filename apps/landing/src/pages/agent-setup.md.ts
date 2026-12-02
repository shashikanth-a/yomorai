import type { APIRoute } from 'astro';
import text from '../../../../docs/agent-setup.md?raw';

/**
 * The setup instructions a coding agent follows (docs/agent-setup.md), as Markdown, with this build's site in
 * place of the default one. The setup prompt on the landing page points here. The frontmatter is for the docs
 * site; an agent gets a plain heading instead.
 */
export function agentSetup(markdown: string, site: URL | undefined): string {
  const fm = /^---\n([\s\S]*?)\n---\n+/.exec(markdown);
  const title = fm
    ? /^title:\s*(.+)$/m
        .exec(fm[1]!)?.[1]
        ?.trim()
        .replace(/^['"]|['"]$/g, '')
    : undefined;
  const body = fm ? `# ${title ?? 'Set up Yomorai'}\n\n${markdown.slice(fm[0].length)}` : markdown;
  return body.replaceAll('https://yomorai.com/', new URL('/', site).href);
}

export const GET: APIRoute = ({ site }) => new Response(agentSetup(text, site), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
