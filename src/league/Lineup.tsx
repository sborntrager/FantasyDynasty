import { useState } from 'react';
import { Link } from 'react-router';
import {
  call, currentWeek, fitsSlot, gameLine, gameOf, hasKickedOff, loadAverages, loadGames, loadWeekScores, SLOT_NAMES, STARTER_SLOTS, useLoad,
  type League, type Player, type SlotKey, type Team,
} from './data';
import { bestLineup, expectedPoints, loadModelPoints, projectWeek, type Starters } from './projections';
import { PlayerName, useAction } from './ui';

const points = (n: number | null | undefined) => (n === null || n === undefined ? '—' : Number(n).toFixed(2));

/**
 * This week's lineup for a team. Its manager (or a commissioner) can change it until each player's game kicks off.
 * A starter who left the team after their game stays in the lineup and keeps their points.
 */
export function LineupSection({ league, team, active, everyone, ratings, editable, commissioner }: {
  league: League; team: Team; active: Player[]; everyone: Map<string, Player>; ratings: Map<string, number>; editable: boolean;
  commissioner: boolean;
}) {
  const season = league.season;
  const { data, error, reload } = useLoad(async () => {
    const games = await loadGames(season);
    if (!games.length) return null;
    const week = currentWeek(games);
    const [scores, averages, modelPoints] = await Promise.all([loadWeekScores(season, week), loadAverages(season), loadModelPoints()]);
    return { games, week, scores, averages, modelPoints };
  }, [season, team.id]);
  const [draft, setDraft] = useState<Starters | null>(null);
  const { busy, error: saveError, run } = useAction();

  if (error) return <p className="error" role="alert">{error}</p>;
  if (data === null) return null; // no NFL schedule for this season yet
  if (!data) return <p className="sectionnote">Loading lineup…</p>;
  const { games, week, scores, averages, modelPoints } = data;
  const mine = scores.find(s => s.team_id === team.id);
  const saved: Starters = {};
  for (const s of mine?.starters ?? []) (saved[s.slot] ??= []).push(s.player_id);
  const lineup = draft ?? saved;
  const byId = new Map(active.map(p => [p.id, p]));
  const pointsOf = new Map([...(mine?.starters ?? []), ...(mine?.bench ?? [])].map(s => [s.player_id, s.points]));
  const project = (p: Player) => projectWeek(p, gameOf(p, games, week), averages.get(p.id), modelPoints.get(p.id));
  const now = Date.now();
  const isLocked = (p?: Player) => !!p && !commissioner && hasKickedOff(gameOf(p, games, week), now);
  const starting = new Set(Object.values(lineup).flat().filter(Boolean) as string[]);
  const bench = active.filter(p => !starting.has(p.id)).sort((a, b) => project(b) - project(a));
  const total = Number(mine?.points ?? 0);
  const projected = Object.values(lineup).flat().reduce((sum, id) => {
    if (!id) return sum;
    const p = byId.get(id);
    const scored = pointsOf.get(id);
    if (!p) return sum + Number(scored ?? 0); // left the team after playing
    return sum + expectedPoints(project(p), gameOf(p, games, week), scored, now);
  }, 0);

  const choose = (slot: SlotKey, index: number, id: string | null) => setDraft(prev => {
    const next: Starters = Object.fromEntries(Object.entries(prev ?? saved).map(([k, ids]) => [k, [...ids!]]));
    // A player chosen here leaves any other slot.
    for (const ids of Object.values(next)) ids!.forEach((x, i) => { if (x === id) ids![i] = null; });
    next[slot]![index] = id;
    return next;
  });
  const save = () => run(async () => {
    await call('set_lineup', { team: team.id, target_season: season, target_week: week, new_starters: lineup });
    setDraft(null);
    reload();
  });

  return (
    <section className="section lineup" aria-labelledby="lineup">
      <div className="heading">
        <h2 className="subhead" id="lineup">Week {week} lineup</h2>
        <small>{points(total)} pts · {projected.toFixed(1)} projected · <Link to={`/matchup/${week}/${team.id}`}>Matchup</Link></small>
      </div>
      {editable && (
        <p className="tools">
          {draft ? <>
            <button type="button" className="button primary small" disabled={busy} onClick={save}>Save lineup</button>
            <button type="button" className="button small" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
          </> : <button type="button" className="button small" onClick={() => setDraft(saved)}>Edit lineup</button>}
          <button type="button" className="button small" disabled={busy}
            onClick={() => setDraft(bestLineup(lineup, active, project, games, week))}>Best lineup</button>
          <small>Players lock when their game kicks off.</small>
        </p>
      )}
      {saveError && <p className="error" role="alert">{saveError}</p>}
      <div className="scroll">
        <table className="people lineup-table">
          <thead><tr>
            <th scope="col">Slot</th><th scope="col">Player</th><th scope="col" className="game">Game</th>
            <th scope="col" className="num">Proj.</th><th scope="col" className="num">Pts</th>
          </tr></thead>
          <tbody>
            {STARTER_SLOTS.flatMap(slot => (lineup[slot] ?? []).map((id, i) => {
              const p = id ? byId.get(id) : undefined;
              const gone = id && !p ? everyone.get(id) : undefined;
              const game = p && gameOf(p, games, week);
              const options = active.filter(x => fitsSlot(slot, x.position) && (x.id === id || !isLocked(x)));
              return (
                <tr key={`${slot}${i}`}>
                  <td className="slot">{SLOT_NAMES[slot] ?? slot}</td>
                  <td>
                    {gone ? <><span className="pos" data-pos={gone.position}>{gone.position}</span> {gone.name} <small>· left the team after playing</small></>
                    : draft && !isLocked(p) ? (
                      <select aria-label={`${SLOT_NAMES[slot] ?? slot} ${i + 1}`} value={id ?? ''} onChange={e => choose(slot, i, e.target.value || null)}>
                        <option value="">Empty</option>
                        {options.map(x => <option key={x.id} value={x.id}>{x.position} {x.name}{x.nfl_team ? ` (${x.nfl_team})` : ''}</option>)}
                      </select>
                    ) : p ? <><span className="pos" data-pos={p.position}>{p.position}</span> <PlayerName player={p} rated={ratings.has(p.id)} />{isLocked(p) && draft && <small> · locked</small>}
                      <small className="mobile-game">{gameLine(p, game)}</small></>
                      : id ? <span className="muted">Not on the roster</span> : <span className="muted">Empty</span>}
                  </td>
                  <td className="game">{p ? <small>{gameLine(p, game)}</small> : null}</td>
                  <td className="num">{p ? project(p).toFixed(1) : ''}</td>
                  <td className="num strong">{p || gone ? points(pointsOf.get(id!)) : ''}</td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>
      {bench.length > 0 && (
        <details className="bench">
          <summary>Bench ({bench.length})</summary>
          <div className="scroll">
            <table className="people lineup-table">
              <tbody>
                {bench.map(p => (
                  <tr key={p.id}>
                    <td className="slot">BN</td>
                    <td><span className="pos" data-pos={p.position}>{p.position}</span> <PlayerName player={p} rated={ratings.has(p.id)} />
                      <small className="mobile-game">{gameLine(p, gameOf(p, games, week))}</small></td>
                    <td className="game"><small>{gameLine(p, gameOf(p, games, week))}</small></td>
                    <td className="num">{project(p).toFixed(1)}</td>
                    <td className="num">{points(pointsOf.get(p.id))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

