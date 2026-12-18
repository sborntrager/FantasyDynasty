import { useState, type FormEvent } from 'react';
import { Navigate, useLocation } from 'react-router';
import { errorText, useAuth } from '../auth';
import { supabase } from '../supabase';

export function SignIn() {
  const { ready, session } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [viaCode, setViaCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (ready && session) {
    return viaCode ? <Navigate to="/account" replace state={{ viaCode }} /> : <Navigate to={location.state?.from ?? '/'} replace />;
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const signIn = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error?.code === 'invalid_credentials') throw new Error('Wrong email or password. No password yet? Get a code by email instead.');
      if (error) throw error;
    });
  };

  const sendCode = () => {
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError('Enter your email first.');
      return;
    }
    run(async () => {
      const { error } = await supabase.auth.signInWithOtp({ email: email.trim(), options: { shouldCreateUser: true } });
      // A new account for an email with no invite is refused by the database.
      if (error && /database error/i.test(error.message)) throw new Error('That email isn’t on the invite list. Ask your commissioner to invite you.');
      if (error) throw error;
      setCodeSent(true);
    });
  };

  const verify = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      setViaCode(true);
      const { error } = await supabase.auth.verifyOtp({ email: email.trim(), token: code.trim(), type: 'email' });
      if (error?.code === 'otp_expired') throw new Error('That code is wrong or has expired. Check it, or send a new one.');
      if (error) throw error;
    });
  };

  return (
    <main className="shell narrow">
      <title>Sign in · Dynasty Outlook</title>
      <h1>Sign in</h1>
      {!codeSent ? (
        <>
          <form className="form" onSubmit={signIn}>
            <label>Email<input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} /></label>
            <button className="button primary" disabled={busy}>Sign in</button>
          </form>
          <div className="alt">
            <p>First time here, or forgot your password?</p>
            <button type="button" className="button" disabled={busy} onClick={sendCode}>Email me a sign-in code</button>
          </div>
        </>
      ) : (
        <form className="form" onSubmit={verify}>
          <p>We sent a code to <strong>{email.trim()}</strong>. It can take a minute to arrive.</p>
          <label>Code<input inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={e => setCode(e.target.value)} /></label>
          <button className="button primary" disabled={busy}>Sign in</button>
          <div className="actions">
            <button type="button" className="button" disabled={busy} onClick={sendCode}>Send a new code</button>
            <button type="button" className="button" disabled={busy} onClick={() => { setCodeSent(false); setCode(''); setError(''); }}>Use a different email</button>
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  );
}
