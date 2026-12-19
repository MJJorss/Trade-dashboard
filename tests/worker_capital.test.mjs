// Worker tests for POST /api/capital and /api/capital/selftest (19 Dec 2026).
//
//     node tests/worker_capital.test.mjs
//
// Drives worker.js through its own fetch() with a fake GitHub contents API in
// memory: limits, the 25% confirmation, 401 without a session, a wrong Origin,
// the 409 retry, a key that cannot write, no password gate, the self-test
// (which must never touch capital.json), and no token in any response.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { webcrypto } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mjw-"));
writeFileSync(join(tmp, "worker.mjs"), readFileSync(join(here, "..", "worker.js"), "utf8"));

// Cloudflare's crypto.subtle.timingSafeEqual is not in Node.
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

// ── fake GitHub contents API ────────────────────────────────────────────────
const gh = { files: {}, seq: 0, forbidPut: false, beforePut: null, writes: [], calls: [] };
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString("utf8");
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init && init.method) || "GET";
  gh.calls.push({ method, url: url.toString(), auth: init && init.headers && init.headers.Authorization });
  const m = url.pathname.match(/^\/repos\/MJJorss\/trade-dashboard-data\/contents\/(.+)$/);
  if (url.hostname !== "api.github.com" || !m) return new Response("not faked", { status: 599 });
  const path = m[1];
  const f = gh.files[path];
  const jsonRes = (o, s) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (method === "GET") {
    if (!f) return jsonRes({ message: "Not Found" }, 404);
    return jsonRes({ sha: f.sha, content: b64(f.text).replace(/(.{60})/g, "$1\n") }, 200);
  }
  const body = JSON.parse(init.body);
  if (method === "PUT") {
    if (gh.beforePut) { const hook = gh.beforePut; gh.beforePut = null; hook(path); }
    if (gh.forbidPut) return jsonRes({ message: "Resource not accessible by personal access token" }, 403);
    const cur = gh.files[path];
    if (cur && body.sha !== cur.sha) return jsonRes({ message: "does not match" }, 409);
    if (!cur && body.sha) return jsonRes({ message: "sha for a missing file" }, 409);
    gh.files[path] = { sha: "sha" + (++gh.seq), text: unb64(body.content) };
    gh.writes.push(path);
    return jsonRes({ content: { sha: gh.files[path].sha } }, cur ? 200 : 201);
  }
  if (method === "DELETE") {
    if (!f || body.sha !== f.sha) return jsonRes({ message: "does not match" }, 409);
    delete gh.files[path];
    gh.writes.push("DELETE " + path);
    return jsonRes({}, 200);
  }
  return new Response("?", { status: 405 });
};

const worker = (await import(pathToFileURL(join(tmp, "worker.mjs")).href)).default;
const SITE = "https://mj.example";
const TOKEN = "github_pat_SECRETVALUE123";
const ENV = { DASHBOARD_PASSWORD: "pw", CAPITAL_WRITE_TOKEN: TOKEN, ASSETS: { fetch: async () => new Response("asset") } };

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${!ok && detail ? "  — " + detail : ""}`);
}

async function call(path, { method = "POST", body, origin = SITE, cookie, env = ENV } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  const req = new Request(SITE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data, text, cc: res.headers.get("cache-control") };
}

async function login(env = ENV) {
  const form = new URLSearchParams({ password: env.DASHBOARD_PASSWORD });
  const res = await worker.fetch(new Request(SITE + "/login", { method: "POST", body: form,
    headers: { "content-type": "application/x-www-form-urlencoded" } }), env, { waitUntil() {} });
  return res.headers.get("set-cookie").split(";")[0];
}

const swing = (amount, extra = {}) => Object.assign({ which: "swing", amount, free_cash_entered: amount, open_cost_at_save: 0 }, extra);
const saved = () => (gh.files["capital.json"] ? JSON.parse(gh.files["capital.json"].text) : null);
const reset = () => { gh.files = {}; gh.writes = []; gh.calls = []; gh.forbidPut = false; gh.beforePut = null; };

const cookie = await login();

console.log("\n1. LOGIN AND ORIGIN");
reset();
let r = await call("/api/capital", { body: swing(1500000) });
check("no session gives 401", r.status === 401, r.status);
check("…and nothing is written", gh.writes.length === 0);
r = await call("/api/capital", { body: swing(1500000), cookie, origin: "https://evil.example" });
check("wrong Origin is rejected (403)", r.status === 403 && r.data.error === "wrong origin", JSON.stringify(r.data));
r = await call("/api/capital", { body: swing(1500000), cookie, origin: null });
check("missing Origin is rejected (403)", r.status === 403);
check("…and nothing is written", gh.writes.length === 0);
r = await call("/api/capital", { method: "GET", cookie });
check("GET is not allowed (405)", r.status === 405);
r = await call("/api/capital", { body: swing(1500000), env: { CAPITAL_WRITE_TOKEN: TOKEN, ASSETS: ENV.ASSETS } });
check("no DASHBOARD_PASSWORD: every write refused (503)", r.status === 503 && gh.writes.length === 0, JSON.stringify(r.data));

console.log("\n2. LIMITS");
reset();
for (const [label, body, want] of [
  ["Rs 99,999 is refused", swing(99999), 400],
  ["Rs 5,00,00,001 is refused", swing(50000001), 400],
  ["paise are refused (whole rupees only)", swing(1500000.5, { free_cash_entered: 1500000.5 }), 400],
  ["a text amount is refused", { which: "swing", amount: "1500000", free_cash_entered: 1500000, open_cost_at_save: 0 }, 400],
  ["which must be swing or basket", { which: "both", amount: 1500000 }, 400],
  ["Swing needs free cash + open cost = amount", swing(1500000, { free_cash_entered: 1000000, open_cost_at_save: 100000 }), 400],
  ["negative free cash is refused", swing(1500000, { free_cash_entered: -1, open_cost_at_save: 1500001 }), 400],
]) {
  r = await call("/api/capital", { body, cookie });
  check(label, r.status === want, `${r.status} ${JSON.stringify(r.data)}`);
}
check("nothing written by refused requests", gh.writes.length === 0, gh.writes.join(","));
r = await call("/api/capital", { body: swing(100000), cookie });
check("Rs 1,00,000 exactly is accepted", r.status === 200 && saved().swing.amount === 100000, JSON.stringify(r.data));
reset();
r = await call("/api/capital", { body: swing(50000000), cookie });
check("Rs 5,00,00,000 exactly is accepted", r.status === 200 && saved().swing.amount === 50000000);

console.log("\n3. A GOOD SAVE");
reset();
r = await call("/api/capital", { body: swing(1500000, { free_cash_entered: 1400000, open_cost_at_save: 100000 }), cookie });
const s = saved();
check("first Swing save writes capital.json (201 from GitHub, 200 to the page)", r.status === 200 && s && s.swing.amount === 1500000,
      JSON.stringify(r.data));
check("record has free cash, open cost, IST time and set_by",
      s.swing.free_cash_entered === 1400000 && s.swing.open_cost_at_save === 100000 &&
      /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(s.swing.set_at_ist) && s.swing.set_by === "website", JSON.stringify(s.swing));
check("history row old null → new 15,00,000", s.history.length === 1 && s.history[0].old === null && s.history[0].new === 1500000);
check("the saved record is returned", r.data.ok && r.data.record.amount === 1500000 && r.data.capital.swing.amount === 1500000);
check("no-store on the answer", /no-store/.test(r.cc || ""));
r = await call("/api/capital", { body: { which: "basket", amount: 1500000 }, cookie });
check("basket save keeps the Swing record", saved().basket.amount === 1500000 && saved().swing.amount === 1500000 &&
      saved().history.length === 2 && !("free_cash_entered" in saved().basket));

console.log("\n4. THE 25% CONFIRMATION");
r = await call("/api/capital", { body: swing(1900000), cookie });
check("+26.7% without confirmation is refused (409 confirm_big_change)", r.status === 409 && r.data.error === "confirm_big_change"
      && r.data.needs_confirm === true && r.data.old === 1500000 && r.data.new === 1900000, JSON.stringify(r.data));
check("…and capital.json is unchanged", saved().swing.amount === 1500000);
r = await call("/api/capital", { body: swing(1100000), cookie });
check("-26.7% without confirmation is refused too", r.status === 409 && r.data.needs_confirm);
r = await call("/api/capital", { body: swing(1875000), cookie });
check("+25.0% exactly needs no confirmation", r.status === 200 && saved().swing.amount === 1875000, JSON.stringify(r.data));
r = await call("/api/capital", { body: swing(3000000, { confirm_big_change: true }), cookie });
check("a big change with confirm_big_change: true is saved", r.status === 200 && saved().swing.amount === 3000000);
check("history keeps every save", saved().history.map((h) => h.new).join(",") === "1500000,1500000,1875000,3000000",
      saved().history.map((h) => h.new).join(","));

console.log("\n5. 409 RETRY");
gh.beforePut = (path) => {   // someone else writes between our read and our write
  const cur = JSON.parse(gh.files[path].text);
  cur.basket = { amount: 2000000, set_at_ist: "2026-12-21 09:00", set_by: "website" };
  gh.files[path] = { sha: "sha" + (++gh.seq), text: JSON.stringify(cur) };
};
const putsBefore = gh.calls.filter((c) => c.method === "PUT").length;
r = await call("/api/capital", { body: swing(3100000), cookie });
const puts = gh.calls.filter((c) => c.method === "PUT").length - putsBefore;
check("a 409 conflict is retried once with the fresh sha, then saved", r.status === 200 && puts === 2 && saved().swing.amount === 3100000,
      `${r.status} puts=${puts} ${JSON.stringify(r.data)}`);
check("…and the other writer's change is kept", saved().basket.amount === 2000000);
let n = 0;
gh.beforePut = function hook(path) {   // conflicts on both attempts
  n++;
  const cur = JSON.parse(gh.files[path].text);
  gh.files[path] = { sha: "sha" + (++gh.seq), text: JSON.stringify(cur) };
  if (n < 2) gh.beforePut = hook;
};
r = await call("/api/capital", { body: swing(3200000), cookie });
check("two conflicts in a row: an error, nothing half-written", r.status === 502 && saved().swing.amount === 3100000, `${r.status}`);

console.log("\n6. A KEY THAT CANNOT WRITE");
gh.forbidPut = true;
r = await call("/api/capital", { body: swing(3150000), cookie });
check("GitHub 403 is reported plainly with the key's name and kind", r.status === 502 && r.data.github_status === 403 &&
      r.data.key_name === "CAPITAL_WRITE_TOKEN" && r.data.key_kind === "fine-grained", JSON.stringify(r.data));
gh.forbidPut = false;
r = await call("/api/capital", { body: swing(1500000), cookie, env: { DASHBOARD_PASSWORD: "pw", GITHUB_TOKEN: "ghp_x", ASSETS: ENV.ASSETS } });
check("falls back to GITHUB_TOKEN when CAPITAL_WRITE_TOKEN is not set", gh.calls.slice(-1)[0].auth === "Bearer ghp_x");
r = await call("/api/capital", { body: swing(1500000), cookie, env: { DASHBOARD_PASSWORD: "pw", ASSETS: ENV.ASSETS } });
check("no key at all: 503, nothing written", r.status === 503 && r.data.key_kind === "none");

console.log("\n7. SELF-TEST");
reset();
gh.files["capital.json"] = { sha: "real1", text: JSON.stringify({ swing: { amount: 1234567, set_at_ist: "2026-12-21 09:05" } }) };
const before = gh.files["capital.json"].text;
r = await call("/api/capital/selftest", { body: {}, cookie });
check("self-test passes end to end", r.status === 200 && r.data.ok === true, JSON.stringify(r.data, null, 1));
check("every step passed", r.data.steps && r.data.steps.every((x) => x.ok), JSON.stringify(r.data.steps));
check("it saw the 409 and retried", JSON.stringify(r.data.steps).indexOf('"write":409') > 0);
check("capital.json was never written or deleted", gh.writes.every((w) => w.indexOf("capital.json") === -1 || w.indexOf("selftest") >= 0)
      && gh.files["capital.json"].text === before && gh.files["capital.json"].sha === "real1", gh.writes.join(","));
check("no request ever wrote to capital.json", !gh.calls.some((c) => c.method !== "GET" && /contents\/capital\.json/.test(c.url)));
check("the self-test file is deleted afterwards", !gh.files["capital_selftest.json"]);
r = await call("/api/capital/selftest", { body: {}, cookie, origin: "https://evil.example" });
check("self-test also needs the site's Origin", r.status === 403);
r = await call("/api/capital/selftest", { body: {} });
check("self-test also needs a session", r.status === 401);
gh.forbidPut = true;
r = await call("/api/capital/selftest", { body: {}, cookie });
check("self-test with a key that can't write says so (403, key kind)", r.data.ok === false && r.data.github_status === 403 &&
      r.data.key_kind === "fine-grained", JSON.stringify(r.data));
gh.forbidPut = false;
gh.files["capital_selftest.json"] = { sha: "left1", text: "{}" };
r = await call("/api/capital/selftest", { body: {}, cookie });
check("a leftover self-test file is cleared first, then the run passes", r.data.ok === true && !gh.files["capital_selftest.json"],
      JSON.stringify(r.data.steps));

console.log("\n8. NO TOKEN IN ANY ANSWER");
reset();
const answers = [];
answers.push((await call("/api/capital", { body: swing(1500000), cookie })).text);
gh.forbidPut = true;
answers.push((await call("/api/capital", { body: swing(1500000), cookie })).text);
answers.push((await call("/api/capital/selftest", { body: {}, cookie })).text);
gh.forbidPut = false;
answers.push((await call("/api/capital/selftest", { body: {}, cookie })).text);
check("the key's value never appears in a response", answers.every((t) => t.indexOf("SECRETVALUE") === -1 && t.indexOf(TOKEN) === -1));

console.log(`\n  ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
