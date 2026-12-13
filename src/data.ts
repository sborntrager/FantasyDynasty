// Types and loaders for the JSON files the Python scripts write to public/data.

export type Position = 'QB' | 'RB' | 'WR' | 'TE';

/** year, level, games, pass yds, pass TD, INT, rush yds, rush TD, receptions, rec yds, rec TD, team/school */
export type SeasonRow = [
  number, 'NFL' | 'College', number, number, number, number,
  number, number, number, number, number, string,
];

export interface NflPlayer {
  id: string;           // Sleeper ID (the site's player key)
  gsis: string;         // nflverse ID
  espn: string | null;
  yahoo: string | null; // used to match Yahoo rosters on import
  n: string;            // name
  p: Position;
  t: string;            // NFL team
  age: number;          // age at end of the model season
  s: SeasonRow[];       // up to three latest seasons, oldest first
  f: [number, number, number, number]; // role, offense, competition, stability (0-100)
  note: string;
  college: string | null;
}

export interface PlayerSnapshot {
  asOf: string;
  latestGame: string;
  players: NflPlayer[];
}

/** id, name, school, subdivision, position, class, eligible year, height, weight */
export type DraftRow = [string, string, string, string, string, string, number | null, string, string];

export interface DraftData {
  season: number;
  asOf: string;
  rows: DraftRow[];
  schools: Record<string, number>;
  unavailable: unknown[];
}

export interface ProspectSeason {
  games: number;
  pass: [number, number, number, number, number];
  rush: [number, number, number];
  rec: [number, number, number];
  share: number;
  confidence: number;
  components: number[];
  grade: number;
}

export interface ProspectRecord {
  production: number;
  seasons: Record<string, ProspectSeason>;
  provisional: boolean;
}

export interface ProspectData {
  asOf: string;
  years: number[];
  players: Record<string, ProspectRecord>;
  draft: Record<string, number>;
  metrics: Record<string, [string, number][]>;
  boxSource: string;
  draftSource: string;
  draftDate: string | null;
}

const cache = new Map<string, Promise<unknown>>();

/** Fetches public/data/<name>.json once per page load. Use with React's use(). */
export function loadJson<T>(name: 'players' | 'draft' | 'prospects'): Promise<T> {
  let request = cache.get(name);
  if (!request) {
    request = fetch(`${import.meta.env.BASE_URL}data/${name}.json`).then(response => {
      if (!response.ok) throw new Error(`Could not load ${name} data (${response.status})`);
      return response.json();
    });
    request.catch(() => cache.delete(name));
    cache.set(name, request);
  }
  return request as Promise<T>;
}

/** "2026-12-09" -> "Dec 9, 2026" (or "December 9, 2026" with long) */
export function formatDate(iso: string, long = false): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', {
    month: long ? 'long' : 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}
