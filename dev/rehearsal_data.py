"""Saves the real 2026 NFL data for the season rehearsal (dev/rehearsal.test.ts), in the exact rows the
production jobs send: players from data/sync_players.py, games and nflverse lines from data/sync_season.py,
and ESPN box scores for every finished game (what the live job sends during games).

Usage: python3 dev/rehearsal_data.py     (writes dev/rehearsal-data/2026.json, about a minute)
"""
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'data'))
import sync_players  # noqa: E402
import sync_season  # noqa: E402

SEASON = 2026
OUT = Path(__file__).resolve().parent / 'rehearsal-data' / f'{SEASON}.json'


def main():
    players = list(sync_players.rows(json.loads(sync_players.fetch(sync_players.SLEEPER)), sync_players.id_map()))
    games = [sync_season.game(e, SEASON, week) for week in sync_season.WEEKS
             for e in sync_season.espn('scoreboard', dates=SEASON, seasontype=sync_season.REGULAR_SEASON, week=week)['events']]
    nflverse = sync_season.nflverse(SEASON)
    finished = [g for g in games if g['status'] == 'final']
    with ThreadPoolExecutor(8) as pool:
        boxes = list(pool.map(lambda g: sync_season.box_score(g['id'], SEASON, g['week']), finished))
    espn = {g['id']: lines for g, lines in zip(finished, boxes)}
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps({'players': players, 'games': games, 'nflverse': nflverse, 'espn': espn}))
    print(f'{len(players)} players, {len(games)} games ({len(finished)} final), {len(nflverse)} nflverse lines, '
          f'{sum(map(len, boxes))} ESPN lines -> {OUT}')


if __name__ == '__main__':
    main()
