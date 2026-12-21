"""Keep the NFL schedule and player stats current in the league database. Runs from GitHub Actions.

Usage: SUPABASE_SECRET_KEY=... python3 data/sync_season.py daily   the season's schedule, plus nflverse final stats
                                                                  (which carry the week's stat corrections)
       SUPABASE_SECRET_KEY=... python3 data/sync_season.py live    this week's games, plus ESPN box scores for games
                                                                  in progress or just finished
Add --dry-run to fetch and check without writing. Live ESPN lines lack 2-point conversions; the daily nflverse
lines fill them in and replace the live ones.
"""
import csv
import io
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from sync_players import AGENT, project_url

ESPN = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl'
NFLVERSE = 'https://github.com/nflverse/nflverse-data/releases/download/stats_player/stats_player_week_{}.csv'
TEAM_CODES = {'WSH': 'WAS'}  # ESPN codes that differ from Sleeper's (players.nfl_team)
POSITIONS = {'QB', 'RB', 'WR', 'TE', 'FB'}
REGULAR_SEASON = 2
WEEKS = range(1, 19)
CHUNK = 1000

# (box score category, key) -> scoring stat
BOX_FIELDS = {
    ('passing', 'passingYards'): 'pass_yd', ('passing', 'passingTouchdowns'): 'pass_td', ('passing', 'interceptions'): 'pass_int',
    ('rushing', 'rushingYards'): 'rush_yd', ('rushing', 'rushingTouchdowns'): 'rush_td',
    ('receiving', 'receptions'): 'rec', ('receiving', 'receivingYards'): 'rec_yd', ('receiving', 'receivingTouchdowns'): 'rec_td',
    ('fumbles', 'fumblesLost'): 'fum_lost',
    ('kickReturns', 'kickReturnTouchdowns'): 'ret_td', ('puntReturns', 'puntReturnTouchdowns'): 'ret_td',
}
# scoring stat -> nflverse columns added together
NFLVERSE_FIELDS = {
    'pass_yd': ['passing_yards'], 'pass_td': ['passing_tds'], 'pass_int': ['passing_interceptions'], 'pass_2pt': ['passing_2pt_conversions'],
    'rush_yd': ['rushing_yards'], 'rush_td': ['rushing_tds'], 'rush_2pt': ['rushing_2pt_conversions'],
    'rec': ['receptions'], 'rec_yd': ['receiving_yards'], 'rec_td': ['receiving_tds'], 'rec_2pt': ['receiving_2pt_conversions'],
    'ret_td': ['special_teams_tds'], 'fum_lost': ['rushing_fumbles_lost', 'receiving_fumbles_lost', 'sack_fumbles_lost'],
}


def fetch(url):
    request = urllib.request.Request(url, headers={'User-Agent': AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def espn(path, **params):
    return json.loads(fetch(f'{ESPN}/{path}?{urllib.parse.urlencode(params)}'))


def number(value):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def game(event, season, week):
    competitors = {c['homeAway']: c for c in event['competitions'][0]['competitors']}
    state = event['status']['type']
    status = 'final' if state.get('completed') else 'in_progress' if state.get('state') == 'in' else 'scheduled'
    code = lambda side: TEAM_CODES.get(competitors[side]['team']['abbreviation'], competitors[side]['team']['abbreviation'])
    score = lambda side: number(competitors[side].get('score')) if status != 'scheduled' else None
    return {'id': event['id'], 'season': season, 'week': week, 'home': code('home'), 'away': code('away'), 'kickoff': event['date'],
            'status': status, 'home_score': score('home'), 'away_score': score('away'), 'detail': state.get('shortDetail')}


def box_score(event_id, season, week):
    lines = {}
    for team in espn('summary', event=event_id).get('boxscore', {}).get('players', []):
        for category in team['statistics']:
            for athlete in category['athletes']:
                for key, value in zip(category['keys'], athlete['stats']):
                    field = BOX_FIELDS.get((category['name'], key))
                    if field:
                        stats = lines.setdefault(athlete['athlete']['id'], {})
                        stats[field] = stats.get(field, 0) + number(value)
    return [{'season': season, 'week': week, 'espn_id': espn_id, 'stats': stats} for espn_id, stats in lines.items()]


def nflverse(season):
    try:
        text = fetch(NFLVERSE.format(season)).decode()
    except urllib.error.HTTPError as error:
        if error.code == 404:  # no stats yet for this season
            return []
        raise
    rows = []
    for row in csv.DictReader(io.StringIO(text)):
        if row['season_type'] != 'REG' or row['position'] not in POSITIONS:
            continue
        stats = {field: sum(number(row.get(column)) for column in columns) for field, columns in NFLVERSE_FIELDS.items()}
        rows.append({'season': int(row['season']), 'week': int(row['week']), 'gsis_id': row['player_id'],
                     'stats': {k: v for k, v in stats.items() if v}})
    return rows


def caller():
    key = os.environ['SUPABASE_SECRET_KEY']

    def call(function, payload):
        request = urllib.request.Request(f'{project_url()}/rest/v1/rpc/{function}', data=json.dumps(payload).encode(), method='POST',
                                         headers={'apikey': key, 'Content-Type': 'application/json', 'User-Agent': AGENT})
        with urllib.request.urlopen(request, timeout=120) as response:
            body = response.read()
        return json.loads(body) if body else None
    return call


def sync_stats(call, rows, source):
    return sum(call('sync_stats', {'rows': rows[i:i + CHUNK], 'src': source}) for i in range(0, len(rows), CHUNK))


def daily(dry_run):
    season = espn('scoreboard')['season']['year']
    games = [game(e, season, week) for week in WEEKS
             for e in espn('scoreboard', dates=season, seasontype=REGULAR_SEASON, week=week)['events']]
    lines = nflverse(season)
    print(f'{season}: {len(games)} games, {len(lines)} nflverse stat lines')
    if dry_run:
        return
    call = caller()
    changed_games = call('sync_games', {'rows': games})
    changed_lines = sync_stats(call, lines, 'nflverse')
    call('record_job_run', {'job': 'season sync', 'detail': {'season': season, 'games': len(games), 'stat lines': len(lines),
                                                            'changed': changed_games + changed_lines}})
    print(f'{changed_games} games and {changed_lines} stat lines added or changed')


def live(dry_run):
    board = espn('scoreboard')
    if board['season']['type'] != REGULAR_SEASON:
        print('Not the regular season.')
        return
    season, week = board['season']['year'], board['week']['number']
    games = [game(e, season, week) for e in board['events']]
    now = datetime.now(timezone.utc)
    started = [g for g in games if g['status'] == 'in_progress' or (
        g['status'] == 'final' and now - datetime.fromisoformat(g['kickoff'].replace('Z', '+00:00')) < timedelta(hours=8))]
    lines = [line for g in started for line in box_score(g['id'], season, week)]
    print(f'{season} week {week}: {len(games)} games, {len(started)} in progress or just finished, {len(lines)} stat lines')
    if dry_run:
        return
    call = caller()
    call('sync_games', {'rows': games})
    if lines:
        changed = sync_stats(call, lines, 'espn')
        call('record_job_run', {'job': 'live stats', 'detail': {'week': week, 'games': len(started), 'changed': changed}})


if __name__ == '__main__':
    mode = next((arg for arg in sys.argv[1:] if not arg.startswith('-')), '')
    if mode not in ('daily', 'live'):
        sys.exit(__doc__)
    (daily if mode == 'daily' else live)('--dry-run' in sys.argv)
