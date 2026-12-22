import { useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../auth';
import {
  call, currentWeek, gameLine, gameOf, lastWeek, loadAverages, loadGames, loadLeague, loadPlayers, loadPlayoffs, loadRatings, loadSeasonMatchups,
  loadTeams, loadWeekScores, playoffRounds, roundName, SLOT_NAMES, STARTER_SLOTS, useLoad, type League, type MatchupResult, type NflGame,
  type Player, type Team, type TeamWeek,
} from './data';
import { expectedPoints, loadModelPoints, projectWeek } from './projections';
import { LoadError, Loading, PlayerName, useAction } from './ui';

const RESERVE: Record<string, string> = { ir: 'IR', taxi: 'Taxi' };
const points = (n: number | null | undefined) => (n === null || n === undefined ? '—' : Number(n).toFixed(2));
/** “Semifinals”, “Consolation final”… for playoff games; nothing for the regular season. */
const label = (m: MatchupResult, league: League) =>
  m.bracket ? roundName(m.bracket, m.round!, playoffRounds(league.rules.playoff_teams)) : '';

/** Reloads every minute while any of the week's games is being played. */
function useLiveRefresh(games: NflGame[] | undefined, week: number | undefined, reload: () => void) {
  const live = !!games?.some(g => g.week === week && g.status === 'in_progress');
  useEffect(() => {
    if (!live) return;
    const id = setInterval(reload, 60_000);
    return () => clearInterval(id);
  }, [live, reload]);
}

function WeekNav({ week, last, to }: { week: number; last: number; to: (week: number) => string }) {
  return (
    <nav className="week-nav" aria-label="Weeks">
      {week > 1 ? <Link className="button small" to={to(week - 1)} aria-label="Previous week">‹</Link> : <span />}
      <strong>Week {week}</strong>
      {week < last ? <Link className="button small" to={to(week + 1)} aria-label="Next week">›</Link> : <span />}
    </nav>
  );
}

/** One team's side of a matchup: starters with game status, projections and points, then the bench. */
function TeamCard({ team, score, players, games, week, projection, ratings }: {
  team: Team; score?: TeamWeek; players: Map<string, Player>; games: NflGame[]; week: number;
  projection: (p: Player) => number; ratings: Map<string, number>;
}) {
  const starters = STARTER_SLOTS.flatMap(slot => (score?.starters ?? []).filter(s => s.slot === slot));
  const now = Date.now();
  const projected = starters.reduce((sum, s) => {
    const p = s.player_id ? players.get(s.player_id) : undefined;
    return p ? sum + expectedPoints(projection(p), gameOf(p, games, week), s.points, now) : sum;
  }, 0);
  const row = (key: string, slot: string, id: string | null, pts: number | null) => {
    const p = id ? players.get(id) : undefined;
    return (
      <tr key={key}>
        <td className="slot">{slot}</td>
        <td>{p ? <><span className="pos" data-pos={p.position}>{p.position}</span> <PlayerName player={p} rated={ratings.has(p.id)} />
          <small className="block">{gameLine(p, gameOf(p, games, week))}</small></> : <span className="muted">Empty</span>}</td>
        <td className="num">{p ? projection(p).toFixed(1) : ''}</td>
        <td className="num strong">{p ? points(pts) : ''}</td>
      </tr>
    );
  };
  return (
    <section className="team-card" aria-label={team.name}>
      <div className="team-card-head">
        <Link className="strong" to={`/team/${team.id}`}>{team.name}</Link>
        <span className="score">{points(score?.points ?? 0)}</span>
        <small>{projected.toFixed(1)} projected</small>
      </div>
      <table className="people lineup-table">
        <thead><tr><th scope="col">Slot</th><th scope="col">Player</th><th scope="col" className="num">Proj.</th><th scope="col" className="num">Pts</th></tr></thead>
        <tbody>
          {starters.map((s, i) => row(`s${i}`, SLOT_NAMES[s.slot] ?? s.slot, s.player_id, s.points))}
          {!starters.length && <tr><td colSpan={4} className="muted">No lineup set.</td></tr>}
        </tbody>
      </table>
      {!!score?.bench.length && (
        <details className="bench">
          <summary>Bench ({score.bench.length})</summary>
          <table className="people lineup-table"><tbody>{score.bench.map(b => row(b.player_id, RESERVE[b.status] ?? 'BN', b.player_id, b.points))}</tbody></table>
        </details>
      )}
    </section>
  );
}

async function loadWeek(week: number | null) {
  const league = await loadLeague();
  const games = await loadGames(league.season);
  const shown = week ?? currentWeek(games);
  const [teams, matchups, scores, players, ratings, averages, modelPoints, playoffs] = await Promise.all([loadTeams(), loadSeasonMatchups(league.season),
    loadWeekScores(league.season, shown), loadPlayers(), loadRatings(), loadAverages(league.season), loadModelPoints(),
    shown > league.rules.regular_weeks ? loadPlayoffs(league.season) : null]);
  return { league, games, week: shown, teams, matchups, scores, players, ratings, averages, modelPoints, playoffs };
}

export function MatchupPage() {
  const params = useParams();
  const { access } = useAuth();
  const { data, error, reload } = useLoad(() => loadWeek(params.week ? Number(params.week) : null), [params.week]);
  useLiveRefresh(data?.games, data?.week, reload);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const { league, games, week, teams, matchups, scores, players, ratings, averages, modelPoints, playoffs } = data;
  const teamId = Number(params.team) || access.teamId || teams[0]?.id;
  const matchup = matchups.find(m => m.week === week && (m.home_team === teamId || m.away_team === teamId));
  const byId = new Map(players.map(p => [p.id, p]));
  const projection = (p: Player) => projectWeek(p, gameOf(p, games, week), averages.get(p.id), modelPoints.get(p.id));
  const last = Math.max(lastWeek(league.rules), ...matchups.map(m => m.week));
  const team = (id: number) => teams.find(t => t.id === id)!;
  const regular = league.rules.regular_weeks;
  /** Why a team has no game this week. */
  const noGame = () => {
    if (!matchups.length) return 'The commissioner hasn’t made this season’s schedule yet.';
    if (week > lastWeek(league.rules)) return `The ${league.season} season is over.`;
    if (week <= regular) return 'No matchup this week.';
    const name = team(teamId)?.name ?? 'This team';
    const round = (playoffs?.games ?? []).filter(g => g.round === week - regular);
    if (round.some(g => g.bye && g.home === teamId)) return `${name} has a bye this week.`;
    if (round.some(g => g.home === teamId || g.away === teamId)) return `${name}’s opponent is set when week ${week - 1} is final.`;
    if (!round.length || round.some(g => !g.bye && (g.home === null || g.away === null))) return `Week ${week} playoff games are set when week ${week - 1} is final.`;
    return `${name} has no playoff game this week.`;
  };

  return (
    <main className="shell">
      <title>{`Week ${week} matchup`}</title>
      <div className="heading"><h1>Matchup</h1><small><Link to={`/scoreboard/${week}`}>Scoreboard</Link> · <Link to="/league/schedule">Schedule</Link></small></div>
      <WeekNav week={week} last={last} to={w => `/matchup/${w}/${teamId}`} />
      {matchup?.bracket && <p className="matchup-label center"><Link to="/league/playoffs">{label(matchup, league)}</Link></p>}
      {matchup ? (
        <div className="matchup">
          {[matchup.home_team, matchup.away_team].map(id => (
            <TeamCard key={id} team={team(id)} score={scores.find(s => s.team_id === id)} players={byId} games={games} week={week}
              projection={projection} ratings={ratings} />
          ))}
        </div>
      ) : (
        <p className="sectionnote">
          {noGame()}{' '}
          <Link to={week > regular ? '/league/playoffs' : '/league/schedule'}>{week > regular ? 'Playoff bracket' : 'Schedule'}</Link>
        </p>
      )}
    </main>
  );
}

function MatchupLine({ m, team, label }: { m: MatchupResult; team: (id: number) => Team; label?: string }) {
  const winner = m.final ? (Number(m.home_points) > Number(m.away_points) ? m.home_team : Number(m.away_points) > Number(m.home_points) ? m.away_team : 0) : 0;
  return (
    <li>
      {label && <span className="matchup-label">{label}</span>}
      <Link className="matchup-line" to={`/matchup/${m.week}/${m.home_team}`}>
        <span className={winner === m.home_team ? 'strong' : undefined}>{team(m.home_team).name}</span>
        <span className="num">{points(m.home_points)}</span>
        <span className="num">{points(m.away_points)}</span>
        <span className={winner === m.away_team ? 'strong' : undefined}>{team(m.away_team).name}</span>
      </Link>
    </li>
  );
}

export function Scoreboard() {
  const params = useParams();
  const { data, error, reload } = useLoad(async () => {
    const league = await loadLeague();
    const [games, matchups, teams] = await Promise.all([loadGames(league.season), loadSeasonMatchups(league.season), loadTeams()]);
    return { league, games, matchups, teams };
  }, []);
  const week = data ? (params.week ? Number(params.week) : currentWeek(data.games)) : undefined;
  useLiveRefresh(data?.games, week, reload);
  if (error) return <LoadError error={error} />;
  if (!data || week === undefined) return <Loading />;
  const { league, games, matchups, teams } = data;
  const team = (id: number) => teams.find(t => t.id === id)!;
  const shown = matchups.filter(m => m.week === week);
  const live = games.some(g => g.week === week && g.status === 'in_progress');
  return (
    <main className="shell narrow">
      <title>{`Week ${week} scoreboard`}</title>
      <div className="heading"><h1>Scoreboard</h1><small>{live ? 'Live · updates every few minutes' : shown[0]?.final ? 'Final' : ''}</small></div>
      <WeekNav week={week} last={Math.max(lastWeek(league.rules), ...matchups.map(m => m.week))} to={w => `/scoreboard/${w}`} />
      {shown.length ? <ul className="matchups">{shown.map(m => <MatchupLine key={m.id} m={m} team={team} label={label(m, league)} />)}</ul>
        : <p className="sectionnote">No matchups this week.{' '}
          {week > league.rules.regular_weeks ? <Link to="/league/playoffs">Playoff bracket</Link> : <Link to="/league/schedule">Schedule</Link>}</p>}
    </main>
  );
}

export function Schedule() {
  const { canManage } = useAuth();
  const navigate = useNavigate();
  const { data, error, reload } = useLoad(async () => {
    const league = await loadLeague();
    const [games, matchups, teams] = await Promise.all([loadGames(league.season), loadSeasonMatchups(league.season), loadTeams()]);
    return { league, games, matchups, teams };
  }, []);
  const { busy, error: actionError, run } = useAction();
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const { league, games, matchups, teams } = data;
  const team = (id: number) => teams.find(t => t.id === id)!;
  const weeks = [...new Set(matchups.map(m => m.week))].sort((a, b) => a - b);
  const now = currentWeek(games);
  const make = () => {
    const question = matchups.length
      ? 'Make a new schedule? Weeks that haven’t started get new matchups.'
      : `Make a ${league.rules.regular_weeks}-week schedule for ${league.season}?`;
    if (confirm(question)) run(async () => { await call('generate_schedule', { target_season: league.season }); reload(); });
  };
  return (
    <main className="shell narrow">
      <title>{`${league.season} schedule`}</title>
      <div className="heading"><h1>{league.season} schedule</h1><small>{league.rules.regular_weeks}-week regular season · <Link to="/league/playoffs">playoffs</Link></small></div>
      {canManage && (
        <p className="tools">
          <button type="button" className="button small" disabled={busy} onClick={make}>{matchups.length ? 'Remake schedule' : 'Make schedule'}</button>
          <small>A round robin in random order. Weeks already started keep their matchups.</small>
        </p>
      )}
      {actionError && <p className="error" role="alert">{actionError}</p>}
      {!weeks.length && <p className="sectionnote">No schedule yet.{canManage ? '' : ' The commissioner makes it.'}</p>}
      {weeks.map(week => (
        <section key={week} className="section" aria-labelledby={`week-${week}`}>
          <h2 className="subhead" id={`week-${week}`}>
            Week {week}{week > league.rules.regular_weeks ? <small className="muted"> · playoffs</small> : null}
            {week === now && games.length ? <small className="muted"> · this week</small> : null}
          </h2>
          <ul className="matchups">{matchups.filter(m => m.week === week).map(m => <MatchupLine key={m.id} m={m} team={team} label={label(m, league)} />)}</ul>
        </section>
      ))}
      {weeks.length > 0 && <p className="tools"><button type="button" className="button small" onClick={() => navigate(`/scoreboard/${now}`)}>This week’s scoreboard</button></p>}
    </main>
  );
}
