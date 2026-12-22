/**
 * Season rehearsal (npm run rehearsal): a made-up 12-team league plays the real 2026 NFL season, from the
 * rookie draft in May through an 11-week regular season and 6-team playoffs (weeks 12–14, with a consolation
 * bracket), then rolls over into 2027, on the real migrations with a simulated clock. Managers act the way
 * people do: most set their best lineup, one forgets every other week and one only ever sets week 1; they
 * claim players with FAAB, trade players and picks, move injured players to IR and make late swaps. Stats
 * arrive the way the production jobs send them: ESPN box scores as games end, nflverse lines the next
 * morning. Every week's lineups, scores and standings, the bracket, champion and final places, and the
 * rollover are checked against an independent tally.
 *
 * First save the real data: python3 dev/rehearsal_data.py. The run writes dev/rehearsal-data/report.md and
 * database snapshots the local test backend opens: ?fake=draft (mid-draft), ?fake=week9 (a Sunday with games
 * live), ?fake=playoffs (the semifinals' Sunday), ?fake=end (after the final) and ?fake=next (January 2027,
 * after the rollover).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { PlayerSnapshot } from '../src/data';
import { model } from '../src/research/model';
import { leagueRecords, powerRankings, weekRecap, winPct, type StarterRow } from '../src/league/stats';
import { createDb } from '../supabase/tests/db';

// The app's lineup helpers import the Supabase client, which reads the page address.
(globalThis as { location?: unknown }).location ??= { search: '' };
const { bestLineup, projectWeek } = await import('../src/league/projections');
const { gameOf } = await import('../src/league/data');
type Player = import('../src/league/data').Player;
type NflGame = import('../src/league/data').NflGame;
type TeamWeek = import('../src/league/data').TeamWeek;
type Playoffs = import('../src/league/data').Playoffs;
type MatchupResult = import('../src/league/data').MatchupResult;
type Starters = import('../src/league/projections').Starters;

const DIR = new URL('./rehearsal-data/', import.meta.url);
const SEASON = 2026;
const WEEKS = 11;            // the regular season: a full round robin
const LAST = WEEKS + 3;      // 6-team playoffs, one round a week
const GAME_HOURS = 3.5;
const HOUR = 3_600_000;

type GameRow = { id: string; season: number; week: number; home: string; away: string; kickoff: string; status: string;
  home_score: number | null; away_score: number | null; detail: string | null };
type Line = { season: number; week: number; espn_id?: string; gsis_id?: string; stats: Record<string, number> };
type PlayerRow = Omit<Player, 'espn_id'> & { gsis_id: string | null; espn_id: string | null; yahoo_id: string | null };
type Data = { players: PlayerRow[]; games: GameRow[]; nflverse: Line[]; espn: Record<string, Line[]> };

// The clock ------------------------------------------------------------------------------------
// Faking Date.now moves the database's now() too: PGlite reads the time through it.
let clock = 0;
Date.now = () => clock;

const etParts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(ms)
  .map(p => [p.type, p.value]));
const etDay = (ms: number) => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day}`; };
const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 = Sunday
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 24 * HOUR).toISOString().slice(0, 10);
/** A moment in US Eastern time. */
function et(day: string, time: string) {
  for (const offset of [4, 5]) {
    const ms = Date.parse(`${day}T${time}:00Z`) + offset * HOUR;
    const p = etParts(ms);
    if (`${p.year}-${p.month}-${p.day}` === day && `${p.hour}:${p.minute}` === time) return ms;
  }
  throw new Error(`No such Eastern time: ${day} ${time}`);
}
const stamp = () => { const p = etParts(clock); return `${p.weekday} ${p.month}/${p.day} ${p.hour}:${p.minute}`; };

// Repeatable randomness ------------------------------------------------------------------------
let seed = 2026;
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => random() < p;

// What the run found ---------------------------------------------------------------------------
const problems: string[] = [];
const notes: string[] = [];
const seen = new Set<string>();
const problem = (text: string) => { if (!seen.has(text)) { seen.add(text); problems.push(`${stamp()} — ${text}`); } };
const actions = new Map<string, { ok: number; refused: Map<string, number> }>();
const weekly: string[] = [];

it('plays the 2026 season', { timeout: 3_600_000 }, async () => {
  const file = new URL(`${SEASON}.json`, DIR);
  if (!existsSync(file)) throw new Error('Save the real data first: python3 dev/rehearsal_data.py');
  const data: Data = JSON.parse(readFileSync(file, 'utf8'));
  const snapshot: PlayerSnapshot = JSON.parse(readFileSync(new URL('../public/data/players.json', import.meta.url), 'utf8'));
  const research = new Map(snapshot.players.map(p => [p.id, model(p)]));
  const rating = (id: string) => research.get(id)?.rating ?? 0;
  const modelPpg = new Map([...research].map(([id, m]) => [id, m.projected[0]]));

  clock = et('2026-04-01', '12:00');
  const t = await createDb();
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;

  // Rosters, watched for players leaving a team's active roster (that's what takes them out of lineups).
  let active = new Map<number, Set<string>>();
  const departures: { team: number; player: string; at: number }[] = [];
  let spots: { team_id: number; player_id: string; status: string }[] = [];
  async function track() {
    spots = await q<{ team_id: number; player_id: string; status: string }>('select team_id::int, player_id, status::text from public.roster_spots');
    const now = new Map<number, Set<string>>();
    for (const s of spots) if (s.status === 'active') (now.get(s.team_id) ?? now.set(s.team_id, new Set()).get(s.team_id)!).add(s.player_id);
    for (const [team, ids] of active) for (const id of ids) if (!now.get(team)?.has(id)) departures.push({ team, player: id, at: clock });
    active = now;
  }
  const rosterOf = (team: number, status = 'active') => spots.filter(s => s.team_id === team && s.status === status).map(s => s.player_id);
  const owner = (id: string) => spots.find(s => s.player_id === id)?.team_id;

  // People and teams ---------------------------------------------------------------------------
  const MANAGERS = ['commish@example.com', 'co@example.com', ...Array.from({ length: 10 }, (_, i) => `manager${i + 1}@example.com`)];
  const manager = (team: number) => MANAGERS[team - 1];
  const COMMISH = MANAGERS[0];
  const CO = MANAGERS[1];
  const NAMES = ['Hard Knocks', 'Waiver Wire Warriors', 'Gridiron Ghosts', 'Fourth and Long', 'Taxi Squad Kings', 'The Replacements',
    'Red Zone Rebels', 'Blitz Brigade', 'Two Minute Drill', 'Hail Marys', 'Sunday Scaries', 'Bye Week Blues'];
  // 1–9 set the best lineup every week; 10 sets one every other week; 11 and 12 only set week 1.
  const style = (team: number) => (team <= 9 ? 'active' : team === 10 ? 'casual' : 'absent');

  await t.seedInvite('admin@example.com', null, true);
  await t.signUp('admin@example.com');
  for (const [i, email] of MANAGERS.entries()) {
    await t.seedInvite(email, i === 0 ? 'commissioner' : i === 1 ? 'co_commissioner' : 'manager', false);
    await t.signUp(email);
  }
  for (const [i, email] of MANAGERS.entries()) {
    await t.as(COMMISH, 'select public.set_team_manager($1, $2)', [i + 1, t.ids[email]]);
    await t.as(COMMISH, 'select public.rename_team($1, $2)', [i + 1, NAMES[i]]);
    await q('update public.members set display_name = $2 where user_id = $1', [t.ids[email], i < 2 ? ['Commish', 'Co'][i] : `Manager ${i - 1}`]);
  }
  await q(`update public.members set display_name = 'IT' where user_id = $1`, [t.ids['admin@example.com']]);

  // Actions and checks ------------------------------------------------------------------------
  const count = (label: string) => {
    const entry = actions.get(label) ?? { ok: 0, refused: new Map() };
    actions.set(label, entry);
    return entry;
  };
  const tidy = (message: string) => message.replace(/\$\d+/g, '$#').replace(/\d+/g, '#');

  /** A change someone makes on the site. Refusals are counted, not thrown. */
  async function act<T = Record<string, unknown>>(who: string, label: string, sql: string, params: unknown[] = []) {
    try {
      const rows = await t.as<T>(who, sql, params);
      count(label).ok++;
      await track();
      return rows;
    } catch (error) {
      const refused = count(label).refused;
      const message = tidy((error as Error).message);
      refused.set(message, (refused.get(message) ?? 0) + 1);
      return null;
    }
  }
  /** A change the site should refuse with a message matching `pattern`. */
  async function refuse(who: string, label: string, sql: string, params: unknown[], pattern: RegExp) {
    try {
      await t.as(who, sql, params);
      problem(`${label} should have been refused (${pattern}) but went through.`);
      await track();
    } catch (error) {
      const message = (error as Error).message;
      if (!pattern.test(message)) problem(`${label} was refused with “${message}”, expected ${pattern}.`);
      else count(`${label} (refused as expected)`).ok++;
    }
  }
  const service = (sql: string, params: unknown[] = []) => t.asService(sql, params);
  let firstSeeds = '';
  async function runDue() {
    await service('select public.run_due()');
    await track();
    if (!firstSeeds) firstSeeds = (await q<{ s: string }>(`select string_agg(team_id::text, ',' order by bracket desc, seed) as s from public.playoff_seeds`))[0].s ?? '';
  }

  // League settings: superflex, TE premium, FAAB waivers, weekly add limit, trade deadline, taxi squad.
  const [league] = await q<{ scoring: Record<string, number>; roster_slots: Record<string, number>; rules: Record<string, unknown> }>(
    'select scoring, roster_slots, rules from public.leagues');
  const scoring = { ...league.scoring, te_rec_bonus: 0.5 };
  const slots = { QB: 1, RB: 2, WR: 3, TE: 1, FLEX: 2, SUPERFLEX: 1, BN: 14, IR: 3, TAXI: 3 };
  const ACTIVE_LIMIT = 24;
  let rules: Record<string, unknown> = { ...league.rules, waiver_type: 'faab', faab_budget: 100, weekly_adds: 3, trade_deadline: '2026-11-18', regular_weeks: WEEKS,
    playoff_teams: 6, consolation: true };
  const saveSettings = () => act(COMMISH, 'update_league', 'select public.update_league($1, $2, $3, $4)',
    ['Rehearsal League', JSON.stringify(scoring), JSON.stringify(slots), JSON.stringify(rules)]);
  if (!await saveSettings()) throw new Error(`Settings refused: ${[...count('update_league').refused.keys()]}`);
  await q('update public.teams set faab_left = 100');

  // Players, as the morning sync sends them (Sleeper's December injury list cleared for spring).
  const players = new Map(data.players.map(p => [p.id, { ...p, injury_status: null as string | null }]));
  const syncPlayers = async (rows: PlayerRow[]) => {
    for (let i = 0; i < rows.length; i += 1000) await service('select public.sync_players($1)', [JSON.stringify(rows.slice(i, i + 1000))]);
  };
  await syncPlayers([...players.values()]);
  const POS = new Set(['QB', 'RB', 'WR', 'TE']);

  // NFL games, by simulated time.
  const games = data.games.filter(g => g.season === SEASON);
  const kickoff = (g: GameRow) => Date.parse(g.kickoff);
  const stateAt = (g: GameRow, now: number, live = 0.5) => {
    const k = kickoff(g);
    const final = now >= k + GAME_HOURS * HOUR && g.status === 'final';
    const status = now < k ? 'scheduled' : final ? 'final' : 'in_progress';
    const score = (s: number | null) => (status === 'scheduled' ? null : final ? s : Math.floor((s ?? 0) * live));
    return { ...g, status, home_score: score(g.home_score), away_score: score(g.away_score),
      detail: status === 'final' ? 'Final' : status === 'in_progress' ? '7:12 - 3rd' : null };
  };
  const syncGames = () => service('select public.sync_games($1)', [JSON.stringify(games.map(g => stateAt(g, clock)))]);
  const weekNow = () => {
    const open = games.filter(g => stateAt(g, clock).status !== 'final').map(g => g.week);
    return open.length ? Math.min(...open) : 18;
  };
  const gameFor = (team: string | null, week: number) => games.find(g => g.week === week && !!team && (g.home === team || g.away === team));
  /** When a player locks in a week: their NFL team's kickoff, or never on a bye. */
  const lockTime = (id: string, week: number) => { const g = gameFor(players.get(id)?.nfl_team ?? null, week); return g ? kickoff(g) : Infinity; };
  await syncGames();

  // Stat lines, matched to players the way the database does: ESPN ID first, then NFL (gsis) ID.
  const byEspn = new Map<string, string>();
  const byGsis = new Map<string, string>();
  for (const p of [...players.values()].sort((a, b) => b.id.localeCompare(a.id))) { // smallest ID wins, as min(id) does
    if (p.espn_id) byEspn.set(p.espn_id, p.id);
    if (p.gsis_id) byGsis.set(p.gsis_id, p.id);
  }
  const lineOwner = (l: Line) => (l.espn_id && byEspn.get(l.espn_id)) || (l.gsis_id && byGsis.get(l.gsis_id)) || null;
  const espnStats = new Map<string, Record<string, number>>(); // `${week}:${player}`
  const finalStats = new Map<string, Record<string, number>>();
  for (const [, lines] of Object.entries(data.espn)) for (const l of lines) { const id = lineOwner(l); if (id) espnStats.set(`${l.week}:${id}`, l.stats); }
  for (const l of data.nflverse) { const id = lineOwner(l); if (id) finalStats.set(`${l.week}:${id}`, l.stats); }
  /** Points, computed here independently of the database. */
  const pointsOf = (stats: Record<string, number> | undefined, position: string) => {
    if (!stats) return 0;
    let sum = 0;
    for (const [k, v] of Object.entries(stats)) if (k in scoring && k !== 'te_rec_bonus') sum += v * scoring[k as keyof typeof scoring];
    if (position === 'TE') sum += (stats.rec ?? 0) * scoring.te_rec_bonus;
    return Math.round(sum * 100) / 100;
  };
  const statsFor = (week: number, id: string, source: 'espn' | 'final') =>
    source === 'espn' ? espnStats.get(`${week}:${id}`) : finalStats.get(`${week}:${id}`) ?? espnStats.get(`${week}:${id}`);

  // Startup rosters: a snake draft of veterans by the research rating, entered by the commissioner.
  const veterans = [...players.values()].filter(p => POS.has(p.position) && p.active && (p.years_exp ?? 0) >= 1 && research.has(p.id))
    .sort((a, b) => rating(b.id) - rating(a.id));
  const caps: Record<string, number> = { QB: 3, RB: 7, WR: 8, TE: 3 };
  const startup = new Map<number, string[]>(Array.from({ length: 12 }, (_, i) => [i + 1, []]));
  for (let round = 0; round < 22; round++) {
    for (let i = 0; i < 12; i++) {
      const team = round % 2 ? 12 - i : i + 1;
      const mine = startup.get(team)!;
      const pickIndex = veterans.findIndex(p => mine.filter(id => players.get(id)!.position === p.position).length < caps[p.position]);
      mine.push(veterans.splice(pickIndex, 1)[0].id);
    }
  }
  for (const [team, ids] of startup) await act(COMMISH, 'roster_add', 'select public.roster_add($1, $2)', [team, ids]);

  // Helpers managers use -----------------------------------------------------------------------
  const playerRows = async () => new Map((await q<Player>('select * from public.players')).map(p => [p.id, p]));
  let livePlayers = await playerRows();
  const appGames = async (who: string) => (await t.as<NflGame & { kickoff: Date | string }>(who, 'select * from public.nfl_games where season = $1', [SEASON]))
    .map(g => ({ ...g, kickoff: new Date(g.kickoff).toISOString() }) as NflGame);
  const averages = async (who: string) => new Map((await t.as<{ player_id: string; games: number; average: string }>(who,
    'select * from public.season_averages($1)', [SEASON])).map(a => [a.player_id, { games: a.games, average: Number(a.average) }]));
  let seasonAverages = new Map<string, { games: number; average: number }>();
  const worth = (id: string) => {
    const avg = seasonAverages.get(id);
    const now = avg && avg.games >= 2 ? avg.average : modelPpg.get(id) ?? 0;
    return 0.6 * now + 0.4 * (modelPpg.get(id) ?? 0) + rating(id) / 20;
  };
  const keepOrder = (team: number) => rosterOf(team).sort((a, b) => worth(a) - worth(b)); // least worth first
  const picksOf = async (team: number) => q<{ id: number; season: number; round: number }>(
    'select id::int, season, round from public.draft_picks where team_id = $1 and player_id is null order by season, round', [team]);

  // The rookie draft (May) --------------------------------------------------------------------
  // The 2026 picks would exist from before the season rolled over (Phase 5); the rehearsal adds them.
  await q(`insert into public.draft_picks (league_id, season, round, original_team, team_id)
    select 1, 2026, r, t.id, t.id from generate_series(1, 4) r, public.teams t`);
  const rookies = [...players.values()].filter(p => POS.has(p.position) && p.years_exp === 0 && p.active).map(p => p.id)
    .sort((a, b) => rating(b) - rating(a));
  const boardOf = new Map(Array.from({ length: 12 }, (_, i) => [i + 1, [...rookies].sort((a, b) => rating(b) + 8 * (random() - 0.5) - rating(a))]));
  clock = et('2026-04-28', '12:00');
  // Before the draft: team 3 trades its first-round pick to team 4 for a player.
  {
    const [pick3] = (await picksOf(3)).filter(p => p.season === 2026 && p.round === 1);
    const player4 = keepOrder(4).at(-6)!;
    const [trade] = (await act<{ id: number }>(manager(3), 'propose_trade', 'select public.propose_trade(4, $1, $2, $3, $4, $5) as id',
      [[], [pick3.id], [player4], [], 'My first for your guy?'])) ?? [];
    if (trade) await act(manager(4), 'accept_trade', 'select public.accept_trade($1)', [trade.id]);
    clock += 2 * HOUR;
    if (trade) await act(COMMISH, 'approve_trade', 'select public.approve_trade($1)', [trade.id]);
  }
  clock = et('2026-05-02', '19:00');
  const order = Array.from({ length: 12 }, (_, i) => i + 1).sort(() => random() - 0.5);
  await act(COMMISH, 'set_draft_rankings', 'select public.set_draft_rankings(2026, $1)', [rookies.slice(0, 200)]);
  await act(COMMISH, 'setup_draft', 'select public.setup_draft(2026, $1, false, 60)', [order]);
  for (const team of [5, 6, 7]) await act(manager(team), 'set_queue', 'select public.set_queue($1)', [boardOf.get(team)!.slice(0, 10)]);
  for (const team of [8, 9]) await act(manager(team), 'set_autopick', 'select public.set_autopick(true)');
  await act(COMMISH, 'start_draft', 'select public.start_draft(2026)');
  const onClock = async () => (await q<{ id: number; team_id: number; overall: number }>(
    'select id::int, team_id::int, overall from public.draft_picks where season = 2026 and player_id is null and overall is not null order by overall limit 1'))[0];
  const draftState = async () => (await q<{ status: string; deadline: Date | null; remaining_seconds: number | null }>(
    'select status, deadline, remaining_seconds from public.drafts where season = 2026'))[0];
  const taken = async () => new Set((await q<{ player_id: string }>('select player_id from public.roster_spots')).map(r => r.player_id));
  let undone = false;
  let paused = false;
  let midTrade = false;
  let snapped = false;
  for (let guard = 0; guard < 200; guard++) {
    const d = await draftState();
    if (d.status === 'complete') break;
    const p = await onClock();
    if (!p) { problem(`The draft is ${d.status} with no pick on the clock.`); break; }
    if (p.overall === 20 && !snapped) { snapped = true; await save('draft'); }
    if (p.overall === 6 && !paused) {
      paused = true;
      await act(COMMISH, 'pause_draft', 'select public.pause_draft(2026)');
      const left = (await draftState()).remaining_seconds;
      clock += 15 * 60_000;
      await act(COMMISH, 'resume_draft', 'select public.resume_draft(2026)');
      const after = await draftState();
      if (left === null || !after.deadline || Math.abs(after.deadline.getTime() - clock - left * 1000) > 2000) {
        problem(`Pausing kept ${left} seconds but the resumed deadline is ${after.deadline?.toISOString()}.`);
      }
    }
    if (p.overall === 10 && !midTrade) {
      // A pick trade while the draft is live: team 6's third-rounder for team 7's 2027 second.
      midTrade = true;
      const give = (await picksOf(6)).find(x => x.season === 2026 && x.round === 3);
      const get = (await picksOf(7)).find(x => x.season === 2027 && x.round === 2);
      const [trade] = give && get ? (await act<{ id: number }>(manager(6), 'propose_trade', 'select public.propose_trade(7, $1, $2, $3, $4) as id',
        [[], [give.id], [], [get.id]])) ?? [] : [];
      if (trade) {
        await act(manager(7), 'accept_trade', 'select public.accept_trade($1)', [trade.id]);
        await act(COMMISH, 'approve_trade', 'select public.approve_trade($1)', [trade.id]);
      }
    }
    const team = p.team_id;
    const best = async () => { const gone = await taken(); return boardOf.get(team)!.find(id => !gone.has(id))!; };
    if ([1, 2, 3, 4].includes(team)) {
      clock += (1 + Math.floor(random() * 8)) * 60_000;
      await act(manager(team), 'make_pick', 'select public.make_pick($1, $2)', [p.id, await best()]);
      if (p.overall === 15 && !undone) {
        undone = true;
        await act(COMMISH, 'undo_pick', 'select public.undo_pick(2026)');
        await refuse(manager(team), 'make_pick (taken player)', 'select public.make_pick($1, $2)', [p.id, rookies[0]], /isn.t available|already|is on/);
      }
    } else if (team === 11) {
      clock += 3 * 60_000;
      await act(COMMISH, 'make_pick (commissioner)', 'select public.make_pick($1, $2)', [p.id, await best()]);
    } else {
      // Teams 5–7 rely on their queues, 10 and 12 on the league's rankings: the clock runs out.
      if (!d.deadline) { problem(`Pick ${p.overall} has no clock.`); break; }
      clock = d.deadline.getTime() + 60_000;
      await runDue();
    }
  }
  {
    const picks = await q<{ overall: number; team_id: number; player_id: string | null; auto: boolean }>(
      'select overall, team_id::int, player_id, auto from public.draft_picks where season = 2026 order by overall');
    const made = picks.filter(p => p.player_id);
    if ((await draftState()).status !== 'complete' || made.length !== 48) problem(`The draft ended ${(await draftState()).status} with ${made.length} of 48 picks.`);
    if (new Set(made.map(p => p.player_id)).size !== made.length) problem('A player was drafted twice.');
    for (const p of made) if (owner(p.player_id!) !== p.team_id) problem(`Pick ${p.overall}'s player isn't on the team that made it.`);
    const autos = made.filter(p => p.auto).map(p => p.team_id);
    for (const team of [5, 6, 7, 8, 9, 10, 12]) if (!autos.includes(team)) problem(`Team ${team} never autopicked.`);
    notes.push(`Rookie draft: ${made.length} picks, ${autos.length} by autopick or the clock.`);
  }

  // The offseason: rookies to the taxi squad and cut-downs to the active limit (team 12 never does) ----
  clock = et('2026-08-20', '12:00');
  for (let team = 1; team <= 11; team++) {
    const young = rosterOf(team).filter(id => (players.get(id)?.years_exp ?? 9) <= 1).sort((a, b) => worth(a) - worth(b));
    for (const id of young.slice(0, 3)) await act(manager(team), 'set_roster_status', `select public.set_roster_status($1, 'taxi')`, [id]);
    while (rosterOf(team).length > ACTIVE_LIMIT) {
      if (!await act(manager(team), 'drop_player', 'select public.drop_player($1)', [keepOrder(team)[0]])) break;
    }
  }
  await refuse(manager(3), 'set_roster_status (veteran to taxi)', `select public.set_roster_status($1, 'taxi')`,
    [rosterOf(3).find(id => (players.get(id)?.years_exp ?? 0) > 2)], /first- and second-year/);
  clock = et('2026-08-25', '12:00');
  await refuse(manager(3), 'generate_schedule (manager)', 'select public.generate_schedule(2026)', [], /Only the commissioner/);
  await act(COMMISH, 'generate_schedule', 'select public.generate_schedule(2026)');
  const matchups = await q<{ week: number; home_team: number; away_team: number }>('select week, home_team::int, away_team::int from public.matchups order by week, id');
  if (matchups.length !== WEEKS * 6) problem(`The schedule has ${matchups.length} matchups, expected ${WEEKS * 6}.`);

  // In-season routines -------------------------------------------------------------------------
  const injuries = new Map<string, { status: string; until: number }>(); // until: last week out
  const intended = new Map<string, { starters: Starters; at: number }>(); // `${team}:${week}`
  const SLOTS = ['QB', 'RB', 'WR', 'TE', 'FLEX', 'SUPERFLEX'] as const;
  const emptyLineup = (): Starters => Object.fromEntries(SLOTS.map(s => [s, Array(slots[s]).fill(null)]));

  async function setLineup(team: number, who = manager(team), label = 'set_lineup (best lineup)') {
    const week = weekNow();
    if (week > LAST) return;
    const games = await appGames(who);
    const [{ s }] = await t.as<{ s: TeamWeek[] }>(who, 'select public.week_scores($1, $2) as s', [SEASON, week]);
    const mine = s.find(x => x.team_id === team);
    const current: Starters = {};
    for (const x of mine?.starters ?? []) (current[x.slot] ??= []).push(x.player_id);
    const roster = rosterOf(team).map(id => livePlayers.get(id)!).filter(Boolean);
    const project = (p: Player) => projectWeek(p, gameOf(p, games, week), seasonAverages.get(p.id), modelPpg.get(p.id));
    let lineup: Starters;
    try {
      lineup = bestLineup(Object.keys(current).length ? current : emptyLineup(), roster, project, games, week);
    } catch (error) {
      problem(`Best lineup failed for ${NAMES[team - 1]} in week ${week}: ${(error as Error).message}`);
      return;
    }
    if (await act(who, label, 'select public.set_lineup($1, $2, $3, $4)', [team, SEASON, week, JSON.stringify(lineup)])) {
      intended.set(`${team}:${week}`, { starters: lineup, at: clock });
    }
  }

  async function lineupMoves() {
    for (let team = 1; team <= 12; team++) {
      const week = weekNow();
      const s = style(team);
      if (team === 12 && week === 1 && rosterOf(12).length > ACTIVE_LIMIT) {
        // Its manager never cut down after the draft: the site sends them to fix the roster; the commissioner steps in.
        await refuse(manager(12), 'set_lineup (team over the active limit)', 'select public.set_lineup($1, $2, $3, $4)',
          [12, SEASON, week, JSON.stringify(emptyLineup())], /active players; the limit is/);
        await setLineup(12, COMMISH, 'set_lineup (commissioner, team over the limit)');
      } else if (s === 'active' || (s === 'casual' && week % 2 === 1) || week === 1) await setLineup(team);
    }
  }

  async function injuryReport() {
    const week = weekNow();
    const changed = new Map<string, PlayerRow>();
    for (const [id, injury] of injuries) {
      if (injury.until < week) { injuries.delete(id); players.get(id)!.injury_status = null; changed.set(id, players.get(id)!); }
    }
    for (const s of spots) {
      if (injuries.has(s.player_id)) continue;
      const r = random();
      const status = r < 0.02 ? 'IR' : r < 0.045 ? 'Out' : r < 0.055 ? 'Doubtful' : r < 0.11 ? 'Questionable' : null;
      if (!status) continue;
      injuries.set(s.player_id, { status, until: week + (status === 'IR' ? 3 + Math.floor(random() * 4) : status === 'Out' ? Math.floor(random() * 3) : 0) });
      players.get(s.player_id)!.injury_status = status;
      changed.set(s.player_id, players.get(s.player_id)!);
    }
    if (changed.size) await syncPlayers([...changed.values()]);
    livePlayers = await playerRows();
  }

  async function rosterMoves() {
    const week = weekNow();
    seasonAverages = await averages(manager(3));
    let waivers = new Map<string, number>();
    const faab = new Map((await q<{ id: number; faab_left: number }>('select id::int, faab_left from public.teams')).map(r => [r.id, r.faab_left]));
    // Free agents, and players on waivers still taking claims (closed ones wait for the next run).
    const available = (p: PlayerRow, rostered: Set<string>, pending: Set<string>) => POS.has(p.position) && p.active && !rostered.has(p.id)
      && !pending.has(p.id) && !injuries.has(p.id) && (!waivers.has(p.id) || waivers.get(p.id)! > clock);
    for (let team = 1; team <= 12; team++) {
      const s = style(team);
      if (s === 'absent') continue;
      // IR: injured players out for a while go on IR; healthy ones come back.
      for (const id of rosterOf(team)) {
        const injury = injuries.get(id);
        if (injury && ['IR', 'Out'].includes(injury.status) && injury.until > week && rosterOf(team, 'ir').length < slots.IR) {
          await act(manager(team), 'set_roster_status', `select public.set_roster_status($1, 'ir')`, [id]);
        }
      }
      for (const id of rosterOf(team, 'ir')) {
        if (injuries.has(id)) continue;
        if (rosterOf(team).length >= ACTIVE_LIMIT) await act(manager(team), 'drop_player', 'select public.drop_player($1)', [keepOrder(team)[0]]);
        await act(manager(team), 'set_roster_status', `select public.set_roster_status($1, 'active')`, [id]);
      }
      // Free agents and waiver claims: the best available player when they beat the worst one kept.
      const moves = s === 'active' ? (chance(0.6) ? 2 : 1) : chance(0.4) ? 1 : 0;
      for (let n = 0; n < moves; n++) {
        waivers = new Map((await q<{ player_id: string; until: Date }>('select player_id, until from public.waivers')).map(w => [w.player_id, w.until.getTime()]));
        const rostered = new Set(spots.map(x => x.player_id));
        const pending = new Set((await q<{ player_id: string }>('select player_id from public.waiver_claims where team_id = $1 and status = $2', [team, 'pending'])).map(r => r.player_id));
        const pool = [...players.values()].filter(p => available(p, rostered, pending)).sort((a, b) => worth(b.id) - worth(a.id));
        const target = pool[Math.floor(random() * Math.min(3, pool.length))];
        const worst = keepOrder(team)[0];
        if (!target || worth(target.id) < worth(worst) + 1.5) break;
        const drop = rosterOf(team).length >= ACTIVE_LIMIT ? worst : null;
        if (waivers.has(target.id) && waivers.get(target.id)! > clock) {
          const bid = Math.floor((faab.get(team) ?? 0) * (0.03 + random() * 0.2));
          await act(manager(team), 'claim_player', 'select public.claim_player($1, $2, $3)', [target.id, drop, bid]);
        } else {
          await act(manager(team), 'add_player', 'select public.add_player($1, $2)', [target.id, drop]);
        }
      }
    }
  }
  /** Team 5 makes four adds in one add week (it starts Wednesday): the fourth goes over the limit of three. */
  async function addLimitTest() {
    const waivers = new Set((await q<{ player_id: string }>('select player_id from public.waivers')).map(w => w.player_id));
    const free = [...players.values()].filter(p => POS.has(p.position) && p.active && !owner(p.id) && !waivers.has(p.id));
    for (const [i, target] of free.slice(0, 4).entries()) {
      const params = [target.id, keepOrder(5)[0]];
      if (i < 3) await act(manager(5), 'add_player (limit test)', 'select public.add_player($1, $2)', params);
      else await refuse(manager(5), 'add_player (over the weekly limit)', 'select public.add_player($1, $2)', params, /used all 3 adds/);
    }
  }

  const offers: number[] = [];
  async function proposeTrades(lopsided = false) {
    const week = weekNow();
    const n = lopsided ? 1 : 2;
    for (let i = 0; i < n; i++) {
      const from = lopsided ? 3 : 1 + Math.floor(random() * 9);
      let to = lopsided ? 4 : 1 + Math.floor(random() * 9);
      if (to === from) to = (to % 9) + 1;
      const theirs = rosterOf(to).sort((a, b) => rating(b) - rating(a));
      const want = lopsided ? theirs[0] : theirs[Math.floor(random() * Math.min(12, theirs.length))];
      const mine = rosterOf(from).filter(id => id !== want);
      const give = lopsided ? keepOrder(from)[0]
        : mine.sort((a, b) => Math.abs(rating(a) - rating(want)) - Math.abs(rating(b) - rating(want)))[0];
      if (!want || !give) continue;
      const sweetener = !lopsided && rating(give) < rating(want) - 3 ? (await picksOf(from)).find(p => p.round >= 2) : undefined;
      const [row] = (await act<{ id: number }>(manager(from), 'propose_trade', 'select public.propose_trade($1, $2, $3, $4, $5, $6) as id',
        [to, [give], sweetener ? [sweetener.id] : [], [want], [], `Week ${week} offer`])) ?? [];
      if (row) offers.push(row.id);
    }
  }
  async function answerTrades(lopsided = false) {
    for (const id of offers.splice(0)) {
      const [tr] = await q<{ to_team: number; from_team: number; status: string }>('select to_team::int, from_team::int, status from public.trades where id = $1', [id]);
      if (tr?.status !== 'offered') continue;
      const items = await q<{ from_team: number; player_id: string | null; pick_id: number | null }>('select from_team::int, player_id, pick_id from public.trade_items where trade_id = $1', [id]);
      const value = (team: number) => items.filter(x => x.from_team === team).reduce((sum, x) => sum + (x.player_id ? rating(x.player_id) : 5), 0);
      const accept = lopsided || value(tr.from_team) + 6 * (random() - 0.5) >= value(tr.to_team) - 2;
      if (accept) await act(manager(tr.to_team), 'accept_trade', 'select public.accept_trade($1)', [id]);
      else if (chance(0.2)) {
        // A counter: the same swap plus one of the proposer's picks.
        const pick = (await picksOf(tr.from_team)).find(p => p.round >= 3);
        await act(manager(tr.to_team), 'propose_trade (counter)', 'select public.propose_trade($1, $2, $3, $4, $5, $6, $7)',
          [tr.from_team, items.filter(x => x.from_team === tr.to_team && x.player_id).map(x => x.player_id), [],
            items.filter(x => x.from_team === tr.from_team && x.player_id).map(x => x.player_id), pick ? [pick.id] : [], 'Add a pick?', id]);
      } else await act(manager(tr.to_team), 'reject_trade', 'select public.reject_trade($1)', [id]);
    }
    // Proposers take the counters they get.
    const counters = await q<{ id: number; to_team: number }>(`select id::int, to_team::int from public.trades where status = 'offered' and note = 'Add a pick?'`);
    for (const c of counters) await act(manager(c.to_team), 'accept_trade (counter)', 'select public.accept_trade($1)', [c.id]);
  }
  async function reviewTrades(veto = false, votes = false) {
    const review = await q<{ id: number; from_team: number; to_team: number }>(`select id::int, from_team::int, to_team::int from public.trades where status = 'review'`);
    for (const tr of review) {
      const inIt = (team: number) => [tr.from_team, tr.to_team].includes(team);
      if (votes) {
        await refuse(manager(tr.from_team), 'vote_veto (own trade)', 'select public.vote_veto($1)', [tr.id], /can.t vote on your own trade/);
        for (const team of [5, 6, 7, 8, 9].filter(x => !inIt(x)).slice(0, 4)) await act(manager(team), 'vote_veto', 'select public.vote_veto($1)', [tr.id]);
        continue;
      }
      const reviewer = inIt(1) ? CO : COMMISH;
      if (veto) { await act(reviewer, 'veto_trade', 'select public.veto_trade($1, $2)', [tr.id, 'Too one-sided.']); veto = false; }
      else if (chance(0.4)) await act(reviewer, 'approve_trade', 'select public.approve_trade($1)', [tr.id]);
    }
  }

  // Lock checks on Sunday afternoons: late swaps of players whose games have started.
  async function lockTests(week: number) {
    const started = (id: string) => (gameFor(players.get(id)?.nfl_team ?? null, week) ? kickoff(gameFor(players.get(id)!.nfl_team, week)!) <= clock : false);
    const [{ s }] = await t.as<{ s: TeamWeek[] }>(manager(3), 'select public.week_scores($1, $2) as s', [SEASON, week]);
    const lineupOf = (team: number) => {
      const l: Starters = {};
      for (const x of s.find(y => y.team_id === team)?.starters ?? []) (l[x.slot] ??= []).push(x.player_id);
      return l;
    };
    if (week === 2) {
      const l = lineupOf(3);
      const slot = SLOTS.find(k => (l[k] ?? []).some(id => id && started(id)));
      const bench = rosterOf(3).filter(id => !Object.values(l).flat().includes(id));
      const fits = (id: string, k: string) => k === 'SUPERFLEX' || (k === 'FLEX' ? players.get(id)?.position !== 'QB' : players.get(id)?.position === k);
      const later = slot && bench.find(id => !started(id) && fits(id, slot));
      if (slot && later) {
        const swapped = { ...l, [slot]: l[slot]!.map(id => (id && started(id) ? later : id)) };
        await refuse(manager(3), 'set_lineup (bench a locked starter)', 'select public.set_lineup($1, $2, $3, $4)', [3, SEASON, week, JSON.stringify(swapped)], /is locked/);
      }
      const lockedBench = bench.find(id => started(id));
      const open = lockedBench && SLOTS.find(k => (l[k] ?? []).some(id => id && !started(id)) && fits(lockedBench, k));
      if (lockedBench && open) {
        const swapped = { ...l, [open]: l[open]!.map((id, i) => (i === l[open]!.findIndex(x => x && !started(x)) ? lockedBench : id)) };
        await refuse(manager(3), 'set_lineup (start a locked player)', 'select public.set_lineup($1, $2, $3, $4)', [3, SEASON, week, JSON.stringify(swapped)], /is locked/);
      }
      await refuse(manager(3), 'set_lineup (past week)', 'select public.set_lineup($1, $2, $3, $4)', [3, SEASON, week - 1, JSON.stringify(lineupOf(3))], /Week # is over|is over/);
    }
    if (week === 3) {
      // The commissioner fixes an absent manager's lineup after kickoff: locks don't apply.
      const l = lineupOf(12);
      const bench = rosterOf(12).filter(id => !Object.values(l).flat().includes(id) && started(id));
      const slot = SLOTS.find(k => bench.some(id => players.get(id)?.position === k));
      const swap = bench.find(id => players.get(id)?.position === slot);
      if (slot && swap) {
        const changed = { ...l, [slot]: [swap, ...l[slot]!.slice(1)] };
        if (await act(COMMISH, 'set_lineup (commissioner, after kickoff)', 'select public.set_lineup($1, $2, $3, $4)', [12, SEASON, week, JSON.stringify(changed)])) {
          intended.set(`12:${week}`, { starters: changed, at: clock });
        }
      }
    }
  }
  // Drops of starters: before their game (they leave the lineup) and after it (their points stay).
  async function dropStarter(team: number, week: number, played: boolean) {
    const [{ s }] = await t.as<{ s: TeamWeek[] }>(manager(team), 'select public.week_scores($1, $2) as s', [SEASON, week]);
    const starters = (s.find(x => x.team_id === team)?.starters ?? []).map(x => x.player_id).filter(Boolean) as string[];
    const target = starters.find(id => (lockTime(id, week) <= clock) === played && lockTime(id, week) !== Infinity);
    if (target) await act(manager(team), `drop_player (starter, ${played ? 'after' : 'before'} his game)`, 'select public.drop_player($1)', [target]);
    else notes.push(`Week ${week}: no starter for the ${played ? 'after' : 'before'}-game drop test.`);
  }

  // Weekly checks ------------------------------------------------------------------------------
  const results = new Map<string, number>(); // `${team}:${week}` -> expected points
  const finalLineups = new Map<string, { starters: Starters; base: number }>();
  /** The lineup the league should have used: the last one set (or carried over), minus starters who left the team's active roster before their game. */
  function expectedLineup(team: number, week: number): { starters: Starters; base: number } {
    const set = intended.get(`${team}:${week}`);
    const prior = week > 1 ? finalLineups.get(`${team}:${week - 1}`) ?? expectedLineup(team, week - 1) : { starters: emptyLineup(), base: -Infinity };
    const base = set ? { starters: set.starters, base: set.at } : prior;
    const starters = Object.fromEntries(Object.entries(base.starters).map(([slot, ids]) => [slot, ids!.map(id => {
      if (!id) return null;
      const left = departures.some(d => d.team === team && d.player === id && d.at >= base.base && d.at < lockTime(id, week));
      return left ? null : id;
    })])) as Starters;
    return { starters, base: base.base };
  }
  async function checkWeek(week: number, source: 'espn' | 'final') {
    const [{ s }] = await t.as<{ s: TeamWeek[] }>(manager(5), 'select public.week_scores($1, $2) as s', [SEASON, week]);
    const saved = new Map((await q<{ team_id: number; starters: Starters }>('select team_id::int, starters from public.lineups where season = $1 and week = $2', [SEASON, week]))
      .map(r => [r.team_id, r.starters]));
    let total = 0;
    for (let team = 1; team <= 12; team++) {
      const expected = expectedLineup(team, week);
      if (source === 'final') finalLineups.set(`${team}:${week}`, expected);
      const ids = Object.values(expected.starters).flat().filter(Boolean) as string[];
      const points = Math.round(ids.reduce((sum, id) => sum + pointsOf(statsFor(week, id, source), players.get(id)!.position), 0) * 100) / 100;
      const got = Number(s.find(x => x.team_id === team)?.points ?? NaN);
      if (source === 'final') {
        results.set(`${team}:${week}`, points);
        total += points;
        const db = saved.get(team);
        if (!db) problem(`Week ${week}: ${NAMES[team - 1]} has no saved lineup.`);
        else if (JSON.stringify(SLOTS.map(k => db[k] ?? [])) !== JSON.stringify(SLOTS.map(k => expected.starters[k] ?? []))) {
          problem(`Week ${week}: ${NAMES[team - 1]}'s lineup is ${JSON.stringify(db)}, expected ${JSON.stringify(expected.starters)}.`);
        }
      }
      if (Math.abs(got - points) > 0.005) problem(`Week ${week} (${source === 'espn' ? 'live ESPN' : 'nflverse'} stats): ${NAMES[team - 1]} has ${got}, expected ${points}.`);
    }
    if (source === 'final') {
      const live = (await Promise.all(Array.from({ length: 12 }, (_, i) => i + 1).map(async team => {
        const ids = Object.values(expectedLineup(team, week).starters).flat().filter(Boolean) as string[];
        return ids.reduce((sum, id) => sum + pointsOf(statsFor(week, id, 'espn'), players.get(id)!.position), 0);
      }))).reduce((a, b) => a + b, 0);
      type Played = { week: number; home_team: number; away_team: number; bracket?: string; round?: number };
      const played: Played[] = week <= WEEKS ? matchups.filter(m => m.week === week) : await q<Played>(
        `select week, home_team::int, away_team::int, bracket, round from public.matchups where season = $1 and week = $2 and bracket is not null
         order by bracket desc, slot`, [SEASON, week]);
      const games = played.map(m => {
        const h = results.get(`${m.home_team}:${week}`)!;
        const a = results.get(`${m.away_team}:${week}`)!;
        const label = m.bracket ? `${roundLabel(m.bracket, m.round!)}: ` : '';
        return `${label}${NAMES[m.home_team - 1]} ${h.toFixed(2)}–${a.toFixed(2)} ${NAMES[m.away_team - 1]}`;
      });
      weekly.push(`**Week ${week}${week > WEEKS ? ' (playoffs)' : ''}:** ${(total / 12).toFixed(1)} points a team; the morning's final stats changed starters' points by ${(total - live).toFixed(2)} in all. ${games.join('; ')}.`);
      await checkStandings(Math.min(week, WEEKS)); // playoff games never count
      if (week > WEEKS) await checkPlayoffWeek(week);
    }
  }
  /** Records from the final stats, and the order they rank in: win percentage, then points for. */
  function expectedRecords(through: number) {
    const expected = new Map(Array.from({ length: 12 }, (_, i) => [i + 1, { wins: 0, losses: 0, ties: 0, pf: 0, pa: 0 }]));
    for (const m of matchups.filter(x => x.week <= through)) {
      const h = results.get(`${m.home_team}:${m.week}`)!;
      const a = results.get(`${m.away_team}:${m.week}`)!;
      const home = expected.get(m.home_team)!;
      const away = expected.get(m.away_team)!;
      home.pf += h; home.pa += a; away.pf += a; away.pa += h;
      if (h > a) { home.wins++; away.losses++; } else if (a > h) { away.wins++; home.losses++; } else { home.ties++; away.ties++; }
    }
    const order = [...expected].sort(([, a], [, b]) => (b.wins + b.ties / 2) - (a.wins + a.ties / 2) || b.pf - a.pf).map(([id]) => id);
    return { expected, order };
  }
  async function checkStandings(through: number) {
    const { expected, order } = expectedRecords(through);
    const rows = await t.as<{ team_id: number; wins: number; losses: number; ties: number; points_for: string; points_against: string }>(manager(7),
      'select team_id::int, wins, losses, ties, points_for::text, points_against::text from public.standings($1)', [SEASON]);
    for (const r of rows) {
      const e = expected.get(r.team_id)!;
      if (r.wins !== e.wins || r.losses !== e.losses || r.ties !== e.ties || Math.abs(Number(r.points_for) - e.pf) > 0.01 || Math.abs(Number(r.points_against) - e.pa) > 0.01) {
        problem(`Standings after week ${through}: ${NAMES[r.team_id - 1]} is ${r.wins}-${r.losses}-${r.ties} ${r.points_for}/${r.points_against}, expected ${e.wins}-${e.losses}-${e.ties} ${e.pf.toFixed(2)}/${e.pa.toFixed(2)}.`);
      }
    }
    if (JSON.stringify(rows.map(r => r.team_id)) !== JSON.stringify(order)) problem(`Standings order after week ${through} is ${rows.map(r => r.team_id)}, expected ${order}.`);
    return rows;
  }

  // The playoffs, played out here from the final stats: seeds 1–6 by the standings (1 and 2 get a bye),
  // 7–12 in the consolation bracket, the semifinal losers in a third-place game. Ties go to the better seed.
  const PLACES = [1, 8, 4, 5, 2, 7, 3, 6];
  const roundLabel = (bracket: string, round: number) =>
    bracket === 'third' ? 'Third place' : bracket === 'consolation' ? `Consolation ${['round 1', 'round 2', 'final'][round - 1]}`
      : ['Quarterfinals', 'Semifinals', 'Final'][round - 1];
  type Expected = { bracket: string; round: number; slot: number; home: number; away: number };
  function playBracket() {
    const { order } = expectedRecords(WEEKS);
    const seeds = { winners: order.slice(0, 6), consolation: order.slice(6) };
    const games: Expected[] = [];
    const score = (team: number, round: number) => results.get(`${team}:${WEEKS + round}`);
    const decide = (a: number, c: number, round: number, list: number[]) => {
      const [x, y] = [score(a, round), score(c, round)];
      if (x === undefined || y === undefined) return null;
      return x > y ? a : y > x ? c : list.indexOf(a) < list.indexOf(c) ? a : c;
    };
    const play = (bracket: string, list: number[]) => {
      let alive: (number | null)[] = PLACES.map(place => list[place - 1] ?? 0); // 0: nobody (a bye); null: not decided yet
      const reached = new Map<number, number>();
      const semiLosers: (number | null)[] = [];
      let runnerUp: number | null = null;
      for (let round = 1; round <= 3; round++) {
        const next: (number | null)[] = [];
        for (let j = 0; j < alive.length / 2; j++) {
          const [a, c] = [alive[2 * j], alive[2 * j + 1]];
          for (const x of [a, c]) if (x) reached.set(x, round);
          if (a === 0 || c === 0) { next.push(a === 0 ? c : a); continue; }
          if (a === null || c === null) { next.push(null); continue; }
          games.push({ bracket, round, slot: j + 1, home: a, away: c });
          const won = decide(a, c, round, list);
          next.push(won);
          if (round === 2) semiLosers.push(won && (won === a ? c : a));
          if (round === 3 && won) runnerUp = won === a ? c : a;
        }
        alive = next;
      }
      return { champion: alive[0], runnerUp, reached, semiLosers };
    };
    const top = play('winners', seeds.winners);
    const consolation = play('consolation', seeds.consolation);
    let third: { won: number; lost: number } | null = null;
    const [l1, l2] = top.semiLosers;
    if (l1 && l2) {
      games.push({ bracket: 'third', round: 3, slot: 1, home: l1, away: l2 });
      const won = decide(l1, l2, 3, seeds.winners);
      if (won) third = { won, lost: won === l1 ? l2 : l1 };
    }
    const rest = (list: number[], first: number[], reached: Map<number, number>) => list.filter(id => !first.includes(id))
      .sort((a, b) => (reached.get(b) ?? 0) - (reached.get(a) ?? 0) || list.indexOf(a) - list.indexOf(b));
    let places: number[] = [];
    if (top.champion && top.runnerUp && third && consolation.champion && consolation.runnerUp) {
      const firstFour = [top.champion, top.runnerUp, third.won, third.lost];
      const consolationTwo = [consolation.champion, consolation.runnerUp];
      places = [...firstFour, ...rest(seeds.winners, firstFour, top.reached), ...consolationTwo, ...rest(seeds.consolation, consolationTwo, consolation.reached)];
    }
    // Next year's rookie draft: teams that missed the playoffs worst first, then the playoff teams, champion last.
    const draftOrder = places.length ? [...seeds.consolation].reverse().concat(places.slice(0, 6).reverse()) : [];
    return { seeds, games, champion: top.champion, places, draftOrder };
  }
  async function checkPlayoffWeek(week: number) {
    const round = week - WEEKS;
    const db = await q<Expected>(`select bracket, round, slot, home_team::int as home, away_team::int as away from public.matchups
      where season = $1 and week = $2 and bracket is not null order by bracket, slot`, [SEASON, week]);
    const expected = playBracket().games.filter(g => g.round === round).sort((a, b) => a.bracket.localeCompare(b.bracket) || a.slot - b.slot);
    if (JSON.stringify(db) !== JSON.stringify(expected)) problem(`Week ${week}'s playoff games are ${JSON.stringify(db)}, expected ${JSON.stringify(expected)}.`);
  }

  // Invariants every morning.
  const overLimit = new Set<number>();
  async function invariants() {
    await track();
    for (let team = 1; team <= 12; team++) {
      const n = rosterOf(team).length;
      if (n > ACTIVE_LIMIT && !overLimit.has(team)) { overLimit.add(team); notes.push(`${stamp()}: ${NAMES[team - 1]} has ${n} active players (limit ${ACTIVE_LIMIT}).`); }
      if (rosterOf(team, 'ir').length > slots.IR) problem(`${NAMES[team - 1]} has too many on IR.`);
      if (rosterOf(team, 'taxi').length > slots.TAXI) problem(`${NAMES[team - 1]} has too many on the taxi squad.`);
    }
    if (new Set(spots.map(s => s.player_id)).size !== spots.length) problem('A player is on two teams.');
    const both = await q('select w.player_id from public.waivers w join public.roster_spots r using (player_id)');
    if (both.length) problem(`${both.length} rostered players are also on waivers.`);
    const priority = (await q<{ waiver_priority: number }>('select waiver_priority from public.teams order by waiver_priority')).map(r => r.waiver_priority);
    if (JSON.stringify(priority) !== JSON.stringify(Array.from({ length: 12 }, (_, i) => i + 1))) problem(`Waiver priorities are ${priority}.`);
    const faab = await q<{ id: number; faab_left: number; spent: number }>(`select t.id::int, t.faab_left,
      coalesce((select sum(x.bid) from public.transactions x where x.team_id = t.id and x.kind = 'claim'), 0)::int as spent from public.teams t`);
    for (const f of faab) if (f.faab_left !== 100 - f.spent || f.faab_left < 0) problem(`${NAMES[f.id - 1]} has $${f.faab_left} FAAB left after spending $${f.spent}.`);
    const claims = await q<{ player_id: string; bid: number; status: string; result: string | null; processed_at: Date }>(
      `select player_id, bid, status, result, processed_at from public.waiver_claims where status in ('won', 'lost')`);
    for (const won of claims.filter(c => c.status === 'won')) {
      const beat = claims.filter(c => c.status === 'lost' && c.player_id === won.player_id && c.bid > won.bid && c.result?.startsWith('Went to')
        && Math.abs(c.processed_at.getTime() - won.processed_at.getTime()) < 1000);
      if (beat.length) problem(`A $${won.bid} claim on ${players.get(won.player_id)?.name} beat a $${beat[0].bid} bid.`);
    }
  }

  // Stats as the jobs send them: ESPN lines when a game ends, nflverse lines each morning for finished weeks.
  const finishedWeeks = new Set<number>();
  async function morningSync() {
    await syncGames();
    const ready = Array.from({ length: LAST }, (_, i) => i + 1).filter(w => {
      const last = Math.max(...games.filter(g => g.week === w).map(kickoff));
      return clock >= last + (GAME_HOURS + 12) * HOUR;
    });
    const lines = data.nflverse.filter(l => ready.includes(l.week));
    for (let i = 0; i < lines.length; i += 1000) await service(`select public.sync_stats($1, 'nflverse')`, [JSON.stringify(lines.slice(i, i + 1000))]);
    for (const w of ready.filter(x => !finishedWeeks.has(x))) {
      finishedWeeks.add(w);
      await checkWeek(w, 'final');
    }
  }
  async function gameEvent(kick: number, kind: 'start' | 'end') {
    await syncGames();
    if (kind === 'start') await runDue(); // the first kickoff saves every lineup
    else {
      const ended = games.filter(g => kickoff(g) === kick && g.status === 'final');
      const lines = ended.flatMap(g => data.espn[g.id] ?? []);
      if (lines.length) await service(`select public.sync_stats($1, 'espn')`, [JSON.stringify(lines)]);
      const week = ended[0]?.week;
      if (week && week <= LAST && games.filter(g => g.week === week).every(g => stateAt(g, clock).status === 'final')) await checkWeek(week, 'espn');
    }
  }

  // Sunday Battle: teams that sign up on Saturday draft five Sunday players at 11 AM Central (noon
  // Eastern). Teams 1–3 keep the draft room open and pick; the others are picked for. Every pick and score
  // is checked against this tally, and the scores must stay put once the Sunday night game is over. ---------
  type BattleState = {
    id: number | null; status: string | null; on_clock: number | null; draft_at: string;
    teams: { team_id: number; points: number; place: number | null }[];
    picks: { overall: number; round: number; team_id: number; player_id: string | null; slot: string | null; auto: boolean; points: number | null }[];
    board: { team_id: number; battles: number; wins: number; points: number }[];
  };
  const PRESENT = [1, 2, 3];
  const BATTLE_OUT = new Set(['Out', 'IR', 'PUP', 'NA', 'Sus']);
  const battleLines: string[] = [];
  const battleWins = new Map<number, number>();
  const kept = new Map<number, string>(); // week → each team's points when the battle ended
  let battleTimeouts = 0;
  const sundayGames = (week: number) => games.filter(g => g.week === week && weekdayOf(etDay(kickoff(g))) === 0);
  const battleState = async (week: number) =>
    (await t.as<{ b: BattleState }>(manager(5), 'select public.sunday_battle($1, $2) as b', [SEASON, week]))[0].b;
  /** The draft rooms of teams 1–3 check in every few seconds. */
  const stayHere = (battle: number) => q('update public.battle_teams set seen_at = now() where battle_id = $1 and team_id = any($2)', [battle, PRESENT]);
  async function battleSignUp() {
    const w = weekNow();
    if (w > LAST || !sundayGames(w).length) return;
    for (let team = 1; team <= 12; team++) {
      if ((team + w) % 5 === 0) continue; // a couple of teams sit each week out
      await act(manager(team), 'join_battle', 'select public.join_battle($1)', [w]);
    }
  }
  async function battleCheckIn() {
    const b = await battleState(weekNow());
    for (const team of PRESENT) if (b.id && b.teams.some(x => x.team_id === team)) await act(manager(team), 'check_battle', 'select public.check_battle($1)', [b.id]);
  }
  async function battleDraft() {
    const w = weekNow();
    await service('select public.run_battles()'); // the job that runs every minute starts the draft
    let b = await battleState(w);
    const id = b.id;
    if (!id || Date.parse(b.draft_at) > clock) return; // before the season, the next battle is still days off
    if (b.status !== 'drafting' && b.status !== 'playing') { problem(`Week ${w}: the Sunday Battle didn't start (${b.status}).`); return; }
    let timeouts = 0;
    for (let guard = 0; b.status === 'drafting' && guard < 100; guard++) {
      clock += 15_000; // a pick every 15 seconds
      const pick = b.picks.find(p => p.overall === b.on_clock)!;
      if (!PRESENT.includes(pick.team_id)) problem(`Week ${w}: ${NAMES[pick.team_id - 1]} had nobody in the Sunday Battle draft room but was put on the clock.`);
      const open = ['QB', 'RB', 'WR', 'TE', 'FLEX'].filter(s => !b.picks.some(p => p.team_id === pick.team_id && p.slot === s));
      const taken = new Set(b.picks.map(p => p.player_id));
      const pool = await q<{ player_id: string; position: string; injury_status: string | null }>(`select c.player_id, p.position, p.injury_status
        from public.battle_pool c join public.players p on p.id = c.player_id where c.battle_id = $1 order by c.value desc, p.name, p.id`, [id]);
      const choice = pool.find(p => !taken.has(p.player_id) && lockTime(p.player_id, w) > clock && !BATTLE_OUT.has(p.injury_status ?? '')
        && (open.includes(p.position) || (p.position !== 'QB' && open.includes('FLEX'))));
      await stayHere(id);
      if (!choice || (pick.team_id === 3 && pick.round === 2 && w % 3 === 0)) {
        clock += 61_000; // team 3 lets its clock run out
        timeouts++;
        await stayHere(id);
        await service('select public.run_battles()');
      } else {
        await act(manager(pick.team_id), 'battle_pick', 'select public.battle_pick($1, $2)', [id, choice.player_id]);
      }
      b = await battleState(w);
    }
    battleTimeouts += timeouts;
    if (b.status !== 'playing') { problem(`Week ${w}: the Sunday Battle draft didn't finish (${b.status}).`); return; }

    const sunday = new Set(sundayGames(w).flatMap(g => [g.home, g.away]));
    const pickedAt = new Map((await q<{ player_id: string; picked_at: Date }>(
      'select player_id, picked_at from public.battle_picks where battle_id = $1 and player_id is not null', [id])).map(r => [r.player_id, r.picked_at.getTime()]));
    for (const p of b.picks) {
      if (!p.player_id) { notes.push(`Week ${w}: ${NAMES[p.team_id - 1]}'s round ${p.round} Sunday Battle pick was skipped: nobody left fit.`); continue; }
      const name = players.get(p.player_id)?.name ?? p.player_id;
      if (!sunday.has(players.get(p.player_id)?.nfl_team ?? '')) problem(`Week ${w}: ${name} has no Sunday game but was drafted in the Sunday Battle.`);
      if (pickedAt.get(p.player_id)! >= lockTime(p.player_id, w)) problem(`Week ${w}: ${name} was drafted in the Sunday Battle after his game started.`);
      if (!PRESENT.includes(p.team_id) && !p.auto) problem(`Week ${w}: ${NAMES[p.team_id - 1]} wasn't in the Sunday Battle draft room but made a pick.`);
    }
    if (b.picks.filter(p => PRESENT.includes(p.team_id) && p.auto).length !== timeouts) {
      problem(`Week ${w}: ${b.picks.filter(p => PRESENT.includes(p.team_id) && p.auto).length} Sunday Battle picks were made for teams in the room; ${timeouts} clocks ran out.`);
    }
    for (const x of b.teams) {
      const filled = b.picks.filter(p => p.team_id === x.team_id && p.slot).map(p => p.slot).sort().join(', ');
      if (filled !== 'FLEX, QB, RB, TE, WR') problem(`Week ${w}: ${NAMES[x.team_id - 1]}'s Sunday Battle lineup is ${filled}.`);
    }
    const drafted = b.picks.flatMap(p => (p.player_id ? [p.player_id] : []));
    if (new Set(drafted).size !== drafted.length) problem(`Week ${w}: a player was drafted twice in the Sunday Battle.`);
    const afternoon = Math.min(...sundayGames(w).map(kickoff).filter(k => k > Date.parse(b.draft_at)));
    if (clock > afternoon) notes.push(`Week ${w}: the Sunday Battle draft ran past the first afternoon kickoff.`);
  }
  /** Run by the job once the Sunday night game is final: the battle ends with this tally's ESPN numbers. */
  async function battleFinish() {
    await service('select public.run_battles()');
    const [row] = await q<{ week: number }>(`select week from public.battles where season = $1 and status in ('playing', 'final') order by week desc limit 1`, [SEASON]);
    if (!row || kept.has(row.week)) return;
    const w = row.week;
    const b = await battleState(w);
    if (b.status !== 'final') { problem(`Week ${w}: the Sunday Battle didn't end after the Sunday night game (${b.status}).`); return; }
    const expected = new Map(b.teams.map(x => [x.team_id, 0]));
    for (const p of b.picks.filter(x => x.player_id)) {
      const points = pointsOf(statsFor(w, p.player_id!, 'espn'), players.get(p.player_id!)!.position);
      expected.set(p.team_id, expected.get(p.team_id)! + points);
      if (Math.abs(Number(p.points) - points) > 0.001) problem(`Week ${w}: ${players.get(p.player_id!)?.name} has ${p.points} Sunday Battle points, expected ${points}.`);
    }
    for (const x of b.teams) {
      if (Math.abs(Number(x.points) - expected.get(x.team_id)!) > 0.001) problem(`Week ${w}: ${NAMES[x.team_id - 1]} has ${x.points} Sunday Battle points, expected ${expected.get(x.team_id)!.toFixed(2)}.`);
    }
    const best = Math.max(...expected.values());
    const winners = b.teams.filter(x => Math.abs(expected.get(x.team_id)! - best) < 0.001).map(x => x.team_id).sort((x, y) => x - y);
    const placed = b.teams.filter(x => x.place === 1).map(x => x.team_id).sort((x, y) => x - y);
    if (winners.join() !== placed.join()) problem(`Week ${w}: the Sunday Battle winner is ${placed.map(id => NAMES[id - 1])}, expected ${winners.map(id => NAMES[id - 1])}.`);
    for (const team of winners) battleWins.set(team, (battleWins.get(team) ?? 0) + 1);
    kept.set(w, JSON.stringify(b.teams.map(x => [x.team_id, Number(x.points)])));
    const lineup = b.picks.filter(p => p.team_id === winners[0] && p.player_id)
      .map(p => `${p.slot} ${players.get(p.player_id!)?.name} ${Number(p.points).toFixed(2)}`);
    battleLines.push(`**Week ${w}:** ${b.teams.length} teams. ${winners.map(id => NAMES[id - 1]).join(' and ')} won with ${best.toFixed(2)} (${lineup.join(', ')}).`);
  }
  /** After the final stats come in, every battle that ended keeps its scores. */
  async function battleKept() {
    for (const [w, points] of kept) {
      const b = await battleState(w);
      if (JSON.stringify(b.teams.map(x => [x.team_id, Number(x.points)])) !== points) problem(`Week ${w}: the Sunday Battle scores changed after it ended.`);
    }
  }

  // The season, a day at a time -----------------------------------------------------------------
  const kicks = [...new Set(games.filter(g => g.week <= LAST).map(kickoff))].sort((a, b) => a - b);
  const snapshots = new Map([[9, 'week9'], [WEEKS + 2, 'playoffs']]);
  for (let day = '2026-08-26'; day <= '2026-12-16'; day = addDays(day, 1)) {
    const events: [number, () => Promise<unknown>][] = [
      [et(day, '03:05'), runDue],
      [et(day, '07:00'), async () => { await morningSync(); await invariants(); }],
    ];
    const weekday = weekdayOf(day);
    const week = () => weekNow();
    if (weekday === 2) events.push([et(day, '12:00'), () => rosterMoves()]);
    if (weekday === 3) {
      events.push([et(day, '12:00'), async () => {
        const w = week();
        if (w === 6) await addLimitTest();
        if (w === 8 && rules.trade_review !== 'vote') { rules = { ...rules, trade_review: 'vote', veto_votes: 4 }; await saveSettings(); }
        if (w >= 12) {
          await refuse(manager(3), 'propose_trade (after the deadline)', 'select public.propose_trade(4, $1, $2, $3, $4)',
            [[rosterOf(3)[0]], [], [rosterOf(4)[0]], []], /trade deadline/);
        } else if (w >= 1) await proposeTrades(w === 9);
      }]);
      events.push([et(day, '18:00'), () => answerTrades(week() === 9)]);
      events.push([et(day, '20:00'), lineupMoves]);
    }
    if (weekday === 4) events.push([et(day, '10:00'), () => reviewTrades(week() === 5, week() === 9 && rules.trade_review === 'vote')]);
    if (weekday === 6) events.push([et(day, '16:00'), injuryReport], [et(day, '17:00'), battleSignUp]);
    if (weekday === 0) events.push([et(day, '12:00') - 10_000, battleCheckIn], [et(day, '12:00'), battleDraft]);
    if (weekday === 1) events.push([et(day, '06:00'), battleFinish]);
    if (weekday === 2) events.push([et(day, '08:00'), battleKept]);
    if (weekday === 0) {
      events.push([et(day, '11:00'), async () => {
        const w = week();
        if (w === WEEKS + 2) {
          await refuse('admin@example.com', 'start_next_season (before the final)', 'select public.start_next_season()', [], /championship hasn.t been decided/);
        }
        if (w > LAST) return;
        for (let team = 1; team <= 9; team++) if (team !== 4 || w !== 4) await setLineup(team, manager(team), 'set_lineup (Sunday check)');
        if (w === 4) await dropStarter(4, w, false);
      }]);
      events.push([et(day, '13:05'), async () => { const w = week(); if (w <= WEEKS) await lockTests(w); }]);
      events.push([et(day, '15:00'), async () => {
        const name = snapshots.get(week());
        if (name) {
          snapshots.delete(week());
          const live = games.filter(g => stateAt(g, clock).status === 'in_progress');
          const half = live.flatMap(g => (data.espn[g.id] ?? []).map(l => ({ ...l, stats: Object.fromEntries(Object.entries(l.stats).map(([k, v]) => [k, Math.floor(v / 2)])) })));
          if (half.length) await service(`select public.sync_stats($1, 'espn')`, [JSON.stringify(half)]);
          await save(name);
        }
      }]);
      events.push([et(day, '17:00'), async () => { const w = week(); if (w === 5) await dropStarter(6, w, true); }]);
    }
    for (const k of kicks.filter(k => etDay(k) === day)) {
      events.push([k + 60_000, () => gameEvent(k, 'start')]);
      events.push([k + GAME_HOURS * HOUR, () => gameEvent(k, 'end')]);
    }
    // A game ending after midnight belongs to the next day's list; catch those from the day before.
    for (const k of kicks.filter(k => etDay(k) === addDays(day, -1) && etDay(k + GAME_HOURS * HOUR) === day)) {
      const i = events.findIndex(([at]) => at === k + GAME_HOURS * HOUR);
      if (i < 0) events.push([k + GAME_HOURS * HOUR, () => gameEvent(k, 'end')]);
    }
    events.sort((a, b) => a[0] - b[0]);
    for (const [at, run] of events) {
      if (at < clock) continue;
      clock = at;
      try { await run(); } catch (error) { problem(`Rehearsal step failed: ${(error as Error).stack}`); }
    }
  }
  for (let w = 1; w <= LAST; w++) if (!finishedWeeks.has(w)) problem(`Week ${w} never got its final stats.`);

  // Sunday Battle: every week played, the scores kept through the final stats, and the leaderboard.
  await battleKept();
  for (let w = 1; w <= LAST; w++) if (sundayGames(w).length && !kept.has(w)) problem(`Week ${w}: the Sunday Battle never ended.`);
  {
    const board = (await battleState(LAST)).board;
    for (const r of board) if (r.wins !== (battleWins.get(r.team_id) ?? 0)) problem(`${NAMES[r.team_id - 1]} has ${r.wins} Sunday Battle wins, expected ${battleWins.get(r.team_id) ?? 0}.`);
    battleLines.push(`**Leaderboard:** ${board.slice(0, 3).map(r => `${NAMES[r.team_id - 1]} ${r.wins} ${r.wins === 1 ? 'win' : 'wins'}, ${Number(r.points).toFixed(2)} points`).join('; ')}.`);
    notes.push(`Sunday Battle: ${kept.size} weeks; ${battleTimeouts} clocks ran out for teams in the draft room.`);
  }

  const standings = await checkStandings(WEEKS);
  const bracket = playBracket();
  const [{ p: playoffs }] = await t.as<{ p: Playoffs }>(manager(3), 'select public.playoffs($1) as p', [SEASON]);
  const names = (ids: number[] | undefined) => (ids ?? []).map(id => NAMES[id - 1]).join(', ');
  if (JSON.stringify(playoffs.seeds) !== JSON.stringify(bracket.seeds)) problem(`The seeds are ${JSON.stringify(playoffs.seeds)}, expected ${JSON.stringify(bracket.seeds)}.`);
  if (firstSeeds !== [...bracket.seeds.winners, ...bracket.seeds.consolation].join(',')) {
    notes.push(`The seeds changed after they were first set (live ESPN stats), once the final stats came in: first ${firstSeeds}.`);
  }
  if (!bracket.champion || playoffs.champion !== bracket.champion) problem(`The champion is ${playoffs.champion}, expected ${bracket.champion}.`);
  if (JSON.stringify(playoffs.places) !== JSON.stringify(bracket.places)) problem(`Final places are ${names(playoffs.places)}, expected ${names(bracket.places)}.`);

  // Power rankings, recaps and records from the site's data, against this tally.
  const extras: string[] = [];
  {
    const season = await t.as<MatchupResult>(manager(5), `select id::int, week, home_team::int, away_team::int, home_points::float8 as home_points,
      away_points::float8 as away_points, final, bracket, round, slot from public.season_matchups($1)`, [SEASON]);
    const starters = await t.as<StarterRow>(manager(5),
      'select week, team_id::int, player_id, slot, points::float8 as points from public.season_starters($1)', [SEASON]);
    // Every team-week with a game: the regular season, then the bracket games played here.
    const played: [number, number][] = [
      ...matchups.filter(m => m.week <= WEEKS).flatMap(m => [[m.home_team, m.week], [m.away_team, m.week]] as [number, number][]),
      ...bracket.games.flatMap(g => [[g.home, WEEKS + g.round], [g.away, WEEKS + g.round]] as [number, number][]),
    ];
    const playedKeys = new Set(played.map(([team, week]) => `${team}:${week}`));
    const sums = new Map<string, number>();
    for (const x of starters) sums.set(`${x.team_id}:${x.week}`, (sums.get(`${x.team_id}:${x.week}`) ?? 0) + Number(x.points));
    for (const key of playedKeys) {
      const [team, week] = key.split(':').map(Number);
      if (Math.abs((sums.get(key) ?? 0) - results.get(key)!) > 0.01) {
        problem(`Season starters: ${NAMES[team - 1]}'s week ${week} starters add up to ${(sums.get(key) ?? 0).toFixed(2)}, expected ${results.get(key)!.toFixed(2)}.`);
      }
    }
    const strays = [...sums.keys()].filter(k => !playedKeys.has(k));
    if (strays.length) problem(`Season starters lists teams without a game: ${strays.join(', ')}.`);

    // Power rankings after the regular season: all-play counted here week by week.
    const allPlay = (week: number, team: number) => {
      const mine = results.get(`${team}:${week}`)!;
      const others = Array.from({ length: 12 }, (_, i) => i + 1).filter(x => x !== team).map(x => results.get(`${x}:${week}`)!);
      return { wins: others.filter(x => mine > x).length, losses: others.filter(x => mine < x).length, ties: others.filter(x => mine === x).length };
    };
    const total = (weeks: number[], team: number) => weeks.map(w => allPlay(w, team))
      .reduce((a, b) => ({ wins: a.wins + b.wins, losses: a.losses + b.losses, ties: a.ties + b.ties }), { wins: 0, losses: 0, ties: 0 });
    const { expected } = expectedRecords(WEEKS);
    const regularWeeks = Array.from({ length: WEEKS }, (_, i) => i + 1);
    const own = [...expected].map(([team, e]) => ({
      team, pf: e.pf, allPlay: total(regularWeeks, team),
      score: 0.6 * winPct(total(regularWeeks, team)) + 0.25 * winPct(total(regularWeeks.slice(-3), team)) + 0.15 * winPct(e),
    })).sort((a, b) => b.score - a.score || b.pf - a.pf || a.team - b.team);
    const ranked = powerRankings(season, WEEKS);
    if (JSON.stringify(ranked.map(r => r.team_id)) !== JSON.stringify(own.map(r => r.team))) {
      problem(`Power rankings after week ${WEEKS} are ${ranked.map(r => r.team_id)}, expected ${own.map(r => r.team)}.`);
    }
    for (const r of ranked) {
      const o = own.find(x => x.team === r.team_id)!;
      const e = expected.get(r.team_id)!;
      if (JSON.stringify(r.allPlay) !== JSON.stringify(o.allPlay) || r.record.wins !== e.wins || r.record.losses !== e.losses) {
        problem(`Power rankings: ${NAMES[r.team_id - 1]} is ${JSON.stringify(r.allPlay)} all-play, ${JSON.stringify(r.record)}; expected ${JSON.stringify(o.allPlay)}, ${e.wins}-${e.losses}.`);
      }
    }

    // A recap for every week, with the right top and bottom scores.
    for (let week = 1; week <= LAST; week++) {
      const recap = weekRecap(season, week, []);
      const scores = played.filter(([, w]) => w === week).map(([team]) => results.get(`${team}:${week}`)!);
      if (!recap) { problem(`No recap for week ${week}.`); continue; }
      if (Math.abs(recap.high.points - Math.max(...scores)) > 0.005 || Math.abs(recap.low.points - Math.min(...scores)) > 0.005) {
        problem(`Week ${week}'s recap has a top score of ${recap.high.points} and a low of ${recap.low.points}, expected ${Math.max(...scores)} and ${Math.min(...scores)}.`);
      }
    }

    // Records.
    const r = leagueRecords([{ season: SEASON, matchups: season, starters }]);
    const best = [...playedKeys].map(k => ({ k, points: results.get(k)! })).sort((a, b) => b.points - a.points)[0];
    if (Math.abs(r.highWeeks[0].points - best.points) > 0.005) problem(`The top week on record is ${r.highWeeks[0].points}, expected ${best.points} (${best.k}).`);
    const games = [...matchups.filter(m => m.week <= WEEKS).map(m => [m.home_team, m.away_team, m.week]),
      ...bracket.games.map(g => [g.home, g.away, WEEKS + g.round])];
    const margin = Math.max(...games.map(([h, a, w]) => Math.abs(results.get(`${h}:${w}`)! - results.get(`${a}:${w}`)!)));
    if (Math.abs(r.margins[0].margin - margin) > 0.01) problem(`The biggest win on record is ${r.margins[0].margin}, expected ${margin.toFixed(2)}.`);
    const mostPf = Math.max(...[...expected.values()].map(e => e.pf));
    if (Math.abs(r.mostPoints[0].points_for - mostPf) > 0.01) problem(`The most points in a season on record is ${r.mostPoints[0].points_for}, expected ${mostPf.toFixed(2)}.`);
    const playerBest = [...playedKeys].flatMap(k => {
      const [team, week] = k.split(':').map(Number);
      return (Object.values(finalLineups.get(k)?.starters ?? {}).flat().filter(Boolean) as string[])
        .map(id => ({ id, team, week, points: pointsOf(statsFor(week, id, 'final'), players.get(id)!.position) }));
    }).sort((a, b) => b.points - a.points)[0];
    if (Math.abs(r.playerWeeks[0].points - playerBest.points) > 0.005) {
      problem(`The best starter week on record is ${r.playerWeeks[0].points}, expected ${playerBest.points} (${players.get(playerBest.id)?.name}, week ${playerBest.week}).`);
    }
    const top = (id: string) => players.get(id)?.name ?? id;
    extras.push(
      `**Power rankings after week ${WEEKS}:** ${ranked.slice(0, 3).map(x => `${NAMES[x.team_id - 1]} (${x.allPlay.wins}-${x.allPlay.losses} all-play, luck ${x.luck})`).join(', ')}.`, '',
      `**Records:** top week ${NAMES[r.highWeeks[0].team_id - 1]} ${r.highWeeks[0].points} (week ${r.highWeeks[0].week}); biggest win ${r.margins[0].margin} (week ${r.margins[0].week}); `
        + `most points ${NAMES[r.mostPoints[0].team_id - 1]} ${r.mostPoints[0].points_for}; best starter week ${top(r.playerWeeks[0].player_id)} ${r.playerWeeks[0].points} (week ${r.playerWeeks[0].week}); `
        + `longest winning streak ${r.winStreaks[0] ? `${NAMES[r.winStreaks[0].team_id - 1]} ${r.winStreaks[0].length}` : 'none'}.`,
    );
  }
  await save('end');

  // The new season (January) --------------------------------------------------------------------
  clock = et('2027-01-20', '12:00');
  await refuse(COMMISH, 'start_next_season (commissioner)', 'select public.start_next_season()', [], /Only a site admin/);
  const lastLineups = new Map((await q<{ team_id: number; starters: Starters }>('select team_id::int, starters from public.lineups where season = $1 and week = $2',
    [SEASON, LAST])).map(r => [r.team_id, r.starters]));
  const standingsText = async () => JSON.stringify(await t.as(manager(7), 'select team_id, wins, losses, ties, points_for, points_against from public.standings($1)', [SEASON]));
  const before = await standingsText();
  const onIr = spots.filter(x => x.status === 'ir').length;
  if (!await act('admin@example.com', 'start_next_season', 'select public.start_next_season()')) problem(`Starting 2027 was refused: ${[...count('start_next_season').refused.keys()]}`);
  {
    const [l] = await q<{ season: number; rules: Record<string, unknown> }>('select season, rules from public.leagues');
    if (l.season !== 2027) problem(`The league is in ${l.season} after the rollover.`);
    if (l.rules.trade_deadline !== '2027-11-18') problem(`The trade deadline is ${l.rules.trade_deadline} after the rollover.`);
    if (spots.some(x => x.status === 'ir')) problem('Players are still on IR after the rollover.');
    const teams = await q<{ id: number; faab_left: number }>('select id::int, faab_left from public.teams order by waiver_priority');
    if (teams.some(x => x.faab_left !== 100)) problem(`FAAB after the rollover: ${teams.map(x => x.faab_left)}.`);
    if (JSON.stringify(teams.map(x => x.id)) !== JSON.stringify(bracket.draftOrder)) problem(`The waiver order is ${teams.map(x => x.id)}, expected ${bracket.draftOrder}.`);
    const [draft] = await q<{ status: string; team_order: number[] }>('select status, team_order::int[] as team_order from public.drafts where season = 2027');
    if (draft?.status !== 'setup' || JSON.stringify(draft.team_order) !== JSON.stringify(bracket.draftOrder)) {
      problem(`The 2027 draft is ${draft?.status} with order ${draft?.team_order}, expected ${bracket.draftOrder}.`);
    }
    const firstRound = await q<{ t: number }>('select original_team::int as t from public.draft_picks where season = 2027 and round = 1 order by overall');
    if (JSON.stringify(firstRound.map(x => x.t)) !== JSON.stringify(bracket.draftOrder)) problem(`2027 first-round picks are numbered ${firstRound.map(x => x.t)}.`);
    const [{ n }] = await q<{ n: number }>('select count(*)::int as n from public.draft_picks where season = 2030');
    if (n !== 48) problem(`There are ${n} picks for 2030, expected 48.`);
    const results2026 = await t.as<{ team_id: number; wins: number; losses: number; ties: number; points_for: string; place: number; seed: number | null; team_name: string }>(
      manager(4), 'select team_id::int, wins, losses, ties, points_for::text, place, seed, team_name from public.season_results where season = $1 order by place', [SEASON]);
    if (JSON.stringify(results2026.map(r => r.team_id)) !== JSON.stringify(bracket.places)) problem(`Saved 2026 places are ${results2026.map(r => r.team_id)}.`);
    const { expected } = expectedRecords(WEEKS);
    for (const r of results2026) {
      const e = expected.get(r.team_id)!;
      if (r.wins !== e.wins || r.losses !== e.losses || Math.abs(Number(r.points_for) - e.pf) > 0.01 || r.team_name !== NAMES[r.team_id - 1]) {
        problem(`Saved 2026 result for ${NAMES[r.team_id - 1]}: ${JSON.stringify(r)}.`);
      }
    }
    // Week 1 lineups start from the last week of 2026, minus anyone no longer on the active roster.
    const [{ s: week1 }] = await t.as<{ s: TeamWeek[] }>(manager(3), 'select public.week_scores(2027, 1) as s');
    for (let team = 1; team <= 12; team++) {
      const got: Starters = {};
      for (const x of week1.find(y => y.team_id === team)?.starters ?? []) (got[x.slot] ??= []).push(x.player_id);
      const last = lastLineups.get(team) ?? {};
      const want = Object.fromEntries(SLOTS.filter(k => slots[k]).map(k => [k, (last[k] ?? []).map(id => (id && rosterOf(team).includes(id) ? id : null))]));
      if (JSON.stringify(SLOTS.map(k => got[k] ?? [])) !== JSON.stringify(SLOTS.map(k => want[k] ?? []))) problem(`${NAMES[team - 1]}'s 2027 week 1 lineup is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}.`);
    }
    // A new TE premium leaves 2026 as it was played.
    await act(COMMISH, 'update_league (new TE premium)', 'select public.update_league($1, $2, $3, $4)',
      ['Rehearsal League', JSON.stringify({ ...scoring, te_rec_bonus: 1 }), JSON.stringify(slots), JSON.stringify(l.rules)]);
    if (await standingsText() !== before) problem('Changing the scoring changed the 2026 standings.');
    const [{ p: after }] = await t.as<{ p: Playoffs }>(manager(3), 'select public.playoffs($1) as p', [SEASON]);
    if (JSON.stringify(after.places) !== JSON.stringify(playoffs.places)) problem('Changing the scoring changed the 2026 final places.');
    notes.push(`Rollover: ${onIr} players came off IR; the 2027 draft order is ${names(bracket.draftOrder)}.`);
  }
  await save('next');

  const roundGames = (week: number) => bracket.games.filter(g => g.round === week - WEEKS)
    .map(g => `${roundLabel(g.bracket, g.round)}: ${NAMES[g.home - 1]} ${results.get(`${g.home}:${week}`)?.toFixed(2)}–${results.get(`${g.away}:${week}`)?.toFixed(2)} ${NAMES[g.away - 1]}`);
  report(standings.map((r, i) => `${i + 1}. ${NAMES[r.team_id - 1]} ${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ''}, ${r.points_for} PF`), [
    `Seeds: ${names(bracket.seeds.winners)}. Consolation: ${names(bracket.seeds.consolation)}.`, '',
    ...[WEEKS + 1, WEEKS + 2, LAST].flatMap(w => [`**Week ${w}:** ${roundGames(w).join('; ')}.`, '']),
    `**Champion:** ${bracket.champion ? NAMES[bracket.champion - 1] : 'none'}. Final places: ${names(bracket.places)}.`, '',
    `**2027 draft order:** ${names(bracket.draftOrder)}.`,
  ]);

  async function save(name: string) {
    const dump = await t.db.dumpDataDir('gzip');
    writeFileSync(new URL(`${name}.tar.gz`, DIR), new Uint8Array(await dump.arrayBuffer()));
    writeFileSync(new URL(`${name}.json`, DIR), JSON.stringify({ at: new Date(clock).toISOString() }));
  }
  function report(table: string[], playoffLines: string[]) {
    const lines = ['# Season rehearsal', '', `Ran ${new Date(clock).toISOString().slice(0, 10)} (simulated). ${problems.length} problems.`, '',
      '## Problems', '', ...(problems.length ? problems.map(p => `- ${p}`) : ['None.']), '',
      '## Notes', '', ...notes.map(n => `- ${n}`), '',
      '## Regular season', '', ...table, '',
      '## Playoffs', '', ...playoffLines, '',
      '## Sunday Battle', '', ...battleLines.flatMap(l => [l, '']),
      '## Power rankings and records', '', ...extras, '',
      '## Actions', '', '| Action | Done | Refused |', '| --- | --- | --- |',
      ...[...actions].sort(([a], [b]) => a.localeCompare(b)).map(([label, e]) =>
        `| ${label} | ${e.ok} | ${[...e.refused].map(([m, n]) => `${n}× ${m}`).join('<br>') || '—'} |`),
      '', '## Weeks', '', ...weekly.flatMap(w => [w, '']),
    ];
    writeFileSync(new URL('report.md', DIR), lines.join('\n'));
    console.info(`Rehearsal report: dev/rehearsal-data/report.md (${problems.length} problems)`);
  }
  expect(problems).toEqual([]);
});
