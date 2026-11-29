// @ts-check
import 'dotenv/config';
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';

import favicons from 'astro-favicons';
import { rm } from 'node:fs/promises';

import node from '@astrojs/node';

/**
 * `public/` is copied verbatim into the build output, so historical captures in
 * `public/i` end up in `dist/client/i` and the static handler then shadows the
 * `/i/[...path]` route (which is what generates thumbnails). Captures default to
 * `data/i` now; this keeps older checkouts working after an upgrade.
 */
const dropShadowingScreenshots = {
  name: 'snapfromweb:drop-shadowing-screenshots',
  hooks: {
    'astro:build:done': async ({ dir }: { dir: URL }) => {
      await rm(new URL('i', dir), { recursive: true, force: true });
    },
  },
};

// `site` is required for absolute URLs in the sitemap and robots.txt.
// Set SITE_URL in production (see .env.example).
const site = process.env.SITE_URL || 'http://localhost:4321';

export default defineConfig({
  // Astro 7 default 'jsx' drops the space at a line break between text and a link.
  compressHTML: true,
  site,
  output: 'server',
  trailingSlash: 'always',
  integrations: [
    // Screenshots and API responses do not belong in the sitemap.
    sitemap({ filter: (page) => !page.includes('/i/') && !page.includes('/api/') }),
    react(),
    favicons(),
    dropShadowingScreenshots,
  ],
  markdown: {
    // Dual themes: `Code` blocks emit light colours inline plus the dark ones
    // as CSS variables, and `.dark .astro-code` in global.css picks the dark
    // set. Use the same pair in `ApiDocs.astro`.
    shikiConfig: {
      themes: { light: 'catppuccin-latte', dark: 'catppuccin-mocha' },
    },
  },

  vite: {
    plugins: [tailwindcss()],
  },

  adapter: node({
    mode: 'standalone',
  }),
});
