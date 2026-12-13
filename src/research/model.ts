// Dynasty projection model. Ported unchanged from the original Dynasty Outlook page;
// "How the model works" on the NFL players page describes it in plain language.
import type { NflPlayer, Position, SeasonRow } from '../data';

/** Season the data and player ages are anchored to. */
export const MODEL_SEASON = 2026;
export const FORECAST_YEARS = [1, 2, 3].map(i => String(MODEL_SEASON + i));

/** college translation, peak age, decline age, yearly decline, small-sample baseline PPG, full-season benchmark PPG */
export const SETTINGS: Record<Position, [number, number, number, number, number, number]> = {
  QB: [.68, 29, 34, .042, 16, 25],
  RB: [.75, 24, 26, .077, 10, 20],
  WR: [.72, 26, 28, .060, 10, 20],
  TE: [.70, 27, 30, .055, 8, 17],
};

export type Scenario = 'base' | 'up' | 'down';

export function ageIndex(age: number, pos: Position): number {
  const [, peak, drop, rate] = SETTINGS[pos];
  return Math.max(.35, 1 - Math.max(0, peak - age) * .028 - Math.max(0, age - drop) * rate);
}

/** Full PPR points per game for one season row, before and after translation and age adjustment. */
function seasonPoints(row: SeasonRow, pos: Position, ageFactor: number) {
  const [, level, g, py, pt, ints, ry, rt, rec, rey, ret] = row;
  const raw = (py / 25 + pt * 4 - ints * 2 + (ry + rey) / 10 + (rt + ret) * 6 + rec) / g;
  const translated = raw * (level === 'College' ? SETTINGS[pos][0] : 1);
  const sample = Math.min(1, g / 8);
  const adjusted = translated * ageFactor * sample + SETTINGS[pos][4] * (1 - sample);
  return { raw, translated, adjusted };
}

function availability(age: number, pos: Position) {
  const yearsPastPeak = Math.max(0, age - SETTINGS[pos][2]);
  return {
    gameShare: Math.max(.60, .94 - .018 * yearsPastPeak),
    returnChance: 1 - Math.min(.75, .015 + .018 * yearsPastPeak),
  };
}

export function model(p: NflPlayer, scenario: Scenario = 'base') {
  const currentIndex = ageIndex(p.age, p.p);
  const seasons = p.s.map((row, i) => {
    const [year, level] = row;
    const age = p.age - (MODEL_SEASON - year);
    const ageFactor = currentIndex / ageIndex(age, p.p);
    return { year, level, age, weight: [.2, .3, .5][3 - p.s.length + i], ...seasonPoints(row, p.p, ageFactor) };
  });
  const totalWeight = seasons.reduce((sum, s) => sum + s.weight, 0);
  const baseline = seasons.reduce((sum, s) => sum + s.adjusted * s.weight, 0) / totalWeight;
  const collegeWeight = seasons.reduce((sum, s) => sum + (s.level === 'College' ? s.weight : 0), 0) / totalWeight;
  const collegePoints = seasons.reduce((sum, s) => sum + (s.level === 'College' ? s.adjusted * s.weight : 0), 0) / totalWeight;
  const shift = { base: 0, up: 1, down: -1 }[scenario];
  const factors = p.f.map((x, i) => Math.max(0, Math.min(100, x + shift * [20, 0, 12, 0][i])));
  const team = factors.reduce((sum, x, i) => sum + x * [.4, .25, .2, .15][i], 0);
  const neutral = FORECAST_YEARS.map((_, i) => baseline * ageIndex(p.age + i + 1, p.p) / currentIndex);
  const projected = neutral.map((x, i) => x * (1 + .25 * (team - 50) / 50 * [1, .65, .35][i]));
  let stillPlaying = 1;
  const outlook = projected.map((ppg, i) => {
    const { returnChance, gameShare } = availability(p.age + i + 1, p.p);
    stillPlaying *= returnChance;
    const expectedGames = 17 * stillPlaying * gameShare;
    return { stillPlaying, expectedGames, expectedPoints: ppg * expectedGames };
  });
  const weightedPoints = outlook.reduce((sum, year, i) => sum + year.expectedPoints * [.5, .3, .2][i], 0);
  const rating = Math.max(0, Math.min(100, Math.round(weightedPoints / (17 * SETTINGS[p.p][5]) * 100)));
  return { seasons, neutral, projected, outlook, rating, factors, team, totalWeight, collegeWeight, collegePoints };
}

export type ModelResult = ReturnType<typeof model>;

/** All players with their base-scenario rating, highest first. */
export function rankPlayers(players: NflPlayer[]) {
  return players.map(p => ({ p, rating: model(p).rating })).sort((a, b) => b.rating - a.rating);
}
