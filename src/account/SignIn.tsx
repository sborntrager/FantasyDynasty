import { useState, type FormEvent } from 'react';
import { Navigate, useLocation } from 'react-router';
import { errorText, useAuth } from '../auth';
import { supabase } from '../supabase';

// Accounts are created by the site admin, so sign-in is email and password only.
export function SignIn() {
  const { ready, session } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (ready && session) return <Navigate to={location.state?.from ?? '/'} replace />;

  const signIn = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error?.code === 'invalid_credentials') setError('Wrong email or password.');
    else if (error) setError(errorText(error));
  };

  return (
    <main className="shell narrow">
      <title>Sign in · Dynasty Outlook</title>
      <h1>Sign in</h1>
      <form className="form" onSubmit={signIn}>
        <label>Email<input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} /></label>
        <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} /></label>
        <button className="button primary" disabled={busy}>Sign in</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="sectionnote alt">No account yet, or forgot your password? Ask the site admin.</p>
    </main>
  );
}
