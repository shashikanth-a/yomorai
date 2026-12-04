/**
 * The repository's docs/ published on the site (LAND-008): copied into src/content/docs, where Starlight renders
 * them, before every build. The Markdown in docs/ stays plain so it also reads on GitHub:
 * - a page's title is its frontmatter title or else its first `# ` heading (then removed, since Starlight
 *   prints the title);
 * - a link to another published page goes to that page on the site; a link to anything else in the
 *   repository (design notes, examples, source) goes to GitHub.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

/** Published pages: repository path → site path. Everything else in docs/ is internal. */
export const PUBLISHED: Readonly<Record<string, string>> = {
  'docs/tutorial.md': '/tutorial/',
  'docs/README.md': '/docs/',
  'docs/quick-start.md': '/docs/quick-start/',
  'docs/agent-setup.md': '/docs/agent-setup/',
  'docs/concepts.md': '/docs/concepts/',
  'docs/cli.md': '/docs/cli/',
  'docs/configuration.md': '/docs/configuration/',
  'docs/github-action.md': '/docs/github-action/',
  'docs/mcp.md': '/docs/mcp/',
  'docs/self-hosting.md': '/docs/self-hosting/',
  'docs/providers.md': '/docs/providers/',
  'docs/models.md': '/docs/models/',
  'docs/observability.md': '/docs/observability/',
  'docs/troubleshooting.md': '/docs/troubleshooting/',
  'docs/security.md': '/docs/security/',
  'docs/security/threat-model.md': '/docs/security/threat-model/',
  'docs/architecture.md': '/docs/architecture/',
  'docs/verification.md': '/docs/verification/',
  'docs/status.md': '/docs/status/',
};

/** Short sidebar labels; a page's own title is used where none is given. */
const LABELS: Readonly<Record<string, string>> = {
  'docs/tutorial.md': 'Tutorial',
  'docs/README.md': 'Overview',
  'docs/agent-setup.md': 'Agent setup',
  'docs/quick-start.md': 'Sample shop walkthrough',
  'docs/self-hosting.md': 'Self-hosting on Cloudflare',
  'docs/cli.md': 'CLI',
  'docs/configuration.md': 'Configuration',
  'docs/security/threat-model.md': 'Threat model',
  'docs/security.md': 'Security model',
  'docs/status.md': 'Status and limitations',
};

/** Folders whose files are copied beside the pages, for relative images. */
const ASSET_DIRS = ['docs/tutorial'];

/** Where a published page lands under src/content/docs (its site path, as a file). */
const contentFile = (site: string) => (site === '/docs/' ? 'docs/index.md' : site.replace(/^\//, '').replace(/\/$/, '') + '.md');

/** Rewrites one page: title into frontmatter, links to the site or to GitHub. Exported for tests. */
export function toStarlight(path: string, markdown: string, repo: string): string {
  let body = markdown;
  let front = '';
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(body);
  if (fm) {
    front = fm[1]!;
    body = body.slice(fm[0].length);
  }
  if (!/^title:/m.test(front)) {
    const h1 = /^# (.+)\n+/m.exec(body);
    if (!h1) throw new Error(`${path} has no title: give it a frontmatter title or a "# " heading`);
    front = `title: ${JSON.stringify(h1[1]!.trim())}\n` + front;
    body = body.slice(0, h1.index) + body.slice(h1.index + h1[0].length);
  }
  if (LABELS[path] && !/^sidebar:/m.test(front)) front += `\nsidebar:\n  label: ${JSON.stringify(LABELS[path])}`;
  const dir = posix.dirname(path);
  body = body.replace(/\]\((?!https?:|mailto:|#)([^)\s]+)\)/g, (whole, target: string) => {
    const [file, anchor] = target.split('#') as [string, string | undefined];
    const resolved = posix.normalize(posix.join(dir, file));
    const hash = anchor ? '#' + anchor : '';
    if (PUBLISHED[resolved]) return `](${PUBLISHED[resolved]}${hash})`;
    if (ASSET_DIRS.some((d) => resolved.startsWith(d + '/'))) return whole; // copied beside the page
    if (resolved.startsWith('..')) return whole;
    const kind = /\.[a-z0-9]+$/i.test(resolved) ? 'blob' : 'tree';
    return `](${repo}/${kind}/main/${resolved.replace(/\/$/, '')}${hash})`;
  });
  return `---\n${front.trim()}\n---\n\n${body.trimStart()}`;
}

/** Copies every published page (and its assets) into `<landing>/src/content/docs`. */
export function syncDocs(repoRoot: string, landingRoot: string, repo: string): void {
  const out = join(landingRoot, 'src', 'content', 'docs');
  rmSync(out, { recursive: true, force: true });
  for (const [path, site] of Object.entries(PUBLISHED)) {
    const target = join(out, contentFile(site));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, toStarlight(path, readFileSync(join(repoRoot, path), 'utf8'), repo));
  }
  for (const d of ASSET_DIRS) {
    const from = join(repoRoot, d);
    if (!existsSync(from)) continue;
    // Pages land at their site path, so a page's relative assets keep the same relative path.
    const to = join(out, d.replace(/^docs\//, ''));
    mkdirSync(to, { recursive: true });
    for (const f of readdirSync(from)) copyFileSync(join(from, f), join(to, f));
  }
}
