import { Suspense } from 'react';
import { Link, NavLink, Outlet, ScrollRestoration, useLocation, useRouteError } from 'react-router';
import { useAuth } from './auth';

/** A top-level section link, highlighted anywhere inside its section. */
function Section({ to, active, children }: { to: string; active: boolean; children: string }) {
  return <Link to={to} aria-current={active ? 'page' : undefined}>{children}</Link>;
}

function Header() {
  const { session, access, inLeague } = useAuth();
  const { pathname } = useLocation();
  const myTeam = access.teamId ? `/team/${access.teamId}` : '/team';
  const research = pathname.startsWith('/research');
  return (
    <header className="top">
      <nav aria-label="Site">
        <Link className="brand" to="/"><span>{inLeague && access.leagueName ? access.leagueName : 'Dynasty Outlook'}</span></Link>
        {inLeague ? (
          // On phones this row becomes a tab bar along the bottom of the screen.
          <div className="routes sections">
            <Section to={myTeam} active={pathname === myTeam}>My team</Section>
            <Section to="/league" active={pathname.startsWith('/league') || (pathname.startsWith('/team') && pathname !== myTeam)}>League</Section>
            <Section to="/players" active={pathname.startsWith('/players')}>Players</Section>
            <Section to="/research/nfl" active={research}>Research</Section>
          </div>
        ) : (
          <div className="routes"><Section to="/research/nfl" active={research}>Research</Section></div>
        )}
        <div className="routes account">
          <NavLink to={session ? '/account' : '/sign-in'}>{session ? 'Account' : 'Sign in'}</NavLink>
        </div>
      </nav>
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
