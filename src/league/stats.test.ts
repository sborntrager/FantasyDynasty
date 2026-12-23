import { describe, expect, it } from 'vitest';
import type { Position } from '../data';
import type { Bracket, MatchupResult, Pick, Player, SeasonResult, SlotKey, Standing } from './data';
import {
  analyzeTrade, finishedWeeks, franchises, headline, leagueRecords, lineupPoints, pickValue, powerRankings, projectedOverall, rankChange,
  rookieClass, weekRecap, type Value,
} from './stats';

let id = 0;
const game = (week: number, home: number, homePoints: number, away: number, awayPoints: number, final = true, bracket: Bracket | null = null): MatchupResult =>
  ({ id: ++id, week, home_team: home, away_team: away, home_points: homePoints, away_points: awayPoints, final, bracket, round: bracket ? 1 : null, slot: bracket ? 1 : null });

// Four teams, two weeks. All-play: week 1 is 4 (3-0), 1 (2-1), 2 (1-2), 3 (0-3); week 2 is 2, 3, 1, 4.
const SEASON = [
  game(1, 1, 100, 2, 90), game(1, 3, 80, 4, 120),
  game(2, 1, 70, 3, 75), game(2, 2, 110, 4, 60),
];

describe('power rankings', () => {
  it('weighs all-play, recent all-play and record, then points for', () => {
    const rows = powerRankings(SEASON, 2);
    expect(rows.map(r => r.team_id)).toEqual([2, 4, 1, 3]); // 4 and 1 level on score: 4 has more points
    const two = rows[0];
    expect(two.allPlay).toEqual({ wins: 4, losses: 2, ties: 0 });
    expect(two.record).toEqual({ wins: 1, losses: 1, ties: 0 });
    expect(two.score).toBeCloseTo(0.6 * 4 / 6 + 0.25 * 4 / 6 + 0.15 * 0.5);
    expect(two.last3).toBe(100);
    expect(two.luck).toBe(-0.3);
    expect(rows[3].luck).toBe(0.3);
  });

  it('shows places moved since the week before', () => {
    expect(powerRankings(SEASON, 1).map(r => r.team_id)).toEqual([4, 1, 2, 3]);
    const change = rankChange(powerRankings(SEASON, 2), powerRankings(SEASON, 1));
    expect(Object.fromEntries(change)).toEqual({ 2: 2, 4: -1, 1: -1, 3: 0 });
  });

  it('only counts finished games through the week', () => {
    const rows = powerRankings([...SEASON, game(3, 1, 200, 2, 0, false)], 3);
    expect(rows.find(r => r.team_id === 1)!.games).toBe(2);
    expect(finishedWeeks([...SEASON, game(3, 1, 200, 2, 0, false)])).toEqual([1, 2]);
  });
});

describe('weekly recap', () => {
  const starters = [
    { team_id: 2, player_id: 'b1', points: 30 }, { team_id: 3, player_id: 'c1', points: 25.5 }, { team_id: 1, player_id: 'a1', points: 12 },
    { team_id: 4, player_id: 'd1', points: 28 }, { team_id: 5, player_id: 'e1', points: 50 }, { team_id: 4, player_id: null, points: null },
  ];

  it('picks out the scores, close games, upsets and top starters', () => {
    const recap = weekRecap(SEASON, 2, starters)!;
    expect(recap.games.map(g => [g.winner, g.margin, g.upset])).toEqual([[3, 5, true], [2, 50, true]]); // both winners were 0-1, losers 1-0
    expect(recap.high).toEqual({ team_id: 2, points: 110 });
    expect(recap.low).toEqual({ team_id: 4, points: 60 });
    expect(recap.closest.winner).toBe(3);
    expect(recap.blowout.winner).toBe(2);
    expect(recap.top.map(t => t.player_id)).toEqual(['b1', 'd1', 'c1']); // team 5 didn't play
    expect(headline(recap, t => `T${t}`)).toBe('T2 had the top score, 110.00. T3 edged T1 by 5.00.');
  });

  it('reports runs of three and waits for the week to finish', () => {
    const season = [...SEASON, game(3, 2, 90, 3, 80), game(3, 1, 50, 4, 40), game(4, 2, 100, 1, 90), game(4, 3, 1, 4, 2, false)];
    expect(weekRecap(season, 3, [])!.streaks).toEqual([]);
    expect(weekRecap(season, 4, [])).toBeNull();
    const done = season.map(m => ({ ...m, final: true }));
    expect(weekRecap(done, 4, [])!.streaks).toEqual([{ team_id: 2, kind: 'W', length: 3 }]);
  });

  it('names the champion in the final week', () => {
    const final = game(3, 2, 130, 4, 100, true, 'winners');
    const recap = weekRecap([...SEASON, final], 3, [])!;
    expect(headline(recap, t => `T${t}`, 2)).toBe('T2 won the championship, beating T4 by 30.00.');
  });
});

describe('records', () => {
  const data = [
    { season: 2025, matchups: [...SEASON, game(3, 2, 130, 4, 100, true, 'winners')],
      starters: [{ week: 1, team_id: 1, player_id: 'a1', slot: 'QB', points: 30 }, { week: 2, team_id: 1, player_id: 'a1', slot: 'QB', points: '12.5' },
        { week: 2, team_id: 2, player_id: 'b1', slot: 'QB', points: 35 }] },
    { season: 2026, matchups: [game(1, 1, 50, 2, 40), game(2, 1, 0, 2, 0, false)], starters: [{ week: 1, team_id: 3, player_id: 'c1', slot: 'RB', points: 33 }] },
  ];

  it('finds the best and worst weeks, games, seasons and players', () => {
    const r = leagueRecords(data, 3);
    expect(r.highWeeks.map(w => [w.season, w.week, w.team_id, w.points])).toEqual([[2025, 3, 2, 130], [2025, 1, 4, 120], [2025, 2, 2, 110]]);
    expect(r.lowWeeks[0]).toMatchObject({ season: 2026, week: 1, team_id: 2, points: 40, opponent: 1 });
    expect(r.margins.map(g => g.margin)).toEqual([50, 40, 30]);
    expect(r.closest.map(g => [g.season, g.margin])).toEqual([[2025, 5], [2025, 10], [2026, 10]]);
    // Season totals: 2025 only (2026's regular season isn't over), regular season only.
    expect(r.mostPoints.map(s => [s.team_id, s.points_for])).toEqual([[2, 200], [4, 180], [1, 170]]);
    expect(r.fewestPoints[0]).toMatchObject({ team_id: 3, points_for: 155 });
    expect(r.bestRecords).toHaveLength(3);
    expect(r.playerWeeks.map(p => p.player_id)).toEqual(['b1', 'c1', 'a1']);
    expect(r.playerSeasons[0]).toMatchObject({ season: 2025, player_id: 'a1', points: 42.5, weeks: 2 });
  });

  it('follows streaks across the playoffs and into the next season', () => {
    const r = leagueRecords(data);
    expect(r.winStreaks).toEqual([{ team_id: 2, kind: 'W', length: 2, from: [2025, 2], to: [2025, 3] }]);
    expect(r.losingStreaks).toEqual([{ team_id: 4, kind: 'L', length: 2, from: [2025, 2], to: [2025, 3] }]);
    const longer = leagueRecords([data[0], { ...data[1], matchups: [game(1, 2, 60, 1, 50)] }]);
    expect(longer.winStreaks[0]).toMatchObject({ team_id: 2, length: 3, to: [2026, 1] });
  });

  it('adds up every team across seasons, with the season being played', () => {
    const result = (team_id: number, place: number, seed: number | null, wins: number): SeasonResult => ({
      season: 2025, team_id, team_name: `T${team_id}`, manager: null, wins, losses: 2 - wins, ties: 0, points_for: 100, points_against: 100, rank: place, seed, place,
    });
    const standing = (team_id: number, wins: number): Standing =>
      ({ team_id, wins, losses: 1 - wins, ties: 0, points_for: 50, points_against: 50, clinched: false, eliminated: false });
    const rows = franchises([result(1, 2, 2, 1), result(2, 1, 1, 1), result(3, 3, null, 2)], { season: 2026, standings: [standing(1, 1), standing(2, 0), standing(3, 1)] });
    expect(rows.map(r => r.team_id)).toEqual([2, 3, 1]);
    expect(rows[0]).toMatchObject({ seasons: 2, record: { wins: 1, losses: 2, ties: 0 }, points_for: 150, playoffs: 1, titles: 1, finals: 1, best: 1 });
    expect(rows[2]).toMatchObject({ finals: 1, titles: 0, best: 2 });
    expect(franchises([result(1, 1, 1, 2)], { season: 2025, standings: [standing(1, 1)] })[0].seasons).toBe(1); // finished season counted once
  });
});

describe('trade values', () => {
  const values = new Map<string, Value>([
    ['qa', { rating: 80, points3: 900, ppg: 20 }], ['qb', { rating: 60, points3: 700, ppg: 18 }],
    ['rc', { rating: 50, points3: 600, ppg: 15 }], ['rd', { rating: 40, points3: 500, ppg: 12 }],
    ['we', { rating: 45, points3: 550, ppg: 14 }], ['tf', { rating: 30, points3: 300, ppg: 10 }],
    ['r1', { rating: 55, points3: 400, ppg: 9 }], ['r2', { rating: 35, points3: 300, ppg: 6 }], ['r3', { rating: 20, points3: 100, ppg: 3 }],
  ]);
  const player = (pid: string, years: number | null): Player => ({ id: pid, name: pid, position: 'RB', nfl_team: null, status: null, injury_status: null,
    birth_date: null, years_exp: years, active: true, espn_id: null, college: null });
  const rookies = rookieClass([player('r2', 0), player('r1', 0), player('r3', 0), player('rc', 1), player('zz', 0)], values);
  const pick = (over: Partial<Pick>): Pick => ({ id: 1, season: 2027, round: 1, original_team: 3, team_id: 3, slot: null, overall: null, player_id: null, picked_at: null, auto: false, ...over });
  const standings = [4, 1, 2, 3].map((team_id, i): Standing => ({ team_id, wins: 3 - i, losses: i, ties: 0, points_for: 0, points_against: 0, clinched: false, eliminated: false }));
  const ctx = { season: 2026, teams: 4, drafts: [], standings };

  it('ranks the rookie class and projects where picks land', () => {
    expect(rookies).toEqual(['r1', 'r2', 'r3']);
    expect(projectedOverall(pick({ overall: 7 }), ctx)).toEqual({ overall: 7, how: 'set' });
    expect(projectedOverall(pick({}), ctx)).toEqual({ overall: 1, how: 'standings' }); // team 3 is last
    expect(projectedOverall(pick({ round: 2, original_team: 4 }), ctx)).toEqual({ overall: 8, how: 'standings' });
    expect(projectedOverall(pick({ season: 2028, round: 2 }), ctx)).toEqual({ overall: 7, how: 'mid' });
    const draft = { season: 2027, status: 'setup' as const, snake: true, clock_minutes: 60, team_order: [3, 2, 1, 4], deadline: null, remaining_seconds: null, started_at: null, completed_at: null };
    expect(projectedOverall(pick({ round: 2 }), { ...ctx, drafts: [draft] })).toEqual({ overall: 8, how: 'set' }); // snake: last in round 2
    expect(pickValue(pick({ round: 1, original_team: 2 }), ctx, rookies, values)).toMatchObject({ overall: 2, comparable: 'r2', value: { rating: 35 } });
    expect(pickValue(pick({ round: 3 }), ctx, rookies, values).comparable).toBeNull();
  });

  it('fills the best lineup: fixed slots, then flex, then superflex', () => {
    const positions: Record<string, Position> = { qa: 'QB', qb: 'QB', rc: 'RB', rd: 'RB', we: 'WR', tf: 'TE' };
    const slots = { QB: 1, RB: 1, WR: 1, TE: 0, FLEX: 1, SUPERFLEX: 1, BN: 5, IR: 0, TAXI: 0 } as Record<SlotKey, number>;
    expect(lineupPoints(Object.keys(positions), x => positions[x], x => values.get(x)!.ppg, slots)).toBe(20 + 15 + 14 + 12 + 18);
  });

  it('values each side and calls it', () => {
    const positions = new Map<string, Position>([['qa', 'QB'], ['qb', 'QB'], ['rc', 'RB'], ['rd', 'RB']]);
    const slots = { QB: 1, RB: 1, WR: 0, TE: 0, FLEX: 0, SUPERFLEX: 0, BN: 5, IR: 0, TAXI: 0 } as Record<SlotKey, number>;
    const rosters = new Map([[1, ['qa', 'rd']], [2, ['qb', 'rc']]]);
    const ctxTrade = { rosters, positions, values, slots, pick: () => ({ overall: 1, how: 'mid' as const, comparable: 'r1', value: values.get('r1')! }) };
    const even = analyzeTrade([1, 2], [{ from_team: 1, player_id: 'qa', pick_id: null }, { from_team: 2, player_id: 'qb', pick_id: null }, { from_team: 2, player_id: null, pick_id: 9 }], ctxTrade);
    expect(even.sides.map(s => s.total.rating)).toEqual([115, 80]);
    // An 80 for a 60 and a 55: more rating on one side, but the star evens it out (64 against 66 in trade value).
    expect(even.sides.map(s => s.tradeValue)).toEqual([66, 64]);
    expect(even.even).toBe(true);
    expect(even.sides[0]).toMatchObject({ lineupBefore: 32, lineupAfter: 30 }); // qa 20 + rd 12, then qb 18 + rd 12
    expect(even.sides[1]).toMatchObject({ lineupBefore: 33, lineupAfter: 35 });
    const close = analyzeTrade([1, 2], [{ from_team: 1, player_id: 'rd', pick_id: null }, { from_team: 2, player_id: 'rc', pick_id: null }], ctxTrade);
    expect(close.even).toBe(false);
    const level = analyzeTrade([1, 2], [{ from_team: 1, player_id: 'qb', pick_id: null }, { from_team: 2, player_id: null, pick_id: 9 }], ctxTrade);
    expect(level).toMatchObject({ even: true, ahead: null, difference: 6 }); // a 60 for a 55: ratings within 10%
    const twoForOne = analyzeTrade([1, 2], [{ from_team: 1, player_id: 'qa', pick_id: null }, { from_team: 2, player_id: 'rc', pick_id: null },
      { from_team: 2, player_id: 'rd', pick_id: null }], ctxTrade);
    expect(twoForOne).toMatchObject({ even: false, ahead: 2, difference: 23 }); // 50 + 40 is more rating than 80, but not a star's worth
  });
});
