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
  regular_weeks: number; playoff_teams: 2 | 4 | 6 | 8; consolation: boolean;
  /** Sunday Battle: on or off, draft time (Central, “11:00”) and pick clock in seconds. */
  battle: boolean; battle_time: string; battle_clock: number;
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

// Season: NFL games, the league schedule, lineups and scores ------------------------------------

export type GameStatus = 'scheduled' | 'in_progress' | 'final';
export type NflGame = {
  id: string; season: number; week: number; home: string; away: string; kickoff: string; status: GameStatus;
  home_score: number | null; away_score: number | null; detail: string | null;
};
export type SlotScore = { slot: SlotKey; player_id: string | null; points: number | null };
/** A team's week: starters by slot, then everyone else on the roster (bench, then IR, then the taxi squad). */
export type TeamWeek = { team_id: number; points: number; starters: SlotScore[]; bench: { player_id: string; points: number | null; status: RosterStatus }[] };
export type Bracket = 'winners' | 'third' | 'consolation';
export type MatchupResult = {
  id: number; week: number; home_team: number; away_team: number; home_points: number; away_points: number; final: boolean;
  bracket: Bracket | null; round: number | null; slot: number | null;
};
export type Standing = {
  team_id: number; wins: number; losses: number; ties: number; points_for: number; points_against: number; clinched: boolean; eliminated: boolean;
};
/** One place in a playoff round. A bye has only a home team; a team not known yet is null. Points once the game exists. */
export type BracketGame = {
  bracket: Bracket; round: number; slot: number; week: number; bye: boolean; home: number | null; away: number | null;
  home_seed: number | null; away_seed: number | null; matchup: number | null; home_points: number | null; away_points: number | null;
  final: boolean; winner: number | null;
};
export type Playoffs = {
  teams: number; rounds: number; first_week: number; seeds: { winners?: number[]; consolation?: number[] };
  games: BracketGame[]; champion: number | null; places?: number[];
};
export type SeasonResult = {
  season: number; team_id: number; team_name: string; manager: string | null; wins: number; losses: number; ties: number;
  points_for: number; points_against: number; rank: number; seed: number | null; place: number;
};

export const loadGames = (season: number) => rows<NflGame[]>(supabase.from('nfl_games')
  .select('id, season, week, home, away, kickoff, status, home_score, away_score, detail').eq('season', season).order('kickoff'));
export const loadWeekScores = (season: number, week: number) => callFor<TeamWeek[]>('week_scores', { target_season: season, target_week: week });
export const loadSeasonMatchups = (season: number) => callFor<MatchupResult[]>('season_matchups', { target_season: season });
export const loadStandings = (season: number) => callFor<Standing[]>('standings', { target_season: season });
export const loadPlayoffs = (season: number) => callFor<Playoffs>('playoffs', { target_season: season });
export const loadSeasonResults = () => rows<SeasonResult[]>(supabase.from('season_results')
  .select('season, team_id, team_name, manager, wins, losses, ties, points_for, points_against, rank, seed, place')
  .order('season', { ascending: false }).order('place'));

/** Playoff rounds after the regular season, one per NFL week (as the database decides). */
export const playoffRounds = (teams: number) => (teams <= 2 ? 1 : teams <= 4 ? 2 : 3);
/** The season's last fantasy week: the regular season plus the playoffs. */
export const lastWeek = (rules: Rules) => rules.regular_weeks + playoffRounds(rules.playoff_teams);

/** “Final”, “Semifinals”, “Third place”, “Consolation round 1”… */
export function roundName(bracket: Bracket, round: number, rounds: number) {
  if (bracket === 'third') return 'Third place';
  const left = rounds - round;
  if (bracket === 'consolation') return left === 0 ? 'Consolation final' : `Consolation round ${round}`;
  return left === 0 ? 'Final' : left === 1 ? 'Semifinals' : 'Quarterfinals';
}
export const loadAverages = async (season: number) =>
  new Map((await callFor<{ player_id: string; games: number; average: number }[]>('season_averages', { target_season: season }))
    .map(a => [a.player_id, a]));

/** Lineup slots in display order. */
export const STARTER_SLOTS: SlotKey[] = ['QB', 'RB', 'WR', 'TE', 'FLEX', 'SUPERFLEX'];
export const SLOT_NAMES: Partial<Record<SlotKey, string>> = { FLEX: 'W/R/T', SUPERFLEX: 'Q/W/R/T' };
export const fitsSlot = (slot: SlotKey, position: Position) =>
  slot === 'FLEX' ? ['RB', 'WR', 'TE'].includes(position) : slot === 'SUPERFLEX' ? true : slot === position;

/** The week being played: the first with a game not yet final, else the last one (as the database decides). */
export function currentWeek(games: NflGame[]) {
  const open = games.filter(g => g.status !== 'final').map(g => g.week);
  return open.length ? Math.min(...open) : games.length ? Math.max(...games.map(g => g.week)) : 1;
}

/** A player's NFL game in a week, or undefined on a bye. */
export const gameOf = (player: Player, games: NflGame[], week: number) =>
  games.find(g => g.week === week && !!player.nfl_team && (g.home === player.nfl_team || g.away === player.nfl_team));

export const hasKickedOff = (game: NflGame | undefined, now = Date.now()) => !!game && Date.parse(game.kickoff) <= now;

/** “@ BUF Sun 1:00 PM”, “W 27-20 vs MIA”, “Q3 4:09 · 14-10 @ KC”, or “Bye”. */
export function gameLine(player: Player, game: NflGame | undefined) {
  if (!game) return 'Bye';
  const home = game.home === player.nfl_team;
  const opponent = `${home ? 'vs' : '@'} ${home ? game.away : game.home}`;
  const [mine, theirs] = home ? [game.home_score, game.away_score] : [game.away_score, game.home_score];
  if (game.status === 'scheduled') {
    return `${opponent} ${new Date(game.kickoff).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
  }
  const score = `${mine ?? 0}-${theirs ?? 0}`;
  if (game.status === 'in_progress') return `${game.detail ?? 'Live'} · ${score} ${opponent}`;
  return `${mine! > theirs! ? 'W' : mine! < theirs! ? 'L' : 'T'} ${score} ${opponent}`;
}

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
