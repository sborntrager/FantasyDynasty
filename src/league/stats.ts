// Power rankings, weekly recaps, records and trade values, worked out from data the pages already load.
// Type-only imports, so the season rehearsal can use these too.
import type { Position } from '../data';
import type { Draft, MatchupResult, Pick, Player, SeasonResult, SlotKey, Standing } from './data';

export type WLT = { wins: number; losses: number; ties: number };
const num = (n: number | string | null | undefined) => Number(n ?? 0);
const none = (): WLT => ({ wins: 0, losses: 0, ties: 0 });
const add = (r: WLT, mine: number, theirs: number) => {
  if (mine > theirs) r.wins++;
  else if (mine < theirs) r.losses++;
  else r.ties++;
};
const games = (r: WLT) => r.wins + r.losses + r.ties;
const sum = (records: WLT[]) => records.reduce((s, r) => ({ wins: s.wins + r.wins, losses: s.losses + r.losses, ties: s.ties + r.ties }), none());
/** Win percentage, a tie counting half. */
export const winPct = (r: WLT) => (games(r) ? (r.wins + 0.5 * r.ties) / games(r) : 0);
export const wlt = (r: WLT) => `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ''}`;

/** Each team's points in each finished week. */
function scoresByWeek(matchups: MatchupResult[]) {
  const weeks = new Map<number, Map<number, number>>();
  for (const m of matchups) {
    if (!m.final) continue;
    const week = weeks.get(m.week) ?? new Map<number, number>();
    week.set(m.home_team, num(m.home_points));
    week.set(m.away_team, num(m.away_points));
    weeks.set(m.week, week);
  }
  return weeks;
}

/** Finished games in order, as one entry per team: its points and its opponent's. */
function teamGames(matchups: MatchupResult[]) {
  return matchups.filter(m => m.final).sort((a, b) => a.week - b.week || a.id - b.id).flatMap(m => [
    { m, team: m.home_team, points: num(m.home_points), against: num(m.away_points) },
    { m, team: m.away_team, points: num(m.away_points), against: num(m.home_points) },
  ]);
}

// Power rankings --------------------------------------------------------------------------------

export type PowerRow = {
  team_id: number; rank: number; score: number; record: WLT; allPlay: WLT; recent: WLT;
  points_for: number; games: number; last3: number; luck: number;
};

/**
 * Rankings from finished games through a week. All-play: each week, a team's score against every other
 * team that played. Score: 60% season all-play, 25% the last three weeks' all-play, 15% actual record;
 * points for breaks ties. Luck: actual wins minus the wins the all-play rate would give.
 */
export function powerRankings(matchups: MatchupResult[], throughWeek: number): PowerRow[] {
  const played = matchups.filter(m => m.final && m.week <= throughWeek);
  const teams = new Map<number, { record: WLT; allPlay: WLT; weeks: { points: number; allPlay: WLT }[]; pf: number }>();
  const team = (id: number) => {
    if (!teams.has(id)) teams.set(id, { record: none(), allPlay: none(), weeks: [], pf: 0 });
    return teams.get(id)!;
  };
  for (const [, week] of [...scoresByWeek(played)].sort(([a], [b]) => a - b)) {
    for (const [id, points] of week) {
      const allPlay = none();
      for (const [other, theirs] of week) if (other !== id) add(allPlay, points, theirs);
      team(id).weeks.push({ points, allPlay });
    }
  }
  for (const t of teams.values()) t.allPlay = sum(t.weeks.map(w => w.allPlay));
  for (const g of teamGames(played)) {
    const t = team(g.team);
    add(t.record, g.points, g.against);
    t.pf += g.points;
  }
  const rows = [...teams].map(([id, t]) => {
    const last = t.weeks.slice(-3);
    const recent = sum(last.map(w => w.allPlay));
    const n = games(t.record);
    return {
      team_id: id, rank: 0, score: 0.6 * winPct(t.allPlay) + 0.25 * winPct(recent) + 0.15 * winPct(t.record),
      record: t.record, allPlay: t.allPlay, recent, points_for: round2(t.pf), games: n,
      last3: last.length ? round2(last.reduce((sum, w) => sum + w.points, 0) / last.length) : 0,
      luck: Math.round((t.record.wins + 0.5 * t.record.ties - winPct(t.allPlay) * n) * 10) / 10,
    };
  });
  rows.sort((a, b) => b.score - a.score || b.points_for - a.points_for || a.team_id - b.team_id);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Places moved since an earlier ranking: positive is up. Null for a team not ranked then. */
export function rankChange(now: PowerRow[], before: PowerRow[]) {
  const then = new Map(before.map(r => [r.team_id, r.rank]));
  return new Map(now.map(r => [r.team_id, then.has(r.team_id) ? then.get(r.team_id)! - r.rank : null]));
}

/** Weeks with every game final, in order. */
export const finishedWeeks = (matchups: MatchupResult[]) =>
  [...new Set(matchups.map(m => m.week))].filter(w => matchups.filter(m => m.week === w).every(m => m.final)).sort((a, b) => a - b);

// Weekly recap -----------------------------------------------------------------------------------

export type RecapGame = { matchup: MatchupResult; winner: number | null; loser: number | null; margin: number; upset: boolean };
export type Recap = {
  week: number; games: RecapGame[];
  high: { team_id: number; points: number }; low: { team_id: number; points: number };
  closest: RecapGame; blowout: RecapGame;
  top: { player_id: string; team_id: number; points: number }[];
  streaks: { team_id: number; kind: 'W' | 'L'; length: number }[];
};
export type StarterPoints = { team_id: number; player_id: string | null; points: number | string | null };

/** Regular-season records from finished games before a week. */
function recordsBefore(matchups: MatchupResult[], week: number) {
  const records = new Map<number, WLT>();
  for (const g of teamGames(matchups.filter(m => m.bracket === null && m.week < week))) {
    if (!records.has(g.team)) records.set(g.team, none());
    add(records.get(g.team)!, g.points, g.against);
  }
  return records;
}

/** Each team's current run of wins or losses after a week (a tie ends a run). */
export function streaks(matchups: MatchupResult[], throughWeek: number) {
  const runs = new Map<number, { kind: 'W' | 'L'; length: number } | null>();
  for (const g of teamGames(matchups.filter(m => m.week <= throughWeek))) {
    const kind = g.points > g.against ? 'W' : g.points < g.against ? 'L' : null;
    const run = runs.get(g.team);
    runs.set(g.team, !kind ? null : run?.kind === kind ? { kind, length: run.length + 1 } : { kind, length: 1 });
  }
  return runs;
}

/**
 * A finished week: every game with its winner and margin, the top and lowest scores, the closest game and the
 * biggest blowout, the top three starters, upsets (the winner had the worse regular-season record coming in),
 * and runs of three or more wins or losses. Null until all the week's games are final.
 */
export function weekRecap(matchups: MatchupResult[], week: number, starters: StarterPoints[]): Recap | null {
  const thisWeek = matchups.filter(m => m.week === week); // in the order given: the database lists winners, third place, consolation
  if (!thisWeek.length || thisWeek.some(m => !m.final)) return null;
  const records = recordsBefore(matchups, week);
  const pct = (team: number) => (records.has(team) && games(records.get(team)!) ? winPct(records.get(team)!) : null);
  const results: RecapGame[] = thisWeek.map(m => {
    const [home, away] = [num(m.home_points), num(m.away_points)];
    const winner = home > away ? m.home_team : away > home ? m.away_team : null;
    const loser = winner === null ? null : winner === m.home_team ? m.away_team : m.home_team;
    const [w, l] = [winner === null ? null : pct(winner), loser === null ? null : pct(loser)];
    return { matchup: m, winner, loser, margin: round2(Math.abs(home - away)), upset: w !== null && l !== null && w < l };
  });
  const scores = teamGames(thisWeek).map(g => ({ team_id: g.team, points: g.points }));
  const byPoints = [...scores].sort((a, b) => b.points - a.points || a.team_id - b.team_id);
  const playing = new Set(scores.map(s => s.team_id));
  const top = starters.filter(s => s.player_id && s.points !== null && playing.has(s.team_id))
    .map(s => ({ player_id: s.player_id!, team_id: s.team_id, points: num(s.points) }))
    .sort((a, b) => b.points - a.points || a.player_id.localeCompare(b.player_id)).slice(0, 3);
  const runs = streaks(matchups, week);
  return {
    week, games: results, high: byPoints[0], low: byPoints[byPoints.length - 1],
    closest: [...results].sort((a, b) => a.margin - b.margin || a.matchup.id - b.matchup.id)[0],
    blowout: [...results].sort((a, b) => b.margin - a.margin || a.matchup.id - b.matchup.id)[0],
    top,
    streaks: [...playing].flatMap(team => {
      const run = runs.get(team);
      return run && run.length >= 3 ? [{ team_id: team, ...run }] : [];
    }).sort((a, b) => b.length - a.length || a.team_id - b.team_id),
  };
}

/** One line for the League page. */
export function headline(recap: Recap, name: (team: number) => string, champion?: number | null) {
  if (champion) {
    const final = recap.games.find(g => g.matchup.bracket === 'winners' && [g.matchup.home_team, g.matchup.away_team].includes(champion));
    return final && final.winner === champion
      ? `${name(champion)} won the championship, beating ${name(final.loser!)} by ${final.margin.toFixed(2)}.`
      : `${name(champion)} won the championship.`;
  }
  const close = recap.closest.winner
    ? ` ${name(recap.closest.winner)} edged ${name(recap.closest.loser!)} by ${recap.closest.margin.toFixed(2)}.` : '';
  return `${name(recap.high.team_id)} had the top score, ${recap.high.points.toFixed(2)}.${close}`;
}

// Records ----------------------------------------------------------------------------------------

export type StarterRow = { week: number; team_id: number; player_id: string; slot: string; points: number | string };
export type SeasonData = { season: number; matchups: MatchupResult[]; starters: StarterRow[] };
export type TeamWeekRecord = { season: number; week: number; team_id: number; points: number; opponent: number; opponent_points: number };
export type GameRecord = { season: number; week: number; winner: number | null; loser: number | null; home: number; away: number; points: [number, number]; margin: number };
export type SeasonRecord = { season: number; team_id: number; record: WLT; points_for: number };
export type StreakRecord = { team_id: number; kind: 'W' | 'L'; length: number; from: [number, number]; to: [number, number] };
export type PlayerWeekRecord = { season: number; week: number; team_id: number; player_id: string; points: number };
export type PlayerSeasonRecord = { season: number; team_id: number; player_id: string; points: number; weeks: number };

/**
 * The league's records over the seasons given. Season totals count the regular season and only seasons whose
 * regular season is over. Streaks run across seasons, playoffs included; a tie ends one. Player records count
 * points scored as a starter.
 */
export function leagueRecords(data: SeasonData[], top = 5) {
  const ordered = [...data].sort((a, b) => a.season - b.season);
  const weeks: TeamWeekRecord[] = [];
  const results: GameRecord[] = [];
  const seasons: SeasonRecord[] = [];
  const runs: StreakRecord[] = [];
  const open = new Map<number, StreakRecord>();
  for (const { season, matchups } of ordered) {
    for (const g of teamGames(matchups)) {
      weeks.push({ season, week: g.m.week, team_id: g.team, points: g.points, opponent: g.team === g.m.home_team ? g.m.away_team : g.m.home_team, opponent_points: g.against });
      const kind = g.points > g.against ? 'W' : g.points < g.against ? 'L' : null;
      const run = open.get(g.team);
      if (run && run.kind === kind) {
        run.length++;
        run.to = [season, g.m.week];
      } else {
        if (run) runs.push(run);
        if (kind) open.set(g.team, { team_id: g.team, kind, length: 1, from: [season, g.m.week], to: [season, g.m.week] });
        else open.delete(g.team);
      }
    }
    for (const m of matchups.filter(x => x.final)) {
      const points: [number, number] = [num(m.home_points), num(m.away_points)];
      const winner = points[0] > points[1] ? m.home_team : points[1] > points[0] ? m.away_team : null;
      results.push({ season, week: m.week, home: m.home_team, away: m.away_team, points, margin: round2(Math.abs(points[0] - points[1])),
        winner, loser: winner === null ? null : winner === m.home_team ? m.away_team : m.home_team });
    }
    const regular = matchups.filter(m => m.bracket === null);
    if (regular.length && regular.every(m => m.final)) {
      const totals = new Map<number, SeasonRecord>();
      for (const g of teamGames(regular)) {
        if (!totals.has(g.team)) totals.set(g.team, { season, team_id: g.team, record: none(), points_for: 0 });
        const t = totals.get(g.team)!;
        add(t.record, g.points, g.against);
        t.points_for = round2(t.points_for + g.points);
      }
      seasons.push(...totals.values());
    }
  }
  runs.push(...open.values());

  const players = new Map<string, PlayerSeasonRecord>();
  const playerWeeks: PlayerWeekRecord[] = [];
  for (const { season, starters } of ordered) {
    for (const s of starters) {
      const points = num(s.points);
      playerWeeks.push({ season, week: s.week, team_id: s.team_id, player_id: s.player_id, points });
      const key = `${season}|${s.team_id}|${s.player_id}`;
      const p = players.get(key) ?? { season, team_id: s.team_id, player_id: s.player_id, points: 0, weeks: 0 };
      p.points = round2(p.points + points);
      p.weeks++;
      players.set(key, p);
    }
  }

  const when = (a: { season: number; week?: number }, b: { season: number; week?: number }) => a.season - b.season || (a.week ?? 0) - (b.week ?? 0);
  const streak = (kind: 'W' | 'L') => runs.filter(r => r.kind === kind && r.length >= 2)
    .sort((a, b) => b.length - a.length || a.from[0] - b.from[0] || a.from[1] - b.from[1] || a.team_id - b.team_id).slice(0, top);
  return {
    highWeeks: [...weeks].sort((a, b) => b.points - a.points || when(a, b) || a.team_id - b.team_id).slice(0, top),
    lowWeeks: [...weeks].sort((a, b) => a.points - b.points || when(a, b) || a.team_id - b.team_id).slice(0, top),
    margins: [...results].sort((a, b) => b.margin - a.margin || when(a, b) || a.home - b.home).slice(0, top),
    closest: [...results].sort((a, b) => a.margin - b.margin || when(a, b) || a.home - b.home).slice(0, top),
    mostPoints: [...seasons].sort((a, b) => b.points_for - a.points_for || when(a, b) || a.team_id - b.team_id).slice(0, top),
    fewestPoints: [...seasons].sort((a, b) => a.points_for - b.points_for || when(a, b) || a.team_id - b.team_id).slice(0, top),
    bestRecords: [...seasons].sort((a, b) => winPct(b.record) - winPct(a.record) || b.points_for - a.points_for || when(a, b)).slice(0, top),
    winStreaks: streak('W'),
    losingStreaks: streak('L'),
    playerWeeks: playerWeeks.sort((a, b) => b.points - a.points || when(a, b) || a.player_id.localeCompare(b.player_id)).slice(0, top),
    playerSeasons: [...players.values()].sort((a, b) => b.points - a.points || when(a, b) || a.player_id.localeCompare(b.player_id)).slice(0, top),
  };
}
export type LeagueRecords = ReturnType<typeof leagueRecords>;

export type FranchiseRow = { team_id: number; seasons: number; record: WLT; points_for: number; playoffs: number; titles: number; finals: number; best: number | null };

/**
 * Every team's totals across finished seasons, plus the season being played when it isn't finished yet
 * (its record and points so far). Most titles first, then win percentage, then points.
 */
export function franchises(results: SeasonResult[], current?: { season: number; standings: Standing[] }) {
  const rows = new Map<number, FranchiseRow>();
  const row = (team: number) => {
    if (!rows.has(team)) rows.set(team, { team_id: team, seasons: 0, record: none(), points_for: 0, playoffs: 0, titles: 0, finals: 0, best: null });
    return rows.get(team)!;
  };
  for (const r of results) {
    const t = row(r.team_id);
    t.seasons++;
    t.record = { wins: t.record.wins + r.wins, losses: t.record.losses + r.losses, ties: t.record.ties + r.ties };
    t.points_for = round2(t.points_for + num(r.points_for));
    if (r.seed !== null) t.playoffs++;
    if (r.place === 1) t.titles++;
    if (r.place <= 2 && r.seed !== null) t.finals++;
    t.best = t.best === null ? r.place : Math.min(t.best, r.place);
  }
  if (current && !results.some(r => r.season === current.season) && current.standings.some(s => s.wins + s.losses + s.ties)) {
    for (const s of current.standings) {
      const t = row(s.team_id);
      t.seasons++;
      t.record = { wins: t.record.wins + s.wins, losses: t.record.losses + s.losses, ties: t.record.ties + s.ties };
      t.points_for = round2(t.points_for + num(s.points_for));
    }
  }
  return [...rows.values()].sort((a, b) => b.titles - a.titles || winPct(b.record) - winPct(a.record) || b.points_for - a.points_for || a.team_id - b.team_id);
}

// Trade values -----------------------------------------------------------------------------------

/** A player's Dynasty Outlook value: rating, expected points over the next three seasons, and next season's points a game (full PPR). */
export type Value = { rating: number; points3: number; ppg: number };
export const NO_VALUE: Value = { rating: 0, points3: 0, ppg: 0 };

/** The latest rookie class (league players in their first year), best rating first. */
export function rookieClass(players: Player[], values: Map<string, Value>) {
  return players.filter(p => p.years_exp === 0 && values.has(p.id))
    .sort((a, b) => values.get(b.id)!.rating - values.get(a.id)!.rating || values.get(b.id)!.points3 - values.get(a.id)!.points3 || a.id.localeCompare(b.id))
    .map(p => p.id);
}

export type PickContext = { season: number; teams: number; drafts: Draft[]; standings: Standing[] };
export type PickValue = { overall: number; how: 'set' | 'standings' | 'mid'; comparable: string | null; value: Value };

/**
 * Where a pick should land overall: its number once the draft order is set; for the next draft, from the
 * current standings (worst team first); otherwise the middle of its round.
 */
export function projectedOverall(pick: Pick, ctx: PickContext): { overall: number; how: PickValue['how'] } {
  if (pick.overall) return { overall: pick.overall, how: 'set' };
  const n = ctx.teams;
  const draft = ctx.drafts.find(d => d.season === pick.season);
  const order = draft?.team_order ?? [];
  const inRound = (slot: number) => (draft?.snake && pick.round % 2 === 0 ? n + 1 - slot : slot);
  if (order.includes(pick.original_team)) return { overall: (pick.round - 1) * n + inRound(order.indexOf(pick.original_team) + 1), how: 'set' };
  const played = ctx.standings.some(s => s.wins + s.losses + s.ties > 0);
  const place = ctx.standings.findIndex(s => s.team_id === pick.original_team);
  if (pick.season === ctx.season + 1 && played && place >= 0) return { overall: (pick.round - 1) * n + (ctx.standings.length - place), how: 'standings' };
  return { overall: (pick.round - 1) * n + Math.round((n + 1) / 2), how: 'mid' };
}

/** A pick is worth what the rookie at that spot in the latest class is: the k-th best by rating. */
export function pickValue(pick: Pick, ctx: PickContext, rookies: string[], values: Map<string, Value>): PickValue {
  const { overall, how } = projectedOverall(pick, ctx);
  const comparable = rookies[overall - 1] ?? null;
  return { overall, how, comparable, value: comparable ? values.get(comparable)! : NO_VALUE };
}

const FIXED: SlotKey[] = ['QB', 'RB', 'WR', 'TE'];

/** The best starting lineup's points a game: fixed positions first, then W/R/T, then Q/W/R/T. */
export function lineupPoints(ids: string[], position: (id: string) => Position | undefined, ppg: (id: string) => number, slots: Record<SlotKey, number>) {
  const pool = ids.filter(id => position(id)).sort((a, b) => ppg(b) - ppg(a) || a.localeCompare(b));
  let total = 0;
  const take = (fits: (p: Position) => boolean, count: number) => {
    for (let i = 0; i < count; i++) {
      const at = pool.findIndex(id => fits(position(id)!));
      if (at < 0) return;
      total += ppg(pool[at]);
      pool.splice(at, 1);
    }
  };
  for (const slot of FIXED) take(p => p === slot, slots[slot] ?? 0);
  take(p => p !== 'QB', slots.FLEX ?? 0);
  take(() => true, slots.SUPERFLEX ?? 0);
  return round2(total);
}

export type TradeAsset = { from_team: number; player_id: string | null; pick_id: number | null };
export type TradeSide = {
  team: number; gets: { asset: TradeAsset; value: Value; pick?: PickValue }[]; total: Value; tradeValue: number; lineupBefore: number; lineupAfter: number;
};

/**
 * Trade value weighs stars more than depth: a rating squared over 100, so a 100 counts 100, a 70 counts 49 and a
 * 50 counts 25. Two 50s don't add up to a 100.
 */
export const tradeValue = (rating: number) => (rating * rating) / 100;
/** About even when the smaller side's trade value is at least this share of the larger: for one player each, ratings within 10%. */
export const EVEN_SHARE = 0.81;

/**
 * What each team gets, valued, with its starting lineup's next-season points a game before and after (players
 * only; picks aren't counted there). About even when the trade values are within EVEN_SHARE.
 */
export function analyzeTrade(teams: [number, number], assets: TradeAsset[], ctx: {
  rosters: Map<number, string[]>; positions: Map<string, Position>; values: Map<string, Value>; slots: Record<SlotKey, number>;
  pick: (id: number) => PickValue | undefined;
}) {
  const valueOf = (id: string) => ctx.values.get(id) ?? NO_VALUE;
  const sides: TradeSide[] = teams.map(team => {
    const other = teams.find(t => t !== team)!;
    const gets = assets.filter(a => a.from_team === other).map(asset => {
      if (asset.player_id) return { asset, value: valueOf(asset.player_id) };
      const pick = ctx.pick(asset.pick_id!);
      return { asset, value: pick?.value ?? NO_VALUE, pick };
    });
    const gives = new Set(assets.filter(a => a.from_team === team && a.player_id).map(a => a.player_id!));
    const before = ctx.rosters.get(team) ?? [];
    const after = [...before.filter(id => !gives.has(id)), ...gets.flatMap(g => (g.asset.player_id ? [g.asset.player_id] : []))];
    const lineup = (ids: string[]) => lineupPoints(ids, id => ctx.positions.get(id), id => valueOf(id).ppg, ctx.slots);
    return {
      team, gets,
      total: gets.reduce((sum, g) => ({ rating: sum.rating + g.value.rating, points3: round2(sum.points3 + g.value.points3), ppg: sum.ppg + g.value.ppg }), { ...NO_VALUE }),
      tradeValue: Math.round(gets.reduce((sum, g) => sum + tradeValue(g.value.rating), 0)),
      lineupBefore: lineup(before), lineupAfter: lineup(after),
    };
  });
  const [a, b] = sides.map(s => s.gets.reduce((sum, g) => sum + tradeValue(g.value.rating), 0));
  const even = Math.min(a, b) >= EVEN_SHARE * Math.max(a, b);
  return { sides, even, ahead: even ? null : a > b ? sides[0].team : sides[1].team, difference: Math.round(Math.abs(a - b)) };
}
