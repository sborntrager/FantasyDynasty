import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider } from 'react-router';
import { Account } from './account/Account';
import { SignIn } from './account/SignIn';
import { AuthProvider } from './auth';
import { Layout, RouteError } from './Layout';
import { Members } from './league/Members';
import { NflPlayers } from './research/NflPlayers';
import { CollegeDraft } from './research/CollegeDraft';
import './styles.css';

// Hash routes (/#/research/nfl) so GitHub Pages never has to resolve a deep path.
const router = createHashRouter([
  {
    element: <Layout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Navigate to="/research/nfl" replace /> },
      { path: 'research/nfl/:playerId?', element: <NflPlayers /> },
      { path: 'research/college', element: <CollegeDraft /> },
      { path: 'sign-in', element: <SignIn /> },
      { path: 'account', element: <Account /> },
      { path: 'league/members', element: <Members /> },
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
