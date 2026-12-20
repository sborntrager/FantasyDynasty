-- Rookie draft: order, clock, live picks, queues, autopick, rankings, pause, undo and offline entry.
-- A draft takes the existing draft_picks of one season. Commissioners can make any pick, which is also
-- how a draft held offline gets entered.

-- Tables ---------------------------------------------------------------------------------------

alter table public.draft_picks
  add column slot integer,              -- place in its round, set with the draft order
  add column overall integer,           -- pick number in the whole draft
  add column player_id text references public.players,
  add column picked_at timestamptz,
  add column auto boolean not null default false;
create unique index draft_picks_overall on public.draft_picks (league_id, season, overall) where overall is not null;

create table public.drafts (
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  status text not null default 'setup' check (status in ('setup', 'live', 'paused', 'complete')),
  snake boolean not null default false,
  clock_minutes integer not null default 0 check (clock_minutes between 0 and 10080), -- 0 = no clock
  team_order bigint[] not null,          -- round 1 order
  deadline timestamptz,                   -- when the pick on the clock runs out
  remaining_seconds integer,              -- time left on the clock while paused
  started_at timestamptz,
  completed_at timestamptz,
  primary key (league_id, season)
);

-- Each team's private list of players to take, first choice first.
create table public.draft_queue (
  team_id bigint not null references public.teams on delete cascade,
  player_id text not null references public.players,
  rank integer not null,
  primary key (team_id, player_id)
);

-- The league's ranking for a draft: the default board, and what autopick uses after a team's queue.
create table public.draft_rankings (
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  player_id text not null references public.players,
  rank integer not null,
  primary key (league_id, season, player_id)
);

alter table public.teams add column autopick boolean not null default false;

alter table public.transactions drop constraint transactions_kind_check;
alter table public.transactions add constraint transactions_kind_check check (kind in ('add', 'drop', 'claim', 'trade', 'draft'));

-- Helpers --------------------------------------------------------------------------------------

create function private.the_draft(league bigint, draft_season integer) returns public.drafts
language sql stable security definer set search_path = '' as $$
  select d.* from public.drafts d where d.league_id = league and d.season = draft_season;
$$;

-- The first pick not yet made, in draft order.
create function private.current_pick(league bigint, draft_season integer) returns public.draft_picks
language sql stable security definer set search_path = '' as $$
  select p.* from public.draft_picks p
  where p.league_id = league and p.season = draft_season and p.player_id is null and p.overall is not null
  order by p.overall limit 1;
$$;

create function private.on_a_roster(league bigint, player text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.roster_spots r where r.league_id = league and r.player_id = player);
$$;

-- Numbers every pick of the season from the round 1 order. Snake drafts reverse every other round.
create function private.number_picks(league bigint, draft_season integer, team_ids bigint[], snake_order boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  teams_n integer := cardinality(team_ids);
begin
  update public.draft_picks p set slot = null, overall = null where p.league_id = league and p.season = draft_season;
  update public.draft_picks p
    set slot = case when snake_order and p.round % 2 = 0 then teams_n + 1 - o.place else o.place end,
        overall = (p.round - 1) * teams_n + case when snake_order and p.round % 2 = 0 then teams_n + 1 - o.place else o.place end
    from unnest(team_ids) with ordinality o(tid, place)
    where p.league_id = league and p.season = draft_season and p.original_team = o.tid;
end;
$$;

-- The player autopick takes: the first available one in the team's queue, then in the league's rankings.
create function private.choose_player(team bigint, league bigint, draft_season integer) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  choice text;
begin
  select q.player_id into choice from public.draft_queue q
  where q.team_id = team and not private.on_a_roster(league, q.player_id) order by q.rank limit 1;
  if choice is null then
    select r.player_id into choice from public.draft_rankings r
    where r.league_id = league and r.season = draft_season and not private.on_a_roster(league, r.player_id) order by r.rank limit 1;
  end if;
  return choice;
end;
$$;

-- Makes a pick: the player joins the team's active roster (roster limits wait until the season) and the
-- pick is logged. Open trades offering the pick are canceled.
create function private.record_pick(pick bigint, player text, by_autopick boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.draft_picks := (select x from public.draft_picks x where x.id = pick);
begin
  update public.draft_picks x set player_id = player, picked_at = now(), auto = by_autopick where x.id = pick;
  insert into public.roster_spots (league_id, player_id, team_id) values (p.league_id, player, p.team_id);
  update public.trades x set status = 'canceled', done_at = now(), reason = private.pick_label(pick) || ' was used in the draft.'
  where x.status in ('offered', 'review') and exists (select 1 from public.trade_items i where i.trade_id = x.id and i.pick_id = pick);
  perform private.record(p.league_id, 'draft', p.team_id, jsonb_build_array(jsonb_build_object('player', player, 'to', p.team_id, 'pick', pick)));
end;
$$;

-- Puts the next pick on the clock, autopicking for teams that turned autopick on, and finishes the draft
-- after the last pick.
create function private.advance_draft(league bigint, draft_season integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.draft_picks;
  choice text;
begin
  loop
    p := private.current_pick(league, draft_season);
    if p.id is null then
      update public.drafts d set status = 'complete', deadline = null, remaining_seconds = null, completed_at = now()
      where d.league_id = league and d.season = draft_season;
      perform private.log(league, 'draft completed', jsonb_build_object('season', draft_season));
      return;
    end if;
    update public.drafts d set deadline = case when d.clock_minutes > 0 then now() + make_interval(mins => d.clock_minutes) end
    where d.league_id = league and d.season = draft_season;
    if not (select t.autopick from public.teams t where t.id = p.team_id) then
      return;
    end if;
    choice := private.choose_player(p.team_id, league, draft_season);
    if choice is null then
      return;
    end if;
    perform private.record_pick(p.id, choice, true);
  end loop;
end;
$$;

-- Autopicks for every live draft whose clock ran out. With nothing to pick, the clock stops and the pick
-- waits for its team or the commissioner.
create function private.run_draft_clocks() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  d public.drafts;
  p public.draft_picks;
  choice text;
  picked integer := 0;
begin
  for d in select x.* from public.drafts x where x.status = 'live' and x.deadline <= now() loop
    p := private.current_pick(d.league_id, d.season);
    choice := case when p.id is not null then private.choose_player(p.team_id, d.league_id, d.season) end;
    if choice is null then
      update public.drafts x set deadline = null where x.league_id = d.league_id and x.season = d.season;
      continue;
    end if;
    perform private.record_pick(p.id, choice, true);
    perform private.advance_draft(d.league_id, d.season);
    picked := picked + 1;
  end loop;
  return picked;
end;
$$;

-- Draft setup and control (commissioners) ------------------------------------------------------

create function public.setup_draft(draft_season integer, team_ids bigint[], snake_order boolean, clock integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  d public.drafts := private.the_draft(league, draft_season);
begin
  perform private.require_can_manage(league);
  if not exists (select 1 from public.draft_picks p where p.league_id = league and p.season = draft_season) then
    raise exception 'There are no picks for a % draft.', draft_season using errcode = 'P0002';
  end if;
  if d.status is not null and d.status <> 'setup' then
    raise exception 'The % draft has already started.', draft_season using errcode = '23514';
  end if;
  if (select array_agg(t.id order by t.id) from public.teams t where t.league_id = league)
     is distinct from (select array_agg(x order by x) from unnest(team_ids) x) then
    raise exception 'List every team once.' using errcode = '22023';
  end if;
  if clock is null or clock not between 0 and 10080 then
    raise exception 'The pick clock must be from 0 (none) to 10080 minutes.' using errcode = '22023';
  end if;
  insert into public.drafts (league_id, season, snake, clock_minutes, team_order)
  values (league, draft_season, snake_order, clock, team_ids)
  on conflict (league_id, season) do update set snake = excluded.snake, clock_minutes = excluded.clock_minutes, team_order = excluded.team_order;
  perform private.number_picks(league, draft_season, team_ids, snake_order);
  perform private.log(league, 'draft set up', jsonb_build_object('season', draft_season, 'snake', snake_order, 'clock', clock,
    'order', (select jsonb_agg(private.team_name(o.tid) order by o.place) from unnest(team_ids) with ordinality o(tid, place))));
end;
$$;

create function public.start_draft(draft_season integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  d public.drafts := private.the_draft(league, draft_season);
begin
  perform private.require_can_manage(league);
  if d.status is null then
    raise exception 'Set up the % draft first.', draft_season using errcode = 'P0002';
  end if;
  if d.status <> 'setup' then
    raise exception 'The % draft has already started.', draft_season using errcode = '23514';
  end if;
  -- Picks added since setup (more rounds) get numbered too.
  perform private.number_picks(league, draft_season, d.team_order, d.snake);
  update public.drafts x set status = 'live', started_at = now() where x.league_id = league and x.season = draft_season;
  perform private.log(league, 'draft started', jsonb_build_object('season', draft_season));
  perform private.advance_draft(league, draft_season);
end;
$$;

create function public.pause_draft(draft_season integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  d public.drafts := private.the_draft(league, draft_season);
begin
  perform private.require_can_manage(league);
  if d.status is distinct from 'live' then
    raise exception 'The draft isn''t running.' using errcode = '23514';
  end if;
  update public.drafts x set status = 'paused', deadline = null,
    remaining_seconds = case when x.deadline is not null then greatest(0, ceil(extract(epoch from x.deadline - now())))::integer end
  where x.league_id = league and x.season = draft_season;
  perform private.log(league, 'draft paused', jsonb_build_object('season', draft_season));
end;
$$;

create function public.resume_draft(draft_season integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  d public.drafts := private.the_draft(league, draft_season);
  p public.draft_picks := private.current_pick(league, draft_season);
begin
  perform private.require_can_manage(league);
  if d.status is distinct from 'paused' then
    raise exception 'The draft isn''t paused.' using errcode = '23514';
  end if;
  update public.drafts x set status = 'live', remaining_seconds = null,
    deadline = case when x.clock_minutes > 0 then now() + make_interval(secs => coalesce(x.remaining_seconds, x.clock_minutes * 60)) end
  where x.league_id = league and x.season = draft_season;
  perform private.log(league, 'draft resumed', jsonb_build_object('season', draft_season));
  if p.id is null or (select t.autopick from public.teams t where t.id = p.team_id) then
    perform private.advance_draft(league, draft_season);
  end if;
end;
$$;

-- Takes back the latest pick and pauses the draft.
create function public.undo_pick(draft_season integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  d public.drafts := private.the_draft(league, draft_season);
  p public.draft_picks;
begin
  perform private.require_can_manage(league);
  select x.* into p from public.draft_picks x
  where x.league_id = league and x.season = draft_season and x.player_id is not null order by x.overall desc limit 1;
  if d.status is null or d.status = 'setup' or p.id is null then
    raise exception 'There''s no pick to undo.' using errcode = 'P0002';
  end if;
  delete from public.roster_spots r where r.team_id = p.team_id and r.player_id = p.player_id;
  delete from public.transactions x where x.league_id = league and x.kind = 'draft' and x.moves @> jsonb_build_array(jsonb_build_object('pick', p.id));
  update public.draft_picks x set player_id = null, picked_at = null, auto = false where x.id = p.id;
  update public.drafts x set status = 'paused', deadline = null, completed_at = null,
    remaining_seconds = case when x.clock_minutes > 0 then x.clock_minutes * 60 end
  where x.league_id = league and x.season = draft_season;
  perform private.log(league, 'draft pick undone', jsonb_build_object('pick', private.pick_label(p.id), 'player', private.player_name(p.player_id)));
end;
$$;

-- Replaces the league's ranking for a draft, best first. Returns how many players it holds.
create function public.set_draft_rankings(draft_season integer, player_ids text[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  saved integer;
begin
  perform private.require_can_manage(league);
  delete from public.draft_rankings r where r.league_id = league and r.season = draft_season;
  insert into public.draft_rankings (league_id, season, player_id, rank)
  select league, draft_season, u.x, u.n from unnest(player_ids) with ordinality u(x, n)
  where exists (select 1 from public.players p where p.id = u.x)
  order by u.n
  on conflict do nothing;
  get diagnostics saved = row_count;
  perform private.log(league, 'draft rankings loaded', jsonb_build_object('season', draft_season, 'players', saved));
  return saved;
end;
$$;

-- Picks ----------------------------------------------------------------------------------------

-- The team on the clock picks while the draft runs. Commissioners can make the pick on the clock for any
-- team, also while paused (entering a draft held offline).
create function public.make_pick(pick bigint, player text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.draft_picks := (select x from public.draft_picks x where x.id = pick);
  d public.drafts := private.the_draft(p.league_id, p.season);
  commissioner boolean := coalesce(private.can_manage(p.league_id), false);
  owner bigint;
begin
  if p.id is null then
    raise exception 'No such pick.' using errcode = 'P0002';
  end if;
  if not (d.status = 'live' or (commissioner and d.status = 'paused')) then
    raise exception 'The draft isn''t running.' using errcode = '23514';
  end if;
  if p.player_id is not null or p.id is distinct from (private.current_pick(p.league_id, p.season)).id then
    raise exception 'That pick isn''t on the clock.' using errcode = '23514';
  end if;
  if not commissioner and private.my_team(p.league_id) is distinct from p.team_id then
    raise exception 'It''s not your pick.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.players x where x.id = player) then
    raise exception 'No such player.' using errcode = 'P0002';
  end if;
  owner := (select r.team_id from public.roster_spots r where r.league_id = p.league_id and r.player_id = player);
  if owner is not null then
    raise exception '% is on %.', private.player_name(player), private.team_name(owner) using errcode = '23505';
  end if;
  perform private.record_pick(pick, player, false);
  if d.status = 'live' then
    perform private.advance_draft(p.league_id, p.season);
  elsif private.current_pick(p.league_id, p.season) is null then
    perform private.advance_draft(p.league_id, p.season); -- the last pick finishes the draft
  else
    update public.drafts x set remaining_seconds = case when x.clock_minutes > 0 then x.clock_minutes * 60 end
    where x.league_id = p.league_id and x.season = p.season;
  end if;
end;
$$;

-- Anyone in the league can ask for an expired clock to be handled; it only acts once time is up.
create function public.check_draft_clock() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can_read(private.the_league()) then
    raise exception 'You''re not in the league.' using errcode = '42501';
  end if;
  return private.run_draft_clocks();
end;
$$;

-- Your team's queue, replaced in full, first choice first.
create function public.set_queue(player_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mine bigint := private.require_team(private.the_league());
begin
  if cardinality(player_ids) > 200 then
    raise exception 'Queues hold up to 200 players.' using errcode = '22023';
  end if;
  delete from public.draft_queue q where q.team_id = mine;
  insert into public.draft_queue (team_id, player_id, rank)
  select mine, u.x, u.n from unnest(player_ids) with ordinality u(x, n)
  where exists (select 1 from public.players p where p.id = u.x)
  order by u.n
  on conflict do nothing;
end;
$$;

-- With autopick on, your picks are made for you as soon as you're on the clock.
create function public.set_autopick(turn_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  d public.drafts;
begin
  update public.teams t set autopick = coalesce(turn_on, false) where t.id = mine;
  if turn_on then
    for d in select x.* from public.drafts x where x.league_id = league and x.status = 'live' loop
      if (private.current_pick(league, d.season)).team_id = mine then
        perform private.advance_draft(league, d.season);
      end if;
    end loop;
  end if;
end;
$$;

-- Used picks can't be traded or reassigned --------------------------------------------------------

create or replace function private.check_trade_assets(trade bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  missing text;
begin
  select string_agg(private.pick_label(i.pick_id), ', ') into missing
  from public.trade_items i join public.draft_picks p on p.id = i.pick_id
  where i.trade_id = trade and p.player_id is not null;
  if missing is not null then
    raise exception 'Already used in the draft: %.', missing using errcode = '23514';
  end if;
  select string_agg(coalesce(private.player_name(i.player_id), private.pick_label(i.pick_id)), ', ') into missing
  from public.trade_items i
  where i.trade_id = trade and not exists (
    select 1 from public.roster_spots r where i.player_id is not null and r.player_id = i.player_id and r.team_id = i.from_team
    union all
    select 1 from public.draft_picks p where i.pick_id is not null and p.id = i.pick_id and p.team_id = i.from_team);
  if missing is not null then
    raise exception 'Not with the team giving them: %.', missing using errcode = '23514';
  end if;
end;
$$;

create or replace function public.set_pick_owner(pick bigint, team bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.draft_picks := (select x from public.draft_picks x where x.id = pick);
begin
  if p.id is null then
    raise exception 'No such pick.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(p.league_id);
  if p.player_id is not null then
    raise exception 'That pick has been used.' using errcode = '23514';
  end if;
  if not exists (select 1 from public.teams t where t.id = team and t.league_id = p.league_id) then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  if p.team_id = team then
    return;
  end if;
  update public.draft_picks x set team_id = team where x.id = pick;
  perform private.log(p.league_id, 'pick moved', jsonb_build_object('pick', private.pick_label(pick),
    'from', private.team_name(p.team_id), 'to', private.team_name(team)));
end;
$$;

-- Changing the number of rounds leaves drafts that have started alone.
create or replace function private.sync_picks(league bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = league);
  rounds integer := (l.rules ->> 'draft_rounds')::integer;
  traded text;
begin
  select string_agg(distinct p.round::text, ', ') into traded from public.draft_picks p
  where p.league_id = league and p.season > l.season and p.round > rounds
    and not exists (select 1 from public.drafts d where d.league_id = league and d.season = p.season and d.status <> 'setup')
    and (p.team_id <> p.original_team or exists (select 1 from public.trade_items i join public.trades x on x.id = i.trade_id
                                                  where i.pick_id = p.id and x.status = 'completed'));
  if traded is not null then
    raise exception 'Round % picks have been traded, so the draft can''t be that short.', traded using errcode = '23514';
  end if;
  update public.trades x set status = 'canceled', reason = 'A draft pick in it no longer exists.', done_at = now()
  where x.status in ('offered', 'review') and exists (
    select 1 from public.trade_items i join public.draft_picks p on p.id = i.pick_id
    where i.trade_id = x.id and p.league_id = league and p.season > l.season and p.round > rounds
      and not exists (select 1 from public.drafts d where d.league_id = league and d.season = p.season and d.status <> 'setup'));
  delete from public.draft_picks p where p.league_id = league and p.season > l.season and p.round > rounds
    and not exists (select 1 from public.drafts d where d.league_id = league and d.season = p.season and d.status <> 'setup');
  insert into public.draft_picks (league_id, season, round, original_team, team_id)
  select league, s, r, t.id, t.id
  from generate_series(l.season + 1, l.season + 3) s, generate_series(1, rounds) r, public.teams t
  where t.league_id = league
    and not exists (select 1 from public.drafts d where d.league_id = league and d.season = s and d.status <> 'setup')
  on conflict (league_id, season, round, original_team) do nothing;
end;
$$;

-- The scheduled job also runs out draft clocks.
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
  summary := jsonb_build_object('claims', claims, 'trades', reviewed, 'picks', private.run_draft_clocks());
  insert into public.job_runs (job, finished_at, detail) values ('waivers and trades', now(), summary)
  on conflict (job) do update set finished_at = now(), detail = excluded.detail;
  return summary;
end;
$$;

-- Row-level security and grants ----------------------------------------------------------------

alter table public.drafts enable row level security;
alter table public.draft_queue enable row level security;
alter table public.draft_rankings enable row level security;

create policy "league members read drafts" on public.drafts
  for select to authenticated using (private.can_read(league_id));
create policy "league members read draft rankings" on public.draft_rankings
  for select to authenticated using (private.can_read(league_id));
create policy "teams read their own queue" on public.draft_queue
  for select to authenticated using (exists (select 1 from public.members m where m.user_id = (select auth.uid()) and m.team_id = draft_queue.team_id));

revoke all on public.drafts, public.draft_queue, public.draft_rankings from anon, authenticated;
grant select on public.drafts, public.draft_queue, public.draft_rankings to authenticated;
grant all on public.drafts, public.draft_queue, public.draft_rankings to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint),
  private.my_team(bigint) to authenticated;

revoke all on function public.setup_draft(integer, bigint[], boolean, integer), public.start_draft(integer), public.pause_draft(integer),
  public.resume_draft(integer), public.undo_pick(integer), public.set_draft_rankings(integer, text[]), public.make_pick(bigint, text),
  public.check_draft_clock(), public.set_queue(text[]), public.set_autopick(boolean)
  from public, anon, authenticated;
grant execute on function public.setup_draft(integer, bigint[], boolean, integer), public.start_draft(integer), public.pause_draft(integer),
  public.resume_draft(integer), public.undo_pick(integer), public.set_draft_rankings(integer, text[]), public.make_pick(bigint, text),
  public.check_draft_clock(), public.set_queue(text[]), public.set_autopick(boolean)
  to authenticated;
