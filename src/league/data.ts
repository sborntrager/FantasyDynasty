import { useCallback, useEffect, useState } from 'react';
import { errorText } from '../auth';
import { loadJson, type PlayerSnapshot, type Position } from '../data';
import { rankPlayers } from '../research/model';
import { supabase, type LeagueRole } from '../supabase';

export type RosterStatus = 'active' | 'ir' | 'taxi';
export type SlotKey = 'QB' | 'RB' | 'WR' | 'TE' | 'FLEX' | 'SUPERFLEX' | 'BN' | 'IR' | 'TAXI';
export type Rules = {
  waiver_type: 'rolling' | 'faab'; faab_budget: number; waiver_days: number; weekly_adds: number; season_adds: number;
  trade_review: 'none' | 'commissioner' | 'vote'; review_days: number; veto_votes: number; trade_deadline: string | null; draft_rounds: number;
};
export type League = { id: number; name: string; season: number; scoring: Record<string, number>; roster_slots: Record<SlotKey, number>; rules: Rules };
export type Team = { id: number; name: string; waiver_priority: number; faab_left: number; autopick: boolean };
export type Member = { user_id: string; email: string; display_name: string | null; role: LeagueRole; team_id: number | null; joined_at: string };
export type Spot = { player_id: string; team_id: number; status: RosterStatus };
export type Player = {
  id: string; name: string; position: Position; nfl_team: string | null; status: string | null; injury_status: string | null;
  birth_date: string | null; years_exp: number | null; active: boolean; espn_id: string | null; college: string | null;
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
  await callFor(fn, args);
}

/** Calls a database function and returns its result. */
export async function callFor<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw error;
  return data as T;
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

export type Waiver = { player_id: string; until: string };
export type ClaimStatus = 'pending' | 'won' | 'lost';
export type Claim = { id: number; player_id: string; drop_player_id: string | null; bid: number; rank: number; status: ClaimStatus; result: string | null; processed_at: string | null };
export type Pick = {
  id: number; season: number; round: number; original_team: number; team_id: number;
  slot: number | null; overall: number | null; player_id: string | null; picked_at: string | null; auto: boolean;
};
export type TradeStatus = 'offered' | 'review' | 'completed' | 'rejected' | 'canceled' | 'vetoed' | 'failed';
export type TradeItem = { trade_id: number; from_team: number; player_id: string | null; pick_id: number | null };
export type Trade = {
  id: number; from_team: number; to_team: number; status: TradeStatus; note: string | null; reason: string | null; veto_count: number;
  created_at: string; review_ends: string | null; done_at: string | null; items: TradeItem[];
};
export type Move = { player?: string; pick?: number; from?: number; to?: number };
export type Transaction = { id: number; kind: 'add' | 'drop' | 'claim' | 'trade' | 'draft'; team_id: number | null; moves: Move[]; bid: number | null; created_at: string };

export const loadLeague = () => rows<League>(supabase.from('leagues').select('id, name, season, scoring, roster_slots, rules').limit(1).single());
export const loadTeams = () => rows<Team[]>(supabase.from('teams').select('id, name, waiver_priority, faab_left, autopick').order('id'));
export const loadWaivers = () => rows<Waiver[]>(supabase.from('waivers').select('player_id, until'));
/** Your own team's claims; nobody else's are visible. */
export const loadClaims = () => rows<Claim[]>(supabase.from('waiver_claims')
  .select('id, player_id, drop_player_id, bid, rank, status, result, processed_at').order('id', { ascending: false }).limit(60));
export const loadPicks = () => rows<Pick[]>(supabase.from('draft_picks')
  .select('id, season, round, original_team, team_id, slot, overall, player_id, picked_at, auto').order('season').order('round').order('original_team'));
export const loadTransactions = (limit: number) => rows<Transaction[]>(supabase.from('transactions')
  .select('id, kind, team_id, moves, bid, created_at').order('id', { ascending: false }).limit(limit));

/** Trades you can see (offers to or from your team, and every trade under review or done), newest first. */
export async function loadTrades() {
  const [trades, items] = await Promise.all([
    rows<Omit<Trade, 'items'>[]>(supabase.from('trades')
      .select('id, from_team, to_team, status, note, reason, veto_count, created_at, review_ends, done_at').order('id', { ascending: false }).limit(200)),
    rows<TradeItem[]>(supabase.from('trade_items').select('trade_id, from_team, player_id, pick_id')),
  ]);
  return trades.map(t => ({ ...t, items: items.filter(i => i.trade_id === t.id) }));
}

export type DraftStatus = 'setup' | 'live' | 'paused' | 'complete';
export type Draft = {
  season: number; status: DraftStatus; snake: boolean; clock_minutes: number; team_order: number[];
  deadline: string | null; remaining_seconds: number | null; started_at: string | null; completed_at: string | null;
};
export const loadDrafts = () => rows<Draft[]>(supabase.from('drafts')
  .select('season, status, snake, clock_minutes, team_order, deadline, remaining_seconds, started_at, completed_at').order('season'));
export const loadDraftRankings = () => rows<{ season: number; player_id: string; rank: number }[]>(supabase.from('draft_rankings')
  .select('season, player_id, rank').order('rank'));
/** Your team's draft queue; nobody else's is visible. */
export const loadQueue = () => rows<{ player_id: string; rank: number }[]>(supabase.from('draft_queue').select('player_id, rank').order('rank'));

/** Offers waiting for your team's answer. */
export async function countOffers(team: number) {
  return (await rows<{ id: number }[]>(supabase.from('trades').select('id').eq('status', 'offered').eq('to_team', team))).length;
}
export const loadMembers = () => rows<Member[]>(supabase.from('members').select('user_id, email, display_name, role, team_id, joined_at').order('joined_at'));
export const loadSpots = () => rows<Spot[]>(supabase.from('roster_spots').select('player_id, team_id, status'));

let players: Promise<Player[]> | undefined;
/** Every offensive player, cached for the visit. The Data API returns at most 1,000 rows per request. */
export function loadPlayers() {
  players ??= (async () => {
    const all: Player[] = [];
    for (let from = 0; ; from += 1000) {
      const page = await rows<Player[]>(supabase.from('players')
        .select('id, name, position, nfl_team, status, injury_status, birth_date, years_exp, active, espn_id, college').order('id').range(from, from + 999));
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

/** “Dec 24, 3:00 AM” in the viewer's time zone. */
export const when = (timestamp: string) => new Date(timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
/** “Thu 3 AM” for a time within the week. */
export const weekday = (timestamp: string) => new Date(timestamp).toLocaleString('en-US', { weekday: 'short', hour: 'numeric' });

/** “2027 Rd 1”, plus the original team when it isn't the owner. */
export const pickLabel = (pick: Pick, teamName: (id: number) => string) =>
  `${pick.season} Rd ${pick.round}${pick.original_team === pick.team_id ? '' : ` (${teamName(pick.original_team)})`}`;
export const pickFullLabel = (pick: Pick, teamName: (id: number) => string) => `${pick.season} Rd ${pick.round} (${teamName(pick.original_team)})`;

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
