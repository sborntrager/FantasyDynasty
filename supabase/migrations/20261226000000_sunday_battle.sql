-- Sunday Battle: a weekly contest apart from the dynasty league. Teams that sign up draft a QB, RB, WR, TE
-- and flex (RB, WR or TE) on Sunday at the league's battle time (Central time), from every player whose NFL
-- game is that Sunday; each player goes to one team, in a random snake order. A team with nobody in the
-- draft room, or set to "draft for me", is picked for right away, and a pick whose clock runs out is made
-- for the team. Only Sunday games count: the battle ends when the Sunday night game is final, its scores are
-- kept, and the top score wins (a tie shares the win). Nothing here touches dynasty rosters or matchups.
-- A job every minute starts drafts, runs out clocks and ends battles; open draft rooms also move it along.

-- Settings ---------------------------------------------------------------------------------------

update public.leagues set rules = rules || '{"battle": true, "battle_time": "11:00", "battle_clock": 60}';
alter table public.leagues alter column rules set default '{"waiver_type": "rolling", "faab_budget": 100, "waiver_days": 2,
  "weekly_adds": 0, "season_adds": 0, "trade_review": "commissioner", "review_days": 1, "veto_votes": 4,
  "trade_deadline": null, "draft_rounds": 4, "regular_weeks": 14, "playoff_teams": 6, "consolation": true,
  "battle": true, "battle_time": "11:00", "battle_clock": 60}';

create or replace function private.check_rules(rules jsonb) returns void
language plpgsql stable set search_path = '' as $$
declare
  -- [lowest, highest, label]; 0 adds means no limit.
  numbers jsonb := '{"faab_budget": [0, 1000, "The FAAB budget"], "waiver_days": [0, 7, "Days on waivers"],
    "weekly_adds": [0, 50, "Adds per week"], "season_adds": [0, 500, "Adds per season"], "review_days": [1, 7, "Review days"],
    "veto_votes": [1, 11, "Votes to veto"], "draft_rounds": [1, 10, "Rookie draft rounds"],
    "regular_weeks": [1, 17, "Regular season weeks"], "playoff_teams": [2, 8, "Playoff teams"],
    "battle_clock": [15, 300, "The Sunday Battle pick clock (seconds)"]}';
  k text;
  n numeric;
begin
  if jsonb_typeof(rules) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(rules) key)
       is distinct from (select array_agg(key order by key) from unnest(array['waiver_type', 'trade_review', 'trade_deadline', 'consolation',
         'battle', 'battle_time'] || array(select jsonb_object_keys(numbers))) key) then
    raise exception 'Rules must list exactly: waiver_type, faab_budget, waiver_days, weekly_adds, season_adds, trade_review, review_days, veto_votes, trade_deadline, draft_rounds, regular_weeks, playoff_teams, consolation, battle, battle_time, battle_clock.'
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
  if jsonb_typeof(rules -> 'battle') is distinct from 'boolean' then
    raise exception 'The Sunday Battle must be on or off.' using errcode = '22023';
  end if;
  if jsonb_typeof(rules -> 'battle_time') is distinct from 'string' or rules ->> 'battle_time' !~ '^([01]\d|2[0-3]):[0-5]\d$' then
    raise exception 'The Sunday Battle draft time must be a time like 11:00.' using errcode = '22023';
  end if;
  if jsonb_typeof(rules -> 'trade_deadline') <> 'null'
     and (jsonb_typeof(rules -> 'trade_deadline') <> 'string' or rules ->> 'trade_deadline' !~ '^\d{4}-\d{2}-\d{2}$'
          or not pg_input_is_valid(rules ->> 'trade_deadline', 'date')) then
    raise exception 'The trade deadline must be a date or empty.' using errcode = '22023';
  end if;
end;
$$;

-- Tables -----------------------------------------------------------------------------------------

create table public.battles (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  week integer not null,
  sunday date not null,                  -- the week's Sunday, Eastern time
  draft_at timestamptz not null,         -- when the draft starts
  clock_seconds integer not null,
  status text not null default 'open' check (status in ('open', 'drafting', 'playing', 'final', 'canceled')),
  reason text,                           -- why it was canceled
  team_order bigint[],                   -- round 1 order, drawn when the draft starts
  deadline timestamptz,                  -- when the pick on the clock runs out
  started_at timestamptz,
  drafted_at timestamptz,
  finished_at timestamptz,
  unique (league_id, season, week)
);

create table public.battle_teams (
  battle_id bigint not null references public.battles on delete cascade,
  team_id bigint not null references public.teams on delete cascade,
  auto boolean not null default false,   -- "draft for me"
  seen_at timestamptz,                   -- last time someone from the team had the draft room open
  points numeric,                        -- kept when the battle ends
  place integer,
  joined_at timestamptz not null default now(),
  primary key (battle_id, team_id)
);

create table public.battle_picks (
  battle_id bigint not null references public.battles on delete cascade,
  overall integer not null,
  round integer not null,
  team_id bigint not null references public.teams on delete cascade,
  player_id text references public.players,  -- null on a skipped pick: nobody left who fits
  slot text check (slot in ('QB', 'RB', 'WR', 'TE', 'FLEX')),
  auto boolean not null default false,
  picked_at timestamptz,
  points numeric,                        -- kept when the battle ends
  primary key (battle_id, overall)
);
create unique index battle_picks_player on public.battle_picks (battle_id, player_id) where player_id is not null;

-- Who a battle can draft, saved when its draft starts, with what autopick goes by.
create table public.battle_pool (
  battle_id bigint not null references public.battles on delete cascade,
  player_id text not null references public.players,
  value numeric not null,                -- average points over the player's latest 8 games
  primary key (battle_id, player_id)
);

-- Each team's list for a battle, first choice first. Autopick takes from it first.
create table public.battle_queue (
  battle_id bigint not null references public.battles on delete cascade,
  team_id bigint not null references public.teams on delete cascade,
  player_id text not null references public.players,
  rank integer not null,
  primary key (battle_id, team_id, player_id)
);

-- Helpers ----------------------------------------------------------------------------------------

-- The Sunday of an NFL week, Eastern time, or null when the week has no Sunday games.
create function private.battle_sunday(target_season integer, target_week integer) returns date
language sql stable security definer set search_path = '' as $$
  select min((g.kickoff at time zone 'America/New_York')::date) from public.nfl_games g
  where g.season = target_season and g.week = target_week and extract(isodow from (g.kickoff at time zone 'America/New_York')) = 7;
$$;

create function private.battle_draft_at(sunday date, rules jsonb) returns timestamptz
language sql stable set search_path = '' as $$
  select (sunday + (rules ->> 'battle_time')::time) at time zone 'America/Chicago';
$$;

create function private.sunday_games(target_season integer, target_week integer, sunday date) returns setof public.nfl_games
language sql stable security definer set search_path = '' as $$
  select g.* from public.nfl_games g
  where g.season = target_season and g.week = target_week and (g.kickoff at time zone 'America/New_York')::date = sunday;
$$;

-- Players with a game that Sunday, with their average points over their latest 8 stat lines before the week
-- (this season and last) in the season's scoring; 0 without any.
create function private.battle_candidates(target_season integer, target_week integer, sunday date, league bigint)
returns table (player_id text, value numeric, kickoff timestamptz)
language sql stable security definer set search_path = '' as $$
  with pool as (
    select p.id, p.position, g.kickoff from public.players p
    join private.sunday_games(target_season, target_week, sunday) g on p.nfl_team in (g.home, g.away)
    where p.active and p.position in ('QB', 'RB', 'WR', 'TE')
  ), lines as (
    select ps.player_id, private.points(ps.stats, private.scoring_for(league, target_season), x.position) as pts,
           row_number() over (partition by ps.player_id order by ps.season desc, ps.week desc) as n
    from public.player_stats ps join pool x on x.id = ps.player_id
    where (ps.season = target_season and ps.week < target_week) or ps.season = target_season - 1
  ), averages as (
    select l.player_id, round(avg(l.pts), 2) as value from lines l where l.n <= 8 group by l.player_id
  )
  select x.id, coalesce(a.value, 0), x.kickoff from pool x left join averages a on a.player_id = x.id;
$$;

-- The slot a player fills on a battle team: their position if it's open, else the flex for an RB, WR or TE.
create function private.battle_slot(battle bigint, team bigint, player_position text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when not exists (select 1 from public.battle_picks x where x.battle_id = battle and x.team_id = team and x.slot = player_position)
      then player_position
    when player_position in ('RB', 'WR', 'TE')
         and not exists (select 1 from public.battle_picks x where x.battle_id = battle and x.team_id = team and x.slot = 'FLEX')
      then 'FLEX'
  end;
$$;

-- Someone from the team had the draft room open in the last 30 seconds.
create function private.battle_here(seen timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(seen > now() - interval '30 seconds', false);
$$;

-- Who autopick takes: the first on the team's list, then the highest average, among players who fit an open
-- slot, aren't taken, haven't kicked off and aren't listed out.
create function private.battle_choice(battle bigint, team bigint) returns text
language sql stable security definer set search_path = '' as $$
  select c.player_id
  from public.battle_pool c
  join public.battles b on b.id = c.battle_id
  join public.players p on p.id = c.player_id
  left join public.battle_queue q on q.battle_id = c.battle_id and q.team_id = team and q.player_id = c.player_id
  where c.battle_id = battle
    and not exists (select 1 from public.battle_picks k where k.battle_id = battle and k.player_id = c.player_id)
    and coalesce(p.injury_status, '') not in ('Out', 'IR', 'PUP', 'NA', 'Sus')
    and not private.locked(c.player_id, b.season, b.week)
    and private.battle_slot(battle, team, p.position) is not null
  order by q.rank nulls last, c.value desc, p.name, p.id
  limit 1;
$$;

-- Points for each pick in the week, in the season's scoring (null before the player's game).
create function private.battle_scores(battle bigint) returns table (team_id bigint, player_id text, points numeric)
language sql stable security definer set search_path = '' as $$
  select k.team_id, k.player_id, private.points(ps.stats, private.scoring_for(b.league_id, b.season), p.position)
  from public.battles b
  join public.battle_picks k on k.battle_id = b.id and k.player_id is not null
  join public.players p on p.id = k.player_id
  left join public.player_stats ps on ps.season = b.season and ps.week = b.week and ps.player_id = k.player_id
  where b.id = battle;
$$;

-- Moves a battle along: at draft time it draws the order (or is canceled with fewer than two teams), makes
-- the picks that are due, and once its Sunday games are all final keeps the scores and names the winner.
-- Returns the picks made.
create function private.run_battle(battle bigint) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  b public.battles;
  k public.battle_picks;
  t public.battle_teams;
  team_ids bigint[];
  n integer;
  choice text;
  made integer := 0;
begin
  select x.* into b from public.battles x where x.id = battle for update;

  if b.status = 'open' and b.draft_at <= now() then
    team_ids := array(select x.team_id from public.battle_teams x where x.battle_id = battle order by random());
    n := cardinality(team_ids);
    if n < 2 then
      update public.battles x set status = 'canceled', reason = 'Fewer than two teams signed up.' where x.id = battle;
      return 0;
    end if;
    insert into public.battle_picks (battle_id, overall, round, team_id)
    select battle, (r - 1) * n + i, r, case when r % 2 = 1 then team_ids[i] else team_ids[n + 1 - i] end
    from generate_series(1, 5) r, generate_series(1, n) i;
    insert into public.battle_pool (battle_id, player_id, value)
    select battle, c.player_id, c.value from private.battle_candidates(b.season, b.week, b.sunday, b.league_id) c;
    update public.battles x set status = 'drafting', team_order = team_ids, started_at = now(), deadline = null
    where x.id = battle returning x.* into b;
  end if;

  if b.status = 'drafting' then
    loop
      select x.* into k from public.battle_picks x where x.battle_id = battle and x.picked_at is null order by x.overall limit 1;
      if k.battle_id is null then
        update public.battles x set status = 'playing', deadline = null, drafted_at = now() where x.id = battle returning x.* into b;
        exit;
      end if;
      if b.deadline is null then -- the pick just came on the clock
        update public.battles x set deadline = now() + make_interval(secs => x.clock_seconds) where x.id = battle returning x.* into b;
      end if;
      select x.* into t from public.battle_teams x where x.battle_id = battle and x.team_id = k.team_id;
      exit when not t.auto and private.battle_here(t.seen_at) and b.deadline > now();
      choice := private.battle_choice(battle, k.team_id);
      update public.battle_picks x
        set player_id = choice, auto = true, picked_at = now(),
            slot = private.battle_slot(battle, k.team_id, (select p.position from public.players p where p.id = choice))
      where x.battle_id = battle and x.overall = k.overall;
      update public.battles x set deadline = null where x.id = battle returning x.* into b;
      made := made + 1;
    end loop;
  end if;

  if b.status = 'playing' and exists (select 1 from private.sunday_games(b.season, b.week, b.sunday))
     and not exists (select 1 from private.sunday_games(b.season, b.week, b.sunday) g where g.status <> 'final') then
    update public.battle_picks x set points = coalesce(s.points, 0)
    from private.battle_scores(battle) s where x.battle_id = battle and x.player_id = s.player_id;
    update public.battle_teams x
      set points = coalesce((select sum(y.points) from public.battle_picks y where y.battle_id = battle and y.team_id = x.team_id), 0)
    where x.battle_id = battle;
    update public.battle_teams x set place = r.place
    from (select y.team_id, (rank() over (order by y.points desc))::integer as place from public.battle_teams y where y.battle_id = battle) r
    where x.battle_id = battle and x.team_id = r.team_id;
    update public.battles x set status = 'final', finished_at = now() where x.id = battle;
    perform private.log(b.league_id, 'battle won', jsonb_build_object('season', b.season, 'week', b.week,
      'teams', (select jsonb_agg(private.team_name(x.team_id) order by x.team_id) from public.battle_teams x where x.battle_id = battle and x.place = 1),
      'points', (select max(x.points) from public.battle_teams x where x.battle_id = battle)));
  end if;
  return made;
end;
$$;

-- A change of settings reaches battles whose draft hasn't started: a new time or clock, or the battle
-- turned off (signing up again after it's back on reopens the week).
create function private.on_battle_settings() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not (new.rules ->> 'battle')::boolean then
    update public.battles x set status = 'canceled', reason = 'The Sunday Battle was turned off.'
    where x.league_id = new.id and x.status = 'open';
  else
    update public.battles x set draft_at = private.battle_draft_at(x.sunday, new.rules), clock_seconds = (new.rules ->> 'battle_clock')::integer
    where x.league_id = new.id and x.status = 'open';
  end if;
  return new;
end;
$$;

create trigger battle_settings after update of rules on public.leagues
  for each row when (old.rules is distinct from new.rules) execute function private.on_battle_settings();

-- Signing up ---------------------------------------------------------------------------------------

-- Signs your team up for a week's battle, any time before its draft starts.
create function public.join_battle(target_week integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = private.the_league());
  mine bigint := private.require_team(l.id);
  sunday date := private.battle_sunday(l.season, target_week);
  b public.battles;
begin
  if not (l.rules ->> 'battle')::boolean then
    raise exception 'The Sunday Battle is turned off.' using errcode = '23514';
  end if;
  if sunday is null then
    raise exception 'Week % has no Sunday games.', target_week using errcode = '23514';
  end if;
  insert into public.battles (league_id, season, week, sunday, draft_at, clock_seconds)
  values (l.id, l.season, target_week, sunday, private.battle_draft_at(sunday, l.rules), (l.rules ->> 'battle_clock')::integer)
  on conflict (league_id, season, week) do nothing;
  select x.* into b from public.battles x where x.league_id = l.id and x.season = l.season and x.week = target_week for update;
  if b.status = 'canceled' and b.draft_at > now() then -- turned off, then on again
    update public.battles x set status = 'open', reason = null, draft_at = private.battle_draft_at(x.sunday, l.rules),
      clock_seconds = (l.rules ->> 'battle_clock')::integer
    where x.id = b.id returning x.* into b;
  end if;
  if b.status <> 'open' or b.draft_at <= now() then
    raise exception 'Sign-up for the week % battle has closed.', target_week using errcode = '23514';
  end if;
  insert into public.battle_teams (battle_id, team_id, seen_at) values (b.id, mine, now()) on conflict do nothing;
end;
$$;

create function public.leave_battle(target_week integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = private.the_league());
  mine bigint := private.require_team(l.id);
  b public.battles := (select x from public.battles x where x.league_id = l.id and x.season = l.season and x.week = target_week);
begin
  if b.id is null or not exists (select 1 from public.battle_teams x where x.battle_id = b.id and x.team_id = mine) then
    return;
  end if;
  if b.status <> 'open' or b.draft_at <= now() then
    raise exception 'The week % draft has started, so your team can''t leave now.', target_week using errcode = '23514';
  end if;
  delete from public.battle_queue x where x.battle_id = b.id and x.team_id = mine;
  delete from public.battle_teams x where x.battle_id = b.id and x.team_id = mine;
end;
$$;

-- Your list for a battle, replaced in full, first choice first.
create function public.set_battle_queue(battle bigint, player_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mine bigint := private.require_team(private.the_league());
  b public.battles := (select x from public.battles x where x.id = battle);
begin
  if not exists (select 1 from public.battle_teams x where x.battle_id = battle and x.team_id = mine) then
    raise exception 'Your team isn''t in this battle.' using errcode = '23514';
  end if;
  if b.status not in ('open', 'drafting') then
    raise exception 'The draft is over.' using errcode = '23514';
  end if;
  if cardinality(player_ids) > 100 then
    raise exception 'Lists hold up to 100 players.' using errcode = '22023';
  end if;
  delete from public.battle_queue x where x.battle_id = battle and x.team_id = mine;
  insert into public.battle_queue (battle_id, team_id, player_id, rank)
  select battle, mine, u.x, u.n from unnest(player_ids) with ordinality u(x, n)
  where exists (select 1 from public.players p where p.id = u.x)
  order by u.n
  on conflict do nothing;
end;
$$;

-- With "draft for me" on, your picks are made as soon as you're on the clock.
create function public.set_battle_auto(battle bigint, turn_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mine bigint := private.require_team(private.the_league());
begin
  update public.battle_teams x set auto = coalesce(turn_on, false), seen_at = now() where x.battle_id = battle and x.team_id = mine;
  if not found then
    raise exception 'Your team isn''t in this battle.' using errcode = '23514';
  end if;
  perform private.run_battle(battle);
end;
$$;

-- The draft ------------------------------------------------------------------------------------------

-- Open draft rooms call this every few seconds: it notes that your team is here and moves the battle along.
create function public.check_battle(battle bigint) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
begin
  if not private.can_read(league) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.battles x where x.id = battle and x.league_id = league) then
    raise exception 'No such battle.' using errcode = 'P0002';
  end if;
  update public.battle_teams x set seen_at = now() where x.battle_id = battle and x.team_id = private.my_team(league);
  return private.run_battle(battle);
end;
$$;

-- Your pick, while you're on the clock.
create function public.battle_pick(battle bigint, player text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  b public.battles;
  k public.battle_picks;
  p public.players := (select x from public.players x where x.id = player);
  open_slot text;
begin
  if not exists (select 1 from public.battles x where x.id = battle and x.league_id = league) then
    raise exception 'No such battle.' using errcode = 'P0002';
  end if;
  update public.battle_teams x set seen_at = now() where x.battle_id = battle and x.team_id = mine;
  perform private.run_battle(battle); -- picks already due come first
  b := (select x from public.battles x where x.id = battle);
  if b.status <> 'drafting' then
    raise exception 'The draft isn''t running.' using errcode = '23514';
  end if;
  select x.* into k from public.battle_picks x where x.battle_id = battle and x.picked_at is null order by x.overall limit 1;
  if k.team_id is distinct from mine then
    raise exception 'It''s not your pick.' using errcode = '42501';
  end if;
  if p.id is null then
    raise exception 'No such player.' using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.battle_pool x where x.battle_id = battle and x.player_id = player) then
    raise exception '% doesn''t have a Sunday game this week.', p.name using errcode = '23514';
  end if;
  if exists (select 1 from public.battle_picks x where x.battle_id = battle and x.player_id = player) then
    raise exception '% is already taken.', p.name using errcode = '23505';
  end if;
  if private.locked(player, b.season, b.week) then
    raise exception '%''s game has started.', p.name using errcode = '23514';
  end if;
  open_slot := private.battle_slot(battle, mine, p.position);
  if open_slot is null then
    raise exception 'Your lineup has no open spot for a %.', p.position using errcode = '23514';
  end if;
  update public.battle_picks x set player_id = player, slot = open_slot, auto = false, picked_at = now()
  where x.battle_id = battle and x.overall = k.overall;
  update public.battles x set deadline = null where x.id = battle;
  perform private.run_battle(battle);
end;
$$;

-- Every battle with something due. A job runs this every minute.
create function public.run_battles() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  battle bigint;
  made integer := 0;
begin
  for battle in select x.id from public.battles x
                where (x.status = 'open' and x.draft_at <= now()) or x.status in ('drafting', 'playing') order by x.id loop
    made := made + private.run_battle(battle);
  end loop;
  return made;
end;
$$;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('sunday-battle', '* * * * *', 'select public.run_battles()');
  end if;
end;
$$;

-- Reading ------------------------------------------------------------------------------------------

-- Every week of a season with Sunday games: its Sunday and draft time, and once a team has signed up, the
-- battle's status, size and whether your team is in.
create function public.battle_weeks(target_season integer)
returns table (week integer, sunday date, draft_at timestamptz, status text, teams integer, joined boolean)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  l public.leagues := (select x from public.leagues x where x.id = private.the_league());
  mine bigint := private.my_team(l.id);
begin
  if not private.can_read(l.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return query
  with weeks as (
    select w.week, private.battle_sunday(target_season, w.week) as sunday
    from (select distinct g.week from public.nfl_games g where g.season = target_season) w
  )
  select w.week, w.sunday, coalesce(b.draft_at, private.battle_draft_at(w.sunday, l.rules)), b.status,
         (select count(*)::integer from public.battle_teams x where x.battle_id = b.id),
         exists (select 1 from public.battle_teams x where x.battle_id = b.id and x.team_id = mine)
  from weeks w
  left join public.battles b on b.league_id = l.id and b.season = target_season and b.week = w.week
  where w.sunday is not null
  order by w.week;
end;
$$;

-- One week's battle: teams (in draft order once it starts) with whether someone is in the draft room, and
-- their points; picks with points; the pick on the clock; your list; and the season's leaderboard.
create function public.sunday_battle(target_season integer, target_week integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = private.the_league());
  mine bigint := private.my_team(l.id);
  b public.battles;
  sunday date;
begin
  if not private.can_read(l.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  b := (select x from public.battles x where x.league_id = l.id and x.season = target_season and x.week = target_week);
  sunday := coalesce(b.sunday, private.battle_sunday(target_season, target_week));
  return jsonb_build_object(
    'id', b.id, 'season', target_season, 'week', target_week, 'sunday', sunday,
    'draft_at', coalesce(b.draft_at, private.battle_draft_at(sunday, l.rules)),
    'clock_seconds', coalesce(b.clock_seconds, (l.rules ->> 'battle_clock')::integer),
    'status', b.status, 'reason', b.reason, 'deadline', b.deadline,
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('team_id', x.team_id, 'auto', x.auto, 'here', private.battle_here(x.seen_at),
                'points', coalesce(x.points, (select coalesce(sum(s.points), 0) from private.battle_scores(b.id) s where s.team_id = x.team_id)),
                'place', x.place)
              order by array_position(b.team_order, x.team_id) nulls last, x.joined_at, x.team_id), '[]')
              from public.battle_teams x where x.battle_id = b.id),
    'picks', (select coalesce(jsonb_agg(jsonb_build_object('overall', k.overall, 'round', k.round, 'team_id', k.team_id,
                'player_id', k.player_id, 'slot', k.slot, 'auto', k.auto, 'points', coalesce(k.points, s.points)) order by k.overall), '[]')
              from public.battle_picks k left join private.battle_scores(b.id) s on s.player_id = k.player_id
              where k.battle_id = b.id),
    'on_clock', (select k.overall from public.battle_picks k where k.battle_id = b.id and k.picked_at is null order by k.overall limit 1),
    'queue', (select coalesce(jsonb_agg(q.player_id order by q.rank), '[]') from public.battle_queue q where q.battle_id = b.id and q.team_id = mine),
    'board', (select coalesce(jsonb_agg(jsonb_build_object('team_id', r.team_id, 'battles', r.n, 'wins', r.wins, 'points', r.pts, 'best', r.best)
                order by r.wins desc, r.pts desc, r.team_id), '[]')
              from (select x.team_id, count(*)::integer as n, (count(*) filter (where x.place = 1))::integer as wins,
                           sum(x.points) as pts, max(x.points) as best
                    from public.battle_teams x join public.battles y on y.id = x.battle_id
                    where y.league_id = l.id and y.season = target_season and y.status = 'final'
                    group by x.team_id) r)
  );
end;
$$;

-- The players a week's battle can draft, with their average and kickoff: once the draft starts, its pool.
create function public.battle_players(target_season integer, target_week integer)
returns table (player_id text, value numeric, kickoff timestamptz)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  l public.leagues := (select x from public.leagues x where x.id = private.the_league());
  b public.battles;
  sunday date;
begin
  if not private.can_read(l.id) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  b := (select x from public.battles x where x.league_id = l.id and x.season = target_season and x.week = target_week);
  sunday := coalesce(b.sunday, private.battle_sunday(target_season, target_week));
  if sunday is null then
    return;
  end if;
  if exists (select 1 from public.battle_pool c where c.battle_id = b.id) then
    return query
    select c.player_id, c.value, (select min(g.kickoff) from private.sunday_games(b.season, b.week, b.sunday) g
                                  join public.players p on p.id = c.player_id and p.nfl_team in (g.home, g.away))
    from public.battle_pool c where c.battle_id = b.id;
  else
    return query select c.player_id, c.value, c.kickoff from private.battle_candidates(target_season, target_week, sunday, l.id) c;
  end if;
end;
$$;

-- Row-level security and grants ----------------------------------------------------------------------

alter table public.battles enable row level security;
alter table public.battle_teams enable row level security;
alter table public.battle_picks enable row level security;
alter table public.battle_pool enable row level security;
alter table public.battle_queue enable row level security;

create policy "league members read battles" on public.battles for select to authenticated using (private.can_read(league_id));
create policy "league members read battle teams" on public.battle_teams for select to authenticated
  using (exists (select 1 from public.battles b where b.id = battle_id and private.can_read(b.league_id)));
create policy "league members read battle picks" on public.battle_picks for select to authenticated
  using (exists (select 1 from public.battles b where b.id = battle_id and private.can_read(b.league_id)));
create policy "league members read battle pools" on public.battle_pool for select to authenticated
  using (exists (select 1 from public.battles b where b.id = battle_id and private.can_read(b.league_id)));
create policy "teams read their own battle list" on public.battle_queue for select to authenticated
  using (exists (select 1 from public.members m where m.user_id = (select auth.uid()) and m.team_id = battle_queue.team_id));

revoke all on public.battles, public.battle_teams, public.battle_picks, public.battle_pool, public.battle_queue from anon, authenticated;
grant select on public.battles, public.battle_teams, public.battle_picks, public.battle_pool, public.battle_queue to authenticated;
grant all on public.battles, public.battle_teams, public.battle_picks, public.battle_pool, public.battle_queue to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint),
  private.my_team(bigint) to authenticated;

revoke all on function public.join_battle(integer), public.leave_battle(integer), public.set_battle_queue(bigint, text[]),
  public.set_battle_auto(bigint, boolean), public.check_battle(bigint), public.battle_pick(bigint, text), public.run_battles(),
  public.battle_weeks(integer), public.sunday_battle(integer, integer), public.battle_players(integer, integer)
  from public, anon, authenticated;
grant execute on function public.join_battle(integer), public.leave_battle(integer), public.set_battle_queue(bigint, text[]),
  public.set_battle_auto(bigint, boolean), public.check_battle(bigint), public.battle_pick(bigint, text),
  public.battle_weeks(integer), public.sunday_battle(integer, integer), public.battle_players(integer, integer)
  to authenticated;
grant execute on function public.run_battles() to service_role;
