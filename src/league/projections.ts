import { loadJson, type PlayerSnapshot } from '../data';
import { model } from '../research/model';
import { fitsSlot, gameOf, hasKickedOff, STARTER_SLOTS, type NflGame, type Player, type SlotKey } from './data';

let modelPoints: Promise<Map<string, number>> | undefined;
/** The Dynasty Outlook model's points per game (full PPR) by Sleeper ID. */
export function loadModelPoints() {
  modelPoints ??= loadJson<PlayerSnapshot>('players').then(s => new Map(s.players.map(p => [p.id, model(p).projected[0]])));
  return modelPoints;
}

const OUT = new Set(['Out', 'IR', 'PUP', 'NA', 'Sus']);
const CHANCE: Record<string, number> = { Doubtful: 0.25, Questionable: 0.85 };

/**
 * Projected points for one week: this season's average in the league's scoring, leaning on the model for
 * players with few games; zero on a bye or when listed out.
 */
export function projectWeek(player: Player, game: NflGame | undefined, average: { games: number; average: number } | undefined,
  modelPpg: number | undefined) {
  if (!game || !player.active || OUT.has(player.injury_status ?? '')) return 0;
  const games = average?.games ?? 0;
  const weight = Math.min(games, 6) / 6 * 0.8; // up to 80% on this season's average after six games
  const base = games ? weight * average!.average + (1 - weight) * (modelPpg ?? average!.average) : modelPpg ?? 0;
  return Math.round(base * (CHANCE[player.injury_status ?? ''] ?? 1) * 10) / 10;
}

/**
 * The share of a game still to play, from ESPN's status line: “7:12 - 3rd”, “Halftime”, “End of 3rd”
 * (the local test backend writes “Q3 7:12”). Unreadable lines count as half a game.
 */
export function shareLeft(game: NflGame | undefined, now = Date.now()) {
  if (!game || !hasKickedOff(game, now)) return 1;
  if (game.status === 'final') return 0;
  if (game.status !== 'in_progress') return 1;
  const detail = game.detail ?? '';
  if (/half/i.test(detail)) return 0.5;
  if (/OT/.test(detail)) return 0;
  const quarter = Number(/(\d)(?:st|nd|rd|th)/.exec(detail)?.[1] ?? /Q(\d)/.exec(detail)?.[1] ?? NaN);
  if (!quarter) return 0.5;
  if (/end/i.test(detail)) return Math.max(0, (4 - quarter) / 4);
  const [, minutes = '15', seconds = '0'] = /(\d+):(\d\d)/.exec(detail) ?? [];
  return Math.max(0, Math.min(1, ((4 - quarter) * 15 + Number(minutes) + Number(seconds) / 60) / 60));
}

/** What a starter should end the week with: points so far, plus the projection for the part of the game left. */
export function expectedPoints(projection: number, game: NflGame | undefined, scored: number | null | undefined, now = Date.now()) {
  if (!hasKickedOff(game, now)) return projection;
  return Number(scored ?? 0) + projection * shareLeft(game, now);
}

export type Starters = Partial<Record<SlotKey, (string | null)[]>>;

/**
 * The lineup with the most projected points: players whose games have started stay where they are, and the
 * open places are filled with the best unlocked players, fixed positions first, then flex and superflex.
 * A starter no longer on the roster left after their game (the site takes them out before it), so they stay too.
 * This holds for commissioners as well: they can still move a played starter by hand.
 */
export function bestLineup(current: Starters, roster: Player[], projection: (p: Player) => number, games: NflGame[], week: number) {
  const locked = (id: string | null) => {
    if (!id) return false;
    const player = roster.find(p => p.id === id);
    return !player || hasKickedOff(gameOf(player, games, week));
  };
  const next: Starters = Object.fromEntries(Object.entries(current).map(([slot, ids]) => [slot, ids!.map(id => (locked(id) ? id : null))]));
  const used = new Set(Object.values(next).flat().filter(Boolean) as string[]);
  const pool = roster.filter(p => !used.has(p.id) && !hasKickedOff(gameOf(p, games, week)))
    .sort((a, b) => projection(b) - projection(a));
  for (const slot of STARTER_SLOTS.filter(k => next[k])) {
    next[slot] = next[slot]!.map(id => {
      if (id) return id;
      const pick = pool.find(p => fitsSlot(slot, p.position));
      if (!pick) return null;
      pool.splice(pool.indexOf(pick), 1);
      return pick.id;
    });
  }
  return next;
}
