import { defineConfig } from 'astro/config';
import preact from '@astrojs/preact';
import starlight from '@astrojs/starlight';

const repo = process.env.PUBLIC_REPO_URL || 'https://github.com/shashikanth-a/yomorai';

// Static output only. No adapters, no server. Starlight renders the tutorial (docs/tutorial.md) at /tutorial/.
export default defineConfig({
  // The canonical address: canonical and Open Graph URLs, the sitemap. PUBLIC_SITE_URL overrides it (a fork's site).
  site: process.env.PUBLIC_SITE_URL || 'https://yomorai.com',
  output: 'static',
  integrations: [
    preact(),
    starlight({
      title: 'Yomorai',
      logo: { src: './src/assets/mark-on-dark.svg', alt: '' },
      disable404Route: true,
      pagefind: false,
      social: [{ icon: 'github', label: 'GitHub', href: repo }],
      customCss: ['./src/styles/starlight.css'],
      components: { ThemeProvider: './src/components/starlight/ThemeProvider.astro', ThemeSelect: './src/components/starlight/ThemeSelect.astro' },
      expressiveCode: { themes: ['github-dark-default'] },
      sidebar: [
        { label: 'Tutorial', link: '/tutorial/' },
        {
          label: 'Reference',
          items: [
            { label: 'CLI', link: repo + '/blob/main/docs/cli.md' },
            { label: 'Configuration', link: repo + '/blob/main/docs/configuration.md' },
            { label: 'MCP server', link: repo + '/blob/main/docs/mcp.md' },
            { label: 'GitHub Action', link: repo + '/blob/main/docs/github-action.md' },
            { label: 'Self-hosting', link: repo + '/blob/main/docs/self-hosting.md' },
          ],
        },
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
