// Local test backend: try the league pages without touching the real Supabase project.
//
// Open the dev server with ?fake (http://localhost:5173/?fake). The real migrations run in an in-browser
// Postgres (PGlite), and the site's Auth and Data API requests are answered from it, so row-level security
// and every database rule apply as they do live. The data resets on each page load.
//
// Accounts: admin@example.com (site admin), commish@example.com, co@example.com, manager1@example.com
// through manager9@example.com. Any password works; emailed codes are 123456. newbie@example.com is invited
// but has no account yet.
//
// A few players start on waivers, with a claim, a trade offer to the commissioner and a trade under review.
// The 2026 season is made up: weeks 1–14 played, week 15 under way (some games final, some live, some later),
// with a schedule, week 1 lineups that carry over, and stat lines scaled to each player's projection.
// Week 15 is the first round of the 6-team playoffs.
// Week 16 falls on a real NFL weekend, and its Sunday Battle draft starts two minutes after the page loads.
// To skip ahead to the next waiver run, the end of trade reviews and the end of the pick on the clock, run
// `await fakeBackend.runDue()` in the console.
//
// ?fake=draft, ?fake=week9, ?fake=playoffs, ?fake=end and ?fake=next open the season rehearsal's saved league
// instead (real 2026 stats):
// the same accounts, with manager1@example.com through manager10@example.com running teams 3 to 12.
import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { PlayerSnapshot } from '../src/data';
import { model, rankPlayers } from '../src/research/model';
import { MIGRATIONS, SUPABASE_STUB } from '../supabase/local';

const PROJECT = import.meta.env.VITE_SUPABASE_URL as string;
const CODE = '123456';
const realFetch = window.fetch.bind(window);
const userId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ?fake=draft, ?fake=week9, ?fake=playoffs, ?fake=end or ?fake=next opens a database saved by the season rehearsal (npm run rehearsal)
// instead, with the clock set to the moment it was saved.
const snapshot = new URLSearchParams(location.search).get('fake');
const saved = snapshot ? await openSnapshot(snapshot) : undefined;
const db = saved ? new PGlite({ loadDataDir: saved }) : new PGlite();
const ready = saved ? db.waitReady : setUp();

async function openSnapshot(name: string) {
  const file = (path: string) => realFetch(`/dev/rehearsal-data/${name}.${path}`).then(r => {
    if (!r.ok) throw new Error(`No rehearsal snapshot “${name}”: run npm run rehearsal first.`);
    return r;
  });
  const { at } = await (await file('json')).json() as { at: string };
  // Everything that reads the time, the database included, sees the saved moment, then time runs on.
  const RealDate = Date;
  const offset = Date.parse(at) - RealDate.now();
  const now = () => RealDate.now() + offset;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args) => (args.length ? Reflect.construct(target, args) : new target(now())),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
  });
  return (await file('tar.gz')).blob();
}

async function setUp() {
  await db.exec(SUPABASE_STUB);
  for (const sql of MIGRATIONS) await db.exec(sql);

  const snapshot: PlayerSnapshot = await (await realFetch(`${import.meta.env.BASE_URL}data/players.json`)).json();
  // Research data has ages, not birthdays; January 1 of the matching year is close enough here.
  // Players 22 and younger stand in for the incoming rookie class (years_exp 0).
  await db.query(`insert into public.players (id, gsis_id, espn_id, yahoo_id, name, position, nfl_team, birth_date, college, years_exp, active)
    select id, gsis_id, espn_id, yahoo_id, name, position, nfl_team, birth_date, college, case when age <= 22 then 0 else 3 end, true
    from jsonb_to_recordset($1::jsonb)
      as r(id text, gsis_id text, espn_id text, yahoo_id text, name text, position text, nfl_team text, birth_date date, college text, age int)`,
  [JSON.stringify(snapshot.players.map(p => ({ id: p.id, gsis_id: p.gsis, espn_id: p.espn, yahoo_id: p.yahoo, name: p.n, position: p.p,
    nfl_team: p.t, birth_date: `${new Date().getFullYear() - p.age}-01-01`, college: null, age: p.age })))]);

  const people: [string, string | null, boolean, string][] = [
    ['admin@example.com', null, true, 'IT'],
    ['commish@example.com', 'commissioner', false, 'Commish'],
    ['co@example.com', 'co_commissioner', false, 'Co'],
    ...Array.from({ length: 9 }, (_, i): [string, string, boolean, string] => [`manager${i + 1}@example.com`, 'manager', false, `Manager ${i + 1}`]),
  ];
  for (const [i, [email, role, admin, name]] of people.entries()) {
    await db.query(`insert into public.invites (email, league_id, role, site_admin) values ($1, case when $2::league_role is null then null else 1 end, $2, $3)`, [email, role, admin]);
    await db.transaction(async tx => {
      await tx.exec('set local role supabase_auth_admin');
      await tx.query('insert into auth.users (id, email) values ($1, $2)', [userId(i + 1), email]);
    });
    await db.query('update public.members set display_name = $2, team_id = case when $3 > 0 then $3 end where user_id = $1', [userId(i + 1), name, i]);
  }
  await db.exec(`
    update public.teams set name = 'Hard Knocks' where id = 1;
    update public.teams set name = 'Waiver Wire Warriors' where id = 2;
    insert into public.invites (email, league_id, role) values ('newbie@example.com', 1, 'manager');
    insert into public.job_runs (job, detail) values ('player sync', '{"players": 708, "changed": 12}');`);

  // Deal the top 168 rated players round-robin: 14 per team.
  const ranked = rankPlayers(snapshot.players).map(r => r.p.id);
  await db.query(`insert into public.roster_spots (league_id, player_id, team_id)
    select 1, id, 1 + (n - 1) % 12 from unnest($1::text[]) with ordinality as r(id, n)`, [ranked.slice(0, 168)]);

  // Some moves, made the way the site makes them. Team n's players are ranked[n - 1], ranked[n + 11], ...
  const player = (team: number, nth: number) => ranked[team - 1 + 12 * nth];
  await asUser(4, `select public.add_player($1, $2)`, [ranked[168], player(3, 13)]);
  await asUser(5, `select public.drop_player($1)`, [player(4, 12)]);
  await asUser(2, `select public.claim_player($1)`, [player(3, 13)]);
  await asUser(4, `select public.propose_trade(1, $1, array[(select id from public.draft_picks where original_team = 3 and season = 2027 and round = 2)],
    $2, '{}', 'Upgrade at receiver?')`, [[player(3, 1)], [player(1, 2)]]);
  await asUser(6, `select public.propose_trade(6, $1, '{}', $2, '{}')`, [[player(5, 3)], [player(6, 4)]]);
  await asUser(7, `select public.accept_trade((select max(id) from public.trades))`);
  await seedSeason(snapshot, ranked.slice(0, 168));
  await seedBattle();
}

/** A made-up 2026 NFL season with stats for rostered players, the league schedule and week 1 lineups. */
async function seedSeason(snapshot: PlayerSnapshot, rostered: string[]) {
  const codes = [...new Set(snapshot.players.map(p => p.t).filter(Boolean))].sort();
  if (codes.length % 2) codes.pop();
  const now = Date.now();
  const hour = 3_600_000;
  const games: { id: string; week: number; home: string; away: string; status: string; [key: string]: unknown }[] = [];
  for (let week = 1; week <= 18; week++) {
    const rest = codes.slice(1);
    const rotation = [codes[0], ...rest.slice((week - 1) % rest.length), ...rest.slice(0, (week - 1) % rest.length)];
    for (let i = 0; i < codes.length / 2; i++) {
      const kickoff = week < 15 ? now - (15 - week) * 168 * hour : week === 15 ? now + [-5, -1, 3][i % 3] * hour : now + (week - 15) * 168 * hour;
      const status = kickoff <= now - 4 * hour ? 'final' : kickoff <= now ? 'in_progress' : 'scheduled';
      const score = (n: number) => (status === 'scheduled' ? null : 10 + (n % 25));
      games.push({ id: `g${week}-${i}`, season: 2026, week, home: rotation[i], away: rotation[codes.length - 1 - i],
        kickoff: new Date(kickoff).toISOString(), status, home_score: score(week * 7 + i * 3), away_score: score(week * 5 + i * 11),
        detail: status === 'final' ? 'Final' : status === 'in_progress' ? 'Q3 7:12' : null });
    }
  }
  await db.query('select public.sync_games($1)', [JSON.stringify(games)]);

  // Stat lines around each player's model projection; live games count half.
  const random = (seed: number) => { const x = Math.sin(seed) * 10000; return x - Math.floor(x); };
  const byId = new Map(snapshot.players.map(p => [p.id, p]));
  const lines = [];
  for (const id of rostered) {
    const p = byId.get(id)!;
    const ppg = model(p).projected[0];
    for (const g of games.filter(g => g.status !== 'scheduled' && (g.home === p.t || g.away === p.t))) {
      const seed = Number(id) * 31 + g.week;
      const f = ppg * (g.status === 'in_progress' ? 0.5 : 1) * (0.4 + 1.2 * random(seed));
      const td = (chance: number) => (random(seed + 7) < chance ? 1 : 0);
      const stats = p.p === 'QB' ? { pass_yd: Math.round(f * 12), pass_td: Math.round(f / 8), pass_int: td(0.3), rush_yd: Math.round(f) }
        : p.p === 'RB' ? { rush_yd: Math.round(f * 4), rush_td: td(0.35), rec: Math.round(f / 6), rec_yd: Math.round(f * 1.5) }
          : { rec: Math.round(f / 3), rec_yd: Math.round(f * 5), rec_td: td(0.3) };
      lines.push({ season: 2026, week: g.week, espn_id: p.espn, gsis_id: p.gsis, stats });
    }
  }
  await db.query(`select public.sync_stats($1, 'nflverse')`, [JSON.stringify(lines)]);

  // The commissioner makes the schedule and sets every team's week 1 lineup from its best projected players.
  await asUser(2, 'select public.generate_schedule(2026)');
  const { rows: spots } = await db.query<{ team_id: number; player_id: string }>(`select team_id::int, player_id from public.roster_spots where status = 'active'`);
  for (let team = 1; team <= 12; team++) {
    const pool = spots.filter(s => s.team_id === team).map(s => byId.get(s.player_id)!).filter(Boolean)
      .sort((a, b) => model(b).projected[0] - model(a).projected[0]);
    const take = (fits: (pos: string) => boolean) => {
      const i = pool.findIndex(p => fits(p.p));
      return i < 0 ? null : pool.splice(i, 1)[0].id;
    };
    const starters = { QB: [take(p => p === 'QB')], RB: [take(p => p === 'RB'), take(p => p === 'RB')],
      WR: [take(p => p === 'WR'), take(p => p === 'WR'), take(p => p === 'WR')], TE: [take(p => p === 'TE')],
      FLEX: [take(p => p !== 'QB')] };
    await asUser(2, 'select public.set_lineup($1, 2026, 1, $2)', [team, JSON.stringify(starters)]);
  }
  // The scheduled job seeds the playoffs: week 15 is the first round.
  await db.query('select private.update_playoffs(1)');
}

/**
 * Week 16 on a real NFL weekend: a Thursday game, a Monday game and the rest on the coming Sunday. Its Sunday
 * Battle has four teams in (Hard Knocks, and the teams of manager1 to manager3), and the draft starts two
 * minutes after the page loads. Teams with no draft room open are picked for, so sign in as one of them to pick.
 */
async function seedBattle() {
  await db.exec(`
    with day as (
      select (date_trunc('week', now() at time zone 'America/New_York'))::date + 6 as this_sunday,
             (now() at time zone 'America/New_York')::date as today
    ), s as (
      select case when this_sunday - today >= 4 then this_sunday else this_sunday + 7 end as sunday from day
    ), games as (
      select g.id, row_number() over (order by g.id) as n from public.nfl_games g where g.season = 2026 and g.week = 16
    )
    update public.nfl_games g set kickoff = ((s.sunday + case x.n when 1 then -3 when 2 then 1 else 0 end)
        + case when x.n <= 2 then time '20:15' when x.n = 3 then time '20:20' when x.n % 2 = 0 then time '13:00' else time '16:25' end)
        at time zone 'America/New_York'
    from s, games x where g.id = x.id;`);
  for (const n of [2, 4, 5, 6]) await asUser(n, 'select public.join_battle(16)');
  await db.exec(`update public.battles set draft_at = now() + interval '2 minutes'`);
}

/** Runs SQL as fake account n, as the Data API would. */
function asUser(n: number, sql: string, params: unknown[] = []) {
  return db.transaction(async tx => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId(n)]);
    await tx.exec('set local role authenticated');
    await tx.query(sql, params);
  });
}

// For trying waiver runs and trade reviews without waiting.
Object.assign(window, {
  fakeBackend: {
    async runDue() {
      await ready;
      await db.exec(`update public.waivers set until = now() - interval '1 second';
        update public.trades set review_ends = now() - interval '1 second' where status = 'review';
        update public.drafts set deadline = now() - interval '1 second' where status = 'live' and deadline is not null;`);
      return (await db.query<{ r: unknown }>('select public.run_due() as r')).rows[0].r;
    },
  },
});

// Auth ------------------------------------------------------------------------------------------

type Account = { id: string; email: string };

const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const authUser = (a: Account) => ({ id: a.id, aud: 'authenticated', role: 'authenticated', email: a.email,
  app_metadata: { provider: 'email' }, user_metadata: {}, created_at: '2026-12-01T00:00:00Z' });
function session(a: Account) {
  const expires = Math.floor(Date.now() / 1000) + 3600;
  return { access_token: `${encode({ alg: 'none' })}.${encode({ sub: a.id, email: a.email, role: 'authenticated', exp: expires })}.fake`,
    token_type: 'bearer', expires_in: 3600, expires_at: expires, refresh_token: a.id, user: authUser(a) };
}

/** The signed-in account's ID from a fake access token, or null for visitors. */
function caller(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!token.endsWith('.fake')) return null;
  return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub as string;
}

async function account(where: 'id' | 'email', value: string) {
  const { rows } = await db.query<Account>(`select id, email from auth.users where ${where === 'id' ? 'id = $1::uuid' : 'lower(email) = lower($1)'}`, [value]);
  return rows[0] as Account | undefined;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const authError = (status: number, code: string, msg: string) => json({ code: status, error_code: code, msg }, status);

async function auth(path: string, url: URL, request: Request, body: Record<string, string>) {
  if (path === 'token') {
    const found = url.searchParams.get('grant_type') === 'refresh_token' ? await account('id', body.refresh_token) : await account('email', body.email);
    return found ? json(session(found)) : authError(400, 'invalid_credentials', 'Invalid login credentials');
  }
  if (path === 'otp') {
    if (await account('email', body.email)) return json({});
    try {
      await db.transaction(async tx => {
        await tx.exec('set local role supabase_auth_admin');
        await tx.query('insert into auth.users (email) values (lower($1))', [body.email]);
      });
      return json({});
    } catch {
      return authError(500, 'unexpected_failure', 'Database error saving new user');
    }
  }
  if (path === 'verify') {
    const found = await account('email', body.email);
    return found && body.token === CODE ? json(session(found)) : authError(403, 'otp_expired', 'Token has expired or is invalid');
  }
  if (path === 'user') {
    const found = await account('id', caller(request) ?? '00000000-0000-0000-0000-000000000000');
    return found ? json(authUser(found)) : authError(401, 'bad_jwt', 'Invalid token');
  }
  if (path === 'logout') return new Response(null, { status: 204 });
  return authError(404, 'not_found', `The local test backend doesn't handle /auth/v1/${path}`);
}

// Data API --------------------------------------------------------------------------------------

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw Object.assign(new Error(`Unsupported name: ${name}`), { code: 'PGRST100' });
  return `"${name}"`;
};
const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

function filters(params: URLSearchParams, values: unknown[]) {
  const where: string[] = [];
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    const [op, ...rest] = raw.split('.');
    const value = rest.join('.');
    const column = ident(key);
    if (op in COMPARE) {
      values.push(value);
      where.push(`${column} ${COMPARE[op]} $${values.length}`);
    } else if (op === 'is' && ['null', 'true', 'false'].includes(value)) {
      where.push(`${column} is ${value}`);
    } else if (op === 'in') {
      values.push(value.replace(/^\(|\)$/g, ''));
      where.push(`${column}::text = any(string_to_array($${values.length}, ','))`);
    } else if (op === 'ilike') {
      values.push(value.replace(/\*/g, '%'));
      where.push(`${column} ilike $${values.length}`);
    } else {
      throw Object.assign(new Error(`The local test backend doesn't support the filter ${key}=${raw}`), { code: 'PGRST100' });
    }
  }
  return where.length ? ` where ${where.join(' and ')}` : '';
}

async function select(tx: Transaction, table: string, params: URLSearchParams, request: Request) {
  const values: unknown[] = [];
  const columns = (params.get('select') ?? '*') === '*' ? '*' : params.get('select')!.split(',').map(c => ident(c.trim())).join(', ');
  const from = ` from public.${ident(table)}${filters(params, values)}`;
  const order = params.get('order')?.split(',').map(part => {
    const [column, direction = 'asc', nulls] = part.split('.');
    return `${ident(column)} ${direction === 'desc' ? 'desc' : 'asc'}${nulls === 'nullsfirst' ? ' nulls first' : nulls === 'nullslast' ? ' nulls last' : ''}`;
  }).join(', ');
  const limit = Number(params.get('limit') ?? 1000);
  const offset = Number(params.get('offset') ?? 0);
  const { rows } = await tx.query<{ rows: Record<string, unknown>[] }>(
    `select coalesce(json_agg(q), '[]') as rows from (select ${columns}${from}${order ? ` order by ${order}` : ''} limit ${limit} offset ${offset}) q`, values);
  const result = rows[0].rows;
  const total = request.headers.get('prefer')?.includes('count=exact')
    ? (await tx.query<{ n: number }>(`select count(*)::int as n${from}`, values)).rows[0].n : '*';
  const range = { 'content-range': `${result.length ? `${offset}-${offset + result.length - 1}` : '*'}/${total}` };
  if (request.headers.get('accept')?.includes('vnd.pgrst.object')) {
    return result.length === 1 ? json(result[0], 200, range)
      : json({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: null, hint: null }, 406);
  }
  return json(result, 200, range);
}

async function rpc(tx: Transaction, name: string, args: Record<string, unknown>) {
  const { rows } = await tx.query<{ names: string[] | null; types: string[]; returns: string; set: boolean }>(`
    select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes::oid[]) t) as types,
           format_type(p.prorettype, null) as returns, p.proretset as set
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`, [name]);
  if (!rows.length) return json({ code: 'PGRST202', message: `Could not find the function public.${name}`, details: null, hint: null }, 404);
  const { names, types, returns, set } = rows[0];
  const values: unknown[] = [];
  const parts = Object.entries(args).map(([key, value]) => {
    const type = types[(names ?? []).indexOf(key)];
    if (!type) throw Object.assign(new Error(`public.${name} has no argument ${key}`), { code: 'PGRST202' });
    if (type === 'jsonb' || type === 'json') {
      values.push(JSON.stringify(value));
      return `${ident(key)} => $${values.length}::jsonb`;
    }
    if (type.endsWith('[]')) {
      values.push(JSON.stringify(value ?? []));
      return `${ident(key)} => array(select jsonb_array_elements_text($${values.length}::jsonb))::${type}`;
    }
    values.push(value === null || value === undefined ? null : String(value));
    return `${ident(key)} => $${values.length}::${type}`;
  });
  const call = `public.${ident(name)}(${parts.join(', ')})`;
  if (returns === 'void') {
    await tx.query(`select ${call}`, values);
    return new Response(null, { status: 204 });
  }
  if (set) return json((await tx.query<{ r: unknown }>(`select coalesce(json_agg(x), '[]') as r from ${call} x`, values)).rows[0].r);
  return json((await tx.query<{ r: unknown }>(`select to_json(${call}) as r`, values)).rows[0].r);
}

function dataError(error: unknown, signedIn: boolean) {
  const { code = 'XX000', message = String(error) } = error as { code?: string; message?: string };
  const status = code === '42501' ? (signedIn ? 403 : 401) : code === 'P0002' ? 404 : code === '23505' ? 409 : 400;
  return json({ code, message, details: null, hint: null }, status);
}

// Every request to the Supabase project goes to the local database instead.
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!request.url.startsWith(PROJECT)) return realFetch(input, init);
  await ready;
  const url = new URL(request.url);
  const text = ['GET', 'HEAD'].includes(request.method) ? '' : await request.text();
  const body = text ? JSON.parse(text) : {};
  const [, area, version, ...path] = url.pathname.split('/');
  if (area === 'auth' && version === 'v1') return auth(path.join('/'), url, request, body);
  if (area !== 'rest' || version !== 'v1') return json({ message: `The local test backend doesn't handle ${url.pathname}` }, 404);

  const user = caller(request);
  try {
    return await db.transaction(async tx => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user ?? '']);
      await tx.exec(`set local role ${user ? 'authenticated' : 'anon'}`);
      if (path[0] === 'rpc' && request.method === 'POST') return rpc(tx, path[1], body);
      if (path.length === 1 && request.method === 'GET') return select(tx, path[0], url.searchParams, request);
      return json({ code: 'PGRST100', message: `The local test backend doesn't handle ${request.method} ${url.pathname}`, details: null, hint: null }, 400);
    });
  } catch (error) {
    return dataError(error, !!user);
  }
};

await ready;
console.info(`Local test backend ready${snapshot ? ` (rehearsal snapshot “${snapshot}”, ${new Date().toString()})` : ''}. Sign in as commish@example.com with any password.`);
