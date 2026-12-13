import type { Session } from '@supabase/supabase-js';
import { createContext, use, useCallback, useEffect, useState, type ReactNode } from 'react';
import { supabase, type LeagueRole } from './supabase';

export type Access = { siteAdmin: boolean; role: LeagueRole | null };

type Auth = {
  /** False until the saved session and the person's access have loaded. */
  ready: boolean;
  session: Session | null;
  access: Access;
  /** Commissioner, co-commissioner or site admin. */
  canManage: boolean;
  reloadAccess: () => void;
};

const NONE: Access = { siteAdmin: false, role: null };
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
      supabase.from('members').select('role').eq('user_id', user).maybeSingle(),
      supabase.from('site_admins').select('user_id').eq('user_id', user).maybeSingle(),
    ]).then(([member, admin]) => {
      if (current) setAccess({ user, value: { siteAdmin: !!admin.data, role: member.data?.role ?? null } });
    });
    return () => { current = false; };
  }, [user, version]);

  const value = access && access.user === user ? access.value : NONE;
  const reloadAccess = useCallback(() => setVersion(v => v + 1), []);
  const auth: Auth = {
    ready: sessionLoaded && (!user || access?.user === user),
    session,
    access: value,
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

/** Supabase errors carry a message written for people; anything else gets a generic one. */
export function errorText(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message : 'Something went wrong. Try again.';
}
