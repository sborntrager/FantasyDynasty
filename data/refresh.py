"""Rebuild every data file in public/data from fresh public sources.

Run from the repo root: python3 data/refresh.py [CACHE] [YYYY-MM-DD]
CACHE defaults to cache/<date>, so each day's pull starts fresh.
The date defaults to today and is shown on the site as "as of".
"""
import subprocess
import sys
from datetime import date
from pathlib import Path

here = Path(__file__).resolve().parent
as_of = sys.argv[2] if len(sys.argv) > 2 else date.today().isoformat()
cache = Path(sys.argv[1]) if len(sys.argv) > 1 else here.parent / 'cache' / as_of

steps = [
    ('fetch_sources.py', cache),
    ('fetch_college.py', cache),
    ('build_players.py', cache, as_of),
    ('build_draft.py', cache / 'rosters', as_of),
    ('build_prospects.py', cache, as_of),
]
for script, *args in steps:
    print(f'== {script}', flush=True)
    subprocess.run([sys.executable, '-I', str(here / script), *map(str, args)], check=True)
