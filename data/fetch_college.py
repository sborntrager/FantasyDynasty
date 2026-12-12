"""Cache public ESPN college career stats and season game logs for recent NFL entrants."""
import csv
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

root = Path(sys.argv[1])
cache = root / 'espn'
cache.mkdir(exist_ok=True)
roster = {
    (p.get('full_name', '').casefold(), p.get('position'))
    for p in json.loads((root / 'sleeper.json').read_text()).values()
    if p.get('full_name') and p.get('active') and p.get('team')
    and p.get('position') in {'QB', 'RB', 'WR', 'TE'}
}
nfl_seasons = {}
for year in (2024, 2025, 2026):
    with (root / f'{year}.csv').open() as file:
        for row in csv.DictReader(file):
            if int(row['games'] or 0) > 0:
                nfl_seasons[row['player_id']] = nfl_seasons.get(row['player_id'], 0) + 1
with (root / 'players.csv').open() as file:
    candidates = {
        p['espn_id']: (3 - nfl_seasons.get(p['gsis_id'], 0), int(p['rookie_season']))
        for p in csv.DictReader(file)
        if (p['display_name'].casefold(), p['position']) in roster
        and p['rookie_season'] in {'2024', '2025', '2026'} and p['espn_id'].isdigit()
        and nfl_seasons.get(p['gsis_id'], 0) < 3
    }
print(f'{len(candidates)} players eligible for college seasons', flush=True)


def fetch(identity, endpoint, year=None):
    path = cache / (f'{identity}-{year}.json' if year else f'{identity}.json')
    if path.exists():
        return json.loads(path.read_text())
    url = f'https://site.api.espn.com/apis/common/v3/sports/football/college-football/athletes/{identity}/{endpoint}'
    if year:
        url += f'?season={year}'
    response = subprocess.run(['curl', '-fsSL', '--retry', '1', '--max-time', '14', url], capture_output=True)
    if response.returncode:
        return {}
    value = json.loads(response.stdout)
    temp = path.with_suffix(f'.{os.getpid()}.tmp')
    temp.write_bytes(response.stdout)
    temp.replace(path)
    return value


def download(identity):
    limit, before = candidates[identity]
    data = fetch(identity, 'stats')
    years = sorted({
        row['season']['year'] for cat in data.get('categories', [])
        if cat['name'] in {'passing', 'rushing', 'receiving'}
        for row in cat.get('statistics', []) if 2022 <= row['season']['year'] < before
    }, reverse=True)
    received = 0
    for year in years:
        log = fetch(identity, 'gamelog', year)
        if log.get('events'):
            received += 1
        if received == limit:
            break
    return received


with ThreadPoolExecutor(max_workers=24) as pool:
    results = list(pool.map(download, candidates))
print(f'Retrieved {sum(results)} college seasons across {sum(bool(n) for n in results)} players', flush=True)
