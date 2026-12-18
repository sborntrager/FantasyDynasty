import { useState, type FormEvent } from 'react';
import { errorText, useAuth } from '../auth';
import { activeLimit, call, loadLeague, useLoad, type League, type SlotKey } from './data';
import { SCORING_FIELDS, SCORING_PRESETS, SLOT_FIELDS } from './rules';

export function Settings() {
  const { data, error, reload } = useLoad(loadLeague, []);
  if (error) return <main className="shell"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="shell"><p>Loading…</p></main>;
  // A fresh form whenever the saved settings change.
  return <SettingsForm key={JSON.stringify(data)} league={data} onSaved={reload} />;
}

function SettingsForm({ league, onSaved }: { league: League; onSaved: () => void }) {
  const { canManage, reloadAccess } = useAuth();
  const [name, setName] = useState(league.name);
  const [scoring, setScoring] = useState(() => Object.fromEntries(SCORING_FIELDS.map(([key]) => [key, String(league.scoring[key])])));
  const [slots, setSlots] = useState(() => Object.fromEntries(SLOT_FIELDS.map(([key]) => [key, String(league.roster_slots[key])])) as Record<SlotKey, string>);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const numbers = <K extends string>(values: Record<K, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)])) as Record<K, number>;
  const preset = SCORING_PRESETS.find(([, rec]) => Number(scoring.rec) === rec)?.[0];

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      await call('update_league', { new_name: name, new_scoring: numbers(scoring), new_slots: numbers(slots) });
      reloadAccess(); // the header shows the league name
      onSaved();
    } catch (error) {
      setStatus({ ok: false, text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="shell narrow settings">
      <title>League settings</title>
      <h1>League settings</h1>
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

          {canManage && <p><button className="button primary">Save settings</button></p>}
        </fieldset>
        {status && <p className={status.ok ? 'notice' : 'error'} role={status.ok ? 'status' : 'alert'}>{status.text}</p>}
      </form>
    </main>
  );
}
