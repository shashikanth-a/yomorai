import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

/** Starlight pages, read from the repository's docs/ so they also render on GitHub: the tutorial at /tutorial/. */
export const collections = {
  docs: defineCollection({ loader: glob({ pattern: 'tutorial.md', base: '../../docs' }), schema: docsSchema() }),
};
