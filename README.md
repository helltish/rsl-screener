# RSL Rotation Screener (GitHub Actions + GitHub Pages)

A free, self-updating web page for the RSL rotation strategy:

- Every US trading day at **08:20 New York time** (before the 09:30 open), a GitHub Action
  ranks the current S&P 500 by daily Levy RSL (close / average of the last 130 closes)
  and publishes the result to GitHub Pages.
- On the page you enter **your current tickers** (comma-separated) and **"swap when outside top"**
  (default 25). For each ticker you get its rank, RSL, HOLD/SWAP status and the same columns as
  `RSL_ranking.py` (days / calendar days in the top N, absolute and SPY-relative performance,
  entry/exit dates), all recomputed for the N you choose.
- Every ticker outside the top N gets a suggested replacement: the best-ranked ticker you don't
  hold yet (the strategy's own rule).
- Below that is the full ranking (~500 rows). Your holdings, the swap-outs and the suggested buys are
  highlighted, and a line marks the top-N cutoff. It can be downloaded as `.tsv`.

Your tickers never leave your browser: they're kept in the page address (`#tickers=…&top=…`, handy as a
bookmark) and in the browser's local storage, never sent to GitHub.

## Files

| Path | What it is |
|---|---|
| `scripts/build_rsl_data.py` | The daily data job (self-contained port of `productive_screeners/RSL_ranking.py`) |
| `requirements.txt` | Python packages for the job |
| `.github/workflows/rsl_daily.yml` | Schedule + build + commit + deploy to Pages |
| `docs/index.html`, `docs/app.js`, `docs/style.css` | The web page (plain HTML/JS, no build step) |
| `docs/data/rsl_data.json` | Generated: daily rank + close history of every ticker (~2 MB) |
| `docs/data/rsl_latest.tsv` | Generated: today's ranking as a plain table |
| `archive/YYYY_MM_DD_all_RSL.tsv` | Generated: one ranking per day, kept as history |

## Setup (one time, ~5 minutes)

1. **Create a new public repository** on GitHub, for example `rsl-screener`. GitHub Pages is only free for
   public repositories. Only market data and code are public; your tickers aren't.
2. **Upload the contents of this folder** as the repository root (`.github` must be at the top level):
   ```bash
   cd RSL_github_web
   git init -b main
   git add .
   git commit -m "RSL screener"
   git remote add origin https://github.com/<your-user>/rsl-screener.git
   git push -u origin main
   ```
   If you use the GitHub website's "Upload files" instead, make sure the hidden `.github` folder gets
   uploaded too. Some file browsers hide it.
3. **Turn on Pages:** repository → *Settings* → *Pages* → *Build and deployment* → *Source*:
   **GitHub Actions**.
4. **Allow the workflow to commit:** *Settings* → *Actions* → *General* → *Workflow permissions* →
   **Read and write permissions** → *Save*.
5. **First run:** *Actions* tab → "Daily RSL ranking + deploy page" → **Run workflow**. It takes 2–3 minutes.
   Afterwards the page is at `https://<your-user>.github.io/rsl-screener/`. That address is also
   shown in *Settings → Pages* and in the run's summary.

From then on it runs by itself every weekday morning. Editing files under `docs/` and pushing
redeploys the page without rebuilding the data. **Run workflow** rebuilds the data at any time.

## Things to know

- **Timing:** GitHub starts scheduled runs late when it's busy, sometimes by 10–30+ minutes,
  so the job is scheduled 70 minutes before the open. The page shows the date of the close the
  ranking is based on, and warns if the data is more than 4 days old.
- **The ranking always uses the previous session's close.** Any bar for "today" from before 16:00
  New York time is ignored, so a manual run during the trading day still ranks on yesterday's close.
- **US holidays:** the job still runs and simply republishes the last session's ranking.
- **Yahoo Finance hiccups:** if fewer than 400 tickers get a valid RSL (e.g. Yahoo blocks the runner
  that day), the job fails on purpose and the page keeps the previous ranking. GitHub emails you about
  failed runs. Re-run it from the Actions tab.
- **60-day rule:** GitHub pauses scheduled workflows in repositories with no activity for 60 days.
  The daily data commit normally counts as activity. If the Actions tab ever shows the workflow as
  disabled, click **Enable workflow**.
- **Free limits:** the job uses ~3 minutes per day. Public repositories have unlimited free Actions
  minutes, and the page is far below Pages' 1 GB / 100 GB-per-month limits.
- **Universe:** the current S&P 500 from Wikipedia's constituent table. Symbols with a dot become a dash
  (BRK.B → BRK-B); on the page you can type either.
- **Test the page locally** before pushing: `cd docs && python -m http.server 8000`, then open
  http://localhost:8000. Opening `index.html` directly as a file won't load the data.
- **Run the data job locally:** `pip install -r requirements.txt && python scripts/build_rsl_data.py`.
