// FCIS cards on the website (Dec 2026).
//
//     node tests/fcis_cards.test.mjs
//
// Pulls the FCIS card code out of index.html and runs it against rows shaped
// like announcements_log.csv: summary with headline fallback, category chip,
// size badge only for big events, filing date and link (BSE rows store only
// the PDF's name), concall chips, one card per event with "also filed", the
// late-BSE label, HTML escaped, and none of the syntax older Android Chrome
// cannot run.
import { readFileSync } from "node:fs";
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

const helpers = slice("// ─── FCIS cards (Dec 2026)", "function renderStockList(containerId, items, type) {");
const render = slice("function renderStockList(containerId, items, type) {", "  // Fetch live prices for all cards asynchronously");
const code = helpers + render + "\n  return; }\n" + slice("function catEsc(v) {", "function catDue(d) {")
  + slice("function fqAlsoFiled(r) {", "function filterFcis(filter, btn) {");

// syntax older Android Chrome fails on (comments stripped first)
const noComments = (helpers + render + slice("function fqAlsoFiled(r) {", "function filterFcis(filter, btn) {"))
  .replace(/\/\/[^\n]*/g, "");
ok(!/\?\?/.test(noComments), "no ?? in the new card code");
ok(!/\?\.[A-Za-z_(\[]/.test(noComments), "no ?. in the new card code");
ok(!/`/.test(noComments), "no template literals in the new card code");

const els = {};
const ctx = {
  document: { getElementById: (id) => (els[id] = els[id] || { innerHTML: "" }) },
  rsUniverseBySym: {}, FCIS_WINDOW_DAYS: 7,
  ssBadge: () => "", catChip: () => "", catLine: () => "",
  // RS percentile + rating slot (Job 1, H); filled from the universe on the page
  rsSlotHTML: (sym, note) => '<span class="rs-slot" data-rs-sym="' + sym + '" data-rs-note="' + note + '"></span>',
  fetchLivePrice: () => Promise.resolve(null),
};
vm.createContext(ctx);
vm.runInContext(code, ctx);

const base = {
  symbol: "WELCORP", score: "75", category: "Order Win", summary: "Welspun Corp bags order worth Rs 2,200 Cr.",
  headline: "Bagging/Receiving of orders/contracts", materiality_label: "MAJOR", materiality_pct: "11.4",
  filed_at: "2026-12-17 08:38:12", date: "2026-12-17", source: "NSE", ann_id: "nse_1",
  link: "https://nsearchives.nseindia.com/corporate/x.pdf", rs_tier: "HIGH", quality_tier: "HC",
  guidance_direction: "nan", management_tone: "nan", dup_of: "",
};
const dup = Object.assign({}, base, { ann_id: "bse_9", source: "BSE", filed_at: "2026-12-17 08:39:40",
  link: "abc-123.pdf", dup_of: "nse_1" });

ctx.fcisIndexDups([base, dup]);
ok(ctx.fcisIsDup(dup) && !ctx.fcisIsDup(base), "dup_of marks the later copy");

function card(row) {
  ctx.renderStockList("t", [row], "watchlist");
  return els.t.innerHTML;
}

let h = card(base);
ok(h.includes("Welspun Corp bags order worth Rs 2,200 Cr."), "AI summary shown");
ok(h.includes('<span class="tag tag-cat">Order Win</span>'), "category chip");
ok(h.includes("🟠 11.4% of company value"), "size badge for MAJOR");
ok(h.includes("Filed 17 Dec 08:38") && h.includes("NSE"), "filing date and exchange");
ok(h.includes('href="https://nsearchives.nseindia.com/corporate/x.pdf"') && h.includes("Open filing ↗"), "NSE link");
ok(h.includes('also filed: <a href="https://www.bseindia.com/xml-data/corpfiling/AttachLive/abc-123.pdf"') &&
   h.includes("BSE 17 Dec 08:39"), "also filed links the BSE copy with the full BSE address");
ok(!h.includes("Guidance") && !h.includes("Tone"), "no concall chips without concall fields");
ok(h.includes('data-rs-sym="WELCORP"') && !h.includes("HIGH RS"), "RS percentile slot, not the HIGH/MID/LOW word");
ok(h.includes("used the bot's own RS tier on the filing day"), "RS slot says the score used the bot's tier");

h = card(Object.assign({}, base, { summary: "nan" }));
ok(h.includes("Bagging/Receiving of orders/contracts"), "headline when the summary is nan");
h = card(Object.assign({}, base, { summary: "" }));
ok(h.includes("Bagging/Receiving of orders/contracts"), "headline when the summary is empty");
h = card(Object.assign({}, base, { summary: "Gemini unavailable — details in filing" }));
ok(h.includes("Bagging/Receiving of orders/contracts"), "headline when Gemini was unavailable");

for (const lab of ["N/A", "MODERATE", "IMMATERIAL", "UNKNOWN", "nan", ""]) {
  h = card(Object.assign({}, base, { materiality_label: lab }));
  ok(!h.includes("of company value"), "no size badge for '" + lab + "'");
}
ok(card(Object.assign({}, base, { materiality_label: "TRANSFORMATIVE", materiality_pct: "26.3" })).includes("🔴 26.3% of company value"), "🔴 for TRANSFORMATIVE");
ok(card(Object.assign({}, base, { materiality_label: "SIGNIFICANT", materiality_pct: "6.8" })).includes("🟡 6.8% of company value"), "🟡 for SIGNIFICANT");
ok(!card(Object.assign({}, base, { materiality_label: "MAJOR", materiality_pct: "-1" })).includes("of company value"), "no badge without a size");

h = card(Object.assign({}, base, { category: "Concall", guidance_direction: "raised", management_tone: "confident" }));
ok(h.includes("tag-cc-up\">Guidance raised") && h.includes("tag-cc-up\">Tone confident"), "concall chips");
ok(!card(Object.assign({}, base, { guidance_direction: "not_discussed" })).includes("Guidance"), "no chip for not_discussed");

h = card(Object.assign({}, base, { source: "BSE", link: "f00d.pdf", arrived_late: "True", ann_id: "bse_2" }));
ok(h.includes('href="https://www.bseindia.com/xml-data/corpfiling/AttachLive/f00d.pdf"'), "BSE file name becomes a full link");
ok(h.includes("📥 BSE, arrived late"), "late BSE label");

h = card(Object.assign({}, base, { symbol: "M&M", summary: "Order <b>big</b> & more", category: "A & B" }));
ok(h.includes("M&amp;M") && h.includes("Order &lt;b&gt;big&lt;/b&gt; &amp; more") && h.includes("A &amp; B"), "text escaped");

h = card(Object.assign({}, base, { summary: "x".repeat(300) }));
ok(h.includes("x".repeat(240) + "…") && !h.includes("x".repeat(241)), "long summary cut at 240");

// 90-day list detail: also filed from fcis_quality.json
ctx.fqEsc = ctx.catEsc;
const q = vm.runInContext("fqAlsoFiled", ctx)({ also_filed: [{ source: "BSE", filed: "2026-12-17 08:39", link: "https://www.bseindia.com/x.pdf" }] });
ok(q.includes('also filed: <a href="https://www.bseindia.com/x.pdf"') && q.includes("BSE 12/17 08:39"), "90-day list: also filed");

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
