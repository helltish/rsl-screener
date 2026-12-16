"use strict";

/* ---------- pure logic (no DOM) ---------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate(iso) {            // "2026-07-23" -> "23 Jul 2026"
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function calendarDays(isoA, isoB) {
  return Math.round((Date.parse(isoB + "T00:00:00Z") - Date.parse(isoA + "T00:00:00Z")) / 86400000);
}

function parseTickers(text) {      // "aapl, brk.b  msft" -> ["AAPL", "BRK-B", "MSFT"]
  const out = [];
  for (const raw of text.toUpperCase().split(/[\s,;]+/)) {
    const t = raw.trim().replace(/\./g, "-");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/* Most recent stretch inside the top N, walking back from the latest day -
   same algorithm as RSL_ranking.py's top25_history(), with N variable. */
function streak(r, n) {
  const last = r.length - 1;
  const inTop = (i) => r[i] > 0 && r[i] <= n;
  let phase, entry = null, exit = null, td = 0;
  if (inTop(last)) { phase = "current"; entry = last; td = 1; } else { phase = "waiting"; }
  for (let i = last - 1; i >= 0; i--) {
    const inn = inTop(i);
    if (phase === "current") {
      if (inn) { entry = i; td++; } else return { status: "current", entry, exit, td };
    } else if (phase === "waiting") {
      if (inn) { exit = i + 1; entry = i; td = 1; phase = "past"; }
    } else {
      if (inn) { entry = i; td++; } else return { status: "past", entry, exit, td };
    }
  }
  const status = { current: "censored_current", waiting: "never", past: "censored_past" }[phase];
  return { status, entry, exit, td };
}

/* One table row per ticker, in the JSON's order (ranked best-first, unranked last). */
function buildRows(data, n) {
  const dates = data.dates, spy = data.spy, last = dates.length - 1;
  return data.tickers.map((tk) => {
    const rank = tk.r[last] || null;
    const s = streak(tk.r, n);
    const row = {
      ticker: tk.t, name: tk.n, sector: tk.s, rank, rsl: tk.rsl,
      tdays: 0, cdays: 0, abs: null, rel: null, enter: "never", exit: "never",
    };
    if (s.status === "never") return row;
    const end = (s.status === "current" || s.status === "censored_current") ? last : s.exit;
    row.tdays = s.td;
    row.cdays = calendarDays(dates[s.entry], dates[end]);
    const c0 = tk.c[s.entry], c1 = tk.c[end];
    if (c0 && c1) {
      row.abs = (c1 / c0 - 1) * 100;
      row.rel = row.abs - (spy[end] / spy[s.entry] - 1) * 100;
    }
    row.enter = fmtDate(dates[s.entry]) + (s.status.startsWith("censored") ? "*" : "");
    row.exit = (s.status === "past" || s.status === "censored_past") ? fmtDate(dates[end]) : "-";
    return row;
  });
}

/* Hold/swap verdict per held ticker + replacement suggestions: every held ticker
   outside the top N (or without a rank) is sold and replaced by the best-ranked
   ticker not already held - the strategy's own replacement rule. */
function analyse(rows, held, n) {
  const byTicker = new Map(rows.map((r) => [r.ticker, r]));
  const positions = held.map((t) => {
    const row = byTicker.get(t) || null;
    let verdict, reason;
    if (!row) { verdict = "SWAP"; reason = "not in the S&P 500 list / no data"; }
    else if (!row.rank) { verdict = "SWAP"; reason = "no RSL rank today"; }
    else if (row.rank > n) { verdict = "SWAP"; reason = `rank ${row.rank} is outside the top ${n}`; }
    else { verdict = "HOLD"; reason = `${n - row.rank} rank(s) of room`; }
    return { ticker: t, row, verdict, reason, buy: null };
  });
  const heldSet = new Set(held);
  const candidates = rows.filter((r) => r.rank && !heldSet.has(r.ticker));
  let k = 0;
  for (const p of positions) {
    if (p.verdict === "SWAP" && k < candidates.length) p.buy = candidates[k++];
  }
  return positions;
}

/* ---------- DOM ---------- */

if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const STORE = "rsl-screener-inputs";
  let DATA = null;
  let lastRows = [];

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const pct = (v) => v === null ? "" : `<span class="${v >= 0 ? "pos" : "neg"}">${v >= 0 ? "+" : ""}${v.toFixed(2)}%</span>`;
  const num = (v, d) => v === null || v === undefined ? "" : v.toFixed(d);

  function loadInputs() {
    const hash = new URLSearchParams(location.hash.slice(1));
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORE) || "{}"); } catch (e) { /* storage blocked */ }
    $("tickers").value = hash.get("tickers") ?? saved.tickers ?? "";
    $("topn").value = hash.get("top") ?? saved.top ?? 25;
  }

  function saveInputs(tickers, top) {
    try { localStorage.setItem(STORE, JSON.stringify({ tickers, top })); } catch (e) { /* storage blocked */ }
    const p = new URLSearchParams({ tickers, top });
    history.replaceState(null, "", "#" + p.toString());
  }

  function topN() {
    const v = parseInt($("topn").value, 10);
    return Number.isFinite(v) && v >= 1 ? v : 25;
  }

  const COLS = ["Rank", "Ticker", "Name", "Sector", "RSL", "Days in top N", "Cal. days in top N",
                "Abs. perf.", "Rel. perf. vs SPY", "Entered top N", "Left top N"];

  function rowCells(r) {
    return `<td>${r.rank ?? "–"}</td><td class="l"><b>${esc(r.ticker)}</b></td>`
      + `<td class="l name" title="${esc(r.name)}">${esc(r.name)}</td><td class="l">${esc(r.sector)}</td>`
      + `<td>${num(r.rsl, 4)}</td><td>${r.tdays}</td><td>${r.cdays}</td>`
      + `<td>${pct(r.abs)}</td><td>${pct(r.rel)}</td><td>${r.enter}</td><td>${r.exit}</td>`;
  }

  function render() {
    if (!DATA) return;
    const n = topN();
    const tickerText = $("tickers").value;
    saveInputs(tickerText, n);
    const held = parseTickers(tickerText);
    const rows = buildRows(DATA, n);
    lastRows = rows;
    const positions = analyse(rows, held, n);
    const label = (s) => s.replace(/top N/g, `top ${n}`);

    // --- summary
    const swaps = positions.filter((p) => p.verdict === "SWAP");
    let html = "";
    if (!held.length) {
      html = `<p class="muted">Enter your tickers above to see their status.</p>`;
    } else if (!swaps.length) {
      html = `<p>All ${held.length} position(s) are inside the top ${n} – <b>no swaps needed</b>.</p>`;
    } else {
      html = `<p>${swaps.length} of ${held.length} position(s) to swap:</p>`;
      for (const p of swaps) {
        html += p.buy
          ? `<p class="swap-line">Sell ${esc(p.ticker)} (${esc(p.reason)}) → buy ${esc(p.buy.ticker)} (rank ${p.buy.rank}, RSL ${p.buy.rsl.toFixed(4)})</p>`
          : `<p class="swap-line">Sell ${esc(p.ticker)} (${esc(p.reason)}) → no replacement available</p>`;
      }
      const deep = swaps.filter((p) => p.buy && p.buy.rank > n);
      if (deep.length) {
        html += `<p class="warn">You hold more tickers than fit inside the top ${n}: ${deep.map((p) => esc(p.buy.ticker)).join(", ")}
          would itself be outside the top ${n}. Consider a larger "top" value or fewer positions.</p>`;
      }
    }
    $("summary").innerHTML = html;

    // --- my positions
    $("mine").querySelector("thead").innerHTML = "<tr>" + ["Status", "Ticker", "Rank", "RSL", "Reason",
      label("Days in top N"), label("Cal. days in top N"), "Abs. perf.", "Rel. perf. vs SPY",
      label("Entered top N"), label("Left top N"), "Suggested buy"].map((c, i) =>
      `<th class="${i === 1 || i === 4 || i === 11 ? "l" : ""}">${c}</th>`).join("") + "</tr>";
    $("mine").querySelector("tbody").innerHTML = positions.map((p) => {
      const r = p.row;
      const badge = `<span class="badge ${p.verdict === "HOLD" ? "hold" : "swap"}">${p.verdict}</span>`;
      const buy = p.buy ? `<b>${esc(p.buy.ticker)}</b> <span class="muted">(rank ${p.buy.rank})</span>` : "";
      if (!r) return `<tr class="out"><td>${badge}</td><td class="l"><b>${esc(p.ticker)}</b></td><td>–</td><td></td>`
        + `<td class="l">${esc(p.reason)}</td><td colspan="6"></td><td class="l">${buy}</td></tr>`;
      return `<tr class="${p.verdict === "HOLD" ? "held" : "out"}"><td>${badge}</td><td class="l"><b>${esc(p.ticker)}</b></td>`
        + `<td>${r.rank ?? "–"}</td><td>${num(r.rsl, 4)}</td><td class="l">${esc(p.reason)}</td>`
        + `<td>${r.tdays}</td><td>${r.cdays}</td><td>${pct(r.abs)}</td><td>${pct(r.rel)}</td>`
        + `<td>${r.enter}</td><td>${r.exit}</td><td class="l">${buy}</td></tr>`;
    }).join("");

    // --- full table
    const holdSet = new Set(positions.filter((p) => p.verdict === "HOLD").map((p) => p.ticker));
    const outSet = new Set(swaps.map((p) => p.ticker));
    const buySet = new Set(swaps.filter((p) => p.buy).map((p) => p.buy.ticker));
    $("full").querySelector("thead").innerHTML = "<tr>" + COLS.map((c, i) =>
      `<th class="${i >= 1 && i <= 3 ? "l" : ""}">${label(c)}</th>`).join("") + "</tr>";
    $("full").querySelector("tbody").innerHTML = rows.map((r) => {
      const cls = [holdSet.has(r.ticker) ? "held" : outSet.has(r.ticker) ? "out" : buySet.has(r.ticker) ? "buy" : "",
                   r.rank === n ? "cutoff" : ""].join(" ").trim();
      return `<tr class="${cls}">${rowCells(r)}</tr>`;
    }).join("");
  }

  function downloadTsv() {
    const n = topN();
    const head = ["rank", "ticker", "name", "sector", "RSL", `trading_days_in_top_${n}`, `calendar_days_in_top_${n}`,
                  "absolute_performance_since_in_top", "relative_performance_since_in_top", `enter_top${n}`, `exit_top${n}`];
    const lines = [head.join("\t")].concat(lastRows.map((r) => [r.rank ?? "", r.ticker, r.name, r.sector,
      r.rsl === null ? "" : r.rsl.toFixed(4), r.tdays, r.cdays, r.abs === null ? "" : r.abs.toFixed(2),
      r.rel === null ? "" : r.rel.toFixed(2), r.enter, r.exit].join("\t")));
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/tab-separated-values" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${DATA.as_of.replace(/-/g, "_")}_all_RSL_top${n}.tsv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  loadInputs();
  $("tickers").addEventListener("input", render);
  $("topn").addEventListener("input", render);
  $("download").addEventListener("click", downloadTsv);

  fetch("data/rsl_data.json", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((data) => {
      DATA = data;
      const ageDays = calendarDays(data.as_of, new Date().toISOString().slice(0, 10));
      const info = $("data-info");
      info.textContent = `Ranking based on the close of ${fmtDate(data.as_of)} · ${data.tickers.filter((t) => t.rsl !== null).length} `
        + `of ${data.universe_size} S&P 500 tickers ranked · generated ${data.generated_utc}`;
      if (ageDays > 4) {
        info.textContent += ` · WARNING: data is ${ageDays} days old – check the GitHub Actions run.`;
        info.classList.add("stale");
      }
      render();
    })
    .catch((err) => { $("data-info").textContent = `Could not load data/rsl_data.json (${err.message}).`; });
}

if (typeof module !== "undefined") module.exports = { parseTickers, streak, buildRows, analyse, fmtDate };
