import { defineConfig } from 'astro/config';
import preact from '@astrojs/preact';
import starlight from '@astrojs/starlight';
import { fileURLToPath } from 'node:url';
import { DEFAULT_REPO_URL } from './src/lib/repo.ts';
import { syncDocs } from './src/lib/docs.ts';

const repo = process.env.PUBLIC_REPO_URL || DEFAULT_REPO_URL;
// The repository's docs/ become the site's /tutorial/ and /docs/ pages before every build (src/lib/docs.ts).
syncDocs(fileURLToPath(new URL('../..', import.meta.url)), fileURLToPath(new URL('.', import.meta.url)), repo);

// Static output only. No adapters, no server. Starlight renders the tutorial and the docs from docs/.
export default defineConfig({
  // The canonical address: canonical and Open Graph URLs, the sitemap. PUBLIC_SITE_URL overrides it (a fork's site).
  site: process.env.PUBLIC_SITE_URL || 'https://yomorai.com',
  output: 'static',
  integrations: [
    preact(),
    starlight({
      title: 'Yomorai',
      logo: { src: './public/brand/mark-on-dark.svg', alt: '' },
      disable404Route: true,
      pagefind: false,
      social: [{ icon: 'github', label: 'GitHub', href: repo }],
      customCss: ['./src/styles/starlight.css'],
      components: { ThemeProvider: './src/components/starlight/ThemeProvider.astro', ThemeSelect: './src/components/starlight/ThemeSelect.astro' },
      expressiveCode: { themes: ['github-dark-default'] },
      // A code block wider than the page scrolls; keyboard users reach it (WCAG 2.1.1, axe scrollable-region-focusable).
      head: [{ tag: 'script', content: "addEventListener('DOMContentLoaded',()=>{for(const p of document.querySelectorAll('.expressive-code pre'))if(p.scrollWidth>p.clientWidth)p.tabIndex=0})" }],
      sidebar: [
        { slug: 'tutorial' },
        {
          label: 'Guides',
          items: [
            { slug: 'docs' },
            { slug: 'docs/agent-setup' },
            { slug: 'docs/quick-start' },
            { slug: 'docs/self-hosting' },
            { slug: 'docs/github-action' },
            { slug: 'docs/mcp' },
            { slug: 'docs/models' },
            { slug: 'docs/providers' },
            { slug: 'docs/observability' },
            { slug: 'docs/troubleshooting' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { slug: 'docs/cli' },
            { slug: 'docs/configuration' },
            { slug: 'docs/concepts' },
            { slug: 'docs/architecture' },
            { slug: 'docs/security' },
            { slug: 'docs/security/threat-model' },
            { slug: 'docs/verification' },
            { slug: 'docs/status' },
          ],
        },
        { label: 'Source on GitHub', link: repo },
        { label: 'Home', link: '/' },
      ],
    }),
  ],
  build: { inlineStylesheets: 'always', assets: 'assets' },
  devToolbar: { enabled: false },
  vite: {
    // Split, so the landing page's reset and the tutorial's styles stay on their own pages (each is still inlined).
    build: { cssCodeSplit: true, chunkSizeWarningLimit: 700 },
  },
});
