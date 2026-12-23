import type { Pick, Player } from './data';
import { analyzeTrade, type PickValue, type TradeAsset } from './stats';
import type { Names } from './Transactions';
import { pickSpot, valueOfPick, type Analysis } from './value';

const thousands = (n: number) => Math.round(n).toLocaleString('en-US');

function pickNote(v: PickValue | undefined, teams: number, name: (id: string) => string) {
  if (!v) return '';
  const spot = pickSpot(v.overall, teams);
  const where = v.how === 'set' ? `pick ${spot}` : v.how === 'standings' ? `projected ${spot} from the standings` : `about ${spot}, mid-round`;
  return v.comparable ? `${where}, like ${name(v.comparable)}` : `${where}, past the rookie class`;
}

/**
 * What each team gets, by Dynasty Outlook value, with each team's starting lineup before and after.
 * `assets` lists everything moving, by the team giving it.
 */
export function TradeAnalysis({ teams, assets, analysis, picks, players, n }: {
  teams: [number, number]; assets: TradeAsset[]; analysis: Analysis; picks: Pick[]; players: Map<string, Player>; n: Names;
}) {
  const pickById = new Map(picks.map(p => [p.id, p]));
  const rosters = new Map(teams.map(t => [t, analysis.spots.filter(s => s.team_id === t).map(s => s.player_id)]));
  const result = analyzeTrade(teams, assets, {
    rosters, positions: analysis.positions, values: analysis.values, slots: analysis.slots,
    pick: id => (pickById.has(id) ? valueOfPick(pickById.get(id)!, analysis) : undefined),
  });
  const name = (id: string) => players.get(id)?.name ?? 'a rookie';
  const verdict = result.even ? 'About even'
    : `${n.team(result.ahead)} gets more value (+${result.difference} trade value)`;
  return (
    <section className="analysis" aria-label="Trade analyzer">
      <h3>Trade analyzer <span className={result.even ? 'even' : 'ahead'}>{verdict}</span></h3>
      <div className="trade-sides">
        {result.sides.map(side => {
          const change = side.lineupAfter - side.lineupBefore;
          return (
            <div key={side.team}>
              <h4>{n.team(side.team)} gets</h4>
              <ul className="assets">
                {side.gets.map(g => {
                  const p = g.asset.player_id ? players.get(g.asset.player_id) : undefined;
                  return (
                    <li key={g.asset.player_id ?? `pick${g.asset.pick_id}`}>
                      <span>{g.asset.player_id ? p?.name ?? 'Unknown player' : n.pick(g.asset.pick_id!)}
                        {g.pick && <small className="block">{pickNote(g.pick, analysis.ctx.teams, name)}</small>}</span>
                      <small>{g.value.rating} · {thousands(g.value.points3)} pts</small>
                    </li>
                  );
                })}
                {!side.gets.length && <li className="muted">Nothing yet</li>}
                <li className="total"><small>Trade value {side.tradeValue} · {thousands(side.total.points3)} pts</small></li>
              </ul>
              <p className="lineup-change">Starting lineup next season: {side.lineupBefore.toFixed(1)} → {side.lineupAfter.toFixed(1)} a game
                {' '}<span className={change > 0.05 ? 'up' : change < -0.05 ? 'down' : ''}>({change >= 0 ? '+' : ''}{change.toFixed(1)})</span></p>
            </div>
          );
        })}
      </div>
      <p className="sectionnote">Each line shows the Dynasty Outlook rating and expected points over the next three seasons (full PPR). Trade value
        weighs stars more: a rating squared over 100, so a 100 counts 100 and a 50 counts 25, and two 50s don’t add up to a 100. About even means
        within 81% of each other (ratings within 10% for one player each). A pick counts as the rookie taken at that spot in the latest class.
        The lineup line counts players only.</p>
    </section>
  );
}
