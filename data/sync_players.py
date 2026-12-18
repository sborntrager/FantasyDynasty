"""Copy NFL offensive players from Sleeper into the league database. Runs daily from GitHub Actions.

Usage: SUPABASE_SECRET_KEY=... python3 data/sync_players.py
       python3 data/sync_players.py --dry-run     (fetch and check only)

The project URL comes from SUPABASE_URL, or from the site's .env file.
"""
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

SLEEPER = 'https://api.sleeper.app/v1/players/nfl'
POSITIONS = {'QB', 'RB', 'WR', 'TE'}
CHUNK = 1000
AGENT = 'dynasty-league-sync/1.0'


def text(value):
    value = str(value).strip() if value is not None else ''
    return value or None


def rows(players):
    for player_id, p in players.items():
        name = text(p.get('full_name')) or text(' '.join(filter(None, [p.get('first_name'), p.get('last_name')])))
        if p.get('position') not in POSITIONS or not name:
            continue
        birth = text(p.get('birth_date'))
        yield {
            'id': player_id,
            'gsis_id': text(p.get('gsis_id')),
            'espn_id': text(p.get('espn_id')),
            'yahoo_id': text(p.get('yahoo_id')),
            'name': name,
            'position': p['position'],
            'nfl_team': text(p.get('team')),
            'status': text(p.get('status')),
            'injury_status': text(p.get('injury_status')),
            'birth_date': birth if birth and re.fullmatch(r'\d{4}-\d{2}-\d{2}', birth) else None,
            'years_exp': p.get('years_exp') if isinstance(p.get('years_exp'), int) else None,
            'college': text(p.get('college')),
            'active': bool(p.get('active')),
        }


def project_url():
    if os.environ.get('SUPABASE_URL'):
        return os.environ['SUPABASE_URL'].rstrip('/')
    env = Path(__file__).resolve().parent.parent / '.env'
    match = re.search(r'^VITE_SUPABASE_URL=(\S+)', env.read_text(), re.M)
    return match.group(1).rstrip('/')


def main():
    dry_run = '--dry-run' in sys.argv
    request = urllib.request.Request(SLEEPER, headers={'User-Agent': AGENT})
    with urllib.request.urlopen(request, timeout=120) as response:
        players = list(rows(json.load(response)))
    print(f'{len(players)} offensive players from Sleeper')
    if dry_run:
        return

    key = os.environ['SUPABASE_SECRET_KEY']

    def call(function, payload):
        request = urllib.request.Request(f'{project_url()}/rest/v1/rpc/{function}', data=json.dumps(payload).encode(),
                                         method='POST', headers={'apikey': key, 'Content-Type': 'application/json', 'User-Agent': AGENT})
        with urllib.request.urlopen(request, timeout=120) as response:
            body = response.read()
        return json.loads(body) if body else None

    changed = sum(call('sync_players', {'rows': players[start:start + CHUNK]}) for start in range(0, len(players), CHUNK))
    call('record_job_run', {'job': 'player sync', 'detail': {'players': len(players), 'changed': changed}})
    print(f'{changed} players added or changed')


if __name__ == '__main__':
    main()
