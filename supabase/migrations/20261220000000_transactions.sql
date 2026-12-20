-- Transactions: free agents, waivers, trades with future draft picks, the transaction log and add limits.
-- League times are US Eastern: waivers clear at 3 AM, and add-limit weeks start Wednesday.

-- Settings -------------------------------------------------------------------------------------

-- `season` is the season in progress (or just finished); the next three rookie drafts' picks exist.
alter table public.leagues
  add column season integer not null default 2026 check (season between 2000 and 2100),
  add column rules jsonb not null default '{"waiver_type": "rolling", "faab_budget": 100, "waiver_days": 2,
    "weekly_adds": 0, "season_adds": 0, "trade_review": "commissioner", "review_days": 1, "veto_votes": 4,
    "trade_deadline": null, "draft_rounds": 4}';
alter table public.leagues alter column season drop default;

create function private.check_rules(rules jsonb) returns void
language plpgsql stable set search_path = '' as $$
declare
  -- [lowest, highest, label]; 0 adds means no limit.
  numbers jsonb := '{"faab_budget": [0, 1000, "The FAAB budget"], "waiver_days": [0, 7, "Days on waivers"],
    "weekly_adds": [0, 50, "Adds per week"], "season_adds": [0, 500, "Adds per season"], "review_days": [1, 7, "Review days"],
    "veto_votes": [1, 11, "Votes to veto"], "draft_rounds": [1, 10, "Rookie draft rounds"]}';
  k text;
  n numeric;
begin
  if jsonb_typeof(rules) is distinct from 'object'
    or (select array_agg(key order by key) from jsonb_object_keys(rules) key)
       is distinct from (select array_agg(key order by key) from unnest(array['waiver_type', 'trade_review', 'trade_deadline']
         || array(select jsonb_object_keys(numbers))) key) then
    raise exception 'Rules must list exactly: waiver_type, faab_budget, waiver_days, weekly_adds, season_adds, trade_review, review_days, veto_votes, trade_deadline, draft_rounds.'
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

-- Teams carry their place in the waiver order (1 claims first) and the FAAB they have left.
alter table public.teams
  add column waiver_priority integer,
  add column faab_left integer not null default 100 check (faab_left >= 0);
update public.teams t set waiver_priority = o.n
  from (select id, row_number() over (partition by league_id order by id) as n from public.teams) o where o.id = t.id;
alter table public.teams
  alter column waiver_priority set not null,
  add constraint teams_waiver_priority unique (league_id, waiver_priority) deferrable;

-- Tables ---------------------------------------------------------------------------------------

-- Dropped players wait here until the waiver run after `until`, then become free agents.
create table public.waivers (
  league_id bigint not null references public.leagues on delete cascade,
  player_id text not null references public.players,
  until timestamptz not null,
  primary key (league_id, player_id)
);

create table public.waiver_claims (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  team_id bigint not null references public.teams on delete cascade,
  player_id text not null references public.players,
  drop_player_id text references public.players,
  bid integer not null default 0 check (bid >= 0),
  rank integer not null,                 -- the team's own order of preference
  status text not null default 'pending' check (status in ('pending', 'won', 'lost')),
  result text,                           -- why a claim lost
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create unique index waiver_claims_one_pending on public.waiver_claims (team_id, player_id) where status = 'pending';

-- Picks for future rookie drafts. The pick's place in its round is set at draft time (Phase 3).
create table public.draft_picks (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  round integer not null check (round between 1 and 10),
  original_team bigint not null references public.teams on delete cascade,
  team_id bigint not null references public.teams on delete cascade,
  unique (league_id, season, round, original_team)
);
create index draft_picks_team on public.draft_picks (team_id);

-- Two-team trades. An offer is accepted or rejected; accepted trades may wait out a review period.
create table public.trades (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  from_team bigint not null references public.teams on delete cascade,
  to_team bigint not null references public.teams on delete cascade,
  status text not null default 'offered' check (status in ('offered', 'review', 'completed', 'rejected', 'canceled', 'vetoed', 'failed')),
  note text check (char_length(note) <= 300),
  reason text,                           -- why it was canceled, vetoed or failed
  veto_count integer not null default 0,
  created_at timestamptz not null default now(),
  review_ends timestamptz,
  done_at timestamptz,
  check (from_team <> to_team)
);
create index trades_open on public.trades (league_id) where status in ('offered', 'review');

create table public.trade_items (
  trade_id bigint not null references public.trades on delete cascade,
  from_team bigint not null references public.teams on delete cascade,
  player_id text references public.players,
  pick_id bigint references public.draft_picks on delete cascade,
  check ((player_id is null) <> (pick_id is null))
);
create index trade_items_trade on public.trade_items (trade_id);

create table public.trade_votes (
  trade_id bigint not null references public.trades on delete cascade,
  team_id bigint not null references public.teams on delete cascade,
  primary key (trade_id, team_id)
);

-- The transaction log. `moves` lists each player or pick with the team it left and the team it joined.
create table public.transactions (
  id bigint generated always as identity primary key,
  league_id bigint not null references public.leagues on delete cascade,
  season integer not null,
  kind text not null check (kind in ('add', 'drop', 'claim', 'trade')),
  team_id bigint references public.teams on delete set null,  -- the team that made the move; none for trades
  moves jsonb not null,
  bid integer,
  trade_id bigint references public.trades on delete set null,
  created_at timestamptz not null default now()
);
create index transactions_recent on public.transactions (league_id, id desc);
create index transactions_team on public.transactions (team_id, created_at);

-- Helpers --------------------------------------------------------------------------------------

create function private.my_team(league bigint) returns bigint
language sql stable security definer set search_path = '' as $$
  select team_id from public.members where league_id = league and user_id = (select auth.uid());
$$;

create function private.require_team(league bigint) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare
  mine bigint := private.my_team(league);
begin
  if mine is null then
    raise exception 'You don''t manage a team.' using errcode = '42501';
  end if;
  return mine;
end;
$$;

create function private.player_name(player text) returns text
language sql stable security definer set search_path = '' as $$
  select name from public.players where id = player;
$$;

create function private.pick_label(pick bigint) returns text
language sql stable security definer set search_path = '' as $$
  select p.season || ' round ' || p.round || ' (' || t.name || ')'
  from public.draft_picks p join public.teams t on t.id = p.original_team where p.id = pick;
$$;

create function private.active_limit(league bigint) returns integer
language sql stable security definer set search_path = '' as $$
  select sum(s.value::integer)::integer from public.leagues l, jsonb_each_text(l.roster_slots) s
  where l.id = league and s.key not in ('IR', 'TAXI');
$$;

create function private.eastern(at_time timestamptz) returns text
language sql stable set search_path = '' as $$
  select to_char(at_time at time zone 'America/New_York', 'Dy Mon FMDD, FMHH12 AM') || ' ET';
$$;

-- The first 3 AM Eastern at least `days` days from now.
create function private.waiver_clear_time(days integer) returns timestamptz
language sql stable set search_path = '' as $$
  select (date_trunc('day', eastern_time - interval '3 hours') + interval '1 day 3 hours') at time zone 'America/New_York'
  from (select (now() + make_interval(days => days)) at time zone 'America/New_York' as eastern_time) x;
$$;

-- Add-limit weeks start Wednesday at midnight Eastern, after Monday night's game.
create function private.week_start() returns timestamptz
language sql stable set search_path = '' as $$
  select (date_trunc('week', (now() at time zone 'America/New_York') - interval '2 days') + interval '2 days') at time zone 'America/New_York';
$$;

create function private.record(league bigint, kind text, team bigint, moves jsonb, bid integer default null, trade bigint default null)
returns void
language sql security definer set search_path = '' as $$
  insert into public.transactions (league_id, season, kind, team_id, moves, bid, trade_id)
  select l.id, l.season, kind, team, moves, bid, trade from public.leagues l where l.id = league;
$$;

-- Fails when a team has made more adds (free agents and won claims) than the league allows.
create function private.check_add_limits(team bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x join public.teams t on t.league_id = x.id where t.id = team);
  weekly integer := (l.rules ->> 'weekly_adds')::integer;
  seasonal integer := (l.rules ->> 'season_adds')::integer;
begin
  if weekly > 0 and (select count(*) from public.transactions x
      where x.team_id = team and x.kind in ('add', 'claim') and x.created_at >= private.week_start()) > weekly then
    raise exception '% has used all % adds for this week. Weeks start Wednesday.', private.team_name(team), weekly using errcode = '23514';
  end if;
  if seasonal > 0 and (select count(*) from public.transactions x
      where x.team_id = team and x.kind in ('add', 'claim') and x.season = l.season) > seasonal then
    raise exception '% has used all % adds for the season.', private.team_name(team), seasonal using errcode = '23514';
  end if;
end;
$$;

-- Takes a player off a team. They go on waivers when the league has a waiver period.
create function private.release(team bigint, player text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x join public.teams t on t.league_id = x.id where t.id = team);
begin
  delete from public.roster_spots r where r.team_id = team and r.player_id = player;
  if not found then
    raise exception '% isn''t on %.', coalesce(private.player_name(player), 'That player'), private.team_name(team) using errcode = 'P0002';
  end if;
  if (l.rules ->> 'waiver_days')::integer > 0 then
    insert into public.waivers (league_id, player_id, until)
    values (l.id, player, private.waiver_clear_time((l.rules ->> 'waiver_days')::integer));
  end if;
end;
$$;

-- Fails unless the player is a free agent: active in the NFL, on no team and not on waivers.
create function private.check_free_agent(league bigint, player text) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  p public.players := (select x from public.players x where x.id = player);
  owner bigint := (select r.team_id from public.roster_spots r where r.league_id = league and r.player_id = player);
  clears timestamptz := (select w.until from public.waivers w where w.league_id = league and w.player_id = player);
begin
  if p.id is null then
    raise exception 'No such player.' using errcode = 'P0002';
  end if;
  if owner is not null then
    raise exception '% is on %.', p.name, private.team_name(owner) using errcode = '23505';
  end if;
  if clears is not null then
    raise exception '% is on waivers until %. Put in a claim instead.', p.name, private.eastern(clears) using errcode = '23514';
  end if;
  if not p.active then
    raise exception '% isn''t an active NFL player.', p.name using errcode = '23514';
  end if;
end;
$$;

-- Checks a claim's drop and bid, and that the roster has room for the player claimed.
create function private.check_claim(team bigint, drop_player text, bid_amount integer) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  t public.teams := (select x from public.teams x where x.id = team);
  faab boolean := (select l.rules ->> 'waiver_type' = 'faab' from public.leagues l where l.id = t.league_id);
  drop_status public.roster_status := (select r.status from public.roster_spots r where r.team_id = team and r.player_id = drop_player);
begin
  if drop_player is not null and drop_status is null then
    raise exception '% isn''t on your team.', coalesce(private.player_name(drop_player), 'That player') using errcode = 'P0002';
  end if;
  if bid_amount is null or bid_amount < 0 or (not faab and bid_amount <> 0) then
    raise exception 'Bids are whole dollars, and only in FAAB leagues.' using errcode = '22023';
  end if;
  if bid_amount > t.faab_left then
    raise exception 'You have $% of FAAB left.', t.faab_left using errcode = '23514';
  end if;
  if (select count(*) from public.roster_spots r where r.team_id = team and r.status = 'active')
      + 1 - (case when drop_status = 'active' then 1 else 0 end) > private.active_limit(t.league_id) then
    raise exception 'Your roster is full. Choose a player to drop.' using errcode = '23514';
  end if;
end;
$$;

-- Fails unless every player and pick in the trade is still with the team giving it.
create function private.check_trade_assets(trade bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  missing text;
begin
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

-- Fails when the trade would leave the team over its active roster limit. Players received join the active roster.
create function private.check_trade_room(trade bigint, team bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  after_trade bigint;
  most integer := private.active_limit((select league_id from public.teams where id = team));
begin
  select (select count(*) from public.roster_spots r where r.team_id = team and r.status = 'active'
            and not exists (select 1 from public.trade_items i where i.trade_id = trade and i.player_id = r.player_id))
       + (select count(*) from public.trade_items i where i.trade_id = trade and i.player_id is not null and i.from_team <> team)
    into after_trade;
  if after_trade > most then
    raise exception '% would have % active players after this trade; the limit is %. Drop someone first.',
      private.team_name(team), after_trade, most using errcode = '23514';
  end if;
end;
$$;

create function private.check_trade_deadline(league bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  deadline date := (select (l.rules ->> 'trade_deadline')::date from public.leagues l where l.id = league);
begin
  if deadline < (now() at time zone 'America/New_York')::date then
    raise exception 'The trade deadline (%) has passed.', to_char(deadline, 'Mon FMDD') using errcode = '23514';
  end if;
end;
$$;

create function private.trade_teams(trade bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_array(private.team_name(from_team), private.team_name(to_team)) from public.trades where id = trade;
$$;

-- Moves everything in the trade, logs it and marks it completed.
create function private.complete_trade(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tr public.trades := (select x from public.trades x where x.id = trade);
  changes jsonb;
begin
  perform private.check_trade_assets(trade);
  perform private.check_trade_room(trade, tr.from_team);
  perform private.check_trade_room(trade, tr.to_team);
  -- Completed before anything moves, so only the other open trades with these players and picks are canceled.
  update public.trades x set status = 'completed', done_at = now() where x.id = trade;
  update public.roster_spots r
    set team_id = case when i.from_team = tr.from_team then tr.to_team else tr.from_team end, status = 'active', acquired_at = now()
    from public.trade_items i where i.trade_id = trade and i.player_id = r.player_id and r.league_id = tr.league_id;
  update public.draft_picks p
    set team_id = case when i.from_team = tr.from_team then tr.to_team else tr.from_team end
    from public.trade_items i where i.trade_id = trade and i.pick_id = p.id;
  select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('player', i.player_id, 'pick', i.pick_id, 'from', i.from_team,
           'to', case when i.from_team = tr.from_team then tr.to_team else tr.from_team end)))
    into changes from public.trade_items i where i.trade_id = trade;
  perform private.record(tr.league_id, 'trade', null, changes, null, trade);
  perform private.check_roster_room(tr.from_team);
  perform private.check_roster_room(tr.to_team);
end;
$$;

-- Creates the next three seasons' picks for every round, and removes rounds the league no longer has.
create function private.sync_picks(league bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  l public.leagues := (select x from public.leagues x where x.id = league);
  rounds integer := (l.rules ->> 'draft_rounds')::integer;
  traded text;
begin
  select string_agg(distinct p.round::text, ', ') into traded from public.draft_picks p
  where p.league_id = league and p.season > l.season and p.round > rounds
    and (p.team_id <> p.original_team or exists (select 1 from public.trade_items i join public.trades x on x.id = i.trade_id
                                                  where i.pick_id = p.id and x.status = 'completed'));
  if traded is not null then
    raise exception 'Round % picks have been traded, so the draft can''t be that short.', traded using errcode = '23514';
  end if;
  update public.trades x set status = 'canceled', reason = 'A draft pick in it no longer exists.', done_at = now()
  where x.status in ('offered', 'review') and exists (
    select 1 from public.trade_items i join public.draft_picks p on p.id = i.pick_id
    where i.trade_id = x.id and p.league_id = league and p.season > l.season and p.round > rounds);
  delete from public.draft_picks p where p.league_id = league and p.season > l.season and p.round > rounds;
  insert into public.draft_picks (league_id, season, round, original_team, team_id)
  select league, s, r, t.id, t.id
  from generate_series(l.season + 1, l.season + 3) s, generate_series(1, rounds) r, public.teams t
  where t.league_id = league
  on conflict (league_id, season, round, original_team) do nothing;
end;
$$;

select private.sync_picks(id) from public.leagues;

-- Keeping things consistent --------------------------------------------------------------------

-- A player joining a team leaves waivers, and every other claim on them loses.
create function private.on_roster_added() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.waivers w where w.league_id = new.league_id and w.player_id = new.player_id;
  update public.waiver_claims c set status = 'lost', result = 'Went to ' || private.team_name(new.team_id) || '.', processed_at = now()
  where c.league_id = new.league_id and c.player_id = new.player_id and c.status = 'pending';
  return null;
end;
$$;
create trigger roster_added after insert on public.roster_spots for each row execute function private.on_roster_added();

-- When a player or pick leaves a team, open trades offering it from that team are canceled.
create function private.on_player_left() returns trigger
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
  return null;
end;
$$;
create trigger player_left after update of team_id or delete on public.roster_spots
  for each row execute function private.on_player_left();

create function private.on_pick_moved() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.team_id = old.team_id then
    return null;
  end if;
  update public.trades x set status = 'canceled', done_at = now(),
    reason = private.team_name(old.team_id) || ' no longer has ' || private.pick_label(old.id) || '.'
  where x.status in ('offered', 'review') and exists (
    select 1 from public.trade_items i where i.trade_id = x.id and i.from_team = old.team_id and i.pick_id = old.id);
  return null;
end;
$$;
create trigger pick_moved after update of team_id on public.draft_picks for each row execute function private.on_pick_moved();

-- Settings -------------------------------------------------------------------------------------

drop function public.update_league(text, jsonb, jsonb);

create function public.update_league(new_name text, new_scoring jsonb, new_slots jsonb, new_rules jsonb) returns void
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

  update public.leagues set name = btrim(new_name), scoring = new_scoring, roster_slots = new_slots, rules = new_rules where id = league.id;
  -- A new budget keeps what each team has spent.
  if changes ? 'faab_budget' then
    update public.teams t set faab_left = greatest(0, t.faab_left + (new_rules ->> 'faab_budget')::integer - (league.rules ->> 'faab_budget')::integer)
    where t.league_id = league.id;
  end if;
  if changes ? 'draft_rounds' then
    perform private.sync_picks(league.id);
  end if;
  perform private.log(league.id, 'settings changed', changes);
end;
$$;

-- Free agents and roster moves -----------------------------------------------------------------

-- Adds a free agent to your team right away, dropping a player in the same move if you choose one.
create function public.add_player(player text, drop_player text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  changes jsonb := jsonb_build_array(jsonb_build_object('player', player, 'to', mine));
begin
  perform private.check_free_agent(league, player);
  if drop_player is not null then
    perform private.release(mine, drop_player);
    changes := changes || jsonb_build_object('player', drop_player, 'from', mine);
  end if;
  insert into public.roster_spots (league_id, player_id, team_id) values (league, player, mine);
  perform private.check_roster_room(mine);
  perform private.record(league, 'add', mine, changes);
  perform private.check_add_limits(mine);
end;
$$;

create function public.drop_player(player text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
begin
  perform private.release(mine, player);
  perform private.record(league, 'drop', mine, jsonb_build_array(jsonb_build_object('player', player, 'from', mine)));
end;
$$;

-- Moves one of your players between active, IR and the taxi squad.
create function public.set_roster_status(player text, new_status public.roster_status) returns void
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
  perform private.check_roster_room(mine);
end;
$$;

-- Waivers --------------------------------------------------------------------------------------

create function public.claim_player(player text, drop_player text default null, bid_amount integer default 0) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  clears timestamptz := (select w.until from public.waivers w where w.league_id = league and w.player_id = player);
  claim bigint;
begin
  if clears is null then
    if exists (select 1 from public.roster_spots r where r.league_id = league and r.player_id = player) then
      raise exception '% is on a team.', coalesce(private.player_name(player), 'That player') using errcode = '23505';
    end if;
    raise exception '% isn''t on waivers. Add them as a free agent instead.', coalesce(private.player_name(player), 'That player') using errcode = '23514';
  end if;
  if clears <= now() then
    raise exception 'Waivers on % have closed. Results come within a few minutes.', private.player_name(player) using errcode = '23514';
  end if;
  if exists (select 1 from public.waiver_claims c where c.team_id = mine and c.player_id = player and c.status = 'pending') then
    raise exception 'You already have a claim on %. Change that one instead.', private.player_name(player) using errcode = '23505';
  end if;
  perform private.check_claim(mine, drop_player, bid_amount);
  insert into public.waiver_claims (league_id, team_id, player_id, drop_player_id, bid, rank)
  values (league, mine, player, drop_player, bid_amount,
          1 + coalesce((select max(c.rank) from public.waiver_claims c where c.team_id = mine and c.status = 'pending'), 0))
  returning id into claim;
  return claim;
end;
$$;

-- Your pending claim, or an error.
create function private.my_claim(claim bigint) returns public.waiver_claims
language plpgsql stable security definer set search_path = '' as $$
declare
  c public.waiver_claims := (select x from public.waiver_claims x where x.id = claim);
begin
  if c.id is null or c.status <> 'pending' or c.team_id is distinct from private.my_team(c.league_id) then
    raise exception 'That claim is no longer pending.' using errcode = 'P0002';
  end if;
  return c;
end;
$$;

create function public.update_claim(claim bigint, drop_player text, bid_amount integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  c public.waiver_claims := private.my_claim(claim);
begin
  if (select w.until from public.waivers w where w.league_id = c.league_id and w.player_id = c.player_id) <= now() then
    raise exception 'Waivers on % have closed.', private.player_name(c.player_id) using errcode = '23514';
  end if;
  perform private.check_claim(c.team_id, drop_player, bid_amount);
  update public.waiver_claims x set drop_player_id = drop_player, bid = bid_amount where x.id = claim;
end;
$$;

create function public.cancel_claim(claim bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.my_claim(claim);
  delete from public.waiver_claims x where x.id = claim;
end;
$$;

-- Sets the order your claims are tried in, first choice first.
create function public.order_claims(claims bigint[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mine bigint := private.require_team(private.the_league());
begin
  if (select array_agg(x.id order by x.id) from public.waiver_claims x where x.team_id = mine and x.status = 'pending')
     is distinct from (select array_agg(c order by c) from unnest(claims) c) then
    raise exception 'List each of your pending claims once.' using errcode = '22023';
  end if;
  update public.waiver_claims x set rank = o.n from unnest(claims) with ordinality o(id, n) where x.id = o.id;
end;
$$;

-- Wins one claim, or raises the reason it loses. The caller's savepoint undoes a partial win.
create function private.win_claim(claim bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  c public.waiver_claims := (select x from public.waiver_claims x where x.id = claim);
  t public.teams := (select x from public.teams x where x.id = c.team_id);
  faab boolean := (select l.rules ->> 'waiver_type' = 'faab' from public.leagues l where l.id = c.league_id);
  changes jsonb := jsonb_build_array(jsonb_build_object('player', c.player_id, 'to', c.team_id));
begin
  if faab and c.bid > t.faab_left then
    raise exception 'Not enough FAAB left ($%).', t.faab_left;
  end if;
  -- Marked won first, so adding the player doesn't mark this claim lost with the others.
  update public.waiver_claims x set status = 'won', result = null, processed_at = now() where x.id = claim;
  if c.drop_player_id is not null then
    perform private.release(c.team_id, c.drop_player_id);
    changes := changes || jsonb_build_object('player', c.drop_player_id, 'from', c.team_id);
  end if;
  insert into public.roster_spots (league_id, player_id, team_id) values (c.league_id, c.player_id, c.team_id);
  perform private.check_roster_room(c.team_id);
  -- The winner pays its bid and moves to the back of the waiver order.
  update public.teams x set faab_left = x.faab_left - case when faab then c.bid else 0 end where x.id = t.id;
  update public.teams x
    set waiver_priority = case when x.id = t.id then (select count(*) from public.teams y where y.league_id = t.league_id)
                               else x.waiver_priority - 1 end
    where x.league_id = t.league_id and x.waiver_priority >= t.waiver_priority;
  perform private.record(c.league_id, 'claim', c.team_id, changes, case when faab then c.bid end);
  perform private.check_add_limits(c.team_id);
end;
$$;

-- Runs the claims on every player whose waiver period has ended: highest bid first in FAAB leagues,
-- then waiver order, then each team's own order. Unclaimed players become free agents.
create function private.process_waivers(league bigint) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  faab boolean := (select l.rules ->> 'waiver_type' = 'faab' from public.leagues l where l.id = league);
  next_claim bigint;
  processed integer := 0;
begin
  loop
    next_claim := null;
    select c.id into next_claim
    from public.waiver_claims c
    join public.waivers w on w.league_id = c.league_id and w.player_id = c.player_id
    join public.teams t on t.id = c.team_id
    where c.league_id = league and c.status = 'pending' and w.until <= now()
    order by case when faab then c.bid else 0 end desc, t.waiver_priority, c.rank, c.id
    limit 1;
    exit when next_claim is null;
    processed := processed + 1;
    begin
      perform private.win_claim(next_claim);
    exception when others then
      update public.waiver_claims x set status = 'lost', result = sqlerrm, processed_at = now() where x.id = next_claim;
    end;
  end loop;
  delete from public.waivers w where w.league_id = league and w.until <= now();
  return processed;
end;
$$;

-- Trades ---------------------------------------------------------------------------------------

-- Offers a trade to another team. Each side gives at least one player or pick. With `counter_to`,
-- the offer answers one made to you, which is rejected.
create function public.propose_trade(with_team bigint, give_players text[], give_picks bigint[], get_players text[], get_picks bigint[],
  message text default null, counter_to bigint default null) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
  mine bigint := private.require_team(league);
  trade bigint;
begin
  if with_team = mine or not exists (select 1 from public.teams t where t.id = with_team and t.league_id = league) then
    raise exception 'Choose another team to trade with.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.members m where m.team_id = with_team) then
    raise exception '% has no manager to answer an offer.', private.team_name(with_team) using errcode = '23514';
  end if;
  perform private.check_trade_deadline(league);
  if coalesce(cardinality(give_players), 0) + coalesce(cardinality(give_picks), 0) = 0
     or coalesce(cardinality(get_players), 0) + coalesce(cardinality(get_picks), 0) = 0 then
    raise exception 'Each side has to give at least one player or pick.' using errcode = '22023';
  end if;
  if char_length(message) > 300 then
    raise exception 'Keep the message to 300 characters.' using errcode = '22023';
  end if;
  if counter_to is not null then
    update public.trades x set status = 'rejected', reason = 'Countered', done_at = now()
    where x.id = counter_to and x.to_team = mine and x.from_team = with_team and x.status = 'offered';
    if not found then
      raise exception 'That offer is no longer open.' using errcode = 'P0002';
    end if;
  end if;

  insert into public.trades (league_id, from_team, to_team, note) values (league, mine, with_team, nullif(btrim(message), ''))
  returning id into trade;
  insert into public.trade_items (trade_id, from_team, player_id)
  select trade, mine, x from unnest(give_players) x union select trade, with_team, x from unnest(get_players) x;
  insert into public.trade_items (trade_id, from_team, pick_id)
  select trade, mine, x from unnest(give_picks) x union select trade, with_team, x from unnest(get_picks) x;
  perform private.check_trade_assets(trade);
  perform private.check_trade_room(trade, mine);
  return trade;
end;
$$;

create function private.open_trade(trade bigint, answering_team text) returns public.trades
language plpgsql stable security definer set search_path = '' as $$
declare
  tr public.trades := (select x from public.trades x where x.id = trade);
begin
  if tr.id is null or tr.status <> 'offered'
     or private.my_team(tr.league_id) is distinct from (case answering_team when 'to' then tr.to_team else tr.from_team end) then
    raise exception 'That offer is no longer open.' using errcode = 'P0002';
  end if;
  return tr;
end;
$$;

-- The team offered a trade accepts it. It completes now, or after the league's review period.
create function public.accept_trade(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tr public.trades := private.open_trade(trade, 'to');
  l public.leagues := (select x from public.leagues x where x.id = tr.league_id);
begin
  perform private.check_trade_deadline(tr.league_id);
  perform private.check_trade_assets(trade);
  perform private.check_trade_room(trade, tr.from_team);
  perform private.check_trade_room(trade, tr.to_team);
  if l.rules ->> 'trade_review' = 'none' then
    perform private.complete_trade(trade);
  else
    update public.trades x set status = 'review', review_ends = now() + make_interval(days => (l.rules ->> 'review_days')::integer)
    where x.id = trade;
  end if;
end;
$$;

create function public.reject_trade(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.open_trade(trade, 'to');
  update public.trades x set status = 'rejected', done_at = now() where x.id = trade;
end;
$$;

create function public.cancel_trade(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.open_trade(trade, 'from');
  update public.trades x set status = 'canceled', done_at = now() where x.id = trade;
end;
$$;

-- A team not in the trade votes to veto it. Enough votes and it's vetoed.
create function public.vote_veto(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tr public.trades := (select x from public.trades x where x.id = trade);
  l public.leagues := (select x from public.leagues x where x.id = tr.league_id);
  mine bigint := private.require_team(coalesce(tr.league_id, private.the_league()));
  votes integer;
begin
  if tr.id is null or tr.status <> 'review' then
    raise exception 'That trade isn''t up for review.' using errcode = 'P0002';
  end if;
  if l.rules ->> 'trade_review' <> 'vote' then
    raise exception 'This league doesn''t vote on trades.' using errcode = '42501';
  end if;
  if mine in (tr.from_team, tr.to_team) then
    raise exception 'You can''t vote on your own trade.' using errcode = '42501';
  end if;
  insert into public.trade_votes (trade_id, team_id) values (trade, mine) on conflict do nothing;
  if not found then
    raise exception 'You already voted to veto this trade.' using errcode = '23505';
  end if;
  update public.trades x set veto_count = x.veto_count + 1 where x.id = trade returning x.veto_count into votes;
  if votes >= (l.rules ->> 'veto_votes')::integer then
    update public.trades x set status = 'vetoed', reason = 'Vetoed by league vote.', done_at = now() where x.id = trade;
  end if;
end;
$$;

-- A trade under review, for a commissioner who isn't in it.
create function private.reviewable_trade(trade bigint) returns public.trades
language plpgsql stable security definer set search_path = '' as $$
declare
  tr public.trades := (select x from public.trades x where x.id = trade);
begin
  if tr.id is null or tr.status <> 'review' then
    raise exception 'That trade isn''t up for review.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(tr.league_id);
  if private.my_team(tr.league_id) in (tr.from_team, tr.to_team) then
    raise exception 'Someone else has to review a trade your team is in.' using errcode = '42501';
  end if;
  return tr;
end;
$$;

create function public.approve_trade(trade bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tr public.trades := private.reviewable_trade(trade);
begin
  perform private.complete_trade(trade);
  perform private.log(tr.league_id, 'trade approved', jsonb_build_object('teams', private.trade_teams(trade)));
end;
$$;

create function public.veto_trade(trade bigint, why text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tr public.trades := private.reviewable_trade(trade);
  reason_text text := coalesce(nullif(btrim(why), ''), 'Vetoed by the commissioner.');
begin
  update public.trades x set status = 'vetoed', reason = reason_text, done_at = now() where x.id = trade;
  perform private.log(tr.league_id, 'trade vetoed', jsonb_build_object('teams', private.trade_teams(trade), 'reason', reason_text));
end;
$$;

-- Commissioner tools ---------------------------------------------------------------------------

create function public.set_waiver_order(team_ids bigint[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  league bigint := private.the_league();
begin
  perform private.require_can_manage(league);
  if (select array_agg(t.id order by t.id) from public.teams t where t.league_id = league)
     is distinct from (select array_agg(x order by x) from unnest(team_ids) x) then
    raise exception 'List every team once.' using errcode = '22023';
  end if;
  update public.teams t set waiver_priority = o.n from unnest(team_ids) with ordinality o(id, n) where t.id = o.id;
  perform private.log(league, 'waiver order set', jsonb_build_object('teams',
    (select jsonb_agg(private.team_name(o.id) order by o.n) from unnest(team_ids) with ordinality o(id, n))));
end;
$$;

create function public.set_faab(team bigint, amount integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.teams := (select x from public.teams x where x.id = team);
begin
  if t.id is null then
    raise exception 'No such team.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(t.league_id);
  if amount is null or amount not between 0 and 1000 then
    raise exception 'FAAB must be from $0 to $1000.' using errcode = '22023';
  end if;
  if amount = t.faab_left then
    return;
  end if;
  update public.teams x set faab_left = amount where x.id = team;
  perform private.log(t.league_id, 'faab set', jsonb_build_object('team', t.name, 'from', t.faab_left, 'to', amount));
end;
$$;

-- Gives a pick to another team, for entering who owns what or fixing a mistake.
create function public.set_pick_owner(pick bigint, team bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.draft_picks := (select x from public.draft_picks x where x.id = pick);
begin
  if p.id is null then
    raise exception 'No such pick.' using errcode = 'P0002';
  end if;
  perform private.require_can_manage(p.league_id);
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

-- Scheduled: waivers and trade reviews ---------------------------------------------------------

create function public.run_due() returns jsonb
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
  summary := jsonb_build_object('claims', claims, 'trades', reviewed);
  insert into public.job_runs (job, finished_at, detail) values ('waivers and trades', now(), summary)
  on conflict (job) do update set finished_at = now(), detail = excluded.detail;
  return summary;
end;
$$;

-- Every 5 minutes on Supabase. The local test databases don't have pg_cron; tests call run_due() directly.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('waivers-and-trades', '*/5 * * * *', 'select public.run_due()');
  end if;
end;
$$;

-- Row-level security and grants ----------------------------------------------------------------

alter table public.waivers enable row level security;
alter table public.waiver_claims enable row level security;
alter table public.draft_picks enable row level security;
alter table public.trades enable row level security;
alter table public.trade_items enable row level security;
alter table public.trade_votes enable row level security;
alter table public.transactions enable row level security;

create policy "league members read waivers" on public.waivers
  for select to authenticated using (private.can_read(league_id));
create policy "teams read their own claims" on public.waiver_claims
  for select to authenticated using (team_id = private.my_team(league_id));
create policy "league members read draft picks" on public.draft_picks
  for select to authenticated using (private.can_read(league_id));
-- Offers are between the two teams until accepted; reviews and results are public to the league.
create policy "league members read trades" on public.trades
  for select to authenticated using (private.can_read(league_id)
    and (status in ('review', 'completed', 'vetoed', 'failed') or private.my_team(league_id) in (from_team, to_team)));
create policy "trade items follow their trade" on public.trade_items
  for select to authenticated using (exists (select 1 from public.trades t where t.id = trade_id));
create policy "teams read their own votes" on public.trade_votes
  for select to authenticated using (exists (select 1 from public.members m where m.user_id = (select auth.uid()) and m.team_id = trade_votes.team_id));
create policy "league members read transactions" on public.transactions
  for select to authenticated using (private.can_read(league_id));

revoke all on public.waivers, public.waiver_claims, public.draft_picks, public.trades, public.trade_items, public.trade_votes,
  public.transactions from anon, authenticated;
grant select on public.waivers, public.waiver_claims, public.draft_picks, public.trades, public.trade_items, public.trade_votes,
  public.transactions to authenticated;
grant all on public.waivers, public.waiver_claims, public.draft_picks, public.trades, public.trade_items, public.trade_votes,
  public.transactions to service_role;

revoke all on all functions in schema private from public;
grant execute on function private.is_site_admin(), private.role_in(bigint), private.can_read(bigint), private.can_manage(bigint),
  private.my_team(bigint) to authenticated;

revoke all on function public.update_league(text, jsonb, jsonb, jsonb), public.add_player(text, text), public.drop_player(text),
  public.set_roster_status(text, public.roster_status), public.claim_player(text, text, integer), public.update_claim(bigint, text, integer),
  public.cancel_claim(bigint), public.order_claims(bigint[]),
  public.propose_trade(bigint, text[], bigint[], text[], bigint[], text, bigint), public.accept_trade(bigint), public.reject_trade(bigint),
  public.cancel_trade(bigint), public.vote_veto(bigint), public.approve_trade(bigint), public.veto_trade(bigint, text),
  public.set_waiver_order(bigint[]), public.set_faab(bigint, integer), public.set_pick_owner(bigint, bigint), public.run_due()
  from public, anon, authenticated;
grant execute on function public.update_league(text, jsonb, jsonb, jsonb), public.add_player(text, text), public.drop_player(text),
  public.set_roster_status(text, public.roster_status), public.claim_player(text, text, integer), public.update_claim(bigint, text, integer),
  public.cancel_claim(bigint), public.order_claims(bigint[]),
  public.propose_trade(bigint, text[], bigint[], text[], bigint[], text, bigint), public.accept_trade(bigint), public.reject_trade(bigint),
  public.cancel_trade(bigint), public.vote_veto(bigint), public.approve_trade(bigint), public.veto_trade(bigint, text),
  public.set_waiver_order(bigint[]), public.set_faab(bigint, integer), public.set_pick_owner(bigint, bigint)
  to authenticated;
grant execute on function public.run_due() to service_role;
