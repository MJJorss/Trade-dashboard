// Performance tab: missing history (MJ, 27 Dec 2026).
//
//     node tests/perf_history.test.mjs [path to a trade-dashboard-data checkout]
//
// Pulls the "Missing history" helpers out of index.html and checks them:
// recovered trades merged newest first and marked, the ledger never changed;
// the recovered P&L counted from each trade's exit time (RATNAVEER 6 Nov 11:25);
// the rebuilt days placed before the bot's first snapshot, the bot's snapshots
// raised by the recovered P&L and never changed in place; every trading day the
// same width; and none of the syntax older Android Chrome cannot run. With a
// data checkout it also runs on the real files (equity_curve.json,
// equity_rebuilt.json, trade_history_recovered.json).
import { readFileSync, existsSync } from "node:fs";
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
const code = slice("// ─── Missing history (MJ, 27 Dec 2026)", "// ─── PERFORMANCE ──");
const noComments = code.replace(/\/\/[^\n]*/g, "");
ok(!/\?\?/.test(noComments), "no ?? in the new helpers");
ok(!/\?\.[A-Za-z_(\[]/.test(noComments), "no ?. in the new helpers");
ok(!/`/.test(noComments), "no template literals in the new helpers");
ok(!/\b(let|const)\b|=>/.test(noComments), "var and function only in the new helpers");

const ctx = { ghFetch: () => Promise.reject(new Error("no network")) };
vm.createContext(ctx);
vm.runInContext(code, ctx);
const { perfMergeTrades, perfRecoveredTag, eqRecoveredAt, eqWithHistory, eqDayFractions, eqLabelIdx,
        perfBotFault, perfBotFaultTag, perfTradeTags } = ctx;

// ── merge
const ledger = [
  { symbol: "PFOCUS", exit_date: "2026-04-20", pnl_inr: -10000 },
  { symbol: "SYRMA", exit_date: "2026-04-20", pnl_inr: 12957 },
  { symbol: "CUPID", exit_date: "2026-11-13", pnl_inr: 12216 },
];
const recovered = [
  { symbol: "AEROFLEX", exit_date: "2026-03-19", exit_time: "15:25", pnl_inr: -10000, source_commit: "2963f0ff" + "0".repeat(32), recovered: true },
  { symbol: "BSE", exit_date: "2026-04-17", exit_time: "09:25", pnl_inr: 21600, recovered: true },
  { symbol: "RATNAVEER", exit_date: "2026-11-06", exit_time: "11:25", pnl_inr: -6325, recovered: true },
];
const ledgerCopy = JSON.stringify(ledger);
const merged = perfMergeTrades(ledger, recovered);
ok(merged.map((t) => t.symbol).join() === "CUPID,RATNAVEER,SYRMA,PFOCUS,BSE,AEROFLEX", "merged newest first, the ledger's own order kept within a day");
ok(merged.filter((t) => t.recovered).length === 3 && !merged.find((t) => t.symbol === "CUPID").recovered, "only recovered trades are marked");
ok(JSON.stringify(ledger) === ledgerCopy, "the ledger rows are not changed");
ok(perfMergeTrades(ledger, []).map((t) => t.symbol).join() === "CUPID,SYRMA,PFOCUS", "no recovered file: the ledger newest first, as before");
const tag = perfRecoveredTag(merged[merged.length - 1]);
ok(/tag-recovered/.test(tag) && />recovered</.test(tag) && /2963f0ff/.test(tag) && !/2963f0ff0/.test(tag), "tag says recovered and names the short commit");
ok(perfRecoveredTag(ledger[0]) === "", "no tag on a ledger trade");

// ── bot fault (MJ, 27 Dec 2026): labelled only, never changed
const cupid = { symbol: "CUPID", scanner: "Mark Screener", entry_date: "2026-06-16", exit_date: "2026-06-16", entry_price: 164.31, pnl_inr: -10000 };
const cupidReal = { symbol: "CUPID", scanner: "VCP Breakout", entry_date: "2026-06-17", exit_date: "2026-06-17", entry_price: 169.03, pnl_inr: -10000 };
const bliss = { symbol: "BLISSGVS", entry_date: "2026-07-07", exit_date: "2026-07-07", entry_price: 507.6, pnl_inr: -10000 };
const blissReal = { symbol: "BLISSGVS", entry_date: "2026-07-02", exit_date: "2026-07-06", entry_price: 527.1, pnl_inr: -10000 };
ok(perfBotFault(cupid) && perfBotFault(bliss), "CUPID 16 Jun and BLISSGVS 7 Jul are bot faults");
ok(!perfBotFault(cupidReal) && !perfBotFault(blissReal), "CUPID 17 Jun and BLISSGVS 6 Jul (real stops) are not");
ok(/>bot fault</.test(perfBotFaultTag(cupid)) && /152\.52/.test(perfBotFaultTag(cupid)) && /Kept in trade_history\.json/.test(perfBotFaultTag(cupid)), "tag says bot fault, names the pre-buy low, says the ledger keeps it");
ok(/^<br><span class="tag tag-botfault"/.test(perfTradeTags(bliss, true)) && !/recovered/.test(perfTradeTags(bliss, true)), "table: bot-fault tag under the name");
ok(/^<span class="tag tag-recovered"/.test(perfTradeTags(recovered[0])) && !/bot fault/.test(perfTradeTags(recovered[0])), "card: a recovered trade gets only its recovered tag");
ok(perfTradeTags(ledger[0]) === "" && perfTradeTags(ledger[0], true) === "", "no tags on an ordinary trade");
const cupidCopy = JSON.stringify(cupid); perfTradeTags(cupid, true); perfMergeTrades([cupid], []);
ok(JSON.stringify(cupid) === cupidCopy, "labelling does not change the ledger row");

// ── recovered P&L by time
ok(eqRecoveredAt(recovered, "2026-07-20T11:25:39+05:30") === 11600, "20 Jul: the March-April recovered P&L");
ok(eqRecoveredAt(recovered, "2026-11-06T09:27:00+05:30") === 11600, "6 Nov 09:27: RATNAVEER still open, not counted");
ok(eqRecoveredAt(recovered, "2026-11-06T13:16:00+05:30") === 5275, "6 Nov 13:16: RATNAVEER's -6,325 counted");
ok(eqRecoveredAt(recovered, "2026-03-19T15:00:00+05:30") === 0, "before the first exit: nothing");

// ── series
const snaps = [
  { timestamp: "2026-07-20T11:25:39+05:30", total_equity: 1263355, realized_pnl: 276628, capital_base: 1276628 },
  { timestamp: "2026-11-06T13:16:00+05:30", total_equity: 1400000, realized_pnl: 400000, capital_base: 1400000 },
];
const snapsCopy = JSON.stringify(snaps);
const rebuilt = { points: [
  { date: "2026-03-18", total_equity: 1000000, realized_pnl: 0, unrealized_pnl: 0, open_positions: 0 },
  { date: "2026-03-19", total_equity: 990000, realized_pnl: -10000, unrealized_pnl: 0, open_positions: 6 },
  { date: "2026-07-20", total_equity: 1, realized_pnl: 0, unrealized_pnl: 0, open_positions: 0 },
] };
const s = eqWithHistory(snaps, rebuilt, recovered);
ok(s.length === 4 && s[0].rebuilt && s[1].rebuilt && !s[2].rebuilt, "rebuilt days only before the bot's first snapshot");
ok(s[0].timestamp === "2026-03-18T15:30:00+05:30" && s[0].total_equity === 1000000, "first point: Rs 10L at the 18 Mar close");
ok(s[2].total_equity === 1263355 + 11600 && s[2].recorded_total_equity === 1263355 && s[2].recovered_pnl === 11600, "bot's snapshot + recovered P&L, bot's own value kept");
ok(s[2].capital_base === 1276628, "capital_base (sizing) not touched");
ok(s[3].total_equity === 1400000 + 5275 && s[3].realized_pnl === 400000 + 5275, "realised raised too");
ok(JSON.stringify(snaps) === snapsCopy, "equity_curve.json snapshots not changed in place");
ok(eqWithHistory(snaps, null, []).length === 2 && eqWithHistory(snaps, null, [])[0] === snaps[0], "no extra files: exactly the bot's snapshots");

// ── x positions
const xf = eqDayFractions(["2026-03-18T15:30", "2026-03-19T15:30", "2026-07-20T09:27", "2026-07-20T11:25", "2026-07-20T13:16", "2026-07-21T09:27"]);
ok(Math.abs(xf[1] - xf[0] - (xf[5] - (xf[2] + xf[4]) / 2)) < 1e-9, "a one-point day and a three-point day are the same width");
ok(xf[0] === 0 && xf[5] === 1 && xf.every((v, i) => i === 0 || v > xf[i - 1]), "0 to 1, in order");
ok(eqLabelIdx(xf, 6)[0] === 0 && eqLabelIdx(xf, 6).slice(-1)[0] === 5, "labels start and end at the ends");

// ── real files
const dataDir = process.argv[2] || join(here, "..", "..", "trade-dashboard-data-perfhist");
if (existsSync(join(dataDir, "equity_rebuilt.json"))) {
  const rd = (f) => JSON.parse(readFileSync(join(dataDir, f), "utf8"));
  const eq = rd("equity_curve.json"), rb = rd("equity_rebuilt.json"), rc = rd("trade_history_recovered.json").trades;
  const th = rd("trade_history.json").trades;
  const rec = eq.snapshots.slice().sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const before = JSON.stringify(eq);
  const all = eqWithHistory(rec, rb, rc);
  const nReb = all.filter((x) => x.rebuilt).length;
  ok(rc.length === 14 && rc.every((t) => t.recovered && t.source_commit.length === 40), "real: 14 recovered trades, each with its commit");
  ok(!rc.some((t) => t.symbol === "AEROFLEX" && t.entry_date === "2026-03-24"), "real: neither AEROFLEX buy of 24 Mar");
  ok(rd("trade_history_recovered.json").label === "bot's record, not Zerodha fills", "real: file labelled bot's record, not Zerodha fills");
  ok(Math.round(rc.reduce((a, t) => a + t.pnl_inr, 0)) === 3217, "real: recovered P&L +Rs 3,217");
  ok(all[0].timestamp.startsWith("2026-03-18") && all[0].total_equity === 1000000, "real: starts Rs 10L on 18 Mar");
  ok(nReb === rb.points.length && all[nReb - 1].timestamp.startsWith("2026-07-17") && all[nReb].timestamp.startsWith("2026-07-20"), "real: rebuilt to 17 Jul, the bot's record from 20 Jul");
  const last = all[all.length - 1], lastRec = rec[rec.length - 1];
  ok(last.total_equity === lastRec.total_equity + 3217, "real: today = bot's value + Rs 3,217 (" + lastRec.total_equity + " -> " + last.total_equity + ")");
  ok(JSON.stringify(eq) === before, "real: equity_curve.json object unchanged");
  const m = perfMergeTrades(th, rc);
  ok(m.length === th.length + 14 && m[m.length - 1].symbol === "AEROFLEX" && m[m.length - 1].exit_date === "2026-03-19", "real: " + m.length + " trades, oldest AEROFLEX 19 Mar");
  const faults = th.filter((t) => perfBotFault(t));
  ok(faults.length === 4 && faults.reduce((a, t) => a + t.pnl_inr, 0) === -40000 &&
     faults.filter((t) => t.symbol === "CUPID").length === 3, "real: 4 bot-fault trades in the ledger (CUPID x3, BLISSGVS), -Rs 40,000");
  const jump = Math.abs(all[nReb].total_equity / all[nReb - 1].total_equity - 1) * 100;
  ok(jump < 2, "real: 17 Jul -> 20 Jul join moves " + jump.toFixed(2) + "% (no false step)");
} else {
  console.log("skip real-file checks (no data checkout at " + dataDir + ")");
}

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
