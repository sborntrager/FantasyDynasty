import { Link, useParams } from 'react-router';
import {
  loadLeague, loadPlayers, loadPlayoffs, loadSeasonMatchups, loadSeasonResults, loadTeams, loadWeekScores, roundName, useLoad, type MatchupResult,
} from './data';
import { SeasonTabs } from './Playoffs';
import { finishedWeeks, headline, weekRecap, type RecapGame } from './stats';
import { LoadError, Loading } from './ui';

const pts = (n: number | string) => Number(n).toFixed(2);

/** A season's matchups and finished weeks; the current season unless one is asked for (or the current one hasn't finished a week yet). */
async function loadSeason(asked: number | null, current: number, past: number[]) {
  for (const season of asked ? [asked] : [current, ...past.filter(s => s < current)].slice(0, 2)) {
    const matchups = await loadSeasonMatchups(season);
    const weeks = finishedWeeks(matchups);
    if (weeks.length || asked) return { season, matchups, weeks };
  }
  return { season: current, matchups: [] as MatchupResult[], weeks: [] as number[] };
}

export function RecapPage() {
  const params = useParams();
  const { data, error } = useLoad(async () => {
    const [league, teams, players, results] = await Promise.all([loadLeague(), loadTeams(), loadPlayers(), loadSeasonResults()]);
    const past = [...new Set(results.map(r => r.season))];
    const { season, matchups, weeks } = await loadSeason(params.season ? Number(params.season) : null, league.season, past);
    const week = params.week ? Number(params.week) : weeks.at(-1) ?? null;
    const [playoffs, scores] = await Promise.all([loadPlayoffs(season), week && weeks.includes(week) ? loadWeekScores(season, week) : []]);
    return { league, teams, players, past, season, matchups, weeks, week, playoffs, scores };
  }, [params.season, params.week]);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const { league, teams, players, past, season, matchups, weeks, week, playoffs, scores } = data;
  const name = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const byId = new Map(players.map(p => [p.id, p]));
  const seasons = [...new Set([league.season, ...past])].sort((a, b) => b - a);
  const recap = week ? weekRecap(matchups, week, scores.flatMap(t => t.starters.map(s => ({ team_id: t.team_id, ...s })))) : null;
  const champion = week === playoffs.first_week + playoffs.rounds - 1 ? playoffs.champion : null;
  const label = (m: MatchupResult) => (m.bracket ? roundName(m.bracket, m.round!, playoffs.rounds) : '');
  const at = weeks.indexOf(week ?? -1);
  const link = (w: number) => `/league/recap/${season}/${w}`;
  const beat = (g: RecapGame) => (g.winner
    ? <><span className="strong">{name(g.winner)}</span> beat {name(g.loser!)} by {g.margin.toFixed(2)}</>
    : <>{name(g.matchup.home_team)} and {name(g.matchup.away_team)} tied</>);

  return (
    <main className="shell narrow">
      <title>{`${league.name} recap`}</title>
      <div className="heading"><h1>{week ? `Week ${week} recap` : 'Weekly recap'}</h1><small>{season} · <Link to="/league">League</Link></small></div>
      <SeasonTabs seasons={seasons} shown={season} to={s => `/league/recap/${s}`} />
      {weeks.length > 0 && (
        <nav className="week-nav" aria-label="Weeks">
          {at > 0 ? <Link className="button small" to={link(weeks[at - 1])} aria-label="Previous week">‹</Link> : <span />}
          <strong>Week {week}</strong>
          {at >= 0 && at < weeks.length - 1 ? <Link className="button small" to={link(weeks[at + 1])} aria-label="Next week">›</Link> : <span />}
        </nav>
      )}
      {!recap ? (
        <p className="sectionnote">{week ? `Week ${week} isn't final yet.` : `No week of the ${season} season is final yet.`}</p>
      ) : <>
        <p className="recap-headline">{headline(recap, name, champion)}</p>
        <ul className="highlights">
          <li><span>Top score</span> <span><span className="strong">{name(recap.high.team_id)}</span> {pts(recap.high.points)}</span></li>
          <li><span>Lowest score</span> <span>{name(recap.low.team_id)} {pts(recap.low.points)}</span></li>
          {recap.games.length > 1 && <li><span>Closest game</span> <span>{beat(recap.closest)}</span></li>}
          <li><span>Biggest win</span> <span>{beat(recap.blowout)}</span></li>
          {recap.games.filter(g => g.upset).map(g => (
            <li key={g.matchup.id}><span>Upset</span> <span><span className="strong">{name(g.winner!)}</span> beat {name(g.loser!)}, who had the better record</span></li>
          ))}
          {recap.streaks.map(s => (
            <li key={s.team_id}><span>{s.kind === 'W' ? 'Hot' : 'Cold'}</span> <span>{name(s.team_id)} {s.kind === 'W' ? 'has won' : 'has lost'} {s.length} straight</span></li>
          ))}
        </ul>

        {recap.top.length > 0 && (
          <section className="section" aria-labelledby="top-starters">
            <h2 className="subhead" id="top-starters">Top starters</h2>
            <ol className="rank-list">
              {recap.top.map(t => {
                const p = byId.get(t.player_id);
                return (
                  <li key={t.player_id}>
                    <span>{p && <span className="pos" data-pos={p.position}>{p.position}</span>} <span className="strong">{p?.name ?? 'A player'}</span> <small>{name(t.team_id)}</small></span>
                    <span className="num">{pts(t.points)}</span>
                  </li>
                );
              })}
            </ol>
          </section>
        )}

        <section className="section" aria-labelledby="results">
          <h2 className="subhead" id="results">Results</h2>
          <ul className="recap-games">
            {recap.games.map(({ matchup: m, winner }) => {
              const body = <>
                {label(m) && <small className="matchup-label">{label(m)}</small>}
                {([[m.home_team, m.home_points], [m.away_team, m.away_points]] as const).map(([team, points]) => (
                  <span key={team} className={team === winner ? 'won' : ''}><span>{name(team)}</span> <span className="num">{pts(points)}</span></span>
                ))}
              </>;
              return <li key={m.id}>{season === league.season ? <Link to={`/matchup/${m.week}/${m.home_team}`}>{body}</Link> : <div>{body}</div>}</li>;
            })}
          </ul>
        </section>
      </>}
    </main>
  );
}
