"""Build the dated player snapshot from nflverse CSVs and Sleeper's player feed.

Run with the directory containing sleeper.json, players.csv (nflverse player
metadata), games.csv, and 2024.csv through 2026.csv (regular-season player stats).
"""
import csv
import json
import sys
from collections import defaultdict
from datetime import date
from pathlib import Path

source = Path(sys.argv[1])
as_of = date.fromisoformat(sys.argv[2])
season = 2026
positions = {'QB', 'RB', 'WR', 'TE'}
aliases = {'LA': 'LAR', 'JAC': 'JAX', 'WSH': 'WAS'}

columns = ('games','passing_yards','passing_tds','passing_interceptions',
           'rushing_yards','rushing_tds','receptions','receiving_yards','receiving_tds')


def read_csv(name):
    with (source / name).open() as file:
        yield from csv.DictReader(file)


college_keys = {
    'passing': ('passingYards', 'passingTouchdowns', 'interceptions'),
    'rushing': ('rushingYards', 'rushingTouchdowns'),
    'receiving': ('receptions', 'receivingYards', 'receivingTouchdowns'),
}


def college_history(espn_id, before):
    if not espn_id or not espn_id.isdigit():
        return []
    cache = source / 'espn'
    path = cache / f'{espn_id}.json'
    if not path.exists():
        return []
    career = json.loads(path.read_text())
    stats_by_year = defaultdict(dict)
    schools = defaultdict(set)
    for category in career.get('categories', []):
        keys = college_keys.get(category['name'])
        if not keys:
            continue
        for row in category.get('statistics', []):
            year = row['season']['year']
            if not 2022 <= year < before:
                continue
            stats = stats_by_year[year]
            school = career.get('teams', {}).get(row.get('teamSlug'), {}).get('shortDisplayName')
            if school:
                schools[year].add(school)
            fields = dict(zip(category['names'], row['stats']))
            for key in keys:
                raw = fields.get(key, '').replace(',', '')
                if raw.lstrip('-').isdigit():
                    stats[key] = stats.get(key, 0) + int(raw)

    rows = []
    for year, stats in sorted(stats_by_year.items()):
        log_path = cache / f'{espn_id}-{year}.json'
        if not log_path.exists():
            continue
        log = json.loads(log_path.read_text())
        # Count only unique games with a recorded ESPN game-log row.
        events = {
            e['eventId'] for split in log.get('seasonTypes', [])
            for category in split.get('categories', [])
            for e in category.get('events', []) if e.get('stats')
        }
        if events and stats:
            rows.append([year, 'College', len(events), *(stats.get(k, 0) for keys in college_keys.values() for k in keys),
                         ' / '.join(sorted(schools[year]))])
    return rows


def team(code):
    return aliases.get(code, code)


metadata = {r['gsis_id']: r for r in read_csv('players.csv') if r['gsis_id']}
by_name = defaultdict(list)
for identity, player in metadata.items():
    by_name[(player['display_name'].casefold(), player['position'])].append(identity)

stats = defaultdict(dict)
for year in range(season - 2, season + 1):
    for row in read_csv(f'{year}.csv'):
        if row['position'] in positions and int(row['games'] or 0) > 0:
            stats[row['player_id']][year] = row

roster = [
    p for p in json.loads((source / 'sleeper.json').read_text()).values()
    if p.get('active') and p.get('team') and p.get('position') in positions and p.get('full_name')
]
depth = defaultdict(list)
for p in roster:
    depth[team(p['team']), p['position']].append(p)

scores = defaultdict(list)
latest_game = ''
for game in read_csv('games.csv'):
    if (game['season'] == str(season) and game['game_type'] == 'REG'
            and game['gameday'] <= as_of.isoformat() and game['home_score'] and game['away_score']):
        latest_game = max(latest_game, game['gameday'])
        for side in ('home', 'away'):
            scores[team(game[f'{side}_team'])].append(int(float(game[f'{side}_score'])))
offense = sorted((sum(s) / len(s), code) for code, s in scores.items())

players = []
for p in roster:
    name, position, code = p['full_name'], p['position'], team(p['team'])
    candidates = by_name[name.casefold(), position]
    dated = [i for i in candidates if metadata[i]['birth_date'] == p.get('birth_date')]
    identity = p.get('gsis_id') or (dated[0] if len(dated) == 1 else candidates[0] if len(candidates) == 1 else None)
    if not identity or identity not in metadata:
        continue
    birthday = p.get('birth_date') or metadata.get(identity, {}).get('birth_date')
    if not birthday:
        continue
    born = date.fromisoformat(birthday)
    nfl_history = stats.get(identity, {})
    espn_id = metadata[identity]['espn_id']
    history = [
        [year, 'NFL', *(int(float(row[c] or 0)) for c in columns), team(row['recent_team'])]
        for year, row in sorted(nfl_history.items())
    ]
    entered = metadata[identity]['rookie_season']
    if len(history) < 3:
        before = int(entered) if entered.isdigit() else min(nfl_history, default=season)
        history = sorted(history + college_history(espn_id, before))[-3:]
    if not history:
        continue
    uses_college = any(row[1] == 'College' for row in history)
    order = p.get('depth_chart_order')
    role = max(15, 95 - 19 * (order - 1)) if order else 50
    teammates = depth[code, position]
    peers = [q for q in teammates if q is not p and 0 < (q.get('depth_chart_order') or 0) <= 2]
    competition = max(20, 85 - 18 * len(peers)) if order else 50
    team_games = scores.get(code, [])
    ppg = sum(team_games) / len(team_games) if team_games else None
    attack = round(100 * sum(score < ppg for score, _ in offense) / max(1, len(offense) - 1)) if ppg is not None else 50
    prior = nfl_history.get(season - 1)
    continuity = (80 if team(prior['recent_team']) == code else 35) if prior else 50
    notes = [
        f'Sleeper depth chart: {position}{order}.' if order else 'Depth-chart slot unavailable.',
        f'{code} scored {ppg:.1f} points per game.' if ppg is not None else '',
        'Established on the same team.' if continuity == 80 else
        'With a different team than the prior season.' if continuity == 35 else 'Prior NFL team unavailable.'
    ]
    players.append(dict(id=p['player_id'], gsis=identity, espn=espn_id or None, yahoo=p.get('yahoo_id'),
                        n=name, p=position, t=code, age=season - born.year, s=history,
                        f=[role, attack, competition, continuity], note=' '.join(filter(None, notes)),
                        college=f'https://www.espn.com/college-football/player/stats/_/id/{espn_id}' if uses_college else None))
players.sort(key=lambda p: p['n'])
assert len(players) > 600
assert len({p['id'] for p in players}) == len(players), 'Duplicate Sleeper IDs'
college_count = sum(p['college'] is not None for p in players)
assert college_count > 50, f'College coverage unexpectedly low: {college_count}'
assert all(any(r[1] == 'College' for r in next(p['s'] for p in players if p['n'] == name))
           for name in ('Fernando Mendoza', 'Carnell Tate', 'Denzel Boston', 'J.J. McCarthy'))
out = Path(__file__).resolve().parents[1] / 'public' / 'data' / 'players.json'
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(dict(asOf=as_of.isoformat(), latestGame=latest_game, players=players), separators=(',', ':')))
print(f'{len(players)} players, {college_count} with college inputs, games through {latest_game}')
