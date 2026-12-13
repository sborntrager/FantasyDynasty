"""Download the raw public files the build scripts read into a cache folder.

Run: python3 data/fetch_sources.py CACHE
Files already in CACHE are kept, so delete the folder for a fresh pull.
"""
import sys
import urllib.request
from pathlib import Path

SEASONS = (2024, 2025, 2026)
NFLVERSE = 'https://github.com/nflverse/nflverse-data/releases/download'
BOX = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/download/espn_cfb_player_box'

REQUIRED = {
    'sleeper.json': 'https://api.sleeper.app/v1/players/nfl',
    'players.csv': f'{NFLVERSE}/players/players.csv',
    'games.csv': f'{NFLVERSE}/schedules/games.csv',
    **{f'{year}.csv': f'{NFLVERSE}/stats_player/stats_player_reg_{year}.csv' for year in SEASONS},
    **{f'box-{year}.csv': f'{BOX}/player_box_{year}.csv' for year in SEASONS},
}
# Mock draft projections. The board still builds without them.
OPTIONAL = {
    'draft.html': 'https://www.thedraftroom.app/2027-nfl-draft-big-board',
}


def download(name, url, cache):
    path = cache / name
    if path.exists():
        return
    request = urllib.request.Request(url, headers={'User-Agent': 'dynasty-outlook-data/1.0'})
    with urllib.request.urlopen(request, timeout=120) as response:
        body = response.read()
    temp = path.with_suffix(path.suffix + '.tmp')
    temp.write_bytes(body)
    temp.replace(path)
    print(f'{name}: {len(body):,} bytes', flush=True)


cache = Path(sys.argv[1])
cache.mkdir(parents=True, exist_ok=True)
for name, url in REQUIRED.items():
    download(name, url, cache)
for name, url in OPTIONAL.items():
    try:
        download(name, url, cache)
    except OSError as error:
        print(f'{name}: skipped ({error})', flush=True)
