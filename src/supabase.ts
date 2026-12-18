import { createClient } from '@supabase/supabase-js';

// Dev server only: ?fake answers every Supabase request from a local copy of the database (dev/fake-backend.ts).
const fake = import.meta.env.DEV && new URLSearchParams(location.search).has('fake');
if (fake) await import('../dev/fake-backend');

export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY, {
  // Sign-in uses emailed codes, so URLs never carry tokens; the hash belongs to the router.
  auth: { detectSessionInUrl: false, storageKey: fake ? 'fake-league-auth' : undefined },
});

export type LeagueRole = 'commissioner' | 'co_commissioner' | 'manager';

export const ROLE_NAMES: Record<LeagueRole, string> = {
  commissioner: 'Commissioner',
  co_commissioner: 'Co-commissioner',
  manager: 'Manager',
};
