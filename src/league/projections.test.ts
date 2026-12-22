import { describe, expect, it } from 'vitest';
import type { NflGame, Player } from './data';

// The lineup helpers sit beside the data loaders, whose Supabase client reads the page address.
(globalThis as { location?: unknown }).location ??= { search: '' };
const { bestLineup, expectedPoints, shareLeft } = await import('./projections');

const NOW = Date.now(); // the best-lineup helper reads the clock itself
const game = (team: string, hoursAgo: number, status: NflGame['status'] = 'scheduled', detail: string | null = null): NflGame =>
  ({ id: team, season: 2026, week: 9, home: team, away: 'XX', kickoff: new Date(NOW - hoursAgo * 3_600_000).toISOString(), status,
    home_score: null, away_score: null, detail });
const player = (id: string, position: Player['position'], team: string) =>
  ({ id, name: id, position, nfl_team: team, status: null, injury_status: null, birth_date: null, years_exp: 3, active: true, espn_id: null, college: null });

describe('live projections', () => {
  it('reads how much of a game is left from ESPN’s status line', () => {
    expect(shareLeft(game('A', -1), NOW)).toBe(1);
    expect(shareLeft(game('A', 4, 'final', 'Final'), NOW)).toBe(0);
    expect(shareLeft(game('A', 1, 'in_progress', '7:30 - 3rd'), NOW)).toBeCloseTo(22.5 / 60);
    expect(shareLeft(game('A', 1, 'in_progress', 'Q3 7:30'), NOW)).toBeCloseTo(22.5 / 60);
    expect(shareLeft(game('A', 1, 'in_progress', 'Halftime'), NOW)).toBe(0.5);
    expect(shareLeft(game('A', 1, 'in_progress', 'End of 1st'), NOW)).toBe(0.75);
    expect(shareLeft(game('A', 3, 'in_progress', '5:00 - OT'), NOW)).toBe(0);
  });

  it('counts points so far plus the projection for the time left', () => {
    expect(expectedPoints(12, game('A', -1), null, NOW)).toBe(12);
    expect(expectedPoints(12, game('A', 4, 'final', 'Final'), null, NOW)).toBe(0); // played, no stats
    expect(expectedPoints(12, game('A', 2, 'in_progress', 'Halftime'), 5, NOW)).toBe(11);
    expect(expectedPoints(0, undefined, null, NOW)).toBe(0); // bye
  });
});

describe('best lineup', () => {
  it('keeps starters whose games have started, and those who left the team after playing', () => {
    const games = [game('EARLY', 2, 'in_progress', '7:30 - 3rd'), game('LATE', -3)];
    const roster = [player('qb1', 'QB', 'EARLY'), player('qb2', 'QB', 'LATE'), player('rb1', 'RB', 'LATE'), player('rb2', 'RB', 'LATE')];
    const projection = (p: Player) => ({ qb1: 10, qb2: 25, rb1: 15, rb2: 12 })[p.id] ?? 0;
    const current = { QB: ['qb1'], RB: ['gone', null] };
    expect(bestLineup(current, roster, projection, games, 9)).toEqual({ QB: ['qb1'], RB: ['gone', 'rb1'] });
  });
});
