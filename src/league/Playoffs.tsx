import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../auth';
import {
  callFor, loadGames, loadLeague, loadPicks, loadPlayers, loadPlayoffs, loadSeasonMatchups, loadSeasonResults, loadStandings,
  loadTeams, roundName, useLoad, type Bracket, type BracketGame, type League, type Playoffs, type SeasonResult, type Standing,
} from './data';
import { LoadError, Loading, useAction } from './ui';

const points = (n: number | null) => (n === null ? '' : Number(n).toFixed(2));
const record = (r: { wins: number; losses: number; ties: number }) => `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ''}`;

/** Seasons to choose from: the one being played and every finished one. */
export function SeasonTabs({ seasons, shown, to }: { seasons: number[]; shown: number; to: (season: number) => string }) {
  const navigate = useNavigate();
  if (seasons.length < 2) return null;
  return (
    <div className="year" role="group" aria-label="Season">
      {seasons.map(s => <button type="button" key={s} aria-pressed={s === shown} onClick={() => navigate(to(s))}>{s}</button>)}
    </div>
  );
}

function Side({ team, seed, score, won, name }: { team: number | null; seed: number | null; score: number | null; won: boolean; name: (id: number) => string }) {
  return (
    <div className={`bracket-side${won ? ' won' : ''}`}>
      <span className="seed">{team ? seed : ''}</span>
      <span className={team ? 'strong' : 'muted'}>{team ? name(team) : 'To be decided'}</span>
      <span className="num">{points(score)}</span>
    </div>
  );
}

function GameCard({ game, name, link }: { game: BracketGame; name: (id: number) => string; link: boolean }) {
  const body = (
    <>
      <Side team={game.home} seed={game.home_seed} score={game.home_points} won={!!game.final && game.winner === game.home} name={name} />
      {game.bye ? <div className="bracket-side bye"><span /><span className="muted">Bye</span><span /></div>
        : <Side team={game.away} seed={game.away_seed} score={game.away_points} won={!!game.final && game.winner === game.away} name={name} />}
      {!game.bye && <small>{game.final ? 'Final' : `Week ${game.week}`}</small>}
    </>
  );
  return link && game.matchup && game.home
    ? <Link className="bracket-game" to={`/matchup/${game.week}/${game.home}`}>{body}</Link>
    : <div className="bracket-game">{body}</div>;
}

/** One bracket, a column per round (stacked on phones). */
function BracketView({ playoffs, bracket, name, link }: { playoffs: Playoffs; bracket: Exclude<Bracket, 'third'>; name: (id: number) => string; link: boolean }) {
  const games = playoffs.games.filter(g => g.bracket === bracket);
  if (!games.length) return null;
  const third = bracket === 'winners' ? playoffs.games.find(g => g.bracket === 'third') : undefined;
  const rounds = Array.from({ length: playoffs.rounds }, (_, i) => i + 1).filter(r => games.some(g => g.round === r));
  return (
    <section className="section" aria-label={bracket === 'winners' ? 'Playoff bracket' : 'Consolation bracket'}>
      <h2 className="subhead">{bracket === 'winners' ? 'Playoffs' : 'Consolation'}</h2>
      <div className="bracket">
        {rounds.map(r => (
          <div className="bracket-round" key={r}>
            <h3>{roundName(bracket, r, playoffs.rounds)} <small>Week {playoffs.first_week + r - 1}</small></h3>
            <div className="bracket-games">
              {games.filter(g => g.round === r).map(g => <GameCard key={g.slot} game={g} name={name} link={link} />)}
              {r === playoffs.rounds && third && <>
                <h3 className="third">Third place</h3>
                <GameCard game={third} name={name} link={link} />
              </>}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function PlayoffsPage() {
  const params = useParams();
  const { access } = useAuth();
  const { data, error, reload } = useLoad(async () => {
    const [league, results] = await Promise.all([loadLeague(), loadSeasonResults()]);
    const season = params.season ? Number(params.season) : league.season;
    const [teams, playoffs, standings, matchups, games] = await Promise.all([loadTeams(), loadPlayoffs(season), loadStandings(season),
      loadSeasonMatchups(season), loadGames(season)]);
    return { league, results, season, teams, playoffs, standings, matchups, games };
  }, [params.season]);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const { league, results, season, teams, playoffs, standings, matchups, games } = data;
  const past = results.filter(r => r.season === season);
  const name = (id: number) => past.find(r => r.team_id === id)?.team_name ?? teams.find(t => t.id === id)?.name ?? 'A team';
  const seasons = [league.season, ...new Set(results.map(r => r.season))].sort((a, b) => b - a);
  const current = season === league.season;
  const rules = current ? league.rules : undefined;
  const scheduled = matchups.some(m => m.bracket === null);
  const weeks = playoffs.rounds === 1 ? `week ${playoffs.first_week}` : `weeks ${playoffs.first_week}–${playoffs.first_week + playoffs.rounds - 1}`;
  const seeded = !!playoffs.seeds.winners?.length;
  const nflOver = games.length > 0 && games.every(g => g.status === 'final');

  return (
    <main className="shell playoffs">
      <title>{`${season} playoffs`}</title>
      <div className="heading"><h1>{season} playoffs</h1><small>{playoffs.teams} teams · {weeks}</small></div>
      <p className="links"><Link to="/league/history">History</Link><Link to="/league/schedule">Schedule</Link><Link to="/scoreboard">Scoreboard</Link></p>
      <SeasonTabs seasons={seasons} shown={season} to={s => `/league/playoffs/${s}`} />
      {playoffs.champion && <p className="champion" role="status"><span>Champion</span> {name(playoffs.champion)}</p>}

      {!seeded && (scheduled ? <ProjectedSeeds standings={standings} playoffs={playoffs} name={name} consolation={!!rules?.consolation} />
        : <p className="sectionnote section">No league schedule this season, so no playoffs.</p>)}
      <BracketView playoffs={playoffs} bracket="winners" name={name} link={current} />
      <BracketView playoffs={playoffs} bracket="consolation" name={name} link={current} />
      {current && access.siteAdmin && (playoffs.champion || (!scheduled && nflOver)) && (
        <NewSeason league={league} champion={playoffs.champion ? name(playoffs.champion) : null} onDone={reload} />
      )}
    </main>
  );
}

/** Before the bracket exists: who would be in if the regular season ended now. */
function ProjectedSeeds({ standings, playoffs, name, consolation }: { standings: Standing[]; playoffs: Playoffs; name: (id: number) => string; consolation: boolean }) {
  return (
    <section className="section" aria-labelledby="seeds">
      <h2 className="subhead" id="seeds">If the season ended today</h2>
      <p className="sectionnote">Seeds are set when the regular season ends, by record, then points for. x: clinched a spot. e: eliminated.</p>
      <ol className="seed-list">
        {standings.map((s, i) => (
          <li key={s.team_id} className={i === playoffs.teams ? 'cut' : undefined}>
            <span className="seed">{i + 1}</span>
            <span className="strong">{name(s.team_id)}</span>
            <small>{record(s)}{s.clinched ? ' · x' : s.eliminated ? ' · e' : ''}</small>
          </li>
        ))}
      </ol>
      {consolation && <p className="sectionnote">Teams below the line play the consolation bracket.</p>}
    </section>
  );
}

/** Site admins start the next season once this one has a champion (or was never played on the site). */
function NewSeason({ league, champion, onDone }: { league: League; champion: string | null; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const next = league.season + 1;
  const start = () => {
    const question = `Start the ${next} season? This can't be undone. The ${league.season} results are saved as they stand, `
      + 'players on IR return to the active roster, FAAB resets and the waiver order follows the new draft order.';
    if (confirm(question)) run(async () => { await callFor<number>('start_next_season', {}); onDone(); });
  };
  return (
    <section className="section new-season" aria-labelledby="new-season">
      <h2 className="subhead" id="new-season">Start the {next} season</h2>
      <ul className="sectionnote">
        <li>{champion ? `${league.season} is saved with ${champion} as champion, and every team's final place.` : `${league.season} wasn't played on the site, so it has no results to save.`}</li>
        <li>Rosters carry over. Players on IR return to the active roster; teams over the limit must cut down before setting a lineup.</li>
        <li>FAAB resets to ${league.rules.faab_budget}.{champion ? ' The rookie draft order and waiver order follow the results: teams that missed the playoffs worst first, the champion last.' : ''}</li>
        <li>Picks for the {league.season + 4} draft are created. {league.rules.trade_deadline ? 'The trade deadline moves a year on.' : ''}</li>
      </ul>
      <p className="tools"><button type="button" className="button primary" disabled={busy} onClick={start}>Start the {next} season</button></p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

export function History() {
  const { data, error } = useLoad(() => Promise.all([loadLeague(), loadSeasonResults(), loadPicks(), loadPlayers(), loadTeams()]), []);
  const params = useParams();
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, results, picks, players, teams] = data;
  const seasons = [...new Set(results.map(r => r.season))];
  const shown = params.season ? Number(params.season) : seasons[0];
  const byId = new Map(players.map(p => [p.id, p]));
  const teamName = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const draftSeasons = [...new Set(picks.filter(p => p.player_id).map(p => p.season))].sort((a, b) => b - a);

  return (
    <main className="shell narrow">
      <title>{`${league.name} history`}</title>
      <div className="heading"><h1>History</h1><small><Link to="/league/records">Records</Link> · <Link to="/league/playoffs">{league.season} playoffs</Link></small></div>

      <section aria-labelledby="champions">
        <h2 className="subhead" id="champions">Champions</h2>
        {seasons.length ? (
          <ul className="champions">
            {seasons.map(s => {
              const [first, second] = [1, 2].map(place => results.find(r => r.season === s && r.place === place));
              return (
                <li key={s}>
                  <span className="seed">{s}</span>
                  <span><span className="strong">{first?.team_name}</span>{first?.manager && <small> {first.manager}</small>}</span>
                  {second && <small>over {second.team_name}</small>}
                </li>
              );
            })}
          </ul>
        ) : <p className="sectionnote">No finished seasons yet. Each one appears here when the site admin starts the next season.</p>}
      </section>

      {shown !== undefined && seasons.includes(shown) && (
        <FinalStandings season={shown} seasons={seasons} rows={results.filter(r => r.season === shown)} />
      )}

      {draftSeasons.map(s => (
        <section key={s} className="section" aria-labelledby={`draft-${s}`}>
          <details>
            <summary><h2 className="subhead inline" id={`draft-${s}`}>{s} rookie draft</h2></summary>
            <ol className="draft-results">
              {picks.filter(p => p.season === s && p.player_id).sort((a, b) => (a.overall ?? 0) - (b.overall ?? 0)).map(p => {
                const player = byId.get(p.player_id!);
                return (
                  <li key={p.id}>
                    <span className="seed">{p.round}.{String(p.slot ?? 0).padStart(2, '0')}</span>
                    <span>{player ? <><span className="pos" data-pos={player.position}>{player.position}</span> <span className="strong">{player.name}</span></> : 'A player'}</span>
                    <small>{teamName(p.team_id)}</small>
                  </li>
                );
              })}
            </ol>
          </details>
        </section>
      ))}
    </main>
  );
}

function FinalStandings({ season, seasons, rows }: { season: number; seasons: number[]; rows: SeasonResult[] }) {
  const ties = rows.some(r => r.ties > 0);
  return (
    <section className="section" aria-labelledby="final">
      <h2 className="subhead" id="final">{season} final standings</h2>
      <SeasonTabs seasons={seasons} shown={season} to={s => `/league/history/${s}`} />
      <div className="scroll">
        <table className="people" aria-label={`${season} final standings`}>
          <thead><tr>
            <th scope="col" className="num">Finish</th><th scope="col">Team</th><th scope="col" className="when">Manager</th>
            <th scope="col" className="num">{ties ? 'W-L-T' : 'W-L'}</th><th scope="col" className="num">PF</th><th scope="col" className="num when">PA</th>
            <th scope="col" className="num when">Seed</th>
          </tr></thead>
          <tbody>
            {[...rows].sort((a, b) => a.place - b.place).map(r => (
              <tr key={r.team_id}>
                <td className="num">{r.place}</td>
                <td><span className="strong">{r.team_name}</span></td>
                <td className="when">{r.manager ?? <span className="muted">No manager</span>}</td>
                <td className="num">{record(r)}</td>
                <td className="num">{Number(r.points_for).toFixed(1)}</td>
                <td className="num when">{Number(r.points_against).toFixed(1)}</td>
                <td className="num when">{r.seed ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sectionnote"><Link to={`/league/playoffs/${season}`}>{season} playoff bracket</Link></p>
    </section>
  );
}
