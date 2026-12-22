import { useState } from 'react';
import { Link } from 'react-router';
import { loadLeague, loadPicks, loadSeasonMatchups, loadTeams, useLoad, type MatchupResult, type Pick, type Team } from './data';
import { finishedWeeks, lineupPoints, powerRankings, rankChange, wlt } from './stats';
import { LoadError, Loading } from './ui';
import { loadAnalysis, valueOfPick, type Analysis } from './value';

const signed = (n: number) => (n > 0 ? `+${n.toFixed(1)}` : n.toFixed(1));

function Change({ by }: { by: number | null | undefined }) {
  if (by === null || by === undefined) return <span className="muted">new</span>;
  if (by === 0) return <span className="muted">–</span>;
  return <span className={by > 0 ? 'up' : 'down'}>{by > 0 ? `▲${by}` : `▼${-by}`}</span>;
}

export function PowerRankings() {
  const { data, error } = useLoad(async () => {
    const league = await loadLeague();
    return Promise.all([league, loadTeams(), loadSeasonMatchups(league.season), loadAnalysis(), loadPicks()] as const);
  }, []);
  const [tab, setTab] = useState<'season' | 'dynasty' | null>(null);
  const [pickedWeek, setWeek] = useState<number | null>(null);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, teams, matchups, analysis, picks] = data;
  const name = (id: number) => teams.find(t => t.id === id)?.name ?? 'A team';
  const weeks = finishedWeeks(matchups);
  const shown = tab ?? (weeks.length ? 'season' : 'dynasty');
  const week = pickedWeek ?? weeks.at(-1) ?? 0;

  return (
    <main className="shell">
      <title>{`${league.name} power rankings`}</title>
      <div className="heading"><h1>Power rankings</h1><small><Link to="/league">League</Link></small></div>
      <div className="tabs" role="group" aria-label="Rankings">
        <button type="button" aria-pressed={shown === 'season'} onClick={() => setTab('season')}>{league.season} season</button>
        <button type="button" aria-pressed={shown === 'dynasty'} onClick={() => setTab('dynasty')}>Dynasty</button>
      </div>
      {shown === 'season' ? (
        weeks.length ? <SeasonTable matchups={matchups} weeks={weeks} week={week} setWeek={setWeek} name={name} />
          : <p className="sectionnote">The {league.season} rankings start once week 1 is final.</p>
      ) : <DynastyTable teams={teams} analysis={analysis} picks={picks} />}
    </main>
  );
}

function SeasonTable({ matchups, weeks, week, setWeek, name }: {
  matchups: MatchupResult[]; weeks: number[]; week: number; setWeek: (w: number) => void; name: (id: number) => string;
}) {
  const rows = powerRankings(matchups, week);
  const before = weeks.filter(w => w < week).at(-1);
  const change = before ? rankChange(rows, powerRankings(matchups, before)) : null;
  return (
    <section className="section" aria-label="This season">
      <div className="draft-filters two">
        <label>After week
          <select value={week} onChange={e => setWeek(Number(e.target.value))}>
            {weeks.map(w => <option key={w} value={w}>{w}</option>)}
          </select>
        </label>
      </div>
      <div className="scroll">
        <table className="people power">
          <thead><tr>
            <th scope="col" className="num">#</th>{change && <th scope="col" className="num">Move</th>}<th scope="col">Team</th>
            <th scope="col" className="num">W-L</th><th scope="col" className="num">All-play</th><th scope="col" className="num">PF</th>
            <th scope="col" className="num when">Last 3</th><th scope="col" className="num">Luck</th>
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.team_id}>
                <td className="num">{r.rank}</td>
                {change && <td className="num"><Change by={change.get(r.team_id)} /></td>}
                <td><Link className="strong" to={`/team/${r.team_id}`}>{name(r.team_id)}</Link></td>
                <td className="num">{wlt(r.record)}</td>
                <td className="num">{wlt(r.allPlay)}</td>
                <td className="num">{r.points_for.toFixed(1)}</td>
                <td className="num when">{r.last3.toFixed(1)}</td>
                <td className="num">{signed(r.luck)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sectionnote">All-play: each week's score against every other team that played. Ranked 60% on season all-play, 25% on the last
        three weeks' all-play and 15% on record; points for breaks ties. Luck: wins above or below what the all-play rate would give.
        Playoff weeks count too.</p>
    </section>
  );
}

function DynastyTable({ teams, analysis, picks }: { teams: Team[]; analysis: Analysis; picks: Pick[] }) {
  const rating = (id: string) => analysis.values.get(id)?.rating ?? 0;
  const rows = teams.map(t => {
    const roster = analysis.spots.filter(s => s.team_id === t.id).map(s => s.player_id);
    const owned = picks.filter(p => p.team_id === t.id && !p.player_id);
    const players = roster.reduce((sum, id) => sum + rating(id), 0);
    const pickTotal = owned.reduce((sum, p) => sum + valueOfPick(p, analysis).value.rating, 0);
    const lineup = lineupPoints(roster, id => analysis.positions.get(id), id => analysis.values.get(id)?.ppg ?? 0, analysis.slots);
    return { team: t, players, picks: pickTotal, count: owned.length, total: players + pickTotal, lineup };
  }).sort((a, b) => b.total - a.total || b.lineup - a.lineup || a.team.id - b.team.id);
  return (
    <section className="section" aria-label="Dynasty">
      <div className="scroll">
        <table className="people power">
          <thead><tr>
            <th scope="col" className="num">#</th><th scope="col">Team</th><th scope="col" className="num">Value</th>
            <th scope="col" className="num">Players</th><th scope="col" className="num when">Picks</th><th scope="col" className="num">Lineup</th>
          </tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.team.id}>
                <td className="num">{i + 1}</td>
                <td><Link className="strong" to={`/team/${r.team.id}`}>{r.team.name}</Link></td>
                <td className="num strong">{r.total.toLocaleString('en-US')}</td>
                <td className="num">{r.players.toLocaleString('en-US')}</td>
                <td className="num when">{r.picks.toLocaleString('en-US')} <small>({r.count})</small></td>
                <td className="num">{r.lineup.toFixed(1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sectionnote">Value: the Dynasty Outlook ratings of every rostered player (IR and taxi included) plus the team's draft picks, each
        counted as the rookie taken at that spot in the latest class. Lineup: the best starting lineup's projected points a game next season (full PPR).</p>
    </section>
  );
}
