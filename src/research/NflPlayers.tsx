import { use, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useAuth } from '../auth';
import { formatDate, loadJson, type NflPlayer, type PlayerSnapshot } from '../data';
import { ResearchTabs } from '../Layout';
import { supabase } from '../supabase';
import { ageIndex, FORECAST_YEARS, model, MODEL_SEASON, rankPlayers, SETTINGS, type ModelResult, type Scenario } from './model';
import { Chart, COLORS, type ChartData } from './Chart';

const DEFAULT_PLAYER = 'Fernando Mendoza';
const FILTERS = ['Roster', 'All', 'QB', 'RB', 'WR', 'TE'] as const;
const VIEWS = [['Projection', 'Forecast'], ['Season history', 'History'], ['Age curve', 'Age curve'], ['Team', 'Team']] as const;
const FACTOR_LABELS = ['Projected role', 'Offensive environment', 'Opportunity vs. competition', 'Role stability'];
const PAGE_SIZE = 20;

type Filter = typeof FILTERS[number];
type View = typeof VIEWS[number][0];

const fmt = (x: number) => x.toFixed(1);
const signed = (x: number) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);
const isMobile = () => matchMedia('(max-width: 740px)').matches;

interface Panel {
  title: string;
  note: string;
  headers: string[];
  rows: (string | number)[][];
  chart: ChartData;
}

function buildPanel(p: NflPlayer, m: ModelResult, view: Exclude<View, 'Team'>): Panel {
  if (view === 'Projection') {
    return {
      title: 'Three-year forecast',
      note: 'Active PPG applies when the player plays. Expected PPG accounts for missed games and drives the rating.',
      headers: ['Year', 'Active PPG', 'Exp. games', 'Exp. PPR', 'Age', 'Still playing', 'Team-neutral active PPG'],
      rows: FORECAST_YEARS.map((y, i) => {
        const o = m.outlook[i];
        return [y, fmt(m.projected[i]), fmt(o.expectedGames), fmt(o.expectedPoints), p.age + i + 1, fmt(o.stillPlaying * 100) + '%', fmt(m.neutral[i])];
      }),
      chart: {
        type: 'line', x: FORECAST_YEARS, series: [
          { name: 'Active PPG', color: COLORS.lime, values: m.projected },
          { name: 'Team-neutral active PPG', color: COLORS.violet, values: m.neutral },
          { name: 'Expected PPG', color: COLORS.orange, values: m.outlook.map(o => o.expectedPoints / 17) },
        ],
      },
    };
  }
  if (view === 'Season history') {
    return {
      title: 'Production inputs',
      note: 'Latest three recorded seasons across college and NFL. NFL stats are regular season, with ' + MODEL_SEASON + ' shown season-to-date. College game counts come from ESPN game logs.',
      headers: ['Season', 'Level', 'Team / school', 'Age', 'Games', 'Model weight', 'PPR / game', 'NFL-equivalent PPG', 'Age-adjusted model PPG', 'Pass yds / TD / INT', 'Rush yds / TD', 'Rec / yds / TD'],
      rows: p.s.map(([year, level, g, py, pt, int, ry, rt, rec, rey, ret, team], i) => {
        const s = m.seasons[i];
        return [year, level + (year === MODEL_SEASON && level === 'NFL' ? ' YTD' : ''), team, s.age, g,
          Math.round(s.weight / m.totalWeight * 100) + '%', fmt(s.raw), fmt(s.translated), fmt(s.adjusted),
          [py, pt, int].join(' / '), [ry, rt].join(' / '), [rec, rey, ret].join(' / ')];
      }),
      chart: {
        type: 'bar', x: m.seasons.map(s => s.year + ' ' + (s.level === 'College' ? 'NCAA' : 'NFL')), series: [
          { name: 'Recorded PPG', color: COLORS.violet, values: m.seasons.map(s => s.raw) },
          { name: 'NFL-equivalent PPG', color: COLORS.lime, values: m.seasons.map(s => s.translated) },
        ],
      },
    };
  }
  const ages = Array.from({ length: Math.max(40, p.age + 3) - 17 }, (_, i) => 18 + i);
  const values = ages.map(a => ageIndex(a, p.p) * 100);
  return {
    title: p.p + ' age curve',
    note: 'Production as a percentage of the position’s peak. The model’s decline begins at age ' + (SETTINGS[p.p][2] + 1) + '.',
    headers: ['Age', 'Percent of peak', 'Player timeline'],
    rows: ages.map((a, i) => [a, fmt(values[i]) + '%', a === p.age ? 'Current age' : a > p.age && a <= p.age + 3 ? 'Forecast' : '']),
    chart: { type: 'age', x: ages, age: p.age, series: [{ name: '% of peak', color: COLORS.lime, values }] },
  };
}

export function NflPlayers() {
  const snapshot = use(loadJson<PlayerSnapshot>('players'));
  const ranked = useMemo(() => rankPlayers(snapshot.players), [snapshot]);
  const { playerId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  // "Roster" is the signed-in manager's team; everyone else starts on All.
  const { access } = useAuth();
  const [myRoster, setMyRoster] = useState<{ team: number; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!access.teamId) return;
    let current = true;
    supabase.from('roster_spots').select('player_id').eq('team_id', access.teamId).then(({ data }) => {
      if (current && data) setMyRoster({ team: access.teamId!, ids: new Set(data.map(r => r.player_id)) });
    });
    return () => { current = false; };
  }, [access.teamId]);
  const roster = myRoster && myRoster.team === access.teamId ? myRoster.ids : null;
  const filters = FILTERS.filter(f => f !== 'Roster' || roster);
  const [filterChoice, setFilter] = useState<Filter | null>(null);
  const filter: Filter = filterChoice && filters.includes(filterChoice) ? filterChoice : roster ? 'Roster' : 'All';
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);

  const linked = snapshot.players.find(p => p.id === playerId);
  // Keep the last viewed player selected after returning to the list.
  const [lastViewed, setLastViewed] = useState<string>();
  if (linked && linked.id !== lastViewed) setLastViewed(linked.id);
  const selected = linked ?? snapshot.players.find(p => p.id === lastViewed)
    ?? snapshot.players.find(p => p.n === DEFAULT_PLAYER) ?? ranked[0].p;
  // Phone layout shows either the list ("board") or one player ("detail").
  const screen = linked ? 'detail' : 'board';

  // View and scenario reset to the defaults whenever a different player is selected.
  const [detail, setDetail] = useState<{ id: string; view: View; scenario: Scenario }>({ id: selected.id, view: 'Projection', scenario: 'base' });
  const { view, scenario } = detail.id === selected.id ? detail : { view: 'Projection' as View, scenario: 'base' as Scenario };
  const update = (change: Partial<{ view: View; scenario: Scenario }>) => setDetail({ id: selected.id, view, scenario, ...change });

  const m = useMemo(() => model(selected, scenario), [selected, scenario]);
  const panel = useMemo(() => view === 'Team' ? null : buildPanel(selected, m, view), [selected, m, view]);

  const q = query.trim().toLowerCase();
  const rows = ranked.filter(({ p }) =>
    (filter === 'All' || filter === p.p || (filter === 'Roster' && !!roster?.has(p.id)))
    && (p.n + ' ' + p.t).toLowerCase().includes(q));
  const offset = page * PAGE_SIZE;

  const filtersRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const paged = useRef(false);
  const lastScreen = useRef(screen);

  useEffect(() => {
    if (!paged.current) return;
    paged.current = false;
    listRef.current?.querySelector('button')?.focus({ preventScroll: true });
    filtersRef.current?.scrollIntoView({ block: 'start' });
  }, [page]);

  useEffect(() => {
    if (lastScreen.current === screen) return;
    lastScreen.current = screen;
    if (!isMobile()) return;
    if (screen === 'detail') backRef.current?.focus({ preventScroll: true });
    else listRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
  }, [screen]);

  function select(p: NflPlayer) {
    // Phones get a history entry so Back returns to the list; desktop just swaps the selection.
    if (isMobile()) navigate(`/research/nfl/${p.id}`, { state: { fromList: true } });
    else navigate(`/research/nfl/${p.id}`, { replace: true, preventScrollReset: true });
  }

  function back() {
    if (location.state?.fromList) navigate(-1);
    else navigate('/research/nfl', { replace: true });
  }

  function turn(direction: number) {
    paged.current = true;
    setPage(page + direction);
  }

  return (
    <main className="shell nfl" data-screen={screen}>
      <title>NFL players · Dynasty Outlook</title>
      <ResearchTabs />
      <div className="heading"><h1>NFL players</h1><small>Full PPR<br />{formatDate(snapshot.asOf)}</small></div>
      <div className="layout" data-screen={screen}>
        <aside className="board" aria-label="NFL player list">
          <input type="search" placeholder="Find a player or team" aria-label="Find a player or team" value={query}
            onChange={e => {
              if (filter === 'Roster' && e.target.value.trim()) setFilter('All');
              setPage(0);
              setQuery(e.target.value);
            }} />
          <div className="controls" ref={filtersRef} aria-label="Player filters">
            {filters.map(f => (
              <button type="button" key={f} aria-pressed={f === filter} onClick={() => { setFilter(f); setPage(0); }}>{f}</button>
            ))}
          </div>
          <div className="board-head"><span aria-live="polite">{rows.length} {rows.length === 1 ? 'player' : 'players'}</span><span>Dynasty rating</span></div>
          <div className="players" ref={listRef}>
            {rows.length ? rows.slice(offset, offset + PAGE_SIZE).map(({ p, rating }) => (
              <button type="button" className="player" key={p.id} aria-pressed={p.id === selected.id} onClick={() => select(p)}>
                <span className="pos" data-pos={p.p}>{p.p}</span>
                <span>{p.n}<small>{p.t} · Age {p.age}</small></span>
                <span className="num">{rating}</span>
              </button>
            )) : <p className="empty">No players match these filters.</p>}
          </div>
          <div className="paging" hidden={rows.length <= PAGE_SIZE}>
            <p>{offset + 1}–{Math.min(offset + PAGE_SIZE, rows.length)}</p>
            <div className="actions">
              <button type="button" disabled={page === 0} onClick={() => turn(-1)}>Previous</button>
              <button type="button" disabled={offset + PAGE_SIZE >= rows.length} onClick={() => turn(1)}>Next</button>
            </div>
          </div>
        </aside>

        <section className="stack" aria-label="Selected player">
          <button type="button" className="back" ref={backRef} onClick={back}>Back to players</button>
          <div className="overview">
            <div className="hero"><div>
              <span className="tag">{selected.p} · {selected.t}</span>
              <h2>{selected.n}</h2>
              <p>Age {selected.age} at end of {MODEL_SEASON} · {selected.s.length} of 3 seasons available
                {m.collegeWeight === 1 ? ' · College only' : m.collegeWeight > 0 ? ' · NFL and college' : ' · NFL'}</p>
            </div></div>
            <div className="metrics">
              {[['Dynasty rating', m.rating + '/100'],
                [FORECAST_YEARS[0] + ' active PPG', fmt(m.projected[0])],
                [FORECAST_YEARS[0] + ' expected PPR', fmt(m.outlook[0].expectedPoints)]].map(([label, value]) => (
                <div className="metric" key={label}><small>{label}</small><strong className="lime">{value}</strong></div>
              ))}
            </div>
            {m.collegeWeight > 0 && (
              <p className="sectionnote">
                <strong className="lime">College history: {Math.round(m.collegeWeight * 100)}% of the production baseline.</strong>{' '}
                {fmt(m.collegePoints)} PPR points per game in the age-adjusted baseline.
              </p>
            )}
          </div>

          <div className="tabs" aria-label="Player detail views">
            {VIEWS.map(([key, label]) => (
              <button type="button" key={key} aria-pressed={key === view} onClick={() => update({ view: key })}>{label}</button>
            ))}
          </div>

          {panel && (
            <div>
              <h3 id="chartTitle">{panel.title}</h3>
              <p className="sectionnote" id="chartNote">{panel.note}</p>
              <div className="legend">
                {panel.chart.series.map(s => <span key={s.name}><b style={{ color: s.color }}>●</b> {s.name}</span>)}
                {view === 'Age curve' && <span><b style={{ color: COLORS.orange }}>●</b> Current age</span>}
              </div>
              <Chart data={panel.chart} labelledBy="chartTitle chartNote" />
              <details key={selected.id + view} open={view !== 'Age curve'}>
                <summary>{view === 'Projection' ? 'Season projections' : 'View chart data'}</summary>
                <div className="scroll" id="data">
                  <table>
                    <thead><tr>{panel.headers.map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
                    <tbody>{panel.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
                  </table>
                </div>
              </details>
              {selected.college && view === 'Season history' && <a className="sectionnote" href={selected.college}>College stats source</a>}
            </div>
          )}

          {view === 'Team' && (
            <div>
              <div className="teamline">
                <h3>Team situation</h3>
                <label>Role scenario{' '}
                  <select value={scenario} onChange={e => update({ scenario: e.target.value as Scenario })}>
                    <option value="base">Base role</option>
                    <option value="up">Expanded role</option>
                    <option value="down">Reduced role</option>
                  </select>
                </label>
              </div>
              <p><strong className="lime">{Math.round(m.team)}/100</strong> · {selected.note}</p>
              <p className="sectionnote">{FORECAST_YEARS[0]} team impact {signed(m.projected[0] - m.neutral[0])} PPR points per game.</p>
              {m.factors.map((x, i) => (
                <div className="factor" key={FACTOR_LABELS[i]}>
                  <span>{FACTOR_LABELS[i]}</span><strong>{x}/100</strong>
                  <div className="track"><i style={{ width: x + '%' }} /></div>
                </div>
              ))}
            </div>
          )}

          <details className="model-note">
            <summary>How the model works</summary>
            <p>NFL data and team context are a {formatDate(snapshot.asOf, true)} snapshot. ESPN college seasons fill available gaps for recent entrants. College-only records can produce an NFL projection. Missing seasons are excluded. The projection model is illustrative and has not been backtested.</p>
            <p>Full PPR awards 1 point per reception, 1 per 10 rushing or receiving yards, 1 per 25 passing yards, 4 per passing touchdown, 6 per rushing or receiving touchdown, and deducts 2 per interception. The model weights the latest three recorded seasons at 20%, 30%, and 50% from oldest to newest, then rescales those weights if fewer than three seasons are available. The college contribution uses each college season’s age-adjusted model PPG and its model weight. College translation factors are QB .68, RB .75, WR .72 and TE .70. Each historical season is translated to the player’s current age by multiplying its PPG by the current age index divided by the index at that season’s age. Samples under eight games are then shrunk toward a position baseline.</p>
            <p>Each future season multiplies that baseline by the position’s age multiplier relative to the current age, then by a team multiplier. Role, offense, competition for touches, and role stability carry weights of 40%, 25%, 20%, and 15%. The team multiplier is 1 plus 0.25 times the team score’s distance from 50 divided by 50. The team effect fades over the three forecast years. Role comes from Sleeper depth-chart order. Offense uses team points per game percentile. Competition uses the number of teammates in the top two depth-chart spots at the same position. Stability uses prior-year team continuity. Unknown inputs receive a neutral score of 50. Scenario changes affect role and competition scores. Expected games multiply a 17-game season by the probability of still playing and the share of games expected if still playing. The model starts with a 1.5% annual exit risk and 94% game participation. Both worsen by 1.8 percentage points per year past the position’s peak window, with a 75% cap on annual exit risk and a 60% floor on participation. Annual retention probabilities compound across forecast years. Expected season PPR is active PPG times expected games. The dynasty rating weights those season totals at 50%, 30%, and 20% and compares them with a full-season position benchmark. Availability assumptions are illustrative and do not estimate individual injury or retirement timelines.</p>
            <p>Data sources include <a href="https://github.com/nflverse/nflverse-data">nflverse</a>, <a href="https://api.sleeper.app/v1/players/nfl">Sleeper</a>, and player-specific ESPN college stats and game logs in Season history.</p>
          </details>
        </section>
      </div>
    </main>
  );
}
