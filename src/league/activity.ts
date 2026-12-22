import { ROLE_NAMES, type LeagueRole } from '../supabase';
import { STATUS_NAMES, type RosterStatus } from './data';
import { RULE_VALUES, SETTING_LABELS } from './rules';

export type Entry = { id: number; action: string; details: Record<string, unknown>; actor: string | null; created_at: string };

const role = (r: unknown) => ROLE_NAMES[r as LeagueRole]?.toLowerCase() ?? String(r);
const status = (s: unknown) => (s && s !== 'active' ? ` (${STATUS_NAMES[s as RosterStatus]})` : '');
const list = (names: string[]) => (names.length <= 4 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`);
// Dates (the trade deadline) read as “Nov 18”.
const day = (v: string) => new Date(`${v}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
// Times (the Sunday Battle draft, Central) read as “11:00 AM CT”.
const clockTime = (v: string) => new Date(`2000-01-01T${v}:00`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) + ' CT';
const value = (v: unknown) => (v === null ? 'none' : typeof v === 'boolean' ? (v ? 'on' : 'off') : typeof v !== 'string' ? String(v)
  : RULE_VALUES[v] ?? (/^\d{4}-\d{2}-\d{2}$/.test(v) ? day(v) : /^\d{2}:\d{2}$/.test(v) ? clockTime(v) : `“${v}”`));
const between = (teams: unknown) => (teams as string[]).join(' and ');

/** One line of league activity, in plain words. `who` is the name of the person who did it. */
export function describe(entry: Entry, who: string): string {
  const d = entry.details as Record<string, never>;
  switch (entry.action) {
    case 'joined':
      return `${d.email} joined${d.role ? ` as ${role(d.role)}` : ''}`;
    case 'invited':
      return `${who} added ${d.email}${d.role ? ` as ${role(d.role)}` : ''}${d.site_admin ? ' (site admin)' : ''}`;
    case 'invite removed':
      return `${who} took ${d.email} off the list`;
    case 'settings changed':
      return `${who} changed ${Object.entries(d as Record<string, [unknown, unknown]>)
        .map(([key, [from, to]]) => `${SETTING_LABELS[key] ?? key} from ${value(from)} to ${value(to)}`).join('; ')}`;
    case 'team renamed':
      return `${who} renamed ${d.from} to ${d.to}`;
    case 'manager assigned':
      return d.manager ? `${who} made ${d.manager} the manager of ${d.team}` : `${who} left ${d.team} without a manager`;
    case 'role changed':
      return `${who} made ${d.member} ${role(d.to)}`;
    case 'member removed':
      return `${who} removed ${d.member} from the league`;
    case 'players added':
      return `${who} added ${list(d.players as string[])} to ${d.team}${status(d.status)}`;
    case 'player moved':
      return d.from === d.to
        ? `${who} moved ${d.player} to ${STATUS_NAMES[d.to_status as RosterStatus]} on ${d.to}`
        : `${who} moved ${d.player} from ${d.from} to ${d.to}${status(d.to_status)}`;
    case 'players dropped':
      return `${who} dropped ${list((d.players as { player: string; team: string }[]).map(p => `${p.player} (${p.team})`))}`;
    case 'trade approved':
      return `${who} approved the trade between ${between(d.teams)}`;
    case 'trade vetoed':
      return `${who} vetoed the trade between ${between(d.teams)}: ${d.reason}`;
    case 'waiver order set':
      return `${who} set the waiver order: ${list(d.teams as string[])}`;
    case 'faab set':
      return `${who} set ${d.team}’s FAAB from $${d.from} to $${d.to}`;
    case 'schedule made':
      return `${who} made the ${d.season} schedule (${d.weeks} ${d.weeks === 1 ? 'week' : 'weeks'})`;
    case 'draft set up':
      return `${who} set up the ${d.season} draft: ${list(d.order as string[])} pick first${d.snake ? ', snake order' : ''}`;
    case 'draft started':
      return `${who} started the ${d.season} draft`;
    case 'draft paused':
      return `${who} paused the ${d.season} draft`;
    case 'draft resumed':
      return `${who} resumed the ${d.season} draft`;
    case 'draft completed':
      return `The ${d.season} draft is complete`;
    case 'draft pick undone':
      return `${who} undid the ${d.pick} pick (${d.player})`;
    case 'draft rankings loaded':
      return `${who} loaded rankings for the ${d.season} draft (${d.players} players)`;
    case 'season started':
      return `${who} started the ${d.season} season${d.champion ? ` (${d.champion} won ${Number(d.season) - 1})` : ''}`
        + (d.ir_cleared ? `; ${d.ir_cleared} ${d.ir_cleared === 1 ? 'player' : 'players'} came off IR` : '')
        + (d.draft_order ? `; ${(d.draft_order as string[])[0]} picks first in the ${d.season} draft` : '');
    case 'pick moved':
      return `${who} moved the ${d.pick} pick from ${d.from} to ${d.to}`;
    case 'battle won': {
      const teams = d.teams as string[];
      return `${teams.join(' and ')} ${teams.length > 1 ? 'tied for the win' : 'won'} in the week ${d.week} Sunday Battle with ${Number(d.points).toFixed(2)} points`;
    }
    default:
      return `${who}: ${entry.action}`;
  }
}
