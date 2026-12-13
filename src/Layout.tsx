import { Suspense } from 'react';
import { NavLink, Outlet, ScrollRestoration, useRouteError } from 'react-router';
import { useAuth } from './auth';

function Header() {
  const { session, access } = useAuth();
  return (
    <header className="top">
      <nav>
        <strong className="brand"><span>Dynasty Outlook</span></strong>
        <div className="routes">
          <NavLink to="/research/nfl"><span>NFL<span className="wide"> players</span></span></NavLink>
          <NavLink to="/research/college"><span>College<span className="wide"> draft</span></span></NavLink>
          {session && (access.role || access.siteAdmin) && <NavLink to="/league/members">League</NavLink>}
          <NavLink to={session ? '/account' : '/sign-in'}>{session ? 'Account' : 'Sign in'}</NavLink>
        </div>
      </nav>
    </header>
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
