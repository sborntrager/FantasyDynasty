# Dynasty Outlook

A fantasy football dynasty tool with two pages:

- **NFL players** (`index.html`): dynasty ratings, 3-year Full PPR projections, season history, age curves and team situation for NFL QBs, RBs, WRs and TEs.
- **College draft** (`draft.html`): a board of college prospects for the 2027–2029 classes with production scores.

It is a plain static website. There is no server, database or API key. All data is baked into the `.js` files in `dist/`, so any static web host can serve it for free.

## Folder layout

```
dist/            The website. This is the only folder you upload.
  index.html       NFL players page
  draft.html       College draft page
  app.css          Styles
  players.js       NFL player data snapshot
  draft-data.js    College roster data
  prospect-data.js College production data
  favicon.svg      Browser tab icon
data/            Python scripts that rebuild the data files in dist/
netlify.toml     Settings for Netlify (publish dist/)
.github/workflows/pages.yml   Settings for GitHub Pages (publish dist/)
```

## Put it online

Pick one. All three are free.

### Option A: Netlify Drop (easiest, no account setup beyond sign-in)

1. Go to https://app.netlify.com/drop and sign in.
2. Drag the **`dist`** folder (or `FantasyDynasty-site.zip`) onto the page.
3. Netlify gives you a link like `https://something-random.netlify.app`. You can rename it under **Site configuration → Change site name**.

To update later, open the site in Netlify, go to **Deploys**, and drag the new `dist` folder onto that page.

### Option B: GitHub Pages (updates automatically when you push)

1. Create a new GitHub repository and push this folder to its `main` branch.
2. In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. The included workflow publishes `dist/` on every push. The site appears at `https://<your-username>.github.io/<repo-name>/`.

On a free GitHub plan, Pages requires the repository to be public.

### Option C: Cloudflare Pages

1. In the Cloudflare dashboard, go to **Workers & Pages → Create → Pages → Upload assets**.
2. Upload the `dist` folder (or `FantasyDynasty-site.zip`).

## Preview it on your computer

From this folder:

```bash
python3 -m http.server 8080 --directory dist
```

Then open http://localhost:8080. (Double-clicking `dist/index.html` also works.)

## Refreshing the data

The data is a snapshot (NFL data as of Dec 9, 2026; college data as of Dec 12, 2026). Each script reads raw files from a cache folder you choose and writes its output into `dist/`. Read the note at the top of each script for the exact files it expects.

| Script | Reads | Writes |
| --- | --- | --- |
| `data/build_players.py CACHE YYYY-MM-DD` | nflverse CSVs + Sleeper `sleeper.json` | `dist/players.js` |
| `data/fetch_college.py CACHE` | Downloads ESPN college stats for recent NFL entrants into `CACHE/espn/` | (cache only) |
| `data/build_draft.py CACHE` | Downloads ESPN college rosters | `dist/draft-data.js` |
| `data/build_prospects.py CACHE YYYY-MM-DD` | sportsdataverse `box-YEAR.csv` files | `dist/prospect-data.js` |

Run `build_draft.py` before `build_prospects.py`, since the second reads the first's output. The draft page reads its dates from the data, but the NFL page's header date ("Dec 9, 2026") and its "How the model works" note are typed into `index.html` by hand, so update that text too after a refresh. Then upload `dist/` again.
