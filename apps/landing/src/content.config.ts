import { defineCollection } from 'astro:content';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

/** Starlight pages: copied from the repository's docs/ before each build (src/lib/docs.ts). */
export const collections = { docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }) };
