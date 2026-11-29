import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // Production-like defaults: the middleware and config read NODE_ENV once, so
    // tests exercise the same branch a deployed server does.
    env: { NODE_ENV: 'production' },
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      // Presentational React components have no test setup of their own; the
      // server code, the API and the guards are what these thresholds protect.
      exclude: ['src/components/**', 'src/**/*.d.ts'],
      // Thresholds sit just under what the suite actually reaches, so a genuine
      // regression fails CI while small refactors do not.
      thresholds: {
        lines: 70,
        functions: 68,
        statements: 70,
        branches: 62,
      },
    },
  },
});
