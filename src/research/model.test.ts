import { describe, expect, it } from 'vitest';
import type { NflPlayer } from '../data';
import { ageIndex, model, rankPlayers } from './model';

// Real players from the Dec 9, 2026 snapshot. Expected ratings are what the original
// Dynasty Outlook page showed for them, so any change to the model shows up here.
const player = (fields: Pick<NflPlayer, 'n' | 'p' | 't' | 'age' | 's' | 'f'>): NflPlayer =>
  ({ id: fields.n, gsis: '', espn: null, yahoo: null, note: '', college: null, ...fields });

const mendoza = player({ n: 'Fernando Mendoza', p: 'QB', t: 'LV', age: 23, f: [95, 68, 67, 50], s: [
  [2024, 'College', 11, 3004, 16, 6, 105, 2, 0, 15, 1, 'California'],
  [2025, 'College', 16, 3535, 41, 6, 276, 7, 0, 0, 0, 'Indiana'],
  [2026, 'NFL', 4, 632, 4, 1, 57, 1, 0, 0, 0, 'LV'],
] });
const walker = player({ n: 'Kenneth Walker III', p: 'RB', t: 'KC', age: 26, f: [95, 74, 67, 35], s: [
  [2024, 'NFL', 11, 0, 0, 0, 573, 7, 46, 299, 1, 'SEA'],
  [2025, 'NFL', 17, 0, 0, 0, 1027, 5, 31, 282, 0, 'SEA'],
  [2026, 'NFL', 9, 0, 0, 0, 932, 8, 29, 212, 4, 'KC'],
] });
const kelce = player({ n: 'Travis Kelce', p: 'TE', t: 'KC', age: 37, f: [95, 74, 67, 80], s: [
  [2024, 'NFL', 16, 0, 0, 0, 1, 0, 97, 823, 3, 'KC'],
  [2025, 'NFL', 17, 0, 0, 0, 1, 0, 76, 851, 5, 'KC'],
  [2026, 'NFL', 12, 0, 0, 0, 1, 1, 48, 671, 4, 'KC'],
] });

describe('dynasty model', () => {
  it('matches the original ratings', () => {
    expect(model(mendoza).rating).toBe(62);
    expect(model(walker).rating).toBe(76);
    expect(model(kelce).rating).toBe(37);
  });

  it('splits the baseline between college and NFL seasons', () => {
    expect(model(mendoza).collegeWeight).toBeCloseTo(.5);
    expect(model(walker).collegeWeight).toBe(0);
  });

  it('moves the rating with the role scenario', () => {
    const base = model(walker).rating;
    expect(model(walker, 'up').rating).toBeGreaterThanOrEqual(base);
    expect(model(walker, 'down').rating).toBeLessThanOrEqual(base);
  });

  it('keeps the age curve between the floor and peak', () => {
    expect(ageIndex(24, 'RB')).toBe(1);
    expect(ageIndex(45, 'RB')).toBe(.35);
  });

  it('ranks players by rating, highest first', () => {
    expect(rankPlayers([kelce, mendoza, walker]).map(r => r.p.n)).toEqual(['Kenneth Walker III', 'Fernando Mendoza', 'Travis Kelce']);
  });
});
