import { defineConfig } from 'vite';
import path from 'node:path';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  resolve: {
    alias: {
      '@hyperbolictonic/hypagon-browser': path.resolve(process.cwd(), 'packages/browser/src/index.ts'),
      '@hyperbolictonic/hypagon-electron': path.resolve(process.cwd(), 'packages/electron/src/index.ts'),
      '@hyperbolictonic/hypagon-chrome': path.resolve(process.cwd(), 'packages/chrome/src/index.ts'),
      '@hyperbolictonic/hypagon-stealth': path.resolve(process.cwd(), 'packages/stealth/src/index.ts'),
      '@hyperbolictonic/hypagon-research': path.resolve(process.cwd(), 'packages/research/src/index.ts'),
      '@hyperbolictonic/hypagon-agent': path.resolve(process.cwd(), 'packages/agent/src/index.ts'),
      '@hyperbolictonic/hypagon-memory': path.resolve(process.cwd(), 'packages/memory/src/index.ts'),
    },
  },
  plugins: [
    tailwindcss(),
    electron([
      {
        entry: 'src/main/index.ts',
        onstart(options) {
          options.startup();
        },
        vite: {
          build: {
            outDir: 'dist-electron/main',
            rollupOptions: {
              external: ['electron', '@modelcontextprotocol/sdk', 'turndown', '@mozilla/readability', 'jsdom', '@lancedb/lancedb', 'hypagon-scrap', 'hypagon-scrap-libxml2'],
            },
          },
        },
      },
      {
        entry: 'src/preload/index.ts',
        onstart(options) {
          options.reload();
        },
        vite: {
          build: {
            outDir: 'dist-electron/preload',
          },
        },
      },
    ]),
    renderer(),
  ],
  server: {
    port: 5173,
  },
});
