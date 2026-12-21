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

export type Starters = Partial<Record<SlotKey, (string | null)[]>>;

/**
 * The lineup with the most projected points: players whose games have started stay where they are, and the
 * open places are filled with the best unlocked players, fixed positions first, then flex and superflex.
 */
export function bestLineup(current: Starters, roster: Player[], projection: (p: Player) => number, games: NflGame[], week: number,
  keepLocked: boolean) {
  const locked = (id: string | null) => !!id && keepLocked && hasKickedOff(gameOf(roster.find(p => p.id === id)!, games, week));
  const next: Starters = Object.fromEntries(Object.entries(current).map(([slot, ids]) => [slot, ids!.map(id => (locked(id) ? id : null))]));
  const used = new Set(Object.values(next).flat().filter(Boolean) as string[]);
  const pool = roster.filter(p => !used.has(p.id) && !(keepLocked && hasKickedOff(gameOf(p, games, week))))
    .sort((a, b) => projection(b) - projection(a));
  for (const slot of STARTER_SLOTS) {
    next[slot] = next[slot]?.map(id => {
      if (id) return id;
      const pick = pool.find(p => fitsSlot(slot, p.position));
      if (!pick) return null;
      pool.splice(pool.indexOf(pick), 1);
      return pick.id;
    });
  }
  return next;
}
