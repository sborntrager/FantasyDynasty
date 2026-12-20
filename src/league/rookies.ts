import { loadJson, type DraftData, type ProspectData } from '../data';
import { prospectScore } from '../research/prospects';
import type { Player } from './data';
import { normalize } from './match';

const [ID, NAME, POSITION, YEAR] = [0, 1, 4, 6] as const;
/** Deeper than any rookie draft goes. */
const TOP = 400;
const FANTASY_POSITION: Record<string, string> = { QB: 'QB', RB: 'RB', HB: 'RB', FB: 'RB', WR: 'WR', TE: 'TE' };

/**
 * The College draft board's class for a rookie draft, best first (production plus projected draft capital),
 * matched to NFL players: by ESPN ID, which carries over from college, then by name and position.
 * Takes the top 400; prospects not yet in the NFL player list are left out.
 */
export async function collegeBoardRanking(season: number, players: Player[]) {
  const [draft, prospects] = await Promise.all([loadJson<DraftData>('draft'), loadJson<ProspectData>('prospects')]);
  const prospectsInClass = draft.rows
    .filter(row => row[YEAR] === season && FANTASY_POSITION[row[POSITION]])
    .map(row => ({ row, score: prospectScore(prospects, row[ID], true) }))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
    .slice(0, TOP);

  const byEspn = new Map(players.flatMap(p => (p.espn_id ? [[p.espn_id, p] as const] : [])));
  const byName = new Map<string, Player | null>();
  for (const p of players) {
    const key = `${normalize(p.name)}|${p.position}`;
    byName.set(key, byName.has(key) ? null : p); // two players with one name and position: don't guess
  }
  const ids: string[] = [];
  for (const { row } of prospectsInClass) {
    const player = byEspn.get(row[ID]) ?? byName.get(`${normalize(row[NAME])}|${FANTASY_POSITION[row[POSITION]]}`);
    if (player && !ids.includes(player.id)) ids.push(player.id);
  }
  return { ids, prospects: prospectsInClass.length };
}
