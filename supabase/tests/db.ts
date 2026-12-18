import { PGlite, type Transaction } from '@electric-sql/pglite';
import { MIGRATIONS, SUPABASE_STUB } from '../local';

// Runs the real migrations in an in-process Postgres with stand-ins for Supabase's roles and auth.
// Accounts are created the way Supabase Auth does it, by its own database role inserting into auth.users.

// Migrated once per test file; each test gets its own copy.
let base: Promise<PGlite> | undefined;
async function migrated() {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const sql of MIGRATIONS) await db.exec(sql);
  return db;
}

export async function createDb() {
  base ??= migrated();
  const db = await (await base).clone();
  const ids: Record<string, string> = {};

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

  /** Site admin it@x.com, commissioner comm@x.com, co-commissioner co@x.com, manager mgr@x.com. */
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

  return { db, ids, as, asService, signUp, seedInvite, invite, setupLeague };
}

export type Db = Awaited<ReturnType<typeof createDb>>;
