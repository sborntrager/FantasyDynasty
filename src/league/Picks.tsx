import { useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../auth';
import { call, loadPicks, loadTeams, useLoad } from './data';
import { LoadError, Loading, useAction } from './ui';

/** Who owns each team's rookie draft picks. Commissioners can change owners, e.g. to enter trades made before the site. */
export function Picks() {
  const { canManage } = useAuth();
  const { data, error, reload } = useLoad(() => Promise.all([loadPicks(), loadTeams()]), []);
  const [editing, setEditing] = useState(false);
  const { busy, error: actionError, run } = useAction();
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [picks, teams] = data;
  const teamName = new Map(teams.map(t => [t.id, t.name]));
  const seasons = [...new Set(picks.map(p => p.season))];
  const rounds = [...new Set(picks.map(p => p.round))].sort((a, b) => a - b);
  const setOwner = (pick: number, team: number) => run(async () => { await call('set_pick_owner', { pick, team }); reload(); });

  return (
    <main className="shell">
      <title>Draft picks</title>
      <div className="heading"><h1>Draft picks</h1><small><Link to="/league">League</Link></small></div>
      <p className="sectionnote">Each row is a team’s own picks; the cells show who owns them now.</p>
      {canManage && (
        <p className="tools"><button type="button" className="button small" aria-pressed={editing} onClick={() => setEditing(!editing)}>
          {editing ? 'Done' : 'Change owners'}
        </button></p>
      )}
      {actionError && <p className="error" role="alert">{actionError}</p>}
      {seasons.map(season => (
        <section key={season} className="roster" aria-labelledby={`season-${season}`}>
          <h2 className="subhead" id={`season-${season}`}>{season} rookie draft</h2>
          <div className="scroll">
            <table className="people picks">
              <thead><tr><th scope="col">Team</th>{rounds.map(r => <th key={r} scope="col">Rd {r}</th>)}</tr></thead>
              <tbody>
                {teams.map(team => (
                  <tr key={team.id}>
                    <td><Link className="strong" to={`/team/${team.id}`}>{team.name}</Link></td>
                    {rounds.map(round => {
                      const pick = picks.find(p => p.season === season && p.round === round && p.original_team === team.id);
                      if (!pick) return <td key={round} />;
                      return (
                        <td key={round}>
                          {editing ? (
                            <select aria-label={`Owner of ${team.name}’s ${season} round ${round} pick`} value={pick.team_id} disabled={busy}
                              onChange={e => setOwner(pick.id, Number(e.target.value))}>
                              {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                            </select>
                          ) : pick.team_id === team.id ? <span className="muted">Own</span> : <span className="traded">{teamName.get(pick.team_id)}</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </main>
  );
}
