import { Link } from 'react-router';
import { useAuth } from '../auth';
import { supabase } from '../supabase';
import { describe, type Entry } from './activity';
import { loadLeague, loadMembers, loadSpots, loadTeams, memberName, rows, useLoad } from './data';

const when = (timestamp: string) => new Date(timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function LeagueHome() {
  const { canManage } = useAuth();
  const { data, error } = useLoad(() => Promise.all([loadLeague(), loadTeams(), loadMembers(), loadSpots(),
    rows<Entry[]>(supabase.from('audit_log').select('id, action, details, actor, created_at').order('id', { ascending: false }).limit(30))]), []);

  if (error) return <main className="shell"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="shell"><p>Loading…</p></main>;
  const [league, teams, members, spots, activity] = data;
  const manager = (team: number) => members.find(m => m.team_id === team);
  const names = new Map(members.map(m => [m.user_id, memberName(m)]));

  return (
    <main className="shell">
      <title>{`${league.name} · League`}</title>
      <div className="heading"><h1>{league.name}</h1><small>{teams.length} teams</small></div>
      <p className="links">
        <Link to="/league/settings">{canManage ? 'Settings' : 'League settings'}</Link>
        <Link to="/league/members">{canManage ? 'Members and invites' : 'Members'}</Link>
      </p>

      <div className="scroll">
        <table className="people" aria-label="Teams">
          <thead><tr><th scope="col">Team</th><th scope="col">Manager</th><th scope="col" className="num">Players</th></tr></thead>
          <tbody>
            {teams.map(team => {
              const m = manager(team.id);
              const count = spots.filter(s => s.team_id === team.id).length;
              return (
                <tr key={team.id}>
                  <td><Link className="strong" to={`/team/${team.id}`}>{team.name}</Link></td>
                  <td>{m ? memberName(m) : <span className="muted">No manager</span>}</td>
                  <td className="num">{count}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <section className="section" aria-labelledby="activity">
        <h2 className="subhead" id="activity">Recent activity</h2>
        {activity.length ? (
          <ul className="activity">
            {activity.map(entry => (
              <li key={entry.id}>
                <span>{describe(entry, entry.actor ? names.get(entry.actor) ?? 'A site admin' : 'Someone')}</span>
                <small>{when(entry.created_at)}</small>
              </li>
            ))}
          </ul>
        ) : <p className="sectionnote">Nothing yet.</p>}
      </section>
    </main>
  );
}
