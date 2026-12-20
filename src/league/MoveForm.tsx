import { useState, type FormEvent } from 'react';
import { activeLimit, call, STATUS_NAMES, type Claim, type League, type Player, type Spot, type Team } from './data';
import { useAction } from './ui';

export type RosterEntry = { spot: Spot; player: Player };

/**
 * Adds a free agent, puts in a waiver claim, or changes a claim: who to drop (if anyone) and, in FAAB
 * leagues, the bid.
 */
export function MoveForm({ kind, player, league, team, roster, claim, onDone, onCancel }: {
  kind: 'add' | 'claim' | 'edit'; player: Player; league: League; team: Team; roster: RosterEntry[]; claim?: Claim;
  onDone: (message: string) => void; onCancel: () => void;
}) {
  const [drop, setDrop] = useState(claim?.drop_player_id ?? '');
  const [bid, setBid] = useState(String(claim?.bid ?? 0));
  const { busy, error, run } = useAction();
  const faab = league.rules.waiver_type === 'faab' && kind !== 'add';
  const full = roster.filter(r => r.spot.status === 'active').length >= activeLimit(league.roster_slots);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const args = { drop_player: drop || null };
    run(async () => {
      if (kind === 'add') {
        await call('add_player', { player: player.id, ...args });
        onDone(`Added ${player.name}.`);
      } else if (kind === 'claim') {
        await call('claim_player', { player: player.id, ...args, bid_amount: faab ? Number(bid) : 0 });
        onDone(`Claim in for ${player.name}.`);
      } else {
        await call('update_claim', { claim: claim!.id, ...args, bid_amount: faab ? Number(bid) : 0 });
        onDone(`Claim for ${player.name} updated.`);
      }
    });
  };

  return (
    <form className="row-editor" onSubmit={submit}>
      <label>{full && !drop ? 'Drop (your roster is full)' : 'Drop'}
        <select value={drop} onChange={e => setDrop(e.target.value)}>
          <option value="">No one</option>
          {roster.map(({ spot, player: p }) => (
            <option key={p.id} value={p.id}>{p.position} {p.name}{spot.status === 'active' ? '' : ` (${STATUS_NAMES[spot.status]})`}</option>
          ))}
        </select>
      </label>
      {faab && (
        <label>Bid (${team.faab_left} left)
          <input type="number" min={0} max={team.faab_left} step={1} required value={bid} onChange={e => setBid(e.target.value)} />
        </label>
      )}
      <div className="actions">
        <button className="button primary small" disabled={busy}>{kind === 'add' ? `Add ${player.name}` : kind === 'claim' ? 'Put in claim' : 'Save'}</button>
        <button type="button" className="button small" onClick={onCancel}>Cancel</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
