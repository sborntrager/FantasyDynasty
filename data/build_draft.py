"""Build the college draft board from ESPN's season-specific team rosters."""
import json
import re
import subprocess
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

cache = Path(sys.argv[1])
as_of = sys.argv[2]  # YYYY-MM-DD the rosters were pulled
season = 2026
core = f'https://sports.core.api.espn.com/v2/sports/football/leagues/college-football/seasons/{season}/types/2'
site = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football'
cache.mkdir(exist_ok=True)


def fetch(name, url):
    path = cache / f'{name}.json'
    if path.exists():
        return json.loads(path.read_text())
    res = subprocess.run(['curl', '-fsSL', '--max-time', '15', '--retry', '1', url], capture_output=True)
    if res.returncode:
        return {}
    data = json.loads(res.stdout)
    path.write_bytes(res.stdout)
    return data


def roster(entry):
    identity, subdivision = entry
    data = fetch(f'roster-{identity}', f'{site}/teams/{identity}/roster?season={season}&limit=500')
    if data.get('season', {}).get('year') != season or not data.get('athletes'):
        return identity, subdivision, '', [], False
    team = data.get('team', {})
    school = team.get('location') or team.get('displayName') or identity
    players = []
    for slot in data['athletes']:
        for p in slot['items']:
            pos = p.get('position') or {}
            code = pos.get('abbreviation', '—')
            if slot['position'] != 'offense' and (pos.get('parent') or {}).get('abbreviation') != 'OFF' and code not in {'QB','RB','FB','HB','WR','TE','OL','OT','OG','C','G','T','IOL'}:
                continue
            experience = p.get('experience') or {}
            standing = experience.get('abbreviation', '')
            years = experience.get('years')
            year = season + max(1, 4-years) if isinstance(years, int) and years > 0 else None
            identity = p.get('id')
            name = p.get('fullName')
            if identity and name:
                players.append([identity,name,school,subdivision,code,standing,year,p.get('displayHeight',''),p.get('displayWeight','')])
    return str(team.get('id') or entry[0]), subdivision, school, players, True


teams = {}
for subdivision, group in [('FCS',81),('FBS',80)]:
    data = fetch(f'group-{group}', f'{core}/groups/{group}/teams?limit=400')
    assert data['count'] == len(data['items'])
    for item in data['items']:
        identity = re.search(r'/teams/(\d+)', item['$ref']).group(1)
        teams[identity] = subdivision
print(f'{len(teams)} schools in ESPN’s season groups', flush=True)
with ThreadPoolExecutor(max_workers=24) as pool:
    results = list(pool.map(roster, teams.items()))

players = {}
covered = Counter()
missing = []
# ESPN includes postseason all-star squads and matchup placeholders in its
# subdivision groups. These are not additional school rosters.
non_schools = {'112350','112351','3144','3145','3146','3147','3193','3194','3197','3198','125290','125291'}
for identity, subdivision, school, rows, ok in results:
    if identity in non_schools:
        continue
    if not ok or not rows:
        missing.append([identity,subdivision,school])
        continue
    covered[subdivision] += 1
    for row in rows:
        # Same player may appear on two published rosters after a transfer.
        existing = players.get(row[0])
        if existing and school not in existing[2].split(' / '):
            existing[2] += f' / {school}'
            if subdivision not in existing[3].split(' / '):
                existing[3] += f' / {subdivision}'
            if existing[6] != row[6]:
                existing[5], existing[6] = '', None
        elif not existing:
            players[row[0]] = row

rows = sorted(players.values(), key=lambda row: (row[1].casefold(), row[2]))
assert len(rows) > 5000 and all(any(row[6] == y for row in rows) for y in (2027,2028,2029))
metadata = dict(season=season, asOf=as_of, schools=dict(covered), unavailable=missing)
out = Path(__file__).resolve().parents[1] / 'public' / 'data' / 'draft.json'
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(dict(rows=rows, **metadata), separators=(',', ':')))
print(f'{len(rows)} unique players | {dict(covered)} | {len(missing)} unavailable | {Counter(r[6] for r in rows)}')
