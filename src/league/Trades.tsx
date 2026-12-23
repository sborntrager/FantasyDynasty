import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useAuth } from '../auth';
import { supabase } from '../supabase';
import {
  byPositionAndRating, call, loadLeague, loadPicks, loadPlayers, loadRatings, loadSpots, loadTeams, loadTrades, rows, useLoad, when,
  type League, type Pick, type Player, type Trade, type TradeItem,
} from './data';
import { TradeAnalysis } from './TradeAnalysis';
import { TradeIdeas } from './TradeIdeas';
import { nameLookup, type Names } from './Transactions';
import { LoadError, Loading, PlayerName, useAction } from './ui';
import { loadAnalysis, type Analysis } from './value';

const loadVotes = () => rows<{ trade_id: number }[]>(supabase.from('trade_votes').select('trade_id'));

function reviewNote(league: League) {
  const { trade_review: review, review_days: days, veto_votes: votes, trade_deadline: deadline } = league.rules;
  const period = `${days} ${days === 1 ? 'day' : 'days'}`;
  const text = review === 'none' ? 'Accepted trades go through right away.'
    : review === 'commissioner' ? `Accepted trades go through after ${period} unless the commissioner vetoes them.`
      : `Accepted trades go through after ${period} unless ${votes} ${votes === 1 ? 'team votes' : 'teams vote'} to veto.`;
  return deadline ? `${text} Trade deadline: ${new Date(deadline + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.` : text;
}

function statusLine(trade: Trade, league: League) {
  switch (trade.status) {
    case 'offered': return `Offered ${when(trade.created_at)}`;
    case 'review': return `Accepted. Goes through ${when(trade.review_ends!)} unless vetoed${league.rules.trade_review === 'vote'
      ? ` · ${trade.veto_count} of ${league.rules.veto_votes} veto votes` : ''}.`;
    case 'completed': return `Completed ${when(trade.done_at!)}`;
    case 'rejected': return trade.reason === 'Countered' ? 'Countered' : 'Rejected';
    case 'canceled': return trade.reason ? `Canceled: ${trade.reason}` : 'Withdrawn';
    case 'vetoed': return `Vetoed: ${trade.reason}`;
    case 'failed': return `Didn’t go through: ${trade.reason}`;
  }
}

/** What each team gives in a trade, with dynasty ratings. */
function TradeCard({ trade, n, byId, ratings, league, analysis, picks, children }: {
  trade: Trade; n: Names; byId: Map<string, Player>; ratings: Map<string, number>; league: League; analysis: Analysis; picks: Pick[]; children?: ReactNode;
}) {
  const open = trade.status === 'offered' || trade.status === 'review';
  return (
    <article className="trade">
      <div className="trade-sides">
        {[trade.from_team, trade.to_team].map(team => (
          <div key={team}>
            <h3>{n.team(team)} gives</h3>
            <AssetList items={trade.items.filter(i => i.from_team === team)} n={n} byId={byId} ratings={ratings} />
          </div>
        ))}
      </div>
      {trade.note && <p className="trade-note">“{trade.note}”</p>}
      {open && (
        <details className="analyze">
          <summary>Analyze</summary>
          <TradeAnalysis teams={[trade.from_team, trade.to_team]} assets={trade.items} analysis={analysis} picks={picks} players={byId} n={n} />
        </details>
      )}
      <p className="sectionnote">{statusLine(trade, league)}</p>
      {children && <div className="actions">{children}</div>}
    </article>
  );
}

function AssetList({ items, n, byId, ratings }: { items: TradeItem[]; n: Names; byId: Map<string, Player>; ratings: Map<string, number> }) {
  const total = items.reduce((sum, i) => sum + (i.player_id ? ratings.get(i.player_id) ?? 0 : 0), 0);
  return (
    <ul className="assets">
      {items.map(i => {
        const p = i.player_id ? byId.get(i.player_id) : undefined;
        return (
          <li key={i.player_id ?? `pick${i.pick_id}`}>
            {i.player_id ? (
              <><span className="pos" data-pos={p?.position}>{p?.position}</span> {p ? <PlayerName player={p} rated={ratings.has(p.id)} /> : 'Unknown player'}
                <small>{ratings.get(i.player_id) ?? ''}</small></>
            ) : <><span className="pos">PICK</span> {n.pick(i.pick_id!)}</>}
          </li>
        );
      })}
      {total > 0 && <li className="total"><small>Rating total {total}</small></li>}
    </ul>
  );
}

export function Trades() {
  const { access, canManage } = useAuth();
  const mine = access.teamId;
  const location = useLocation();
  const { data, error, reload } = useLoad(() => Promise.all([loadTrades(), loadTeams(), loadPlayers(), loadPicks(), loadRatings(), loadLeague(), loadVotes(), loadAnalysis()]), []);
  const [notice, setNotice] = useState<string>(location.state?.notice ?? '');
  const { busy, error: actionError, run } = useAction();

  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [trades, teams, players, picks, ratings, league, votes, analysis] = data;
  const n = nameLookup(teams, players, picks);
  const byId = new Map(players.map(p => [p.id, p]));
  const voted = new Set(votes.map(v => v.trade_id));
  const act = (fn: string, args: Record<string, unknown>, message: string) => run(async () => {
    await call(fn, args);
    setNotice(message);
    reload();
  });
  const card = (trade: Trade, actions?: ReactNode) => (
    <TradeCard key={trade.id} trade={trade} n={n} byId={byId} ratings={ratings} league={league} analysis={analysis} picks={picks}>{actions}</TradeCard>
  );
  const inTrade = (t: Trade) => mine === t.from_team || mine === t.to_team;

  const incoming = trades.filter(t => t.status === 'offered' && t.to_team === mine);
  const outgoing = trades.filter(t => t.status === 'offered' && t.from_team === mine);
  const review = trades.filter(t => t.status === 'review');
  const past = trades.filter(t => t.status !== 'offered' && t.status !== 'review')
    .sort((a, b) => (b.done_at ?? b.created_at).localeCompare(a.done_at ?? a.created_at)).slice(0, 20);

  return (
    <main className="shell">
      <title>Trades</title>
      <div className="heading"><h1>Trades</h1></div>
      <p className="sectionnote">{reviewNote(league)}</p>
      {mine ? <StartTrade teams={teams.filter(t => t.id !== mine)} /> : <p className="sectionnote">You need a team to make trades.</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {actionError && <p className="error" role="alert">{actionError}</p>}

      {mine && (
        <TradeSection title="Offers for you" empty="No offers waiting for you.">
          {incoming.map(t => card(t, <>
            <button type="button" className="button primary small" disabled={busy}
              onClick={() => confirm(`Accept this trade with ${n.team(t.from_team)}?`) && act('accept_trade', { trade: t.id },
                league.rules.trade_review === 'none' ? 'Trade completed.' : 'Trade accepted. It goes through after the review period.')}>Accept</button>
            <button type="button" className="button small" disabled={busy} onClick={() => act('reject_trade', { trade: t.id }, 'Offer rejected.')}>Reject</button>
            <Link className="button small" to={`/trades/new/${t.from_team}?counter=${t.id}`}>Counter</Link>
          </>))}
        </TradeSection>
      )}
      {mine && outgoing.length > 0 && (
        <TradeSection title="Your offers">
          {outgoing.map(t => card(t, (
            <button type="button" className="button small" disabled={busy} onClick={() => act('cancel_trade', { trade: t.id }, 'Offer withdrawn.')}>Withdraw</button>
          )))}
        </TradeSection>
      )}
      {review.length > 0 && (
        <TradeSection title="Under review">
          {review.map(t => card(t, <>
            {league.rules.trade_review === 'vote' && mine && !inTrade(t) && (voted.has(t.id) ? <small>You voted to veto.</small> : (
              <button type="button" className="button small" disabled={busy}
                onClick={() => confirm('Vote to veto this trade?') && act('vote_veto', { trade: t.id }, 'Veto vote counted.')}>Vote to veto</button>
            ))}
            {canManage && !inTrade(t) && <>
              <button type="button" className="button small" disabled={busy} onClick={() => act('approve_trade', { trade: t.id }, 'Trade approved.')}>Approve now</button>
              <button type="button" className="button small" disabled={busy} onClick={() => {
                const why = prompt('Veto this trade? Give a reason the league will see.');
                if (why !== null) act('veto_trade', { trade: t.id, why }, 'Trade vetoed.');
              }}>Veto</button>
            </>}
          </>))}
        </TradeSection>
      )}
      {mine && <TradeIdeas mine={mine} analysis={analysis} picks={picks} players={byId} n={n} />}
      <TradeSection title="Recent trades" empty="No trades yet.">{past.map(t => card(t))}</TradeSection>
    </main>
  );
}

function TradeSection({ title, empty, children }: { title: string; empty?: string; children: ReactNode[] }) {
  return (
    <section className="section" aria-label={title}>
      <h2 className="subhead">{title}</h2>
      {children.length ? <div className="trades">{children}</div> : <p className="sectionnote">{empty}</p>}
    </section>
  );
}

function StartTrade({ teams }: { teams: { id: number; name: string }[] }) {
  const navigate = useNavigate();
  return (
    <div className="draft-filters two start-trade">
      <label>Analyze or offer a trade with
        <select value="" onChange={e => e.target.value && navigate(`/trades/new/${e.target.value}`)}>
          <option value="">Choose a team</option>
          {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
    </div>
  );
}

// Building an offer ----------------------------------------------------------------------------

export function TradeBuilder() {
  const { teamId } = useParams();
  const [params] = useSearchParams();
  const counter = Number(params.get('counter')) || null;
  // Trade ideas open here with their players and picks already chosen: ?items=p:<player>,k:<pick>.
  const preset = (params.get('items') ?? '').split(',').filter(k => /^(p|k):\w+$/.test(k));
  const { access } = useAuth();
  const { data, error } = useLoad(() => Promise.all([loadTeams(), loadSpots(), loadPlayers(), loadRatings(), loadPicks(), counter ? loadTrades() : Promise.resolve([]), loadAnalysis()]),
    [teamId, counter]);
  if (error) return <LoadError error={error} />;
  if (!data) return <Loading />;
  const [teams, spots, players, ratings, picks, trades, analysis] = data;
  const them = teams.find(t => t.id === Number(teamId));
  const mine = teams.find(t => t.id === access.teamId);
  if (!mine) return <main className="shell narrow"><h1>Propose a trade</h1><p className="sectionnote">You need a team to make trades.</p></main>;
  if (!them || them.id === mine.id) return <main className="shell narrow"><h1>Propose a trade</h1><p className="sectionnote"><Link to="/trades">Choose a team to trade with</Link></p></main>;
  const original = trades.find(t => t.id === counter && t.status === 'offered' && t.to_team === mine.id && t.from_team === them.id);
  return <OfferForm key={`${them.id}-${original?.id}-${preset.join()}`} mine={mine.id} them={them.id} n={nameLookup(teams, players, picks)} spots={spots} players={players}
    ratings={ratings} picks={picks} original={original} preset={preset} analysis={analysis} />;
}

const key = (i: { player_id: string | null; pick_id: number | null }) => (i.player_id ? `p:${i.player_id}` : `k:${i.pick_id}`);

function OfferForm({ mine, them, n, spots, players, ratings, picks, original, preset, analysis }: {
  mine: number; them: number; n: Names; spots: { player_id: string; team_id: number }[]; players: Player[];
  ratings: Map<string, number>; picks: Pick[]; original?: Trade; preset: string[]; analysis: Analysis;
}) {
  const navigate = useNavigate();
  // A counteroffer starts from the offer it answers.
  const [chosen, setChosen] = useState(() => new Set(original?.items.map(key) ?? preset));
  const [message, setMessage] = useState('');
  const { busy, error, run } = useAction();
  const byId = new Map(players.map(p => [p.id, p]));
  const sort = byPositionAndRating(ratings);
  const side = (team: number) => ({
    players: spots.filter(s => s.team_id === team).flatMap(s => (byId.has(s.player_id) ? [byId.get(s.player_id)!] : [])).sort(sort),
    picks: picks.filter(p => p.team_id === team && !p.player_id),
  });
  const toggle = (k: string) => setChosen(prev => {
    const next = new Set(prev);
    if (!next.delete(k)) next.add(k);
    return next;
  });
  const pickedFrom = (team: number) => {
    const s = side(team);
    return { players: s.players.filter(p => chosen.has(`p:${p.id}`)).map(p => p.id), picks: s.picks.filter(p => chosen.has(`k:${p.id}`)).map(p => p.id) };
  };
  const give = pickedFrom(mine);
  const get = pickedFrom(them);
  const moving = (team: number, s: typeof give) => [
    ...s.players.map(id => ({ from_team: team, player_id: id, pick_id: null })),
    ...s.picks.map(id => ({ from_team: team, player_id: null, pick_id: id })),
  ];
  const assets = [...moving(mine, give), ...moving(them, get)];

  const send = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await call('propose_trade', { with_team: them, give_players: give.players, give_picks: give.picks, get_players: get.players, get_picks: get.picks,
        message: message.trim() || null, counter_to: original?.id ?? null });
      navigate('/trades', { state: { notice: `Offer sent to ${n.team(them)}.` } });
    });
  };

  const column = (team: number, title: string) => {
    const s = side(team);
    const total = s.players.filter(p => chosen.has(`p:${p.id}`)).reduce((sum, p) => sum + (ratings.get(p.id) ?? 0), 0);
    return (
      <fieldset className="offer-side">
        <legend><h2 className="subhead">{title}</h2></legend>
        <small className="muted">{total ? `Rating total ${total}` : 'Nothing chosen yet'}</small>
        <ul className="assets choose">
          {s.players.map(p => (
            <li key={p.id}><label>
              <input type="checkbox" checked={chosen.has(`p:${p.id}`)} onChange={() => toggle(`p:${p.id}`)} />
              <span className="pos" data-pos={p.position}>{p.position}</span> <span className="strong">{p.name}</span>
              {p.injury_status && <small className="injury">{p.injury_status}</small>}
              <small>{ratings.get(p.id) ?? ''}</small>
            </label></li>
          ))}
          {s.picks.map(p => (
            <li key={p.id}><label>
              <input type="checkbox" checked={chosen.has(`k:${p.id}`)} onChange={() => toggle(`k:${p.id}`)} />
              <span className="pos">PICK</span> {n.pick(p.id)}
            </label></li>
          ))}
          {!s.players.length && !s.picks.length && <li>Nothing to trade.</li>}
        </ul>
      </fieldset>
    );
  };

  return (
    <main className="shell">
      <title>{original ? 'Counteroffer' : 'Build a trade'}</title>
      <div className="heading"><h1>{original ? 'Counteroffer' : 'Build a trade'}</h1><small><Link to="/trades">Trades</Link></small></div>
      <p className="sectionnote">Check players and picks on both sides. The trade analyzer below updates as you go; nothing is sent until you press Send offer.</p>
      <form onSubmit={send}>
        <fieldset disabled={busy}>
          <div className="offer">
            {column(mine, 'You give')}
            {column(them, `${n.team(them)} gives`)}
          </div>
          {assets.length > 0 && <TradeAnalysis teams={[mine, them]} assets={assets} analysis={analysis} picks={picks} players={byId} n={n} />}
          <label className="form">Message (optional)<textarea rows={2} maxLength={300} value={message} onChange={e => setMessage(e.target.value)} /></label>
          {original && <p className="sectionnote">Sending this rejects their offer.</p>}
          <p className="send"><button className="button primary" disabled={!(give.players.length + give.picks.length) || !(get.players.length + get.picks.length)}>
            Send offer
          </button></p>
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </main>
  );
}
