import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../auth';
import {
  age, byPositionAndRating, loadClaims, loadLeague, loadPlayers, loadRatings, loadSpots, loadTeams, loadWaivers, POSITIONS, useLoad, weekday,
} from './data';
import { normalize } from './match';
import { MoveForm } from './MoveForm';
import { LoadError, Loading, PlayerName } from './ui';

const PAGE_SIZE = 50;
type Show = 'all' | 'available' | 'waivers' | 'rostered';

export function Players() {
  const { access } = useAuth();
  const mine = access.teamId;
  const { data, error, reload } = useLoad(() => Promise.all([loadPlayers(), loadRatings(), loadTeams(), loadSpots(), loadWaivers(), loadLeague(),
    mine ? loadClaims() : Promise.resolve([])]), [mine]);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState('All');
  const [show, setShow] = useState<Show>('all');
  const [inactive, setInactive] = useState(false);
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [players, ratings, teams, spots, waivers, league, claims] = data;
  const owner = new Map(spots.map(s => [s.player_id, s.team_id]));
  const clears = new Map(waivers.map(w => [w.player_id, w.until]));
  const claimed = new Set(claims.filter(c => c.status === 'pending').map(c => c.player_id));
  const teamName = new Map(teams.map(t => [t.id, t.name]));
  const myTeam = teams.find(t => t.id === mine);
  const byId = new Map(players.map(p => [p.id, p]));
  const sort = byPositionAndRating(ratings);
  const myRoster = spots.filter(s => s.team_id === mine).flatMap(spot => (byId.has(spot.player_id) ? [{ spot, player: byId.get(spot.player_id)! }] : []))
    .sort((a, b) => sort(a.player, b.player));

  const q = normalize(query);
  const rows = players
    .filter(p => (position === 'All' || p.position === position)
      && (inactive || p.active || owner.has(p.id))
      && (show === 'all' || (show === 'rostered') === owner.has(p.id)) && (show !== 'waivers' || clears.has(p.id))
      && (!q || normalize(`${p.name} ${p.nfl_team ?? ''}`).includes(q)))
    .sort((a, b) => (ratings.get(b.id) ?? -1) - (ratings.get(a.id) ?? -1) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  const start = page * PAGE_SIZE;
  const reset = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPage(0); setOpen(null); };
  const columns = myTeam ? 7 : 6;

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
            <option value="all">All players</option><option value="available">Available</option>
            <option value="waivers">On waivers</option><option value="rostered">On a team</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={inactive} onChange={e => reset(setInactive)(e.target.checked)} /> Include inactive players</label>
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      <div className="scroll">
        <table className="people" aria-label="Players">
          <thead><tr>
            <th scope="col">Player</th><th scope="col">Pos.</th><th scope="col" className="nfl">NFL</th><th scope="col" className="num when">Age</th>
            <th scope="col" className="num">Rating</th><th scope="col">Status</th>
            {myTeam && <th scope="col"><span className="visually-hidden">Add or claim</span></th>}
          </tr></thead>
          <tbody>
            {rows.slice(start, start + PAGE_SIZE).map(p => {
              const team = owner.get(p.id);
              const until = clears.get(p.id);
              const action = !myTeam || team ? null : until ? (claimed.has(p.id) ? 'claimed' : 'claim') : p.active ? 'add' : null;
              return (
                <Fragment key={p.id}>
                  <tr>
                    <td><PlayerName player={p} rated={ratings.has(p.id)} /></td>
                    <td className="pos" data-pos={p.position}>{p.position}</td>
                    <td className="nfl">{p.nfl_team ?? 'FA'}</td>
                    <td className="num when">{age(p) ?? '—'}</td>
                    <td className="num">{ratings.get(p.id) ?? '—'}</td>
                    <td>{team ? <Link to={`/team/${team}`}>{teamName.get(team)}</Link>
                      : until ? <span className="muted">Waivers until {weekday(until)}</span> : <span className="muted">Free agent</span>}</td>
                    {myTeam && (
                      <td className="num">
                        {action === 'claimed' ? <Link to={`/team/${mine}`} className="muted">Claimed</Link>
                          : action && <button type="button" className="button small" aria-expanded={open === p.id}
                            onClick={() => { setOpen(open === p.id ? null : p.id); setNotice(''); }}>{action === 'add' ? 'Add' : 'Claim'}</button>}
                      </td>
                    )}
                  </tr>
                  {myTeam && open === p.id && (action === 'add' || action === 'claim') && (
                    <tr><td colSpan={columns} className="editor-cell">
                      <MoveForm kind={action} player={p} league={league} team={myTeam} roster={myRoster}
                        onDone={message => { setOpen(null); setNotice(message); reload(); }} onCancel={() => setOpen(null)} />
                    </td></tr>
                  )}
                </Fragment>
              );
            })}
            {!rows.length && <tr><td colSpan={columns}>No players match these filters.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="paging">
        <p aria-live="polite">{rows.length ? `${start + 1}–${Math.min(start + PAGE_SIZE, rows.length)} of ${rows.length.toLocaleString()} players` : '0 players'}</p>
        <div className="actions">
          <button type="button" disabled={page === 0} onClick={() => { setPage(page - 1); setOpen(null); }}>Previous</button>
          <button type="button" disabled={start + PAGE_SIZE >= rows.length} onClick={() => { setPage(page + 1); setOpen(null); }}>Next</button>
        </div>
      </div>
    </main>
  );
}
