import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Relative base so the same build works at /FantasyDynasty/ on GitHub Pages and locally.
export default defineConfig({
  base: './',
  plugins: [react()],
  // Libraries change rarely, so they get their own files that browsers keep cached between deploys.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'supabase', test: /node_modules[\\/]@supabase/ }, { name: 'vendor', test: /node_modules/ }] },
      },
    },
  },
});
