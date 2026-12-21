// Worker tests for GET /api/data/<file> (Website Job 1, M, 21 Dec 2026).
//
//     node tests/worker_data.test.mjs
//
// The data repo is going private, so /api/data must read through the GitHub
// contents API with a key. This drives worker.js through its own fetch() with
// a fake GitHub (api.github.com and raw.githubusercontent.com) and checks:
// which key is used, that a missing file stays 404 (capital.json must keep
// 404ing until MJ saves his figures), that a refused key falls back to the
// public raw path once, that a private repo (raw 404) then shows as an error,
// that no key keeps the old raw path, and that no response ever holds a key.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { webcrypto } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mjd-"));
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

// ── fake GitHub ──────────────────────────────────────────────────────────
// api: files served to a request carrying an allowed key; raw: files served
// without a key while the repo is "public".
const gh = { files: {}, allowed: new Set(), public: true, apiStatus: null, calls: [] };
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const headers = (init && init.headers) || {};
  gh.calls.push({ host: url.hostname, path: url.pathname, auth: headers.Authorization || null, accept: headers.Accept || null });
  if (url.hostname === "api.github.com") {
    const m = url.pathname.match(/^\/repos\/MJJorss\/trade-dashboard-data\/contents\/(.+)$/);
    if (!m) return new Response("not faked", { status: 599 });
    if (gh.apiStatus) return new Response(JSON.stringify({ message: "faked" }), { status: gh.apiStatus });
    const key = String(headers.Authorization || "").replace(/^Bearer /, "");
    if (!gh.allowed.has(key)) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    const f = gh.files[m[1]];
    if (f === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (headers.Accept !== "application/vnd.github.raw") return new Response("{\"content\":\"base64…\"}", { status: 200 });
    return new Response(f, { status: 200 });
  }
  if (url.hostname === "raw.githubusercontent.com") {
    const m = url.pathname.match(/^\/MJJorss\/trade-dashboard-data\/main\/(.+)$/);
    if (!m || !gh.public) return new Response("404: Not Found", { status: 404 });
    const f = gh.files[m[1]];
    return f === undefined ? new Response("404: Not Found", { status: 404 }) : new Response(f, { status: 200 });
  }
  return new Response("not faked", { status: 599 });
};

const worker = (await import(pathToFileURL(join(tmp, "worker.mjs")).href)).default;
const SITE = "https://mj.example";
const WRITE_KEY = "github_pat_WRITEKEY_SECRET_1";
const READ_KEY = "github_pat_READKEY_SECRET_2";
const ASSETS = { fetch: async () => new Response("asset") };

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${!ok && detail ? "  — " + detail : ""}`);
}
async function login(env) {
  const form = new URLSearchParams({ password: env.DASHBOARD_PASSWORD });
  const res = await worker.fetch(new Request(SITE + "/login", { method: "POST", body: form,
    headers: { "content-type": "application/x-www-form-urlencoded" } }), env, { waitUntil() {} });
  return res.headers.get("set-cookie").split(";")[0];
}
async function get(file, env, cookie) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request(SITE + "/api/data/" + file + "?t=1", { headers }), env, { waitUntil() {} });
  return { status: res.status, text: await res.text(), cc: res.headers.get("cache-control") };
}
const noKeyIn = (r) => r.text.indexOf("SECRET") < 0;
function reset() {
  gh.files = { "positions.json": "{\"positions\":[]}", "shadow/comparison.json": "{\"ok\":1}", "announcements_log.csv": "a,b\n1,2\n" };
  gh.allowed = new Set([WRITE_KEY, READ_KEY]); gh.public = true; gh.apiStatus = null; gh.calls = [];
}

const ENV_W = { DASHBOARD_PASSWORD: "pw", CAPITAL_WRITE_TOKEN: WRITE_KEY, ASSETS };
const cookie = await login(ENV_W);

console.log("\n1. THE CAPITAL WRITE KEY READS (no GITHUB_TOKEN set, as on the live site)");
reset();
let r = await get("positions.json", ENV_W, cookie);
check("200 and the file's text", r.status === 200 && r.text === gh.files["positions.json"], `${r.status} ${r.text}`);
check("read through the contents API, raw media type", gh.calls.length === 1 && gh.calls[0].host === "api.github.com" &&
  gh.calls[0].accept === "application/vnd.github.raw", JSON.stringify(gh.calls));
check("with the capital write key", gh.calls[0].auth === "Bearer " + WRITE_KEY);
check("not cached by the browser or CDN", r.cc === "private, no-store", r.cc);
check("no key in the response", noKeyIn(r));
r = await get("shadow/comparison.json", ENV_W, cookie);
check("a file in a folder reads", r.status === 200 && r.text === "{\"ok\":1}", `${r.status} ${r.text}`);
r = await get("announcements_log.csv", ENV_W, cookie);
check("a CSV reads", r.status === 200 && r.text.startsWith("a,b"), r.status);

console.log("\n2. A MISSING FILE STAYS 404 (capital.json until MJ saves)");
reset();
r = await get("capital.json", ENV_W, cookie);
check("404", r.status === 404, r.status);
check("…no raw fallback for a plain 404", gh.calls.length === 1, JSON.stringify(gh.calls.map((c) => c.host)));
check("…no key in the response", noKeyIn(r));

console.log("\n3. GITHUB_TOKEN, if ever set, wins");
reset();
const ENV_BOTH = Object.assign({}, ENV_W, { GITHUB_TOKEN: READ_KEY });
r = await get("positions.json", ENV_BOTH, await login(ENV_BOTH));
check("200 with GITHUB_TOKEN", r.status === 200 && gh.calls[0].auth === "Bearer " + READ_KEY, JSON.stringify(gh.calls));

console.log("\n4. A REFUSED KEY");
reset();
gh.allowed = new Set();          // the key cannot read the repo
r = await get("positions.json", ENV_W, cookie);
check("public repo: falls back to raw once and still serves", r.status === 200 && r.text === gh.files["positions.json"] &&
  gh.calls.length === 2 && gh.calls[1].host === "raw.githubusercontent.com", `${r.status} ${JSON.stringify(gh.calls)}`);
check("…the raw request carries no key", gh.calls[1].auth === null);
reset();
gh.allowed = new Set(); gh.public = false;   // private repo and a key that cannot read it
r = await get("positions.json", ENV_W, cookie);
check("private repo: an error (502), not a silent blank", r.status === 502, `${r.status} ${r.text}`);
check("…no key in the response", noKeyIn(r));

console.log("\n5. PRIVATE REPO, GOOD KEY");
reset();
gh.public = false;
r = await get("positions.json", ENV_W, cookie);
check("200 from the API alone", r.status === 200 && gh.calls.length === 1 && gh.calls[0].host === "api.github.com", JSON.stringify(gh.calls));
r = await get("capital.json", ENV_W, cookie);
check("capital.json still 404", r.status === 404, r.status);

console.log("\n6. GITHUB ERRORS");
reset();
gh.apiStatus = 503;
r = await get("positions.json", ENV_W, cookie);
check("API 503 while public: raw serves", r.status === 200 && r.text === gh.files["positions.json"], r.status);
reset();
gh.apiStatus = 503; gh.public = false;
r = await get("positions.json", ENV_W, cookie);
check("API 503 while private: 502", r.status === 502, r.status);

console.log("\n7. NO KEY AT ALL keeps the old raw path");
reset();
const ENV_NONE = { DASHBOARD_PASSWORD: "pw", ASSETS };
r = await get("positions.json", ENV_NONE, await login(ENV_NONE));
check("200 via raw", r.status === 200 && gh.calls.length === 1 && gh.calls[0].host === "raw.githubusercontent.com", JSON.stringify(gh.calls));

console.log("\n8. STILL BEHIND THE PASSWORD");
reset();
r = await get("positions.json", ENV_W, null);
check("no session: not served", r.status === 401 || r.status === 302 || r.status === 303, r.status);
check("…and GitHub not called", gh.calls.length === 0, JSON.stringify(gh.calls));
r = await get("..%2Fsecret.json", ENV_W, cookie);
check("bad path refused (400)", r.status === 400, r.status);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
