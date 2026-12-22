-- Playoffs and rollover: playoff settings, winners and consolation brackets with a third-place game, the
-- champion and final places, clinched and eliminated in the standings, finished seasons kept as they were
-- played (their scoring is frozen), and the dynasty rollover into the next season.

-- Playoff settings -------------------------------------------------------------------------------

-- Playoff rounds follow the regular season, one per NFL week. 6 teams: the top 2 seeds get a first-round bye.
create function private.playoff_rounds(teams integer) returns integer
language sql immutable set search_path = '' as $$
  select case when teams <= 2 then 1 when teams <= 4 then 2 else 3 end;
$$;

update public.leagues set rules = rules || '{"playoff_teams": 6, "consolation": true}';
alter table public.leagues alter column rules set default '{"waiver_type": "rolling", "faab_budget": 100, "waiver_days": 2,
  "weekly_adds": 0, "season_adds": 0, "trade_review": "commissioner", "review_days": 1, "veto_votes": 4,
  "trade_deadline": null, "draft_rounds": 4, "regular_weeks": 14, "playoff_teams": 6, "consolation": true}';

create or replace function private.check_rules(rules jsonb) returns void
language plpgsql stable set search_path = '' as $$
declare
  -- [lowest, highest, label]; 0 adds means no limit.
  numbers jsonb := '{"faab_budget": [0, 1000, "The FAAB budget"], "waiver_days": [0, 7, "Days on waivers"],
    "weekly_adds": [0, 50, "Adds per week"], "season_adds": [0, 500, "Adds per season"], "review_days": [1, 7, "Review days"],
    "veto_votes": [1, 11, "Votes to veto"], "draft_rounds": [1, 10, "Rookie draft rounds"],
    "regular_weeks": [1, 17, "Regular season weeks"], "playoff_teams": [2, 8, "Playoff teams"]}';
  k text;
  n numeric;
begin
  if jsonb_typeof(rules) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(rules) key)
       is distinct from (select array_agg(key order by key) from unnest(array['waiver_type', 'trade_review', 'trade_deadline', 'consolation']
         || array(select jsonb_object_keys(numbers))) key) then
    raise exception 'Rules must list exactly: waiver_type, faab_budget, waiver_days, weekly_adds, season_adds, trade_review, review_days, veto_votes, trade_deadline, draft_rounds, regular_weeks, playoff_teams, consolation.'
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
  if (rules ->> 'playoff_teams')::integer not in (2, 4, 6, 8) then
    raise exception 'Playoff teams must be 2, 4, 6 or 8.' using errcode = '22023';
  end if;
  if (rules ->> 'regular_weeks')::integer + private.playoff_rounds((rules ->> 'playoff_teams')::integer) > 18 then
    raise exception 'The regular season and % playoff rounds must fit in the NFL''s 18 weeks.',
      private.playoff_rounds((rules ->> 'playoff_teams')::integer) using errcode = '22023';
  end if;
  if jsonb_typeof(rules -> 'consolation') is distinct from 'boolean' then
    raise exception 'The consolation bracket must be on or off.' using errcode = '22023';
  end if;
  if jsonb_typeof(rules -> 'trade_deadline') <> 'null'
     and (jsonb_typeof(rules -> 'trade_deadline') <> 'string' or rules ->> 'trade_deadline' !~ '^\d{4}-\d{2}-\d{2}$'
          or not pg_input_is_valid(rules ->> 'trade_deadline', 'date')) then
    raise exception 'The trade deadline must be a date or empty.' using errcode = '22023';
  end if;
end;
$$;

-- Tables -----------------------------------------------------------------------------------------

-- Playoff games are matchups with a bracket, a round (1 = the first playoff week) and a place in that round.
alter table public.matchups
  add column bracket text check (bracket in ('winners', 'third', 'consolation')),
  add column round integer check (round between 1 and 3),
  add column slot integer check (slot between 1 and 4),
  add constraint matchups_playoff_place check ((bracket is null) = (round is null) and (bracket is null) = (slot is null));
create unique index matchups_playoff_slot on public.matchups (league_id, season, bracket, round, slot) where bracket is not null;

-- Seeds by bracket, from the final regular-season standings. They follow stat corrections until the first
-- playoff week kicks off.
create table public.playoff_seeds (
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  bracket text not null check (bracket in ('winners', 'consolation')),
  seed integer not null,
  team_id bigint not null references public.teams on delete cascade,
  primary key (league_id, season, bracket, seed),
  unique (league_id, season, team_id)
);

-- Finished seasons keep the settings they were played under, so later scoring changes don't rewrite them.
create table public.seasons (
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  scoring jsonb not null,
  roster_slots jsonb not null,
  rules jsonb not null,
  finished_at timestamptz not null default now(),
  primary key (league_id, season)
);

-- Each team's final result in a finished season, with its name and manager at the time.
create table public.season_results (
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  team_id bigint not null references public.teams on delete cascade,
  team_name text not null,
  manager text,
  wins integer not null,
  losses integer not null,
  ties integer not null,
  points_for numeric not null,
  points_against numeric not null,
  rank integer not null,    -- regular-season standing
  seed integer,             -- playoff seed, for playoff teams
  place integer not null,   -- final place: 1 is the champion
  primary key (league_id, season, team_id)
);

-- Helpers ----------------------------------------------------------------------------------------

-- A season's scoring and rules: as frozen when it finished, else the league's current ones.
create function private.scoring_for(league bigint, target_season integer) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce((select s.scoring from public.seasons s where s.league_id = league and s.season = target_season),
                  (select l.scoring from public.leagues l where l.id = league));
$$;

create function private.rules_for(league bigint, target_season integer) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce((select s.rules from public.seasons s where s.league_id = league and s.season = target_season),
                  (select l.rules from public.leagues l where l.id = league));
$$;

create function private.week_started(target_season integer, target_week integer) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.nfl_games g where g.season = target_season and g.week = target_week and g.kickoff <= now());
$$;

create function private.week_final(target_season integer, target_week integer) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.nfl_games g where g.season = target_season and g.week = target_week)
     and not exists (select 1 from public.nfl_games g where g.season = target_season and g.week = target_week and g.status <> 'final');
$$;

-- Bracket positions by seed, so the best seeds meet last: 8 places are 1, 8, 4, 5, 2, 7, 3, 6.
create function private.bracket_order(size integer) returns integer[]
language plpgsql immutable set search_path = '' as $$
declare
  places integer[] := array[1];
  doubled integer[];
  n integer := 1;
  i integer;
begin
  while n < size loop
    n := n * 2;
    doubled := '{}';
    for i in 1 .. cardinality(places) loop
      doubled := doubled || places[i] || n + 1 - places[i];
    end loop;
    places := doubled;
  end loop;
  return places;
end;
$$;

-- Points use the scoring of the season they were scored in.
create or replace function private.team_points(team bigint, target_season integer, target_week integer) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(private.points(ps.stats, sc.scoring, p.position)), 0)
  from private.lineup_rows(team, target_season, target_week) r
  join public.players p on p.id = r.player_id
  join public.player_stats ps on ps.season = target_season and ps.week = target_week and ps.player_id = r.player_id
  cross join (select private.scoring_for(t.league_id, target_season) as scoring from public.teams t where t.id = team) sc;
$$;

-- A new season's lineup starts from the last one of the season before.
create or replace function private.lineup_of(team bigint, target_season integer, target_week integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  slots jsonb := (select l.roster_slots from public.leagues l join public.teams t on t.league_id = l.id where t.id = team);
  saved jsonb := (select x.starters from public.lineups x where x.team_id = team and x.season = target_season and x.week = target_week);
  base jsonb;
begin
  if saved is not null then
    return saved;
  end if;
  base := (select x.starters from public.lineups x
           where x.team_id = team and (x.season < target_season or (x.season = target_season and x.week < target_week))
           order by x.season desc, x.week desc limit 1);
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

-- Regular-season records from finished weeks, best first: win percentage, then points for.
-- `remaining` counts each team's regular-season games not yet final.
create function private.records(league bigint, target_season integer)
returns table (team_id bigint, wins integer, losses integer, ties integer, points_for numeric, points_against numeric, remaining integer, rank integer)
language sql stable security definer set search_path = '' as $$
  with games as (
    select m.week, m.home_team, m.away_team, private.week_final(target_season, m.week) as done
    from public.matchups m
    where m.league_id = league and m.season = target_season and m.bracket is null
      and m.week <= (private.rules_for(league, target_season) ->> 'regular_weeks')::integer
  ), scores as (
    select g.home_team, g.away_team, private.team_points(g.home_team, target_season, g.week) as home_points,
           private.team_points(g.away_team, target_season, g.week) as away_points
    from games g where g.done
  ), results as (
    select x.home_team as team, x.home_points as pf, x.away_points as pa from scores x
    union all
    select x.away_team, x.away_points, x.home_points from scores x
  ), tallies as (
    select t.id,
           (count(r.team) filter (where r.pf > r.pa))::integer as w,
           (count(r.team) filter (where r.pf < r.pa))::integer as l,
           (count(r.team) filter (where r.pf = r.pa))::integer as tie,
           coalesce(sum(r.pf), 0) as pf,
           coalesce(sum(r.pa), 0) as pa,
           (select count(*) from games g where not g.done and t.id in (g.home_team, g.away_team))::integer as left_to_play
    from public.teams t left join results r on r.team = t.id
    where t.league_id = league
    group by t.id
  )
  select x.id, x.w, x.l, x.tie, x.pf, x.pa, x.left_to_play,
         (row_number() over (order by (x.w + 0.5 * x.tie) / greatest(x.w + x.l + x.tie, 1) desc, x.pf desc, x.id))::integer
  from tallies x;
$$;

-- Brackets ---------------------------------------------------------------------------------------

-- The whole playoff picture for a season: seeds, and every game with its teams once they're known, points,
-- and winner once its week is final. Ties go to the better seed. A game whose week has kicked off keeps its
-- teams; before that, teams follow the latest results. The consolation bracket (non-playoff teams, as many
-- as fit) plays the same weeks; the semifinal losers play for third place in the final week.
create function private.bracket(league bigint, target_season integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  rules jsonb := private.rules_for(league, target_season);
  reg integer := (rules ->> 'regular_weeks')::integer;
  rounds integer := private.playoff_rounds((rules ->> 'playoff_teams')::integer);
  size integer := power(2, rounds)::integer;
  places integer[] := private.bracket_order(size);
  all_seeds jsonb := '{}';
  b text;
  seeds bigint[];
  top_seeds bigint[] := '{}';
  adv bigint[];          -- who comes out of each place: a team, 0 for nobody (a bye), -1 for not known yet
  nxt bigint[];
  losers bigint[] := '{}';
  r integer;
  j integer;
  a bigint;
  c bigint;
  m public.matchups;
  hp numeric;
  ap numeric;
  done boolean;
  winner bigint;
  games jsonb := '[]';
  champion bigint;
begin
  foreach b in array array['winners', 'consolation', 'third'] loop
    if b = 'third' then
      exit when rounds < 2 or cardinality(losers) <> 2 or 0 = any(losers);
      seeds := top_seeds;
      adv := losers;
    else
      seeds := array(select s.team_id from public.playoff_seeds s
                     where s.league_id = league and s.season = target_season and s.bracket = b order by s.seed);
      all_seeds := all_seeds || jsonb_build_object(b, to_jsonb(seeds));
      continue when cardinality(seeds) < 2;
      if b = 'winners' then
        top_seeds := seeds;
      end if;
      adv := array(select case when places[i] <= cardinality(seeds) then seeds[places[i]] else 0 end from generate_series(1, size) i order by i);
    end if;
    for r in (case when b = 'third' then rounds else 1 end) .. rounds loop
      nxt := '{}';
      for j in 1 .. cardinality(adv) / 2 loop
        a := adv[2 * j - 1];
        c := adv[2 * j];
        m := (select x from public.matchups x
              where x.league_id = league and x.season = target_season and x.bracket = b and x.round = r and x.slot = j);
        if m.id is not null and private.week_started(target_season, reg + r) then
          a := m.home_team;
          c := m.away_team;
        elsif m.id is not null and (m.home_team, m.away_team) is distinct from (a, c) then
          m := null; -- out of date: the next job run replaces it
        end if;
        winner := -1;
        hp := null;
        ap := null;
        done := false;
        if a = 0 or c = 0 then
          winner := case when a = 0 then c else a end;
        elsif a > 0 and c > 0 and m.id is not null then
          hp := private.team_points(a, target_season, reg + r);
          ap := private.team_points(c, target_season, reg + r);
          done := private.week_final(target_season, reg + r);
          if done then
            winner := case when hp > ap then a when ap > hp then c
                           when array_position(seeds, a) < array_position(seeds, c) then a else c end;
          end if;
        end if;
        nxt := nxt || winner;
        if b = 'winners' and r = rounds - 1 then
          losers := losers || case when winner < 0 then -1::bigint when winner = a then c else a end;
        end if;
        if a <> 0 or c <> 0 then
          games := games || jsonb_build_object(
            'bracket', b, 'round', r, 'slot', j, 'week', reg + r, 'bye', a = 0 or c = 0,
            'home', case when a = 0 then nullif(c, -1) else nullif(a, -1) end,
            'away', case when a = 0 or c = 0 then null else nullif(c, -1) end,
            'home_seed', array_position(seeds, case when a = 0 then c else a end),
            'away_seed', case when a = 0 or c = 0 then null else array_position(seeds, c) end,
            'matchup', m.id, 'home_points', hp, 'away_points', ap, 'final', done, 'winner', nullif(winner, -1));
        end if;
      end loop;
      adv := nxt;
    end loop;
    if b = 'winners' and adv[1] > 0 then
      champion := adv[1];
    end if;
  end loop;
  return jsonb_build_object('teams', (rules ->> 'playoff_teams')::integer, 'rounds', rounds, 'first_week', reg + 1,
    'seeds', all_seeds, 'games', games, 'champion', champion);
end;
$$;

-- Final places once the playoffs are over: the winners bracket by finish (champion, runner-up, third-place
-- game), then by the round each team reached and its seed; the consolation bracket the same way; then
-- everyone else by regular-season standing.
create function private.final_places(league bigint, target_season integer) returns table (team_id bigint, place integer)
language sql stable security definer set search_path = '' as $$
  with games as (
    select g.* from jsonb_to_recordset(private.bracket(league, target_season) -> 'games')
      as g(bracket text, round integer, slot integer, home bigint, away bigint, winner bigint, final boolean)
  ), finals as (
    select g.bracket, g.winner, case when g.winner = g.home then g.away else g.home end as loser
    from games g
    where g.final and g.winner is not null and g.round = private.playoff_rounds((private.rules_for(league, target_season) ->> 'playoff_teams')::integer)
  ), reached as (
    select x.team, g.bracket, max(g.round) as round
    from games g, lateral (values (g.home), (g.away)) x(team)
    where x.team is not null and g.bracket <> 'third'
    group by x.team, g.bracket
  ), seeded as (
    select s.team_id, s.bracket, s.seed,
           case when f.winner = s.team_id then 0 when f.loser = s.team_id then 1
                when s.bracket = 'winners' and t.winner = s.team_id then 2
                when s.bracket = 'winners' and t.loser = s.team_id then 3 else 4 end as finish,
           coalesce(r.round, 0) as reached
    from public.playoff_seeds s
    left join finals f on f.bracket = s.bracket
    left join finals t on t.bracket = 'third'
    left join reached r on r.team = s.team_id and r.bracket = s.bracket
    where s.league_id = league and s.season = target_season
  )
  select x.team_id, (row_number() over (order by x.bracket = 'consolation', x.finish, x.reached desc, x.seed))::integer
  from seeded x
  union all
  select r.team_id, ((select count(*) from seeded) + row_number() over (order by r.rank))::integer
  from private.records(league, target_season) r
  where not exists (select 1 from seeded s where s.team_id = r.team_id);
$$;

-- The next rookie draft's order: teams that missed the playoffs, worst first, then playoff teams by finish,
-- the champion last.
create function private.draft_order(league bigint, target_season integer) returns bigint[]
language sql stable security definer set search_path = '' as $$
  select array(
    select x.team_id from (
      select r.team_id, 0 as playoff, -r.rank as k from private.records(league, target_season) r
      where not exists (select 1 from public.playoff_seeds s where s.league_id = league and s.season = target_season
                          and s.bracket = 'winners' and s.team_id = r.team_id)
      union all
      select p.team_id, 1, -p.place from private.final_places(league, target_season) p
      where exists (select 1 from public.playoff_seeds s where s.league_id = league and s.season = target_season
                      and s.bracket = 'winners' and s.team_id = p.team_id)
    ) x order by x.playoff, x.k);
$$;

-- Seeds and playoff games for the league's season, kept in step with the results. Weeks that have kicked off
-- keep their games (one missing because the job didn't run in time is still added). Returns games added.
create function private.update_playoffs(league bigint) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = league);
  reg integer := (l.rules ->> 'regular_weeks')::integer;
  spots integer := (l.rules ->> 'playoff_teams')::integer;
  wanted jsonb;
  added integer;
begin
  if not exists (select 1 from public.matchups m where m.league_id = league and m.season = l.season and m.bracket is null) then
    return 0;
  end if;
  if not private.week_started(l.season, reg + 1)
     or not exists (select 1 from public.playoff_seeds s where s.league_id = league and s.season = l.season) then
    delete from public.playoff_seeds s where s.league_id = league and s.season = l.season;
    if not exists (select 1 from generate_series(1, reg) w where not private.week_final(l.season, w)) then
      insert into public.playoff_seeds (league_id, season, bracket, seed, team_id)
      select league, l.season, case when r.rank <= spots then 'winners' else 'consolation' end,
             case when r.rank <= spots then r.rank else r.rank - spots end, r.team_id
      from private.records(league, l.season) r
      where r.rank <= spots
         or ((l.rules ->> 'consolation')::boolean and r.rank <= spots + power(2, private.playoff_rounds(spots))::integer);
    end if;
  end if;

  wanted := (select coalesce(jsonb_agg(g), '[]') from jsonb_array_elements(private.bracket(league, l.season) -> 'games') g
             where g ->> 'home' is not null and g ->> 'away' is not null);
  delete from public.matchups m
  where m.league_id = league and m.season = l.season and m.bracket is not null and not private.week_started(l.season, m.week)
    and not exists (select 1 from jsonb_to_recordset(wanted) w(bracket text, round integer, slot integer, week integer, home bigint, away bigint)
                    where (w.bracket, w.round, w.slot, w.week, w.home, w.away) = (m.bracket, m.round, m.slot, m.week, m.home_team, m.away_team));
  insert into public.matchups (league_id, season, week, home_team, away_team, bracket, round, slot)
  select league, l.season, w.week, w.home, w.away, w.bracket, w.round, w.slot
  from jsonb_to_recordset(wanted) w(bracket text, round integer, slot integer, week integer, home bigint, away bigint)
  on conflict do nothing;
  get diagnostics added = row_count;
  return added;
end;
$$;

-- Schedule, scores and standings ------------------------------------------------------------------

-- Remaking the schedule leaves playoff games alone.
create or replace function public.generate_schedule(target_season integer) returns integer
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
  if exists (select 1 from public.matchups m where m.league_id = league and m.season = target_season and m.bracket is null) then
    open_weeks := array(select x from generate_series(1, weeks) x where not exists (
      select 1 from public.nfl_games g where g.season = target_season and g.week = x and g.kickoff <= now()));
  else
    open_weeks := array(select generate_series(1, weeks));
  end if;
  if cardinality(open_weeks) = 0 then
    raise exception 'Every week has started, so the schedule can''t change.' using errcode = '23514';
  end if;
  delete from public.matchups m where m.league_id = league and m.season = target_season and m.bracket is null
    and (m.week = any(open_weeks) or m.week > weeks);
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

-- Every team's starters, bench and points for a week, in that season's scoring.
create or replace function public.week_scores(target_season integer, target_week integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
  scoring jsonb := private.scoring_for(league.id, target_season);
begin
  if not private.can_read(league.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return (
    with starters as (
      select t.id as team, r.slot, r.idx, r.player_id
      from public.teams t, private.lineup_rows(t.id, target_season, target_week) r where t.league_id = league.id
    ), scored as (
      select s.*, private.points(ps.stats, scoring, p.position) as points
      from starters s
      left join public.players p on p.id = s.player_id
      left join public.player_stats ps on ps.season = target_season and ps.week = target_week and ps.player_id = s.player_id
    ), benched as (
      select r.team_id as team, r.player_id, r.status, private.points(ps.stats, scoring, p.position) as points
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

create or replace function public.season_averages(target_season integer) returns table (player_id text, games integer, average numeric)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  league bigint := private.the_league();
  scoring jsonb := private.scoring_for(league, target_season);
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  select ps.player_id, count(*)::integer, round(avg(private.points(ps.stats, scoring, p.position)), 2)
  from public.player_stats ps join public.players p on p.id = ps.player_id
  where ps.season = target_season
  group by ps.player_id;
end;
$$;

-- Regular-season standings, best first, counting only finished weeks. Clinched: no longer catchable by
-- enough teams to miss the playoffs; eliminated: enough teams are already out of reach. Ties on record go
-- to points for, so a team level on record counts as able to finish ahead.
drop function public.standings(integer);
create function public.standings(target_season integer)
returns table (team_id bigint, wins integer, losses integer, ties integer, points_for numeric, points_against numeric,
               clinched boolean, eliminated boolean)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  league bigint := private.the_league();
  spots integer := (private.rules_for(league, target_season) ->> 'playoff_teams')::integer;
  scheduled boolean := exists (select 1 from public.matchups m where m.league_id = league and m.season = target_season and m.bracket is null);
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  with r as (select x.*, x.wins + 0.5 * x.ties as score from private.records(league, target_season) x),
  s as (select coalesce(sum(r.remaining), 0) = 0 as done from r)
  select r.team_id, r.wins, r.losses, r.ties, r.points_for, r.points_against,
         scheduled and case when s.done then r.rank <= spots
           else (select count(*) from r x where x.team_id <> r.team_id and x.score + x.remaining >= r.score) < spots end,
         scheduled and case when s.done then r.rank > spots
           else (select count(*) from r x where x.team_id <> r.team_id and x.score > r.score + r.remaining) >= spots end
  from r, s
  order by r.rank;
end;
$$;

-- Every matchup of the season with both teams' points so far; `final` once that week's NFL games are all
-- final. Playoff games carry their bracket, round and place in the round.
drop function public.season_matchups(integer);
create function public.season_matchups(target_season integer)
returns table (id bigint, week integer, home_team bigint, away_team bigint, home_points numeric, away_points numeric, final boolean,
               bracket text, round integer, slot integer)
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
         private.week_final(target_season, m.week), m.bracket, m.round, m.slot
  from public.matchups m where m.league_id = league and m.season = target_season
  order by m.week, array_position(array['winners', 'third', 'consolation'], m.bracket) nulls first, m.slot, m.id;
end;
$$;

-- The season's playoff picture (see private.bracket), plus final places once there's a champion.
create function public.playoffs(target_season integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  result jsonb;
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  result := private.bracket(league, target_season);
  if result ->> 'champion' is not null then
    result := result || jsonb_build_object('places',
      (select jsonb_agg(p.team_id order by p.place) from private.final_places(league, target_season) p));
  end if;
  return result;
end;
$$;

-- Settings ---------------------------------------------------------------------------------------

-- The regular season's length and the playoff settings stay fixed once the playoffs (or the weeks a
-- shorter season would give them) have started.
create or replace function public.update_league(new_name text, new_scoring jsonb, new_slots jsonb, new_rules jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
  changes jsonb;
  first_open integer;
begin
  perform private.require_can_manage(league.id);
  if char_length(btrim(coalesce(new_name, ''))) not between 1 and 60 then
    raise exception 'The league name must be 1 to 60 characters.' using errcode = '22023';
  end if;
  perform private.check_settings(new_scoring, new_slots);
  perform private.check_rules(new_rules);

  -- Record only what changed, as [old, new] pairs.
  select coalesce(jsonb_object_agg(key, jsonb_build_array(old_value, new_value)), '{}') into changes from (
    select 'name' as key, to_jsonb(league.name) as old_value, to_jsonb(btrim(new_name)) as new_value
    union all select key, league.scoring -> key, value from jsonb_each(new_scoring)
    union all select key, league.roster_slots -> key, value from jsonb_each(new_slots)
    union all select key, league.rules -> key, value from jsonb_each(new_rules)
  ) c where old_value is distinct from new_value;
  if changes = '{}' then
    return;
  end if;

  if (changes ? 'regular_weeks' or changes ? 'playoff_teams' or changes ? 'consolation')
     and exists (select 1 from public.matchups m where m.league_id = league.id and m.season = league.season) then
    first_open := least((league.rules ->> 'regular_weeks')::integer, (new_rules ->> 'regular_weeks')::integer) + 1;
    if private.week_started(league.season, first_open) then
      raise exception 'Week % has started, so the regular season length and playoff settings can''t change until next season.', first_open
        using errcode = '23514';
    end if;
  end if;

  update public.leagues set name = btrim(new_name), scoring = new_scoring, roster_slots = new_slots, rules = new_rules where id = league.id;
  -- A new budget keeps what each team has spent.
  if changes ? 'faab_budget' then
    update public.teams t set faab_left = greatest(0, t.faab_left + (new_rules ->> 'faab_budget')::integer - (league.rules ->> 'faab_budget')::integer)
    where t.league_id = league.id;
  end if;
  if changes ? 'draft_rounds' then
    perform private.sync_picks(league.id);
  end if;
  if changes ? 'regular_weeks' or changes ? 'playoff_teams' or changes ? 'consolation' then
    delete from public.matchups m where m.league_id = league.id and m.season = league.season and m.bracket is null
      and m.week > (new_rules ->> 'regular_weeks')::integer;
    perform private.update_playoffs(league.id);
  end if;
  perform private.log(league.id, 'settings changed', changes);
end;
$$;

-- Rollover ---------------------------------------------------------------------------------------

-- Starts the next season (site admins). The finished season is saved as played: its settings and every
-- team's final place. Rosters carry over; players on IR return to the active roster; FAAB resets; the next
-- rookie draft's order is set from the results (missed the playoffs worst first, then the playoff teams,
-- champion last) and the waiver order follows it; picks for a new year are created; the trade deadline moves
-- a year on. A season played on the site needs a champion first; one that wasn't needs its NFL season over.
create function public.start_next_season() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  league public.leagues := (select l from public.leagues l where l.id = private.the_league());
  old integer := league.season;
  played boolean := exists (select 1 from public.matchups m where m.league_id = league.id and m.season = league.season);
  champion bigint;
  next_order bigint[];
  prior public.drafts := private.the_draft(league.id, league.season);
  cleared integer;
begin
  if not private.is_site_admin() then
    raise exception 'Only a site admin can start a new season.' using errcode = '42501';
  end if;
  if played then
    champion := (private.bracket(league.id, old) ->> 'champion')::bigint;
    if champion is null then
      raise exception 'The % season isn''t over: the championship hasn''t been decided.', old using errcode = '23514';
    end if;
  elsif not exists (select 1 from public.nfl_games g where g.season = old)
        or exists (select 1 from public.nfl_games g where g.season = old and g.status <> 'final') then
    raise exception 'The % NFL regular season isn''t over yet.', old using errcode = '23514';
  end if;
  if exists (select 1 from public.drafts d where d.league_id = league.id and d.status in ('live', 'paused')) then
    raise exception 'Finish the rookie draft that''s under way first.' using errcode = '23514';
  end if;

  insert into public.seasons (league_id, season, scoring, roster_slots, rules)
  values (league.id, old, league.scoring, league.roster_slots, league.rules);
  if played then
    insert into public.season_results (league_id, season, team_id, team_name, manager, wins, losses, ties, points_for, points_against, rank, seed, place)
    select league.id, old, r.team_id, t.name,
           (select coalesce(m.display_name, split_part(m.email, '@', 1)) from public.members m where m.team_id = r.team_id),
           r.wins, r.losses, r.ties, r.points_for, r.points_against, r.rank,
           (select s.seed from public.playoff_seeds s where s.league_id = league.id and s.season = old and s.bracket = 'winners' and s.team_id = r.team_id),
           p.place
    from private.records(league.id, old) r
    join public.teams t on t.id = r.team_id
    join private.final_places(league.id, old) p on p.team_id = r.team_id;
    next_order := private.draft_order(league.id, old);
  end if;

  update public.leagues l set season = old + 1,
    rules = case when l.rules ->> 'trade_deadline' is null then l.rules
                 else jsonb_set(l.rules, '{trade_deadline}', to_jsonb(to_char((l.rules ->> 'trade_deadline')::date + interval '1 year', 'YYYY-MM-DD'))) end
  where l.id = league.id;
  update public.roster_spots r set status = 'active' where r.league_id = league.id and r.status = 'ir';
  get diagnostics cleared = row_count;
  update public.teams t set faab_left = (league.rules ->> 'faab_budget')::integer where t.league_id = league.id;
  if next_order is not null then
    update public.teams t set waiver_priority = o.n from unnest(next_order) with ordinality o(id, n) where t.id = o.id;
    -- A draft the commissioner already set up keeps its order.
    insert into public.drafts (league_id, season, snake, clock_minutes, team_order)
    select league.id, old + 1, coalesce(prior.snake, false), coalesce(prior.clock_minutes, 0), next_order
    where exists (select 1 from public.draft_picks p where p.league_id = league.id and p.season = old + 1)
    on conflict do nothing;
    if found then
      perform private.number_picks(league.id, old + 1, next_order, coalesce(prior.snake, false));
    end if;
  end if;
  perform private.sync_picks(league.id);
  perform private.log(league.id, 'season started', jsonb_build_object('season', old + 1, 'champion', private.team_name(champion),
    'ir_cleared', cleared, 'draft_order', (select jsonb_agg(private.team_name(o.id) order by o.n) from unnest(next_order) with ordinality o(id, n))));
  return old + 1;
end;
$$;

-- Scheduled job ----------------------------------------------------------------------------------

-- The job also keeps the playoffs up to date. A problem there never stops waivers, trades or drafts.
create or replace function public.run_due() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  league bigint;
  trade bigint;
  claims integer := 0;
  reviewed integer := 0;
  playoff_games integer := 0;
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
    begin
      playoff_games := playoff_games + private.update_playoffs(league);
    exception when others then
      raise warning 'Playoff update failed: %', sqlerrm;
    end;
  end loop;
  summary := jsonb_build_object('claims', claims, 'trades', reviewed, 'picks', private.run_draft_clocks(), 'lineups', private.save_lineups(),
    'playoffs', playoff_games);
  insert into public.job_runs (job, finished_at, detail) values ('waivers and trades', now(), summary)
  on conflict (job) do update set finished_at = now(), detail = excluded.detail;
  return summary;
end;
$$;

-- Row-level security and grants ----------------------------------------------------------------

alter table public.playoff_seeds enable row level security;
alter table public.seasons enable row level security;
alter table public.season_results enable row level security;

create policy "league members read playoff seeds" on public.playoff_seeds for select to authenticated using (private.can_read(league_id));
create policy "league members read past seasons" on public.seasons for select to authenticated using (private.can_read(league_id));
create policy "league members read season results" on public.season_results for select to authenticated using (private.can_read(league_id));

revoke all on public.playoff_seeds, public.seasons, public.season_results from anon, authenticated;
grant select on public.playoff_seeds, public.seasons, public.season_results to authenticated;
grant all on public.playoff_seeds, public.seasons, public.season_results to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint),
  private.my_team(bigint) to authenticated;

revoke all on function public.standings(integer), public.season_matchups(integer), public.playoffs(integer), public.start_next_season()
  from public, anon, authenticated;
grant execute on function public.standings(integer), public.season_matchups(integer), public.playoffs(integer), public.start_next_season()
  to authenticated;
