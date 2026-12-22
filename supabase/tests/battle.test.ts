import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Week 5 of 2026 has a Thursday game (NYG–DAL, Oct 8), two Sunday games (KC–DEN at 1 PM ET and BUF–MIA on
// Sunday night, Oct 11) and a Monday game (SF–SEA). Week 6 has only a Monday game. Each Sunday team has a QB,
// two RBs, two WRs and two TEs; last season's rushing TDs set what autopick goes by (MIA's highest).
// Teams 1, 3 and 5 are run by comm@x.com, mgr@x.com and m2@x.com.

// Faking Date.now moves the database's now() too: PGlite reads the time through it.
const realNow = Date.now;
let clock = 0;
Date.now = () => clock;
afterAll(() => { Date.now = realNow; });
/** A moment in Eastern daylight time (all of these games are in October). */
const et = (day: string, time: string) => Date.parse(`${day}T${time}:00-04:00`);
const DRAFT = et('2026-10-11', '12:00'); // 11 AM Central

const SUNDAY_TEAMS = ['KC', 'DEN', 'BUF', 'MIA'];
const SPOTS: [position: string, suffix: string][] = [['QB', 'qb'], ['RB', 'rb1'], ['RB', 'rb2'], ['WR', 'wr1'], ['WR', 'wr2'], ['TE', 'te1'], ['TE', 'te2']];
const GAMES: [id: string, week: number, home: string, away: string, kickoff: string][] = [
  ['thu', 5, 'NYG', 'DAL', '2026-10-08T20:15:00-04:00'], ['early', 5, 'KC', 'DEN', '2026-10-11T13:00:00-04:00'],
  ['night', 5, 'BUF', 'MIA', '2026-10-11T20:20:00-04:00'], ['mon', 5, 'SF', 'SEA', '2026-10-12T20:15:00-04:00'],
  ['mon6', 6, 'SF', 'SEA', '2026-10-19T20:15:00-04:00'],
];
const TEAM_OF: Record<string, number> = { 'comm@x.com': 1, 'mgr@x.com': 3, 'm2@x.com': 5 };
const USER_OF = Object.fromEntries(Object.entries(TEAM_OF).map(([u, team]) => [team, u]));

type Pick = { overall: number; round: number; team_id: number; player_id: string | null; slot: string | null; auto: boolean; points: number | null };
type Battle = {
  id: number | null; status: string | null; reason: string | null; draft_at: string; deadline: string | null; on_clock: number | null;
  teams: { team_id: number; auto: boolean; here: boolean; points: number; place: number | null }[]; picks: Pick[]; queue: string[];
  board: { team_id: number; battles: number; wins: number; points: number; best: number }[];
};

let t: Db;
let tdPoints: number;
const as = <T = Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
async function call(user: string | null, fn: string, args: Record<string, unknown> = {}) {
  const keys = Object.keys(args);
  const rows = await as<{ r: unknown }>(user, `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map(k => args[k]));
  return rows[0].r;
}
async function setRules(rules: Record<string, unknown>) {
  const [l] = await query<{ name: string; scoring: object; roster_slots: object; rules: object }>('select name, scoring, roster_slots, rules from public.leagues');
  await as('comm@x.com', 'select public.update_league($1, $2, $3, $4)',
    [l.name, JSON.stringify(l.scoring), JSON.stringify(l.roster_slots), JSON.stringify({ ...l.rules, ...rules })]);
}
const battle = async (week = 5, user = 'mgr@x.com') => (await call(user, 'sunday_battle', { target_season: 2026, target_week: week })) as Battle;
const join = (user: string, week = 5) => call(user, 'join_battle', { target_week: week });
const runBattles = () => t.asService('select public.run_battles()');
/** Open draft rooms keep checking in, so their teams count as here. */
const poll = (teams: number[]) => query(`update public.battle_teams set seen_at = now() where team_id = any($1)`, [teams]);
/** Draft time arrives, with `present` users' draft rooms open. */
async function startDraft(present: string[] = [], at = DRAFT) {
  clock = at - 5000;
  const id = (await battle()).id;
  for (const user of present) await call(user, 'check_battle', { battle: id });
  clock = at;
  await runBattles();
}
const onClock = async () => {
  const b = await battle();
  return b.picks.find(p => p.overall === b.on_clock);
};
/** Available players by value, best first, who fit `team`'s open slots. */
async function bestFor(team: number) {
  const b = await battle();
  const filled = b.picks.filter(p => p.team_id === team && p.slot).map(p => p.slot);
  const taken = new Set(b.picks.map(p => p.player_id));
  const pool = await query<{ player_id: string; position: string }>(`select c.player_id, p.position from public.battle_pool c
    join public.players p on p.id = c.player_id where c.battle_id = $1 order by c.value desc, p.name`, [b.id]);
  return pool.filter(p => !taken.has(p.player_id)
    && (!filled.includes(p.position) || (['RB', 'WR', 'TE'].includes(p.position) && !filled.includes('FLEX'))))[0].player_id;
}
const availableQb = async () => (await query<{ id: string }>(`select p.id from public.players p join public.battle_pool c on c.player_id = p.id
  where p.position = 'QB' and p.id not in (select player_id from public.battle_picks where player_id is not null) order by p.id limit 1`))[0]?.id;
const slotsOf = (b: Battle, team: number) => b.picks.filter(p => p.team_id === team).map(p => p.slot).sort();
const setGame = (id: string, status: string) => query(`update public.nfl_games set status = $2 where id = $1`, [id, status]);

beforeEach(async () => {
  clock = et('2026-10-05', '12:00');
  t = await createDb();
  await t.setupLeague();
  await t.invite('comm@x.com', 'm2@x.com');
  await t.signUp('m2@x.com');
  for (const [email, team] of Object.entries(TEAM_OF)) await as('comm@x.com', 'select public.set_team_manager($1, $2)', [team, t.ids[email]]);
  for (const [id, week, home, away, kickoff] of GAMES) {
    await query(`insert into public.nfl_games (id, season, week, home, away, kickoff, status) values ($1, 2026, $2, $3, $4, $5, 'scheduled')`,
      [id, week, home, away, kickoff]);
  }
  for (const [i, team] of SUNDAY_TEAMS.entries()) {
    for (const [j, [position, suffix]] of SPOTS.entries()) {
      const id = `${team.toLowerCase()}-${suffix}`;
      await query(`insert into public.players (id, name, position, nfl_team, active) values ($1, $2, $3, $4, true)`, [id, `${team} ${suffix.toUpperCase()}`, position, team]);
      await query(`insert into public.player_stats (season, week, player_id, stats, source) values (2025, 1, $1, $2, 'nflverse')`,
        [id, JSON.stringify({ rush_td: 1 + i * SPOTS.length + j })]);
    }
  }
  for (const [id, team, position] of [['nyg-qb', 'NYG', 'QB'], ['dal-wr', 'DAL', 'WR'], ['sf-qb', 'SF', 'QB'], ['sea-te', 'SEA', 'TE']]) {
    await query(`insert into public.players (id, name, position, nfl_team, active) values ($1, $1, $2, $3, true)`, [id, position, team]);
  }
  tdPoints = Number((await query<{ v: string }>(`select scoring ->> 'rush_td' as v from public.leagues`))[0].v);
});
afterEach(() => t?.db.close());

describe('settings and sign-up', () => {
  it('drafts at 11 AM Central on the Sunday, and checks the settings', async () => {
    const weeks = await as<{ week: number; sunday: string; draft_at: string; status: string | null }>('mgr@x.com',
      'select week, sunday::text, draft_at, status from public.battle_weeks(2026)');
    expect(weeks).toHaveLength(1); // week 6 has no Sunday games
    expect(weeks[0]).toMatchObject({ week: 5, sunday: '2026-10-11', status: null });
    expect(new Date(weeks[0].draft_at).getTime()).toBe(DRAFT);

    await expect(setRules({ battle_time: '25:00' })).rejects.toThrow('draft time must be a time like 11:00');
    await expect(setRules({ battle_clock: 10 })).rejects.toThrow('pick clock (seconds) must be a whole number from 15 to 300');
    await expect(setRules({ battle: 'yes' })).rejects.toThrow('Sunday Battle must be on or off');

    await join('mgr@x.com');
    await setRules({ battle_time: '09:30', battle_clock: 45 });
    const [moved] = await query<{ draft_at: string; clock_seconds: number }>('select draft_at, clock_seconds from public.battles');
    expect(new Date(moved.draft_at).getTime()).toBe(et('2026-10-11', '10:30'));
    expect(moved.clock_seconds).toBe(45);

    await setRules({ battle: false });
    expect(await battle()).toMatchObject({ status: 'canceled', reason: 'The Sunday Battle was turned off.' });
    await expect(join('m2@x.com')).rejects.toThrow('The Sunday Battle is turned off');
    await setRules({ battle: true });
    await join('m2@x.com');
    expect((await battle()).status).toBe('open');
  });

  it('lets teams join and leave until the draft, and cancels a battle with one team', async () => {
    await expect(join('mgr@x.com', 6)).rejects.toThrow('Week 6 has no Sunday games');
    await expect(join('it@x.com')).rejects.toThrow('You don\'t manage a team');
    await join('mgr@x.com');
    await join('mgr@x.com'); // already in
    await join('m2@x.com');
    await call('m2@x.com', 'leave_battle', { target_week: 5 });
    expect((await battle()).teams.map(x => x.team_id)).toEqual([3]);
    await startDraft();
    expect(await battle()).toMatchObject({ status: 'canceled', reason: 'Fewer than two teams signed up.' });
    await expect(join('m2@x.com')).rejects.toThrow('Sign-up for the week 5 battle has closed');
  });
});

describe('the draft', () => {
  it('drafts in a snake order, picking for teams that aren\'t there or whose clock runs out', async () => {
    for (const user of Object.keys(TEAM_OF)) await join(user);
    const id = (await battle()).id;
    await call('mgr@x.com', 'set_battle_queue', { battle: id, player_ids: ['kc-te2', 'den-rb1'] });
    await expect(call('it@x.com', 'set_battle_queue', { battle: id, player_ids: [] })).rejects.toThrow('You don\'t manage a team');
    await startDraft(['mgr@x.com', 'm2@x.com']); // nobody from team 1 has the draft room open

    const start = await battle();
    expect(start.status).toBe('drafting');
    const order = start.teams.map(x => x.team_id);
    expect([...order].sort()).toEqual([1, 3, 5]);
    expect(start.picks.map(p => p.team_id)).toEqual([...order, ...[...order].reverse(), ...order, ...[...order].reverse(), ...order]);
    expect(start.teams.map(x => [x.team_id, x.here]).sort()).toEqual([[1, false], [3, true], [5, true]]);

    const turns: Record<number, number> = { 3: 0, 5: 0 };
    for (let pick = await onClock(); pick; pick = await onClock()) {
      expect(pick.team_id).not.toBe(1); // team 1 is always picked for right away
      const user = USER_OF[pick.team_id];
      turns[pick.team_id] += 1;
      if (pick.team_id === 3 && turns[3] === 1) {
        await expect(call('m2@x.com', 'battle_pick', { battle: id, player: await bestFor(3) })).rejects.toThrow('It\'s not your pick');
        await expect(call(user, 'battle_pick', { battle: id, player: 'nyg-qb' })).rejects.toThrow('nyg-qb doesn\'t have a Sunday game this week');
        await expect(call(user, 'battle_pick', { battle: id, player: 'sf-qb' })).rejects.toThrow('sf-qb doesn\'t have a Sunday game this week');
        const taken = (await battle()).picks.find(p => p.player_id);
        if (taken) await expect(call(user, 'battle_pick', { battle: id, player: taken.player_id })).rejects.toThrow('is already taken');
        await call(user, 'battle_pick', { battle: id, player: await availableQb() });
      } else if (pick.team_id === 3 && turns[3] === 2) {
        const qb = await availableQb();
        if (qb) await expect(call(user, 'battle_pick', { battle: id, player: qb })).rejects.toThrow('Your lineup has no open spot for a QB');
        await call(user, 'set_battle_auto', { battle: id, turn_on: true }); // from here on team 3 is picked for, its list first
        expect((await battle()).picks.filter(p => p.team_id === 3 && p.auto)[0].player_id).toBe('kc-te2');
      } else if (pick.team_id === 5 && turns[5] === 2) {
        clock += 61_000; // the clock runs out while both rooms stay open
        await poll([3, 5]);
        await runBattles();
        const made = (await battle()).picks.find(p => p.overall === pick.overall)!;
        expect(made).toMatchObject({ auto: true, team_id: 5 });
        expect(made.player_id).not.toBeNull();
      } else {
        await call(user, 'battle_pick', { battle: id, player: await bestFor(pick.team_id) });
      }
    }

    const done = await battle();
    expect(done.status).toBe('playing');
    for (const team of [1, 3, 5]) expect(slotsOf(done, team)).toEqual(['FLEX', 'QB', 'RB', 'TE', 'WR']);
    expect(done.picks.filter(p => p.team_id === 1).every(p => p.auto)).toBe(true);
    expect(new Set(done.picks.map(p => p.player_id)).size).toBe(15);
    expect(done.picks.find(p => p.team_id === 1)!.player_id).toMatch(/^mia-/); // the best player left
    expect(done.queue).toEqual(['kc-te2', 'den-rb1']);
  });

  it('skips started games and players listed out, and leaves a pick empty when nobody fits', async () => {
    await setRules({ battle_time: '12:30' }); // after the 1 PM Eastern kickoff
    await join('mgr@x.com');
    await join('m2@x.com');
    await query(`update public.players set injury_status = 'Out' where id = 'buf-qb'`);
    await setGame('early', 'in_progress');
    await startDraft(['mgr@x.com'], et('2026-10-11', '13:30'));
    expect((await onClock())?.team_id).toBe(3); // team 5 is picked for until team 3, which is here, is on the clock
    const id = (await battle()).id;
    await expect(call('mgr@x.com', 'battle_pick', { battle: id, player: 'kc-qb' })).rejects.toThrow('KC QB\'s game has started');
    await call('mgr@x.com', 'set_battle_auto', { battle: id, turn_on: true });

    const done = await battle();
    expect(done.status).toBe('playing');
    const players = done.picks.map(p => p.player_id);
    expect(players.filter(p => p && !/^(buf|mia)-/.test(p))).toEqual([]);
    expect(players).not.toContain('buf-qb');
    expect(players).toContain('mia-qb');
    // MIA's is the only QB left to draft, so the other team's QB pick is empty.
    expect(done.picks.filter(p => p.player_id === null)).toHaveLength(1);
  });
});

describe('scoring', () => {
  async function draftAll() {
    for (const user of Object.keys(TEAM_OF)) await join(user);
    await startDraft();
    return battle();
  }
  const score = (player: string, tds: number) => query(`insert into public.player_stats (season, week, player_id, stats, source)
    values (2026, 5, $1, $2, 'espn') on conflict (season, week, player_id) do update set stats = excluded.stats`, [player, JSON.stringify({ rush_td: tds })]);

  it('counts only Sunday games and keeps the scores once the Sunday night game is final', async () => {
    const drafted = await draftAll();
    expect(drafted.status).toBe('playing');
    const players = drafted.picks.map(p => p.player_id!);
    for (const [i, player] of players.entries()) await score(player, i % 3);
    await score('sf-qb', 9); // Monday's game counts for nobody
    clock = et('2026-10-11', '21:00');
    await setGame('thu', 'final');
    await setGame('early', 'final');
    await setGame('night', 'in_progress');
    await runBattles();

    const live = await battle();
    expect(live.status).toBe('playing');
    const expected = (team: number) => drafted.picks.reduce((sum, p, i) => sum + (p.team_id === team ? (i % 3) * tdPoints : 0), 0);
    for (const x of live.teams) expect(Number(x.points)).toBe(expected(x.team_id));

    clock = et('2026-10-11', '23:45');
    await setGame('night', 'final');
    await runBattles();
    const final = await battle();
    expect(final.status).toBe('final');
    const best = Math.max(...[1, 3, 5].map(expected));
    for (const x of final.teams) {
      expect(Number(x.points)).toBe(expected(x.team_id));
      expect(x.place === 1).toBe(expected(x.team_id) === best);
    }
    const [log] = await query<{ details: { week: number; teams: string[]; points: number } }>(`select details from public.audit_log where action = 'battle won'`);
    expect(log.details).toMatchObject({ week: 5, points: best });

    // A stat correction after the Sunday night game doesn't change the battle.
    clock = et('2026-10-13', '09:00');
    for (const player of players) await score(player, 5);
    await setGame('mon', 'final');
    await runBattles();
    const after = await battle();
    expect(after.teams.map(x => Number(x.points))).toEqual(final.teams.map(x => Number(x.points)));
    expect(after.picks.map(p => Number(p.points))).toEqual(final.picks.map(p => Number(p.points)));
    const winner = final.teams.find(x => x.place === 1)!.team_id;
    expect(after.board.find(r => r.team_id === winner)).toMatchObject({ battles: 1, wins: 1 });
    expect(after.board).toHaveLength(3);
  });

  it('shares the win on a tie', async () => {
    await draftAll();
    clock = et('2026-10-11', '23:45');
    for (const id of ['thu', 'early', 'night']) await setGame(id, 'final');
    await runBattles();
    const final = await battle();
    expect(final.status).toBe('final');
    expect(final.teams.map(x => x.place)).toEqual([1, 1, 1]); // nobody scored
    expect(final.board.every(r => r.wins === 1)).toBe(true);
  });
});

describe('access', () => {
  it('keeps the battle to league members', async () => {
    await join('mgr@x.com');
    const id = (await battle()).id;
    await expect(call(null, 'sunday_battle', { target_season: 2026, target_week: 5 })).rejects.toThrow('permission denied');
    await expect(call(null, 'battle_weeks', { target_season: 2026 })).rejects.toThrow('permission denied');
    await expect(call(null, 'check_battle', { battle: id })).rejects.toThrow('permission denied');
    await expect(as(null, 'select * from public.battles')).rejects.toThrow('permission denied');
    await expect(call('mgr@x.com', 'run_battles')).rejects.toThrow('permission denied');
    await expect(call('m2@x.com', 'set_battle_auto', { battle: id, turn_on: true })).rejects.toThrow('isn\'t in this battle');
  });
});
