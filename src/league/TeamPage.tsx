import { useState, type FormEvent } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { useAuth } from '../auth';
import {
  activeLimit, age, byPositionAndRating, call, loadClaims, loadLeague, loadMembers, loadPicks, loadPlayers, loadRatings, loadSpots,
  loadTeams, loadWaivers, memberName, STATUS_NAMES, useLoad, weekday,
  type Claim, type League, type Pick, type Player, type RosterStatus, type Spot, type Team, type Waiver,
} from './data';
import { matchLines, normalize, type LineMatch } from './match';
import { LineupSection } from './Lineup';
import { MoveForm, type RosterEntry } from './MoveForm';
import { LoadError, Loading, PlayerName, useAction } from './ui';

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

function TeamView({ id }: { id: number }) {
  const { access, canManage } = useAuth();
  const mine = access.teamId === id;
  const { data, error, reload } = useLoad(() => Promise.all([loadLeague(), loadTeams(), loadMembers(), loadSpots(), loadPlayers(), loadRatings(),
    loadPicks(), mine ? loadClaims() : Promise.resolve([]), mine ? loadWaivers() : Promise.resolve([])]), [id, mine]);
  const [editing, setEditing] = useState(false);

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, teams, members, spots, players, ratings, picks, claims, waivers] = data;
  const team = teams.find(t => t.id === id);
  if (!team) return <main className="shell"><h1>No such team</h1><p className="sectionnote"><Link to="/league">Back to the league</Link></p></main>;

  const manager = members.find(m => m.team_id === id);
  const byId = new Map(players.map(p => [p.id, p]));
  const sort = byPositionAndRating(ratings);
  const roster = spots.filter(s => s.team_id === id).flatMap(spot => (byId.has(spot.player_id) ? [{ spot, player: byId.get(spot.player_id)! }] : []))
    .sort((a, b) => sort(a.player, b.player));
  const slots = league.roster_slots;
  const limits: Record<RosterStatus, number> = { active: activeLimit(slots), ir: slots.IR, taxi: slots.TAXI };
  const count = (status: RosterStatus) => roster.filter(r => r.spot.status === status).length;
  const mode = editing ? 'commissioner' : mine ? 'manager' : 'view';
  const teamName = (t: number) => teams.find(x => x.id === t)?.name ?? 'another team';

  return (
    <main className="shell">
      <title>{team.name}</title>
      <TeamHeading team={team} manager={manager ? memberName(manager) : null} canRename={canManage || mine} onRenamed={reload} />
      <p className="sectionnote">
        {STATUSES.filter(s => s === 'active' || limits[s] > 0).map(s => `${STATUS_NAMES[s]} ${count(s)} of ${limits[s]}`).join(' · ')}
        {` · Waiver priority ${team.waiver_priority}`}{league.rules.waiver_type === 'faab' && ` · $${team.faab_left} FAAB left`}
      </p>
      {count('active') > limits.active && (
        <p className="error" role="status">
          {count('active')} active players; the limit is {limits.active}. {mine ? 'Drop players or move them to IR or the taxi squad before changing your lineup.'
            : 'The manager has to drop players or move them to IR or the taxi squad before changing the lineup.'}
        </p>
      )}
      <p className="tools">
        {!mine && access.teamId && <Link className="button small" to={`/trades/new/${id}`}>Propose a trade</Link>}
        {canManage && <button type="button" className="button small" aria-pressed={editing} onClick={() => setEditing(!editing)}>{editing ? 'Done editing' : 'Edit roster (commissioner)'}</button>}
      </p>
      <LineupSection league={league} team={team} active={roster.filter(r => r.spot.status === 'active').map(r => r.player)} everyone={byId} ratings={ratings}
        editable={mine || canManage} commissioner={canManage} />
      <h2 className="subhead section">Roster</h2>
      {STATUSES.filter(s => s === 'active' || count(s) > 0).map(status => (
        <section key={status} className="roster" aria-label={`${STATUS_NAMES[status]} players`}>
          {status !== 'active' && <h2 className="subhead">{STATUS_NAMES[status]}</h2>}
          <div className="scroll">
            <table className={mode === 'view' ? 'people' : 'people editing'}>
              <thead><tr>
                <th scope="col">Pos.</th><th scope="col">Player</th><th scope="col" className="nfl">NFL</th>
                <th scope="col" className="num when">Age</th><th scope="col" className="num">Rating</th>
                {mode !== 'view' && <th scope="col"><span className="visually-hidden">Change</span></th>}
              </tr></thead>
              <tbody>
                {roster.filter(r => r.spot.status === status).map(({ spot, player }) => (
                  <RosterRow key={player.id} player={player} spot={spot} rating={ratings.get(player.id)} mode={mode} league={league} limits={limits}
                    teams={teams} onChanged={reload} />
                ))}
                {status === 'active' && !count('active') && <tr><td colSpan={mode === 'view' ? 5 : 6}>No players yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {editing && <AddPlayers team={team} players={players} spots={spots} teams={teams} ratings={ratings} onAdded={reload} />}
      {mine && <Claims league={league} team={team} claims={claims} waivers={waivers} roster={roster} byId={byId} onChanged={reload} />}
      <TeamPicks picks={picks.filter(p => p.team_id === id && !p.player_id)} teamName={teamName} />
    </main>
  );
}

/** The team's draft picks by season. */
function TeamPicks({ picks, teamName }: { picks: Pick[]; teamName: (id: number) => string }) {
  const seasons = [...new Set(picks.map(p => p.season))];
  return (
    <section className="section" aria-labelledby="picks">
      <h2 className="subhead" id="picks">Draft picks</h2>
      {seasons.length ? (
        <ul className="activity">
          {seasons.map(season => (
            <li key={season}>
              <span><strong className="strong">{season}</strong>{' '}
                {picks.filter(p => p.season === season).map(p => `Rd ${p.round}${p.original_team === p.team_id ? '' : ` (${teamName(p.original_team)})`}`).join(', ')}</span>
            </li>
          ))}
        </ul>
      ) : <p className="sectionnote">No picks.</p>}
      <p className="sectionnote"><Link to="/league/picks">Every team’s picks</Link></p>
    </section>
  );
}

/** Your pending waiver claims, in the order they're tried, and recent results. */
function Claims({ league, team, claims, waivers, roster, byId, onChanged }: {
  league: League; team: Team; claims: Claim[]; waivers: Waiver[]; roster: RosterEntry[]; byId: Map<string, Player>; onChanged: () => void;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const pending = claims.filter(c => c.status === 'pending').sort((a, b) => a.rank - b.rank);
  const results = claims.filter(c => c.status !== 'pending').slice(0, 10);
  if (!pending.length && !results.length) return null;
  const name = (id: string | null) => (id ? byId.get(id)?.name ?? 'Unknown player' : '');
  const clears = (id: string) => waivers.find(w => w.player_id === id)?.until;
  const move = (from: number, to: number) => run(async () => {
    const order = pending.map(c => c.id);
    order.splice(to, 0, ...order.splice(from, 1));
    await call('order_claims', { claims: order });
    onChanged();
  });
  const cancel = (claim: Claim) => run(async () => { await call('cancel_claim', { claim: claim.id }); setNotice(''); onChanged(); });

  return (
    <section className="section" aria-labelledby="claims">
      <h2 className="subhead" id="claims">Waiver claims</h2>
      {pending.length > 0 && <p className="sectionnote">Claims are tried top to bottom. Only you can see them.</p>}
      {pending.length > 0 && <ol className="claims">
        {pending.map((c, i) => {
          const player = byId.get(c.player_id);
          const until = clears(c.player_id);
          return (
            <li key={c.id}>
              <div className="claim-line">
                <span>
                  <strong className="strong">{player?.name}</strong>
                  <small>{[c.drop_player_id && `drop ${name(c.drop_player_id)}`, league.rules.waiver_type === 'faab' && `$${c.bid}`,
                    until && `waivers end ${weekday(until)}`].filter(Boolean).join(' · ')}</small>
                </span>
                <span className="actions">
                  <button type="button" className="button small" disabled={busy || i === 0} aria-label={`Move ${player?.name} up`} onClick={() => move(i, i - 1)}>↑</button>
                  <button type="button" className="button small" disabled={busy || i === pending.length - 1} aria-label={`Move ${player?.name} down`} onClick={() => move(i, i + 1)}>↓</button>
                  <button type="button" className="button small" aria-expanded={editing === c.id} onClick={() => setEditing(editing === c.id ? null : c.id)}>Edit</button>
                  <button type="button" className="button small" disabled={busy} onClick={() => cancel(c)}>Cancel</button>
                </span>
              </div>
              {editing === c.id && player && (
                <MoveForm kind="edit" player={player} league={league} team={team} roster={roster} claim={c}
                  onDone={message => { setEditing(null); setNotice(message); onChanged(); }} onCancel={() => setEditing(null)} />
              )}
            </li>
          );
        })}
      </ol>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {results.length > 0 && (
        <>
          <h3 className="section">Recent results</h3>
          <ul className="activity">
            {results.map(c => (
              <li key={c.id}>
                <span>{c.status === 'won' ? `Won ${name(c.player_id)}${c.bid ? ` for $${c.bid}` : ''}` : `Lost ${name(c.player_id)}: ${c.result}`}</span>
                {c.processed_at && <small>{weekday(c.processed_at)}</small>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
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

/** A roster row. Managers move their own players and drop them to waivers; commissioners move anyone anywhere. */
function RosterRow({ player, spot, rating, mode, league, limits, teams, onChanged }: {
  player: Player; spot: Spot; rating?: number; mode: 'view' | 'manager' | 'commissioner'; league: League;
  limits: Record<RosterStatus, number>; teams: Team[]; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [team, setTeam] = useState(spot.team_id);
  const [status, setStatus] = useState(spot.status);
  const { busy, error, run } = useAction();
  const commissioner = mode === 'commissioner';
  const save = () => run(async () => {
    if (commissioner) await call('roster_update', { player: player.id, team, new_status: status });
    else await call('set_roster_status', { player: player.id, new_status: status });
    setOpen(false);
    onChanged();
  });
  const waiverDays = league.rules.waiver_days;
  const drop = () => {
    const question = commissioner ? `Drop ${player.name} to free agency, skipping waivers?`
      : `Drop ${player.name}? ${waiverDays ? `They go on waivers for ${waiverDays} ${waiverDays === 1 ? 'day' : 'days'}.` : 'They become a free agent.'}`;
    if (confirm(question)) {
      run(async () => {
        if (commissioner) await call('roster_drop', { player_ids: [player.id] });
        else await call('drop_player', { player: player.id });
        onChanged();
      });
    }
  };
  const statuses = STATUSES.filter(s => commissioner || s === 'active' || s === spot.status || limits[s] > 0);
  return (
    <>
      <tr>
        <td className="pos" data-pos={player.position}>{player.position}</td>
        <td><PlayerName player={player} rated={rating !== undefined} /></td>
        <td className="nfl">{player.nfl_team ?? 'FA'}</td>
        <td className="num when">{age(player) ?? '—'}</td>
        <td className="num">{rating ?? '—'}</td>
        {mode !== 'view' && <td className="num"><button type="button" className="button small" aria-expanded={open} aria-label={`Change ${player.name}`} onClick={() => setOpen(!open)}>Change</button></td>}
      </tr>
      {mode !== 'view' && open && (
        <tr>
          <td colSpan={6} className="row-editor">
            {commissioner && (
              <label>Team
                <select value={team} onChange={e => setTeam(Number(e.target.value))}>{teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
              </label>
            )}
            {statuses.length > 1 && (
              <label>Status
                <select value={status} onChange={e => setStatus(e.target.value as RosterStatus)}>{statuses.map(s => <option key={s} value={s}>{STATUS_NAMES[s]}</option>)}</select>
              </label>
            )}
            <div className="actions">
              {(commissioner || statuses.length > 1) && <button type="button" className="button primary small" disabled={busy} onClick={save}>Save</button>}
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
