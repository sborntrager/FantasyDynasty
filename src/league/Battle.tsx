import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../auth';
import { call, callFor, loadLeague, loadPlayers, loadTeams, POSITIONS, useLoad, type League, type Player, type Team } from './data';
import { normalize } from './match';
import { LoadError, Loading, PlayerName, useAction } from './ui';

// Sunday Battle: a weekly draft of Sunday players, apart from the dynasty league (see the migration
// 20261226000000_sunday_battle.sql for the rules the database enforces).

type Status = 'open' | 'drafting' | 'playing' | 'final' | 'canceled';
type BattleWeek = { week: number; sunday: string; draft_at: string; status: Status | null; teams: number; joined: boolean };
type BattleTeam = { team_id: number; auto: boolean; here: boolean; points: number; place: number | null };
type BattlePick = { overall: number; round: number; team_id: number; player_id: string | null; slot: string | null; auto: boolean; points: number | null };
type Battle = {
  id: number | null; season: number; week: number; sunday: string | null; draft_at: string | null; clock_seconds: number; status: Status | null;
  reason: string | null; deadline: string | null; teams: BattleTeam[]; picks: BattlePick[]; on_clock: number | null; queue: string[];
  board: { team_id: number; battles: number; wins: number; points: number; best: number }[];
};
type PoolPlayer = { player_id: string; value: number; kickoff: string };

const SLOTS = ['QB', 'RB', 'WR', 'TE', 'FLEX'];
const FLEX = ['RB', 'WR', 'TE'];
const PAGE = 50;

const loadWeeks = (season: number) => callFor<BattleWeek[]>('battle_weeks', { target_season: season });
const central = (at: string, options: Intl.DateTimeFormatOptions) => new Date(at).toLocaleString('en-US', { timeZone: 'America/Chicago', ...options });
/** “Sun, Oct 11, 11:00 AM CT” */
const draftTime = (at: string) => `${central(at, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} CT`;
const kickoffTime = (at: string) => `${central(at, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} CT`;
const clockLabel = (seconds: number) => (seconds % 60 ? `${seconds}-second` : `${seconds / 60}-minute`);
const points = (n: number | null | undefined) => (n === null || n === undefined ? '—' : Number(n).toFixed(2));

/** The week to show first: a battle under way, else the next one to sign up for, else the latest finished one. */
function defaultWeek(weeks: BattleWeek[], now: number) {
  return (weeks.find(w => w.status === 'drafting' || w.status === 'playing')
    ?? weeks.find(w => (!w.status || w.status === 'open') && Date.parse(w.draft_at) > now)
    ?? weeks.filter(w => w.status === 'final').at(-1) ?? weeks.at(-1))?.week;
}

/** The open slots on a team's lineup, and whether a player fits one. */
function openSlots(picks: BattlePick[], team: number) {
  const filled = picks.filter(p => p.team_id === team && p.slot).map(p => p.slot);
  return SLOTS.filter(s => !filled.includes(s));
}
const fits = (open: string[], position: string) => open.includes(position) || (FLEX.includes(position) && open.includes('FLEX'));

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

function timeLeft(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function BattlePage() {
  const { week: param } = useParams();
  const navigate = useNavigate();
  const { data, error } = useLoad(async () => {
    const league = await loadLeague();
    return Promise.all([league, loadTeams(), loadPlayers(), loadWeeks(league.season)]);
  }, []);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, teams, players, weeks] = data;
  const week = Number(param) || defaultWeek(weeks, Date.now());

  return (
    <main className="shell battle">
      <title>Sunday Battle</title>
      <div className="heading">
        <h1>Sunday Battle</h1>
        {weeks.length > 0 && (
          <label className="week-pick">Week
            <select value={week} onChange={e => navigate(`/league/battle/${e.target.value}`)}>
              {weeks.map(w => <option key={w.week} value={w.week}>Week {w.week}{w.status === 'final' ? ' · final' : w.joined ? ' · you’re in' : ''}</option>)}
            </select>
          </label>
        )}
      </div>
      {!league.rules.battle && <p className="draft-status">The Sunday Battle is turned off. The commissioner can turn it on in League settings.</p>}
      {week === undefined
        ? <p className="sectionnote">No NFL schedule for {league.season} yet, so there are no Sunday Battles to join.</p>
        : <Room key={week} league={league} week={week} teams={teams} players={players} />}
    </main>
  );
}

function Room({ league, week, teams, players }: { league: League; week: number; teams: Team[]; players: Player[] }) {
  const { access } = useAuth();
  const mine = access.teamId;
  const season = league.season;
  const { data, error, reload } = useLoad(() => Promise.all([
    callFor<Battle>('sunday_battle', { target_season: season, target_week: week }),
    callFor<PoolPlayer[]>('battle_players', { target_season: season, target_week: week }),
  ]), [season, week]);
  const battle = data?.[0];
  const status = battle?.status ?? null;
  const draftAt = battle?.draft_at ? Date.parse(battle.draft_at) : NaN;
  const now = useNow(status === 'drafting' || ((status === 'open' || !status) && draftAt - Date.now() < 3600_000));

  // Open draft rooms check in every few seconds around draft time (so the team counts as here and the
  // draft moves along), and refresh live scores while Sunday's games are played.
  const near = status === 'drafting' || (status === 'open' && now > draftAt - 15 * 60_000);
  const every = near ? 5000 : status === 'playing' ? 30_000 : 0;
  useEffect(() => {
    if (!every || !battle?.id) return;
    const id = battle.id;
    const tick = () => call('check_battle', { battle: id }).then(reload, reload);
    tick();
    const timer = setInterval(tick, every);
    return () => clearInterval(timer);
  }, [every, battle?.id, reload]);

  if (error) return <LoadError error={error} />;
  if (!battle || !data) return <Loading />;
  const pool = data[1];
  const teamName = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const joined = !!mine && battle.teams.some(t => t.team_id === mine);
  const onClock = battle.picks.find(p => p.overall === battle.on_clock);

  return (
    <>
      <StatusLine battle={battle} now={now} mine={mine} joined={joined} on={league.rules.battle} teamName={teamName} onChanged={reload} />
      {joined && (status === 'open' || status === 'drafting') && <AutoPick battle={battle} mine={mine!} onChanged={reload} />}
      {battle.teams.length > 0 && <Lineups battle={battle} players={players} teamName={teamName} />}
      {(status === 'open' || status === 'drafting' || !status) && pool.length > 0 && (
        <div className="draft-columns">
          <Available battle={battle} pool={pool} players={players} mine={mine} joined={joined}
            canPick={status === 'drafting' && onClock?.team_id === mine} now={now} onChanged={reload} />
          {joined && <List battle={battle} players={players} onChanged={reload} />}
        </div>
      )}
      <Board battle={battle} teamName={teamName} />
      <p className="sectionnote section">How it works: teams sign up any time before the draft, which starts on Sunday at {battle.draft_at ? central(battle.draft_at, { hour: 'numeric', minute: '2-digit' }) : '11:00 AM'} Central
        in a random snake order. Each team drafts a QB, RB, WR, TE and flex (RB, WR or TE) from players whose NFL game is that Sunday; Thursday,
        Saturday and Monday games don’t count, and a player whose game has started can’t be picked. If nobody from a team has this page open
        when it’s their pick, or their {clockLabel(battle.clock_seconds)} clock runs out, the site picks for them: their list first, then the best
        average over the last 8 games. Points use the league’s scoring. The battle ends when the Sunday night game is final; the top score wins and
        the scores are kept. Nothing here touches dynasty rosters or matchups.</p>
    </>
  );
}

function StatusLine({ battle, now, mine, joined, on, teamName, onChanged }: {
  battle: Battle; now: number; mine: number | null; joined: boolean; on: boolean; teamName: (id: number) => string; onChanged: () => void;
}) {
  const { busy, error, run } = useAction();
  const draftAt = battle.draft_at ? Date.parse(battle.draft_at) : NaN;
  const signUp = (!battle.status || battle.status === 'open') && draftAt > now;
  const act = (fn: string) => run(async () => { await call(fn, { target_week: battle.week }); onChanged(); });
  const count = battle.teams.length;
  const onClock = battle.picks.find(p => p.overall === battle.on_clock);
  const winners = battle.teams.filter(t => t.place === 1);

  let line;
  if (signUp) {
    line = (
      <p className="draft-status">
        <span>Draft {draftTime(battle.draft_at!)} · {clockLabel(battle.clock_seconds)} picks · {count} {count === 1 ? 'team' : 'teams'} in
          {draftAt - now < 3600_000 && <> · starts in <strong className="clock">{timeLeft(draftAt - now)}</strong></>}</span>
        {mine && on && (joined
          ? <button type="button" className="button small" disabled={busy} onClick={() => act('leave_battle')}>Leave</button>
          : <button type="button" className="button primary small" disabled={busy} onClick={() => act('join_battle')}>Join this battle</button>)}
      </p>
    );
  } else if (battle.status === 'open') {
    line = <p className="draft-status">The draft is starting…</p>;
  } else if (battle.status === 'drafting' && onClock) {
    const yours = onClock.team_id === mine;
    line = (
      <p className={yours ? 'draft-status on-clock mine' : 'draft-status on-clock'} role="status">
        <span>{yours ? <strong>You’re on the clock</strong> : <>On the clock: <strong>{teamName(onClock.team_id)}</strong></>}</span>
        <span>Round {onClock.round} · pick {onClock.overall} of {battle.picks.length}</span>
        <span className="clock">{battle.deadline ? `${timeLeft(Date.parse(battle.deadline) - now)} left` : '…'}</span>
      </p>
    );
  } else if (battle.status === 'playing') {
    line = <p className="draft-status">Drafted. Scores update as Sunday’s games are played; the battle ends when the Sunday night game is final.</p>;
  } else if (battle.status === 'final') {
    line = (
      <p className="draft-status champion">
        {winners.map(w => teamName(w.team_id)).join(' and ')} {winners.length > 1 ? 'tied for the win' : 'won'} with {points(winners[0]?.points)} points.
      </p>
    );
  } else if (battle.status === 'canceled') {
    line = <p className="draft-status">No battle this week: {battle.reason?.replace(/\.$/, '').toLowerCase()}.</p>;
  } else {
    line = <p className="draft-status">Sign-up closed: the draft time has passed and nobody signed up.</p>;
  }
  return (
    <>
      {line}
      {signUp && joined && <p className="sectionnote">You’re in. Keep this page open at draft time; if nobody from your team is here when it’s your pick, the site picks for you.</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

function AutoPick({ battle, mine, onChanged }: { battle: Battle; mine: number; onChanged: () => void }) {
  const { busy, error, run } = useAction();
  const auto = battle.teams.find(t => t.team_id === mine)?.auto ?? false;
  return (
    <div className="queue">
      <label className="check">
        <input type="checkbox" checked={auto} disabled={busy}
          onChange={e => run(async () => { await call('set_battle_auto', { battle: battle.id, turn_on: e.target.checked }); onChanged(); })} />
        Draft for me
      </label>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** Each team's five slots: drafted players and their points. */
function Lineups({ battle, players, teamName }: { battle: Battle; players: Player[]; teamName: (id: number) => string }) {
  const byId = new Map(players.map(p => [p.id, p]));
  const scoring = battle.status === 'playing' || battle.status === 'final';
  const teams = scoring ? [...battle.teams].sort((a, b) => Number(b.points) - Number(a.points)) : battle.teams;
  const onClock = battle.picks.find(p => p.overall === battle.on_clock)?.team_id;
  return (
    <section className="section" aria-label="Lineups">
      <div className="battle-teams">
        {teams.map(t => {
          const picks = battle.picks.filter(p => p.team_id === t.team_id);
          return (
            <article key={t.team_id} className={t.team_id === onClock ? 'battle-team current' : 'battle-team'}>
              <h3>
                <span>{scoring && t.place ? `${t.place}. ` : ''}{teamName(t.team_id)}</span>
                {scoring ? <strong>{points(t.points)}</strong>
                  : battle.status === 'drafting' && <small>{t.auto ? 'Draft for me' : t.here ? 'Here' : 'Away · picked for'}</small>}
              </h3>
              {battle.status !== 'open' && (
                <ul>
                  {SLOTS.map(slot => {
                    const pick = picks.find(p => p.slot === slot);
                    const player = pick?.player_id ? byId.get(pick.player_id) : undefined;
                    return (
                      <li key={slot}>
                        <span className="slot">{slot === 'FLEX' ? 'W/R/T' : slot}</span>
                        <span>{player ? <><PlayerName player={player} rated={false} /> <small>{player.nfl_team}{pick?.auto ? ' · auto' : ''}</small></> : '—'}</span>
                        {scoring && <span className="num">{player ? points(pick?.points) : ''}</span>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function Available({ battle, pool, players, mine, joined, canPick, now, onChanged }: {
  battle: Battle; pool: PoolPlayer[]; players: Player[]; mine: number | null; joined: boolean; canPick: boolean; now: number; onChanged: () => void;
}) {
  const [position, setPosition] = useState('All');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const { busy, error, run } = useAction();
  const byId = new Map(players.map(p => [p.id, p]));
  const taken = new Set(battle.picks.map(p => p.player_id));
  const queued = new Set(battle.queue);
  const open = mine ? openSlots(battle.picks, mine) : [];
  const q = normalize(query);
  const rows = pool
    .flatMap(c => (byId.has(c.player_id) && !taken.has(c.player_id) ? [{ ...c, player: byId.get(c.player_id)! }] : []))
    .filter(r => (position === 'All' || r.player.position === position) && (!q || normalize(r.player.name).includes(q)))
    .sort((a, b) => Number(b.value) - Number(a.value) || a.player.name.localeCompare(b.player.name));

  const pick = (p: Player) => {
    if (!confirm(`Draft ${p.name}?`)) return;
    run(async () => { await call('battle_pick', { battle: battle.id, player: p.id }); onChanged(); });
  };
  const toggle = (p: Player) => run(async () => {
    await call('set_battle_queue', { battle: battle.id, player_ids: queued.has(p.id) ? battle.queue.filter(id => id !== p.id) : [...battle.queue, p.id] });
    onChanged();
  });

  return (
    <section className="section" aria-labelledby="battle-players">
      <h2 className="subhead" id="battle-players">Sunday players</h2>
      <div className="draft-filters player-filters pool-filters">
        <label>Player<input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(PAGE); }} placeholder="Search" /></label>
        <label>Position
          <select value={position} onChange={e => { setPosition(e.target.value); setLimit(PAGE); }}>{['All', ...POSITIONS].map(p => <option key={p}>{p}</option>)}</select>
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="scroll">
        <table className="people editing" aria-label="Sunday players">
          <thead><tr>
            <th scope="col">Pos.</th><th scope="col">Player</th><th scope="col" className="nfl">NFL</th><th scope="col" className="when">Kickoff</th>
            <th scope="col" className="num">Avg</th><th scope="col"><span className="visually-hidden">Actions</span></th>
          </tr></thead>
          <tbody>
            {rows.slice(0, limit).map(({ player: p, value, kickoff }) => {
              const started = Date.parse(kickoff) <= now;
              return (
                <tr key={p.id}>
                  <td className="pos" data-pos={p.position}>{p.position}</td>
                  <td><PlayerName player={p} rated={false} /></td>
                  <td className="nfl">{p.nfl_team}</td>
                  <td className="when">{started ? 'Started' : kickoffTime(kickoff)}</td>
                  <td className="num">{Number(value).toFixed(1)}</td>
                  <td className="num actions-cell">
                    {joined && (
                      <button type="button" className="button small" disabled={busy} aria-pressed={queued.has(p.id)} onClick={() => toggle(p)}>
                        {queued.has(p.id) ? 'Listed' : 'List'}
                      </button>
                    )}
                    {canPick && !started && fits(open, p.position) && (
                      <button type="button" className="button primary small" disabled={busy} onClick={() => pick(p)}>Draft</button>
                    )}
                  </td>
                </tr>
              );
            })}
            {!rows.length && <tr><td colSpan={6}>No players match.</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > limit && <p className="tools"><button type="button" className="button small" onClick={() => setLimit(limit + PAGE)}>Show more</button></p>}
    </section>
  );
}

/** Your list: who the site picks first when it picks for you. */
function List({ battle, players, onChanged }: { battle: Battle; players: Player[]; onChanged: () => void }) {
  const { busy, error, run } = useAction();
  const byId = new Map(players.map(p => [p.id, p]));
  const taken = new Set(battle.picks.map(p => p.player_id));
  const ids = battle.queue.filter(id => !taken.has(id));
  const save = (next: string[]) => run(async () => { await call('set_battle_queue', { battle: battle.id, player_ids: next }); onChanged(); });
  const move = (from: number, to: number) => {
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  return (
    <section className="section queue" aria-labelledby="battle-list">
      <h2 className="subhead" id="battle-list">Your list</h2>
      <p className="sectionnote">When the site picks for you, it takes the first player here who fits an open slot, then the best average. Only you can see your list.</p>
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
      ) : <p className="sectionnote">Add players with List.</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** The season so far: battles played, wins, points and best score. */
function Board({ battle, teamName }: { battle: Battle; teamName: (id: number) => string }) {
  if (!battle.board.length) return null;
  return (
    <section className="section" aria-labelledby="battle-board">
      <h2 className="subhead" id="battle-board">{battle.season} leaderboard</h2>
      <div className="scroll">
        <table className="people">
          <thead><tr>
            <th scope="col">Team</th><th scope="col" className="num">Battles</th><th scope="col" className="num">Wins</th>
            <th scope="col" className="num">Points</th><th scope="col" className="num">Best</th>
          </tr></thead>
          <tbody>
            {battle.board.map(r => (
              <tr key={r.team_id}>
                <td className="strong"><Link to={`/team/${r.team_id}`}>{teamName(r.team_id)}</Link></td>
                <td className="num">{r.battles}</td><td className="num">{r.wins}</td>
                <td className="num">{points(r.points)}</td><td className="num">{points(r.best)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
