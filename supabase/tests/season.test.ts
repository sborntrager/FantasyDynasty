import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Team 3 is run by mgr@x.com (a plain manager). Its players: KC players' week 1 game has kicked off,
// BUF players' hasn't. Week 2 hasn't started.
const MANAGERS = ['comm@x.com', 'co@x.com', 'mgr@x.com', 'it@x.com'];
const PLAYERS: [id: string, position: string, team: string][] = [
  ['q1', 'QB', 'KC'], ['r1', 'RB', 'KC'], ['r2', 'RB', 'BUF'], ['r3', 'RB', 'BUF'], ['w1', 'WR', 'KC'], ['w2', 'WR', 'BUF'],
  ['w3', 'WR', 'BUF'], ['w4', 'WR', 'BUF'], ['t1', 'TE', 'BUF'],
];

let t: Db;
beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  await t.invite('it@x.com', 'it@x.com', 'manager');
  for (const [i, email] of MANAGERS.entries()) await t.as('comm@x.com', 'select public.set_team_manager($1, $2)', [i + 1, t.ids[email]]);
  for (const [id, position, team] of PLAYERS) {
    await t.db.query(`insert into public.players (id, name, position, nfl_team, espn_id, gsis_id, active) values ($1, $1, $2, $3, 'e' || $1, 'g' || $1, true)`,
      [id, position, team]);
  }
  await t.db.exec(`insert into public.nfl_games (id, season, week, home, away, kickoff, status) values
    ('g1', 2026, 1, 'KC', 'DEN', now() - interval '1 hour', 'in_progress'),
    ('g2', 2026, 1, 'BUF', 'MIA', now() + interval '3 hours', 'scheduled'),
    ('g3', 2026, 2, 'KC', 'BUF', now() + interval '7 days', 'scheduled')`);
  await t.as('comm@x.com', `select public.roster_add(3, $1)`, [PLAYERS.map(([id]) => id)]);
});
afterEach(() => t?.db.close());

const as = <T = Record<string, unknown>>(user: string, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
const LINEUP = { QB: ['q1'], RB: ['r1', 'r2'], WR: ['w1', 'w2', 'w3'], TE: ['t1'], FLEX: ['w4'] };
const setLineup = (user: string, lineup: object, week = 1, team = 3) =>
  as(user, 'select public.set_lineup($1, 2026, $2, $3)', [team, week, JSON.stringify(lineup)]);
const scores = async (week: number) =>
  (await as<{ r: { team_id: number; points: number; starters: { slot: string; player_id: string | null; points: number | null }[] }[] }>(
    'mgr@x.com', 'select public.week_scores(2026, $1) as r', [week]))[0].r;
const team3 = async (week: number) => (await scores(week)).find(x => x.team_id === 3)!;
const starters = async (week: number) => (await team3(week)).starters.map(s => s.player_id);
const sync = (rows: object[], src = 'espn') => t.asService<{ n: number }>('select public.sync_stats($1, $2) as n', [JSON.stringify(rows), src]).then(r => r[0].n);

describe('scoring', () => {
  it('turns stat lines into points with the league scoring, TE premium included', async () => {
    const points = async (stats: object | null, position: string, scoring = '(select scoring from public.leagues)') =>
      (await query<{ p: string | null }>(`select private.points($1, ${scoring}, $2)::text as p`, [stats && JSON.stringify(stats), position]))[0].p;
    expect(await points({ pass_yd: 300, pass_td: 2, pass_int: 1, pass_2pt: 1 }, 'QB')).toBe('21.00');
    expect(await points({ rec: 5, rec_yd: 50, fum_lost: 1 }, 'WR')).toBe('8.00');
    expect(await points({ rec: 5, rec_yd: 50 }, 'TE', `(select scoring || '{"te_rec_bonus": 0.5}' from public.leagues)`)).toBe('12.50');
    expect(await points(null, 'QB')).toBeNull();
  });

  it('keeps nflverse lines over live ESPN ones, and lets only the service role sync', async () => {
    expect(await sync([{ season: 2026, week: 1, espn_id: 'eq1', stats: { pass_yd: 100 } }, { season: 2026, week: 1, espn_id: 'nobody', stats: {} }])).toBe(1);
    expect(await sync([{ season: 2026, week: 1, gsis_id: 'gq1', stats: { pass_yd: 250 } }], 'nflverse')).toBe(1);
    expect(await sync([{ season: 2026, week: 1, espn_id: 'eq1', stats: { pass_yd: 260 } }])).toBe(0);
    expect(await query(`select stats, source from public.player_stats`)).toEqual([{ stats: { pass_yd: 250 }, source: 'nflverse' }]);
    await expect(as('it@x.com', `select public.sync_stats('[]', 'espn')`)).rejects.toThrow('permission denied');
  });
});

describe('lineups', () => {
  it('locks players once their game kicks off, except for commissioners', async () => {
    await expect(setLineup('mgr@x.com', LINEUP)).rejects.toThrow('q1 is locked');
    await setLineup('comm@x.com', LINEUP);
    expect(await starters(1)).toEqual(['w4', 'q1', 'r1', 'r2', 't1', 'w1', 'w2', 'w3']); // slots in alphabetical order: FLEX, QB, RB, TE, WR
    await setLineup('mgr@x.com', { ...LINEUP, FLEX: ['r3'] }); // BUF hasn't kicked off
    await expect(setLineup('mgr@x.com', { ...LINEUP, QB: [null] })).rejects.toThrow('q1 is locked');
    await expect(setLineup('mgr@x.com', { ...LINEUP, FLEX: ['w4'], WR: ['w1', 'w2', 'r3'] })).rejects.toThrow('r3 can\'t start at WR');
    await expect(setLineup('mgr@x.com', { ...LINEUP, FLEX: ['w2'] })).rejects.toThrow('w2 is in the lineup twice');
    await expect(setLineup('mgr@x.com', { QB: ['q1'] })).rejects.toThrow('must fill exactly these slots');
    await expect(setLineup('co@x.com', LINEUP)).resolves.toBeDefined(); // a co-commissioner can set any team, locks or not
    await expect(setLineup('it@x.com', LINEUP)).resolves.toBeDefined();
    await expect(setLineup('mgr@x.com', LINEUP, 1, 4)).rejects.toThrow('Only this team\'s manager');
  });

  it('carries the lineup into later weeks and takes out players who leave the active roster', async () => {
    await setLineup('comm@x.com', LINEUP);
    expect(await starters(2)).toEqual(await starters(1));
    await as('mgr@x.com', `select public.drop_player('w2')`);
    await as('comm@x.com', `select public.roster_update('w3', 3, 'ir')`);
    await as('comm@x.com', `select public.roster_drop(array['q1'])`); // q1 has played: week 1 keeps him
    expect(await starters(1)).toEqual(['w4', 'q1', 'r1', 'r2', 't1', 'w1', null, null]);
    expect(await starters(2)).toEqual(['w4', null, 'r1', 'r2', 't1', 'w1', null, null]);
    await expect(setLineup('mgr@x.com', { ...LINEUP, QB: [null], WR: ['w1', 'w3', null] }, 2)).rejects.toThrow('w3 isn\'t on Team 3\'s active roster');
  });

  it('sends a manager over the active limit to fix the roster first', async () => {
    await query(`update public.leagues set roster_slots = roster_slots || '{"BN": 0}'`); // 8 active allowed; Team 3 has 9
    await expect(setLineup('mgr@x.com', LINEUP, 2)).rejects.toThrow('Team 3 has 9 active players; the limit is 8. Drop players');
    await setLineup('comm@x.com', LINEUP, 2);
    await as('mgr@x.com', `select public.drop_player('r3')`);
    await setLineup('mgr@x.com', LINEUP, 2);
  });

  it('saves every lineup when the week starts', async () => {
    await setLineup('comm@x.com', LINEUP);
    expect(await t.asService('select public.run_due() as r')).toEqual([{ r: { claims: 0, trades: 0, picks: 0, lineups: 11, playoffs: 0 } }]);
    expect((await query<{ n: number }>(`select count(*)::int as n from public.lineups where week = 1`))[0].n).toBe(12);
  });
});

describe('schedule, scores and standings', () => {
  it('makes a round robin: every team plays every other once in the first 11 weeks', async () => {
    await expect(as('mgr@x.com', 'select public.generate_schedule(2026)')).rejects.toThrow('Only the commissioner');
    expect(await as('comm@x.com', 'select public.generate_schedule(2026) as n')).toEqual([{ n: 14 }]);
    const games = await query<{ week: number; home_team: number; away_team: number }>(`select week, home_team::int, away_team::int from public.matchups`);
    expect(games.length).toBe(14 * 6);
    for (let week = 1; week <= 14; week++) {
      const teams = games.filter(g => g.week === week).flatMap(g => [g.home_team, g.away_team]);
      expect(new Set(teams).size).toBe(12);
    }
    const pairs = new Set(games.filter(g => g.week <= 11).map(g => [g.home_team, g.away_team].sort((a, b) => a - b).join('-')));
    expect(pairs.size).toBe(66);
    // Week 1 has kicked off: making the schedule again changes only weeks 2–14.
    const week1 = await query(`select home_team, away_team from public.matchups where week = 1 order by home_team`);
    expect(await as('comm@x.com', 'select public.generate_schedule(2026) as n')).toEqual([{ n: 13 }]);
    expect(await query(`select home_team, away_team from public.matchups where week = 1 order by home_team`)).toEqual(week1);
  });

  it('adds up starters\' points and counts only finished weeks in the standings', async () => {
    await setLineup('comm@x.com', LINEUP);
    await as('comm@x.com', 'select public.generate_schedule(2026)');
    await sync([
      { season: 2026, week: 1, espn_id: 'eq1', stats: { pass_yd: 300, pass_td: 2 } }, // 20
      { season: 2026, week: 1, espn_id: 'er3', stats: { rush_yd: 100, rush_td: 1 } }, // 16, on the bench
      { season: 2026, week: 1, espn_id: 'et1', stats: { rec: 4, rec_yd: 40 } },       // 8
    ]);
    const mine = await team3(1);
    expect(Number(mine.points)).toBe(28);
    expect(mine.starters.find(s => s.player_id === 'q1')?.points).toBe(20);
    expect(mine.starters.find(s => s.player_id === 'w1')?.points).toBeNull();

    const standings = () => as<{ team_id: number; wins: number; losses: number; points_for: string }>('mgr@x.com',
      'select team_id::int, wins, losses, points_for::text from public.standings(2026)');
    expect((await standings()).every(s => s.wins === 0 && s.losses === 0)).toBe(true); // week 1 isn't final
    await query(`update public.nfl_games set status = 'final' where week = 1`);
    expect((await standings())[0]).toEqual({ team_id: 3, wins: 1, losses: 0, points_for: '28.00' });
    await expect(as(null as unknown as string, 'select public.standings(2026)')).rejects.toThrow('permission denied');
    const [week1] = await as<{ home_points: string; away_points: string; final: boolean }>('mgr@x.com',
      `select home_points::text, away_points::text, final from public.season_matchups(2026) where week = 1 and 3 in (home_team, away_team)`);
    expect([week1.home_points, week1.away_points].sort()).toEqual(['0', '28.00']);
    expect(week1.final).toBe(true);
    expect(await as('mgr@x.com', `select player_id, games, average::text from public.season_averages(2026) order by player_id`)).toEqual([
      { player_id: 'q1', games: 1, average: '20.00' }, { player_id: 'r3', games: 1, average: '16.00' }, { player_id: 't1', games: 1, average: '8.00' }]);
  });
});
