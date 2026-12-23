import { useMemo } from 'react';
import { Link } from 'react-router';
import { activeLimit, pickLabel, type Pick, type Player } from './data';
import { lineupRanks, MIN_GAIN, tradeIdeas, type IdeaContext } from './ideas';
import type { Names } from './Transactions';
import { valueOfPick, type Analysis } from './value';

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const change = (before: number, after: number) => {
  const d = after - before;
  return <span className={d > 0.05 ? 'up' : d < -0.05 ? 'down' : ''}>{before.toFixed(1)} → {after.toFixed(1)} ({d >= 0 ? '+' : ''}{d.toFixed(1)})</span>;
};

/** Your lineup by position against the league, and fair trades that would lift it. */
export function TradeIdeas({ mine, analysis, picks, players, n }: { mine: number; analysis: Analysis; picks: Pick[]; players: Map<string, Player>; n: Names }) {
  const { ranks, ideas } = useMemo(() => {
    const ctx: IdeaContext = {
      mine,
      rosters: analysis.spots.reduce((m, s) => m.set(s.team_id, [...(m.get(s.team_id) ?? []), { id: s.player_id, status: s.status }]),
        new Map<number, { id: string; status: typeof analysis.spots[number]['status'] }[]>()),
      positions: analysis.positions, values: analysis.values, slots: analysis.slots,
      picks: picks.filter(p => !p.player_id).map(p => ({ id: p.id, team_id: p.team_id, value: valueOfPick(p, analysis).value })),
      activeLimit: activeLimit(analysis.slots),
    };
    if (!ctx.rosters.has(mine)) ctx.rosters.set(mine, []);
    return { ranks: lineupRanks(ctx, mine), ideas: tradeIdeas(ctx) };
  }, [mine, analysis, picks]);

  const pickOf = (id: number) => {
    const pick = picks.find(p => p.id === id);
    return pick ? pickLabel(pick, n.team) : n.pick(id);
  };
  const player = (id: string) => {
    const p = players.get(id);
    return <><span className="pos" data-pos={p?.position}>{p?.position}</span> <span className="strong">{p?.name ?? 'Unknown player'}</span>
      <small>{analysis.values.get(id)?.rating ?? ''}</small></>;
  };

  return (
    <section className="section" aria-labelledby="trade-ideas">
      <h2 className="subhead" id="trade-ideas">Trade ideas</h2>
      <p className="sectionnote">
        Your best lineup next season: {ranks.total.toFixed(1)} points a game, {ordinal(ranks.rank)} of {ranks.teams}. By position:{' '}
        {ranks.positions.map(p => `${p.position} ${ordinal(p.rank)}`).join(' · ')}.
      </p>
      {ideas.length ? (
        <div className="trades">
          {ideas.map(idea => {
            const helpsBoth = idea.theirsAfter - idea.theirsBefore >= 0.3;
            const items = [...idea.give.map(id => `p:${id}`), ...(idea.givePick ? [`k:${idea.givePick}`] : []), `p:${idea.get}`].join(',');
            return (
              <article key={`${idea.team}-${idea.get}`} className="trade idea">
                <h3>With {n.team(idea.team)}{helpsBoth && <span className="tag">Helps both lineups</span>}</h3>
                <div className="trade-sides">
                  <div>
                    <h4>You give</h4>
                    <ul className="assets">
                      {idea.give.map(id => <li key={id}>{player(id)}</li>)}
                      {idea.givePick && <li><span className="pos">PICK</span> <span>{pickOf(idea.givePick)}</span></li>}
                    </ul>
                  </div>
                  <div>
                    <h4>You get</h4>
                    <ul className="assets"><li>{player(idea.get)}</li></ul>
                  </div>
                </div>
                <p className="lineup-change">Your lineup: {change(idea.mineBefore, idea.mineAfter)} a game<br />
                  Their lineup: {change(idea.theirsBefore, idea.theirsAfter)}<br />
                  Trade value: you give {idea.giveValue}, you get {idea.getValue}</p>
                <div className="actions"><Link className="button small" to={`/trades/new/${idea.team}?items=${items}`}>Open in the trade builder</Link></div>
              </article>
            );
          })}
        </div>
      ) : <p className="sectionnote">No fair trade found that lifts your lineup by {MIN_GAIN} points a game or more.</p>}
      <p className="sectionnote">Ideas use the trade analyzer’s numbers: Dynasty Outlook’s projection for next season (full PPR) and trade value, which weighs stars more.
        Each is the best trade with one team that adds at least {MIN_GAIN} points a game to your starting lineup and that the analyzer would call
        about even or better for them, without overpaying by much. Trades that help both lineups come first.
        Open one in the trade builder to see the full analysis, change it, and send it if you like.</p>
    </section>
  );
}
