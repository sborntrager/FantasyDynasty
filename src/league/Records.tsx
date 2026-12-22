import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { supabase } from '../supabase';
import { callFor, loadLeague, loadPlayers, loadSeasonMatchups, loadSeasonResults, loadStandings, loadTeams, rows, useLoad } from './data';
import { franchises, leagueRecords, winPct, wlt, type SeasonData, type StarterRow } from './stats';
import { LoadError, Loading } from './ui';

const pts = (n: number) => n.toFixed(2);
const loadStarters = (season: number) => callFor<StarterRow[]>('season_starters', { target_season: season });

/** Every season played on the site, with its matchups and starters. */
async function loadSeasons(current: number) {
  const finished = (await rows<{ season: number }[]>(supabase.from('seasons').select('season'))).map(s => s.season);
  const seasons = [...new Set([current, ...finished])].sort((a, b) => b - a);
  const data: SeasonData[] = await Promise.all(seasons.map(async season => {
    const [matchups, starters] = await Promise.all([loadSeasonMatchups(season), loadStarters(season)]);
    return { season, matchups, starters };
  }));
  return data.filter(d => d.matchups.some(m => m.final));
}

function RecordList({ title, children, empty }: { title: string; children: ReactNode[]; empty?: string }) {
  return (
    <section className="record" aria-label={title}>
      <h3>{title}</h3>
      {children.length ? <ol className="rank-list">{children}</ol> : <p className="sectionnote">{empty ?? 'None yet.'}</p>}
    </section>
  );
}

export function RecordsPage() {
  const params = useParams();
  const navigate = useNavigate();
  const { data, error } = useLoad(async () => {
    const league = await loadLeague();
    const [teams, players, results, standings, seasons] = await Promise.all([
      loadTeams(), loadPlayers(), loadSeasonResults(), loadStandings(league.season), loadSeasons(league.season)]);
    return { league, teams, players, results, standings, seasons };
  }, []);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const { league, teams, players, results, standings, seasons } = data;
  const only = params.season ? Number(params.season) : null;
  const shown = only ? seasons.filter(s => s.season === only) : seasons;
  const r = leagueRecords(shown);
  // A team's name in a finished season is the one it had then.
  const name = (team: number, season?: number) => results.find(x => x.team_id === team && x.season === season)?.team_name
    ?? teams.find(t => t.id === team)?.name ?? 'A team';
  const byId = new Map(players.map(p => [p.id, p]));
  const player = (id: string) => {
    const p = byId.get(id);
    return p ? <><span className="pos" data-pos={p.position}>{p.position}</span> <span className="strong">{p.name}</span></> : 'A player';
  };
  const when = (season: number, week?: number) => (only ? (week ? `Week ${week}` : '') : week ? `${season} week ${week}` : `${season}`);
  const item = (key: string, what: ReactNode, value: string, at: string) => (
    <li key={key}><span>{what}{at && <small className="block">{at}</small>}</span><span className="num">{value}</span></li>
  );
  const fr = franchises(results, { season: league.season, standings });
  const current = !results.some(x => x.season === league.season) && standings.some(s => s.wins + s.losses + s.ties > 0);

  return (
    <main className="shell">
      <title>{`${league.name} records`}</title>
      <div className="heading"><h1>Records</h1><small><Link to="/league/history">History</Link></small></div>
      {seasons.length > 1 && (
        <div className="year" role="group" aria-label="Season">
          <button type="button" aria-pressed={!only} onClick={() => navigate('/league/records')}>All time</button>
          {seasons.map(({ season }) => (
            <button type="button" key={season} aria-pressed={only === season} onClick={() => navigate(`/league/records/${season}`)}>{season}</button>
          ))}
        </div>
      )}
      {!shown.length ? <p className="sectionnote">Records start once a week of games is final.</p> : <>
        <h2 className="subhead">Weeks and games</h2>
        <div className="records">
          <RecordList title="Highest scores">{r.highWeeks.map(w => item(`${w.season}-${w.week}-${w.team_id}`, <span className="strong">{name(w.team_id, w.season)}</span>, pts(w.points), when(w.season, w.week)))}</RecordList>
          <RecordList title="Lowest scores">{r.lowWeeks.map(w => item(`${w.season}-${w.week}-${w.team_id}`, <span className="strong">{name(w.team_id, w.season)}</span>, pts(w.points), when(w.season, w.week)))}</RecordList>
          <RecordList title="Biggest wins">{r.margins.map(g => item(`${g.season}-${g.week}-${g.home}`,
            <><span className="strong">{name(g.winner ?? g.home, g.season)}</span> over {name(g.loser ?? g.away, g.season)}</>, pts(g.margin), when(g.season, g.week)))}</RecordList>
          <RecordList title="Closest games">{r.closest.map(g => item(`${g.season}-${g.week}-${g.home}`,
            g.winner ? <><span className="strong">{name(g.winner, g.season)}</span> over {name(g.loser!, g.season)}</> : <>{name(g.home, g.season)} and {name(g.away, g.season)} tied</>,
            pts(g.margin), when(g.season, g.week)))}</RecordList>
        </div>

        <h2 className="subhead">Seasons</h2>
        <div className="records">
          <RecordList title="Most points" empty="Season records start once a regular season is over.">
            {r.mostPoints.map(s => item(`${s.season}-${s.team_id}`, <span className="strong">{name(s.team_id, s.season)}</span>, pts(s.points_for), when(s.season)))}</RecordList>
          <RecordList title="Fewest points" empty="Season records start once a regular season is over.">
            {r.fewestPoints.map(s => item(`${s.season}-${s.team_id}`, <span className="strong">{name(s.team_id, s.season)}</span>, pts(s.points_for), when(s.season)))}</RecordList>
          <RecordList title="Best records" empty="Season records start once a regular season is over.">
            {r.bestRecords.map(s => item(`${s.season}-${s.team_id}`, <span className="strong">{name(s.team_id, s.season)}</span>, wlt(s.record), when(s.season)))}</RecordList>
          <RecordList title="Longest winning streaks">{r.winStreaks.map(s => item(`${s.team_id}-${s.from}`, <span className="strong">{name(s.team_id, s.from[0])}</span>,
            String(s.length), `${when(s.from[0], s.from[1])} to ${when(s.to[0], s.to[1]).toLowerCase()}`))}</RecordList>
          <RecordList title="Longest losing streaks">{r.losingStreaks.map(s => item(`${s.team_id}-${s.from}`, <span className="strong">{name(s.team_id, s.from[0])}</span>,
            String(s.length), `${when(s.from[0], s.from[1])} to ${when(s.to[0], s.to[1]).toLowerCase()}`))}</RecordList>
        </div>

        <h2 className="subhead">Players</h2>
        <div className="records">
          <RecordList title="Best weeks by a starter">{r.playerWeeks.map(p => item(`${p.season}-${p.week}-${p.player_id}`, <>{player(p.player_id)} <small>{name(p.team_id, p.season)}</small></>,
            pts(p.points), when(p.season, p.week)))}</RecordList>
          <RecordList title="Best seasons by a starter">{r.playerSeasons.map(p => item(`${p.season}-${p.team_id}-${p.player_id}`, <>{player(p.player_id)} <small>{name(p.team_id, p.season)}</small></>,
            pts(p.points), `${when(p.season)}${when(p.season) ? ', ' : ''}${p.weeks} ${p.weeks === 1 ? 'start' : 'starts'}`))}</RecordList>
        </div>
      </>}

      {!only && fr.length > 0 && (
        <section className="section" aria-labelledby="franchises">
          <h2 className="subhead" id="franchises">All-time standings</h2>
          <div className="scroll">
            <table className="people">
              <thead><tr>
                <th scope="col">Team</th><th scope="col" className="num">Seasons</th><th scope="col" className="num">W-L</th><th scope="col" className="num when">Win %</th>
                <th scope="col" className="num">PF</th><th scope="col" className="num">Playoffs</th><th scope="col" className="num">Titles</th><th scope="col" className="num when">Best</th>
              </tr></thead>
              <tbody>
                {fr.map(f => (
                  <tr key={f.team_id}>
                    <td><Link className="strong" to={`/team/${f.team_id}`}>{name(f.team_id)}</Link></td>
                    <td className="num">{f.seasons}</td>
                    <td className="num">{wlt(f.record)}</td>
                    <td className="num when">{winPct(f.record).toFixed(3).replace(/^0/, '')}</td>
                    <td className="num">{f.points_for.toFixed(1)}</td>
                    <td className="num">{f.playoffs}</td>
                    <td className="num">{f.titles}</td>
                    <td className="num when">{f.best ?? '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="sectionnote">Regular-season records and points{current ? `, ${league.season} so far included` : ''}. Best: highest final place.</p>
        </section>
      )}
      <p className="sectionnote">Records count games played on the site. Season totals are regular season only; streaks run through the playoffs and into the next season.
        Player records count points scored as a starter.</p>
    </main>
  );
}
