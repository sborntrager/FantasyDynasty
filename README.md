# Dynasty Outlook

Home of a 12-team dynasty fantasy football league. Live at https://sborntrager.github.io/FantasyDynasty/

Today the site has the Research section:

- **NFL players:** dynasty ratings, 3-year Full PPR projections, season history, age curves and team situation for every NFL QB, RB, WR and TE.
- **College draft:** production grades for 2027–2029 college prospects, with optional mock-draft capital.

The League section has teams, rosters, player search, league settings and members. Transactions (free agents, waivers, trades) are next.

## Layout

```
src/                 The app (React + TypeScript)
  research/model.ts    Dynasty projection model
  research/*.tsx       NFL players and College draft pages
  account/, league/    Sign-in, account and league pages
supabase/migrations/ Database schema and rules (Supabase Postgres)
supabase/tests/      Tests for every database rule
dev/fake-backend.ts  Local test backend for trying league pages in the browser
public/data/         Data files the site reads (generated, committed)
data/                Python scripts that rebuild public/data and sync players
.github/workflows/   Deploy on push; weekly data refresh; daily player sync
```

## Work on it locally

Needs Node 24 and Python 3.

```bash
npm install
```

```bash
npm run dev
```

Then open the address it prints. To try the league pages without touching the real database, add `?fake` (http://localhost:5173/?fake): the real migrations run in the browser with 12 test teams. Sign in as `commish@example.com` with any password; the other test accounts are listed at the top of `dev/fake-backend.ts`. To run waivers, end trade reviews and run out the draft clock without waiting, enter `await fakeBackend.runDue()` in the browser console.

`npm test` runs the model and database tests (the database tests run Postgres in-process, no Docker needed; on a machine short of memory add `-- --no-file-parallelism`); `npm run build` makes the production site in `dist/`.

### Season rehearsal

A made-up 12-team league plays the real 2026 NFL season on the real migrations, with a simulated clock: the rookie draft in May, an 11-week regular season with lineups, waivers, trades, injuries and late swaps, 6-team playoffs in weeks 12–14 with a consolation bracket, then the rollover into 2027. Stats arrive as the production jobs send them. Every week's lineups, scores and standings, the bracket, champion and final places, and the rollover are checked against an independent tally.

```bash
python3 dev/rehearsal_data.py
```

```bash
npm run rehearsal
```

The first command saves the real data (once, about a minute). The rehearsal writes `dev/rehearsal-data/report.md` and saves the league at five moments, which the local test backend opens on that moment's clock: `?fake=draft` (mid-draft), `?fake=week9` (a Sunday with games live), `?fake=playoffs` (the semifinals' Sunday), `?fake=end` (after the final) and `?fake=next` (January 2027, after the rollover).

## Data

The data refreshes itself every Tuesday morning through the **Refresh data** workflow, which commits new files to `public/data` and redeploys. To run it right away, open the repo's **Actions** tab, pick **Refresh data**, and click **Run workflow**.

To refresh on your own computer instead (takes several minutes and downloads about 60 MB):

```bash
python3 data/refresh.py
```

| Script | Does |
| --- | --- |
| `fetch_sources.py` | Downloads Sleeper players, nflverse player stats and schedules, SportsDataverse college box scores, and the mock draft board |
| `fetch_college.py` | Downloads ESPN college stats for recent NFL entrants |
| `build_players.py` | Writes `public/data/players.json` |
| `build_draft.py` | Downloads ESPN college rosters and writes `public/data/draft.json` |
| `build_prospects.py` | Writes `public/data/prospects.json` |

Each player in `players.json` carries Sleeper, nflverse (GSIS), ESPN and Yahoo IDs so league rosters can be matched to ratings.

## League database

The league runs on a Supabase project. Its address and publishable key are in `.env`; both are public by design, and row-level security in the database decides who can read or change what. Every rule lives in `supabase/migrations/`, and the site only reads tables and calls those functions.

**Accounts.** The site is private to the league, and the site admin creates every account by hand; there is no email service. People sign in with email and password and can change their password on the Account page. An email must be on the league's list before an account can exist for it, which also sets the person's role.

**Repository secrets** (Settings → Secrets and variables → Actions):

| Secret | Used by | Where to find it |
| --- | --- | --- |
| `SUPABASE_DB_URL` | Deploy, to apply new migrations | Supabase → Connect → Session pooler connection string, with your database password in place of `[YOUR-PASSWORD]` |
| `SUPABASE_SECRET_KEY` | Daily player sync | Supabase → Project Settings → API Keys → Secret keys |

**First site admin.** In the Supabase SQL Editor, run this once with your own email:

```sql
insert into public.invites (email, site_admin) values (lower('you@example.com'), true);
```

Then in Authentication → Users → **Add user → Create new user**, enter the same email and a password with **Auto Confirm User** checked, and sign in on the site with that password.

**Adding someone.** On the site, go to Members and add their email and role. Then in Supabase → Authentication → Users → **Add user → Create new user**, enter the same email and a temporary password with **Auto Confirm User** checked, and send them the password.

**Resetting a password.** Run this in the Supabase SQL Editor with their email and a temporary password. It should return one row; none means no account has that email. They sign in with the temporary password and change it on the Account page. Never put a password, or its hash, in a migration or anywhere else in this repo: it's public.

```sql
update auth.users
set encrypted_password = extensions.crypt('temporary-password', extensions.gen_salt('bf')),
    email_confirmed_at = coalesce(email_confirmed_at, now())
where email = lower('person@example.com')
returning email, email_confirmed_at;
```

**Waivers, trade reviews and draft clocks** run every 5 minutes in the database (`pg_cron`, set up by the migrations); the draft room also checks the clock the moment it runs out. Dropped players clear waivers at 3 AM Eastern; add-limit weeks start Wednesday. Site admins see the last run on the Members page.

**Rookie draft.** The commissioner sets the order and clock in the draft room (League → Rookie draft) and loads rankings from the College draft board once the NFL draft has added the rookies to the player list. Rookies are matched by their ESPN ID, which carries over from college. During the draft the commissioner can pause, undo the latest pick, or make any pick on the clock, which is also how a draft held offline is entered.

**Public sign-up** should be off: Supabase → Authentication → Sign In / Providers → turn off **Allow new users to sign up**. Accounts you add in the dashboard still work.

**Season.** Fantasy weeks are NFL regular-season weeks. Lineups lock player by player at kickoff, and fantasy points are always computed from stat lines and the league's scoring, so stat corrections flow through on their own. The commissioner makes the season's schedule (League → Schedule) once the NFL schedule is in. Standings count a week once all its NFL games are final, ranked by win percentage, then points for.

**Playoffs and a new season.** The playoffs follow the regular season, one round a week (League settings: 2, 4, 6 or 8 teams; with 6 the top 2 seeds get a bye), with a third-place game and an optional consolation bracket. The scheduled job seeds them from the final standings and makes each round's games when the week before is final; until a round kicks off it follows stat corrections, then it stays put. Ties go to the better seed. Once there's a champion, a site admin starts the next season (League → Playoffs): the finished season is saved with its scoring and every team's final place (League → History), players on IR return to the active roster, FAAB resets, the rookie draft order and waiver order follow the results (missed the playoffs worst first, champion last), picks for a new year are created and the trade deadline moves a year on.

**Sunday Battle** (League → Sunday Battle; on by default, set in League settings). A weekly contest apart from the dynasty league: teams sign up any time before Sunday's draft (11 AM Central by default, 1-minute picks, random snake order) and draft a QB, RB, WR, TE and flex from every player whose NFL game is that Sunday. Thursday, Saturday and Monday games don't count, and a player whose game has started can't be picked. A team with nobody in the draft room, or set to Draft for me, is picked for right away (its list first, then the best average over the last 8 games), and so is a team whose clock runs out. The battle ends when the Sunday night game is final: the scores are kept and the top score wins. A job every minute (`pg_cron`) starts drafts, runs out clocks and ends battles; open draft rooms also move the draft along.

**Extras.** League → Power rankings (this season from all-play results and record; Dynasty from roster and pick value), Recap (each finished week: results, top scores, closest game, upsets, streaks, top starters; the latest one's headline is on the League page) and Records (best and worst weeks, games, seasons, streaks and starters, plus all-time standings; also linked from History). The trade screens have an analyzer (Trades → Analyze or offer a trade with): Dynasty Outlook ratings and three-year projected points for each side, a verdict by trade value (a rating squared over 100, so stars count for more than depth), picks valued as the rookie taken at that spot in the latest class, and each team's starting lineup before and after. Trade ideas on the Trades page rank your lineup by position against the league and suggest, for each other team, the best trade the analyzer would call fair that lifts your starting lineup; each opens in the trade builder ready to change or send.

## Deploy

Every push to `main` tests, builds, applies any new database migrations, and publishes the site to GitHub Pages. Scheduled workflows keep the data current:

| Workflow | When | Does |
| --- | --- | --- |
| **Sync players** | Every morning | NFL players from Sleeper (NFL and ESPN IDs Sleeper lacks come from the DynastyProcess ID map, so stats match players), then the season's NFL schedule and final stats from nflverse (`data/sync_season.py daily`), which carry the week's stat corrections |
| **Live stats** | Every 5 minutes, 13:00–05:59 UTC | This week's game status and ESPN box scores for games in progress or just finished (`data/sync_season.py live`). Live lines lack 2-point conversions until the next morning's nflverse lines replace them |
| **Refresh data** | Tuesday mornings | The Research data in `public/data` |
