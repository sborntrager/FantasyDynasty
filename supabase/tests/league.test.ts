import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db';

let t: Db;
beforeEach(async () => {
  t = await createDb();
  await t.setupLeague();
  // Ten players with Sleeper-style IDs p1..p10.
  await t.db.query(`insert into public.players (id, name, position, active)
    select 'p' || n, 'Player ' || n, (array['QB', 'RB', 'WR', 'TE'])[1 + n % 4], true from generate_series(1, 10) n`);
});
afterEach(() => t?.db.close());

const as = <T = Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []) => t.as<T>(user, sql, params);
const teamId = async (name: string) => (await t.db.query<{ id: number }>('select id from public.teams where name = $1', [name])).rows[0].id;
const settings = async () => (await t.db.query<{ name: string; scoring: Record<string, number>; roster_slots: Record<string, number>; rules: object }>(
  'select name, scoring, roster_slots, rules from public.leagues')).rows[0];
const lastLog = async () => (await t.db.query<{ action: string; details: Record<string, unknown> }>(
  'select action, details from public.audit_log order by id desc limit 1')).rows[0];
const roster = async (team: string) => (await t.db.query<{ player_id: string; status: string }>(
  `select r.player_id, r.status from public.roster_spots r join public.teams t on t.id = r.team_id where t.name = $1 order by r.player_id`, [team])).rows;
const updateLeague = async (user: string, name: string, scoring: object, slots: object) =>
  as(user, 'select public.update_league($1, $2, $3, $4)', [name, JSON.stringify(scoring), JSON.stringify(slots), JSON.stringify((await settings()).rules)]);

describe('league settings', () => {
  it('starts with 12 teams and PPR defaults that members can read', async () => {
    expect(await as('mgr@x.com', 'select count(*)::int as n from teams')).toEqual([{ n: 12 }]);
    const { scoring, roster_slots } = await settings();
    expect(scoring.rec).toBe(1);
    expect(roster_slots).toEqual({ QB: 1, RB: 2, WR: 3, TE: 1, FLEX: 1, SUPERFLEX: 0, BN: 15, IR: 3, TAXI: 0 });
    await expect(as(null, 'select * from teams')).rejects.toThrow('permission denied');
  });

  it('lets commissioners change settings and logs only what changed', async () => {
    const { scoring, roster_slots } = await settings();
    await updateLeague('co@x.com', 'Gridiron Dynasty', { ...scoring, rec: 0.5 }, { ...roster_slots, SUPERFLEX: 1 });
    const after = await settings();
    expect([after.name, after.scoring.rec, after.roster_slots.SUPERFLEX]).toEqual(['Gridiron Dynasty', 0.5, 1]);
    expect(await lastLog()).toEqual({ action: 'settings changed', details: {
      name: ['Dynasty league', 'Gridiron Dynasty'], rec: [1, 0.5], SUPERFLEX: [0, 1] } });
    await expect(updateLeague('mgr@x.com', 'X', scoring, roster_slots)).rejects.toThrow('Only the commissioner');
  });

  it('rejects settings that are incomplete or out of range', async () => {
    const { scoring, roster_slots } = await settings();
    const { rec: _, ...noReceptions } = scoring;
    await expect(updateLeague('comm@x.com', 'L', noReceptions, roster_slots)).rejects.toThrow('Scoring must list exactly');
    await expect(updateLeague('comm@x.com', 'L', { ...scoring, rec: 500 }, roster_slots)).rejects.toThrow('from -100 to 100');
    await expect(updateLeague('comm@x.com', 'L', scoring, { ...roster_slots, BN: 2.5 })).rejects.toThrow('BN slots must be a whole number');
    await expect(updateLeague('comm@x.com', 'L', scoring, { ...roster_slots, QB: 0, RB: 0, WR: 0, TE: 0, FLEX: 0 }))
      .rejects.toThrow('at least one starting slot');
    await expect(updateLeague('comm@x.com', ' ', scoring, roster_slots)).rejects.toThrow('league name');
  });
});

describe('teams and members', () => {
  it('assigns managers to teams, one team each', async () => {
    const [one, two] = [await teamId('Team 1'), await teamId('Team 2')];
    await as('co@x.com', 'select public.set_team_manager($1, $2)', [one, t.ids['mgr@x.com']]);
    await as('co@x.com', 'select public.set_team_manager($1, $2)', [two, t.ids['mgr@x.com']]);
    expect(await as('mgr@x.com', `select team_id from members where email = 'mgr@x.com'`)).toEqual([{ team_id: two }]);
    await as('co@x.com', 'select public.set_team_manager($1, $2)', [two, t.ids['comm@x.com']]);
    expect(await as('mgr@x.com', `select email from members where team_id is not null`)).toEqual([{ email: 'comm@x.com' }]);
    await expect(as('mgr@x.com', 'select public.set_team_manager($1, null)', [two])).rejects.toThrow('Only the commissioner');
    await expect(as('comm@x.com', 'select public.set_team_manager($1, $2)', [one, t.ids['it@x.com']])).rejects.toThrow('not in the league');
  });

  it('lets a manager rename only their own team, with unique names', async () => {
    const [one, two] = [await teamId('Team 1'), await teamId('Team 2')];
    await as('comm@x.com', 'select public.set_team_manager($1, $2)', [one, t.ids['mgr@x.com']]);
    await as('mgr@x.com', `select public.rename_team($1, '  Hard Knocks ')`, [one]);
    expect(await lastLog()).toEqual({ action: 'team renamed', details: { from: 'Team 1', to: 'Hard Knocks' } });
    await expect(as('mgr@x.com', `select public.rename_team($1, 'Mine now')`, [two])).rejects.toThrow('Only this team');
    await expect(as('comm@x.com', `select public.rename_team($1, 'hard knocks')`, [two])).rejects.toThrow('already has that name');
  });

  it('changes roles: commissioner hand-over, no self changes, co-commissioners can’t', async () => {
    const role = (email: string) => as<{ role: string }>('mgr@x.com', 'select role from members where email = $1', [email]).then(r => r[0].role);
    await expect(as('co@x.com', `select public.set_member_role($1, 'co_commissioner')`, [t.ids['mgr@x.com']])).rejects.toThrow('Only the commissioner or a site admin');
    await expect(as('comm@x.com', `select public.set_member_role($1, 'manager')`, [t.ids['comm@x.com']])).rejects.toThrow('own role');
    await as('comm@x.com', `select public.set_member_role($1, 'commissioner')`, [t.ids['co@x.com']]);
    expect([await role('comm@x.com'), await role('co@x.com')]).toEqual(['manager', 'commissioner']);
    await as('it@x.com', `select public.set_member_role($1, 'co_commissioner')`, [t.ids['mgr@x.com']]);
    expect(await role('mgr@x.com')).toBe('co_commissioner');
  });

  it('removes members but keeps their team', async () => {
    const one = await teamId('Team 1');
    await as('comm@x.com', 'select public.set_team_manager($1, $2)', [one, t.ids['mgr@x.com']]);
    await expect(as('co@x.com', 'select public.remove_member($1)', [t.ids['comm@x.com']])).rejects.toThrow('Make someone else commissioner');
    await expect(as('mgr@x.com', 'select public.remove_member($1)', [t.ids['co@x.com']])).rejects.toThrow('Only the commissioner');
    await expect(as('co@x.com', 'select public.remove_member($1)', [t.ids['co@x.com']])).rejects.toThrow('yourself');
    await as('co@x.com', 'select public.remove_member($1)', [t.ids['mgr@x.com']]);
    expect(await as('comm@x.com', 'select count(*)::int as n from members')).toEqual([{ n: 2 }]);
    expect(await as('comm@x.com', 'select name from teams where id = $1', [one])).toEqual([{ name: 'Team 1' }]);
    expect(await as('mgr@x.com', 'select * from teams')).toEqual([]); // removed members lose access
  });

  it('lets members set their display name', async () => {
    await as('mgr@x.com', `select public.set_display_name(' Sam ')`);
    expect(await as('comm@x.com', `select display_name from members where email = 'mgr@x.com'`)).toEqual([{ display_name: 'Sam' }]);
    await expect(as('it@x.com', `select public.set_display_name('IT')`)).rejects.toThrow('not in the league');
  });
});

describe('rosters', () => {
  const add = (user: string, team: number, ids: string[], status = 'active') =>
    as(user, 'select public.roster_add($1, $2, $3)', [team, ids, status]);

  it('adds, moves and drops players, logging each change', async () => {
    const [one, two] = [await teamId('Team 1'), await teamId('Team 2')];
    await add('comm@x.com', one, ['p1', 'p2', 'p3']);
    expect(await lastLog()).toEqual({ action: 'players added', details: { team: 'Team 1', status: 'active', players: ['Player 1', 'Player 2', 'Player 3'] } });
    await as('co@x.com', `select public.roster_update('p2', $1, 'ir')`, [two]);
    await as('co@x.com', `select public.roster_drop(array['p3'])`);
    expect(await roster('Team 1')).toEqual([{ player_id: 'p1', status: 'active' }]);
    expect(await roster('Team 2')).toEqual([{ player_id: 'p2', status: 'ir' }]);
    expect((await lastLog()).details).toEqual({ players: [{ player: 'Player 3', team: 'Team 1' }] });
    expect(await as('mgr@x.com', 'select player_id from roster_spots order by player_id')).toEqual([{ player_id: 'p1' }, { player_id: 'p2' }]);
    await expect(as(null, 'select * from roster_spots')).rejects.toThrow('permission denied');
  });

  it('keeps a player on one team at a time', async () => {
    const [one, two] = [await teamId('Team 1'), await teamId('Team 2')];
    await add('comm@x.com', one, ['p1']);
    await expect(add('comm@x.com', two, ['p1', 'p2'])).rejects.toThrow('Already on a team: Player 1 (Team 1)');
    expect(await roster('Team 2')).toEqual([]);
    await expect(add('comm@x.com', two, ['nobody'])).rejects.toThrow('Unknown player IDs: nobody');
  });

  it('enforces roster limits from the settings', async () => {
    const { name, scoring, roster_slots } = await settings();
    await updateLeague('comm@x.com', name, scoring, { ...roster_slots, QB: 1, RB: 0, WR: 0, TE: 0, FLEX: 0, BN: 1, IR: 1, TAXI: 0 });
    const one = await teamId('Team 1');
    await expect(add('comm@x.com', one, ['p1', 'p2', 'p3'])).rejects.toThrow('Team 1 would have 3 active players; the limit is 2.');
    await add('comm@x.com', one, ['p1', 'p2']);
    await add('comm@x.com', one, ['p3'], 'ir');
    await expect(add('comm@x.com', one, ['p4'], 'ir')).rejects.toThrow('2 players on IR; the limit is 1');
    await expect(add('comm@x.com', one, ['p4'], 'taxi')).rejects.toThrow('taxi squad; the limit is 0');
    await expect(as('comm@x.com', `select public.roster_update('p3', $1, 'active')`, [one])).rejects.toThrow('3 active players');
  });

  it('leaves roster changes to commissioners', async () => {
    const one = await teamId('Team 1');
    await as('comm@x.com', 'select public.set_team_manager($1, $2)', [one, t.ids['mgr@x.com']]);
    await expect(add('mgr@x.com', one, ['p1'])).rejects.toThrow('Only the commissioner');
    await add('it@x.com', one, ['p1']);
    await expect(as('mgr@x.com', `select public.roster_drop(array['p1'])`)).rejects.toThrow('Only the commissioner');
    await expect(as('mgr@x.com', `insert into roster_spots (league_id, player_id, team_id) values (1, 'p2', $1)`, [one])).rejects.toThrow('permission denied');
  });
});

describe('job runs', () => {
  it('are recorded by the service role and shown to site admins only', async () => {
    await t.asService(`select public.record_job_run('player sync', '{"players": 10}')`);
    expect(await as('it@x.com', 'select job, detail from job_runs')).toEqual([{ job: 'player sync', detail: { players: 10 } }]);
    expect(await as('comm@x.com', 'select job from job_runs')).toEqual([]);
    await expect(as('it@x.com', `select public.record_job_run('x')`)).rejects.toThrow('permission denied');
  });
});
