import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider } from 'react-router';
import { Account } from './account/Account';
import { SignIn } from './account/SignIn';
import { Splash } from './Splash';
import { AuthProvider, RequireLeague, useAuth } from './auth';
import { Layout, RouteError } from './Layout';
import { BattlePage } from './league/Battle';
import { DraftRoom } from './league/Draft';
import { LeagueHome } from './league/LeagueHome';
import { MatchupPage, Schedule, Scoreboard } from './league/Matchup';
import { Members } from './league/Members';
import { Picks } from './league/Picks';
import { History, PlayoffsPage } from './league/Playoffs';
import { Players } from './league/Players';
import { PowerRankings } from './league/Power';
import { RecapPage } from './league/Recap';
import { RecordsPage } from './league/Records';
import { Settings } from './league/Settings';
import { TeamPage } from './league/TeamPage';
import { TradeBuilder, Trades } from './league/Trades';
import { Transactions } from './league/Transactions';
import { CollegeDraft } from './research/CollegeDraft';
import { NflPlayers } from './research/NflPlayers';
import './styles.css';

/** Signed-out visitors get the splash screen; members start on their team (or the league page). */
function Home() {
  const { ready, session, inLeague, access } = useAuth();
  if (!ready) return <main className="splash" aria-busy="true" />;
  if (!session) return <Splash />;
  if (!inLeague) return <Navigate to="/research/nfl" replace />;
  return <Navigate to={access.teamId ? `/team/${access.teamId}` : '/league'} replace />;
}

const league = (page: ReactNode) => <RequireLeague>{page}</RequireLeague>;

// Hash routes (/#/research/nfl) so GitHub Pages never has to resolve a deep path.
const router = createHashRouter([
  // Home sits outside Layout so the splash screen fills the page without the header.
  { index: true, element: <Home />, errorElement: <RouteError /> },
  {
    element: <Layout />,
    errorElement: <RouteError />,
    children: [
      { path: 'research/nfl/:playerId?', element: <NflPlayers /> },
      { path: 'research/college', element: <CollegeDraft /> },
      { path: 'sign-in', element: <SignIn /> },
      { path: 'account', element: <Account /> },
      { path: 'league', element: league(<LeagueHome />) },
      { path: 'league/settings', element: league(<Settings />) },
      { path: 'league/members', element: league(<Members />) },
      { path: 'league/picks', element: league(<Picks />) },
      { path: 'league/transactions', element: league(<Transactions />) },
      { path: 'league/playoffs/:season?', element: league(<PlayoffsPage />) },
      { path: 'league/history/:season?', element: league(<History />) },
      { path: 'league/records/:season?', element: league(<RecordsPage />) },
      { path: 'league/power', element: league(<PowerRankings />) },
      { path: 'league/recap/:season?/:week?', element: league(<RecapPage />) },
      { path: 'league/battle/:week?', element: league(<BattlePage />) },
      { path: 'draft', element: league(<DraftRoom />) },
      { path: 'matchup/:week?/:team?', element: league(<MatchupPage />) },
      { path: 'scoreboard/:week?', element: league(<Scoreboard />) },
      { path: 'league/schedule', element: league(<Schedule />) },
      { path: 'trades', element: league(<Trades />) },
      { path: 'trades/new/:teamId', element: league(<TradeBuilder />) },
      { path: 'team/:teamId?', element: league(<TeamPage />) },
      { path: 'players', element: league(<Players />) },
      { path: '*', element: <Navigate to="/" replace /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>
  </StrictMode>,
);
