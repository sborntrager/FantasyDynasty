-- League core: settings, 12 teams, team managers, roles, rosters and the commissioner's roster tools.

-- Settings -------------------------------------------------------------------------------------
-- Scoring is points per stat; yards are points per yard. Roster slots are counts.
alter table public.leagues
  add column scoring jsonb not null default '{"pass_yd": 0.04, "pass_td": 4, "pass_int": -1, "pass_2pt": 2,
    "rush_yd": 0.1, "rush_td": 6, "rush_2pt": 2, "rec": 1, "rec_yd": 0.1, "rec_td": 6, "rec_2pt": 2,
    "te_rec_bonus": 0, "ret_td": 6, "fum_lost": -2}',
  add column roster_slots jsonb not null default '{"QB": 1, "RB": 2, "WR": 3, "TE": 1, "FLEX": 1, "SUPERFLEX": 0,
    "BN": 15, "IR": 3, "TAXI": 0}';

create function private.check_settings(scoring jsonb, slots jsonb) returns void
language plpgsql immutable set search_path = '' as $$
declare
  scoring_keys text[] := array['pass_yd', 'pass_td', 'pass_int', 'pass_2pt', 'rush_yd', 'rush_td', 'rush_2pt',
    'rec', 'rec_yd', 'rec_td', 'rec_2pt', 'te_rec_bonus', 'ret_td', 'fum_lost'];
  slot_limits jsonb := '{"QB": 5, "RB": 6, "WR": 6, "TE": 4, "FLEX": 6, "SUPERFLEX": 3, "BN": 40, "IR": 10, "TAXI": 10}';
  k text;
  n numeric;
begin
  if jsonb_typeof(scoring) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(scoring) key)
       is distinct from (select array_agg(key order by key) from unnest(scoring_keys) key) then
    raise exception 'Scoring must list exactly these stats: %.', array_to_string(scoring_keys, ', ') using errcode = '22023';
  end if;
  foreach k in array scoring_keys loop
    if jsonb_typeof(scoring -> k) is distinct from 'number' or abs((scoring ->> k)::numeric) > 100 then
      raise exception 'Scoring for % must be a number from -100 to 100.', k using errcode = '22023';
    end if;
  end loop;

  if jsonb_typeof(slots) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(slots) key)
       is distinct from (select array_agg(key order by key) from jsonb_object_keys(slot_limits) key) then
    raise exception 'Roster slots must list exactly: QB, RB, WR, TE, FLEX, SUPERFLEX, BN, IR, TAXI.' using errcode = '22023';
  end if;
  for k in select key from jsonb_object_keys(slot_limits) key loop
    n := case when jsonb_typeof(slots -> k) = 'number' then (slots ->> k)::numeric end;
    if n is null or n <> trunc(n) or n < 0 or n > (slot_limits ->> k)::numeric then
      raise exception '% slots must be a whole number from 0 to %.', k, slot_limits ->> k using errcode = '22023';
    end if;
  end loop;
  if (select sum(value::numeric) from jsonb_each_text(slots) where key in ('QB', 'RB', 'WR', 'TE', 'FLEX', 'SUPERFLEX')) < 1 then
    raise exception 'A lineup needs at least one starting slot.' using errcode = '22023';
  end if;
end;
$$;

-- Teams, managers, rosters ---------------------------------------------------------------------

create table public.teams (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  name text not null check (char_length(name) between 1 and 40 and name = btrim(name)),
  created_at timestamptz not null default now(),
  unique (league_id, name)
);
insert into public.teams (league_id, name)
select l.id, 'Team ' || n from public.leagues l cross join generate_series(1, 12) n order by n;

-- A member manages at most one team, and a team has at most one manager.
alter table public.members
  add column team_id bigint references public.teams on delete set null,
  add column display_name text check (char_length(display_name) between 1 and 30 and display_name = btrim(display_name));
create unique index members_one_per_team on public.members (team_id) where team_id is not null;

create type public.roster_status as enum ('active', 'ir', 'taxi');

-- A player is on at most one team per league.
create table public.roster_spots (
  league_id bigint not null references public.leagues on delete cascade,
  player_id text not null references public.players,
  team_id bigint not null references public.teams on delete cascade,
  status public.roster_status not null default 'active',
  acquired_at timestamptz not null default now(),
  primary key (league_id, player_id)
);
create index roster_spots_team on public.roster_spots (team_id);

-- Last run of each scheduled job, for the site admins' health check.
create table public.job_runs (
  job text primary key,
  finished_at timestamptz not null default now(),
  detail jsonb not null default '{}'
);

-- Helpers --------------------------------------------------------------------------------------

create function private.the_league() returns bigint
language sql stable security definer set search_path = '' as $$
  select min(id) from public.leagues;
$$;

create function private.log(league bigint, action text, details jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.audit_log (league_id, actor, action, details) values (league, (select auth.uid()), action, details);
$$;

create function private.require_can_manage(league bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.can_manage(league) then
    raise exception 'Only the commissioner, a co-commissioner or a site admin can do that.' using errcode = '42501';
  end if;
end;
$$;

create function private.team_name(team bigint) returns text
language sql stable security definer set search_path = '' as $$
  select name from public.teams where id = team;
$$;

create function private.member_label(member uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(display_name, email) from public.members where user_id = member;
$$;

-- Fails when a team holds more players than its roster slots allow.
create function private.check_roster_room(team bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  slots jsonb := (select l.roster_slots from public.teams t join public.leagues l on l.id = t.league_id where t.id = team);
  active_limit integer := (select sum(value::integer) from jsonb_each_text(slots) where key not in ('IR', 'TAXI'));
  counts record;
begin
  select count(*) filter (where status = 'active') as active,
         count(*) filter (where status = 'ir') as ir,
         count(*) filter (where status = 'taxi') as taxi
    into counts from public.roster_spots where team_id = team;
  if counts.active > active_limit then
    raise exception '% would have % active players; the limit is %.', private.team_name(team), counts.active, active_limit using errcode = '23514';
  end if;
  if counts.ir > (slots ->> 'IR')::integer then
    raise exception '% would have % players on IR; the limit is %.', private.team_name(team), counts.ir, slots ->> 'IR' using errcode = '23514';
  end if;
  if counts.taxi > (slots ->> 'TAXI')::integer then
    raise exception '% would have % players on the taxi squad; the limit is %.', private.team_name(team), counts.taxi, slots ->> 'TAXI' using errcode = '23514';
  end if;
end;
$$;

-- Settings -------------------------------------------------------------------------------------

create function public.update_league(new_name text, new_scoring jsonb, new_slots jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
  changes jsonb;
begin
  perform private.require_can_manage(league.id);
  if char_length(btrim(coalesce(new_name, ''))) not between 1 and 60 then
    raise exception 'The league name must be 1 to 60 characters.' using errcode = '22023';
  end if;
  perform private.check_settings(new_scoring, new_slots);

  -- Record only what changed, as [old, new] pairs.
  select coalesce(jsonb_object_agg(key, jsonb_build_array(old_value, new_value)), '{}') into changes from (
    select 'name' as key, to_jsonb(league.name) as old_value, to_jsonb(btrim(new_name)) as new_value
    union all select key, league.scoring -> key, value from jsonb_each(new_scoring)
    union all select key, league.roster_slots -> key, value from jsonb_each(new_slots)
  ) c where old_value is distinct from new_value;
  if changes = '{}' then
    return;
  end if;

  update public.leagues set name = btrim(new_name), scoring = new_scoring, roster_slots = new_slots where id = league.id;
  perform private.log(league.id, 'settings changed', changes);
end;
$$;

-- Teams and members ----------------------------------------------------------------------------

create function public.rename_team(team bigint, new_name text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := (select league_id from public.teams where id = team);
  old_name text := private.team_name(team);
  cleaned text := btrim(coalesce(new_name, ''));
begin
  if league is null then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  if not (private.can_manage(league)
          or exists (select 1 from public.members m where m.user_id = (select auth.uid()) and m.team_id = team)) then
    raise exception 'Only this team''s manager or the commissioner can rename it.' using errcode = '42501';
  end if;
  if char_length(cleaned) not between 1 and 40 then
    raise exception 'Team names must be 1 to 40 characters.' using errcode = '22023';
  end if;
  if cleaned = old_name then
    return;
  end if;
  if exists (select 1 from public.teams t where t.league_id = league and t.id <> team and lower(t.name) = lower(cleaned)) then
    raise exception 'Another team already has that name.' using errcode = '23505';
  end if;
  update public.teams set name = cleaned where id = team;
  perform private.log(league, 'team renamed', jsonb_build_object('from', old_name, 'to', cleaned));
end;
$$;

-- Hands a team to a league member, or leaves it without a manager when manager is null.
create function public.set_team_manager(team bigint, manager uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := (select league_id from public.teams where id = team);
begin
  if league is null then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(league);
  if manager is not null and not exists (select 1 from public.members m where m.league_id = league and m.user_id = manager) then
    raise exception 'That person is not in the league.' using errcode = 'P0002';
  end if;
  update public.members m set team_id = null where m.team_id = team;
  if manager is not null then
    update public.members m set team_id = team where m.league_id = league and m.user_id = manager;
  end if;
  perform private.log(league, 'manager assigned', jsonb_build_object('team', private.team_name(team), 'manager', private.member_label(manager)));
end;
$$;

-- The commissioner or a site admin changes roles. Making someone commissioner hands the role over:
-- the previous commissioner becomes a manager.
create function public.set_member_role(member uuid, new_role public.league_role) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  old_role public.league_role := (select role from public.members m where m.league_id = league and m.user_id = member);
  admin boolean := private.is_site_admin();
begin
  if old_role is null then
    raise exception 'That person is not in the league.' using errcode = 'P0002';
  end if;
  if not (admin or private.role_in(league) = 'commissioner') then
    raise exception 'Only the commissioner or a site admin can change roles.' using errcode = '42501';
  end if;
  if member = (select auth.uid()) and not admin then
    raise exception 'You can''t change your own role. To hand over the league, make someone else commissioner.' using errcode = '42501';
  end if;
  if old_role = new_role then
    return;
  end if;
  if new_role = 'commissioner' then
    update public.members m set role = 'manager' where m.league_id = league and m.role = 'commissioner';
  end if;
  update public.members m set role = new_role where m.league_id = league and m.user_id = member;
  perform private.log(league, 'role changed', jsonb_build_object('member', private.member_label(member), 'from', old_role, 'to', new_role));
end;
$$;

-- Removes someone from the league. Their team and roster stay, without a manager.
create function public.remove_member(member uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  target public.members := (select m from public.members m where m.league_id = league and m.user_id = member);
begin
  perform private.require_can_manage(league);
  if target.user_id is null then
    raise exception 'That person is not in the league.' using errcode = 'P0002';
  end if;
  if member = (select auth.uid()) then
    raise exception 'You can''t remove yourself.' using errcode = '42501';
  end if;
  if target.role = 'commissioner' then
    raise exception 'Make someone else commissioner before removing this person.' using errcode = '42501';
  end if;
  if target.role = 'co_commissioner' and not (private.is_site_admin() or private.role_in(league) = 'commissioner') then
    raise exception 'Only the commissioner or a site admin can remove a co-commissioner.' using errcode = '42501';
  end if;
  delete from public.members m where m.league_id = league and m.user_id = member;
  perform private.log(league, 'member removed', jsonb_build_object(
    'member', coalesce(target.display_name, target.email), 'role', target.role, 'team', private.team_name(target.team_id)));
end;
$$;

create function public.set_display_name(new_name text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  cleaned text := nullif(btrim(coalesce(new_name, '')), '');
begin
  if char_length(cleaned) > 30 then
    raise exception 'Names can be up to 30 characters.' using errcode = '22023';
  end if;
  update public.members m set display_name = cleaned where m.user_id = (select auth.uid());
  if not found then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
end;
$$;

-- Commissioner roster tools --------------------------------------------------------------------

create function public.roster_add(team bigint, player_ids text[], new_status public.roster_status default 'active') returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := (select league_id from public.teams where id = team);
  problem text;
begin
  if league is null then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(league);
  if coalesce(cardinality(player_ids), 0) = 0 then
    raise exception 'Pick at least one player.' using errcode = '22023';
  end if;
  select string_agg(x, ', ') into problem from unnest(player_ids) x where not exists (select 1 from public.players p where p.id = x);
  if problem is not null then
    raise exception 'Unknown player IDs: %.', problem using errcode = 'P0002';
  end if;
  select string_agg(p.name || ' (' || t.name || ')', ', ' order by p.name) into problem
    from public.roster_spots r join public.players p on p.id = r.player_id join public.teams t on t.id = r.team_id
    where r.league_id = league and r.player_id = any(player_ids);
  if problem is not null then
    raise exception 'Already on a team: %.', problem using errcode = '23505';
  end if;

  insert into public.roster_spots (league_id, player_id, team_id, status)
  select distinct league, x, team, new_status from unnest(player_ids) x;
  perform private.check_roster_room(team);
  perform private.log(league, 'players added', jsonb_build_object('team', private.team_name(team), 'status', new_status,
    'players', (select jsonb_agg(p.name order by p.name) from public.players p where p.id = any(player_ids))));
end;
$$;

-- Moves a rostered player to another team and/or changes their status (active, IR, taxi).
create function public.roster_update(player text, team bigint, new_status public.roster_status) returns void
language plpgsql security definer set search_path = '' as $$
declare
  spot public.roster_spots := (select r from public.roster_spots r where r.league_id = private.the_league() and r.player_id = player);
begin
  if spot.player_id is null then
    raise exception 'That player isn''t on a team.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(spot.league_id);
  if not exists (select 1 from public.teams t where t.id = team and t.league_id = spot.league_id) then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  if spot.team_id = team and spot.status = new_status then
    return;
  end if;
  update public.roster_spots r
    set team_id = team, status = new_status, acquired_at = case when team <> spot.team_id then now() else r.acquired_at end
    where r.league_id = spot.league_id and r.player_id = player;
  perform private.check_roster_room(team);
  perform private.log(spot.league_id, 'player moved', jsonb_build_object(
    'player', (select name from public.players where id = player),
    'from', private.team_name(spot.team_id), 'to', private.team_name(team), 'from_status', spot.status, 'to_status', new_status));
end;
$$;

create function public.roster_drop(player_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  dropped jsonb;
begin
  perform private.require_can_manage(league);
  with gone as (
    delete from public.roster_spots r where r.league_id = league and r.player_id = any(player_ids) returning r.player_id, r.team_id
  )
  select jsonb_agg(jsonb_build_object('player', p.name, 'team', t.name) order by t.name, p.name) into dropped
    from gone g join public.players p on p.id = g.player_id join public.teams t on t.id = g.team_id;
  if dropped is null then
    raise exception 'None of those players are on a team.' using errcode = 'P0002';
  end if;
  perform private.log(league, 'players dropped', jsonb_build_object('players', dropped));
end;
$$;

-- Scheduled jobs -------------------------------------------------------------------------------

create function public.record_job_run(job text, detail jsonb default '{}') returns void
language sql security invoker set search_path = '' as $$
  insert into public.job_runs as j (job, finished_at, detail) values (job, now(), detail)
  on conflict (job) do update set finished_at = now(), detail = excluded.detail;
$$;

-- Row-level security and grants ----------------------------------------------------------------

alter table public.teams enable row level security;
alter table public.roster_spots enable row level security;
alter table public.job_runs enable row level security;

create policy "league members read teams" on public.teams
  for select to authenticated using (private.can_read(league_id));
create policy "league members read rosters" on public.roster_spots
  for select to authenticated using (private.can_read(league_id));
create policy "site admins read job runs" on public.job_runs
  for select to authenticated using (private.is_site_admin());

revoke all on public.teams, public.roster_spots, public.job_runs from anon, authenticated;
grant select on public.teams, public.roster_spots, public.job_runs to authenticated;
grant all on public.teams, public.roster_spots, public.job_runs to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint)
  to authenticated;

revoke all on function public.update_league(text, jsonb, jsonb), public.rename_team(bigint, text),
  public.set_team_manager(bigint, uuid), public.set_member_role(uuid, public.league_role), public.remove_member(uuid),
  public.set_display_name(text), public.roster_add(bigint, text[], public.roster_status),
  public.roster_update(text, bigint, public.roster_status), public.roster_drop(text[]), public.record_job_run(text, jsonb)
  from public, anon, authenticated;
grant execute on function public.update_league(text, jsonb, jsonb), public.rename_team(bigint, text),
  public.set_team_manager(bigint, uuid), public.set_member_role(uuid, public.league_role), public.remove_member(uuid),
  public.set_display_name(text), public.roster_add(bigint, text[], public.roster_status),
  public.roster_update(text, bigint, public.roster_status), public.roster_drop(text[])
  to authenticated;
grant execute on function public.record_job_run(text, jsonb) to service_role;
