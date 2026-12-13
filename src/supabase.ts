import { createClient } from '@supabase/supabase-js';

export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY, {
  // Sign-in uses emailed codes, so URLs never carry tokens; the hash belongs to the router.
  auth: { detectSessionInUrl: false },
});

export type LeagueRole = 'commissioner' | 'co_commissioner' | 'manager';

export const ROLE_NAMES: Record<LeagueRole, string> = {
  commissioner: 'Commissioner',
  co_commissioner: 'Co-commissioner',
  manager: 'Manager',
};
