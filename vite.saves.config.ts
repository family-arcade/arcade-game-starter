import { defineConfig } from 'vite';

// `npm run build:saves`: one plain script for games outside the kit.
// <script src="arcade-saves.js"></script> then gives window.ArcadeSaves.createSaveSync.
export default defineConfig({
  publicDir: false,
  build: {
    target: 'safari15',
    outDir: 'dist-saves',
    emptyOutDir: true,
    lib: { entry: 'src/arcade/saves.ts', name: 'ArcadeSaves', formats: ['iife'], fileName: () => 'arcade-saves.js' },
  },
});
