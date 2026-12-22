import { Link } from 'react-router';
import { useAuth } from '../auth';
import { supabase } from '../supabase';
import { describe, type Entry } from './activity';
import {
  loadLeague, loadMembers, loadPicks, loadPlayers, loadPlayoffs, loadSeasonMatchups, loadSpots, loadStandings, loadTeams, loadTransactions, memberName, rows, useLoad, when,
} from './data';
import { finishedWeeks, headline, weekRecap } from './stats';
import { nameLookup, TransactionList } from './Transactions';
import { LoadError, Loading } from './ui';

export function LeagueHome() {
  const { canManage } = useAuth();
  const { data, error } = useLoad(async () => {
    const league = await loadLeague();
    return Promise.all([league, loadTeams(), loadMembers(), loadSpots(),
      rows<Entry[]>(supabase.from('audit_log').select('id, action, details, actor, created_at').order('id', { ascending: false }).limit(30)),
      loadTransactions(10), loadPlayers(), loadPicks(), loadStandings(league.season), loadPlayoffs(league.season), loadSeasonMatchups(league.season)] as const);
  }, []);

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, , members, spots, activity, transactions, players, picks, standings, playoffs] = data;
  // Teams in standings order once games have been played; record shown with ties only if any.
  const played = standings.some(s => s.wins + s.losses + s.ties > 0);
  const anyTies = standings.some(s => s.ties > 0);
  const teams = played ? standings.map(s => data[1].find(t => t.id === s.team_id)!).filter(Boolean) : data[1];
  const record = new Map(standings.map(s => [s.team_id, s]));
  const faab = league.rules.waiver_type === 'faab';
  const manager = (team: number) => members.find(m => m.team_id === team);
  const names = new Map(members.map(m => [m.user_id, memberName(m)]));
  const recapWeek = finishedWeeks(data[10]).at(-1);
  const recap = recapWeek ? weekRecap(data[10], recapWeek, []) : null;

  return (
    <main className="shell">
      <title>{`${league.name} · League`}</title>
      <div className="heading"><h1>{league.name}</h1><small>{teams.length} teams</small></div>
      <p className="links">
        <Link to="/league/settings">{canManage ? 'Settings' : 'League settings'}</Link>
        <Link to="/league/members">Members</Link>
        <Link to="/league/schedule">Schedule</Link>
        <Link to="/scoreboard">Scoreboard</Link>
        <Link to="/league/playoffs">Playoffs</Link>
        <Link to="/league/history">History</Link>
        <Link to="/league/power">Power rankings</Link>
        <Link to="/league/recap">Recap</Link>
        <Link to="/league/records">Records</Link>
        <Link to="/league/battle">Sunday Battle</Link>
        <Link to="/draft">Rookie draft</Link>
        <Link to="/league/picks">Draft picks</Link>
        <Link to="/league/transactions">Transactions</Link>
      </p>

      {playoffs.champion && (
        <p className="champion" role="status"><span>{league.season} champion</span> {data[1].find(t => t.id === playoffs.champion)?.name}</p>
      )}
      {recap && !playoffs.champion && (
        <p className="recap-line"><Link className="strong" to={`/league/recap/${league.season}/${recap.week}`}>Week {recap.week} recap</Link>{' '}
          {headline(recap, id => data[1].find(t => t.id === id)?.name ?? 'A team')}</p>
      )}
      <div className="scroll">
        <table className="people" aria-label="Teams">
          <thead><tr>
            {played && <th scope="col" className="num">#</th>}
            <th scope="col">Team</th><th scope="col">Manager</th>
            {played && <><th scope="col" className="num">{anyTies ? 'W-L-T' : 'W-L'}</th><th scope="col" className="num">PF</th><th scope="col" className="num when">PA</th></>}
            <th scope="col" className="num when">Players</th>
            <th scope="col" className="num">Waiver</th>{faab && <th scope="col" className="num">FAAB</th>}</tr></thead>
          <tbody>
            {teams.map((team, i) => {
              const m = manager(team.id);
              const count = spots.filter(s => s.team_id === team.id).length;
              const r = record.get(team.id);
              return (
                <tr key={team.id} className={played && i === league.rules.playoff_teams ? 'cut' : undefined}>
                  {played && <td className="num">{i + 1}</td>}
                  <td><Link className="strong" to={`/team/${team.id}`}>{team.name}</Link>
                    {r?.clinched && <abbr className="standings-mark" title="Clinched a playoff spot">x</abbr>}
                    {r?.eliminated && <abbr className="standings-mark" title="Eliminated from the playoffs">e</abbr>}</td>
                  <td>{m ? memberName(m) : <span className="muted">No manager</span>}</td>
                  {played && r && <>
                    <td className="num">{r.wins}-{r.losses}{anyTies ? `-${r.ties}` : ''}</td>
                    <td className="num">{Number(r.points_for).toFixed(1)}</td>
                    <td className="num when">{Number(r.points_against).toFixed(1)}</td>
                  </>}
                  <td className="num when">{count}</td>
                  <td className="num">{team.waiver_priority}</td>
                  {faab && <td className="num">${team.faab_left}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {played && <p className="sectionnote">The top {league.rules.playoff_teams} make the playoffs. x: clinched a spot. e: eliminated.</p>}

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
