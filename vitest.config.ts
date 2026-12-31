import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  plugins: [tsconfigPaths(), react()],
  test: {
    globals: true,
    environment: 'jsdom',
    /**
     * Placeholder env so a unit test can import a module that reads config.
     *
     * `src/lib/env.ts` validates on import, so any test that touches the auth,
     * database or Supabase layers failed to load without real secrets. None of
     * those values are used by a unit test: they exist to satisfy the schema, so
     * they are obviously fake rather than convincing.
     */
    env: {
      NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      SUPABASE_SECRET_KEY: 'sb_secret_test',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    },
    // Nothing fails CI just because a fresh feature area hasn't grown tests
    // yet — coverage is opt-in per module, not enforced repo-wide.
    passWithNoTests: true,
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      exclude: ['node_modules/', 'src/**/*.d.ts', '.next/'],
    },
  },
});
