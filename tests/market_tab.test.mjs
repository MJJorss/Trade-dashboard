// Market tab (MJ, 31 Dec 2026).
//
//     node tests/market_tab.test.mjs [market.json, or a trade-dashboard-data checkout]
//
// Pulls the Market tab's code out of index.html and checks it: the banner line
// and the tab's headline numbers say what market.json's `summary` says (worked
// out once by market_weather.py in trade-alerts); the Leading list's left and
// joined counts the page works out from the rows agree with the summary, and
// before - left + joined = now; a missing gate day reads "Not recorded", never
// "Closed"; the date check marks a file more than 4 calendar days old (India
// time) as out of date; names are escaped; the history table highlights
// today's band; and none of the syntax older Android Chrome cannot run. With a
// real market.json it runs the same agreement checks on that file.
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "index.html"), "utf8");
let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("FAIL " + msg); } else console.log("ok   " + msg); };

function slice(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error("not found: " + from);
  return html.slice(a, b);
}
const code = slice("// ─── MARKET TAB (market.json", "// ─── end MARKET TAB");
const noComments = code.replace(/\/\/[^\n]*/g, "");
ok(!/\?\?/.test(noComments), "no ?? in the Market tab");
ok(!/\?\.[A-Za-z_(\[]/.test(noComments), "no ?. in the Market tab");
ok(!/`/.test(noComments), "no template literals in the Market tab");
ok(!/\.at\(/.test(noComments), "no .at() in the Market tab");
ok(!/\b(let|const)\b|=>/.test(noComments), "var and function only in the Market tab");
const names = (noComments.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm) || []).map((s) => s.replace(/^(async\s+)?function\s+/, ""));
ok(names.length > 20 && names.every((n) => /^mk/.test(n) || n === "loadMarket"), "every function starts with mk (loadMarket as asked)");
const vars = (noComments.match(/^var\s+([A-Za-z_$][\w$]*)/gm) || []).map((s) => s.replace(/^var\s+/, ""));
ok(vars.every((n) => /^_?mk|^MK_/i.test(n)), "every top-level name starts with mk");
// ids and classes the tab adds
const panel = slice('<div class="tab-panel" id="tab-market">', '<div class="tab-panel" id="tab-fcis">');
const ids = (panel.match(/\bid="([^"]+)"/g) || []).map((s) => s.slice(4, -1));
ok(ids.length > 20 && ids.every((n) => n === "tab-market" || /^mk/.test(n)), "every id in the tab starts with mk");
const classes = [].concat(...(panel.match(/\bclass="([^"]+)"/g) || []).map((s) => s.slice(7, -1).split(/\s+/)));
ok(classes.every((c) => /^mk-/.test(c) || c === "tab-panel" || c === "notice"), "every new class in the tab starts with mk- (tab-panel and notice are the site's own)");
const tabs = (slice('<nav class="nav" id="mainNav">', "</nav>").match(/switchTab\('([a-z]+)'/g) || []).map((s) => s.slice(11, -1));
ok(tabs[0] === "radar" && tabs[1] === "market" && tabs.length === 13 && /class="tab-btn active" onclick="switchTab\('radar'/.test(html),
  "Market is the second of 13 tabs, straight after Radar; the site still opens on Radar");
ok(/<button class="mk-strip" id="mkStrip" type="button"/.test(html), "the banner line is a real button");
ok(/loadRadar\(\),\s*loadMarket\(\)/.test(html), "loadMarket() is in the allSettled list");
ok(/market\.json<\/span> → Market tab/.test(slice('id="tab-config"', "shadow/*.json")), "the Config tab lists market.json");
ok(!/<input[^>]*type=["']?password/i.test(html) && !/type\s*=\s*['"]password/.test(noComments), "no password field on the page");

// ── run the code with a pretend page
const els = {};
function el(id) {
  if (!els[id]) els[id] = { id, textContent: "", innerHTML: "", title: "", style: {}, className: "", value: "", min: 0, max: 0,
    classList: { contains: () => false, toggle: () => {} }, setAttribute() {}, getAttribute: () => null,
    addEventListener() {}, querySelectorAll: () => [], children: [] };
  return els[id];
}
const ctx = {
  window: { matchMedia: () => ({ matches: false }), addEventListener() {}, devicePixelRatio: 1 },
  document: { createElement: () => ({ getContext: () => ({}) }), getElementById: (id) => (id === "mkPlay" ? null : el(id)),
    querySelectorAll: () => [], addEventListener() {}, documentElement: {}, hidden: false },
  ghFetch: () => Promise.reject(new Error("no network")), console: { warn() {}, log() {} },
  requestAnimationFrame: () => 0, cancelAnimationFrame() {}, getComputedStyle: () => ({ getPropertyValue: () => "" }),
  Date, Math, JSON, String, Number, isFinite, isNaN, parseInt, Error,
};
vm.createContext(ctx);
vm.runInContext(code, ctx);
const { mkEsc, mkDate, mkAgeDays, mkSigned, mkPct, mkBand, mkPrepare, mkStripText, mkGateWord, mkNowHTML, mkMonthText,
        mkLeadMoves, mkRenderStrip, mkHist, mkItem, mkRamp } = ctx;

// ── helpers
ok(mkDate("2026-12-29") === "29 Dec" && mkDate("2026-12-29", true) === "Tue 29 Dec" && mkDate("2026-12-29", false, true) === "29 Dec 2026",
  "dates: 29 Dec, Tue 29 Dec, 29 Dec 2026");
ok(mkSigned(-2.34, 1) === "−2.3" && mkSigned(1.25, 1) === "+1.3" && mkSigned(0.04, 1) === "0.0" && mkSigned(null, 1) === "—", "signed figures");
ok(mkEsc('<img src=x onerror="a">&') === "&lt;img src=x onerror=&quot;a&quot;&gt;&amp;", "names are escaped");
ok(!/<img/.test(mkItem({ n: "<img src=x>", w: 1.2 }, "red", "<b>sub</b>")), "a list row escapes the name and the sector");
ok(mkBand(60) === "clear" && mkBand(59.9) === "cloudy" && mkBand(40) === "cloudy" && mkBand(39.9) === "rain" &&
   mkBand(25) === "rain" && mkBand(24.9) === "heavy", "weather bands: 60 / 40 / 25");
ok(mkGateWord(null) === "Not recorded" && mkGateWord(undefined) === "Not recorded" && mkGateWord(false) === "Closed" &&
   mkGateWord(true) === "Open", "a missing gate day reads Not recorded, never Closed");
// India time: 30 Dec 23:00 UTC is 31 Dec 04:30 in India
const t = Date.UTC(2026, 11, 30, 23, 0);
ok(mkAgeDays("2026-12-30", t) === 1 && mkAgeDays("2026-12-27", t) === 4 && mkAgeDays("2026-12-26", t) === 5,
  "age in calendar days, India time (4 days old is fine, 5 is out of date)");
ok(mkAgeDays("2026-12-30", Date.UTC(2026, 11, 30, 18, 0)) === 0, "30 Dec 23:30 in India: 0 days old");
// Daylight: the middle of the map is light
const day = mkRamp([248, 250, 252], [255, 255, 255], [22, 163, 74], [220, 38, 38]);
const mid = day.ramp[3][1];
ok(day.light && (0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2]) / 255 > 0.9, "Daylight: the middle of the map is light");
const dark = mkRamp([10, 14, 26], [17, 24, 39], [34, 197, 94], [239, 68, 68]);
ok(!dark.light && (0.2126 * dark.ramp[3][1][0] + 0.7152 * dark.ramp[3][1][1]) / 255 < 0.3, "dark themes: the middle of the map is dark");

// ── a small market.json, its summary worked out by hand as market_weather.py does
const fx = {
  date: "2026-12-30",
  days: ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30"],
  order: ["Banking", "IT", "Others"],
  stocks: [
    ["AAA", 0, [5, 5, 5, 5, 5, 5, 5], "2222222", 3.1, ""],
    ["BBB", 0, [5, 5, 5, 5, 5, 5, -3], "2222221", -6.2, ""],
    ["CCC", 1, [-5, -5, -5, -5, -5, -5, 8], "1111112", 7.4, ""],
    ["DDD", 1, [-2, -2, -2, -2, -2, -2, -2], "-000000", -1.0, ""],
    ["E<x>", 2, [-1, -1, -1, -1, -1, -1, -1], "000000-", 0, "Textiles"],
  ],
  mc: [100, 101, 102, 103, 104, 105, 98], ma: [99, 99.5, 100, 100.5, 101, 101.5, 102],
  gate: [true, null, false, true, true, null, false], members: 6, history: null,
  summary: {
    date: "2026-12-30", date_5: "2026-12-22", weather: "Cloudy", spread: "scattered", direction: "steady",
    headline: "Cloudy, scattered showers, steady", stocks: 5, members: 6, above: 40.0, above_5: 40.0, change: 0.0,
    weak_sectors: 1, sectors: 3,
    leading: { before: 2, now: 2, left: 1, joined: 1, of: 4, from: "2026-12-22", to: "2026-12-30", all_now: 2 },
    gate: false, index_vs_ma: -3.9,
    month: { from: "2026-12-21", to: "2026-12-30", index_change: -2.0, above_from: 40.0, above_to: 40.0 },
  },
};
const d = mkPrepare(JSON.parse(JSON.stringify(fx)));
ok(d.N === 7 && d.S.length === 5 && d.secs.length === 3 && d.msecs.length === 3, "rows decoded: 7 days, 5 stocks, 3 sectors");
ok(d.S[1].g[6] === -0.3 && d.S[2].g[6] === 0.8 && isNaN(d.S[3].l[0]) && d.S[3].l[1] === 0 && isNaN(d.S[4].l[6]),
  "gaps in tenths, '-' means no list that day");
let threw = 0;
try { mkPrepare({ days: fx.days }); } catch (e) { threw++; }
try { mkPrepare(Object.assign({}, fx, { mc: fx.mc.slice(1) })); } catch (e) { threw++; }
ok(threw === 2, "a broken file is refused (the tab then says so)");
ok(mkStripText(d.summary) === "Cloudy, scattered · 40% above 21-day · 1 left / 1 joined · 30 Dec", "banner line from the summary");
const now = mkNowHTML(d.summary);
ok(/<b>40%<\/b>of stocks above their 21-day average, 40% on Tue 22 Dec/.test(now) && /<b>1 of 3<\/b>sectors weak/.test(now) &&
   /<b>2<\/b>on MJ's Leading list: 1 left, 1 joined since Tue 22 Dec/.test(now) && /<b>−3\.9%<\/b>Midcap 150/.test(now) &&
   /<b>Closed<\/b>Swing gate/.test(now), "the tab's headline numbers are the summary's");
ok(/Not recorded/.test(mkNowHTML(Object.assign({}, d.summary, { gate: null }))), "no gate reading: Not recorded");
ok(mkMonthText(d.summary.month) === "From 21 Dec to 30 Dec the Midcap 150 fell 2.0%, and the share of stocks above their 21-day average went from 40% to 40%.",
  "last month sentence");

// ── agreement: what the page works out from the rows = what the summary says
const r1 = (x) => Math.round(x * 10) / 10;
function agree(m, label) {
  const s = m.summary, N = m.N, k = N - 1, j = N - 6;
  const above = (rows, i) => r1(mkPct(rows, (z) => z.g[i] > 0));
  ok(above(m.S, k) === s.above && above(m.S, j) === s.above_5, label + ": share above the 21-day average, now and a week ago (" + s.above + "%, " + s.above_5 + "%)");
  ok(above(m.S, 0) === s.month.above_from && s.month.above_to === s.above, label + ": share at the start of the month (" + s.month.above_from + "%)");
  const weak = m.msecs.filter((x) => above(x.st, k) < 40).length;
  ok(weak === s.weak_sectors && m.msecs.length === s.sectors, label + ": weak sectors (" + weak + " of " + m.msecs.length + ")");
  const mv = mkLeadMoves(m.S, j, k), L = s.leading;
  ok(mv.left.length === L.left && mv.join.length === L.joined && mv.was === L.before && mv.now === L.now && mv.L.length === L.of,
    label + ": Leading list over the week (" + L.before + " → " + L.now + ", " + L.left + " left, " + L.joined + " joined)");
  ok(L.before - L.left + L.joined === L.now, label + ": before − left + joined = now");
  ok(m.S.filter((z) => z.l[k] === 2).length === L.all_now, label + ": everyone on the Leading list today (" + L.all_now + ")");
  ok(r1((m.mc[k] / m.ma[k] - 1) * 100) === s.index_vs_ma && r1((m.mc[k] / m.mc[0] - 1) * 100) === s.month.index_change,
    label + ": Midcap 150 against its average (" + s.index_vs_ma + "%) and over the month (" + s.month.index_change + "%)");
  ok(m.gate[k] === s.gate && s.date === m.days[k] && s.date_5 === m.days[j] && s.month.from === m.days[0],
    label + ": gate and dates");
  const w = s.above >= 60 ? "Mostly clear" : s.above >= 40 ? "Cloudy" : s.above >= 25 ? "Rain" : "Heavy rain";
  ok(s.weather === w && s.headline.indexOf(s.weather + ", " + s.spread) === 0, label + ": headline \"" + s.headline + "\"");
  ok(m.S.every((z) => z.g.length === N && z.g.every((g) => g !== 0 && Math.abs(g) <= 4)), label + ": every gap within ±4 and never 0");
}
agree(d, "small file");

// ── the banner line: hidden with no file, marked out of date after 4 days
ctx._mk = null;
mkRenderStrip();
ok(el("mkStrip").style.display === "none", "no market.json: the banner line is hidden");
const ist = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
ctx._mk = mkPrepare(JSON.parse(JSON.stringify(fx)));
ctx._mk.summary.date = ist;
mkRenderStrip();
ok(el("mkStrip").style.display === "" && !/out of date/.test(el("mkStrip").innerHTML) && /Market/.test(el("mkStrip").innerHTML), "today's file: shown, not out of date");
ctx._mk.summary.date = "2026-01-02";
mkRenderStrip();
ok(/mk-strip-old">out of date/.test(el("mkStrip").innerHTML) && /2 Jan/.test(el("mkStrip").innerHTML), "an old file: shows its date and out of date");

// ── history table
ctx._mk = mkPrepare(JSON.parse(JSON.stringify(fx)));
mkHist();
ok(/being checked/.test(el("mkHistP").textContent) && el("mkHist").innerHTML === "", "no history yet: says so, no table");
ctx._mk.history = { period: "2007 to 2026", rows: [
  { band: "clear", label: "60% or more", pct: 20, days: 1500 }, { band: "cloudy", label: "40 to 60%", pct: 31, days: 1400 },
  { band: "rain", label: "25 to 40%", pct: 34, days: 900 }, { band: "heavy", label: "<b>Under 25%</b>", pct: 36, days: 700 }] };
mkHist();
const rows = el("mkHist").innerHTML.split('<div class="mk-hrow');
ok(rows.length === 5 && / on">/.test(rows[2]) && /40 to 60% · today/.test(rows[2]) && rows.filter((r) => / on">/.test(r)).length === 1,
  "today's band (40% = cloudy) is the one highlighted");
ok(!/<b>Under/.test(el("mkHist").innerHTML) && /2007 to 2026/.test(el("mkHistP").textContent), "labels escaped, period shown");

// ── a real market.json
const arg = process.argv[2];
if (arg) {
  const file = existsSync(arg) && statSync(arg).isDirectory() ? join(arg, "market.json") : arg;
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    const real = mkPrepare(JSON.parse(raw));
    console.log("-- " + file + " (" + Math.round(raw.length / 1024) + " KB, prices to " + real.summary.date + ")");
    agree(real, "real file");
    ok(raw.length < 150 * 1024, "real file under 150 KB");
    ok(real.order.length === 25 && real.order[24] === "Others", "25 sectors, Others last");
  } else {
    console.log("-- no market.json at " + file + ": real-file checks skipped");
  }
}

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
