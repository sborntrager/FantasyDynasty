-- Foundation: invites, league roles, site admins, NFL players and the audit log.
-- Every rule lives in this database. The site only reads tables and calls the public functions below.

create schema private; -- helpers and triggers; the Data API does not expose this schema

-- Tables ---------------------------------------------------------------------------------------

create table public.leagues (
  id bigint generated always as identity primary key,
  name text not null,
  created_at timestamptz not null default now()
);
insert into public.leagues (name) values ('Dynasty league'); -- renamed by the Yahoo import

create type public.league_role as enum ('commissioner', 'co_commissioner', 'manager');

create table public.members (
  league_id bigint not null references public.leagues on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  email text not null,
  role public.league_role not null,
  joined_at timestamptz not null default now(),
  primary key (league_id, user_id)
);
create index members_user on public.members (user_id);
create unique index members_one_commissioner on public.members (league_id) where role = 'commissioner';

-- IT super admins. Not tied to a team.
create table public.site_admins (
  user_id uuid primary key references auth.users on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

-- Only invited emails can create an account. The invite's role applies when they do.
-- An invite with no league role makes a site admin who is not in the league.
create table public.invites (
  email text primary key check (email = lower(btrim(email))),
  league_id bigint references public.leagues on delete cascade,
  role public.league_role,
  site_admin boolean not null default false,
  invited_by uuid references auth.users on delete set null,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  check ((league_id is null) = (role is null)),
  check (role is not null or site_admin)
);

create table public.audit_log (
  id bigint generated always as identity primary key,
  league_id bigint references public.leagues on delete cascade, -- null: site-level, visible to site admins only
  actor uuid references auth.users on delete set null,
  action text not null,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index audit_log_league on public.audit_log (league_id, created_at desc);

-- NFL players from Sleeper, offense only. Keyed by Sleeper ID (as in Dynasty Outlook);
-- GSIS and ESPN IDs join stats, Yahoo IDs match imported rosters.
create table public.players (
  id text primary key,
  gsis_id text,
  espn_id text,
  yahoo_id text,
  name text not null,
  position text not null check (position in ('QB', 'RB', 'WR', 'TE')),
  nfl_team text,
  status text,
  injury_status text,
  birth_date date,
  years_exp integer,
  college text,
  active boolean not null,
  updated_at timestamptz not null default now()
);
create index players_gsis on public.players (gsis_id);
create index players_espn on public.players (espn_id);
create index players_yahoo on public.players (yahoo_id);

-- Access helpers -------------------------------------------------------------------------------
-- Security definer so row-level policies can read members without triggering their own policies.

create function private.is_site_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.site_admins where user_id = (select auth.uid()));
$$;

create function private.role_in(league bigint) returns public.league_role
language sql stable security definer set search_path = '' as $$
  select role from public.members where league_id = league and user_id = (select auth.uid());
$$;

create function private.can_read(league bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.is_site_admin() or private.role_in(league) is not null;
$$;

create function private.can_manage(league bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.is_site_admin() or coalesce(private.role_in(league) in ('commissioner', 'co_commissioner'), false);
$$;

-- Who may hand out what: site admins anything; the commissioner managers and co-commissioners;
-- co-commissioners managers.
create function private.check_can_grant(league bigint, new_role public.league_role, new_site_admin boolean) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  mine public.league_role := private.role_in(league);
begin
  if (select auth.uid()) is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if private.is_site_admin() then
    return;
  end if;
  if new_site_admin or new_role is null or new_role = 'commissioner' then
    raise exception 'Only a site admin can invite a commissioner or a site admin.' using errcode = '42501';
  end if;
  if new_role = 'co_commissioner' and mine is distinct from 'commissioner' then
    raise exception 'Only the commissioner or a site admin can add a co-commissioner.' using errcode = '42501';
  end if;
  if mine is null or mine = 'manager' then
    raise exception 'Only the commissioner, a co-commissioner or a site admin can invite people.' using errcode = '42501';
  end if;
end;
$$;

-- Invites --------------------------------------------------------------------------------------

-- Applies an email's invite to an account. Returns false when the email has no invite.
create function private.apply_invite(account uuid, account_email text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  invite public.invites;
begin
  select * into invite from public.invites where email = lower(btrim(account_email));
  if not found then
    return false;
  end if;
  if invite.role is not null then
    insert into public.members (league_id, user_id, email, role)
    values (invite.league_id, account, invite.email, invite.role)
    on conflict do nothing;
  end if;
  if invite.site_admin then
    insert into public.site_admins (user_id, email) values (account, invite.email) on conflict do nothing;
  end if;
  update public.invites set accepted_at = now() where email = invite.email;
  insert into public.audit_log (league_id, actor, action, details)
  values (invite.league_id, account, 'joined',
          jsonb_build_object('email', invite.email, 'role', invite.role, 'site_admin', invite.site_admin));
  return true;
end;
$$;

create function private.on_account_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not private.apply_invite(new.id, new.email) then
    raise exception 'This email has not been invited to the league.' using errcode = '42501';
  end if;
  return null;
end;
$$;

create trigger on_account_created after insert on auth.users
  for each row execute function private.on_account_created();

create function public.add_invite(invite_email text, invite_role public.league_role default 'manager', make_admin boolean default false)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := (select min(id) from public.leagues);
  address text := lower(btrim(invite_email));
  pending public.invites;
  account uuid;
begin
  perform private.check_can_grant(league, invite_role, make_admin);
  if address !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  -- Replacing a pending invite needs the same rights as creating it.
  select * into pending from public.invites i where i.email = address and i.accepted_at is null;
  if found then
    perform private.check_can_grant(league, pending.role, pending.site_admin);
  end if;
  if invite_role = 'commissioner' and (
    exists (select 1 from public.members m where m.league_id = league and m.role = 'commissioner')
    or exists (select 1 from public.invites i where i.role = 'commissioner' and i.accepted_at is null and i.email <> address)
  ) then
    raise exception 'The league already has a commissioner.' using errcode = '23505';
  end if;
  select u.id into account from auth.users u where lower(u.email) = address;
  if invite_role is not null and exists (select 1 from public.members m where m.league_id = league and m.user_id = account) then
    raise exception 'That person is already in the league.' using errcode = '23505';
  end if;

  insert into public.invites (email, league_id, role, site_admin, invited_by)
  values (address, case when invite_role is not null then league end, invite_role, make_admin, (select auth.uid()))
  on conflict (email) do update
    set league_id = excluded.league_id, role = excluded.role, site_admin = excluded.site_admin,
        invited_by = excluded.invited_by, created_at = now(), accepted_at = null;
  insert into public.audit_log (league_id, actor, action, details)
  values (case when invite_role is not null then league end, (select auth.uid()), 'invited',
          jsonb_build_object('email', address, 'role', invite_role, 'site_admin', make_admin));

  -- Someone who already has an account (a site admin joining the league, say) gets the role now.
  if account is not null then
    perform private.apply_invite(account, address);
  end if;
end;
$$;

create function public.remove_invite(invite_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := (select min(id) from public.leagues);
  invite public.invites;
begin
  if not private.can_manage(league) then
    raise exception 'Only the commissioner, a co-commissioner or a site admin can remove invites.' using errcode = '42501';
  end if;
  select * into invite from public.invites i where i.email = lower(btrim(invite_email)) and i.accepted_at is null;
  if not found then
    raise exception 'No pending invite for that email.' using errcode = 'P0002';
  end if;
  perform private.check_can_grant(league, invite.role, invite.site_admin);
  delete from public.invites i where i.email = invite.email;
  insert into public.audit_log (league_id, actor, action, details)
  values (invite.league_id, (select auth.uid()), 'invite removed',
          jsonb_build_object('email', invite.email, 'role', invite.role, 'site_admin', invite.site_admin));
end;
$$;

-- Player sync ----------------------------------------------------------------------------------

-- Upserts players from the daily Sleeper sync. Returns how many rows were added or changed.
create function public.sync_players(rows jsonb) returns integer
language sql security invoker set search_path = '' as $$
  with changed as (
    insert into public.players as p
      (id, gsis_id, espn_id, yahoo_id, name, position, nfl_team, status, injury_status, birth_date, years_exp, college, active)
    select id, gsis_id, espn_id, yahoo_id, name, position, nfl_team, status, injury_status, birth_date, years_exp, college, active
    from jsonb_to_recordset(rows) as r(
      id text, gsis_id text, espn_id text, yahoo_id text, name text, position text, nfl_team text, status text,
      injury_status text, birth_date date, years_exp integer, college text, active boolean)
    on conflict (id) do update
      set gsis_id = excluded.gsis_id, espn_id = excluded.espn_id, yahoo_id = excluded.yahoo_id, name = excluded.name,
          position = excluded.position, nfl_team = excluded.nfl_team, status = excluded.status,
          injury_status = excluded.injury_status, birth_date = excluded.birth_date, years_exp = excluded.years_exp,
          college = excluded.college, active = excluded.active, updated_at = now()
      where (p.gsis_id, p.espn_id, p.yahoo_id, p.name, p.position, p.nfl_team, p.status, p.injury_status,
             p.birth_date, p.years_exp, p.college, p.active)
        is distinct from
            (excluded.gsis_id, excluded.espn_id, excluded.yahoo_id, excluded.name, excluded.position, excluded.nfl_team,
             excluded.status, excluded.injury_status, excluded.birth_date, excluded.years_exp, excluded.college, excluded.active)
    returning 1
  )
  select count(*)::integer from changed;
$$;

-- Row-level security and grants ----------------------------------------------------------------
-- Signed-in people read their own league. All writes go through the functions above.

alter table public.leagues enable row level security;
alter table public.members enable row level security;
alter table public.site_admins enable row level security;
alter table public.invites enable row level security;
alter table public.audit_log enable row level security;
alter table public.players enable row level security;

create policy "league members read their league" on public.leagues
  for select to authenticated using (private.can_read(id));
create policy "league members read the member list" on public.members
  for select to authenticated using (private.can_read(league_id));
create policy "you read your own admin row; admins read all" on public.site_admins
  for select to authenticated using (user_id = (select auth.uid()) or private.is_site_admin());
create policy "commissioners and admins read invites" on public.invites
  for select to authenticated using (private.is_site_admin() or (league_id is not null and private.can_manage(league_id)));
create policy "league members read the audit log" on public.audit_log
  for select to authenticated using (private.is_site_admin() or (league_id is not null and private.can_read(league_id)));
create policy "anyone reads players" on public.players
  for select to anon, authenticated using (true);

revoke all on all tables in schema public from anon, authenticated;
grant select on public.leagues, public.members, public.site_admins, public.invites, public.audit_log to authenticated;
grant select on public.players to anon, authenticated;
grant all on all tables in schema public to service_role;

revoke all on all functions in schema private from public;
grant usage on schema private to authenticated;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint)
  to authenticated;

revoke all on function public.add_invite(text, public.league_role, boolean), public.remove_invite(text),
  public.sync_players(jsonb) from public, anon, authenticated;
grant execute on function public.add_invite(text, public.league_role, boolean), public.remove_invite(text) to authenticated;
grant execute on function public.sync_players(jsonb) to service_role;
