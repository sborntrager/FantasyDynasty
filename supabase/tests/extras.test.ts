import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Teams 1–5 each start one QB (team i's is qi). Week 1 is final with games 1v2 and 3v4 (team 5 has none);
// week 2 hasn't been played.
let t: Db;
const as = <T = Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
const starters = () => as<{ week: number; team_id: number; player_id: string; slot: string; points: string }>('mgr@x.com',
  'select week, team_id::int, player_id, slot, points::text from public.season_starters(2026)');

beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  const [l] = await query<{ name: string; scoring: object; rules: object }>('select name, scoring, rules from public.leagues');
  await as('comm@x.com', 'select public.update_league($1, $2, $3, $4)', [l.name, JSON.stringify(l.scoring),
    JSON.stringify({ QB: 1, RB: 0, WR: 0, TE: 0, FLEX: 0, SUPERFLEX: 0, BN: 5, IR: 0, TAXI: 0 }), JSON.stringify(l.rules)]);
  await query(`insert into public.nfl_games (id, season, week, home, away, kickoff, status)
    select 'g' || w, 2026, w, 'KC', 'DEN', now() + w * interval '1 day', 'scheduled' from generate_series(1, 2) w`);
  for (const team of [1, 2, 3, 4, 5]) {
    await query(`insert into public.players (id, name, position, nfl_team, active) values ($1, $1, 'QB', 'KC', true)`, [`q${team}`]);
    await as('comm@x.com', 'select public.roster_add($1, $2)', [team, [`q${team}`]]);
    await as('comm@x.com', 'select public.set_lineup($1, 2026, 1, $2)', [team, JSON.stringify({ QB: [`q${team}`] })]);
    for (const week of [1, 2]) {
      await query(`insert into public.player_stats (season, week, player_id, stats, source) values (2026, $1, $2, $3, 'nflverse')`,
        [week, `q${team}`, JSON.stringify({ pass_td: team })]);
    }
  }
  for (const [week, home, away] of [[1, 1, 2], [1, 3, 4], [2, 1, 3], [2, 2, 4]]) {
    await query('insert into public.matchups (league_id, season, week, home_team, away_team) values (1, 2026, $1, $2, $3)', [week, home, away]);
  }
  await query(`update public.nfl_games set kickoff = now() - interval '1 hour', status = 'final' where week = 1`);
});
afterEach(() => t?.db.close());

describe('season starters', () => {
  it('lists starters with points for finished weeks and teams that played', async () => {
    expect(await starters()).toEqual([1, 2, 3, 4].map(team => ({ week: 1, team_id: team, player_id: `q${team}`, slot: 'QB', points: (4 * team).toFixed(2) })));
  });

  it('uses the scoring the season was played under', async () => {
    const [l] = await query<{ scoring: Record<string, number>; roster_slots: object; rules: object }>('select scoring, roster_slots, rules from public.leagues');
    await query(`insert into public.seasons (league_id, season, scoring, roster_slots, rules, finished_at) values (1, 2026, $1, $2, $3, now())`,
      [JSON.stringify({ ...l.scoring, pass_td: 6 }), JSON.stringify(l.roster_slots), JSON.stringify(l.rules)]);
    expect((await starters()).map(r => r.points)).toEqual(['6.00', '12.00', '18.00', '24.00']);
  });

  it('is for league members only', async () => {
    await expect(as(null, 'select * from public.season_starters(2026)')).rejects.toThrow('permission denied');
  });
});
