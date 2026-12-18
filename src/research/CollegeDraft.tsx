import { Fragment, use, useEffect, useMemo, useRef, useState } from 'react';
import { formatDate, loadJson, type DraftData, type DraftRow, type ProspectData, type ProspectRecord } from '../data';
import { ResearchTabs } from '../Layout';

const [ID, NAME, SCHOOL, DIVISION, POSITION, CLASS, YEAR, HEIGHT, WEIGHT] = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;
const SKILL = new Set(['QB', 'RB', 'HB', 'FB', 'WR', 'TE']);
const LINE = new Set(['OL', 'OT', 'OG', 'C', 'G', 'T', 'IOL', 'LT', 'RT', 'LG', 'RG', 'OC']);
const DETAIL_POSITIONS: Record<string, string> = { HB: 'RB', FB: 'RB' };
const PAGE_SIZE = 30;

type Sort = 'grade' | 'pick' | 'name' | 'school';

function Detail({ player, record, metrics }: { player: DraftRow; record?: ProspectRecord; metrics: ProspectData['metrics'] }) {
  const positionMetrics = metrics[DETAIL_POSITIONS[player[POSITION]] || player[POSITION]];
  return (
    <>
      <a href={'https://www.espn.com/college-football/player/_/id/' + encodeURIComponent(player[ID])}>ESPN profile</a>
      {' · Estimated eligibility ' + (player[YEAR] || 'unassigned') + ' · ' + [player[HEIGHT], player[WEIGHT]].filter(Boolean).join(' / ')}
      {record && positionMetrics && (
        <ul>
          {Object.entries(record.seasons).reverse().map(([year, season]) => {
            const [comp, att, pass, passTD, int] = season.pass;
            const [carries, rush, rushTD] = season.rush;
            const [catches, rec, recTD] = season.rec;
            const stats = [];
            if (att) stats.push(`${comp}/${att} passing, ${pass} yd, ${passTD} TD, ${int} INT`);
            if (carries) stats.push(`${carries} carries, ${rush} yd, ${rushTD} TD`);
            if (catches) stats.push(`${catches} rec, ${rec} yd, ${recTD} TD, ${season.share}% team receiving yard share`);
            return (
              <li key={year}>
                {`${year} · ${season.games} box-score games · ${stats.join(' · ')} · Grade ${season.grade.toFixed(1)}`}
                <small>
                  {positionMetrics.map(([name, weight], i) => `${name} ${season.components[i].toFixed(1)}/${Math.round(100 * weight)}`).join(' · ')}
                  {` · Sample confidence ${Math.round(season.confidence * 100)}%`}
                </small>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

export function CollegeDraft() {
  const draft = use(loadJson<DraftData>('draft'));
  const prospects = use(loadJson<ProspectData>('prospects'));

  const classes = [1, 2, 3].map(i => String(draft.season + i));
  const yearTabs: [string, string][] = [...classes.map(y => [y, y] as [string, string]), ['all', 'All years'], ['unknown', 'Unassigned']];
  const positions = useMemo(() => [...new Set(draft.rows.map(row => row[POSITION]))].sort(), [draft]);

  const [year, setYear] = useState(classes[0]);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState('skill');
  const [division, setDivision] = useState('');
  const [sortChoice, setSortChoice] = useState<Sort>('grade');
  const [capitalPreference, setCapitalPreference] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // Mock picks exist only for the next class.
  const hasMock = Object.keys(prospects.draft).length > 0 && [classes[0], 'all'].includes(year);
  const capital = hasMock && capitalPreference;
  const sort: Sort = !capital && sortChoice === 'pick' ? 'grade' : sortChoice;
  const columns = capital ? 7 : 6;

  const production = (player: DraftRow) => prospects.players[player[ID]]?.production ?? null;
  const score = (player: DraftRow) => {
    const base = production(player);
    const pick = prospects.draft[player[ID]];
    if (base === null || !capital || !pick) return base;
    const draftGrade = Math.max(0, 100 * (1 - Math.log(pick) / Math.log(257)));
    return Math.round((base * .75 + draftGrade * .25) * 10) / 10;
  };

  const q = query.toLowerCase().trim();
  const matches = draft.rows.filter(player => {
    const yearMatches = year === 'all' || (year === 'unknown' ? player[YEAR] === null : String(player[YEAR]) === year);
    const code = player[POSITION];
    const positionMatches = !position || position === code
      || (position === 'skill' && SKILL.has(code)) || (position === 'line' && LINE.has(code));
    return yearMatches && positionMatches && (!division || player[DIVISION].split(' / ').includes(division))
      && (player[NAME] + ' ' + player[SCHOOL]).toLowerCase().includes(q);
  });
  if (sort === 'school') matches.sort((a, b) => a[SCHOOL].localeCompare(b[SCHOOL]) || a[NAME].localeCompare(b[NAME]));
  if (sort === 'grade') matches.sort((a, b) => (score(b) ?? -1) - (score(a) ?? -1));
  if (sort === 'pick') matches.sort((a, b) => (prospects.draft[a[ID]] ?? Infinity) - (prospects.draft[b[ID]] ?? Infinity) || (score(b) ?? -1) - (score(a) ?? -1));

  const start = page * PAGE_SIZE;
  const tableRef = useRef<HTMLTableElement>(null);
  const paged = useRef(false);
  useEffect(() => {
    if (!paged.current) return;
    paged.current = false;
    tableRef.current?.querySelector<HTMLElement>('tbody button')?.focus({ preventScroll: true });
    tableRef.current?.tHead?.scrollIntoView({ block: 'start' });
  }, [page]);

  const reset = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPage(0); };
  const toggle = (id: string) => setExpanded(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const status = !hasMock ? 'Mock picks unavailable for this class.'
    : capital ? '75% production / 25% draft capital where a mock pick is available.' : 'Production only.';
  const unavailable = draft.unavailable.length;

  return (
    <main className="shell">
      <title>College Draft Board · Dynasty Outlook</title>
      <ResearchTabs />
      <div className="heading">
        <h1>College draft</h1>
        <small>{classes[0]}–{classes[2]} prospects<br />{prospects.years[0]}–{prospects.years.at(-1)} college stats</small>
      </div>
      <section className="board draft-board" aria-label="College prospects">
        <div className="year" aria-label="Estimated eligibility year">
          {yearTabs.map(([value, label]) => (
            <button type="button" key={value} aria-pressed={value === year} onClick={() => { setYear(value); setPage(0); }}>{label}</button>
          ))}
        </div>
        <div className="prospect-controls">
          <label><input type="checkbox" checked={capital} disabled={!hasMock}
            onChange={e => { setCapitalPreference(e.target.checked); setPage(0); }} /> Include projected NFL draft capital</label>
          <span id="capital-status">{status}</span>
        </div>
        <div className="draft-filters">
          <label>Player or school <input type="search" placeholder="Search name or school" value={query} onChange={e => reset(setQuery)(e.target.value)} /></label>
          <label>Position{' '}
            <select value={position} onChange={e => reset(setPosition)(e.target.value)}>
              <option value="skill">Skill positions</option>
              <option value="">All positions</option>
              <option value="line">Offensive line (all)</option>
              {positions.map(code => <option key={code} value={code}>{code}</option>)}
            </select>
          </label>
          <label>Subdivision{' '}
            <select value={division} onChange={e => reset(setDivision)(e.target.value)}>
              <option value="">All subdivisions</option><option>FBS</option><option>FCS</option>
            </select>
          </label>
          <label>Sort by{' '}
            <select value={sort} onChange={e => reset(setSortChoice)(e.target.value as Sort)}>
              <option value="grade">Prospect score</option>
              <option value="pick" disabled={!capital}>Projected NFL pick</option>
              <option value="name">Player name</option>
              <option value="school">School</option>
            </select>
          </label>
        </div>
        <div className="scroll">
          <table className="draft-table" aria-label="College offensive players" ref={tableRef}>
            <thead><tr>
              <th scope="col">Player</th><th scope="col">Pos.</th><th scope="col">School</th><th className="class" scope="col">Class</th>
              <th scope="col">Production</th>{capital && <th scope="col">Mock pick</th>}<th scope="col">Score</th>
            </tr></thead>
            <tbody>
              {matches.slice(start, start + PAGE_SIZE).map(player => {
                const id = player[ID];
                const record = prospects.players[id];
                const open = expanded.has(id);
                const value = score(player);
                return (
                  <Fragment key={id}>
                    <tr>
                      <td><button type="button" className="prospect-name" aria-expanded={open} onClick={() => toggle(id)}>{player[NAME]}</button></td>
                      <td className="pos" data-pos={player[POSITION]}>{player[POSITION]}</td>
                      <td>{player[SCHOOL]}<small className="school-division">{player[DIVISION]}</small></td>
                      <td className="class">{player[CLASS] || '—'}</td>
                      <td className="num">{record?.production.toFixed(1) ?? '—'}{record?.provisional && <small className="school-division">Provisional</small>}</td>
                      {capital && <td className="num">{prospects.draft[id] ? `#${prospects.draft[id]}` : '—'}</td>}
                      <td className="num">{value?.toFixed(1) ?? '—'}</td>
                    </tr>
                    {open && <tr><td colSpan={columns} className="prospect-detail"><Detail player={player} record={record} metrics={prospects.metrics} /></td></tr>}
                  </Fragment>
                );
              })}
              {!matches.length && <tr><td colSpan={columns}>No players match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="paging">
          <p aria-live="polite">{matches.length
            ? `${(start + 1).toLocaleString()}–${Math.min(start + PAGE_SIZE, matches.length).toLocaleString()} of ${matches.length.toLocaleString()} players`
            : '0 players'}</p>
          <div className="actions">
            <button type="button" disabled={page === 0} onClick={() => { paged.current = true; setPage(page - 1); }}>Previous</button>
            <button type="button" disabled={start + PAGE_SIZE >= matches.length} onClick={() => { paged.current = true; setPage(page + 1); }}>Next</button>
          </div>
        </div>
      </section>
      <details className="model-note">
        <summary>How the rankings work</summary>
        <p>Production grades use {prospects.years[0]}–{prospects.years.at(-1)} ESPN game box scores. Metrics are weighted percentiles against rostered players at the same position and season. The grade weights available seasons 20%, 30%, and 50%, respectively, and rebalances when a season is missing. Sample size moves small-sample scores toward 35. Current FCS players receive a 10% production adjustment. FB and HB use the RB model.</p>
        <p>Projected draft capital uses consensus mock picks, dated {prospects.draftDate || 'unavailable'}. When enabled, the score uses 75% production and 25% draft capital for players with a projection. The capital grade falls logarithmically from 100 at pick 1 to 0 at pick 257. Players without a mock pick keep their production score. These are model weights and mock projections.</p>
        <p><a href={prospects.boxSource}>ESPN box scores via SportsDataverse</a> · <a href={prospects.draftSource}>TheDraftroom mock projections</a></p>
        <p>Approximate first eligible draft based on ESPN’s listed {draft.season} class. Juniors and older are assigned {classes[0]}, sophomores {classes[1]}, and freshmen {classes[2]}. Actual eligibility depends on time since high school and NFL approval for early entry. Redshirts, waivers, transfers, and declarations can change the year. Players with missing or conflicting class data appear under Unassigned. <a href="https://operations.nfl.com/calendar-events/nfl-draft/nfl-draft-rules/">NFL draft eligibility rules</a></p>
        <p>Production data pulled {formatDate(prospects.asOf)}. Roster snapshot as of {formatDate(draft.asOf)}. {draft.schools.FBS} FBS and {draft.schools.FCS} FCS school rosters had offensive player data.{unavailable ? ` ${unavailable} schools had unavailable or empty rosters.` : ''}</p>
        <p>Select a player for season totals, score components, and their ESPN profile. Players with no recorded offensive production appear as ungraded.</p>
      </details>
    </main>
  );
}
