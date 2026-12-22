import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, ScrollRestoration, useLocation, useRouteError } from 'react-router';
import { useAuth } from './auth';
import { countOffers, loadDrafts, rows } from './league/data';
import { supabase } from './supabase';

/** A top-level section link, highlighted anywhere inside its section. */
function Section({ to, active, children }: { to: string; active: boolean; children: ReactNode }) {
  return <Link to={to} aria-current={active ? 'page' : undefined}>{children}</Link>;
}

type Alerts = { offers: number; draft: { season: number; status: string } | null; battle: number | null };
const NONE: Alerts = { offers: 0, draft: null, battle: null };
const loadLiveBattles = () => rows<{ week: number }[]>(supabase.from('battles').select('week').eq('status', 'drafting'));

/** Trade offers waiting for your answer and any draft in progress (rookie or Sunday Battle), checked again on each page change. */
function useAlerts(inLeague: boolean, team: number | null, pathname: string) {
  const [alerts, setAlerts] = useState<Alerts>(NONE);
  useEffect(() => {
    let current = true;
    if (inLeague) {
      Promise.all([team ? countOffers(team) : 0, loadDrafts(), loadLiveBattles()]).then(([offers, drafts, battles]) => {
        const draft = drafts.find(d => d.status === 'live' || d.status === 'paused') ?? null;
        if (current) setAlerts({ offers, draft, battle: battles[0]?.week ?? null });
      }, () => {});
    }
    return () => { current = false; };
  }, [inLeague, team, pathname]);
  return inLeague ? alerts : NONE;
}

function Header() {
  const { session, access, inLeague } = useAuth();
  const { pathname } = useLocation();
  const myTeam = access.teamId ? `/team/${access.teamId}` : '/team';
  const research = pathname.startsWith('/research');
  const { offers, draft, battle } = useAlerts(inLeague, access.teamId, pathname);
  return (
    <header className="top">
      <nav aria-label="Site">
        <Link className="brand" to="/"><span>{inLeague && access.leagueName ? access.leagueName : 'Dynasty Outlook'}</span></Link>
        {inLeague ? (
          // On phones this row becomes a tab bar along the bottom of the screen.
          <div className="routes sections">
            <Section to={myTeam} active={pathname === myTeam}>My team</Section>
            <Section to="/matchup" active={pathname.startsWith('/matchup') || pathname.startsWith('/scoreboard')}>Matchup</Section>
            <Section to="/players" active={pathname.startsWith('/players')}>Players</Section>
            <Section to="/trades" active={pathname.startsWith('/trades')}>
              <span>Trades{offers > 0 && <span className="badge" aria-label={`, ${offers} ${offers === 1 ? 'offer' : 'offers'} waiting`}>{offers}</span>}</span>
            </Section>
            <Section to="/league" active={(pathname.startsWith('/league') && !pathname.startsWith('/league/battle')) || pathname === '/draft'
              || (pathname.startsWith('/team') && pathname !== myTeam)}>League</Section>
            <Section to="/league/battle" active={pathname.startsWith('/league/battle')}><span><span className="wide">Sunday </span>Battle</span></Section>
            <Section to="/research/nfl" active={research}>Research</Section>
          </div>
        ) : (
          <div className="routes"><Section to="/research/nfl" active={research}>Research</Section></div>
        )}
        <div className="routes account">
          <NavLink to={session ? '/account' : '/sign-in'}>{session ? 'Account' : 'Sign in'}</NavLink>
        </div>
      </nav>
      {draft && pathname !== '/draft' && (
        <p className="draft-banner">The {draft.season} rookie draft is {draft.status === 'live' ? 'live' : 'paused'}. <Link to="/draft">Go to the draft room</Link></p>
      )}
      {battle && !pathname.startsWith('/league/battle') && (
        <p className="draft-banner">The week {battle} Sunday Battle draft is live. <Link to={`/league/battle/${battle}`}>Go to the draft</Link></p>
      )}
    </header>
  );
}

/** NFL players and College draft tabs at the top of the Research pages. */
export function ResearchTabs() {
  return (
    <nav className="subtabs" aria-label="Research">
      <NavLink to="/research/nfl">NFL players</NavLink>
      <NavLink to="/research/college">College draft</NavLink>
    </nav>
  );
}

export function Layout() {
  return (
    <>
      <Header />
      <Suspense fallback={<main className="shell"><p>Loading…</p></main>}>
        <Outlet />
      </Suspense>
      <ScrollRestoration />
    </>
  );
}

export function RouteError() {
  const error = useRouteError();
  return (
    <>
      <Header />
      <main className="shell">
        <h1>Something went wrong</h1>
        <p className="sectionnote">{error instanceof Error ? error.message : 'This page could not be shown.'}</p>
        <p className="sectionnote"><a href="./">Reload the site</a></p>
      </main>
    </>
  );
}
