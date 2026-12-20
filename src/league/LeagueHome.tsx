import { Link } from 'react-router';
import { useAuth } from '../auth';
import { supabase } from '../supabase';
import { describe, type Entry } from './activity';
import { loadLeague, loadMembers, loadPicks, loadPlayers, loadSpots, loadTeams, loadTransactions, memberName, rows, useLoad, when } from './data';
import { nameLookup, TransactionList } from './Transactions';
import { LoadError, Loading } from './ui';

export function LeagueHome() {
  const { canManage } = useAuth();
  const { data, error } = useLoad(() => Promise.all([loadLeague(), loadTeams(), loadMembers(), loadSpots(),
    rows<Entry[]>(supabase.from('audit_log').select('id, action, details, actor, created_at').order('id', { ascending: false }).limit(30)),
    loadTransactions(10), loadPlayers(), loadPicks()]), []);

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, teams, members, spots, activity, transactions, players, picks] = data;
  const faab = league.rules.waiver_type === 'faab';
  const manager = (team: number) => members.find(m => m.team_id === team);
  const names = new Map(members.map(m => [m.user_id, memberName(m)]));

  return (
    <main className="shell">
      <title>{`${league.name} · League`}</title>
      <div className="heading"><h1>{league.name}</h1><small>{teams.length} teams</small></div>
      <p className="links">
        <Link to="/league/settings">{canManage ? 'Settings' : 'League settings'}</Link>
        <Link to="/league/members">Members</Link>
        <Link to="/draft">Rookie draft</Link>
        <Link to="/league/picks">Draft picks</Link>
        <Link to="/league/transactions">Transactions</Link>
      </p>

      <div className="scroll">
        <table className="people" aria-label="Teams">
          <thead><tr><th scope="col">Team</th><th scope="col">Manager</th><th scope="col" className="num">Players</th>
            <th scope="col" className="num">Waiver</th>{faab && <th scope="col" className="num">FAAB</th>}</tr></thead>
          <tbody>
            {teams.map(team => {
              const m = manager(team.id);
              const count = spots.filter(s => s.team_id === team.id).length;
              return (
                <tr key={team.id}>
                  <td><Link className="strong" to={`/team/${team.id}`}>{team.name}</Link></td>
                  <td>{m ? memberName(m) : <span className="muted">No manager</span>}</td>
                  <td className="num">{count}</td>
                  <td className="num">{team.waiver_priority}</td>
                  {faab && <td className="num">${team.faab_left}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <section className="section" aria-labelledby="transactions">
        <h2 className="subhead" id="transactions">Latest transactions</h2>
        <TransactionList transactions={transactions} names={nameLookup(teams, players, picks)} />
        {transactions.length === 10 && <p className="sectionnote"><Link to="/league/transactions">All transactions</Link></p>}
      </section>

      <section className="section" aria-labelledby="activity">
        <h2 className="subhead" id="activity">League activity</h2>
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
