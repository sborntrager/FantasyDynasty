import { useState, type FormEvent } from 'react';
import { errorText, useAuth, type Access } from '../auth';
import { ROLE_NAMES, supabase, type LeagueRole } from '../supabase';
import { loadMembers, loadTeams, memberName, rows, useLoad, type Member, type Team } from './data';

type Invite = { email: string; role: LeagueRole | null; site_admin: boolean; created_at: string };
type Admin = { user_id: string; email: string };
type JobRun = { job: string; finished_at: string; detail: Record<string, unknown> };

const ROLE_ORDER: LeagueRole[] = ['commissioner', 'co_commissioner', 'manager'];
const day = (timestamp: string) => new Date(timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const when = (timestamp: string) => new Date(timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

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
      <button className="button primary" disabled={busy}>Add</button>
      {access.siteAdmin && (
        <label className="check"><input type="checkbox" checked={admin || !role} disabled={!role} onChange={e => setAdmin(e.target.checked)} /> Also make a site admin</label>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function MemberRow({ member, teams, members, me, access, canManage, onChanged }: {
  member: Member; teams: Team[]; members: Member[]; me: string; access: Access; canManage: boolean; onChanged: (error?: string) => void;
}) {
  const isMe = member.user_id === me;
  const canSetRole = (access.siteAdmin || access.role === 'commissioner') && (!isMe || access.siteAdmin);
  const canRemove = canManage && !isMe && member.role !== 'commissioner'
    && (member.role !== 'co_commissioner' || access.siteAdmin || access.role === 'commissioner');
  const managerOf = (team: number) => members.find(m => m.team_id === team);

  const act = (fn: string, args: Record<string, unknown>) =>
    supabase.rpc(fn, args).then(({ error }) => onChanged(error ? errorText(error) : undefined));
  const setRole = (role: LeagueRole) => {
    const handover = role === 'commissioner' && access.role === 'commissioner' && !access.siteAdmin;
    if (!handover || confirm(`Make ${memberName(member)} commissioner? You’ll become a manager.`)) act('set_member_role', { member: member.user_id, new_role: role });
    else onChanged();
  };

  return (
    <tr>
      <td><span className="strong">{memberName(member)}</span>{isMe && ' (you)'}<small className="school-division">{member.email}</small></td>
      <td>
        {canSetRole ? (
          <select aria-label={`Role for ${memberName(member)}`} value={member.role} onChange={e => setRole(e.target.value as LeagueRole)}>
            {ROLE_ORDER.map(r => <option key={r} value={r}>{ROLE_NAMES[r]}</option>)}
          </select>
        ) : ROLE_NAMES[member.role]}
      </td>
      <td>
        {canManage ? (
          <select aria-label={`Team for ${memberName(member)}`} value={member.team_id ?? ''}
            onChange={e => e.target.value ? act('set_team_manager', { team: Number(e.target.value), manager: member.user_id })
              : act('set_team_manager', { team: member.team_id, manager: null })}>
            <option value="">No team</option>
            {teams.map(t => {
              const current = managerOf(t.id);
              return <option key={t.id} value={t.id}>{t.name}{current && current.user_id !== member.user_id ? ` (now ${memberName(current)})` : ''}</option>;
            })}
          </select>
        ) : teams.find(t => t.id === member.team_id)?.name ?? '—'}
      </td>
      <td className="num when">{day(member.joined_at)}</td>
      {canManage && (
        <td className="num">
          {canRemove && <button type="button" className="button small"
            onClick={() => confirm(`Remove ${memberName(member)} from the league? Their team stays, without a manager.`) && act('remove_member', { member: member.user_id })}>Remove</button>}
        </td>
      )}
    </tr>
  );
}

export function Members() {
  const { session, access, canManage, reloadAccess } = useAuth();
  const { data, error: loadError, reload } = useLoad(() => Promise.all([
    loadMembers(), loadTeams(),
    rows<Invite[]>(supabase.from('invites').select('email, role, site_admin, created_at').is('accepted_at', null).order('created_at')),
    rows<Admin[]>(supabase.from('site_admins').select('user_id, email').order('created_at')),
    rows<JobRun[]>(supabase.from('job_runs').select('job, finished_at, detail').order('job')),
  ]), []);
  const [invited, setInvited] = useState('');
  const [actionError, setActionError] = useState('');
  const me = session!.user.id;

  const changed = (error?: string) => {
    setActionError(error ?? '');
    reload();
    reloadAccess();
  };
  const removeInvite = async (email: string) => {
    if (email === invited) setInvited('');
    const { error } = await supabase.rpc('remove_invite', { invite_email: email });
    changed(error ? errorText(error) : undefined);
  };

  if (loadError) return <main className="shell"><p className="error" role="alert">{loadError}</p></main>;
  if (!data) return <main className="shell"><p>Loading…</p></main>;
  const [unsorted, teams, invites, admins, jobs] = data;
  const members = [...unsorted].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || memberName(a).localeCompare(memberName(b)));

  return (
    <main className="shell">
      <title>League members</title>
      <div className="heading"><h1>Members</h1><small>{members.length} in the league</small></div>
      <div className="scroll">
        <table className="people members" aria-label="League members">
          <thead><tr>
            <th scope="col">Member</th><th scope="col">Role</th><th scope="col">Team</th><th scope="col" className="when">Joined</th>
            {canManage && <th scope="col"><span className="visually-hidden">Remove</span></th>}
          </tr></thead>
          <tbody>
            {members.map(m => <MemberRow key={m.user_id} member={m} teams={teams} members={members} me={me} access={access} canManage={canManage} onChanged={changed} />)}
            {!members.length && <tr><td colSpan={5}>No one has joined yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {actionError && <p className="error" role="alert">{actionError}</p>}

      {canManage && (
        <section className="section" aria-labelledby="invites">
          <h2 className="subhead" id="invites">Add someone</h2>
          <p className="sectionnote">
            {access.siteAdmin
              ? <>This sets their role. Then create their account in Supabase under <strong>Authentication → Users → Add user</strong>, with the same email, a temporary password and <strong>Auto Confirm User</strong> checked. They can change the password on their Account page.</>
              : 'This sets their role. The site admin then creates their account.'}
          </p>
          <InviteForm access={access} onInvited={email => { setInvited(email); changed(); }} />
          {invited && (
            <p className="notice" role="status">
              Added {invited}. {access.siteAdmin ? 'Now create their account in Supabase.' : 'The site admin will create their account.'}
            </p>
          )}
          <h3 className="section">Waiting for an account</h3>
          <div className="scroll">
            <table className="people" aria-label="Waiting for an account">
              <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col" className="when">Added</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
              <tbody>
                {invites.map(i => (
                  <tr key={i.email}>
                    <td>{i.email}</td><td>{inviteRole(i)}</td><td className="num when">{day(i.created_at)}</td>
                    <td className="num"><button type="button" className="button small" onClick={() => removeInvite(i.email)}>Remove</button></td>
                  </tr>
                ))}
                {!invites.length && <tr><td colSpan={4}>Everyone added has an account.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {access.siteAdmin && (
        <section className="section" aria-labelledby="system">
          <h2 className="subhead" id="system">Site admin</h2>
          <p className="sectionnote">Site admins: {admins.map(a => a.email).join(', ')}</p>
          <p className="sectionnote">
            {jobs.length ? jobs.map(j => `${j.job === 'player sync' ? 'Player sync' : j.job} last ran ${when(j.finished_at)}`
              + (j.detail.players ? ` (${j.detail.players} players, ${j.detail.changed} changed)` : '')).join(' · ')
              : 'The player sync hasn’t reported a run yet. It runs every morning.'}
          </p>
        </section>
      )}
    </main>
  );
}
