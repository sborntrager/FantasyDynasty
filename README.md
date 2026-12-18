# Dynasty Outlook

Home of a 12-team dynasty fantasy football league. Live at https://sborntrager.github.io/FantasyDynasty/

Today the site has the Research section:

- **NFL players:** dynasty ratings, 3-year Full PPR projections, season history, age curves and team situation for every NFL QB, RB, WR and TE.
- **College draft:** production grades for 2027–2029 college prospects, with optional mock-draft capital.

The League section has teams, rosters, player search, league settings, members and invites. Transactions (free agents, waivers, trades) are next.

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

Then open the address it prints. To try the league pages without touching the real database, add `?fake` (http://localhost:5173/?fake): the real migrations run in the browser with 12 test teams. Sign in as `commish@example.com` with any password; the other test accounts are listed at the top of `dev/fake-backend.ts`.

`npm test` runs the model and database tests (the database tests run Postgres in-process, no Docker needed); `npm run build` makes the production site in `dist/`.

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

**Accounts.** Only invited emails can create an account. People sign in with a password, or with a one-time code sent by email (first sign-in and forgotten passwords). Commissioners and site admins invite people from the League page.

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

**Sign-in emails** need custom SMTP (Authentication → Emails → SMTP Settings). Supabase's built-in sender only reaches the project's own team and its templates can't be edited. Once SMTP is set, the **Confirm signup** and **Magic link** templates each need `{{ .Token }}` so the email shows the code.

## Deploy

Every push to `main` tests, builds, applies any new database migrations, and publishes the site to GitHub Pages. The **Sync players** workflow copies NFL players from Sleeper into the database every morning.
