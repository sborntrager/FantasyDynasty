import { useState } from 'react';
import { Link } from 'react-router';
import { age, loadPlayers, loadRatings, loadSpots, loadTeams, POSITIONS, useLoad } from './data';
import { normalize } from './match';

const PAGE_SIZE = 50;
type Show = 'all' | 'available' | 'rostered';

export function Players() {
  const { data, error } = useLoad(() => Promise.all([loadPlayers(), loadRatings(), loadTeams(), loadSpots()]), []);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState('All');
  const [show, setShow] = useState<Show>('all');
  const [inactive, setInactive] = useState(false);
  const [page, setPage] = useState(0);

  if (error) return <main className="shell"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="shell"><p>Loading…</p></main>;
  const [players, ratings, teams, spots] = data;
  const owner = new Map(spots.map(s => [s.player_id, s.team_id]));
  const teamName = new Map(teams.map(t => [t.id, t.name]));

  const q = normalize(query);
  const rows = players
    .filter(p => (position === 'All' || p.position === position)
      && (inactive || p.active || owner.has(p.id))
      && (show === 'all' || (show === 'available') !== owner.has(p.id))
      && (!q || normalize(`${p.name} ${p.nfl_team ?? ''}`).includes(q)))
    .sort((a, b) => (ratings.get(b.id) ?? -1) - (ratings.get(a.id) ?? -1) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  const start = page * PAGE_SIZE;
  const reset = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPage(0); };

  return (
    <main className="shell">
      <title>Players</title>
      <div className="heading"><h1>Players</h1><small>Sorted by dynasty rating</small></div>
      <div className="draft-filters player-filters">
        <label>Player or NFL team<input type="search" value={query} onChange={e => reset(setQuery)(e.target.value)} placeholder="Search" /></label>
        <label>Position
          <select value={position} onChange={e => reset(setPosition)(e.target.value)}>
            {['All', ...POSITIONS].map(p => <option key={p}>{p}</option>)}
          </select>
        </label>
        <label>Show
          <select value={show} onChange={e => reset(setShow)(e.target.value as Show)}>
            <option value="all">All players</option><option value="available">Free agents</option><option value="rostered">On a team</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={inactive} onChange={e => reset(setInactive)(e.target.checked)} /> Include inactive players</label>
      </div>
      <div className="scroll">
        <table className="people" aria-label="Players">
          <thead><tr>
            <th scope="col">Player</th><th scope="col">Pos.</th><th scope="col">NFL</th><th scope="col" className="num when">Age</th>
            <th scope="col" className="num">Rating</th><th scope="col">Team</th>
          </tr></thead>
          <tbody>
            {rows.slice(start, start + PAGE_SIZE).map(p => {
              const team = owner.get(p.id);
              return (
                <tr key={p.id}>
                  <td>
                    {ratings.has(p.id) ? <Link className="strong" to={`/research/nfl/${p.id}`}>{p.name}</Link> : <span className="strong">{p.name}</span>}
                    {p.injury_status && <small className="injury">{p.injury_status}</small>}
                  </td>
                  <td className="pos" data-pos={p.position}>{p.position}</td>
                  <td>{p.nfl_team ?? 'FA'}</td>
                  <td className="num when">{age(p) ?? '—'}</td>
                  <td className="num">{ratings.get(p.id) ?? '—'}</td>
                  <td>{team ? <Link to={`/team/${team}`}>{teamName.get(team)}</Link> : <span className="muted">Free agent</span>}</td>
                </tr>
              );
            })}
            {!rows.length && <tr><td colSpan={6}>No players match these filters.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="paging">
        <p aria-live="polite">{rows.length ? `${start + 1}–${Math.min(start + PAGE_SIZE, rows.length)} of ${rows.length.toLocaleString()} players` : '0 players'}</p>
        <div className="actions">
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <button type="button" disabled={start + PAGE_SIZE >= rows.length} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      </div>
    </main>
  );
}
