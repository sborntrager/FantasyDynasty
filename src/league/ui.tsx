import { useState } from 'react';
import { Link } from 'react-router';
import { errorText } from '../auth';
import type { Player } from './data';

/** Runs an action with a busy flag and an error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

/** A player's name, linked to their research page when they have a rating, with any injury status. */
export function PlayerName({ player, rated }: { player: Player; rated: boolean }) {
  return (
    <>
      {rated ? <Link className="strong" to={`/research/nfl/${player.id}`}>{player.name}</Link> : <span className="strong">{player.name}</span>}
      {player.injury_status && <small className="injury">{player.injury_status}</small>}
    </>
  );
}

export function Loading() {
  return <main className="shell"><p>Loading…</p></main>;
}

export function LoadError({ error }: { error: string }) {
  return <main className="shell"><p className="error" role="alert">{error}</p></main>;
}
