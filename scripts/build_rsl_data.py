#!/usr/bin/env python3
"""
build_rsl_data.py - daily data job behind the RSL web page.

Self-contained port of BacktestingSuite's productive_screeners/RSL_ranking.py
(same universe, same RSL definition), meant to run in GitHub Actions shortly
before the US market opens:

  1. Scrapes the CURRENT S&P 500 constituent list from Wikipedia (dot -> dash,
     e.g. BRK.B -> BRK-B, so the symbols work on Yahoo Finance).
  2. Downloads ~2 years of daily, split/dividend-adjusted closes from Yahoo
     Finance for those tickers plus SPY (benchmark).
  3. Daily Levy RSL = close / mean(last 130 closes) (130 trading days = 26
     weeks), computed on each ticker's own trading days, then ranked across
     the whole universe for EVERY trading day of the window (not just today).
  4. Writes docs/data/rsl_data.json: per-ticker daily rank + close history
     and SPY's closes. The web page computes the "days in top N", entry/exit
     dates and performance columns itself from that history, so the "top N"
     can be chosen freely on the page (RSL_ranking.py hard-codes N = 25).
  5. Writes docs/data/rsl_latest.tsv and archive/YYYY_MM_DD_all_RSL.tsv:
     today's ranking (rank, ticker, name, sector, RSL) as a plain table.

Before the US close (16:00 New York time), a bar dated "today" is dropped -
it would be a partial/pre-market bar. Run before the open, the ranking is
therefore always based on the previous session's close.

Safety: if fewer than MIN_RANKED tickers end up with a valid RSL (e.g. Yahoo
rate-limited the runner), the script exits with an error WITHOUT touching the
existing data files, so the page keeps showing the last good ranking.

Usage (from the repository root):
    python scripts/build_rsl_data.py
"""

import datetime
import json
import os
import sys
import time
from io import StringIO
from zoneinfo import ZoneInfo

import pandas as pd
import requests
import yfinance as yf

WIKIPEDIA_SP500_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies"
BENCHMARK = "SPY"
RSL_WINDOW = 130          # trading days (= 26 weeks)
FETCH_DAYS = 730          # ~2 years of history -> ~1.5 years of daily ranks after the RSL warm-up
MIN_RANKED = 400          # refuse to publish a ranking with fewer valid tickers than this
DOWNLOAD_ATTEMPTS = 3

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "docs", "data")
ARCHIVE_DIR = os.path.join(ROOT, "archive")
NY = ZoneInfo("America/New_York")


def fetch_sp500() -> pd.DataFrame:
    """Symbol / Security / GICS Sector of the current S&P 500 from Wikipedia."""
    headers = {"User-Agent": "Mozilla/5.0 (compatible; RSL-screener/1.0; research use)"}
    resp = requests.get(WIKIPEDIA_SP500_URL, headers=headers, timeout=30)
    resp.raise_for_status()
    table = pd.read_html(StringIO(resp.text))[0]
    table["Symbol"] = table["Symbol"].astype(str).str.strip().str.replace(".", "-", regex=False)
    return table.drop_duplicates("Symbol")[["Symbol", "Security", "GICS Sector"]].reset_index(drop=True)


def _close_frame(df: pd.DataFrame, requested: list) -> pd.DataFrame:
    """yf.download's Close columns as a (date x ticker) frame, whatever its column layout."""
    if df is None or df.empty:
        return pd.DataFrame()
    if isinstance(df.columns, pd.MultiIndex):
        close = df["Close"]
    else:  # single ticker, flat columns
        close = df[["Close"]].rename(columns={"Close": requested[0]})
    close.index = pd.to_datetime(close.index)
    if close.index.tz is not None:
        close.index = close.index.tz_localize(None)
    close.index = close.index.normalize()
    return close


def download_closes(tickers: list, start: datetime.date, end: datetime.date):
    """Adjusted daily closes for every ticker, retrying the ones that came back empty."""
    closes, pending = {}, list(tickers)
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        if not pending:
            break
        print(f"Download attempt {attempt}: {len(pending)} tickers...")
        df = yf.download(pending, start=start.isoformat(), end=end.isoformat(), interval="1d",
                         auto_adjust=True, threads=True, progress=False)
        close = _close_frame(df, pending)
        for t in pending:
            if t in close.columns:
                s = close[t].dropna()
                if not s.empty:
                    closes[t] = s
        pending = [t for t in pending if t not in closes]
        if pending and attempt < DOWNLOAD_ATTEMPTS:
            time.sleep(15 * attempt)
    return closes, pending


def fill_missing_days(closes: dict, now_ny: datetime.datetime) -> list:
    """Yahoo's DAILY series occasionally skips a recent trading day that its intraday data
    does have (seen for 2026-12-22: hourly/5-minute SPY bars existed, the daily bar didn't, for
    every ticker). Compare SPY's daily dates with its hourly dates over the last ~10 days, and
    rebuild any completed session missing from the daily data from the last hourly close of that
    day, for every ticker. Returns the dates that were filled in."""
    spy_h = _close_frame(yf.download(BENCHMARK, period="10d", interval="1h", auto_adjust=True,
                                     progress=False), [BENCHMARK])
    if spy_h.empty:
        return []
    daily_days = set(closes[BENCHMARK].index.date)
    missing = sorted({d for d in spy_h.index.date if d not in daily_days
                      and (d < now_ny.date() or now_ny.time() >= datetime.time(16, 0))})
    if not missing:
        return []
    print(f"Daily data is missing completed session(s) {', '.join(map(str, missing))} - "
          f"rebuilding them from hourly bars...")
    tickers = list(closes)
    hourly = yf.download(tickers, period="10d", interval="1h", auto_adjust=True, threads=True, progress=False)
    h = hourly["Close"] if isinstance(hourly.columns, pd.MultiIndex) else hourly[["Close"]]
    h.index = pd.to_datetime(h.index)
    if h.index.tz is not None:
        h.index = h.index.tz_convert(NY).tz_localize(None)
    for d in missing:
        day_rows = h[h.index.date == d]
        if day_rows.empty:
            continue
        last_close = day_rows.ffill().iloc[-1]
        ts = pd.Timestamp(d)
        for t in tickers:
            v = last_close.get(t)
            if v is not None and not pd.isna(v) and ts not in closes[t].index:
                closes[t] = pd.concat([closes[t], pd.Series([float(v)], index=[ts])]).sort_index()
    return missing


def main() -> int:
    now_ny = datetime.datetime.now(NY)
    today_ny = now_ny.date()

    print("Fetching the current S&P 500 constituent list from Wikipedia...")
    sp500 = fetch_sp500()
    tickers = sp500["Symbol"].tolist()
    print(f"  {len(tickers)} tickers")

    start = today_ny - datetime.timedelta(days=FETCH_DAYS)
    end = today_ny + datetime.timedelta(days=1)  # yfinance's end= is exclusive
    closes, failed = download_closes(list(dict.fromkeys(tickers + [BENCHMARK])), start, end)
    if failed:
        print(f"No usable data for {len(failed)} ticker(s): {', '.join(failed)}")
    if BENCHMARK not in closes:
        print(f"error: no data for benchmark {BENCHMARK}", file=sys.stderr)
        return 1

    try:
        filled = fill_missing_days(closes, now_ny)
    except Exception as exc:  # never let the repair step break the daily run
        print(f"warning: could not check for missing daily bars ({exc})")
        filled = []

    if now_ny.time() < datetime.time(16, 0):
        cutoff = pd.Timestamp(today_ny)
        closes = {t: s[s.index < cutoff] for t, s in closes.items()}
        print(f"Before the US close ({now_ny:%H:%M} New York) - ignoring any bar dated {today_ny}")

    spy = closes[BENCHMARK]
    if len(spy) < RSL_WINDOW + 1:
        print(f"error: only {len(spy)} SPY trading days, need more than {RSL_WINDOW}", file=sys.stderr)
        return 1
    days = spy.index[RSL_WINDOW - 1:]

    universe = [t for t in tickers if t in closes]
    # RSL on each ticker's OWN trading days (same as rsl_utils.rsl_at), then aligned to SPY's calendar.
    rsl = pd.DataFrame({t: (closes[t] / closes[t].rolling(RSL_WINDOW).mean()).reindex(days)
                        for t in universe})
    ranks = rsl.rank(axis=1, ascending=False, method="first")
    px = pd.DataFrame({t: closes[t].reindex(days) for t in universe})

    latest = days[-1]
    latest_rsl = rsl.loc[latest].dropna().sort_values(ascending=False)
    print(f"RSL as of {latest.date()}: {len(latest_rsl)}/{len(tickers)} tickers ranked")
    if len(latest_rsl) < MIN_RANKED:
        print(f"error: only {len(latest_rsl)} tickers ranked (minimum {MIN_RANKED}) - "
              f"keeping the previous data files unchanged", file=sys.stderr)
        return 1

    info = sp500.set_index("Symbol")
    order = list(latest_rsl.index) + [t for t in universe if t not in latest_rsl.index]
    records = []
    for t in order:
        r = ranks[t]
        c = px[t]
        records.append({
            "t": t,
            "n": str(info.at[t, "Security"]),
            "s": str(info.at[t, "GICS Sector"]),
            "rsl": None if pd.isna(rsl.at[latest, t]) else round(float(rsl.at[latest, t]), 4),
            "r": [0 if pd.isna(v) else int(v) for v in r.values],
            "c": [None if pd.isna(v) else round(float(v), 3) for v in c.values],
        })

    payload = {
        "generated_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "as_of": latest.strftime("%Y-%m-%d"),
        "rsl_window": RSL_WINDOW,
        "benchmark": BENCHMARK,
        "universe_size": len(tickers),
        "no_data": failed,
        "filled_from_hourly": [str(d) for d in filled],
        "dates": [d.strftime("%Y-%m-%d") for d in days],
        "spy": [round(float(v), 3) for v in spy.reindex(days).values],
        "tickers": records,
    }

    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(ARCHIVE_DIR, exist_ok=True)
    json_path = os.path.join(DATA_DIR, "rsl_data.json")
    with open(json_path + ".tmp", "w") as fh:
        json.dump(payload, fh, separators=(",", ":"))
    os.replace(json_path + ".tmp", json_path)

    table = pd.DataFrame({
        "rank": range(1, len(latest_rsl) + 1),
        "ticker": latest_rsl.index,
        "name": [info.at[t, "Security"] for t in latest_rsl.index],
        "sector": [info.at[t, "GICS Sector"] for t in latest_rsl.index],
        "RSL": latest_rsl.round(4).values,
    })
    table.to_csv(os.path.join(DATA_DIR, "rsl_latest.tsv"), sep="\t", index=False)
    table.to_csv(os.path.join(ARCHIVE_DIR, f"{latest:%Y_%m_%d}_all_RSL.tsv"), sep="\t", index=False)

    print(f"Wrote {json_path} ({os.path.getsize(json_path) / 1e6:.1f} MB), rsl_latest.tsv and the archive copy")
    print("Top 10:", ", ".join(f"{t} {v:.3f}" for t, v in latest_rsl.head(10).items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
