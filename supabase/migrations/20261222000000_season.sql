-- Season engine: NFL schedule and player stats (synced from ESPN and nflverse), lineups that lock at each
-- player's kickoff, the league schedule, scores and standings. Fantasy points are always computed from
-- stats and the league's scoring, never stored, so stat corrections flow through on their own.
-- Fantasy weeks are NFL regular-season weeks.

-- NFL schedule and stats -----------------------------------------------------------------------

create table public.nfl_games (
  id text primary key,                     -- ESPN event ID
  season integer not null,
  week integer not null,
  home text not null,                      -- team codes as in players.nfl_team
  away text not null,
  kickoff timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'in_progress', 'final')),
  home_score integer,
  away_score integer,
  detail text,                             -- "Q3 4:09", "Final/OT", …
  updated_at timestamptz not null default now()
);
create index nfl_games_week on public.nfl_games (season, week);

-- One stat line per player and week. Keys match the scoring settings; nflverse lines replace ESPN's live ones.
create table public.player_stats (
  season integer not null,
  week integer not null,
  player_id text not null references public.players,
  stats jsonb not null,
  source text not null check (source in ('espn', 'nflverse')),
  updated_at timestamptz not null default now(),
  primary key (season, week, player_id)
);

-- Regular season length --------------------------------------------------------------------------

update public.leagues set rules = rules || '{"regular_weeks": 14}';
alter table public.leagues alter column rules set default '{"waiver_type": "rolling", "faab_budget": 100, "waiver_days": 2,
  "weekly_adds": 0, "season_adds": 0, "trade_review": "commissioner", "review_days": 1, "veto_votes": 4,
  "trade_deadline": null, "draft_rounds": 4, "regular_weeks": 14}';

create or replace function private.check_rules(rules jsonb) returns void
language plpgsql stable set search_path = '' as $$
declare
  -- [lowest, highest, label]; 0 adds means no limit.
  numbers jsonb := '{"faab_budget": [0, 1000, "The FAAB budget"], "waiver_days": [0, 7, "Days on waivers"],
    "weekly_adds": [0, 50, "Adds per week"], "season_adds": [0, 500, "Adds per season"], "review_days": [1, 7, "Review days"],
    "veto_votes": [1, 11, "Votes to veto"], "draft_rounds": [1, 10, "Rookie draft rounds"],
    "regular_weeks": [1, 18, "Regular season weeks"]}';
  k text;
  n numeric;
begin
  if jsonb_typeof(rules) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(rules) key)
       is distinct from (select array_agg(key order by key) from unnest(array['waiver_type', 'trade_review', 'trade_deadline']
         || array(select jsonb_object_keys(numbers))) key) then
    raise exception 'Rules must list exactly: waiver_type, faab_budget, waiver_days, weekly_adds, season_adds, trade_review, review_days, veto_votes, trade_deadline, draft_rounds, regular_weeks.'
      using errcode = '22023';
  end if;
  if coalesce(rules ->> 'waiver_type' not in ('rolling', 'faab'), true) or jsonb_typeof(rules -> 'waiver_type') <> 'string' then
    raise exception 'Waivers must be rolling or faab.' using errcode = '22023';
  end if;
  if coalesce(rules ->> 'trade_review' not in ('none', 'commissioner', 'vote'), true) or jsonb_typeof(rules -> 'trade_review') <> 'string' then
    raise exception 'Trade review must be none, commissioner or vote.' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(numbers) loop
    n := case when jsonb_typeof(rules -> k) = 'number' then (rules ->> k)::numeric end;
    if n is null or n <> trunc(n) or n < (numbers -> k ->> 0)::numeric or n > (numbers -> k ->> 1)::numeric then
      raise exception '% must be a whole number from % to %.', numbers -> k ->> 2, numbers -> k ->> 0, numbers -> k ->> 1 using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(rules -> 'trade_deadline') <> 'null'
     and (jsonb_typeof(rules -> 'trade_deadline') <> 'string' or rules ->> 'trade_deadline' !~ '^\d{4}-\d{2}-\d{2}$'
          or not pg_input_is_valid(rules ->> 'trade_deadline', 'date')) then
    raise exception 'The trade deadline must be a date or empty.' using errcode = '22023';
  end if;
end;
$$;

-- League schedule and lineups ------------------------------------------------------------------

create table public.matchups (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  week integer not null,
  home_team bigint not null references public.teams on delete cascade,
  away_team bigint not null references public.teams on delete cascade,
  check (home_team <> away_team),
  unique (league_id, season, week, home_team),
  unique (league_id, season, week, away_team)
);

-- A team's starters for one week: {"QB": ["id"], "RB": ["id", null], …}. Everyone else on the roster is on the bench.
create table public.lineups (
  team_id bigint not null references public.teams on delete cascade,
  season integer not null,
  week integer not null,
  starters jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, season, week)
);

-- Helpers --------------------------------------------------------------------------------------

-- Points for one stat line. TE premium adds to each TE reception.
create function private.points(stats jsonb, scoring jsonb, player_position text) returns numeric
language sql immutable set search_path = '' as $$
  select case when stats is null then null else round(
    coalesce((select sum((stats ->> k)::numeric * (scoring ->> k)::numeric) from jsonb_object_keys(stats) k where scoring ? k), 0)
    + case when player_position = 'TE' then coalesce((stats ->> 'rec')::numeric, 0) * coalesce((scoring ->> 'te_rec_bonus')::numeric, 0) else 0 end,
    2) end;
$$;

-- The week being played: the first with a game not yet final, else the last one.
create function private.current_week(target_season integer) returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select min(g.week) from public.nfl_games g where g.season = target_season and g.status <> 'final'),
    (select max(g.week) from public.nfl_games g where g.season = target_season),
    1);
$$;

-- A player locks once their NFL team's game that week has kicked off. No game (a bye) never locks.
create function private.locked(player text, target_season integer, target_week integer) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.nfl_games g join public.players p on p.nfl_team in (g.home, g.away)
                 where p.id = player and g.season = target_season and g.week = target_week and g.kickoff <= now());
$$;

create function private.fits_slot(slot text, player_position text) returns boolean
language sql immutable set search_path = '' as $$
  select case slot when 'FLEX' then player_position in ('RB', 'WR', 'TE')
                   when 'SUPERFLEX' then player_position in ('QB', 'RB', 'WR', 'TE')
                   else player_position = slot end;
$$;

-- A team's starters for a week. Without a saved lineup, the last saved one carries over, minus players
-- who have left the team or the active roster, fitted to the current slots.
create function private.lineup_of(team bigint, target_season integer, target_week integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  slots jsonb := (select l.roster_slots from public.leagues l join public.teams t on t.league_id = l.id where t.id = team);
  saved jsonb := (select x.starters from public.lineups x where x.team_id = team and x.season = target_season and x.week = target_week);
  base jsonb;
begin
  if saved is not null then
    return saved;
  end if;
  base := (select x.starters from public.lineups x where x.team_id = team and x.season = target_season and x.week < target_week
           order by x.week desc limit 1);
  return (
    select coalesce(jsonb_object_agg(k.key, (
      select jsonb_agg(case when exists (select 1 from public.roster_spots r
                                         where r.team_id = team and r.status = 'active' and r.player_id = base -> k.key ->> (i - 1))
                            then base -> k.key -> (i - 1) else 'null'::jsonb end order by i)
      from generate_series(1, k.n) i)), '{}')
    from (select s.key, s.value::integer as n from jsonb_each_text(slots) s
          where s.key in ('QB', 'RB', 'WR', 'TE', 'FLEX', 'SUPERFLEX') and s.value::integer > 0) k);
end;
$$;

create function private.lineup_rows(team bigint, target_season integer, target_week integer)
returns table (slot text, idx integer, player_id text)
language sql stable security definer set search_path = '' as $$
  select k.key, e.idx::integer, e.value #>> '{}'
  from jsonb_each(private.lineup_of(team, target_season, target_week)) k, jsonb_array_elements(k.value) with ordinality e(value, idx);
$$;

create function private.team_points(team bigint, target_season integer, target_week integer) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(private.points(ps.stats, l.scoring, p.position)), 0)
  from private.lineup_rows(team, target_season, target_week) r
  join public.players p on p.id = r.player_id
  join public.player_stats ps on ps.season = target_season and ps.week = target_week and ps.player_id = r.player_id
  join public.teams t on t.id = team
  join public.leagues l on l.id = t.league_id;
$$;

-- Takes a player out of a team's lineups for weeks where they haven't played yet (they left the team or the active roster).
create function private.unstart(team bigint, player text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.lineups x set updated_at = now(), starters = (
    select jsonb_object_agg(k.key, coalesce((
      select jsonb_agg(case when e.value = to_jsonb(player) then 'null'::jsonb else e.value end order by e.idx)
      from jsonb_array_elements(k.value) with ordinality e(value, idx)), '[]'))
    from jsonb_each(x.starters) k)
  where x.team_id = team
    and exists (select 1 from jsonb_each(x.starters) k, jsonb_array_elements_text(k.value) e where e = player)
    and not private.locked(player, x.season, x.week);
end;
$$;

create or replace function private.on_player_left() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.team_id = old.team_id then
      return null;
    end if;
  end if;
  update public.trades x set status = 'canceled', done_at = now(),
    reason = private.player_name(old.player_id) || ' is no longer on ' || private.team_name(old.team_id) || '.'
  where x.status in ('offered', 'review') and exists (
    select 1 from public.trade_items i where i.trade_id = x.id and i.from_team = old.team_id and i.player_id = old.player_id);
  perform private.unstart(old.team_id, old.player_id);
  return null;
end;
$$;

create function private.on_status_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status <> 'active' and old.status = 'active' and new.team_id = old.team_id then
    perform private.unstart(new.team_id, new.player_id);
  end if;
  return null;
end;
$$;
create trigger status_changed after update of status on public.roster_spots for each row execute function private.on_status_changed();

-- Lineups ----------------------------------------------------------------------------------------

-- Sets a team's starters for a week. Managers set their own team for this week or later, and can't move a
-- player whose game has started. Commissioners can set any team's lineup for any week, locks or not.
create function public.set_lineup(team bigint, target_season integer, target_week integer, new_starters jsonb) returns void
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

-- Saves every team's lineup once the current week's first game kicks off, so later roster moves don't
-- rewrite the week. Returns how many were saved.
create function private.save_lineups() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  saved integer := 0;
  l public.leagues;
  w integer;
  n integer;
begin
  for l in select x.* from public.leagues x loop
    w := private.current_week(l.season);
    if exists (select 1 from public.nfl_games g where g.season = l.season and g.week = w and g.kickoff <= now()) then
      insert into public.lineups (team_id, season, week, starters)
      select t.id, l.season, w, private.lineup_of(t.id, l.season, w) from public.teams t where t.league_id = l.id
      on conflict do nothing;
      get diagnostics n = row_count;
      saved := saved + n;
    end if;
  end loop;
  return saved;
end;
$$;

-- League schedule --------------------------------------------------------------------------------

-- A round robin for the regular season in random order. Weeks whose NFL games have started keep their
-- matchups; with no schedule yet, every week gets one. Returns how many weeks were (re)made.
create function public.generate_schedule(target_season integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  weeks integer := (select (l.rules ->> 'regular_weeks')::integer from public.leagues l where l.id = league);
  ids bigint[] := array(select t.id from public.teams t where t.league_id = league order by random());
  n integer := cardinality(ids);
  open_weeks integer[];
  rest bigint[];
  rotation bigint[];
  w integer;
  r integer;
  i integer;
begin
  perform private.require_can_manage(league);
  if n < 2 or n % 2 = 1 then
    raise exception 'A schedule needs an even number of teams.' using errcode = '23514';
  end if;
  if exists (select 1 from public.matchups m where m.league_id = league and m.season = target_season) then
    open_weeks := array(select x from generate_series(1, weeks) x where not exists (
      select 1 from public.nfl_games g where g.season = target_season and g.week = x and g.kickoff <= now()));
  else
    open_weeks := array(select generate_series(1, weeks));
  end if;
  if cardinality(open_weeks) = 0 then
    raise exception 'Every week has started, so the schedule can''t change.' using errcode = '23514';
  end if;
  delete from public.matchups m where m.league_id = league and m.season = target_season and (m.week = any(open_weeks) or m.week > weeks);
  foreach w in array open_weeks loop
    -- Circle method: the first team stays put while the others rotate one place a round.
    r := (w - 1) % (n - 1);
    rest := ids[2:n];
    rotation := array[ids[1]] || rest[r + 1:n - 1] || rest[1:r];
    for i in 1 .. n / 2 loop
      insert into public.matchups (league_id, season, week, home_team, away_team)
      values (league, target_season, w,
              case when r % 2 = 0 then rotation[i] else rotation[n + 1 - i] end,
              case when r % 2 = 0 then rotation[n + 1 - i] else rotation[i] end);
    end loop;
  end loop;
  perform private.log(league, 'schedule made', jsonb_build_object('season', target_season, 'weeks', cardinality(open_weeks)));
  return cardinality(open_weeks);
end;
$$;

-- Scores and standings ---------------------------------------------------------------------------

-- Every team's starters, bench and points for a week (points stay null until a player has stats).
create function public.week_scores(target_season integer, target_week integer) returns jsonb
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
      select r.team_id as team, r.player_id, private.points(ps.stats, league.scoring, p.position) as points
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
      'bench', (select coalesce(jsonb_agg(jsonb_build_object('player_id', x.player_id, 'points', x.points)), '[]') from benched x where x.team = t.id)
    ) order by t.id), '[]')
    from public.teams t where t.league_id = league.id
  );
end;
$$;

-- Records from weeks whose NFL games are all final, best first: win percentage, then points for.
create function public.standings(target_season integer)
returns table (team_id bigint, wins integer, losses integer, ties integer, points_for numeric, points_against numeric)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  league bigint := private.the_league();
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  with done as (
    select distinct m.week from public.matchups m
    where m.league_id = league and m.season = target_season
      and exists (select 1 from public.nfl_games g where g.season = target_season and g.week = m.week)
      and not exists (select 1 from public.nfl_games g where g.season = target_season and g.week = m.week and g.status <> 'final')
  ), scores as (
    select m.home_team, m.away_team,
           private.team_points(m.home_team, target_season, m.week) as home_points,
           private.team_points(m.away_team, target_season, m.week) as away_points
    from public.matchups m where m.league_id = league and m.season = target_season and m.week in (select d.week from done d)
  ), results as (
    select x.home_team as team, x.home_points as pf, x.away_points as pa from scores x
    union all
    select x.away_team, x.away_points, x.home_points from scores x
  )
  select t.id,
         (count(*) filter (where r.pf > r.pa))::integer,
         (count(*) filter (where r.pf < r.pa))::integer,
         (count(*) filter (where r.pf = r.pa))::integer,
         coalesce(sum(r.pf), 0),
         coalesce(sum(r.pa), 0)
  from public.teams t left join results r on r.team = t.id
  where t.league_id = league
  group by t.id
  order by (count(*) filter (where r.pf > r.pa) + 0.5 * count(*) filter (where r.pf = r.pa)) / greatest(count(r.team), 1) desc,
           coalesce(sum(r.pf), 0) desc, t.id;
end;
$$;

-- Every matchup of the season with both teams' points so far; `final` once that week's NFL games are all final.
create function public.season_matchups(target_season integer)
returns table (id bigint, week integer, home_team bigint, away_team bigint, home_points numeric, away_points numeric, final boolean)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  league bigint := private.the_league();
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  select m.id, m.week, m.home_team, m.away_team,
         private.team_points(m.home_team, target_season, m.week), private.team_points(m.away_team, target_season, m.week),
         exists (select 1 from public.nfl_games g where g.season = target_season and g.week = m.week)
           and not exists (select 1 from public.nfl_games g where g.season = target_season and g.week = m.week and g.status <> 'final')
  from public.matchups m where m.league_id = league and m.season = target_season
  order by m.week, m.id;
end;
$$;

-- Each player's games with stats this season and average points in the league's scoring (for projections).
create function public.season_averages(target_season integer) returns table (player_id text, games integer, average numeric)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
begin
  if not private.can_read(league.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  select ps.player_id, count(*)::integer, round(avg(private.points(ps.stats, league.scoring, p.position)), 2)
  from public.player_stats ps join public.players p on p.id = ps.player_id
  where ps.season = target_season
  group by ps.player_id;
end;
$$;

-- Syncing (service role) -------------------------------------------------------------------------

create function public.sync_games(rows jsonb) returns integer
language sql security invoker set search_path = '' as $$
  with incoming as (
    select * from jsonb_to_recordset(rows) as r(id text, season integer, week integer, home text, away text, kickoff timestamptz,
                                                status text, home_score integer, away_score integer, detail text)
  ), changed as (
    insert into public.nfl_games as g (id, season, week, home, away, kickoff, status, home_score, away_score, detail, updated_at)
    select id, season, week, home, away, kickoff, status, home_score, away_score, detail, now() from incoming
    on conflict (id) do update set season = excluded.season, week = excluded.week, home = excluded.home, away = excluded.away,
      kickoff = excluded.kickoff, status = excluded.status, home_score = excluded.home_score, away_score = excluded.away_score,
      detail = excluded.detail, updated_at = now()
    where (g.season, g.week, g.home, g.away, g.kickoff, g.status, g.home_score, g.away_score, g.detail)
          is distinct from (excluded.season, excluded.week, excluded.home, excluded.away, excluded.kickoff, excluded.status,
                            excluded.home_score, excluded.away_score, excluded.detail)
    returning 1
  )
  select count(*)::integer from changed;
$$;

-- Rows carry an ESPN or GSIS (nflverse) player ID. Live ESPN lines never replace nflverse ones.
create function public.sync_stats(rows jsonb, src text) returns integer
language sql security invoker set search_path = '' as $$
  with incoming as (
    select distinct on (r.season, r.week, pid) r.season, r.week, pid as player_id, r.stats
    from jsonb_to_recordset(rows) as r(season integer, week integer, espn_id text, gsis_id text, stats jsonb),
    lateral (select coalesce((select min(p.id) from public.players p where r.espn_id is not null and p.espn_id = r.espn_id),
                             (select min(p.id) from public.players p where r.gsis_id is not null and p.gsis_id = r.gsis_id)) as pid) m
    where pid is not null
    order by r.season, r.week, pid
  ), changed as (
    insert into public.player_stats as s (season, week, player_id, stats, source, updated_at)
    select season, week, player_id, stats, src, now() from incoming
    on conflict (season, week, player_id) do update set stats = excluded.stats, source = excluded.source, updated_at = now()
    where not (s.source = 'nflverse' and excluded.source = 'espn') and (s.stats, s.source) is distinct from (excluded.stats, excluded.source)
    returning 1
  )
  select count(*)::integer from changed;
$$;

-- The scheduled job also saves lineups when a week starts.
create or replace function public.run_due() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  league bigint;
  trade bigint;
  claims integer := 0;
  reviewed integer := 0;
  summary jsonb;
begin
  for league in select id from public.leagues loop
    claims := claims + private.process_waivers(league);
    for trade in select x.id from public.trades x where x.league_id = league and x.status = 'review' and x.review_ends <= now() order by x.review_ends loop
      reviewed := reviewed + 1;
      begin
        perform private.complete_trade(trade);
      exception when others then
        update public.trades x set status = 'failed', reason = sqlerrm, done_at = now() where x.id = trade;
      end;
    end loop;
  end loop;
  summary := jsonb_build_object('claims', claims, 'trades', reviewed, 'picks', private.run_draft_clocks(), 'lineups', private.save_lineups());
  insert into public.job_runs (job, finished_at, detail) values ('waivers and trades', now(), summary)
  on conflict (job) do update set finished_at = now(), detail = excluded.detail;
  return summary;
end;
$$;

-- Row-level security and grants ----------------------------------------------------------------

alter table public.nfl_games enable row level security;
alter table public.player_stats enable row level security;
alter table public.matchups enable row level security;
alter table public.lineups enable row level security;

create policy "signed-in people read the NFL schedule" on public.nfl_games for select to authenticated using (true);
create policy "signed-in people read player stats" on public.player_stats for select to authenticated using (true);
create policy "league members read matchups" on public.matchups for select to authenticated using (private.can_read(league_id));
create policy "league members read lineups" on public.lineups for select to authenticated
  using (exists (select 1 from public.teams t where t.id = team_id and private.can_read(t.league_id)));

revoke all on public.nfl_games, public.player_stats, public.matchups, public.lineups from anon, authenticated;
grant select on public.nfl_games, public.player_stats, public.matchups, public.lineups to authenticated;
grant all on public.nfl_games, public.player_stats, public.matchups, public.lineups to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint),
  private.my_team(bigint) to authenticated;

revoke all on function public.set_lineup(bigint, integer, integer, jsonb), public.generate_schedule(integer), public.week_scores(integer, integer),
  public.standings(integer), public.season_matchups(integer), public.season_averages(integer), public.sync_games(jsonb), public.sync_stats(jsonb, text)
  from public, anon, authenticated;
grant execute on function public.set_lineup(bigint, integer, integer, jsonb), public.generate_schedule(integer), public.week_scores(integer, integer),
  public.standings(integer), public.season_matchups(integer), public.season_averages(integer)
  to authenticated;
grant execute on function public.sync_games(jsonb), public.sync_stats(jsonb, text) to service_role;
