import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../auth';
import {
  age, call, callFor, loadDraftRankings, loadDrafts, loadPicks, loadPlayers, loadQueue, loadRatings, loadSpots, loadTeams, POSITIONS, useLoad,
  type Draft, type Pick, type Player, type Team,
} from './data';
import { normalize } from './match';
import { collegeBoardRanking } from './rookies';
import { LoadError, Loading, PlayerName, useAction } from './ui';

const CLOCKS: [minutes: number, label: string][] = [
  [0, 'No clock'], [1, '1 minute'], [2, '2 minutes'], [5, '5 minutes'], [10, '10 minutes'], [30, '30 minutes'],
  [60, '1 hour'], [240, '4 hours'], [480, '8 hours'], [720, '12 hours'], [1440, '24 hours'],
];
const clockLabel = (minutes: number) => CLOCKS.find(([m]) => m === minutes)?.[1] ?? `${minutes} minutes`;
const pickNumber = (p: Pick) => `${p.round}.${String(p.slot ?? 0).padStart(2, '0')}`;

function timeLeft(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [d, h, m] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  if (d) return `${d}d ${h}h`;
  return [h, m, s % 60].map((n, i) => (i ? String(n).padStart(2, '0') : String(n))).join(':');
}

/** The current time, ticking every second while `active`. */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export function DraftRoom() {
  const { access, canManage } = useAuth();
  const mine = access.teamId;
  const { data, error, reload } = useLoad(() => Promise.all([loadDrafts(), loadPicks(), loadTeams(), loadSpots(), loadPlayers(), loadRatings(),
    loadDraftRankings(), mine ? loadQueue() : Promise.resolve([])]), [mine]);

  const drafts = data?.[0] ?? [];
  const picks = data?.[1] ?? [];
  // The draft in progress, else the next one with picks to make, else the latest finished one.
  const unused = picks.filter(p => !p.player_id).map(p => p.season);
  const season = drafts.find(d => d.status !== 'complete')?.season ?? (unused.length ? Math.min(...unused) : drafts.at(-1)?.season);
  const draft = drafts.find(d => d.season === season);
  const running = draft?.status === 'live' || draft?.status === 'paused';

  // Everyone's board refreshes every few seconds while the draft runs.
  useEffect(() => {
    if (!running) return;
    const id = setInterval(reload, 5000);
    return () => clearInterval(id);
  }, [running, reload]);

  // When the clock runs out, ask the database to autopick (it checks the time itself).
  const now = useNow(draft?.status === 'live' && !!draft.deadline);
  const [notice, setNotice] = useState('');
  const expired = useRef('');
  useEffect(() => {
    if (draft?.status !== 'live' || !draft.deadline || Date.parse(draft.deadline) > now || expired.current === draft.deadline) return;
    expired.current = draft.deadline;
    call('check_draft_clock', {}).then(reload, reload);
  }, [draft, now, reload]);

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [, , teams, spots, players, ratings, rankings, queue] = data;
  if (season === undefined) {
    return <main className="shell narrow"><title>Rookie draft</title><h1>Rookie draft</h1><p className="sectionnote">There are no draft picks yet.</p></main>;
  }

  const seasonPicks = picks.filter(p => p.season === season);
  const current = seasonPicks.filter(p => !p.player_id && p.overall).sort((a, b) => a.overall! - b.overall!)[0];
  const teamName = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const myTeam = teams.find(t => t.id === mine);
  const canPick = !!current && ((draft?.status === 'live' && current.team_id === mine) || (canManage && running));

  return (
    <main className="shell draft-room">
      <title>{`${season} rookie draft`}</title>
      <div className="heading">
        <h1>{season} rookie draft</h1>
        <small>
          {Math.max(...seasonPicks.map(p => p.round))} rounds{draft && ` · ${draft.snake ? 'snake' : 'straight'} order · ${clockLabel(draft.clock_minutes)}`}
        </small>
      </div>
      <StatusLine draft={draft} current={current} mine={mine} now={now} teamName={teamName} canManage={canManage} />
      {canManage && (
        <Controls key={`${draft?.team_order}|${draft?.snake}|${draft?.clock_minutes}`} season={season} draft={draft} teams={teams} players={players}
          ranked={rankings.filter(r => r.season === season).length} onNotice={setNotice} onChanged={reload} />
      )}
      {notice && <p className="notice" role="status">{notice}</p>}
      <Board picks={seasonPicks} draft={draft} teams={teams} players={players} current={current} teamName={teamName} />
      <div className="draft-columns">
        <Available season={season} players={players} ratings={ratings} spots={spots} rankings={rankings} queue={queue}
          current={current} canPick={canPick} mine={mine} teamName={teamName} onChanged={reload} />
        {myTeam && <Queue team={myTeam} queue={queue} players={players} spots={spots} onChanged={reload} />}
      </div>
    </main>
  );
}

function StatusLine({ draft, current, mine, now, teamName, canManage }: {
  draft?: Draft; current?: Pick; mine: number | null; now: number; teamName: (id: number) => string; canManage: boolean;
}) {
  if (!draft) {
    return <p className="draft-status">{canManage ? 'Not set up yet. Set the order and clock below.' : 'The commissioner hasn’t set up this draft yet.'}</p>;
  }
  if (draft.status === 'setup') return <p className="draft-status">Set up and waiting to start.</p>;
  if (draft.status === 'complete') {
    return <p className="draft-status">The draft is complete. <Link to="/league/transactions">See every pick in Transactions</Link>.</p>;
  }
  if (!current) return <p className="draft-status">Finishing…</p>;
  const yours = current.team_id === mine;
  const clock = draft.status === 'paused' ? 'Paused'
    : draft.deadline ? `${timeLeft(Date.parse(draft.deadline) - now)} left`
      : draft.clock_minutes ? 'Time’s up. Waiting for the pick.' : 'No clock';
  return (
    <p className={yours ? 'draft-status on-clock mine' : 'draft-status on-clock'} role="status">
      <span>{yours ? <strong>You’re on the clock</strong> : <>On the clock: <strong>{teamName(current.team_id)}</strong></>}</span>
      <span>Pick {pickNumber(current)} (#{current.overall}){current.original_team !== current.team_id && ` · from ${teamName(current.original_team)}`}</span>
      <span className="clock">{clock}</span>
    </p>
  );
}

/** Commissioner tools: the order, type and clock before the start; pause, resume and undo during the draft. */
function Controls({ season, draft, teams, players, ranked, onNotice, onChanged }: {
  season: number; draft?: Draft; teams: Team[]; players: Player[]; ranked: number; onNotice: (message: string) => void; onChanged: () => void;
}) {
  const [order, setOrder] = useState(() => draft?.team_order ?? teams.map(t => t.id));
  const [snake, setSnake] = useState(draft?.snake ?? false);
  const [clock, setClock] = useState(draft?.clock_minutes ?? 0);
  const { busy, error, run, setError } = useAction();
  const setNotice = onNotice;
  // A new action replaces the last message.
  const go = (action: () => Promise<void>) => { setNotice(''); return run(action); };
  const teamName = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const status = draft?.status;
  const saved = !!draft && JSON.stringify(order) === JSON.stringify(draft.team_order) && snake === draft.snake && clock === draft.clock_minutes;
  const act = (fn: string, message: string) => go(async () => { await call(fn, { draft_season: season }); setNotice(message); onChanged(); });
  const move = (from: number, to: number) => setOrder(prev => {
    const next = [...prev];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
  });
  const loadRankings = () => go(async () => {
    const { ids, prospects } = await collegeBoardRanking(season, players);
    if (!ids.length) {
      setError(`None of the top ${season} prospects on the College draft board are in the NFL player list yet. Load again after the NFL draft.`);
      return;
    }
    const count = await callFor<number>('set_draft_rankings', { draft_season: season, player_ids: ids });
    setNotice(`Rankings loaded: ${count} of the top ${prospects} prospects are NFL players now.`);
    onChanged();
  });

  return (
    <section className="section draft-controls" aria-labelledby="draft-controls">
      <h2 className="subhead" id="draft-controls">Commissioner</h2>
      {(!status || status === 'setup') && (
        <>
          <p className="sectionnote">Round 1 order, first pick first. Picks follow their current owners, so traded picks go to the team that has them.</p>
          <ol className="claims">
            {order.map((id, i) => (
              <li key={id}>
                <div className="claim-line">
                  <span className="strong">{i + 1}. {teamName(id)}</span>
                  <span className="actions">
                    <button type="button" className="button small" disabled={busy || i === 0} aria-label={`Move ${teamName(id)} up`} onClick={() => move(i, i - 1)}>↑</button>
                    <button type="button" className="button small" disabled={busy || i === order.length - 1} aria-label={`Move ${teamName(id)} down`} onClick={() => move(i, i + 1)}>↓</button>
                  </span>
                </div>
              </li>
            ))}
          </ol>
          <div className="draft-setup">
            <div className="year" role="group" aria-label="Draft order type">
              <button type="button" aria-pressed={!snake} onClick={() => setSnake(false)}>Same order every round</button>
              <button type="button" aria-pressed={snake} onClick={() => setSnake(true)}>Snake</button>
            </div>
            <label>Pick clock
              <select value={clock} onChange={e => setClock(Number(e.target.value))}>
                {CLOCKS.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
              </select>
            </label>
          </div>
          <p className="sectionnote">With a clock, a team that runs out of time gets the first available player from its queue, then from the rankings. With no clock, nothing is picked automatically except for teams that turn on autopick.</p>
          <p className="tools">
            <button type="button" className="button" disabled={busy || saved} onClick={() => go(async () => {
              await call('setup_draft', { draft_season: season, team_ids: order, snake_order: snake, clock });
              setNotice('Draft setup saved.');
              onChanged();
            })}>Save setup</button>
            <button type="button" className="button primary" disabled={busy || !saved}
              onClick={() => confirm(`Start the ${season} draft now?`) && act('start_draft', 'The draft has started.')}>Start draft</button>
          </p>
        </>
      )}
      {status !== 'complete' && (
        <p className="tools">
          <button type="button" className="button small" disabled={busy} onClick={loadRankings}>Load rankings from the College draft board</button>
          <small>{ranked ? `${ranked} players ranked.` : 'No rankings yet. Autopick uses them after a team’s queue.'}</small>
        </p>
      )}
      {status && status !== 'setup' && (
        <p className="tools">
          {status === 'live' && <button type="button" className="button" disabled={busy} onClick={() => act('pause_draft', 'Draft paused.')}>Pause</button>}
          {status === 'paused' && <button type="button" className="button primary" disabled={busy} onClick={() => act('resume_draft', 'Draft resumed.')}>Resume</button>}
          <button type="button" className="button" disabled={busy}
            onClick={() => confirm('Undo the latest pick? The player goes back to the pool and the draft pauses.') && act('undo_pick', 'Latest pick undone. The draft is paused.')}>
            Undo latest pick
          </button>
          {status === 'paused' && <small>While paused you can still make the pick on the clock, for example to enter a draft held offline.</small>}
        </p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** “T. Koziol”: board cells are narrow. */
const shortName = (name: string) => {
  const [first, ...rest] = name.split(' ');
  return rest.length ? `${first[0]}. ${rest.join(' ')}` : name;
};

/** Rounds down, picks across. Each cell shows the team that owns the pick and, once made, the player. */
function Board({ picks, draft, teams, players, current, teamName }: {
  picks: Pick[]; draft?: Draft; teams: Team[]; players: Player[]; current?: Pick; teamName: (id: number) => string;
}) {
  const order = draft?.team_order ?? teams.map(t => t.id);
  const byId = new Map(players.map(p => [p.id, p]));
  const rounds = [...new Set(picks.map(p => p.round))].sort((a, b) => a - b);
  // Before setup the picks have no slots yet: show them in team order.
  const slotOf = (p: Pick) => p.slot ?? order.indexOf(p.original_team) + 1;
  return (
    <section className="section" aria-label="Draft board">
      <div className="scroll">
        <table className="board-grid">
          <thead><tr><th scope="col">Rd</th>{order.map((_, i) => <th key={i} scope="col">{i + 1}</th>)}</tr></thead>
          <tbody>
            {rounds.map(round => (
              <tr key={round}>
                <th scope="row">{round}</th>
                {order.map((_, i) => {
                  const pick = picks.find(p => p.round === round && slotOf(p) === i + 1);
                  if (!pick) return <td key={i} />;
                  const player = pick.player_id ? byId.get(pick.player_id) : undefined;
                  return (
                    <td key={i} className={pick.id === current?.id ? 'current' : player ? 'made' : undefined}>
                      <small>{round}.{String(i + 1).padStart(2, '0')}{pick.auto && ' · auto'}</small>
                      <span className="owner">{teamName(pick.team_id)}</span>
                      {pick.original_team !== pick.team_id && <small>via {teamName(pick.original_team)}</small>}
                      {player && <strong title={player.name}><span className="pos" data-pos={player.position}>{player.position}</span> {shortName(player.name)}</strong>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const PAGE = 50;

function Available({ season, players, ratings, spots, rankings, queue, current, canPick, mine, teamName, onChanged }: {
  season: number; players: Player[]; ratings: Map<string, number>; spots: { player_id: string }[];
  rankings: { season: number; player_id: string; rank: number }[]; queue: { player_id: string }[];
  current?: Pick; canPick: boolean; mine: number | null; teamName: (id: number) => string; onChanged: () => void;
}) {
  const [show, setShow] = useState<'rookies' | 'all'>('rookies');
  const [position, setPosition] = useState('All');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const { busy, error, run } = useAction();
  const taken = new Set(spots.map(s => s.player_id));
  const rankOf = new Map(rankings.filter(r => r.season === season).map(r => [r.player_id, r.rank]));
  const queued = new Set(queue.map(q => q.player_id));
  const q = normalize(query);
  const pool = players
    .filter(p => !taken.has(p.id) && p.active && (show === 'all' || p.years_exp === 0 || rankOf.has(p.id))
      && (position === 'All' || p.position === position) && (!q || normalize(`${p.name} ${p.college ?? ''}`).includes(q)))
    .sort((a, b) => (rankOf.get(a.id) ?? Infinity) - (rankOf.get(b.id) ?? Infinity)
      || (ratings.get(b.id) ?? -1) - (ratings.get(a.id) ?? -1) || a.name.localeCompare(b.name));

  const draft = (p: Player) => {
    const forOther = current && current.team_id !== mine ? ` for ${teamName(current.team_id)}` : '';
    if (!current || !confirm(`Draft ${p.name}${forOther} with pick ${pickNumber(current)}?`)) return;
    run(async () => { await call('make_pick', { pick: current.id, player: p.id }); onChanged(); });
  };
  const toggleQueue = (p: Player) => run(async () => {
    const ids = queue.map(x => x.player_id);
    await call('set_queue', { player_ids: queued.has(p.id) ? ids.filter(id => id !== p.id) : [...ids, p.id] });
    onChanged();
  });

  return (
    <section className="section" aria-labelledby="available">
      <h2 className="subhead" id="available">Available players</h2>
      <div className="draft-filters player-filters pool-filters">
        <label>Player or college<input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(PAGE); }} placeholder="Search" /></label>
        <label>Show
          <select value={show} onChange={e => { setShow(e.target.value as 'rookies' | 'all'); setLimit(PAGE); }}>
            <option value="rookies">Rookies</option><option value="all">All available</option>
          </select>
        </label>
        <label>Position
          <select value={position} onChange={e => { setPosition(e.target.value); setLimit(PAGE); }}>{['All', ...POSITIONS].map(p => <option key={p}>{p}</option>)}</select>
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="scroll">
        <table className="people editing" aria-label="Available players">
          <thead><tr>
            <th scope="col" className="num">Rank</th><th scope="col">Pos.</th><th scope="col">Player</th><th scope="col" className="nfl">NFL</th>
            <th scope="col" className="num when">Age</th><th scope="col" className="num">Rating</th><th scope="col"><span className="visually-hidden">Actions</span></th>
          </tr></thead>
          <tbody>
            {pool.slice(0, limit).map(p => (
              <tr key={p.id}>
                <td className="num">{rankOf.get(p.id) ?? '—'}</td>
                <td className="pos" data-pos={p.position}>{p.position}</td>
                <td><PlayerName player={p} rated={ratings.has(p.id)} />{p.college && <small className="block">{p.college}</small>}</td>
                <td className="nfl">{p.nfl_team ?? 'FA'}</td>
                <td className="num when">{age(p) ?? '—'}</td>
                <td className="num">{ratings.get(p.id) ?? '—'}</td>
                <td className="num actions-cell">
                  {mine && (
                    <button type="button" className="button small" disabled={busy} aria-pressed={queued.has(p.id)} onClick={() => toggleQueue(p)}>
                      {queued.has(p.id) ? 'Queued' : 'Queue'}
                    </button>
                  )}
                  {canPick && <button type="button" className="button primary small" disabled={busy} onClick={() => draft(p)}>Draft</button>}
                </td>
              </tr>
            ))}
            {!pool.length && (
              <tr><td colSpan={7}>{show === 'rookies' ? 'No rookies available. Rookies appear after the NFL draft; switch to All available to see free agents.' : 'No players match.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {pool.length > limit && <p className="tools"><button type="button" className="button small" onClick={() => setLimit(limit + PAGE)}>Show more</button></p>}
    </section>
  );
}

/** Your queue, first choice first, and autopick. */
function Queue({ team, queue, players, spots, onChanged }: {
  team: Team; queue: { player_id: string }[]; players: Player[]; spots: { player_id: string }[]; onChanged: () => void;
}) {
  const { busy, error, run } = useAction();
  const byId = new Map(players.map(p => [p.id, p]));
  const taken = new Set(spots.map(s => s.player_id));
  const ids = queue.map(q => q.player_id).filter(id => !taken.has(id));
  const save = (next: string[]) => run(async () => { await call('set_queue', { player_ids: next }); onChanged(); });
  const move = (from: number, to: number) => {
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  return (
    <section className="section queue" aria-labelledby="queue">
      <h2 className="subhead" id="queue">Your queue</h2>
      <label className="check">
        <input type="checkbox" checked={team.autopick} disabled={busy}
          onChange={e => run(async () => { await call('set_autopick', { turn_on: e.target.checked }); onChanged(); })} />
        Autopick for {team.name}
      </label>
      <p className="sectionnote">With autopick on, your pick is made as soon as you’re on the clock: the first available player in your queue, then the league’s rankings. Only you can see your queue.</p>
      {ids.length ? (
        <ol className="claims">
          {ids.map((id, i) => {
            const p = byId.get(id);
            return (
              <li key={id}>
                <div className="claim-line">
                  <span><span className="pos" data-pos={p?.position}>{p?.position}</span> <strong className="strong">{p?.name ?? 'Unknown player'}</strong></span>
                  <span className="actions">
                    <button type="button" className="button small" disabled={busy || i === 0} aria-label={`Move ${p?.name} up`} onClick={() => move(i, i - 1)}>↑</button>
                    <button type="button" className="button small" disabled={busy || i === ids.length - 1} aria-label={`Move ${p?.name} down`} onClick={() => move(i, i + 1)}>↓</button>
                    <button type="button" className="button small" disabled={busy} aria-label={`Remove ${p?.name}`} onClick={() => save(ids.filter(x => x !== id))}>✕</button>
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
      ) : <p className="sectionnote">Add players with Queue in the list.</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
