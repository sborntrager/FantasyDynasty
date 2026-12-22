-- Extras: records need every starter's points, week by week.

-- Each starter's points in a season's finished weeks, for teams that had a game that week, in the scoring
-- the season was played under. Starters without a stat line are left out.
create function public.season_starters(target_season integer)
returns table (week integer, team_id bigint, player_id text, slot text, points numeric)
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
  with weeks as (
    select distinct m.week from public.matchups m
    where m.league_id = league and m.season = target_season and private.week_final(target_season, m.week)
  ), playing as (
    select w.week, t.id as team
    from weeks w join public.teams t on t.league_id = league
    where exists (select 1 from public.matchups m where m.league_id = league and m.season = target_season and m.week = w.week
                  and t.id in (m.home_team, m.away_team))
  )
  select x.week, x.team, r.player_id, r.slot, private.points(ps.stats, scoring, p.position)
  from playing x
  cross join lateral private.lineup_rows(x.team, target_season, x.week) r
  join public.players p on p.id = r.player_id
  join public.player_stats ps on ps.season = target_season and ps.week = x.week and ps.player_id = r.player_id
  order by x.week, x.team, r.slot, r.idx;
end;
$$;

revoke all on function public.season_starters(integer) from public, anon, authenticated;
grant execute on function public.season_starters(integer) to authenticated;
