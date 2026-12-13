import { useEffect, useState, type FormEvent } from 'react';
import { Navigate } from 'react-router';
import { errorText, useAuth, type Access } from '../auth';
import { ROLE_NAMES, supabase, type LeagueRole } from '../supabase';

type Member = { user_id: string; email: string; role: LeagueRole; joined_at: string };
type Invite = { email: string; role: LeagueRole | null; site_admin: boolean; created_at: string };
type Admin = { user_id: string; email: string };
type Data = { members: Member[]; invites: Invite[]; admins: Admin[] };

const ROLE_ORDER: LeagueRole[] = ['commissioner', 'co_commissioner', 'manager'];
const SIGN_IN_LINK = `${location.origin}${location.pathname}#/sign-in`;
const day = (timestamp: string) => new Date(timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function inviteRole(invite: Invite) {
  return [invite.role && ROLE_NAMES[invite.role], invite.site_admin && 'Site admin'].filter(Boolean).join(' · ');
}

function InviteForm({ access, onInvited }: { access: Access; onInvited: (email: string) => void }) {
  // Only roles this person may hand out. The database enforces the same rule.
  const roles: (LeagueRole | '')[] = access.siteAdmin ? ['manager', 'co_commissioner', 'commissioner', '']
    : access.role === 'commissioner' ? ['manager', 'co_commissioner'] : ['manager'];
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<LeagueRole | ''>('manager');
  const [admin, setAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const { error } = await supabase.rpc('add_invite', { invite_email: email, invite_role: role || null, make_admin: admin || !role });
    setBusy(false);
    if (error) return setError(errorText(error));
    onInvited(email.trim().toLowerCase());
    setEmail('');
    setRole('manager');
    setAdmin(false);
  };

  return (
    <form className="form invite-form" onSubmit={submit}>
      <label>Email<input type="email" required value={email} onChange={e => setEmail(e.target.value)} /></label>
      <label>Role
        <select value={role} onChange={e => setRole(e.target.value as LeagueRole | '')}>
          {roles.map(r => <option key={r} value={r}>{r ? ROLE_NAMES[r] : 'No league role'}</option>)}
        </select>
      </label>
      <button className="button primary" disabled={busy}>Invite</button>
      {access.siteAdmin && (
        <label className="check"><input type="checkbox" checked={admin || !role} disabled={!role} onChange={e => setAdmin(e.target.checked)} /> Also make a site admin</label>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

export function Members() {
  const { ready, session, access, canManage, reloadAccess } = useAuth();
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState('');
  const [version, setVersion] = useState(0);
  const [invited, setInvited] = useState('');
  const [removeError, setRemoveError] = useState('');
  const user = session?.user.id;

  useEffect(() => {
    if (!user) return;
    let current = true;
    Promise.all([
      supabase.from('members').select('user_id, email, role, joined_at').order('joined_at'),
      supabase.from('invites').select('email, role, site_admin, created_at').is('accepted_at', null).order('created_at'),
      supabase.from('site_admins').select('user_id, email').order('created_at'),
    ]).then(([members, invites, admins]) => {
      if (!current) return;
      const error = members.error ?? invites.error ?? admins.error;
      if (error) setLoadError(errorText(error));
      else setData({ members: members.data ?? [], invites: invites.data ?? [], admins: admins.data ?? [] });
    });
    return () => { current = false; };
  }, [user, version]);

  if (!ready) return <main className="shell"><p>Loading…</p></main>;
  if (!session) return <Navigate to="/sign-in" replace state={{ from: '/league/members' }} />;
  if (!access.role && !access.siteAdmin) {
    return <main className="shell narrow"><h1>League members</h1><p className="sectionnote">You’re signed in, but you’re not part of the league yet.</p></main>;
  }

  const reload = () => { setVersion(v => v + 1); reloadAccess(); };
  const remove = async (email: string) => {
    setRemoveError('');
    if (email === invited) setInvited('');
    const { error } = await supabase.rpc('remove_invite', { invite_email: email });
    if (error) setRemoveError(errorText(error));
    reload();
  };
  const members = data ? [...data.members].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role)) : [];

  return (
    <main className="shell">
      <title>League members · Dynasty Outlook</title>
      <div className="heading"><h1>League members</h1></div>
      {loadError && <p className="error" role="alert">{loadError}</p>}
      {!data && !loadError && <p>Loading…</p>}
      {data && (
        <>
          <div className="scroll">
            <table className="people" aria-label="League members">
              <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col" className="when">Joined</th></tr></thead>
              <tbody>
                {members.map(m => (
                  <tr key={m.user_id}><td>{m.email}{m.user_id === user && ' (you)'}</td><td>{ROLE_NAMES[m.role]}</td><td className="num when">{day(m.joined_at)}</td></tr>
                ))}
                {!members.length && <tr><td colSpan={3}>No one has joined yet.</td></tr>}
              </tbody>
            </table>
          </div>

          {data.admins.length > 0 && access.siteAdmin && (
            <section className="section" aria-labelledby="admins">
              <h2 className="subhead" id="admins">Site admins</h2>
              <p className="sectionnote">{data.admins.map(a => a.email).join(', ')}</p>
            </section>
          )}

          {canManage && (
            <section className="section" aria-labelledby="invites">
              <h2 className="subhead" id="invites">Invite someone</h2>
              <p className="sectionnote">Only invited emails can create an account.</p>
              <InviteForm access={access} onInvited={email => { setInvited(email); reload(); }} />
              {invited && (
                <p className="notice" role="status">
                  Invited {invited}. Send them this link and tell them to choose “Email me a sign-in code”: <a href={SIGN_IN_LINK}>{SIGN_IN_LINK}</a>
                </p>
              )}
              <h3 className="section">Pending invites</h3>
              <div className="scroll">
                <table className="people" aria-label="Pending invites">
                  <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col" className="when">Invited</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
                  <tbody>
                    {data.invites.map(i => (
                      <tr key={i.email}>
                        <td>{i.email}</td><td>{inviteRole(i)}</td><td className="num when">{day(i.created_at)}</td>
                        <td className="num"><button type="button" className="button small" onClick={() => remove(i.email)}>Remove</button></td>
                      </tr>
                    ))}
                    {!data.invites.length && <tr><td colSpan={4}>No pending invites.</td></tr>}
                  </tbody>
                </table>
              </div>
              {removeError && <p className="error" role="alert">{removeError}</p>}
            </section>
          )}
        </>
      )}
    </main>
  );
}
