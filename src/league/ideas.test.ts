import { describe, expect, it } from 'vitest';
import type { Position } from '../data';
import type { SlotKey } from './data';
import { bestLineup, lineupRanks, MIN_GAIN, tradeIdeas, type IdeaContext, type IdeaPick, type RosterEntry } from './ideas';
import type { Value } from './stats';

const SLOTS: Record<SlotKey, number> = { QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, SUPERFLEX: 0, BN: 6, IR: 1, TAXI: 0 };

// [id, position, points a game next season, rating] per team. Team 1 is deep at WR and weak at TE; team 2 has a
// spare TE; team 3 has a star WR and little else.
type Row = [string, Position, number, number];
const TEAMS: Record<number, Row[]> = {
  1: [['q1', 'QB', 20, 60], ['r1', 'RB', 15, 55], ['r2', 'RB', 14, 50], ['w1', 'WR', 16, 60], ['w2', 'WR', 15, 58],
    ['w3', 'WR', 14, 56], ['w4', 'WR', 13, 54], ['t1', 'TE', 5, 20]],
  2: [['q2', 'QB', 18, 55], ['r3', 'RB', 13, 50], ['r4', 'RB', 12, 48], ['w5', 'WR', 12, 50], ['w6', 'WR', 11, 45],
    ['t2', 'TE', 12, 58], ['t3', 'TE', 10, 45]],
  3: [['q3', 'QB', 15, 40], ['r5', 'RB', 9, 35], ['r6', 'RB', 8, 30], ['w7', 'WR', 25, 95], ['w8', 'WR', 7, 25], ['t4', 'TE', 4, 15]],
};

function context(teams = TEAMS, picks: IdeaPick[] = [], activeLimit = 12, statuses: Record<string, RosterEntry['status']> = {}): IdeaContext {
  const rows = Object.values(teams).flat();
  return {
    mine: 1,
    rosters: new Map(Object.entries(teams).map(([t, list]) => [Number(t), list.map(([id]) => ({ id, status: statuses[id] ?? 'active' }))])),
    positions: new Map(rows.map(([id, pos]) => [id, pos])),
    values: new Map(rows.map(([id, , ppg, rating]): [string, Value] => [id, { ppg, rating, points3: ppg * 40 }])),
    slots: SLOTS, picks, activeLimit,
  };
}

describe('best lineup', () => {
  it('fills the fixed positions first, then the flex', () => {
    const ctx = context();
    const { starters, total } = bestLineup(TEAMS[1].map(([id]) => id), id => ctx.positions.get(id), id => ctx.values.get(id)!.ppg, SLOTS);
    expect(starters.map(s => `${s.slot} ${s.id}`)).toEqual(['QB q1', 'RB r1', 'RB r2', 'WR w1', 'WR w2', 'TE t1', 'FLEX w3']);
    expect(total).toBe(20 + 15 + 14 + 16 + 15 + 5 + 14);
  });

  it('ranks each position across the league', () => {
    const ranks = lineupRanks(context(), 1);
    expect(ranks.rank).toBe(1);
    expect(ranks.positions.find(p => p.position === 'TE')).toEqual({ position: 'TE', points: 5, rank: 2, teams: 3 });
    expect(ranks.positions.find(p => p.position === 'WR')!.points).toBe(16 + 15 + 14); // the flex WR counts at WR
  });
});

describe('trade ideas', () => {
  it('fills your weakest spot with a fair trade from a team that can spare it', () => {
    const [idea, ...rest] = tradeIdeas(context());
    // Their spare TE for your fourth WR, who doesn't start: +7 a game for you, and they gain a little too.
    // Trade value: a 54 is worth 29, a 58 is worth 34 (ratings within 10%, so about even).
    expect(idea).toMatchObject({ team: 2, give: ['w4'], givePick: null, get: 't2', giveValue: 29, getValue: 34 });
    expect(idea.mineAfter - idea.mineBefore).toBeCloseTo(7);
    expect(idea.theirsAfter).toBeGreaterThan(idea.theirsBefore);
    for (const i of [idea, ...rest]) {
      expect(i.giveValue).toBeGreaterThanOrEqual(Math.floor(0.81 * i.getValue));
      expect(i.giveValue).toBeLessThanOrEqual(Math.ceil(1.5625 * i.getValue));
      expect(i.mineAfter - i.mineBefore).toBeGreaterThanOrEqual(MIN_GAIN);
    }
  });

  it('doesn\'t buy a star with two lesser players, but a pick can make up a small gap', () => {
    // Team 3's 95-rated WR (worth 90): no player of yours comes close, and two of them don't make a star.
    expect(tradeIdeas(context()).some(i => i.get === 'w7')).toBe(false);
    // Rate team 2's TE 62 (worth 38): your spare 54 WR (29) is just short of 81% (31). The cheapest pick that closes
    // the gap, a 15 (2), goes with him.
    const picks = [{ id: 7, team_id: 1, value: { rating: 15, points3: 0, ppg: 0 } }, { id: 8, team_id: 1, value: { rating: 40, points3: 0, ppg: 0 } }];
    const rate = (rating: number) => ({ ...TEAMS, 2: TEAMS[2].map((r): Row => (r[0] === 't2' ? ['t2', 'TE', 12, rating] : r)) });
    expect(tradeIdeas(context(rate(62), picks)).find(i => i.team === 2)).toMatchObject({ give: ['w4'], givePick: 7, get: 't2', giveValue: 31, getValue: 38 });
    // Rated 80 (worth 64), the gap is too big for a pick to paper over.
    expect(tradeIdeas(context(rate(80), picks)).some(i => i.givePick !== null)).toBe(false);
  });

  it('leaves out trades that would put a team over its active roster limit', () => {
    // With your spare WR on IR and a limit of 7 active, trading him alone would bring in an active player and
    // make 8: the idea gives a WR who's active instead.
    const ideas = tradeIdeas(context(TEAMS, [], 7, { w4: 'ir' }), 10);
    expect(ideas.some(i => i.give.length === 1 && i.give[0] === 'w4')).toBe(false);
    expect(ideas.find(i => i.team === 2)).toMatchObject({ give: ['w3'], get: 't2' });
  });
});
