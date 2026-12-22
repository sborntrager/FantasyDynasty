import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Teams 1–4 are run by comm@x.com, co@x.com (co-commissioner), mgr@x.com and it@x.com (site admin); team 5 by
// m2@x.com. Only mgr@x.com and m2@x.com are plain managers. One round per draft: 12 picks.
const MANAGERS = ['comm@x.com', 'co@x.com', 'mgr@x.com', 'it@x.com', 'm2@x.com'];
const ORDER = Array.from({ length: 12 }, (_, i) => i + 1);

let t: Db;
beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  await t.invite('it@x.com', 'it@x.com', 'manager');
  await t.invite('comm@x.com', 'm2@x.com');
  await t.signUp('m2@x.com');
  for (const [i, email] of MANAGERS.entries()) await t.as('comm@x.com', 'select public.set_team_manager($1, $2)', [i + 1, t.ids[email]]);
  await t.db.query(`insert into public.players (id, name, position, active, years_exp)
    select 'r' || n, 'Rookie ' || n, (array['QB', 'RB', 'WR', 'TE'])[1 + n % 4], true, 0 from generate_series(1, 30) n`);
  await setRules({ draft_rounds: 1 });
});
afterEach(() => t?.db.close());

const as = <T = Record<string, unknown>>(user: string, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
async function call(user: string, fn: string, args: Record<string, unknown> = {}) {
  const keys = Object.keys(args);
  const rows = await as<{ r: unknown }>(user, `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map(k => args[k]));
  return rows[0].r;
}
async function setRules(rules: Record<string, unknown>) {
  const [l] = await query<{ name: string; scoring: object; roster_slots: object; rules: object }>('select name, scoring, roster_slots, rules from public.leagues');
  await as('comm@x.com', 'select public.update_league($1, $2, $3, $4)',
    [l.name, JSON.stringify(l.scoring), JSON.stringify(l.roster_slots), JSON.stringify({ ...l.rules, ...rules })]);
}
const setup = (order = ORDER, snake = false, clock = 60, user = 'comm@x.com') =>
  call(user, 'setup_draft', { draft_season: 2027, team_ids: order, snake_order: snake, clock });
const start = () => call('comm@x.com', 'start_draft', { draft_season: 2027 });
const draft = async () => (await query<{ status: string; on_clock: boolean | null }>(
  `select status, deadline > now() as on_clock from public.drafts`))[0];
/** The pick on the clock: its id and team. */
const current = async () => (await query<{ id: number; team_id: number }>(
  `select id, team_id::int from public.draft_picks where season = 2027 and player_id is null and overall is not null order by overall limit 1`))[0];
const pickNow = async (user: string, player: string) => call(user, 'make_pick', { pick: (await current()).id, player });
const picked = async () => (await query<{ team: number; player_id: string; auto: boolean }>(
  `select team_id::int as team, player_id, auto from public.draft_picks where season = 2027 and player_id is not null order by overall`));
const expireClock = () => query(`update public.drafts set deadline = now() - interval '1 second'`);

describe('draft setup', () => {
  it('numbers the picks from the order, straight or snake', async () => {
    await expect(setup(ORDER, false, 60, 'mgr@x.com')).rejects.toThrow('Only the commissioner');
    await expect(setup(ORDER.slice(1))).rejects.toThrow('List every team once');
    await setup([...ORDER].reverse());
    expect(await query(`select original_team::int as team, overall from public.draft_picks where season = 2027 and overall <= 2 order by overall`))
      .toEqual([{ team: 12, overall: 1 }, { team: 11, overall: 2 }]);

    await setRules({ draft_rounds: 2 });
    await setup(ORDER, true);
    expect(await query(`select round, overall from public.draft_picks where season = 2027 and original_team = 1 order by round`))
      .toEqual([{ round: 1, overall: 1 }, { round: 2, overall: 24 }]);
    await start();
    await expect(setup()).rejects.toThrow('already started');
  });
});

describe('making picks', () => {
  it('lets only the team on the clock pick an available player, or a commissioner for them', async () => {
    await setup([3, 5, 1, 2, 4, 6, 7, 8, 9, 10, 11, 12]);
    await start();
    expect(await draft()).toEqual({ status: 'live', on_clock: true });
    await expect(pickNow('m2@x.com', 'r1')).rejects.toThrow('not your pick');
    await pickNow('mgr@x.com', 'r1');
    await expect(pickNow('m2@x.com', 'r1')).rejects.toThrow('Rookie 1 is on Team 3');
    const [later] = await query<{ id: number }>(`select id from public.draft_picks where season = 2027 and original_team = 4`);
    await expect(call('m2@x.com', 'make_pick', { pick: later.id, player: 'r3' })).rejects.toThrow('isn\'t on the clock');
    await pickNow('m2@x.com', 'r2');
    await pickNow('comm@x.com', 'r3');
    await pickNow('comm@x.com', 'r4'); // the commissioner picks for team 2
    expect(await picked()).toEqual([{ team: 3, player_id: 'r1', auto: false }, { team: 5, player_id: 'r2', auto: false },
      { team: 1, player_id: 'r3', auto: false }, { team: 2, player_id: 'r4', auto: false }]);
    expect(await query(`select player_id from public.roster_spots where team_id = 3`)).toEqual([{ player_id: 'r1' }]);
    expect(await query(`select kind, moves->0->>'player' as player from public.transactions order by id limit 2`))
      .toEqual([{ kind: 'draft', player: 'r1' }, { kind: 'draft', player: 'r2' }]);
  });

  it('autopicks from the queue, then the league rankings, and when the clock runs out', async () => {
    expect(await call('comm@x.com', 'set_draft_rankings', { draft_season: 2027, player_ids: ['r5', 'nobody', 'r6', 'r5'] })).toBe(2);
    await expect(call('mgr@x.com', 'set_draft_rankings', { draft_season: 2027, player_ids: [] })).rejects.toThrow('Only the commissioner');
    await call('mgr@x.com', 'set_queue', { player_ids: ['r9', 'r1'] });
    await call('mgr@x.com', 'set_autopick', { turn_on: true });
    expect(await as('co@x.com', 'select * from draft_queue')).toEqual([]); // queues are private
    await setup([3, 4, 1, 2, 5, 6, 7, 8, 9, 10, 11, 12]);
    await start();
    expect(await picked()).toEqual([{ team: 3, player_id: 'r9', auto: true }]); // team 3 picked as soon as it was up
    expect((await current()).team_id).toBe(4);

    await expireClock();
    expect(await t.asService('select public.run_due() as r')).toEqual([{ r: { claims: 0, trades: 0, picks: 1, lineups: 0, playoffs: 0 } }]);
    expect((await picked())[1]).toEqual({ team: 4, player_id: 'r5', auto: true });
    expect(await draft()).toEqual({ status: 'live', on_clock: true }); // team 1's clock is running
  });

  it('stops the clock when there is nothing to autopick', async () => {
    await setup();
    await start();
    await expireClock();
    expect(await call('mgr@x.com', 'check_draft_clock')).toBe(0);
    expect(await draft()).toEqual({ status: 'live', on_clock: null });
    await pickNow('comm@x.com', 'r1');
    expect(await draft()).toEqual({ status: 'live', on_clock: true });
  });
});

describe('commissioner control', () => {
  it('pauses and resumes, and enters a whole offline draft while paused', async () => {
    await setup(ORDER, false, 0);
    await start();
    expect(await draft()).toEqual({ status: 'live', on_clock: null }); // no clock
    await call('co@x.com', 'pause_draft', { draft_season: 2027 });
    await expect(pickNow('mgr@x.com', 'r1')).rejects.toThrow('isn\'t running');
    for (let n = 1; n <= 12; n++) await pickNow('comm@x.com', `r${n}`);
    expect((await draft()).status).toBe('complete');
    expect((await picked()).map(p => p.team)).toEqual(ORDER);
    await expect(call('comm@x.com', 'resume_draft', { draft_season: 2027 })).rejects.toThrow('isn\'t paused');
  });

  it('undoes the latest pick and pauses the draft', async () => {
    await setup();
    await start();
    await pickNow('comm@x.com', 'r1');
    await pickNow('co@x.com', 'r2');
    await expect(call('mgr@x.com', 'undo_pick', { draft_season: 2027 })).rejects.toThrow('Only the commissioner');
    await call('comm@x.com', 'undo_pick', { draft_season: 2027 });
    expect(await picked()).toEqual([{ team: 1, player_id: 'r1', auto: false }]);
    expect(await query(`select * from public.roster_spots where player_id = 'r2'`)).toEqual([]);
    expect((await query(`select count(*)::int as n from public.transactions where kind = 'draft'`))[0]).toEqual({ n: 1 });
    expect(await draft()).toEqual({ status: 'paused', on_clock: null });
    await call('comm@x.com', 'resume_draft', { draft_season: 2027 });
    expect(await draft()).toEqual({ status: 'live', on_clock: true });
    await pickNow('co@x.com', 'r2');
  });

  it('keeps used picks out of trades and owner changes', async () => {
    await setRules({ trade_review: 'none' });
    await as('comm@x.com', `select public.roster_add(2, array['r20'])`);
    const [mine] = await query<{ id: number }>(`select id from public.draft_picks where season = 2027 and original_team = 1`);
    const trade = await call('comm@x.com', 'propose_trade', { with_team: 2, give_players: [], give_picks: [mine.id], get_players: ['r20'], get_picks: [] });
    await setup();
    await start();
    await pickNow('comm@x.com', 'r1');
    expect(await query('select status, reason from public.trades where id = $1', [trade])).toEqual([{ status: 'canceled', reason: '2027 round 1 (Team 1) was used in the draft.' }]);
    await expect(call('comm@x.com', 'set_pick_owner', { pick: mine.id, team: 5 })).rejects.toThrow('has been used');
    await expect(call('comm@x.com', 'propose_trade', { with_team: 2, give_players: [], give_picks: [mine.id], get_players: ['r20'], get_picks: [] }))
      .rejects.toThrow('Already used in the draft');
  });
});
