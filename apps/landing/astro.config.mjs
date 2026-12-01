import { defineConfig } from 'astro/config';
import preact from '@astrojs/preact';

// Static output only. No adapters, no server, no third-party integrations.
export default defineConfig({
  // The canonical address: canonical and Open Graph URLs, the sitemap. PUBLIC_SITE_URL overrides it (a fork's site).
  site: process.env.PUBLIC_SITE_URL || 'https://yomorai.com',
  output: 'static',
  integrations: [preact()],
  build: { inlineStylesheets: 'always', assets: 'assets' },
  devToolbar: { enabled: false },
  vite: {
    build: { cssCodeSplit: false, chunkSizeWarningLimit: 700 },
  },
});
