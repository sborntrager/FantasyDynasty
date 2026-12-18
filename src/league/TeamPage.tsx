import { useState, type FormEvent } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { errorText, useAuth } from '../auth';
import {
  activeLimit, age, byPositionAndRating, call, loadLeague, loadMembers, loadPlayers, loadRatings, loadSpots, loadTeams,
  memberName, STATUS_NAMES, useLoad, type Player, type RosterStatus, type Spot, type Team,
} from './data';
import { matchLines, normalize, type LineMatch } from './match';

const STATUSES: RosterStatus[] = ['active', 'ir', 'taxi'];

export function TeamPage() {
  const { teamId } = useParams();
  const { access } = useAuth();
  if (teamId) return <TeamView key={teamId} id={Number(teamId)} />;
  if (access.teamId) return <Navigate to={`/team/${access.teamId}`} replace />;
  return (
    <main className="shell narrow">
      <h1>My team</h1>
      <p className="sectionnote">You don’t manage a team yet. The commissioner assigns teams on the <Link to="/league/members">Members</Link> page.</p>
    </main>
  );
}

/** Runs an action with a busy flag and an error message. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
  return { busy, error, run };
}

function PlayerName({ player, rated }: { player: Player; rated: boolean }) {
  return (
    <>
      {rated ? <Link className="strong" to={`/research/nfl/${player.id}`}>{player.name}</Link> : <span className="strong">{player.name}</span>}
      {player.injury_status && <small className="injury">{player.injury_status}</small>}
    </>
  );
}

function TeamView({ id }: { id: number }) {
  const { access, canManage } = useAuth();
  const { data, error, reload } = useLoad(() => Promise.all([loadLeague(), loadTeams(), loadMembers(), loadSpots(), loadPlayers(), loadRatings()]), [id]);
  const [editing, setEditing] = useState(false);

  if (error) return <main className="shell"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="shell"><p>Loading…</p></main>;
  const [league, teams, members, spots, players, ratings] = data;
  const team = teams.find(t => t.id === id);
  if (!team) return <main className="shell"><h1>No such team</h1><p className="sectionnote"><Link to="/league">Back to the league</Link></p></main>;

  const manager = members.find(m => m.team_id === id);
  const byId = new Map(players.map(p => [p.id, p]));
  const roster = spots.filter(s => s.team_id === id).flatMap(spot => (byId.has(spot.player_id) ? [{ spot, player: byId.get(spot.player_id)! }] : []));
  const sort = byPositionAndRating(ratings);
  const slots = league.roster_slots;
  const limits: Record<RosterStatus, number> = { active: activeLimit(slots), ir: slots.IR, taxi: slots.TAXI };
  const count = (status: RosterStatus) => roster.filter(r => r.spot.status === status).length;

  return (
    <main className="shell">
      <title>{team.name}</title>
      <TeamHeading team={team} manager={manager ? memberName(manager) : null} canRename={canManage || access.teamId === id} onRenamed={reload} />
      <p className="sectionnote">{STATUSES.filter(s => s === 'active' || limits[s] > 0).map(s => `${STATUS_NAMES[s]} ${count(s)} of ${limits[s]}`).join(' · ')}</p>
      {canManage && (
        <p><button type="button" className="button small" aria-pressed={editing} onClick={() => setEditing(!editing)}>{editing ? 'Done editing' : 'Edit roster'}</button></p>
      )}
      {STATUSES.filter(s => s === 'active' || count(s) > 0).map(status => (
        <section key={status} className="roster" aria-label={`${STATUS_NAMES[status]} players`}>
          {status !== 'active' && <h2 className="subhead">{STATUS_NAMES[status]}</h2>}
          <div className="scroll">
            <table className={editing ? 'people editing' : 'people'}>
              <thead><tr>
                <th scope="col">Pos.</th><th scope="col">Player</th><th scope="col" className="nfl">NFL</th>
                <th scope="col" className="num when">Age</th><th scope="col" className="num">Rating</th>
                {editing && <th scope="col"><span className="visually-hidden">Change</span></th>}
              </tr></thead>
              <tbody>
                {roster.filter(r => r.spot.status === status).sort((a, b) => sort(a.player, b.player)).map(({ spot, player }) => (
                  <RosterRow key={player.id} player={player} spot={spot} rating={ratings.get(player.id)} editing={editing} teams={teams} onChanged={reload} />
                ))}
                {status === 'active' && !count('active') && <tr><td colSpan={editing ? 6 : 5}>No players yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {editing && <AddPlayers team={team} players={players} spots={spots} teams={teams} ratings={ratings} onAdded={reload} />}
    </main>
  );
}

function TeamHeading({ team, manager, canRename, onRenamed }: { team: Team; manager: string | null; canRename: boolean; onRenamed: () => void }) {
  const [name, setName] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await call('rename_team', { team: team.id, new_name: name });
      setName(null);
      onRenamed();
    });
  };
  if (name !== null) {
    return (
      <form className="form rename" onSubmit={save}>
        <label>Team name<input value={name} maxLength={40} required autoFocus onChange={e => setName(e.target.value)} /></label>
        <div className="actions">
          <button className="button primary" disabled={busy}>Save</button>
          <button type="button" className="button" onClick={() => setName(null)}>Cancel</button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    );
  }
  return (
    <div className="heading">
      <h1>{team.name}</h1>
      <small>
        {manager ?? 'No manager'}
        {canRename && <><br /><button type="button" className="link" onClick={() => setName(team.name)}>Rename</button></>}
      </small>
    </div>
  );
}

function RosterRow({ player, spot, rating, editing, teams, onChanged }: {
  player: Player; spot: Spot; rating?: number; editing: boolean; teams: Team[]; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [team, setTeam] = useState(spot.team_id);
  const [status, setStatus] = useState(spot.status);
  const { busy, error, run } = useAction();
  const save = () => run(async () => {
    await call('roster_update', { player: player.id, team, new_status: status });
    setOpen(false);
    onChanged();
  });
  const drop = () => {
    if (confirm(`Drop ${player.name} to free agency?`)) run(async () => { await call('roster_drop', { player_ids: [player.id] }); onChanged(); });
  };
  return (
    <>
      <tr>
        <td className="pos" data-pos={player.position}>{player.position}</td>
        <td><PlayerName player={player} rated={rating !== undefined} /></td>
        <td className="nfl">{player.nfl_team ?? 'FA'}</td>
        <td className="num when">{age(player) ?? '—'}</td>
        <td className="num">{rating ?? '—'}</td>
        {editing && <td className="num"><button type="button" className="button small" aria-expanded={open} onClick={() => setOpen(!open)}>Change</button></td>}
      </tr>
      {editing && open && (
        <tr>
          <td colSpan={6} className="row-editor">
            <label>Team
              <select value={team} onChange={e => setTeam(Number(e.target.value))}>{teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
            </label>
            <label>Status
              <select value={status} onChange={e => setStatus(e.target.value as RosterStatus)}>{STATUSES.map(s => <option key={s} value={s}>{STATUS_NAMES[s]}</option>)}</select>
            </label>
            <div className="actions">
              <button type="button" className="button primary small" disabled={busy} onClick={save}>Save</button>
              <button type="button" className="button small" disabled={busy} onClick={drop}>Drop</button>
            </div>
            {error && <p className="error" role="alert">{error}</p>}
          </td>
        </tr>
      )}
    </>
  );
}

function AddPlayers({ team, players, spots, teams, ratings, onAdded }: {
  team: Team; players: Player[]; spots: Spot[]; teams: Team[]; ratings: Map<string, number>; onAdded: () => void;
}) {
  const [mode, setMode] = useState<'search' | 'paste'>('search');
  const [status, setStatus] = useState<RosterStatus>('active');
  const [query, setQuery] = useState('');
  const [text, setText] = useState('');
  const [matches, setMatches] = useState<LineMatch<Player>[] | null>(null);
  const [choices, setChoices] = useState<Record<number, string>>({});
  const [added, setAdded] = useState('');
  const { busy, error, run } = useAction();

  const owner = new Map(spots.map(s => [s.player_id, s.team_id]));
  const teamName = (id: number) => teams.find(t => t.id === id)?.name ?? 'another team';
  const add = (ids: string[], names: string) => run(async () => {
    await call('roster_add', { team: team.id, player_ids: ids, new_status: status });
    setAdded(`Added ${names}.`);
    setQuery('');
    setMatches(null);
    setText('');
    setChoices({});
    onAdded();
  });

  const q = normalize(query);
  const results = q.length < 2 ? [] : players
    .filter(p => !owner.has(p.id) && normalize(p.name).includes(q))
    .sort((a, b) => Number(b.active) - Number(a.active) || (ratings.get(b.id) ?? -1) - (ratings.get(a.id) ?? -1) || a.name.localeCompare(b.name))
    .slice(0, 8);

  // Each pasted line resolves to a player, a player who is already on a team, or nothing.
  const picked = (matches ?? []).map((m, i) => (m.kind === 'match' ? m.player : m.kind === 'choose' ? m.options.find(p => p.id === choices[i]) : undefined));
  const ready = [...new Map(picked.filter((p): p is Player => !!p && !owner.has(p.id)).map(p => [p.id, p])).values()];
  const unmatched = (matches ?? []).filter(m => m.kind === 'none');

  return (
    <section className="section add-players" aria-labelledby="add-players">
      <h2 className="subhead" id="add-players">Add players to {team.name}</h2>
      <div className="add-controls">
        <div className="year" role="group" aria-label="How to add">
          <button type="button" aria-pressed={mode === 'search'} onClick={() => setMode('search')}>Search</button>
          <button type="button" aria-pressed={mode === 'paste'} onClick={() => setMode('paste')}>Paste a list</button>
        </div>
        <label>Add as
          <select value={status} onChange={e => setStatus(e.target.value as RosterStatus)}>{STATUSES.map(s => <option key={s} value={s}>{STATUS_NAMES[s]}</option>)}</select>
        </label>
      </div>

      {mode === 'search' ? (
        <>
          <label className="form">Player name<input type="search" value={query} onChange={e => { setQuery(e.target.value); setAdded(''); }} placeholder="Type at least 2 letters" /></label>
          {q.length >= 2 && (
            <ul className="results">
              {results.map(p => (
                <li key={p.id}>
                  <span><span className="pos" data-pos={p.position}>{p.position}</span> <strong>{p.name}</strong> <small>{p.nfl_team ?? 'FA'}{p.active ? '' : ' · inactive'}{ratings.has(p.id) ? ` · rating ${ratings.get(p.id)}` : ''}</small></span>
                  <button type="button" className="button small" disabled={busy} onClick={() => add([p.id], p.name)}>Add</button>
                </li>
              ))}
              {!results.length && <li>No free agents match.</li>}
            </ul>
          )}
        </>
      ) : (
        <>
          <label className="form">One player per line. Extra text like team or position is fine.
            <textarea rows={8} value={text} onChange={e => { setText(e.target.value); setMatches(null); setAdded(''); }} />
          </label>
          <p><button type="button" className="button" disabled={!text.trim()} onClick={() => { setMatches(matchLines(text, players)); setChoices({}); }}>Match names</button></p>
          {matches && (
            <>
              <ul className="results">
                {matches.map((m, i) => m.kind === 'none' ? null : (
                  <li key={i}>
                    <span>
                      <small>{m.line}</small><br />
                      {m.kind === 'match' ? (
                        <><strong>{m.player.name}</strong> <small>{m.player.position} · {m.player.nfl_team ?? 'FA'}</small>
                          {owner.has(m.player.id) && <small className="injury">{owner.get(m.player.id) === team.id ? 'Already on this team' : `On ${teamName(owner.get(m.player.id)!)}`}</small>}</>
                      ) : (
                        <select aria-label={`Which ${m.options[0].name}?`} value={choices[i] ?? ''} onChange={e => setChoices({ ...choices, [i]: e.target.value })}>
                          <option value="">Which {m.options[0].name}?</option>
                          {m.options.map(p => <option key={p.id} value={p.id}>{p.name}, {p.position}, {p.nfl_team ?? 'FA'}{p.active ? '' : ', inactive'}</option>)}
                        </select>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {unmatched.length > 0 && (
                <details>
                  <summary>{unmatched.length} {unmatched.length === 1 ? 'line' : 'lines'} didn’t match a player</summary>
                  <ul>{unmatched.map((m, i) => <li key={i}>{m.line}</li>)}</ul>
                </details>
              )}
              <p><button type="button" className="button primary" disabled={busy || !ready.length}
                onClick={() => add(ready.map(p => p.id), `${ready.length} ${ready.length === 1 ? 'player' : 'players'}`)}>
                Add {ready.length} {ready.length === 1 ? 'player' : 'players'}
              </button></p>
            </>
          )}
        </>
      )}
      {added && <p className="notice" role="status">{added}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
