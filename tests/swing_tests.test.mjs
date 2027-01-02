// Swing tests section on the Shadow tab (MJ, 1 Jan 2027).
//
//     node tests/swing_tests.test.mjs [swing_tests.json]
//
// Pulls the section's code out of index.html and checks it: where the section
// sits (straight after Swing's details, open by default) and that the card in
// "All books" comes straight after the existing cards; none of the syntax
// older Android Chrome cannot run; the status line's words; the card for No
// stretched buys appears only once it differs from Swing; the rebuilt view
// first until 20 sessions; the rebuilt and live days joined correctly; the
// monthly table, the trade filters and the CSV download; names escaped; no
// green or red for a book's line; a missing file said in the section with
// the rest of the tab untouched; the warnings (the 17.4% fall, failed runs, a
// failed check, a slow run, a held-back day); and the sw.js VERSION bump. With a real
// swing_tests.json it draws every part from that file too.
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "index.html"), "utf8");
const sw = readFileSync(join(here, "..", "sw.js"), "utf8");
let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("FAIL " + msg); } else console.log("ok   " + msg); };

function slice(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error("not found: " + from);
  return html.slice(a, b);
}
function fn(name) {
  const a = html.indexOf("\nfunction " + name + "(");
  if (a < 0) throw new Error("no function " + name);
  const b = html.slice(a + 1).search(/\n(async )?function |\n\/\/ ─── |\nlet |\nvar |\nconst /);
  return html.slice(a + 1, a + 1 + b);
}
const code = slice("// ─── SWING TESTS (shadow/swing_tests.json", "// ─── end SWING TESTS");
const noComments = code.replace(/\/\/[^\n]*/g, "");

// ── the rules for older Android Chrome, and the names the section uses
ok(!/\?\?/.test(noComments), "no ?? in the section");
ok(!/\?\.[A-Za-z_(\[]/.test(noComments), "no ?. in the section");
ok(!/`/.test(noComments), "no template literals in the section");
ok(!/\.at\(/.test(noComments), "no .at() in the section");
ok(!/\b(let|const)\b|=>/.test(noComments), "var and function only in the section");
ok(!/\basync\b|\bawait\b/.test(noComments), "no async or await in the section");
const names = (noComments.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm) || []).map((s) => s.replace(/^(async\s+)?function\s+/, ""));
ok(names.length > 30 && names.every((n) => /^swt/.test(n) || n === "loadSwingTests"), "every function starts with swt (loadSwingTests to load it)");
const vars = (noComments.match(/^var\s+([A-Za-z_$][\w$]*)/gm) || []).map((s) => s.replace(/^var\s+/, ""));
ok(vars.every((n) => /^_swt|^SWT_/.test(n)), "every top-level name starts with _swt or SWT_");
ok(!/--green|--red/.test(noComments), "no book line or card uses the site's green or red (only shPctCol for a result's sign)");
ok(!/<input[^>]*type=["']?password/i.test(html), "no password field on the page");

// ── where it sits
const shadowTab = slice('<div class="tab-panel" id="tab-shadow">', "<!-- 7. checks -->");
const swingEnd = shadowTab.indexOf("<summary>📊 Swing — performance, trades, sizing and the defensive sleeve</summary>");
const wrapAt = shadowTab.indexOf('<details class="sh-sec" id="swtWrap" open>');
const blendAt = shadowTab.indexOf("<summary>⚖️ Blend, Book C and Book D");
const swingClose = shadowTab.lastIndexOf("</details>", wrapAt);
ok(swingEnd > 0 && wrapAt > swingEnd && blendAt > wrapAt && swingClose > swingEnd,
  "the section comes straight after Swing's details and before Blend, Book C and Book D");
ok(/<details class="sh-sec" id="swtWrap" open>\s*<summary>🧪 Swing tests: new versions against today's Swing<\/summary>/.test(shadowTab),
  "its title is \"🧪 Swing tests: new versions against today's Swing\" and it is open by default");
ok(/id="shScores"><\/div>\s*<!--[^>]*-->\s*<div class="sh-score-grid sh-all-books" id="swtCardsA"><\/div>\s*<div class="swt-status" id="swtStatusA"><\/div>/.test(shadowTab),
  "the paper test card and the status line come straight after the All books cards");
ok(/async function loadShadow\(\) \{\s*loadSwingTests\(\);/.test(html), "loadShadow starts the section's own load first (a missing Swing file never stops it)");
const sec = slice('<details class="sh-sec" id="swtWrap" open>', "<summary>⚖️ Blend, Book C and Book D");
const ids = (sec.match(/\bid="([^"]+)"/g) || []).map((s) => s.slice(4, -1));
ok(ids.length > 30 && ids.every((n) => /^swt/.test(n)), "every id in the section starts with swt");
const siteClasses = ["sh-sec", "section-header", "section-title", "icon", "equity-card", "equity-card-head", "equity-card-title", "sh-legend",
  "equity-chart-wrap", "equity-x-labels", "sh-note", "sh-table-wrap"];
const classes = [].concat(...(sec.match(/\bclass="([^"]+)"/g) || []).map((s) => s.slice(7, -1).split(/\s+/)));
ok(classes.every((c) => /^swt-/.test(c) || siteClasses.indexOf(c) >= 0), "every new class starts with swt- (the rest are the site's own)");
ok(/const VERSION = 'mj-v20';/.test(sw), "sw.js VERSION bumped to mj-v20");
ok(/\.swt-btn \{ min-height: 40px;/.test(html) && /\.swt-sel \{ min-height: 40px;/.test(html) && /\.swt-chk \{[^}]*min-height: 40px;/.test(html),
  "buttons, selects and the checkbox row are at least 40px tall");

// ── run the code with a pretend page
let els = {};
function mkEl(id) {
  const e = { id, textContent: "", innerHTML: "", title: "", style: {}, className: "", disabled: false, attrs: {},
    classList: { _s: {}, contains(c) { return !!this._s[c]; }, toggle(c, on) { this._s[c] = on === undefined ? !this._s[c] : !!on; } },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener() {}, getBoundingClientRect: () => ({ width: 800, left: 0, top: 0 }), offsetWidth: 800,
    getContext: () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } }) };
  return e;
}
function el(id) { if (!els[id]) els[id] = mkEl(id); return els[id]; }
const viewBtns = [mkEl("v1"), mkEl("v2")]; viewBtns[0].attrs["data-v"] = "live"; viewBtns[1].attrs["data-v"] = "rebuilt";
const rangeBtns = ["1M", "3M", "ALL"].map((r) => { const b = mkEl("r" + r); b.attrs["data-r"] = r; return b; });
let fileDoc = null;
const ctx = {
  window: { addEventListener() {}, devicePixelRatio: 1, console: { warn() {} } },
  document: { getElementById: el, querySelectorAll: (q) => (q.indexOf("swtViewBar") >= 0 ? viewBtns : (q.indexOf("swtRangeBar") >= 0 ? rangeBtns : [])),
    createElement: () => mkEl("a"), body: { appendChild() {} }, documentElement: {} },
  getComputedStyle: () => ({ getPropertyValue: () => "" }), console: { warn() {}, log() {} },
  setTimeout: () => 0, clearTimeout() {}, Blob: function () {}, URL: { createObjectURL: () => "", revokeObjectURL() {} },
  Date, Math, JSON, String, Number, Object, Array, isNaN, parseInt, Error, Promise, Proxy,
};
ctx.shGet = (name) => (name === "swing_tests.json" && fileDoc ? Promise.resolve(JSON.parse(JSON.stringify(fileDoc))) : Promise.reject(new Error("HTTP 404")));
vm.createContext(ctx);
vm.runInContext(["shEsc", "shInr", "shPctCol", "shDateShort", "sizeCanvas"].map(fn).join("\n") + "\n" + code +
  "\n;this.__set = function (k, v) { eval(k + ' = v'); }; this.__get = function (k) { return eval(k); };", ctx);
const C = ctx;
function fresh(doc) {
  els = {};
  fileDoc = doc;
  C.__set("_swt", null); C.__set("_swtView", null); C.__set("_swtRange", "ALL");
  C.__set("_swtF", { book: "all", res: "all", why: "all", month: "all", one: false });
  return C.loadSwingTests();
}

// ── a small file, as shadow/swingtests.py writes it
const cols = ["date", "ns_tight", "ns", "swing_fresh", "mc150", "sc250"];
const TC = ["book", "symbol", "sector", "entry_date", "entry_price", "exit_date", "exit_price", "hold_days", "shares", "pnl_pct", "pnl_inr",
  "r_multiple", "exit_reason", "rs_tier", "stop_price", "price_at_run", "booked_vs_run_pct", "in_swing", "books_with_it"];
const trade = (o) => TC.map((c) => (c in o ? o[c] : null));
function fixture() {
  return {
    version: 1, paper_only: true, as_of: "2027-01-06", run_ist: "2027-01-06 14:49", go_live: "2027-01-04", sessions_live: 3,
    show_rebuilt_first: true, capital_inr: 1350000,
    books: [
      { key: "ns_tight", name: "No stretched + tight stop", color: "#f59e0b", tag: "Paper only, did not pass", rules: "r1", research: "x",
        summary: { value: 1377000, return_pct: 2.0, worst_fall_pct: -1.0, current_fall_pct: 0, closed_trades: 2, open_positions: 1 }, monthly: [] },
      { key: "ns", name: "No stretched buys", color: "#a78bfa", tag: "Paper only, passed its backtest", rules: "r2", research: "y",
        summary: { value: 1363500, return_pct: 1.0, worst_fall_pct: -0.5, current_fall_pct: 0, closed_trades: 1, open_positions: 1 }, monthly: [] },
      { key: "swing_fresh", name: "Swing (same start)", color: "#60a5fa", tag: "Paper only, today's Swing rules", rules: "r3", research: "z",
        summary: { value: 1363500, return_pct: 1.0, worst_fall_pct: -0.5, current_fall_pct: 0, closed_trades: 1, open_positions: 1 }, monthly: [] },
    ],
    index: { mc150: { name: "Midcap 150", color: "#f472b6", return_pct: 0.5 }, sc250: { name: "Smallcap 250", color: "#22d3ee" } },
    daily: { cols, rows: [["2027-01-01", 1350000, 1350000, 1350000, 20000, 17000], ["2027-01-04", 1363500, 1350000, 1350000, 20100, 17100],
                          ["2027-01-05", 1370250, 1356750, 1356750, 20200, 17200], ["2027-01-06", 1377000, 1363500, 1363500, 20100, 17000]] },
    rebuilt: { note: "Rebuilt, not counted", start: "2026-11-30", end: "2027-01-01", made_ist: "2027-01-04 14:55",
      daily: { cols, rows: [["2026-11-27", 1350000, 1350000, 1350000, 19000, 16000], ["2026-11-30", 1350000, 1350000, 1350000, 19190, 16100],
                            ["2026-12-31", 1485000, 1417500, 1417500, 19950, 16900], ["2027-01-01", 1485000, 1417500, 1417500, 20000, 17000]] },
      summary: { ns_tight: { return_pct: 10 }, ns: { return_pct: 5 }, swing_fresh: { return_pct: 5 } },
      index: { mc150: { return_pct: 5.26 } }, swing_check: { days: 24, largest_gap_inr: 0, identical: true },
      trades: { cols: TC, rows: [trade({ book: "ns_tight", symbol: "OLD1", entry_date: "2026-12-01", exit_date: "2026-12-10", pnl_pct: 5, pnl_inr: 5000,
        exit_reason: "Closed below 13-day EMA", books_with_it: 3 })] },
      differences: { cols: ["date", "symbol", "kind", "ns_tight", "ns", "swing_fresh", "why"], rows: [["2026-12-02", "OLD2", "buy", "bought", "skipped", "skipped", "w"]] },
      differences_total: 1, heat: { ns_tight: { cols: ["date", "heat_pct", "stocks_pct", "sleeve_pct", "size_mult"], rows: [["2026-12-31", 2.1, 40, 0, 1]] } } },
    heat: { ns_tight: { cols: ["date", "heat_pct", "stocks_pct", "sleeve_pct", "size_mult"], rows: [["2027-01-06", 1.4, 30, 0, 1]] },
            ns: { cols: ["date", "heat_pct", "stocks_pct", "sleeve_pct", "size_mult"], rows: [["2027-01-06", 2.8, 60, 0, 1]] },
            swing_fresh: { cols: ["date", "heat_pct", "stocks_pct", "sleeve_pct", "size_mult"], rows: [["2027-01-06", 2.8, 60, 0, 1]] } },
    positions: { cols: ["book", "symbol", "sector", "entry_date", "entry_price", "shares", "stop", "phase", "price_now", "gain_pct", "value", "days_held", "in_swing"],
      rows: [["ns_tight", "<img src=x>", "IT", "2027-01-05", 100, 10, 96, 1, 104, 4, 1040, 1, true]] },
    trades: { cols: TC, rows: [
      trade({ book: "ns_tight", symbol: "AAA", sector: "Banks, \"Pvt\"", entry_date: "2027-01-04", exit_date: "2027-01-05", pnl_pct: -4.1, pnl_inr: -2800,
        exit_reason: "Stop Loss -4%", stop_price: 96, price_at_run: 95.5, booked_vs_run_pct: 0.52, in_swing: false, books_with_it: 1 }),
      trade({ book: "ns_tight", symbol: "BBB", entry_date: "2027-01-04", exit_date: "2027-01-06", pnl_pct: 8, pnl_inr: 9000, exit_reason: "Closed below 13-day EMA",
        in_swing: true, books_with_it: 3 }),
      trade({ book: "ns", symbol: "BBB", entry_date: "2027-01-04", exit_date: "2027-01-06", pnl_pct: 8, pnl_inr: 9000, exit_reason: "Closed below 13-day EMA",
        in_swing: true, books_with_it: 3 }),
      trade({ book: "swing_fresh", symbol: "BBB", entry_date: "2027-01-04", exit_date: "2027-01-06", pnl_pct: 8, pnl_inr: 9000, exit_reason: "Closed below 13-day EMA",
        in_swing: true, books_with_it: 3 }),
    ] },
    differences: { cols: ["date", "symbol", "kind", "ns_tight", "ns", "swing_fresh", "why"],
      rows: [["2027-01-05", "AAA", "sell", "sold: stop (-4.1%)", "kept it", "did not hold it", "No stretched + tight stop sold it; No stretched buys kept it"]] },
    differences_total: 1,
    stretched: { limit_pct: 9, now_pct: 2.13, now_as_of: "2027-01-06", today_stretched: false, spells: [], spells_done: 0, spells_needed: 3, in_spell: false, stretched_days: 0 },
    check: { ok: true, same_as_swing_fresh_so_far: true, first_stretched_day: null },
    behaviour: { trades: 2, need: 40, rows: [{ key: "win_rate", label: "Win rate", low: 22.5, high: 52.5, middle: 37.5, now: 50 },
      { key: "avg_result", label: "Average result per trade (before charges)", low: -1.5, high: 5.5, middle: 1.3, now: 1.95 },
      { key: "stop_share", label: "Share of trades closed by the stop", low: 25, high: 65, middle: 47.5, now: 50 }], source: "s" },
    judging: { ns_tight: { trades: 2, trades_needed: 200, months: 0.1, months_needed: 18, alarm_fall_pct: 17.4, current_fall_pct: 0, worst_fall_pct: -1,
      alarm: false, stop_booked_vs_run_pct: 0.52 },
      ns: { spells_done: 0, spells_needed: 3, skipped_buys: 0, skipped_buys_still_open: 0, skipped_avg_pct: null, other_avg_pct: 8, worst_fall_pct: -0.5, swing_worst_fall_pct: -0.5 },
      luck: "Even if the backtest edge is real, luck decides a lot in the short run." },
    stop_touches: { cols: [], rows: [] }, health: { last_ok_ist: "2027-01-06 14:49", consecutive_failures: 0, last_failure_ist: null, last_run_s: 42, limit_s: 300 },
  };
}

// 1. a missing file: said in the section, nothing else drawn
await fresh(null);
ok(el("swtMissing").style.display === "block" && /not available yet/.test(el("swtMissing").innerHTML) && /rest of the Shadow tab is not affected/.test(el("swtMissing").innerHTML) &&
   el("swtParts").style.display === "none" && el("swtCardsA").innerHTML === "" && el("swtStatusA").innerHTML === "",
  "a missing file is said in the section; no parts, no card, no status line");

// 2. the whole section from the small file
const F = fixture();
await fresh(F);
ok(el("swtParts").style.display === "block" && el("swtMissing").style.display === "none", "with the file: the parts are drawn");
ok(C.__get("_swtView") === "rebuilt", "the rebuilt view comes first until 20 sessions");
const strip = el("swtStatusA").innerHTML.replace(/<[^>]+>/g, "");
ok(strip === "No stretched buys: same as Swing so far. Stretched spells: 0 of 3. Midcap 150 is now +2.1% from its 50-day EMA (limit +9%) on 6 Jan.",
  "the status line: " + strip);
ok(/No stretched \+ tight stop/.test(el("swtCardsA").innerHTML) && /Paper only, did not pass/.test(el("swtCardsA").innerHTML) &&
   !/No stretched buys/.test(el("swtCardsA").innerHTML), "All books: one card for No stretched + tight stop, labelled Paper only, did not pass");
ok(/Paper only/.test(el("swtTop").innerHTML) && /Prices as of 6 Jan 2027/.test(el("swtTop").innerHTML) && /Go-live 4 Jan 2027/.test(el("swtTop").innerHTML),
  "the top says Paper only, the prices' date and the go-live date");
ok(el("swtWarns").innerHTML === "", "no warnings on a good day");
ok(viewBtns[1].classList.contains("active") && !viewBtns[0].classList.contains("active") && rangeBtns[2].classList.contains("active"),
  "the view and range buttons show the choice");

// the rebuilt and live days joined: from go-live each book moves by its live book's own change
const rows = C.swtViewRows();
ok(rows.length === 7 && rows[3].date === "2027-01-01" && !rows[3].live && rows[4].live && Math.abs(rows[6].ns_tight - 1485000 * 1377000 / 1350000) < 1e-6 &&
   rows[6].mc150 === 20100, "rebuilt view: 4 rebuilt days then 3 live days, the live part chained onto the rebuilt value, index closes as they are");
const reb = C.swtLines(rows, false);
ok(reb.length === 5 && reb.every((s) => Math.abs(s.vals[0] - 100) < 1e-9) && reb.filter((s) => s.index).length === 2,
  "five lines, every one 100 on the same day, the two indices marked as index lines");
const dd = C.swtLines(rows, true);
ok(dd.every((s) => s.vals.every((v) => v === null || v <= 1e-9)) && Math.abs(dd[3].vals[6] - (20100 / 20200 - 1) * 100) < 1e-9, "fall from the peak");
ok(reb.map((s) => s.color).join() === "#f59e0b,#a78bfa,#60a5fa,#f472b6,#22d3ee", "one fixed colour per line, from the file");
const months = C.swtMonthRows();
ok(months.length === 3 && months[0].month === "2026-11" && months[1].month === "2026-12" && months[2].month === "2027-01" &&
   Math.abs(months[1].ns_tight - (1485000 / 1350000 - 1) * 100) < 1e-9 && Math.abs(months[2].ns_tight - (1485000 * 1377000 / 1350000 / 1485000 - 1) * 100) < 1e-9 &&
   months[2].part === "rebuilt + live" && months[2].latest && months[0].first, "monthly returns from the last value of the month before");
C.__set("_swtRange", "1M");
ok(C.swtCut(rows)[0].date === "2026-12-31" || C.swtCut(rows)[0].date === "2026-11-30", "the 1M range keeps the last month (and the day before it)");
C.__set("_swtRange", "ALL");

// cards, positions, trades, differences, heat, behaviour, judging
ok(/No stretched \+ tight stop/.test(el("swtCards").innerHTML) && /Midcap 150/.test(el("swtCards").innerHTML) && /\+10\.00%/.test(el("swtCards").innerHTML),
  "result cards: one per book and the Midcap 150, the rebuilt numbers in the rebuilt view");
ok(!/<img src=x>/.test(el("swtPositions").innerHTML) && /&lt;img src=x&gt;/.test(el("swtPositions").innerHTML), "open positions: names escaped");
ok(/Swing holds it too/.test(el("swtPositions").innerHTML) && /sh-cards sh-mob/.test(el("swtPositions").innerHTML), "open positions: Swing column and phone cards");
ok(C.swtFiltered().length === 5 && /OLD1/.test(el("swtTrades").innerHTML) && /rebuilt/.test(el("swtTrades").innerHTML), "rebuilt view: rebuilt and live trades");
ok(/95\.50|₹96|Price at the run/.test(el("swtTrades").innerHTML) && /\(\+0\.52%\)/.test(el("swtTrades").innerHTML),
  "a stop sale shows the price at the run and how far the booked price was from it");
C.swtSetF("one", true);
ok(C.swtFiltered().map((t) => t.symbol).join() === "AAA", "filter: only in one book");
C.swtSetF("one", false); C.swtSetF("res", "win");
ok(C.swtFiltered().every((t) => t.pnl_inr > 0) && C.swtFiltered().length === 4, "filter: wins");
C.swtSetF("res", "all"); C.swtSetF("book", "ns");
ok(C.swtFiltered().length === 1 && C.swtFiltered()[0].book === "ns", "filter: book");
C.swtSetF("book", "all"); C.swtSetF("why", "Stop");
ok(C.swtFiltered().length === 1 && C.swtFiltered()[0].symbol === "AAA", "filter: exit reason");
C.swtSetF("why", "all"); C.swtSetF("month", "2026-12");
ok(C.swtFiltered().length === 1 && C.swtFiltered()[0].symbol === "OLD1", "filter: exit month");
C.swtSetF("month", "all");
const csv = C.swtCsv(C.swtFiltered());
const lines = csv.trim().split("\r\n");
ok(lines[0] === "part,book,symbol,sector,entry_date,entry_price,exit_date,exit_price,hold_days,shares,pnl_pct,pnl_inr,r_multiple,exit_reason,rs_tier,stop_price,price_at_run,booked_vs_run_pct,in_swing,books_with_it" &&
   lines.length === 6 && csv.indexOf('"Banks, ""Pvt"""') > 0 && csv.indexOf("No stretched + tight stop") > 0, "CSV: header, one line a trade, commas and quotes escaped, book names");
ok(/Download CSV/.test(el("swtFilters").innerHTML) && /Only in one book/.test(el("swtFilters").innerHTML), "the filter row has Download CSV and Only in one book");
ok(/OLD2/.test(el("swtDiffs").innerHTML) && /AAA/.test(el("swtDiffs").innerHTML), "where they differed: rebuilt and live rows");
ok(/Heat \(open risk\)/.test(el("swtHeatTbl").innerHTML) && /2\.8%/.test(el("swtHeatTbl").innerHTML), "heat and money used: the latest day per book");
ok(/2 of 40 closed trades so far/.test(el("swtBehaviour").innerHTML) && /after 40 trades/.test(el("swtBehaviour").innerHTML) &&
   /22\.5% to 52\.5%/.test(el("swtBehaviour").innerHTML) && /-1\.5% to \+5\.5%/.test(el("swtBehaviour").innerHTML), "behaviour: ranges shown, no verdict before 40 trades");
const J = el("swtJudging").innerHTML;
ok(/2 of 200/.test(J) && /0\.1 of 18/.test(J) && /0 of 3/.test(J) && /17\.4%/.test(J) && /luck decides a lot/.test(J) && /\(so far \+0\.52%\)/.test(J),
  "judging: progress of 200 trades, 18 months and 3 spells, the 17.4% rule, the luck note");

// live view
C.swtSetView("live");
ok(C.__get("_swtView") === "live" && C.swtViewRows().length === 4 && C.swtFiltered().length === 4 && !/OLD1/.test(el("swtTrades").innerHTML),
  "the live view: only the counted days and trades");
ok(/\+2\.00%/.test(el("swtCards").innerHTML), "the live view: the cards show the live numbers");

// 3. No stretched buys gets its own card once it differs from Swing; the warnings
const G = fixture();
G.check = { ok: true, same_as_swing_fresh_so_far: false, first_stretched_day: "2027-01-05" };
G.show_rebuilt_first = false;
G.judging.ns_tight.alarm = true; G.judging.ns_tight.worst_fall_pct = -18;
G.health = { consecutive_failures: 2, last_failure_ist: "2027-01-06 14:50", last_run_s: 250, limit_s: 300 };
await fresh(G);
ok(/No stretched buys/.test(el("swtCardsA").innerHTML) && /different from Swing since its first stretched day \(5 Jan\)/.test(el("swtStatusA").innerHTML),
  "No stretched buys gets its own card once it differs from Swing");
ok(C.__get("_swtView") === "live", "after 20 sessions the live view comes first");
const W = el("swtWarns").innerHTML;
ok(/more than 17\.4% from its peak/.test(W) && /stop and ask MJ/.test(W), "the 17.4% fall: stop and ask MJ");
ok(/The last run failed \(2027-01-06 14:50 IST\)/.test(W) && /last good file/.test(W), "failed runs: the page says it shows the last good file");
ok(/250 seconds of its 5-minute limit/.test(W), "a slow run is flagged before it reaches the limit");
const H = fixture();
H.check = { ok: false, warning: "No stretched buys differs before the first stretched day" };
await fresh(H);
ok(/Check failed/.test(el("swtWarns").innerHTML) && /CHECK/.test(el("swtStatusA").innerHTML), "a failed check is shown in the section and the status line");
const HD = fixture();
HD.held = { since: "2027-01-06", days: ["2027-01-06"], as_of: "2027-01-06", reasons: ["No stretched + tight stop: 1 closed trade changed (AAA <b>x</b> — gone)"] };
await fresh(HD);
const WH = el("swtWarns").innerHTML;
ok(/Held back on 6 Jan 2027<\/b>: the new replay changed the past/.test(WH) && /Reason: No stretched \+ tight stop: 1 closed trade changed/.test(WH) &&
   /&lt;b&gt;x&lt;\/b&gt;/.test(WH) && /last good file, with prices as of/.test(WH) && !/Telegram/.test(WH),
  "a held day: the section says held back, with the date and the reason (escaped)");
ok(/HELD/.test(el("swtStatusA").innerHTML) && /not updated on 6 Jan 2027/.test(el("swtStatusA").innerHTML), "a held day: the status line in All books says so");
HD.held.days = ["2027-01-06", "2027-01-07"];
await fresh(HD);
ok(/Held back on 6 Jan 2027 and 7 Jan 2027<\/b> \(2 days in a row\)/.test(el("swtWarns").innerHTML) && /One Telegram notice has gone out/.test(el("swtWarns").innerHTML),
  "two held days in a row: both dates, and the Telegram notice mentioned");
HD.held = null;
await fresh(HD);
ok(!/Held back/.test(el("swtWarns").innerHTML) && !/HELD/.test(el("swtStatusA").innerHTML), "nothing held: no held warning");
const E = fixture();
E.daily = null; E.sessions_live = 0; E.as_of = null; E.books.forEach((b) => { b.summary = {}; });
E.trades = { cols: TC, rows: [] }; E.positions = { cols: [], rows: [] }; E.differences = { cols: [], rows: [] }; E.heat = {};
await fresh(E);
ok(C.__get("_swtView") === "rebuilt" && /Paper test/.test(el("swtCardsA").innerHTML) && /Rebuilt since 15 Sep: \+10\.00%/.test(el("swtCardsA").innerHTML) &&
   /Prices as of 1 Jan 2027/.test(el("swtTop").innerHTML), "before the first live run: the rebuilt history, and the card says so");
C.swtSetView("live");
ok(/start at go-live/.test(el("swtPositions").innerHTML) && /live books start at go-live/.test(el("swtTrades").innerHTML), "before the first live run: the live view says when it starts");
const E2 = fixture(); E2.rebuilt = null;
await fresh(E2);
ok(C.__get("_swtView") === "live" && viewBtns[1].disabled === true, "no rebuilt history: the live view, the rebuilt button off");

// 4. a real file, if given
const real = process.argv[2];
if (real && existsSync(real)) {
  const doc = JSON.parse(readFileSync(real, "utf8"));
  await fresh(doc);
  const s2 = el("swtStatusA").innerHTML.replace(/<[^>]+>/g, "");
  ok(el("swtParts").style.display === "block" && /^No stretched buys: (same as Swing so far|different from Swing)/.test(s2) &&
     /Stretched spells: \d of 3\. Midcap 150 is now [+-]?\d+\.\d% from its 50-day EMA \(limit \+9%\)/.test(s2), "real file: " + s2);
  const nT = (doc.trades ? doc.trades.rows.length : 0) + (C.__get("_swtView") === "rebuilt" && doc.rebuilt ? doc.rebuilt.trades.rows.length : 0);
  ok(C.swtFiltered().length === nT, "real file: every trade listed (" + nT + ")");
  ok(C.swtLines(C.swtViewRows(), false).every((s) => Math.abs(s.vals.find((v) => v !== null) - 100) < 1e-9), "real file: every line starts at 100");
  C.swtSetView(C.__get("_swtView") === "rebuilt" ? "live" : "rebuilt");
  ok(el("swtParts").style.display === "block", "real file: the other view draws too");
}

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
