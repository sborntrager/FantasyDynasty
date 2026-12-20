import type { ProspectData } from '../data';

/**
 * A prospect's College draft board score: the production grade, blended 75/25 with projected draft capital
 * when asked for and the prospect has a mock pick. Capital falls logarithmically from 100 at pick 1 to 0 at pick 257.
 */
export function prospectScore(prospects: ProspectData, id: string, withCapital: boolean): number | null {
  const base = prospects.players[id]?.production ?? null;
  const pick = prospects.draft[id];
  if (base === null || !withCapital || !pick) return base;
  const draftGrade = Math.max(0, 100 * (1 - Math.log(pick) / Math.log(257)));
  return Math.round((base * .75 + draftGrade * .25) * 10) / 10;
}
