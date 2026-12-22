import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

// Teams 1–4 are run by comm@x.com, co@x.com, mgr@x.com and it@x.com (the site admin, who also manages a team).
const MANAGERS = ['comm@x.com', 'co@x.com', 'mgr@x.com', 'it@x.com'];

let t: Db;
beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  await t.invite('it@x.com', 'it@x.com', 'manager');
  for (const [i, email] of MANAGERS.entries()) await t.as('comm@x.com', 'select public.set_team_manager($1, $2)', [i + 1, t.ids[email]]);
  // p1–p2 are rookies, p3 is listed Out, p20 has retired.
  await t.db.query(`insert into public.players (id, name, position, active, years_exp, injury_status)
    select 'p' || n, 'Player ' || n, (array['QB', 'RB', 'WR', 'TE'])[1 + n % 4], n <> 20, case when n <= 2 then 0 else 5 end,
      case when n = 3 then 'Out' end
    from generate_series(1, 20) n`);
});
afterEach(() => t?.db.close());

const as = <T = Record<string, unknown>>(user: string, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;

/** Calls a database function as `user` with named arguments and returns its result. */
async function call(user: string, fn: string, args: Record<string, unknown> = {}) {
  const keys = Object.keys(args);
  const rows = await as<{ r: unknown }>(user, `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map(k => args[k]));
  return rows[0].r;
}

const roster = async (team: number) => (await query<{ player_id: string }>(
  'select player_id from public.roster_spots where team_id = $1 order by player_id', [team])).map(r => r.player_id);
const give = (team: number, ids: string[]) => as('comm@x.com', 'select public.roster_add($1, $2)', [team, ids]);

/** Changes some league rules and roster slots, keeping the rest. */
async function setRules(rules: Record<string, unknown>, slots: Record<string, number> = {}) {
  const [l] = await query<{ name: string; scoring: object; roster_slots: object; rules: object }>('select name, scoring, roster_slots, rules from public.leagues');
  await as('comm@x.com', 'select public.update_league($1, $2, $3, $4)',
    [l.name, JSON.stringify(l.scoring), JSON.stringify({ ...l.roster_slots, ...slots }), JSON.stringify({ ...l.rules, ...rules })]);
}
// Three active players per team, one IR spot and one taxi spot.
const SMALL = { QB: 1, RB: 0, WR: 0, TE: 0, FLEX: 0, SUPERFLEX: 0, BN: 2, IR: 1, TAXI: 1 };

/** Ends every waiver period and runs the scheduled job. */
async function clearWaivers() {
  await query(`update public.waivers set until = now() - interval '1 second'`);
  return t.asService('select public.run_due() as r');
}
/** Puts players on waivers: team 3 adds and drops them. */
async function onWaivers(...ids: string[]) {
  for (const id of ids) {
    await call('mgr@x.com', 'add_player', { player: id });
    await call('mgr@x.com', 'drop_player', { player: id });
  }
}
const claims = (user: string) => as<{ player_id: string; status: string; result: string | null }>(user,
  'select player_id, status, result from waiver_claims order by id');
const priorities = async () => (await query<{ id: number }>('select id from public.teams order by waiver_priority')).map(r => Number(r.id));
const kinds = async () => (await query<{ kind: string }>('select kind from public.transactions order by id')).map(r => r.kind);

describe('free agents', () => {
  it('adds and drops, and dropped players go on waivers', async () => {
    await call('mgr@x.com', 'add_player', { player: 'p1' });
    expect(await roster(3)).toEqual(['p1']);
    await expect(call('co@x.com', 'add_player', { player: 'p1' })).rejects.toThrow('Player 1 is on Team 3');
    await expect(call('co@x.com', 'add_player', { player: 'p20' })).rejects.toThrow('isn\'t an active NFL player');
    await call('mgr@x.com', 'drop_player', { player: 'p1' });
    expect(await roster(3)).toEqual([]);
    await expect(call('co@x.com', 'add_player', { player: 'p1' })).rejects.toThrow('on waivers until');
    expect(await query(`select until > now() + interval '2 days' as later from public.waivers`)).toEqual([{ later: true }]);
    expect(await kinds()).toEqual(['add', 'drop']);
    await expect(call('mgr@x.com', 'drop_player', { player: 'p2' })).rejects.toThrow('Player 2 isn\'t on Team 3');
  });

  it('skips waivers when the league has none', async () => {
    await setRules({ waiver_days: 0 });
    await onWaivers('p1');
    await call('co@x.com', 'add_player', { player: 'p1' });
    expect(await roster(2)).toEqual(['p1']);
  });

  it('swaps players in one move when the roster is full', async () => {
    await setRules({}, SMALL);
    for (const id of ['p4', 'p5', 'p6']) await call('mgr@x.com', 'add_player', { player: id });
    await expect(call('mgr@x.com', 'add_player', { player: 'p7' })).rejects.toThrow('Team 3 would have 4 active players; the limit is 3');
    await call('mgr@x.com', 'add_player', { player: 'p7', drop_player: 'p4' });
    expect(await roster(3)).toEqual(['p5', 'p6', 'p7']);
    expect((await query('select moves from public.transactions order by id desc limit 1'))[0]).toEqual({ moves: [{ player: 'p7', to: 3 }, { player: 'p4', from: 3 }] });
    expect(await query('select player_id from public.waivers')).toEqual([{ player_id: 'p4' }]);
  });

  it('enforces weekly and season add limits', async () => {
    await setRules({ weekly_adds: 1 });
    await call('mgr@x.com', 'add_player', { player: 'p1' });
    await expect(call('mgr@x.com', 'add_player', { player: 'p2' })).rejects.toThrow('Team 3 has used all 1 adds for this week');
    await call('mgr@x.com', 'drop_player', { player: 'p1' }); // drops don't count
    await setRules({ weekly_adds: 0, season_adds: 1 });
    await call('co@x.com', 'add_player', { player: 'p5' });
    await expect(call('co@x.com', 'add_player', { player: 'p6' })).rejects.toThrow('Team 2 has used all 1 adds for the season');
  });

  it('moves players to IR or the taxi squad only when eligible', async () => {
    await setRules({}, SMALL);
    for (const id of ['p1', 'p3', 'p4']) await call('mgr@x.com', 'add_player', { player: id });
    const move = (player: string, status: string) => call('mgr@x.com', 'set_roster_status', { player, new_status: status });
    await expect(move('p4', 'ir')).rejects.toThrow('Only players listed as Out, IR, PUP or NA');
    await move('p3', 'ir');
    await expect(move('p4', 'taxi')).rejects.toThrow('first- and second-year players');
    await move('p1', 'taxi');
    expect(await query(`select player_id, status from public.roster_spots order by player_id`)).toEqual([
      { player_id: 'p1', status: 'taxi' }, { player_id: 'p3', status: 'ir' }, { player_id: 'p4', status: 'active' }]);
    await expect(call('co@x.com', 'set_roster_status', { player: 'p4', new_status: 'ir' })).rejects.toThrow('isn\'t on your team');
  });

  it('lets a team over its active limit move players to IR or the taxi squad', async () => {
    // After a rookie draft (which ignores limits): five active players, three allowed.
    await setRules({}, SMALL);
    await query(`insert into public.roster_spots (league_id, player_id, team_id) select 1, 'p' || n, 3 from generate_series(1, 5) n`);
    const move = (player: string, status: string) => call('mgr@x.com', 'set_roster_status', { player, new_status: status });
    await move('p1', 'taxi');
    await move('p3', 'ir');
    await expect(move('p2', 'taxi')).rejects.toThrow('would have 2 players on the taxi squad; the limit is 1');
    await expect(move('p3', 'active')).rejects.toThrow('would have 4 active players; the limit is 3');
    await expect(as('comm@x.com', `select public.roster_update('p2', 3, 'taxi')`)).rejects.toThrow('players on the taxi squad; the limit is 1');
    await expect(as('comm@x.com', `select public.roster_update('p4', 3, 'ir')`)).rejects.toThrow('players on IR; the limit is 1');
    expect(await query(`select count(*)::int as n from public.roster_spots where team_id = 3 and status = 'active'`)).toEqual([{ n: 3 }]);
  });

  it('needs a team', async () => {
    await t.as('comm@x.com', 'select public.set_team_manager(4, null)');
    await expect(call('it@x.com', 'add_player', { player: 'p1' })).rejects.toThrow('You don\'t manage a team');
  });
});

describe('waivers', () => {
  it('gives the player to the best waiver priority, which then moves to the back', async () => {
    await onWaivers('p1');
    for (const user of ['co@x.com', 'mgr@x.com', 'comm@x.com']) await call(user, 'claim_player', { player: 'p1' });
    expect(await claims('co@x.com')).toEqual([{ player_id: 'p1', status: 'pending', result: null }]); // claims are private
    await expect(call('co@x.com', 'claim_player', { player: 'p1' })).rejects.toThrow('already have a claim');
    await expect(call('co@x.com', 'claim_player', { player: 'p2', bid_amount: 5 })).rejects.toThrow('isn\'t on waivers');

    expect(await clearWaivers()).toEqual([{ r: { claims: 1, trades: 0, picks: 0, lineups: 0, playoffs: 0 } }]);
    expect(await roster(1)).toEqual(['p1']);
    expect(await claims('co@x.com')).toEqual([{ player_id: 'p1', status: 'lost', result: 'Went to Team 1.' }]);
    expect(await priorities()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1]);
    expect(await query('select * from public.waivers')).toEqual([]);
    expect(await kinds()).toEqual(['add', 'drop', 'claim']);
    await expect(call('co@x.com', 'claim_player', { player: 'p1' })).rejects.toThrow('Player 1 is on a team');
  });

  it('runs FAAB: highest bid wins, ties go to waiver priority, and the winner pays', async () => {
    await setRules({ waiver_type: 'faab' });
    await onWaivers('p1', 'p2');
    await call('comm@x.com', 'claim_player', { player: 'p1', bid_amount: 10 });
    await call('co@x.com', 'claim_player', { player: 'p1', bid_amount: 15 });
    await call('co@x.com', 'claim_player', { player: 'p2', bid_amount: 5 });
    await call('comm@x.com', 'claim_player', { player: 'p2', bid_amount: 5 });
    await expect(call('mgr@x.com', 'claim_player', { player: 'p2', bid_amount: 101 })).rejects.toThrow('You have $100 of FAAB left');
    await clearWaivers();
    expect([await roster(1), await roster(2)]).toEqual([['p2'], ['p1']]);
    expect(await query('select id::int, faab_left from public.teams where id <= 2 order by id')).toEqual([{ id: 1, faab_left: 95 }, { id: 2, faab_left: 85 }]);
    expect(await query(`select bid from public.transactions where kind = 'claim' order by id`)).toEqual([{ bid: 15 }, { bid: 5 }]);
  });

  it('tries each team’s claims in its own order, and a claim loses when its drop is gone', async () => {
    await setRules({}, SMALL);
    await give(1, ['p4', 'p5', 'p6']);
    await onWaivers('p1', 'p2', 'p3');
    await expect(call('comm@x.com', 'claim_player', { player: 'p1' })).rejects.toThrow('Your roster is full. Choose a player to drop');
    const first = await call('comm@x.com', 'claim_player', { player: 'p1', drop_player: 'p4' });
    const second = await call('comm@x.com', 'claim_player', { player: 'p2', drop_player: 'p4' });
    const third = await call('comm@x.com', 'claim_player', { player: 'p3', drop_player: 'p5' });
    await call('comm@x.com', 'order_claims', { claims: [second, first, third] });
    await expect(call('comm@x.com', 'order_claims', { claims: [second, first] })).rejects.toThrow('List each of your pending claims once');
    await call('comm@x.com', 'drop_player', { player: 'p5' });
    await clearWaivers();
    expect(await roster(1)).toEqual(['p2', 'p6']);
    expect(await claims('comm@x.com')).toEqual([
      { player_id: 'p1', status: 'lost', result: 'Player 4 isn\'t on Team 1.' },
      { player_id: 'p2', status: 'won', result: null },
      { player_id: 'p3', status: 'lost', result: 'Player 5 isn\'t on Team 1.' },
    ]);
  });

  it('lets teams change and cancel pending claims until waivers close', async () => {
    await setRules({ waiver_type: 'faab' });
    await onWaivers('p1');
    const claim = await call('comm@x.com', 'claim_player', { player: 'p1', bid_amount: 3 });
    await call('comm@x.com', 'update_claim', { claim, drop_player: null, bid_amount: 7 });
    expect(await query('select bid from public.waiver_claims')).toEqual([{ bid: 7 }]);
    await expect(call('co@x.com', 'cancel_claim', { claim })).rejects.toThrow('no longer pending');
    await call('comm@x.com', 'cancel_claim', { claim });
    expect(await claims('comm@x.com')).toEqual([]);
    await query(`update public.waivers set until = now() - interval '1 second'`);
    await expect(call('co@x.com', 'claim_player', { player: 'p1' })).rejects.toThrow('have closed');
  });
});

describe('trades', () => {
  beforeEach(async () => {
    await give(1, ['p1', 'p2']);
    await give(2, ['p3', 'p4']);
  });
  const offer = (user: string, withTeam: number, give: string[], get: string[], picks: { give?: unknown[]; get?: unknown[] } = {}, extra = {}) =>
    call(user, 'propose_trade', { with_team: withTeam, give_players: give, give_picks: picks.give ?? [], get_players: get, get_picks: picks.get ?? [], ...extra });
  const status = async (trade: unknown) => (await query<{ status: string; reason: string | null }>('select status, reason from public.trades where id = $1', [trade]))[0];
  const pick = async (team: number, season = 2027, round = 1) =>
    (await query<{ id: number }>('select id from public.draft_picks where original_team = $1 and season = $2 and round = $3', [team, season, round]))[0].id;

  it('completes right away without review, moving players and picks', async () => {
    await setRules({ trade_review: 'none' });
    const firstRound = await pick(1);
    const trade = await offer('comm@x.com', 2, ['p1'], ['p3'], { give: [firstRound] }, { message: 'Rebuilding?' });
    expect(await as('mgr@x.com', 'select id from trades')).toEqual([]); // offers are private to the two teams
    expect(await as('co@x.com', 'select note from trades')).toEqual([{ note: 'Rebuilding?' }]);
    await expect(call('comm@x.com', 'accept_trade', { trade })).rejects.toThrow('no longer open');
    await call('co@x.com', 'accept_trade', { trade });
    expect([await roster(1), await roster(2)]).toEqual([['p2', 'p3'], ['p1', 'p4']]);
    expect(await query('select team_id::int from public.draft_picks where id = $1', [firstRound])).toEqual([{ team_id: 2 }]);
    expect((await status(trade)).status).toBe('completed');
    expect((await as<{ n: number }>('mgr@x.com', 'select count(*)::int as n from trades'))[0].n).toBe(1);
    expect(await kinds()).toEqual(['trade']);
  });

  it('cancels other open offers when a player moves', async () => {
    await setRules({ trade_review: 'none' });
    const a = await offer('comm@x.com', 2, ['p1'], ['p3']);
    const b = await offer('comm@x.com', 2, ['p1'], ['p4']);
    const c = await offer('co@x.com', 1, ['p4'], ['p2']);
    await call('co@x.com', 'accept_trade', { trade: a });
    expect(await status(b)).toEqual({ status: 'canceled', reason: 'Player 1 is no longer on Team 1.' });
    expect((await status(c)).status).toBe('offered');
    await call('co@x.com', 'drop_player', { player: 'p4' });
    expect(await status(c)).toEqual({ status: 'canceled', reason: 'Player 4 is no longer on Team 2.' });
  });

  it('rejects, cancels and counters offers', async () => {
    const a = await offer('comm@x.com', 2, ['p1'], ['p3']);
    await expect(call('mgr@x.com', 'reject_trade', { trade: a })).rejects.toThrow('no longer open');
    await call('co@x.com', 'reject_trade', { trade: a });
    const b = await offer('comm@x.com', 2, ['p1'], ['p3']);
    await expect(call('co@x.com', 'cancel_trade', { trade: b })).rejects.toThrow('no longer open');
    await call('comm@x.com', 'cancel_trade', { trade: b });
    const c = await offer('comm@x.com', 2, ['p1'], ['p3']);
    const counter = await offer('co@x.com', 1, ['p3'], ['p1', 'p2'], {}, { counter_to: c });
    expect([(await status(a)).status, (await status(b)).status, await status(c), (await status(counter)).status])
      .toEqual(['rejected', 'canceled', { status: 'rejected', reason: 'Countered' }, 'offered']);
  });

  it('checks ownership, roster room, the deadline and that both sides give something', async () => {
    await setRules({ trade_review: 'none' }, SMALL);
    await give(2, ['p5']);
    await expect(offer('comm@x.com', 2, ['p3'], ['p4'])).rejects.toThrow('Not with the team giving them: Player 3');
    await expect(offer('comm@x.com', 2, [], ['p4'])).rejects.toThrow('Each side has to give');
    await expect(offer('comm@x.com', 1, ['p1'], ['p2'])).rejects.toThrow('Choose another team');
    await expect(offer('comm@x.com', 12, ['p1'], ['p2'])).rejects.toThrow('Team 12 has no manager');
    await expect(offer('comm@x.com', 2, ['p1'], ['p3', 'p4', 'p5'])).rejects.toThrow('Team 1 would have 4 active players after this trade');
    const trade = await offer('comm@x.com', 2, ['p1', 'p2'], ['p3']);
    await expect(call('co@x.com', 'accept_trade', { trade })).rejects.toThrow('Team 2 would have 4 active players after this trade; the limit is 3. Drop someone first.');
    await setRules({ trade_deadline: '2020-11-25' });
    await expect(offer('comm@x.com', 2, ['p1'], ['p3'])).rejects.toThrow('The trade deadline (Nov 25) has passed');
  });

  it('waits out a commissioner review, which a commissioner not in the trade can end early or veto', async () => {
    const a = await offer('comm@x.com', 2, ['p1'], ['p3']);
    await call('co@x.com', 'accept_trade', { trade: a });
    expect((await status(a)).status).toBe('review');
    expect(await as('mgr@x.com', 'select status from trades')).toEqual([{ status: 'review' }]); // the league sees reviews
    await expect(call('comm@x.com', 'approve_trade', { trade: a })).rejects.toThrow('Someone else has to review');
    await expect(call('mgr@x.com', 'approve_trade', { trade: a })).rejects.toThrow('Only the commissioner');
    await call('it@x.com', 'approve_trade', { trade: a });
    expect((await status(a)).status).toBe('completed');

    const b = await offer('comm@x.com', 2, ['p2'], ['p4']);
    await call('co@x.com', 'accept_trade', { trade: b });
    await call('it@x.com', 'veto_trade', { trade: b, why: 'Lopsided' });
    expect(await status(b)).toEqual({ status: 'vetoed', reason: 'Lopsided' });

    const c = await offer('comm@x.com', 2, ['p2'], ['p4']);
    await call('co@x.com', 'accept_trade', { trade: c });
    await t.asService('select public.run_due()');
    expect((await status(c)).status).toBe('review');
    await query(`update public.trades set review_ends = now() - interval '1 second'`);
    expect(await t.asService('select public.run_due() as r')).toEqual([{ r: { claims: 0, trades: 1, picks: 0, lineups: 0, playoffs: 0 } }]);
    expect([await roster(1), await roster(2)]).toEqual([['p3', 'p4'], ['p1', 'p2']]);
  });

  it('fails a reviewed trade that no longer fits when the review ends', async () => {
    await setRules({}, SMALL);
    const trade = await offer('comm@x.com', 2, ['p1'], ['p3', 'p4']);
    await call('co@x.com', 'accept_trade', { trade });
    await give(1, ['p6']);
    await query(`update public.trades set review_ends = now() - interval '1 second'`);
    await t.asService('select public.run_due()');
    expect(await status(trade)).toEqual({ status: 'failed', reason: 'Team 1 would have 4 active players after this trade; the limit is 3. Drop someone first.' });
  });

  it('lets the other teams vote a trade down', async () => {
    await setRules({ trade_review: 'vote', veto_votes: 2 });
    const trade = await offer('comm@x.com', 2, ['p1'], ['p3']);
    await expect(call('mgr@x.com', 'vote_veto', { trade })).rejects.toThrow('isn\'t up for review');
    await call('co@x.com', 'accept_trade', { trade });
    await expect(call('comm@x.com', 'vote_veto', { trade })).rejects.toThrow('your own trade');
    await call('mgr@x.com', 'vote_veto', { trade });
    await expect(call('mgr@x.com', 'vote_veto', { trade })).rejects.toThrow('already voted');
    expect(await as('co@x.com', 'select * from trade_votes')).toEqual([]); // votes are private
    await call('it@x.com', 'vote_veto', { trade });
    expect(await status(trade)).toEqual({ status: 'vetoed', reason: 'Vetoed by league vote.' });
  });
});

describe('draft picks', () => {
  const count = async () => (await query<{ n: number }>('select count(*)::int as n from public.draft_picks'))[0].n;

  it('exist for the next three drafts, and commissioners can reassign them', async () => {
    expect(await count()).toBe(144);
    expect(await query('select distinct season from public.draft_picks order by season')).toEqual([{ season: 2027 }, { season: 2028 }, { season: 2029 }]);
    const [{ id }] = await query<{ id: number }>('select id from public.draft_picks where original_team = 1 and season = 2028 and round = 2');
    await call('co@x.com', 'set_pick_owner', { pick: id, team: 5 });
    expect(await as('mgr@x.com', 'select team_id::int from draft_picks where id = $1', [id])).toEqual([{ team_id: 5 }]);
    expect((await query('select details from public.audit_log order by id desc limit 1'))[0]).toEqual(
      { details: { pick: '2028 round 2 (Team 1)', from: 'Team 1', to: 'Team 5' } });
    await expect(call('mgr@x.com', 'set_pick_owner', { pick: id, team: 3 })).rejects.toThrow('Only the commissioner');
  });

  it('follow the number of rounds, unless a round being cut has been traded', async () => {
    await setRules({ draft_rounds: 5 });
    expect(await count()).toBe(180);
    const [{ id }] = await query<{ id: number }>('select id from public.draft_picks where original_team = 3 and season = 2029 and round = 5');
    await call('comm@x.com', 'set_pick_owner', { pick: id, team: 4 });
    await expect(setRules({ draft_rounds: 4 })).rejects.toThrow('Round 5 picks have been traded');
    await call('comm@x.com', 'set_pick_owner', { pick: id, team: 3 });
    await setRules({ draft_rounds: 4 });
    expect(await count()).toBe(144);
  });
});

describe('commissioner tools and the schedule', () => {
  it('sets the waiver order and FAAB, and a new budget keeps what teams spent', async () => {
    const reversed = Array.from({ length: 12 }, (_, i) => 12 - i);
    await expect(call('mgr@x.com', 'set_waiver_order', { team_ids: reversed })).rejects.toThrow('Only the commissioner');
    await expect(call('comm@x.com', 'set_waiver_order', { team_ids: reversed.slice(1) })).rejects.toThrow('List every team once');
    await call('comm@x.com', 'set_waiver_order', { team_ids: reversed });
    expect(await priorities()).toEqual(reversed);
    await call('co@x.com', 'set_faab', { team: 1, amount: 40 });
    await setRules({ faab_budget: 200 });
    expect(await query('select faab_left from public.teams where id <= 2 order by id')).toEqual([{ faab_left: 140 }, { faab_left: 200 }]);
    await expect(setRules({ waiver_type: 'blind' })).rejects.toThrow('Waivers must be rolling or faab');
    await expect(setRules({ trade_deadline: 'soon' })).rejects.toThrow('trade deadline must be a date');
    await expect(setRules({ veto_votes: 0 })).rejects.toThrow('Votes to veto must be a whole number from 1 to 11');
  });

  it('runs waivers and reviews only as the service role, and records each run', async () => {
    await expect(call('it@x.com', 'run_due')).rejects.toThrow('permission denied');
    await t.asService('select public.run_due()');
    expect(await as('it@x.com', 'select job, detail from job_runs')).toEqual([{ job: 'waivers and trades', detail: { claims: 0, trades: 0, picks: 0, lineups: 0, playoffs: 0 } }]);
  });
});
