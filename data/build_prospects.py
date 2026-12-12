"""Build prospect-data.js from local copies of public datasets.

Run: python3 data/build_prospects.py CACHE YYYY-MM-DD
In CACHE, save player_box_{year}.csv from BOX_SOURCE as box-{year}.csv
for each season in SEASONS. Optionally save DRAFT_SOURCE as draft.html.
Use the source retrieval date for YYYY-MM-DD.
"""
import csv
import json
import re
import sys
import unicodedata
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from datetime import date
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(sys.argv[1])
AS_OF = date.fromisoformat(sys.argv[2]).isoformat()
SEASONS = (2024, 2025, 2026)
BOX_SOURCE = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/tag/espn_cfb_player_box'
DRAFT_SOURCE = 'https://www.thedraftroom.app/2027-nfl-draft-big-board'
POSITIONS = {'QB': 'QB', 'RB': 'RB', 'HB': 'RB', 'FB': 'RB', 'WR': 'WR', 'TE': 'TE'}
STAT_FIELDS = {
    'passing': ('passingYards', 'passingTouchdowns', 'interceptions'),
    'rushing': ('rushingAttempts', 'rushingYards', 'rushingTouchdowns'),
    'receiving': ('receptions', 'receivingYards', 'receivingTouchdowns'),
}
METRICS = {
    'QB': (('Pass yards/attempt', .30), ('Pass yards/game', .25),
           ('Pass TD minus INT rate', .25), ('Rush yards/game', .20)),
    'RB': (('Rush yards/game', .35), ('Rush yards/carry', .25),
           ('Rush TD/game', .15), ('Receiving yards/game', .25)),
    'WR': (('Receiving yards/game', .35), ('Team receiving yard share', .30),
           ('Receptions/game', .20), ('Receiving TD/game', .15)),
    'TE': (('Receiving yards/game', .35), ('Team receiving yard share', .30),
           ('Receptions/game', .20), ('Receiving TD/game', .15)),
}
roster = json.loads((ROOT / 'dist/draft-data.js').read_text().split(' = ', 1)[1].strip().rstrip(';'))['rows']
players = {r[0]: r for r in roster if r[4] in POSITIONS}
history = defaultdict(dict)


def ratio(numerator, denominator):
    return numerator / denominator if denominator else 0


for year in SEASONS:
    stats = defaultdict(Counter)
    appearances = defaultdict(set)
    receiving = defaultdict(Counter)
    team_receiving = Counter()
    seen = set()
    with (DATA / f'box-{year}.csv').open() as file:
        for row in csv.DictReader(file):
            identity, team, game, category = (row[k] for k in ('athlete_id', 'team_id', 'game_id', 'category'))
            if not identity or not game or int(row['season']) != year:
                continue
            key = (identity, team, game, category)
            if key in seen:
                continue
            seen.add(key)
            fields = STAT_FIELDS.get(category, ())
            values = {field: int(row[field] or 0) for field in fields}
            if category == 'receiving':
                team_receiving[team, game] += values['receivingYards']
            if identity not in players:
                continue
            appearances[identity].add((team, game))
            stats[identity].update(values)
            if category == 'receiving':
                receiving[identity][team, game] += values['receivingYards']
            if category == 'passing':
                attempts = row['completions/passingAttempts']
                if attempts:
                    comp, att = attempts.split('/')
                    stats[identity].update(completions=int(comp), attempts=int(att))

    for identity, s in stats.items():
        pos = POSITIONS[players[identity][4]]
        games = len({game for _, game in appearances[identity]})
        att, carries, catches = (s[k] for k in ('attempts', 'rushingAttempts', 'receptions'))
        pa, ru, rec = (s[k] for k in ('passingYards', 'rushingYards', 'receivingYards'))
        ptd, rtd, td = (s[k] for k in ('passingTouchdowns', 'rushingTouchdowns', 'receivingTouchdowns'))
        team_yards = sum(team_receiving[key] for key in appearances[identity])
        share = ratio(sum(receiving[identity].values()), team_yards)
        if pos == 'QB':
            values = (ratio(pa, att), pa/games, ratio(ptd-s['interceptions'], att), ru/games)
            volume, threshold = att, 150
        elif pos == 'RB':
            values = (ru/games, ratio(ru, carries), rtd/games, rec/games)
            volume, threshold = carries + catches, 80
        else:
            values = (rec/games, share, catches/games, td/games)
            volume, threshold = catches, 30 if pos == 'WR' else 20
        if not (att or carries or catches):
            continue
        confidence = min(1, volume/threshold, games/6)
        history[identity][year] = {
            'games': games, 'pass': [s['completions'], att, pa, ptd, s['interceptions']],
            'rush': [carries, ru, rtd], 'rec': [catches, rec, td],
            'share': round(share*100, 1), 'values': values, 'confidence': confidence,
        }


def normalize(value):
    value = unicodedata.normalize('NFKD', value.casefold())
    return re.sub(r'(?:jr|sr|ii|iii|iv)$', '', re.sub(r'[^a-z0-9]', '', value))


class MockTable(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == 'tr':
            self.row = []
        elif tag == 'td' and self.row is not None:
            self.cell = []

    def handle_data(self, value):
        if self.cell is not None:
            self.cell.append(value)

    def handle_endtag(self, tag):
        if tag == 'td' and self.cell is not None:
            self.row.append(''.join(self.cell).strip())
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None


draft = {}
draft_date = None
mock_file = DATA / 'draft.html'
if mock_file.exists():
    mock = MockTable()
    markup = mock_file.read_text()
    draft_date = re.search(r'Last update:\s*([A-Za-z]+ \d+, \d{4})', markup).group(1)
    mock.feed(markup)
    lookup = defaultdict(list)
    for identity, r in players.items():
        if r[6] == 2027:
            lookup[normalize(r[1]), POSITIONS[r[4]]].append(identity)
    for row in mock.rows:
        if len(row) < 5 or not row[0].isdigit() or not row[4].isdigit():
            continue
        _, name, pos, school, pick, *_ = row
        matches = lookup[normalize(name), pos]
        matches = [identity for identity in matches
                   if normalize(school) in {normalize(s) for s in players[identity][2].split(' / ')}]
        if len(matches) == 1 and int(pick) > 0:
            draft[matches[0]] = int(pick)
    assert len(draft) >= 15, f'Unexpectedly low mock-pick coverage: {len(draft)}'

pools = defaultdict(list)
for identity, seasons in history.items():
    pos = POSITIONS[players[identity][4]]
    for year, season in seasons.items():
        if season['confidence'] < .5:
            continue
        for i, value in enumerate(season['values']):
            pools[pos, year, i].append(value)
for pool in pools.values():
    pool.sort()

grades = {}
for identity, seasons in history.items():
    pos = POSITIONS[players[identity][4]]
    total = weight = 0
    for year, season in seasons.items():
        components = []
        for i, ((_, factor), value) in enumerate(zip(METRICS[pos], season.pop('values'))):
            pool = pools[pos, year, i]
            percentile = 50 * ratio(bisect_left(pool, value) + bisect_right(pool, value), len(pool))
            components.append(round(percentile * factor, 1))
        confidence = season['confidence']
        raw = sum(components)
        adjusted = 35 + (raw - 35) * confidence
        if players[identity][3] == 'FCS':
            adjusted *= .90
        recency = {2024: .20, 2025: .30, 2026: .50}[year]
        season['components'] = components
        season['grade'] = round(adjusted, 1)
        season['confidence'] = round(confidence, 2)
        total += adjusted * recency
        weight += recency
    grades[identity] = {'production': round(total/weight, 1), 'seasons': seasons,
                        'provisional': max(s['confidence'] for s in seasons.values()) < 1}

assert len(grades) > 3000
result = dict(asOf=AS_OF, years=SEASONS, players=grades, draft=draft, metrics=METRICS,
              boxSource=BOX_SOURCE, draftSource=DRAFT_SOURCE, draftDate=draft_date)
(ROOT / 'dist/prospect-data.js').write_text('const prospectData = '+json.dumps(result, separators=(',', ':'))+';\n')
print(f'{len(grades)} production grades, {len(draft)} projected picks')
print('Jeremiah Smith 2026:', grades['5079720']['seasons'][2026], 'pick', draft.get('5079720'))
