import { useState, type FormEvent } from 'react';
import { errorText, useAuth } from '../auth';
import { activeLimit, call, loadLeague, loadTeams, playoffRounds, useLoad, type League, type Rules, type SlotKey, type Team } from './data';
import { PLAYOFF_SIZES, REVIEW_TYPES, RULE_NUMBERS, SCORING_FIELDS, SCORING_PRESETS, SLOT_FIELDS, WAIVER_TYPES } from './rules';
import { LoadError, Loading, useAction } from './ui';

export function Settings() {
  const { data, error, reload } = useLoad(() => Promise.all([loadLeague(), loadTeams()]), []);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [league, teams] = data;
  // A fresh form whenever the saved settings change.
  return (
    <main className="shell narrow settings">
      <title>League settings</title>
      <h1>League settings</h1>
      <SettingsForm key={JSON.stringify(league)} league={league} onSaved={reload} />
      <WaiverOrder key={JSON.stringify(teams)} teams={teams} faab={league.rules.waiver_type === 'faab'} onSaved={reload} />
    </main>
  );
}

function SettingsForm({ league, onSaved }: { league: League; onSaved: () => void }) {
  const { canManage, reloadAccess } = useAuth();
  const [name, setName] = useState(league.name);
  const [scoring, setScoring] = useState(() => Object.fromEntries(SCORING_FIELDS.map(([key]) => [key, String(league.scoring[key])])));
  const [slots, setSlots] = useState(() => Object.fromEntries(SLOT_FIELDS.map(([key]) => [key, String(league.roster_slots[key])])) as Record<SlotKey, string>);
  const [rules, setRules] = useState(league.rules);
  const [ruleNumbers, setRuleNumbers] = useState(() => Object.fromEntries(RULE_NUMBERS.map(([key]) => [key, String(league.rules[key])])));
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const numbers = <K extends string>(values: Record<K, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)])) as Record<K, number>;
  const preset = SCORING_PRESETS.find(([, rec]) => Number(scoring.rec) === rec)?.[0];

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      await call('update_league', { new_name: name, new_scoring: numbers(scoring), new_slots: numbers(slots),
        new_rules: { ...rules, ...numbers(ruleNumbers), trade_deadline: rules.trade_deadline || null } });
      reloadAccess(); // the header shows the league name
      onSaved();
    } catch (error) {
      setStatus({ ok: false, text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const numberField = (key: keyof Rules) => {
    const [, label, min, max, hint] = RULE_NUMBERS.find(([k]) => k === key)!;
    return (
      <label key={key}>{label}
        <input type="number" step={1} min={min} max={max} required value={ruleNumbers[key]} onChange={e => setRuleNumbers({ ...ruleNumbers, [key]: e.target.value })} />
        {hint && <small>{hint}</small>}
      </label>
    );
  };

  return (
    <>
      {!canManage && <p className="sectionnote">Only the commissioner can change these.</p>}
      <form onSubmit={save}>
        <fieldset disabled={!canManage || busy}>
          <label className="form">League name<input value={name} maxLength={60} required onChange={e => setName(e.target.value)} /></label>

          <h2 className="subhead section">Scoring</h2>
          <div className="year" role="group" aria-label="Scoring preset">
            {SCORING_PRESETS.map(([label, rec]) => (
              <button type="button" key={label} aria-pressed={preset === label} onClick={() => setScoring({ ...scoring, rec: String(rec) })}>{label}</button>
            ))}
          </div>
          <div className="number-grid">
            {SCORING_FIELDS.map(([key, label]) => (
              <label key={key}>{label}
                <input type="number" step="any" min={-100} max={100} required value={scoring[key]} onChange={e => setScoring({ ...scoring, [key]: e.target.value })} />
                {key.endsWith('_yd') && Number(scoring[key]) > 0 && <small>1 point per {Math.round(1 / Number(scoring[key]) * 10) / 10} yards</small>}
              </label>
            ))}
          </div>

          <h2 className="subhead section">Roster</h2>
          <div className="number-grid">
            {SLOT_FIELDS.map(([key, label, max, hint]) => (
              <label key={key}>{label}
                <input type="number" step={1} min={0} max={max} required value={slots[key]} onChange={e => setSlots({ ...slots, [key]: e.target.value })} />
                {hint && <small>{hint}</small>}
              </label>
            ))}
          </div>
          <p className="sectionnote">Each team can hold {activeLimit(numbers(slots))} active players (starters plus bench), plus IR and taxi squad.</p>

          <h2 className="subhead section">Waivers and adds</h2>
          <div className="year" role="group" aria-label="Waiver type">
            {WAIVER_TYPES.map(([value, label]) => (
              <button type="button" key={value} aria-pressed={rules.waiver_type === value} onClick={() => setRules({ ...rules, waiver_type: value })}>{label}</button>
            ))}
          </div>
          <p className="sectionnote">{rules.waiver_type === 'faab'
            ? 'Highest bid wins a waiver claim; ties go to the waiver order. Winners move to the back of the order.'
            : 'The first team in the waiver order with a claim gets the player and moves to the back of the order.'} Claims run at 3 AM Eastern.</p>
          <div className="number-grid">
            {rules.waiver_type === 'faab' && numberField('faab_budget')}
            {numberField('waiver_days')}{numberField('weekly_adds')}{numberField('season_adds')}
          </div>

          <h2 className="subhead section">Trades</h2>
          <div className="year" role="group" aria-label="Trade review">
            {REVIEW_TYPES.map(([value, label]) => (
              <button type="button" key={value} aria-pressed={rules.trade_review === value} onClick={() => setRules({ ...rules, trade_review: value })}>{label}</button>
            ))}
          </div>
          <p className="sectionnote">{rules.trade_review === 'none' ? 'Accepted trades go through right away.'
            : rules.trade_review === 'commissioner' ? 'Accepted trades wait out the review period. A commissioner can approve early or veto.'
              : 'Accepted trades wait out the review period. Other teams can vote to veto; a commissioner can also approve early or veto.'}</p>
          <div className="number-grid">
            {rules.trade_review !== 'none' && numberField('review_days')}
            {rules.trade_review === 'vote' && numberField('veto_votes')}
            <label>Trade deadline
              <input type="date" value={rules.trade_deadline ?? ''} onChange={e => setRules({ ...rules, trade_deadline: e.target.value || null })} />
              <small>Empty = no deadline</small>
            </label>
          </div>

          <h2 className="subhead section">Season and playoffs</h2>
          <div className="number-grid">{numberField('regular_weeks')}</div>
          <div className="year" role="group" aria-label="Playoff teams">
            {PLAYOFF_SIZES.map(n => (
              <button type="button" key={n} aria-pressed={rules.playoff_teams === n} onClick={() => setRules({ ...rules, playoff_teams: n })}>{n} teams</button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={rules.consolation} onChange={e => setRules({ ...rules, consolation: e.target.checked })} />
            Consolation bracket for teams that miss the playoffs
          </label>
          <p className="sectionnote">{playoffNote(Number(ruleNumbers.regular_weeks), rules.playoff_teams)}</p>

          <h2 className="subhead section">Rookie draft</h2>
          <div className="number-grid">{numberField('draft_rounds')}</div>

          <h2 className="subhead section">Sunday Battle</h2>
          <label className="check">
            <input type="checkbox" checked={rules.battle} onChange={e => setRules({ ...rules, battle: e.target.checked })} />
            Weekly Sunday Battle
          </label>
          {rules.battle && (
            <div className="number-grid">
              <label>Draft time (Central)
                <input type="time" required value={rules.battle_time} onChange={e => setRules({ ...rules, battle_time: e.target.value })} />
              </label>
              {numberField('battle_clock')}
            </div>
          )}
          <p className="sectionnote">A weekly contest apart from the dynasty league. Teams that sign up draft a QB, RB, WR, TE and flex on Sunday
            from every player with a Sunday game, and only Sunday’s games count. A team that isn’t in the draft room is picked for.
            The top score when the Sunday night game ends wins.</p>

          {canManage && <p className="section"><button className="button primary">Save settings</button></p>}
        </fieldset>
        {status && <p className={status.ok ? 'notice' : 'error'} role={status.ok ? 'status' : 'alert'}>{status.text}</p>}
      </form>
    </>
  );
}

/** “Playoffs in weeks 15–17. The top 2 seeds get a first-round bye; the semifinal losers play for third place.” */
function playoffNote(regular: number, teams: Rules['playoff_teams']) {
  const rounds = playoffRounds(teams);
  const weeks = rounds === 1 ? `week ${regular + 1}` : `weeks ${regular + 1}–${regular + rounds}`;
  return `Playoffs in ${weeks}, one round a week, seeded by record, then points for.`
    + (teams === 6 ? ' The top 2 seeds get a first-round bye.' : '')
    + (teams >= 4 ? ' The semifinal losers play for third place.' : '')
    + ' Settings lock once the playoffs start.';
}

/** The waiver order (first claims first) and each team's FAAB. Commissioners can change both. */
function WaiverOrder({ teams, faab, onSaved }: { teams: Team[]; faab: boolean; onSaved: () => void }) {
  const { canManage } = useAuth();
  const [order, setOrder] = useState(() => [...teams].sort((a, b) => a.waiver_priority - b.waiver_priority));
  const [budgets, setBudgets] = useState(() => Object.fromEntries(teams.map(t => [t.id, String(t.faab_left)])));
  const { busy, error, run } = useAction();
  const move = (from: number, to: number) => setOrder(prev => {
    const next = [...prev];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
  });
  const changedOrder = order.some((t, i) => t.waiver_priority !== i + 1);
  const changedBudgets = teams.filter(t => budgets[t.id] !== String(t.faab_left));
  const save = () => run(async () => {
    if (changedOrder) await call('set_waiver_order', { team_ids: order.map(t => t.id) });
    for (const t of changedBudgets) await call('set_faab', { team: t.id, amount: Number(budgets[t.id]) });
    onSaved();
  });

  return (
    <section className="section" aria-labelledby="waiver-order">
      <h2 className="subhead" id="waiver-order">Waiver order</h2>
      <p className="sectionnote">The first team gets the first chance at a claim{faab ? ' when bids tie' : ''}.</p>
      <ol className="claims">
        {order.map((t, i) => (
          <li key={t.id}>
            <div className="claim-line">
              <span className="strong">{i + 1}. {t.name}</span>
              <span className="actions">
                {faab && (canManage
                  ? <input className="faab" type="number" min={0} max={1000} step={1} aria-label={`${t.name} FAAB`} value={budgets[t.id]}
                      onChange={e => setBudgets({ ...budgets, [t.id]: e.target.value })} />
                  : <small>${t.faab_left}</small>)}
                {canManage && <>
                  <button type="button" className="button small" disabled={busy || i === 0} aria-label={`Move ${t.name} up`} onClick={() => move(i, i - 1)}>↑</button>
                  <button type="button" className="button small" disabled={busy || i === order.length - 1} aria-label={`Move ${t.name} down`} onClick={() => move(i, i + 1)}>↓</button>
                </>}
              </span>
            </div>
          </li>
        ))}
      </ol>
      {canManage && (changedOrder || changedBudgets.length > 0) && (
        <p className="section"><button type="button" className="button primary" disabled={busy} onClick={save}>Save waiver order{faab ? ' and FAAB' : ''}</button></p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
