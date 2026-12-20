import { useState } from 'react';
import { Link } from 'react-router';
import {
  loadPicks, loadPlayers, loadTeams, loadTransactions, pickFullLabel, useLoad, when,
  type Pick, type Player, type Team, type Transaction,
} from './data';
import { LoadError, Loading } from './ui';

export type Names = { team: (id: number | null | undefined) => string; player: (id: string) => string; pick: (id: number) => string };

export function nameLookup(teams: Team[], players: Player[], picks: Pick[]): Names {
  const teamNames = new Map(teams.map(t => [t.id, t.name]));
  const playerNames = new Map(players.map(p => [p.id, p.name]));
  const team = (id: number | null | undefined) => (id ? teamNames.get(id) ?? 'A former team' : 'Free agency');
  const pickById = new Map(picks.map(p => [p.id, p]));
  return {
    team,
    player: id => playerNames.get(id) ?? 'Unknown player',
    pick: id => (pickById.has(id) ? pickFullLabel(pickById.get(id)!, team) : 'A draft pick'),
  };
}

const join = (items: string[]) => (items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** One transaction in plain words. */
export function describeTransaction(x: Transaction, n: Names) {
  const asset = (m: Transaction['moves'][number]) => (m.player ? n.player(m.player) : n.pick(m.pick!));
  const added = join(x.moves.filter(m => m.to).map(m => (m.player ? n.player(m.player) : asset(m))));
  const dropped = join(x.moves.filter(m => !m.to).map(asset));
  const team = n.team(x.team_id);
  switch (x.kind) {
    case 'add':
      return `${team} added ${added}${dropped ? ` and dropped ${dropped}` : ''}`;
    case 'claim':
      return `${team} claimed ${added} off waivers${x.bid !== null ? ` for $${x.bid}` : ''}${dropped ? ` and dropped ${dropped}` : ''}`;
    case 'drop':
      return `${team} dropped ${dropped}`;
    case 'draft':
      return `${team} drafted ${added}${x.moves[0]?.pick ? ` with ${n.pick(x.moves[0].pick)}` : ''}`;
    case 'trade': {
      const teams = [...new Set(x.moves.map(m => m.to!))];
      return `Trade: ${teams.map(t => `${n.team(t)} gets ${join(x.moves.filter(m => m.to === t).map(asset))}`).join('; ')}`;
    }
  }
}

export function TransactionList({ transactions, names: n }: { transactions: Transaction[]; names: Names }) {
  if (!transactions.length) return <p className="sectionnote">Nothing yet.</p>;
  return (
    <ul className="activity">
      {transactions.map(x => (
        <li key={x.id}><span>{describeTransaction(x, n)}</span><small>{when(x.created_at)}</small></li>
      ))}
    </ul>
  );
}

const KINDS = [['all', 'All moves'], ['add', 'Free agent adds'], ['claim', 'Waiver claims'], ['drop', 'Drops'], ['trade', 'Trades'], ['draft', 'Draft picks']] as const;

export function Transactions() {
  const { data, error } = useLoad(() => Promise.all([loadTransactions(500), loadTeams(), loadPlayers(), loadPicks()]), []);
  const [team, setTeam] = useState(0);
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>('all');
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [transactions, teams, players, picks] = data;
  const shown = transactions.filter(x => (kind === 'all' || x.kind === kind)
    && (!team || x.team_id === team || x.moves.some(m => m.from === team || m.to === team)));

  return (
    <main className="shell narrow">
      <title>Transactions</title>
      <div className="heading"><h1>Transactions</h1><small><Link to="/league">League</Link></small></div>
      <div className="draft-filters two">
        <label>Team
          <select value={team} onChange={e => setTeam(Number(e.target.value))}>
            <option value={0}>All teams</option>
            {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label>Type
          <select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>{KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
        </label>
      </div>
      <TransactionList transactions={shown} names={nameLookup(teams, players, picks)} />
      {transactions.length === 500 && <p className="sectionnote">Showing the latest 500 moves.</p>}
    </main>
  );
}
