// The few Node APIs the season rehearsal uses (it runs under Vitest in Node; the site itself never does).
declare module 'node:fs' {
  export function existsSync(path: URL | string): boolean;
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
  export function writeFileSync(path: URL | string, data: string | Uint8Array): void;
}
