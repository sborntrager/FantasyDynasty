import { loadJson, type PlayerSnapshot, type Position } from '../data';
import { model } from '../research/model';
import { loadDrafts, loadLeague, loadPlayers, loadSpots, loadStandings, loadTeams, type Pick, type SlotKey, type Spot } from './data';
import { pickValue, rookieClass, type PickContext, type Value } from './stats';

let values: Promise<Map<string, Value>> | undefined;
/** Dynasty Outlook values by Sleeper ID: rating, expected points over three seasons, next season's points a game (full PPR). */
export function loadValues() {
  values ??= loadJson<PlayerSnapshot>('players').then(s => new Map(s.players.map(p => {
    const m = model(p);
    return [p.id, { rating: m.rating, points3: Math.round(m.outlook.reduce((sum, y) => sum + y.expectedPoints, 0)), ppg: m.projected[0] }];
  })));
  values.catch(() => { values = undefined; });
  return values;
}

export type Analysis = {
  values: Map<string, Value>; rookies: string[]; ctx: PickContext; spots: Spot[]; slots: Record<SlotKey, number>; positions: Map<string, Position>;
};

/** Everything the trade analyzer and the dynasty rankings need. */
export async function loadAnalysis(): Promise<Analysis> {
  const league = await loadLeague();
  const [vals, players, drafts, standings, spots, teams] = await Promise.all([
    loadValues(), loadPlayers(), loadDrafts(), loadStandings(league.season), loadSpots(), loadTeams()]);
  return {
    values: vals, rookies: rookieClass(players, vals), ctx: { season: league.season, teams: teams.length, drafts, standings },
    spots, slots: league.roster_slots, positions: new Map(players.map(p => [p.id, p.position])),
  };
}

export const valueOfPick = (pick: Pick, a: Analysis) => pickValue(pick, a.ctx, a.rookies, a.values);

/** “1.03”, from an overall pick number. */
export const pickSpot = (overall: number, teams: number) => {
  const round = Math.ceil(overall / teams);
  return `${round}.${String(overall - (round - 1) * teams).padStart(2, '0')}`;
};
