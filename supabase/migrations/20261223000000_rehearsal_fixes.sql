-- Fixes from the season rehearsal (dev/rehearsal.test.ts).

-- Roster moves check only the place a player goes: a team over its active limit after the rookie draft can
-- move players to IR or the taxi squad to get under it.
create function private.check_status_room(team bigint, new_status public.roster_status) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  t public.teams := (select x from public.teams x where x.id = team);
  slots jsonb := (select l.roster_slots from public.leagues l where l.id = t.league_id);
  most integer := case new_status when 'active' then private.active_limit(t.league_id)
                                  when 'ir' then (slots ->> 'IR')::integer else (slots ->> 'TAXI')::integer end;
  n integer := (select count(*) from public.roster_spots r where r.team_id = team and r.status = new_status);
begin
  if n > most then
    raise exception '% would have % %; the limit is %.', t.name, n,
      case new_status when 'active' then 'active players' when 'ir' then 'players on IR' else 'players on the taxi squad' end, most
      using errcode = '23514';
  end if;
end;
$$;

create or replace function public.set_roster_status(player text, new_status public.roster_status) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  current_status public.roster_status := (select r.status from public.roster_spots r where r.team_id = mine and r.player_id = player);
  p public.players := (select x from public.players x where x.id = player);
begin
  if current_status is null then
    raise exception '% isn''t on your team.', coalesce(p.name, 'That player') using errcode = 'P0002';
  end if;
  if current_status = new_status then
    return;
  end if;
  if new_status = 'ir' and not (coalesce(p.injury_status, '') in ('IR', 'Out', 'PUP', 'NA')
                                or coalesce(p.status, '') in ('Injured Reserve', 'Physically Unable to Perform')) then
    raise exception 'Only players listed as Out, IR, PUP or NA can go on IR.' using errcode = '23514';
  end if;
  if new_status = 'taxi' and coalesce(p.years_exp, 99) > 1 then
    raise exception 'Only first- and second-year players can go on the taxi squad.' using errcode = '23514';
  end if;
  update public.roster_spots r set status = new_status where r.team_id = mine and r.player_id = player;
  perform private.check_status_room(mine, new_status);
end;
$$;

create or replace function public.roster_update(player text, team bigint, new_status public.roster_status) returns void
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
  perform private.check_status_room(team, new_status);
  perform private.log(spot.league_id, 'player moved', jsonb_build_object(
    'player', (select name from public.players where id = player),
    'from', private.team_name(spot.team_id), 'to', private.team_name(team), 'from_status', spot.status, 'to_status', new_status));
end;
$$;

-- A manager whose team is over the active limit gets it under before changing the lineup (the lineup they
-- had carries over meanwhile). Commissioners can still set it.
create or replace function public.set_lineup(team bigint, target_season integer, target_week integer, new_starters jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.teams := (select x from public.teams x where x.id = team);
  league_season integer := (select l.season from public.leagues l where l.id = t.league_id);
  commissioner boolean := coalesce(private.can_manage(t.league_id), false);
  this_week integer := private.current_week(target_season);
  before_change jsonb;
  s record;
  i integer;
  was text;
  now_starting text;
  p public.players;
  seen text[] := '{}';
begin
  if t.id is null then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  if not (commissioner or private.my_team(t.league_id) = team) then
    raise exception 'Only this team''s manager or the commissioner can set its lineup.' using errcode = '42501';
  end if;
  if not commissioner and (select count(*) from public.roster_spots r where r.team_id = team and r.status = 'active') > private.active_limit(t.league_id) then
    raise exception '% has % active players; the limit is %. Drop players or move them to IR or the taxi squad first.', t.name,
      (select count(*) from public.roster_spots r where r.team_id = team and r.status = 'active'), private.active_limit(t.league_id) using errcode = '23514';
  end if;
  if target_season <> league_season or target_week not between 1 and 18 then
    raise exception 'Week % of % isn''t in this season.', target_week, target_season using errcode = '22023';
  end if;
  if not commissioner and target_week < this_week then
    raise exception 'Week % is over.', target_week using errcode = '23514';
  end if;
  before_change := private.lineup_of(team, target_season, target_week);
  if jsonb_typeof(new_starters) is distinct from 'object'
     or (select array_agg(k order by k) from jsonb_object_keys(new_starters) k) is distinct from (select array_agg(k order by k) from jsonb_object_keys(before_change) k) then
    raise exception 'The lineup must fill exactly these slots: %.', (select string_agg(k, ', ') from jsonb_object_keys(before_change) k) using errcode = '22023';
  end if;

  for s in select key, value from jsonb_each(before_change) loop
    if jsonb_typeof(new_starters -> s.key) is distinct from 'array' or jsonb_array_length(new_starters -> s.key) <> jsonb_array_length(s.value) then
      raise exception '% needs % places.', s.key, jsonb_array_length(s.value) using errcode = '22023';
    end if;
    for i in 0 .. jsonb_array_length(s.value) - 1 loop
      was := s.value ->> i;
      now_starting := new_starters -> s.key ->> i;
      if now_starting is not null then
        if now_starting = any(seen) then
          raise exception '% is in the lineup twice.', coalesce(private.player_name(now_starting), now_starting) using errcode = '22023';
        end if;
        seen := seen || now_starting;
        p := (select x from public.players x where x.id = now_starting);
        if p.id is null then
          raise exception 'No such player.' using errcode = 'P0002';
        end if;
        if not private.fits_slot(s.key, p.position) then
          raise exception '% can''t start at %.', p.name, s.key using errcode = '23514';
        end if;
        if not exists (select 1 from public.roster_spots r where r.team_id = team and r.player_id = p.id and r.status = 'active')
           and not (commissioner and target_week < this_week) and now_starting is distinct from was then
          raise exception '% isn''t on %''s active roster.', p.name, t.name using errcode = '23514';
        end if;
      end if;
      if not commissioner and was is distinct from now_starting then
        if was is not null and private.locked(was, target_season, target_week) then
          raise exception '% is locked: their game has started.', private.player_name(was) using errcode = '23514';
        end if;
        if now_starting is not null and private.locked(now_starting, target_season, target_week) then
          raise exception '% is locked: their game has started.', p.name using errcode = '23514';
        end if;
      end if;
    end loop;
  end loop;

  insert into public.lineups (team_id, season, week, starters) values (team, target_season, target_week, new_starters)
  on conflict (team_id, season, week) do update set starters = excluded.starters, updated_at = now();
end;
$$;

-- The bench also says which players are on IR or the taxi squad (active first).
create or replace function public.week_scores(target_season integer, target_week integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
begin
  if not private.can_read(league.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return (
    with starters as (
      select t.id as team, r.slot, r.idx, r.player_id
      from public.teams t, private.lineup_rows(t.id, target_season, target_week) r where t.league_id = league.id
    ), scored as (
      select s.*, private.points(ps.stats, league.scoring, p.position) as points
      from starters s
      left join public.players p on p.id = s.player_id
      left join public.player_stats ps on ps.season = target_season and ps.week = target_week and ps.player_id = s.player_id
    ), benched as (
      select r.team_id as team, r.player_id, r.status, private.points(ps.stats, league.scoring, p.position) as points
      from public.roster_spots r
      join public.players p on p.id = r.player_id
      left join public.player_stats ps on ps.season = target_season and ps.week = target_week and ps.player_id = r.player_id
      where r.league_id = league.id
        and not exists (select 1 from starters s where s.team = r.team_id and s.player_id = r.player_id)
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'team_id', t.id,
      'points', (select coalesce(sum(x.points), 0) from scored x where x.team = t.id),
      'starters', (select coalesce(jsonb_agg(jsonb_build_object('slot', x.slot, 'player_id', x.player_id, 'points', x.points) order by x.slot, x.idx), '[]')
                   from scored x where x.team = t.id),
      'bench', (select coalesce(jsonb_agg(jsonb_build_object('player_id', x.player_id, 'points', x.points, 'status', x.status) order by x.status, x.points desc nulls last), '[]')
                from benched x where x.team = t.id)
    ) order by t.id), '[]')
    from public.teams t where t.league_id = league.id
  );
end;
$$;
