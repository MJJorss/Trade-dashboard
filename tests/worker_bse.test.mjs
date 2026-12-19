// Worker test for GET /api/bse-test (Dec 2026).
//
//     node tests/worker_bse.test.mjs
//
// Drives worker.js through its own fetch() with a fake BSE in memory: the
// password gate, a bad day, a day read over several pages with BSE's cookies
// passed on, a refusal, and the free plan's 50-subrequest cap.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { webcrypto } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mjb-"));
writeFileSync(join(tmp, "worker.mjs"), readFileSync(join(here, "..", "worker.js"), "utf8"));

if (!globalThis.crypto) globalThis.crypto = webcrypto;
if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = (a, b) => {
    const x = new Uint8Array(a), y = new Uint8Array(b);
    if (x.length !== y.length) return false;
    let d = 0;
    for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
    return d === 0;
  };
}

const bse = { calls: [], mode: "ok", perDay: 120 };
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  const h = new Headers(init.headers || {});
  bse.calls.push({ url: u.toString(), cookie: h.get("cookie"), ua: h.get("user-agent"), referer: h.get("referer") });
  if (u.hostname === "www.bseindia.com") {
    const res = new Response("<html>ann</html>", { status: 200 });
    res.headers.append("set-cookie", "bm_s=abc; Path=/; Secure");
    res.headers.append("set-cookie", "bm_so=def; Path=/; HttpOnly");
    return res;
  }
  if (u.hostname === "api.bseindia.com") {
    if (bse.mode === "refuse") return new Response("Access Denied", { status: 403 });
    const page = parseInt(u.searchParams.get("pageno"), 10);
    const start = (page - 1) * 50, n = Math.max(0, Math.min(50, bse.perDay - start));
    const rows = Array.from({ length: n }, (_, i) => ({ NEWSID: "id" + (start + i), DT_TM: "2026-12-16T10:00:00",
      SCRIP_CD: "500325", HEADLINE: "h" + (start + i) }));
    return new Response(JSON.stringify({ Table: rows }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("?", { status: 404 });
};

const worker = (await import(pathToFileURL(join(tmp, "worker.mjs")).href)).default;
const SITE = "https://mj.example";
const ENV = { DASHBOARD_PASSWORD: "pw", ASSETS: { fetch: async () => new Response("asset") } };

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${!ok && detail ? "  — " + detail : ""}`);
}
async function call(path, cookie) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request(SITE + path, { headers }), ENV, { waitUntil() {} });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data, cc: res.headers.get("cache-control") };
}
async function login() {
  const form = new URLSearchParams({ password: ENV.DASHBOARD_PASSWORD });
  const res = await worker.fetch(new Request(SITE + "/login", { method: "POST", body: form,
    headers: { "content-type": "application/x-www-form-urlencoded" } }), ENV, { waitUntil() {} });
  return res.headers.get("set-cookie").split(";")[0];
}
const cookie = await login();

console.log("\n1. GATE AND INPUT");
bse.calls = [];
let r = await call("/api/bse-test?day=20261216");
check("no session gives 401", r.status === 401, r.status);
check("…and BSE is not asked", bse.calls.length === 0);
r = await call("/api/bse-test?day=16-12-2026", cookie);
check("a bad day gives 400", r.status === 400, JSON.stringify(r.data));

console.log("\n2. ONE DAY");
bse.calls = []; bse.mode = "ok"; bse.perDay = 120;
r = await call("/api/bse-test?day=20261216&pages=30", cookie);
check("200 with a verdict", r.status === 200 && r.data.answered === true, JSON.stringify(r.data));
check("all 120 filings over 3 pages, stopping at the empty 4th", r.data.filings === 120 && r.data.pages.length === 4 && r.data.pages[3].rows === 0,
  JSON.stringify(r.data.pages));
check("BSE's cookies passed on to the API", bse.calls.slice(1).every((c) => c.cookie === "bm_s=abc; bm_so=def"),
  JSON.stringify(bse.calls.map((c) => c.cookie)));
check("Chrome UA and BSE referer sent", bse.calls[1].ua.includes("Chrome/131") && bse.calls[1].referer === "https://www.bseindia.com/");
check("cookie names listed, values never", JSON.stringify(r.data.cookie_names) === '["bm_s","bm_so"]' &&
  !JSON.stringify(r.data).includes("abc"));
check("not cached", r.cc === "no-store");
check("verdict in plain words", r.data.verdict === "BSE answers Cloudflare: 120 filings read", r.data.verdict);

console.log("\n3. REFUSED");
bse.calls = []; bse.mode = "refuse";
r = await call("/api/bse-test?day=20261216&pages=5", cookie);
check("refusal reported, not an error page", r.status === 200 && r.data.answered === false &&
  r.data.verdict.startsWith("BSE refused Cloudflare (first page: 403)"), JSON.stringify(r.data));
check("stops after the first refusal", bse.calls.length === 2, bse.calls.length);

console.log("\n4. SUBREQUEST CAP");
bse.calls = []; bse.mode = "ok"; bse.perDay = 5000;
r = await call("/api/bse-test?day=20261216&pages=999", cookie);
check("at most 31 subrequests (cap 50)", bse.calls.length <= 31, bse.calls.length);
check("default is one page", (await (async () => { bse.calls = []; await call("/api/bse-test?day=20261216", cookie); return bse.calls.length; })()) === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
