/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

declare const process: { env: Record<string, string | undefined> };

// Relative base so the same build works at /FantasyDynasty/ on GitHub Pages and locally.
export default defineConfig({
  base: './',
  plugins: [react()],
  // The database tests build an in-process Postgres before their first test. The season rehearsal
  // (dev/rehearsal.test.ts) runs only with npm run rehearsal.
  test: {
    hookTimeout: 60_000,
    ...(process.env.REHEARSAL ? { include: ['dev/rehearsal.test.ts'] } : { exclude: [...configDefaults.exclude, 'dev/**'] }),
  },
  // PGlite loads its own WebAssembly files, so the dev server serves it as is (local test backend).
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  // Libraries change rarely, so they get their own files that browsers keep cached between deploys.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'supabase', test: /node_modules[\\/]@supabase/ }, { name: 'vendor', test: /node_modules/ }] },
      },
    },
  },
});
