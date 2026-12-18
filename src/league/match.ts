// Matches pasted roster lines ("Ja'Marr Chase CIN - WR") to players.

export type Named = { id: string; name: string; active: boolean };
export type LineMatch<P extends Named> =
  | { line: string; kind: 'match'; player: P }
  | { line: string; kind: 'choose'; options: P[] }
  | { line: string; kind: 'none' };

/** Lowercase letters and digits only, without accents, punctuation or suffixes like Jr. and III. */
export const normalize = (name: string) => name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[.'’`]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Finds the player named in each line. Lines can carry other text (team, position, stats); the longest
 * player name found as whole words wins. Same-name players resolve to the only active one, or ask.
 */
export function matchLines<P extends Named>(text: string, players: P[]): LineMatch<P>[] {
  const byName = new Map<string, P[]>();
  for (const p of players) {
    const key = normalize(p.name);
    if (key) byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);

  return text.split('\n').map(line => line.trim()).filter(line => /[a-z]{2}/i.test(line)).map(line => {
    const padded = ` ${normalize(line)} `;
    const name = names.find(n => padded.includes(` ${n} `));
    if (!name) return { line, kind: 'none' };
    const found = byName.get(name)!;
    const active = found.filter(p => p.active);
    if (found.length === 1 || active.length === 1) return { line, kind: 'match', player: found.length === 1 ? found[0] : active[0] };
    return { line, kind: 'choose', options: [...found].sort((a, b) => Number(b.active) - Number(a.active)) };
  });
}
