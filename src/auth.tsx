import type { Session } from '@supabase/supabase-js';
import { createContext, use, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { supabase, type LeagueRole } from './supabase';

export type Access = {
  siteAdmin: boolean;
  role: LeagueRole | null;
  teamId: number | null;
  displayName: string | null;
  leagueName: string | null;
};

type Auth = {
  /** False until the saved session and the person's access have loaded. */
  ready: boolean;
  session: Session | null;
  access: Access;
  /** A league member or a site admin. */
  inLeague: boolean;
  /** Commissioner, co-commissioner or site admin. */
  canManage: boolean;
  reloadAccess: () => void;
};

const NONE: Access = { siteAdmin: false, role: null, teamId: null, displayName: null, leagueName: null };
const AuthContext = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [access, setAccess] = useState<{ user: string; value: Access } | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      setSessionLoaded(true);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const user = session?.user.id;
  useEffect(() => {
    if (!user) return;
    let current = true;
    Promise.all([
      supabase.from('members').select('role, team_id, display_name').eq('user_id', user).maybeSingle(),
      supabase.from('site_admins').select('user_id').eq('user_id', user).maybeSingle(),
      supabase.from('leagues').select('name').limit(1).maybeSingle(),
    ]).then(([member, admin, league]) => {
      if (!current) return;
      setAccess({ user, value: {
        siteAdmin: !!admin.data,
        role: member.data?.role ?? null,
        teamId: member.data?.team_id ?? null,
        displayName: member.data?.display_name ?? null,
        leagueName: league.data?.name ?? null,
      } });
    });
    return () => { current = false; };
  }, [user, version]);

  const value = access && access.user === user ? access.value : NONE;
  const reloadAccess = useCallback(() => setVersion(v => v + 1), []);
  const auth: Auth = {
    ready: sessionLoaded && (!user || access?.user === user),
    session,
    access: value,
    inLeague: value.siteAdmin || value.role !== null,
    canManage: value.siteAdmin || value.role === 'commissioner' || value.role === 'co_commissioner',
    reloadAccess,
  };
  return <AuthContext value={auth}>{children}</AuthContext>;
}

export function useAuth() {
  const auth = use(AuthContext);
  if (!auth) throw new Error('useAuth needs AuthProvider');
  return auth;
}

/** Shows its page only to league members and site admins; sends visitors to Sign in. */
export function RequireLeague({ children }: { children: ReactNode }) {
  const { ready, session, inLeague } = useAuth();
  const location = useLocation();
  if (!ready) return <main className="shell"><p>Loading…</p></main>;
  if (!session) return <Navigate to="/sign-in" replace state={{ from: location.pathname }} />;
  if (!inLeague) {
    return (
      <main className="shell narrow">
        <h1>Not in the league yet</h1>
        <p className="sectionnote">You’re signed in, but you haven’t been added to the league. Ask the commissioner for an invite.</p>
      </main>
    );
  }
  return children;
}

/** Supabase errors carry a message written for people; anything else gets a generic one. */
export function errorText(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message : 'Something went wrong. Try again.';
}
