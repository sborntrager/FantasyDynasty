import { PGlite, type Transaction } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';

// Runs the real migrations in an in-process Postgres, with stand-ins for the parts Supabase provides:
// its roles, auth.users and auth.uid(). Accounts are created the way Supabase Auth does it, by its own
// database role inserting into auth.users.
const SUPABASE = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role supabase_auth_admin nologin;
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role, supabase_auth_admin;
  grant select, insert on auth.users to supabase_auth_admin;
`;
const migrations = Object.entries(import.meta.glob('../migrations/*.sql', { query: '?raw', import: 'default', eager: true }))
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, sql]) => sql as string);

let db: PGlite;
const ids: Record<string, string> = {};

beforeEach(async () => {
  db = new PGlite();
  await db.exec(SUPABASE);
  for (const sql of migrations) await db.exec(sql);
});

async function within<T>(tx: Transaction, role: string, user: string | null, sql: string, params: unknown[]) {
  await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user ? ids[user] : '']);
  await tx.exec(`set local role ${role}`);
  return (await tx.query<T>(sql, params)).rows;
}

/** Runs a query as a signed-in person (by email), or as a visitor when `user` is null. */
const as = <T = Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []) =>
  db.transaction(tx => within<T>(tx, user ? 'authenticated' : 'anon', user, sql, params));

const asService = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  db.transaction(tx => within<T>(tx, 'service_role', null, sql, params));

async function signUp(email: string) {
  const [row] = await db.transaction(tx => within<{ id: string }>(tx, 'supabase_auth_admin', null,
    'insert into auth.users (email) values ($1) returning id', [email]));
  ids[email] = row.id;
}

/** Invites directly in the database, as the setup instructions do for the first site admin. */
const seedInvite = (email: string, role: string | null, siteAdmin: boolean) =>
  db.query('insert into public.invites (email, league_id, role, site_admin) values ($1, case when $2::league_role is null then null else 1 end, $2, $3)',
    [email, role, siteAdmin]);

const invite = (by: string, email: string, role: string | null = 'manager', admin = false) =>
  as(by, 'select public.add_invite($1, $2, $3)', [email, role, admin]);

async function setupLeague() {
  await seedInvite('it@x.com', null, true);
  await signUp('it@x.com');
  await invite('it@x.com', 'comm@x.com', 'commissioner');
  await signUp('comm@x.com');
  await invite('comm@x.com', 'co@x.com', 'co_commissioner');
  await signUp('co@x.com');
  await invite('co@x.com', 'mgr@x.com');
  await signUp('mgr@x.com');
}

describe('accounts and invites', () => {
  it('only lets invited emails create an account', async () => {
    await expect(signUp('stranger@x.com')).rejects.toThrow('not been invited');
    await seedInvite('it@x.com', null, true);
    await signUp('IT@x.com');
    expect(await as('IT@x.com', 'select email from site_admins')).toEqual([{ email: 'it@x.com' }]);
    expect(await as('IT@x.com', 'select * from members')).toEqual([]);
  });

  it('applies each role when the invited person signs up', async () => {
    await setupLeague();
    expect(await as('mgr@x.com', 'select email, role from members order by joined_at')).toEqual([
      { email: 'comm@x.com', role: 'commissioner' },
      { email: 'co@x.com', role: 'co_commissioner' },
      { email: 'mgr@x.com', role: 'manager' },
    ]);
  });

  it('limits who can hand out each role', async () => {
    await setupLeague();
    await expect(invite('mgr@x.com', 'a@x.com')).rejects.toThrow('Only the commissioner, a co-commissioner or a site admin');
    await expect(invite('co@x.com', 'a@x.com', 'co_commissioner')).rejects.toThrow('Only the commissioner or a site admin');
    await expect(invite('comm@x.com', 'a@x.com', 'commissioner')).rejects.toThrow('Only a site admin');
    await expect(invite('comm@x.com', 'a@x.com', 'manager', true)).rejects.toThrow('Only a site admin');
    await expect(invite('it@x.com', 'a@x.com', 'commissioner')).rejects.toThrow('already has a commissioner');
    await expect(invite('comm@x.com', 'mgr@x.com')).rejects.toThrow('already in the league');
    await expect(invite('comm@x.com', 'not-an-email')).rejects.toThrow('valid email');
    await expect(as(null, `select public.add_invite('a@x.com')`)).rejects.toThrow('permission denied');
  });

  it('gives an existing account its role right away', async () => {
    await setupLeague();
    await invite('it@x.com', 'it@x.com', 'manager');
    expect(await as('it@x.com', `select role from members where email = 'it@x.com'`)).toEqual([{ role: 'manager' }]);
  });

  it('removes pending invites only, with the same rights as adding them', async () => {
    await setupLeague();
    await invite('co@x.com', 'pending@x.com');
    await invite('it@x.com', 'admin2@x.com', null, true);
    await expect(as('mgr@x.com', `select public.remove_invite('pending@x.com')`)).rejects.toThrow('Only the commissioner');
    await expect(as('comm@x.com', `select public.remove_invite('admin2@x.com')`)).rejects.toThrow('Only a site admin');
    await expect(as('comm@x.com', `select public.remove_invite('mgr@x.com')`)).rejects.toThrow('No pending invite');
    await as('co@x.com', `select public.remove_invite('pending@x.com')`);
    await expect(signUp('pending@x.com')).rejects.toThrow('not been invited');
  });

  it('keeps writes inside the functions', async () => {
    await setupLeague();
    await expect(as('comm@x.com', `insert into members (league_id, user_id, email, role) values (1, $1, 'x@x.com', 'manager')`, [ids['mgr@x.com']]))
      .rejects.toThrow('permission denied');
    await expect(as('comm@x.com', `update members set role = 'commissioner'`)).rejects.toThrow('permission denied');
    await expect(as('mgr@x.com', `insert into site_admins (user_id, email) values ($1, 'mgr@x.com')`, [ids['mgr@x.com']]))
      .rejects.toThrow('permission denied');
  });
});

describe('who sees what', () => {
  it('shows invites to commissioners and admins only', async () => {
    await setupLeague();
    await invite('comm@x.com', 'pending@x.com');
    await invite('it@x.com', 'admin2@x.com', null, true);
    const pending = (user: string) => as(user, 'select email from invites where accepted_at is null order by email');
    expect(await pending('it@x.com')).toEqual([{ email: 'admin2@x.com' }, { email: 'pending@x.com' }]);
    expect(await pending('comm@x.com')).toEqual([{ email: 'pending@x.com' }]);
    expect(await pending('co@x.com')).toEqual([{ email: 'pending@x.com' }]);
    expect(await pending('mgr@x.com')).toEqual([]);
  });

  it('shows the league and its audit log to members, admin-only actions to admins', async () => {
    await setupLeague();
    await invite('it@x.com', 'admin2@x.com', null, true);
    expect(await as('mgr@x.com', 'select name from leagues')).toEqual([{ name: 'Dynasty league' }]);
    const actions = (user: string) => as<{ action: string }>(user, 'select action from audit_log').then(rows => rows.length);
    expect(await actions('mgr@x.com')).toBe(6); // three invites, three joins
    expect(await actions('it@x.com')).toBe(8);  // plus the admin's own join and the admin invite
    expect(await as('mgr@x.com', 'select email from site_admins')).toEqual([]);
  });

  it('hides league data from visitors', async () => {
    await setupLeague();
    await expect(as(null, 'select * from members')).rejects.toThrow('permission denied');
    await expect(as(null, 'select * from invites')).rejects.toThrow('permission denied');
  });
});

describe('player sync', () => {
  const row = { id: '1', gsis_id: '00-1', espn_id: '9', yahoo_id: '7', name: 'A Player', position: 'WR', nfl_team: 'KC',
    status: 'Active', injury_status: null, birth_date: '2000-01-02', years_exp: 3, college: 'Iowa', active: true };
  const sync = (rows: object[]) => asService<{ n: number }>('select public.sync_players($1) as n', [JSON.stringify(rows)]).then(r => r[0].n);

  it('adds players, then counts only real changes', async () => {
    expect(await sync([row, { ...row, id: '2', name: 'B Player' }])).toBe(2);
    expect(await sync([row])).toBe(0);
    expect(await sync([{ ...row, nfl_team: 'BUF' }])).toBe(1);
    expect(await as(null, 'select id, nfl_team from players order by id')).toEqual([{ id: '1', nfl_team: 'BUF' }, { id: '2', nfl_team: 'KC' }]);
  });

  it('lets only the service role sync', async () => {
    await expect(as(null, `select public.sync_players('[]')`)).rejects.toThrow('permission denied');
    await setupLeague();
    await expect(as('it@x.com', `select public.sync_players('[]')`)).rejects.toThrow('permission denied');
    await expect(as('it@x.com', `insert into players (id, name, position, active) values ('x', 'x', 'QB', true)`)).rejects.toThrow('permission denied');
  });
});
