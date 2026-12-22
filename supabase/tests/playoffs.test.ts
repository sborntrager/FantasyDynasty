import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Twelve teams, each starting one QB (team i's is qi) who scores 4 points per passing TD. By default team i
// throws i TDs a week, so higher-numbered teams score more. Two regular-season weeks, set so the final
// standings are 12, 10, 8 (2-0), 11, 9, 7, 6, 4, 2 (1-1), 5, 3, 1 (0-2). Weeks 3–5 are the playoffs.
const TEAMS = Array.from({ length: 12 }, (_, i) => i + 1);
const WEEK_1 = [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10], [11, 12]];
const WEEK_2 = [[1, 12], [2, 11], [3, 10], [4, 9], [5, 8], [6, 7]];

let t: Db;
const as = <T = Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
const runDue = async () => (await t.asService<{ r: { playoffs: number } }>('select public.run_due() as r'))[0].r.playoffs;

async function setRules(rules: Record<string, unknown>, slots?: Record<string, number>) {
  const [l] = await query<{ name: string; scoring: object; roster_slots: object; rules: object }>('select name, scoring, roster_slots, rules from public.leagues');
  await as('comm@x.com', 'select public.update_league($1, $2, $3, $4)',
    [l.name, JSON.stringify(l.scoring), JSON.stringify(slots ?? l.roster_slots), JSON.stringify({ ...l.rules, ...rules })]);
}

/** Team i's QB throws `tds[i] ?? i` TDs in the week, and the week's NFL game ends. */
async function play(week: number, tds: Record<number, number> = {}) {
  for (const team of TEAMS) {
    await query(`insert into public.player_stats (season, week, player_id, stats, source) values (2026, $1, $2, $3, 'nflverse')
      on conflict (season, week, player_id) do update set stats = excluded.stats`, [week, `q${team}`, JSON.stringify({ pass_td: tds[team] ?? team })]);
  }
  await query(`update public.nfl_games set kickoff = least(kickoff, now() - interval '1 hour'), status = 'final' where week = $1`, [week]);
}
const kickOff = (week: number) => query(`update public.nfl_games set kickoff = now() - interval '1 hour', status = 'in_progress' where week = $1`, [week]);

type Game = { bracket: string; round: number; slot: number; week: number; home: number | null; away: number | null; bye: boolean; winner: number | null };
const playoffs = async (season = 2026) =>
  (await as<{ p: { games: Game[]; champion: number | null; places?: number[]; seeds: Record<string, number[]> } }>('mgr@x.com',
    'select public.playoffs($1) as p', [season]))[0].p;
const games = async (week: number) => (await query<{ bracket: string; slot: number; home_team: number; away_team: number }>(
  `select bracket, slot, home_team::int, away_team::int from public.matchups where week = $1 and bracket is not null order by bracket desc, slot`, [week]))
  .map(g => `${g.bracket[0]}${g.slot}: ${g.home_team}v${g.away_team}`);
const standings = () => as<{ team_id: number; wins: number; losses: number; clinched: boolean; eliminated: boolean }>('mgr@x.com',
  'select team_id::int, wins, losses, clinched, eliminated from public.standings(2026)');

beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  await setRules({ regular_weeks: 2, playoff_teams: 6, consolation: true, trade_deadline: '2026-11-18' },
    { QB: 1, RB: 0, WR: 0, TE: 0, FLEX: 0, SUPERFLEX: 0, BN: 5, IR: 2, TAXI: 0 });
  for (const team of TEAMS) {
    await query(`insert into public.players (id, name, position, nfl_team, active) values ($1, $1, 'QB', 'KC', true)`, [`q${team}`]);
    await as('comm@x.com', 'select public.roster_add($1, $2)', [team, [`q${team}`]]);
  }
  await query(`insert into public.nfl_games (id, season, week, home, away, kickoff, status)
    select 'g' || w, 2026, w, 'KC', 'DEN', now() + (w - 2) * interval '7 days' - interval '1 day', 'scheduled' from generate_series(1, 5) w`);
  for (const team of TEAMS) await as('comm@x.com', 'select public.set_lineup($1, 2026, 1, $2)', [team, JSON.stringify({ QB: [`q${team}`] })]);
  for (const [week, pairs] of [[1, WEEK_1], [2, WEEK_2]] as const) {
    for (const [home, away] of pairs) await query('insert into public.matchups (league_id, season, week, home_team, away_team) values (1, 2026, $1, $2, $3)', [week, home, away]);
  }
});
afterEach(() => t?.db.close());

describe('playoff settings', () => {
  it('allows 2, 4, 6 or 8 teams, within the NFL season', async () => {
    await expect(setRules({ playoff_teams: 5 })).rejects.toThrow('Playoff teams must be 2, 4, 6 or 8');
    await expect(setRules({ regular_weeks: 16, playoff_teams: 6 })).rejects.toThrow('must fit in the NFL\'s 18 weeks');
    await expect(setRules({ consolation: 'yes' })).rejects.toThrow('consolation bracket must be on or off');
    await setRules({ regular_weeks: 16, playoff_teams: 4 });
  });

  it('marks teams eliminated once enough others are out of reach', async () => {
    await setRules({ regular_weeks: 3, playoff_teams: 2 });
    for (const [home, away] of [[1, 4], [2, 3], [5, 12], [6, 11], [7, 10], [8, 9]]) {
      await query('insert into public.matchups (league_id, season, week, home_team, away_team) values (1, 2026, 3, $1, $2)', [home, away]);
    }
    await play(1);
    await play(2);
    const rows = await standings();
    expect(rows.filter(r => r.eliminated).map(r => r.team_id).sort((a, b) => a - b)).toEqual([1, 3, 5]); // 0-2, three teams already 2-0
    expect(rows.some(r => r.clinched)).toBe(false);
  });
});

describe('the playoffs', () => {
  it('seeds from the standings, follows corrections until kickoff, and plays out both brackets', async () => {
    await play(1);
    expect(await runDue()).toBe(0); // the regular season isn't over
    await play(2);
    expect((await standings()).map(r => [r.team_id, r.clinched, r.eliminated])).toEqual([
      [12, true, false], [10, true, false], [8, true, false], [11, true, false], [9, true, false], [7, true, false],
      [6, false, true], [4, false, true], [2, false, true], [5, false, true], [3, false, true], [1, false, true]]);

    // Six teams: seeds 1 and 2 have a bye; the consolation bracket's top two do too.
    expect(await runDue()).toBe(4);
    expect((await playoffs()).seeds).toEqual({ winners: [12, 10, 8, 11, 9, 7], consolation: [6, 4, 2, 5, 3, 1] });
    expect(await games(3)).toEqual(['w2: 11v9', 'w4: 8v7', 'c2: 5v3', 'c4: 2v1']);

    // A stat correction before the playoffs start reseeds them: Team 6 now beat Team 7 in week 2.
    await play(2, { 6: 8 });
    await runDue();
    expect(await games(3)).toEqual(['w2: 6v11', 'w4: 8v9', 'c2: 5v3', 'c4: 7v1']);
    // So does a settings change: four teams, two rounds.
    await setRules({ playoff_teams: 4 });
    expect(await games(3)).toEqual(['w1: 12v6', 'w2: 10v8', 'c1: 11v2', 'c2: 9v4']);
    await setRules({ playoff_teams: 6 });
    await play(2);
    await runDue();
    expect(await games(3)).toEqual(['w2: 11v9', 'w4: 8v7', 'c2: 5v3', 'c4: 2v1']);

    // Once week 3 kicks off the seeds and games stay put, and the settings can't change.
    await kickOff(3);
    await play(2, { 6: 8 });
    expect(await runDue()).toBe(0);
    expect(await games(3)).toEqual(['w2: 11v9', 'w4: 8v7', 'c2: 5v3', 'c4: 2v1']);
    await expect(setRules({ playoff_teams: 4 })).rejects.toThrow('Week 3 has started');
    await play(2);

    // Upsets: Team 9 and Team 7 win in week 3. In week 4 Team 7 ties Team 10, and the better seed goes on.
    await play(3, { 9: 20, 7: 20 });
    expect(await runDue()).toBe(4);
    expect(await games(4)).toEqual(['w1: 12v9', 'w2: 10v7', 'c1: 6v5', 'c2: 4v2']);
    await play(4, { 9: 20, 7: 10 });
    expect(await runDue()).toBe(3);
    expect(await games(5)).toEqual(['w1: 9v10', 't1: 12v7', 'c1: 6v4']);
    expect((await playoffs()).champion).toBeNull();

    await play(5, { 9: 20, 7: 20 });
    const done = await playoffs();
    expect(done.champion).toBe(9);
    expect(done.places).toEqual([9, 10, 7, 12, 8, 11, 6, 4, 2, 5, 3, 1]);
    expect((await standings()).find(r => r.team_id === 9)).toMatchObject({ wins: 1, losses: 1 }); // playoff games don't count
    const final = (await as<{ bracket: string | null; round: number | null }>('mgr@x.com',
      'select bracket, round from public.season_matchups(2026) where week = 5 order by slot, bracket'));
    expect(final).toEqual([{ bracket: 'consolation', round: 3 }, { bracket: 'third', round: 3 }, { bracket: 'winners', round: 3 }]);
    await expect(as(null, 'select public.playoffs(2026)')).rejects.toThrow('permission denied');
  });
});

describe('a new season', () => {
  const finishSeason = async () => {
    for (const week of [1, 2]) await play(week);
    await runDue();
    await play(3, { 9: 20, 7: 20 });
    await runDue();
    await play(4, { 9: 20, 7: 10 });
    await runDue();
    await play(5, { 9: 20, 7: 20 });
  };

  it('needs a champion and a site admin', async () => {
    await expect(as('it@x.com', 'select public.start_next_season()')).rejects.toThrow('the championship hasn\'t been decided');
    await finishSeason();
    await expect(as('comm@x.com', 'select public.start_next_season()')).rejects.toThrow('Only a site admin');
    expect(await as('it@x.com', 'select public.start_next_season() as s')).toEqual([{ s: 2027 }]);
    // 2027 hasn't been played, and there are no 2027 NFL games yet.
    await expect(as('it@x.com', 'select public.start_next_season()')).rejects.toThrow('The 2027 NFL regular season isn\'t over yet');
  });

  it('keeps the season as played and resets the league for the next one', async () => {
    await query(`insert into public.players (id, name, position, nfl_team, active, injury_status) values ('hurt', 'hurt', 'RB', 'KC', true, 'IR')`);
    await as('comm@x.com', `select public.roster_add(1, array['hurt'], 'ir')`);
    await as('comm@x.com', 'select public.set_faab(2, 40)');
    await finishSeason();
    await as('it@x.com', 'select public.start_next_season()');

    const [league] = await query<{ season: number; deadline: string }>(`select season, rules ->> 'trade_deadline' as deadline from public.leagues`);
    expect(league).toEqual({ season: 2027, deadline: '2027-11-18' });
    expect(await query(`select status from public.roster_spots where player_id = 'hurt'`)).toEqual([{ status: 'active' }]);
    expect(await query(`select distinct faab_left from public.teams`)).toEqual([{ faab_left: 100 }]);

    // Missed the playoffs worst first, then the playoff teams by finish, the champion last.
    const order = [1, 3, 5, 2, 4, 6, 11, 8, 12, 7, 10, 9];
    expect((await query<{ id: number }>('select id::int from public.teams order by waiver_priority')).map(r => r.id)).toEqual(order);
    expect(await query(`select team_order::int[] as o, status from public.drafts where season = 2027`)).toEqual([{ o: order, status: 'setup' }]);
    expect((await query<{ t: number }>(`select original_team::int as t from public.draft_picks where season = 2027 and round = 1 order by overall`)).map(r => r.t))
      .toEqual(order);
    expect(await query(`select count(*)::int as n from public.draft_picks where season = 2030`)).toEqual([{ n: 48 }]);

    expect(await as('mgr@x.com', `select team_name, wins, losses, rank, seed, place from public.season_results where place <= 2 order by place`)).toEqual([
      { team_name: 'Team 9', wins: 1, losses: 1, rank: 5, seed: 5, place: 1 },
      { team_name: 'Team 10', wins: 2, losses: 0, rank: 2, seed: 2, place: 2 }]);

    // New lineups start from last season's; new scoring leaves 2026 as it was played.
    const starters = await as<{ r: { team_id: number; starters: { player_id: string }[] }[] }>('mgr@x.com', 'select public.week_scores(2027, 1) as r');
    expect(starters[0].r.find(s => s.team_id === 3)!.starters.map(s => s.player_id)).toEqual(['q3']);
    const [l] = await query<{ scoring: Record<string, number> }>('select scoring from public.leagues');
    await as('comm@x.com', 'select public.update_league($1, $2, (select roster_slots from public.leagues), (select rules from public.leagues))',
      ['Dynasty league', JSON.stringify({ ...l.scoring, pass_td: 6 })]);
    expect((await as<{ pf: string }>('mgr@x.com', 'select points_for::text as pf from public.standings(2026) where team_id = 12'))[0].pf).toBe('96.00');
    expect((await playoffs()).champion).toBe(9);
  });
});
