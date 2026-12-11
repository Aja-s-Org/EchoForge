/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

// The app only ever calls relative /api paths. In development Vite forwards
// them to the API (local by default); in production a CloudFront behaviour
// does the same.
const apiTarget = process.env['ECHOFORGE_API_ORIGIN'] ?? 'http://localhost:3000';

export default defineConfig(() => ({
  root: __dirname,
  cacheDir: '../../node_modules/.vite/apps/web',
  plugins: [react(), nxReadySignal()],
  server: {
    // Port 4200 is the origin the sample bucket's CORS rule allows by default.
    port: 4200,
    strictPort: true,
    host: 'localhost',
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true, secure: true },
    },
  },
  preview: { port: 4300, host: 'localhost' },
  build: {
    outDir: '../../dist/apps/web',
    emptyOutDir: true,
    reportCompressedSize: true,
  },
  test: {
    name: 'web',
    watch: false,
    passWithNoTests: true,
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    reporters: ['default'],
    coverage: {
      reportsDirectory: '../../coverage/apps/web',
      provider: 'v8' as const,
      reporter: ['text', 'json', 'html', 'json-summary'],
    },
  },
}));
