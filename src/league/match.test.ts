import { describe, expect, it } from 'vitest';
import { matchLines, normalize } from './match';

const players = [
  { id: '1', name: "Ja'Marr Chase", active: true },
  { id: '2', name: 'Kenneth Walker III', active: true },
  { id: '3', name: 'A.J. Brown', active: true },
  { id: '4', name: 'Amon-Ra St. Brown', active: true },
  { id: '5', name: 'Mike Williams', active: true },
  { id: '6', name: 'Mike Williams', active: false },
  { id: '7', name: 'Josh Allen', active: true },
  { id: '8', name: 'Josh Allen', active: true },
  { id: '9', name: 'Kenneth Walker', active: false },
];

describe('roster paste matching', () => {
  it('normalizes punctuation, accents and suffixes', () => {
    expect(normalize("Ja'Marr Chase")).toBe('jamarr chase');
    expect(normalize('A.J. Brown')).toBe('aj brown');
    expect(normalize('Kenneth Walker III')).toBe('kenneth walker');
    expect(normalize('José Núñez Jr.')).toBe('jose nunez');
  });

  it('finds names inside lines with other text', () => {
    const [chase, brown, stBrown] = matchLines("Ja'Marr Chase CIN - WR\nA.J. Brown PHI WR 12.4\nAmon-Ra St. Brown (DET)", players);
    expect([chase, brown, stBrown].map(m => m.kind === 'match' && m.player.id)).toEqual(['1', '3', '4']);
  });

  it('prefers the only active player with a name, and asks when it can’t tell', () => {
    const [walker, williams, allen] = matchLines('Kenneth Walker III\nMike Williams\nJosh Allen', players);
    expect(walker.kind === 'match' && walker.player.id).toBe('2');
    expect(williams.kind === 'match' && williams.player.id).toBe('5');
    expect(allen.kind === 'choose' && allen.options.map(p => p.id)).toEqual(['7', '8']);
  });

  it('skips blank and number-only lines and reports unknown names', () => {
    const lines = matchLines('\n  \n12.5\nBench\nNobody Atall', players);
    expect(lines.map(l => [l.line, l.kind])).toEqual([['Bench', 'none'], ['Nobody Atall', 'none']]);
  });
});
