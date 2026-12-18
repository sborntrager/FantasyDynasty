import { ROLE_NAMES, type LeagueRole } from '../supabase';
import { STATUS_NAMES, type RosterStatus } from './data';
import { SETTING_LABELS } from './rules';

export type Entry = { id: number; action: string; details: Record<string, unknown>; actor: string | null; created_at: string };

const role = (r: unknown) => ROLE_NAMES[r as LeagueRole]?.toLowerCase() ?? String(r);
const status = (s: unknown) => (s && s !== 'active' ? ` (${STATUS_NAMES[s as RosterStatus]})` : '');
const list = (names: string[]) => (names.length <= 4 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`);
const value = (v: unknown) => (typeof v === 'string' ? `“${v}”` : String(v));

/** One line of league activity, in plain words. `who` is the name of the person who did it. */
export function describe(entry: Entry, who: string): string {
  const d = entry.details as Record<string, never>;
  switch (entry.action) {
    case 'joined':
      return `${d.email} joined${d.role ? ` as ${role(d.role)}` : ''}`;
    case 'invited':
      return `${who} invited ${d.email}${d.role ? ` as ${role(d.role)}` : ''}${d.site_admin ? ' (site admin)' : ''}`;
    case 'invite removed':
      return `${who} withdrew the invite for ${d.email}`;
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
    default:
      return `${who}: ${entry.action}`;
  }
}
