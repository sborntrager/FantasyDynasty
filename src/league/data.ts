import { useCallback, useEffect, useState } from 'react';
import { errorText } from '../auth';
import { loadJson, type PlayerSnapshot, type Position } from '../data';
import { rankPlayers } from '../research/model';
import { supabase, type LeagueRole } from '../supabase';

export type RosterStatus = 'active' | 'ir' | 'taxi';
export type SlotKey = 'QB' | 'RB' | 'WR' | 'TE' | 'FLEX' | 'SUPERFLEX' | 'BN' | 'IR' | 'TAXI';
export type League = { id: number; name: string; scoring: Record<string, number>; roster_slots: Record<SlotKey, number> };
export type Team = { id: number; name: string };
export type Member = { user_id: string; email: string; display_name: string | null; role: LeagueRole; team_id: number | null; joined_at: string };
export type Spot = { player_id: string; team_id: number; status: RosterStatus };
export type Player = {
  id: string; name: string; position: Position; nfl_team: string | null; status: string | null; injury_status: string | null;
  birth_date: string | null; years_exp: number | null; active: boolean;
};

export const POSITIONS: Position[] = ['QB', 'RB', 'WR', 'TE'];
export const STATUS_NAMES: Record<RosterStatus, string> = { active: 'Active', ir: 'IR', taxi: 'Taxi' };

/** Returns a query's data, or throws its error. */
export async function rows<T>(query: PromiseLike<{ data: T | null; error: unknown }>): Promise<T> {
  const { data, error } = await query;
  if (error) throw error;
  return data as T;
}

/** Calls a database function and throws its error, if any. */
export async function call(fn: string, args: Record<string, unknown>) {
  const { error } = await supabase.rpc(fn, args);
  if (error) throw error;
}

/** Loads a page's data. `reload` fetches again after a change and keeps showing the old data meanwhile. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const key = JSON.stringify(deps);
  const [state, setState] = useState<{ key: string; data?: T; error: string }>({ key, error: '' });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    load().then(
      data => { if (current) setState({ key, data, error: '' }); },
      error => { if (current) setState(s => ({ key, data: s.key === key ? s.data : undefined, error: errorText(error) })); },
    );
    return () => { current = false; };
  }, [key, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const reload = useCallback(() => setVersion(v => v + 1), []);
  return { data: state.key === key ? state.data : undefined, error: state.key === key ? state.error : '', reload };
}

export const loadLeague = () => rows<League>(supabase.from('leagues').select('id, name, scoring, roster_slots').limit(1).single());
export const loadTeams = () => rows<Team[]>(supabase.from('teams').select('id, name').order('id'));
export const loadMembers = () => rows<Member[]>(supabase.from('members').select('user_id, email, display_name, role, team_id, joined_at').order('joined_at'));
export const loadSpots = () => rows<Spot[]>(supabase.from('roster_spots').select('player_id, team_id, status'));

let players: Promise<Player[]> | undefined;
/** Every offensive player, cached for the visit. The Data API returns at most 1,000 rows per request. */
export function loadPlayers() {
  players ??= (async () => {
    const all: Player[] = [];
    for (let from = 0; ; from += 1000) {
      const page = await rows<Player[]>(supabase.from('players')
        .select('id, name, position, nfl_team, status, injury_status, birth_date, years_exp, active').order('id').range(from, from + 999));
      all.push(...page);
      if (page.length < 1000) return all;
    }
  })();
  players.catch(() => { players = undefined; });
  return players;
}

let ratings: Promise<Map<string, number>> | undefined;
/** Dynasty Outlook ratings by Sleeper ID. */
export function loadRatings() {
  ratings ??= loadJson<PlayerSnapshot>('players').then(s => new Map(rankPlayers(s.players).map(r => [r.p.id, r.rating])));
  return ratings;
}

export const memberName = (m: { display_name: string | null; email: string }) => m.display_name ?? m.email.split('@')[0];

export function age(p: Player) {
  if (!p.birth_date) return null;
  const born = new Date(p.birth_date + 'T00:00:00Z');
  const now = new Date();
  const years = now.getUTCFullYear() - born.getUTCFullYear();
  return now.getUTCMonth() * 31 + now.getUTCDate() < born.getUTCMonth() * 31 + born.getUTCDate() ? years - 1 : years;
}

/** Starters plus bench: everyone who isn't on IR or the taxi squad. */
export const activeLimit = (slots: Record<SlotKey, number>) =>
  slots.QB + slots.RB + slots.WR + slots.TE + slots.FLEX + slots.SUPERFLEX + slots.BN;

/** Position order, then highest rating, then name. */
export function byPositionAndRating(ratingOf: Map<string, number>) {
  return (a: Player, b: Player) => POSITIONS.indexOf(a.position) - POSITIONS.indexOf(b.position)
    || (ratingOf.get(b.id) ?? -1) - (ratingOf.get(a.id) ?? -1) || a.name.localeCompare(b.name);
}
