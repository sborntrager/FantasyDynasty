import { Link } from 'react-router';

/** The front door for signed-out visitors: what the site is, then Sign in or straight to Research. */
export function Splash() {
  return (
    <main className="splash">
      <title>Dynasty Outlook</title>
      <div className="splash-card">
        <svg className="splash-mark" viewBox="0 0 32 32" aria-hidden="true">
          <polygon points="16.7,4 23.1,4 16,14.1 21.7,14.1 9,28 12.9,16.2 9,16.2" />
        </svg>
        <p className="eyebrow">12-team dynasty league</p>
        <h1>Dynasty Outlook</h1>
        <p className="lede">Rosters, dynasty rankings and rookie prospects for the league.</p>
        <div className="splash-actions">
          <Link className="button primary" to="/sign-in">Sign in</Link>
          <Link className="button" to="/research/nfl">Browse research</Link>
        </div>
        <p className="splash-note">League members sign in. Research is open to everyone.</p>
      </div>
    </main>
  );
}
