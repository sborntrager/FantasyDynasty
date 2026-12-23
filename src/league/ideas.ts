// Trade ideas for your team: trades the analyzer would call fair that raise your best starting lineup, and how
// your lineup stacks up by position. Built on the analyzer's Dynasty Outlook values (next season's points a game,
// full PPR, and the 0–100 rating). Type-only imports from the data layer, so tests can use it directly.
import type { Position } from '../data';
import type { RosterStatus, SlotKey } from './data';
import { EVEN_SHARE, NO_VALUE, tradeValue, type Value } from './stats';

export type RosterEntry = { id: string; status: RosterStatus };
export type IdeaPick = { id: number; team_id: number; value: Value };
export type IdeaContext = {
  mine: number;
  rosters: Map<number, RosterEntry[]>;
  positions: Map<string, Position>;
  values: Map<string, Value>;
  slots: Record<SlotKey, number>;
  /** Unused draft picks, valued as the analyzer values them. */
  picks: IdeaPick[];
  activeLimit: number;
};
export type Idea = {
  team: number;
  give: string[]; givePick: number | null; get: string;
  giveValue: number; getValue: number;
  mineBefore: number; mineAfter: number; theirsBefore: number; theirsAfter: number;
};

/** A trade has to lift your lineup by at least this much (points a game) to be suggested. */
export const MIN_GAIN = 0.5;
const round1 = (n: number) => Math.round(n * 10) / 10;

export type Starter = { slot: 'QB' | 'RB' | 'WR' | 'TE' | 'FLEX' | 'SUPERFLEX'; id: string; ppg: number };

/** The best starting lineup by next season's points a game: fixed positions first, then W/R/T, then Q/W/R/T (as the analyzer fills it). */
export function bestLineup(ids: string[], position: (id: string) => Position | undefined, ppg: (id: string) => number, slots: Record<SlotKey, number>) {
  const pool = ids.filter(id => position(id)).sort((a, b) => ppg(b) - ppg(a) || a.localeCompare(b));
  const starters: Starter[] = [];
  const take = (slot: Starter['slot'], fits: (p: Position) => boolean, count: number) => {
    for (let i = 0; i < count; i++) {
      const at = pool.findIndex(id => fits(position(id)!));
      if (at < 0) return;
      starters.push({ slot, id: pool[at], ppg: ppg(pool[at]) });
      pool.splice(at, 1);
    }
  };
  for (const slot of ['QB', 'RB', 'WR', 'TE'] as const) take(slot, p => p === slot, slots[slot] ?? 0);
  take('FLEX', p => p !== 'QB', slots.FLEX ?? 0);
  take('SUPERFLEX', () => true, slots.SUPERFLEX ?? 0);
  return { starters, total: Math.round(starters.reduce((sum, s) => sum + s.ppg, 0) * 100) / 100 };
}

export type PositionRank = { position: 'QB' | 'RB' | 'WR' | 'TE'; points: number; rank: number; teams: number };

/**
 * Where each team's starters rank, position by position (flex starters count at their own position), and the
 * whole lineup. Rank 1 is the most points a game.
 */
export function lineupRanks(ctx: Pick<IdeaContext, 'rosters' | 'positions' | 'values' | 'slots'>, team: number) {
  const ppg = (id: string) => (ctx.values.get(id) ?? NO_VALUE).ppg;
  const lineups = new Map([...ctx.rosters].map(([t, roster]) => [t, bestLineup(roster.map(r => r.id), id => ctx.positions.get(id), ppg, ctx.slots)]));
  const at = (t: number, position: Position) =>
    lineups.get(t)!.starters.filter(s => ctx.positions.get(s.id) === position).reduce((sum, s) => sum + s.ppg, 0);
  const rankOf = (score: (t: number) => number) => 1 + [...lineups.keys()].filter(t => score(t) > score(team) + 1e-9).length;
  const positions: PositionRank[] = (['QB', 'RB', 'WR', 'TE'] as const).map(position => ({
    position, points: round1(at(team, position)), rank: rankOf(t => at(t, position)), teams: lineups.size,
  }));
  return { total: lineups.get(team)?.total ?? 0, rank: rankOf(t => lineups.get(t)!.total), teams: lineups.size, positions };
}

/** You don't give more than this times the trade value you get (for one player each, a rating 25% higher). */
const MOST_OVER = 1.25 ** 2;
/** A pick only sweetens a near-fair deal: the player with it carries this share of the value on his own (a rating within about 20%). */
const PLAYER_SHARE = 0.65;

/**
 * For each other team, the best trade that lifts your lineup by at least MIN_GAIN: one of their players for one
 * or two of yours, or for one of yours plus your cheapest pick that closes a small gap (PLAYER_SHARE). A trade
 * counts as fair when the analyzer would call it about even or better for them (what you give is worth at least
 * EVEN_SHARE of what you get, in trade value, which weighs stars more), and you don't overpay by more than
 * MOST_OVER. Two players for one need one of them within 12 rating points of the player you get, since two lesser
 * players rarely buy a star. Trades that would put either team over its active roster limit are left out. The best idea with each team comes first: your lineup gain, plus half of theirs (negative when
 * they lose points), less a little for overpaying, so fair trades that help both teams rank higher. Returns the top `limit`.
 */
export function tradeIdeas(ctx: IdeaContext, limit = 6): Idea[] {
  const value = (id: string) => ctx.values.get(id) ?? NO_VALUE;
  const lineup = (ids: string[]) => bestLineup(ids, id => ctx.positions.get(id), id => value(id).ppg, ctx.slots).total;
  const mine = ctx.rosters.get(ctx.mine) ?? [];
  const mineIds = mine.map(r => r.id);
  const mineBefore = lineup(mineIds);
  const status = new Map([...ctx.rosters.values()].flat().map(r => [r.id, r.status]));
  const active = (roster: RosterEntry[]) => roster.filter(r => r.status === 'active').length;
  const tradable = (id: string) => value(id).rating > 0 && ctx.positions.has(id);
  const gives = mineIds.filter(tradable).sort((a, b) => value(b).rating - value(a).rating || a.localeCompare(b));
  const myPicks = ctx.picks.filter(p => p.team_id === ctx.mine && p.value.rating > 0).sort((a, b) => a.value.rating - b.value.rating || a.id - b.id);

  const ideas: (Idea & { score: number })[] = [];
  for (const [team, roster] of ctx.rosters) {
    if (team === ctx.mine) continue;
    const theirIds = roster.map(r => r.id);
    const theirsBefore = lineup(theirIds);
    // Their players who would start for you, biggest lift first.
    const targets = theirIds.filter(tradable)
      .map(id => ({ id, lift: lineup([...mineIds, id]) - mineBefore }))
      .filter(t => t.lift >= MIN_GAIN)
      .sort((a, b) => b.lift - a.lift || a.id.localeCompare(b.id))
      .slice(0, 6);
    let best: (Idea & { score: number }) | null = null;

    const consider = (give: string[], pick: IdeaPick | null, get: string) => {
      const getValue = tradeValue(value(get).rating);
      const giveValue = give.reduce((sum, id) => sum + tradeValue(value(id).rating), 0) + tradeValue(pick?.value.rating ?? 0);
      if (giveValue < EVEN_SHARE * getValue || giveValue > MOST_OVER * getValue) return;
      if (give.length === 2 && Math.max(...give.map(id => value(id).rating)) < value(get).rating - 12) return;
      // Received players join the active roster.
      const mineActive = active(mine) - give.filter(id => status.get(id) === 'active').length + 1;
      const theirsActive = active(roster) - (status.get(get) === 'active' ? 1 : 0) + give.length;
      if (mineActive > ctx.activeLimit || theirsActive > ctx.activeLimit) return;
      const mineAfter = lineup([...mineIds.filter(id => !give.includes(id)), get]);
      if (mineAfter - mineBefore < MIN_GAIN) return;
      const theirsAfter = lineup([...theirIds.filter(id => id !== get), ...give]);
      // Overpaying counts against an idea: 20 points of trade value over cost as much as a point a game.
      const score = mineAfter - mineBefore + 0.5 * (theirsAfter - theirsBefore) - 0.05 * Math.max(0, giveValue - getValue);
      if (!best || score > best.score + 1e-9) {
        best = { team, give, givePick: pick?.id ?? null, get, giveValue: Math.round(giveValue), getValue: Math.round(getValue), mineBefore, mineAfter, theirsBefore, theirsAfter, score };
      }
    };

    for (const { id: get } of targets) {
      const needed = EVEN_SHARE * tradeValue(value(get).rating);
      for (const a of gives) {
        const worth = tradeValue(value(a).rating);
        if (worth >= needed) consider([a], null, get);
        else if (worth >= PLAYER_SHARE * tradeValue(value(get).rating)) {
          // Short of fair: add your cheapest pick that makes up the difference.
          const pick = myPicks.find(p => worth + tradeValue(p.value.rating) >= needed);
          if (pick) consider([a], pick, get);
        }
      }
      for (let i = 0; i < gives.length; i++) {
        for (let j = i + 1; j < gives.length; j++) consider([gives[i], gives[j]], null, get);
      }
    }
    if (best) ideas.push(best);
  }
  return ideas.sort((a, b) => b.score - a.score || a.team - b.team).slice(0, limit)
    .map(({ score: _score, ...idea }) => idea);
}
