import { useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { errorText, useAuth } from '../auth';
import { ROLE_NAMES, supabase } from '../supabase';

/** The name other members see. Empty falls back to the start of the email address. */
function DisplayName({ current, onSaved }: { current: string | null; onSaved: () => void }) {
  const [name, setName] = useState(current ?? '');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.rpc('set_display_name', { new_name: name });
    setStatus(error ? { ok: false, text: errorText(error) } : { ok: true, text: 'Name saved.' });
    if (!error) onSaved();
  };
  return (
    <form className="form section" onSubmit={save}>
      <h2 className="subhead">Your name</h2>
      <label>Shown to the league<input value={name} maxLength={30} onChange={e => setName(e.target.value)} /></label>
      <button className="button primary">Save name</button>
      {status && <p className={status.ok ? undefined : 'error'} role={status.ok ? 'status' : 'alert'}>{status.text}</p>}
    </form>
  );
}

export function Account() {
  const { ready, session, access, reloadAccess } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);

  if (!ready) return <main className="shell"><p>Loading…</p></main>;
  if (!session) return leaving ? null : <Navigate to="/sign-in" replace state={{ from: '/account' }} />;

  const viaCode = location.state?.viaCode === true;
  const roles = [access.siteAdmin && 'Site admin', access.role && ROLE_NAMES[access.role]].filter(Boolean).join(' · ');

  const savePassword = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password });
    setBusy(false);
    setStatus(error ? { ok: false, text: errorText(error) } : { ok: true, text: 'Password saved.' });
    if (!error) setPassword('');
  };

  const signOut = async () => {
    setLeaving(true); // skip the signed-out redirect to Sign in
    await supabase.auth.signOut();
    navigate('/research/nfl');
  };

  return (
    <main className="shell narrow">
      <title>Account</title>
      <h1>Account</h1>
      <dl className="facts">
        <div><dt>Email</dt><dd>{session.user.email}</dd></div>
        <div><dt>Role</dt><dd>{roles || 'Not in the league yet'}</dd></div>
      </dl>
      {access.role && <DisplayName current={access.displayName} onSaved={reloadAccess} />}

      <form className="form section" onSubmit={savePassword}>
        <h2 className="subhead">{viaCode ? 'Set a password' : 'Change password'}</h2>
        {viaCode && <p>So you can sign in without a code next time.</p>}
        <input type="email" autoComplete="username" value={session.user.email ?? ''} readOnly hidden />
        <label>New password (8 or more characters)
          <input type="password" autoComplete="new-password" minLength={8} required value={password} onChange={e => setPassword(e.target.value)} />
        </label>
        <button className="button primary" disabled={busy}>Save password</button>
        {status && <p className={status.ok ? undefined : 'error'} role={status.ok ? 'status' : 'alert'}>{status.text}</p>}
      </form>

      <div className="alt">
        <button type="button" className="button" onClick={signOut}>Sign out</button>
      </div>
    </main>
  );
}
