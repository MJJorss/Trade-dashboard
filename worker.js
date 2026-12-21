/**
 * mj-trading — static asset server plus a small price proxy.
 *
 * WHY THIS EXISTS
 * The dashboard fetched quotes straight from the browser: stooq.com first,
 * then three public CORS proxies. Every one of them fails from the deployed
 * origin — Stooq sends no Access-Control-Allow-Origin, and the public proxies
 * answer 403. So every price on every card has always rendered as "—", and a
 * single page load fired 400+ doomed requests (the console dropped over 10,000
 * error lines).
 *
 * A Worker has no same-origin policy, so it can fetch upstream directly. The
 * page now calls its own origin and the browser is never involved in a
 * cross-origin request.
 *
 * Endpoints:
 *   GET /api/prices?symbols=RELIANCE,TCS   -> { "RELIANCE": {...}, ... }
 *   GET /api/price?symbol=RELIANCE         -> { price, changePct, prev, source }
 *   GET /api/data/<file>                   -> a file from the data repo
 *   POST /api/capital                      -> save MJ's Swing or basket capital (capital.json)
 *   POST /api/capital/selftest             -> the same write path on capital_selftest.json, then delete it
 *   GET /api/bse-test?day=YYYYMMDD         -> does BSE answer Cloudflare? one day's announcements (Dec 2026)
 *   GET /api/bse/day?day=YYYYMMDD          -> one day's BSE announcements for FCIS; X-FCIS-Key header, no session
 *   GET|POST /login, GET /logout           -> the password gate
 * Anything else falls through to the static assets.
 *
 * PASSWORD GATE
 * With the DASHBOARD_PASSWORD secret set, every page, data file and price
 * lookup needs a signed session cookie, which /login issues for 30 days.
 * Only what the browser needs to show the login screen and install the app
 * stays public (LOGIN_PUBLIC below). wrangler.jsonc sets run_worker_first so
 * static assets pass through here too; without it Cloudflare would serve
 * index.html straight from the edge and the gate would never run.
 * Without the secret the site stays open, so deploying this before the
 * secret exists cannot lock anyone out.
 *
 * DATA
 * The page used to fetch raw.githubusercontent.com itself, which only works
 * while the data repo is public. /api/data/ reads it here instead, with the
 * GITHUB_TOKEN secret when set, so the repo can be private and no browser
 * ever holds a GitHub token.
 */

/* Cloudflare caps SUBREQUESTS per Worker invocation — 50 on the free plan.
   Each symbol can cost up to three (Yahoo .NS, Yahoo .BO, then Stooq), so a
   batch of 60 can demand 180 and the whole invocation dies. Measured against
   the deployed Worker:

       10 symbols -> 200, all priced
       25 symbols -> 200, 24 priced
       40 symbols -> 200, 37 priced
       60 symbols -> 500, Cloudflare error page

   15 x 3 = 45 stays under the cap even in the worst case where every symbol
   needs every fallback. SUBREQUEST_BUDGET is a second line of defence: if the
   plan's limit is ever lower than assumed, symbols degrade to null instead of
   the entire batch failing. */
const MAX_SYMBOLS = 15;
const SUBREQUEST_BUDGET = 45;
const UPSTREAM_TIMEOUT_MS = 6000;
const EDGE_TTL = 120;          // seconds; quotes are informational, not execution
const CONCURRENCY = 6;         // be a polite client to the upstreams

// NSE tickers are letters, digits, & and - (e.g. M&M, BAJAJ-AUTO).
const SYMBOL_RE = /^[A-Za-z0-9&\-]{1,20}$/;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${EDGE_TTL}`,
      ...extraHeaders,
    },
  });
}

async function withTimeout(promise, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await promise(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Close of the session BEFORE the one the live price belongs to.
 *
 *  This used to read meta.chartPreviousClose, which is not the previous day's
 *  close: it is the close before the START OF THE REQUESTED RANGE. With
 *  range=5d that is roughly six sessions back, so every "day change" the
 *  dashboard showed was really a five-day change wearing a daily label.
 *
 *  Deriving it from the returned series instead is exact. Walking back to the
 *  last bar on a different exchange-day than regularMarketTime handles both
 *  states correctly: while the market is open the final bar is today's partial
 *  one, and after the close it is today's settled bar — either way the bar
 *  before it is the prior session.
 */
function priorSessionClose(result, meta) {
  const ts = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const n = Math.min(ts.length, closes.length);
  if (n < 2) return null;

  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: meta?.exchangeTimezoneName || "Asia/Kolkata",
      year: "numeric", month: "2-digit", day: "2-digit",
    });
  } catch (_) {
    return null;   // no ICU for this zone; fall back to the meta fields
  }
  const dayOf = (epochSec) => fmt.format(new Date(epochSec * 1000));

  const liveDay = typeof meta?.regularMarketTime === "number"
    ? dayOf(meta.regularMarketTime)
    : dayOf(ts[n - 1]);

  for (let i = n - 1; i >= 0; i--) {
    const c = closes[i];
    if (typeof c !== "number" || !(c > 0)) continue;
    if (dayOf(ts[i]) !== liveDay) return c;
  }
  return null;
}

/** Yahoo first: better coverage of Indian listings and it returns the previous
 *  close alongside the last price, so the day change needs no second call. */
async function fromYahoo(symbol, budget) {
  for (const suffix of [".NS", ".BO"]) {
    if (!budget.take()) return null;
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}${suffix}` +
                  `?interval=1d&range=5d`;
      const res = await withTimeout(
        (signal) => fetch(url, { signal, headers: { "User-Agent": "Mozilla/5.0" } }),
        UPSTREAM_TIMEOUT_MS
      );
      if (!res.ok) continue;
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const meta = result?.meta;
      if (!meta) continue;
      const price = meta.regularMarketPrice ?? meta.previousClose;
      if (typeof price !== "number" || !(price > 0)) continue;

      // Series first (exact), then the explicit meta field. chartPreviousClose
      // is deliberately NOT used as a last resort: it is range-relative, so
      // falling back to it would quietly reintroduce the multi-day number this
      // function exists to avoid. Returning null lets the page fall back to the
      // previous close implied by signals_today.json instead.
      let prev = priorSessionClose(result, meta);
      if (!(typeof prev === "number" && prev > 0) &&
          typeof meta.previousClose === "number" && meta.previousClose > 0) {
        prev = meta.previousClose;
      }
      if (!(typeof prev === "number" && prev > 0)) prev = null;

      const changePct = prev != null ? ((price - prev) / prev) * 100 : null;
      return { price, changePct, prev, source: `yahoo${suffix}` };
    } catch (_) { /* try the next suffix */ }
  }
  return null;
}

/** Stooq fallback. Daily CSV, oldest to newest, close is column 5. */
async function fromStooq(symbol, budget) {
  if (!budget.take()) return null;
  try {
    const url = `https://stooq.com/q/d/l/?s=${symbol.toLowerCase()}.in&i=d`;
    const res = await withTimeout((signal) => fetch(url, { signal }), UPSTREAM_TIMEOUT_MS);
    if (!res.ok) return null;
    const csv = await res.text();
    if (!csv || csv.includes("No data") || csv.includes("<")) return null;
    const rows = csv.trim().split("\n");
    if (rows.length < 3) return null;
    const price = parseFloat(rows[rows.length - 1].split(",")[4]);
    const prev = parseFloat(rows[rows.length - 2].split(",")[4]);
    if (!(price > 0)) return null;
    const changePct = prev > 0 ? ((price - prev) / prev) * 100 : null;
    return { price, changePct, prev: prev > 0 ? prev : null, source: "stooq" };
  } catch (_) {
    return null;
  }
}

/** Per-symbol edge cache, so one popular symbol is fetched once per TTL across
 *  every visitor rather than once per card render. */
async function quoteFor(symbol, ctx, budget) {
  const cacheKey = new Request(`https://cache.local/quote/${symbol}`);
  const cache = caches.default;

  const hit = await cache.match(cacheKey);
  if (hit) return await hit.json();

  const quote = (await fromYahoo(symbol, budget)) || (await fromStooq(symbol, budget));
  const payload = quote || { price: null, changePct: null, prev: null, source: null };

  // Cache misses too, briefly, so an unknown ticker cannot be retried on every
  // single render by every visitor.
  const toCache = new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json",
               "cache-control": `public, max-age=${quote ? EDGE_TTL : 60}` },
  });
  ctx.waitUntil(cache.put(cacheKey, toCache.clone()));
  return payload;
}

/** Resolve with a bounded number of upstream requests in flight. */
async function mapLimited(items, limit, fn) {
  const results = {};
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      const key = items[idx];
      results[key] = await fn(key);
    }
  });
  await Promise.all(workers);
  return results;
}

function parseSymbols(raw) {
  return [...new Set(
    (raw || "")
      .split(",")
      .map((s) => s.trim().toUpperCase().replace(/\.(NS|BO)$/i, ""))
      .filter((s) => s && SYMBOL_RE.test(s))
  )].slice(0, MAX_SYMBOLS);
}

// ─── PASSWORD GATE ──────────────────────────────────────────────────────────

const SESSION_COOKIE = "mj_session";
const SESSION_DAYS = 30;
const FAILED_LOGIN_DELAY_MS = 1200;   // slows guessing; one guess per ~1.2s per connection

// Reachable without a session: the login screen itself, and what the browser
// fetches to offer installation (manifest, icons, service worker).
const LOGIN_PUBLIC = new Set(["/login", "/logout", "/manifest.webmanifest", "/sw.js"]);
const isPublicPath = (p) => LOGIN_PUBLIC.has(p) || p.startsWith("/icons/");

const enc = new TextEncoder();

function b64url(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** HMAC key derived from the password (or SESSION_SECRET if set), so changing
 *  the password signs every existing device out. */
async function sessionKey(env) {
  const secret = env.SESSION_SECRET || env.DASHBOARD_PASSWORD;
  return crypto.subtle.importKey("raw", enc.encode("mj-session:" + secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function sign(env, payload) {
  return b64url(await crypto.subtle.sign("HMAC", await sessionKey(env), enc.encode(payload)));
}

/** Equal-time comparison of two strings, via fixed-length digests. */
async function sameString(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function hasSession(request, env) {
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw) return false;
  const [v, exp, sig] = raw.split(".");
  if (v !== "v1" || !exp || !sig || !(Number(exp) > Date.now() / 1000)) return false;
  return sameString(sig, await sign(env, `v1.${exp}`));
}

async function sessionCookie(env, secure) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const value = `v1.${exp}.${await sign(env, `v1.${exp}`)}`;
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; ` +
         `HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function loginPage(failed) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0f172a"><meta name="robots" content="noindex">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" href="/icons/favicon-64.png">
<title>MJ Trading · Sign in</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
         background: radial-gradient(900px 500px at 15% -10%, rgba(99,102,241,.18), transparent 60%), #0f172a;
         color: #e2e8f0; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  form { width: 100%; max-width: 360px; background: #1e293b; border: 1px solid #2b3a52;
         border-radius: 18px; padding: 28px 24px; box-shadow: 0 20px 40px rgba(2,6,23,.5); }
  .logo { width: 44px; height: 44px; border-radius: 13px; margin-bottom: 14px;
          background: linear-gradient(135deg, #4f46e5, #a78bfa); display: grid; place-items: center; }
  h1 { margin: 0; font-size: 19px; color: #fff; }
  p { margin: 4px 0 20px; color: #94a3b8; font-size: 13px; }
  label { display: block; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
  input[type=password] { width: 100%; padding: 11px 12px; border-radius: 10px; font-size: 15px;
         background: #0f172a; border: 1px solid #3b4b66; color: #fff; outline: none; }
  input[type=password]:focus { border-color: #818cf8; box-shadow: 0 0 0 3px rgba(129,140,248,.2); }
  button { width: 100%; margin-top: 16px; padding: 11px; border: 0; border-radius: 10px; cursor: pointer;
           background: #4f46e5; color: #fff; font-size: 14px; font-weight: 600; }
  button:hover { background: #6366f1; }
  .err { margin: 12px 0 0; padding: 8px 10px; border-radius: 8px; font-size: 12.5px;
         background: rgba(251,113,133,.12); color: #fb7185; border: 1px solid rgba(251,113,133,.3); }
</style></head><body>
<form method="post" action="/login">
  <div class="logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.6"
    stroke-linecap="round" stroke-linejoin="round"><polyline points="3 17 9 11 13 15 21 7"/><polyline points="15 7 21 7 21 13"/></svg></div>
  <h1>MJ Trading</h1>
  <p>Private dashboard. Enter the password to continue.</p>
  <input type="text" name="username" value="mj-trading" autocomplete="username" hidden>
  <label for="pw">Password</label>
  <input id="pw" type="password" name="password" autocomplete="current-password" required autofocus>
  ${failed ? '<div class="err" role="alert">Wrong password. Try again.</div>' : ""}
  <button type="submit">Sign in</button>
</form></body></html>`;
  return new Response(html, {
    status: 401,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
               "x-robots-tag": "noindex" },
  });
}

async function handleLogin(request, env, url) {
  if (request.method === "GET") return loginPage(url.searchParams.has("e"));
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });

  let password = "";
  try { password = String((await request.formData()).get("password") || ""); } catch (_) {}
  if (!(await sameString(password, env.DASHBOARD_PASSWORD))) {
    await new Promise((r) => setTimeout(r, FAILED_LOGIN_DELAY_MS));
    return Response.redirect(new URL("/login?e=1", url).toString(), 303);
  }
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": await sessionCookie(env, url.protocol === "https:"),
               "cache-control": "no-store" },
  });
}

function handleLogout(url) {
  return new Response(null, {
    status: 303,
    headers: { location: "/login", "cache-control": "no-store",
               "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` +
                             (url.protocol === "https:" ? "; Secure" : "") },
  });
}

// ─── DATA FILES ─────────────────────────────────────────────────────────────

const DATA_DEFAULTS = { owner: "MJJorss", repo: "trade-dashboard-data", branch: "main" };
// Plain relative paths to the repo's data files only: no "..", no dotfiles.
const DATA_PATH_RE = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:json|csv)$/;

async function handleData(request, env, url) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  let path = "";
  try { path = decodeURIComponent(url.pathname.slice("/api/data/".length)); } catch (_) {}
  if (!DATA_PATH_RE.test(path) || path.split("/").some((seg) => seg.startsWith("."))) {
    return json({ error: "bad path" }, 400);
  }
  const owner = env.DATA_OWNER || DATA_DEFAULTS.owner;
  const repo = env.DATA_REPO || DATA_DEFAULTS.repo;
  const branch = env.DATA_BRANCH || DATA_DEFAULTS.branch;

  // With a token: the contents API, which serves private repos and is never
  // stale. Without one: raw.githubusercontent.com, as the page used to, with
  // the page's cache-buster passed through so its CDN copy is bypassed.
  // Website Job 1 (M, 21 Dec 2026): the capital write key (fine-grained, this
  // repo only, Contents read/write) also reads, so the data repo can go private
  // without a second secret. If the API refuses the key (401/403) or GitHub
  // errors (429/5xx), the public raw path is tried once: that keeps the site up
  // while the repo is public, and simply 404s once it is private.
  const token = dataReadToken(env);
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${path}` +
                 `?t=${encodeURIComponent(url.searchParams.get("t") || Date.now())}`;
  let upstream, headers = { "User-Agent": "mj-trading-worker" };
  if (token) {
    upstream = `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
    headers.Authorization = `Bearer ${token}`;
    headers.Accept = "application/vnd.github.raw";
    headers["X-GitHub-Api-Version"] = "2022-11-28";
  } else {
    upstream = rawUrl;
  }

  let res;
  try {
    res = await withTimeout((signal) => fetch(upstream, { signal, headers }), 15000);
  } catch (_) {
    return json({ error: "upstream timeout" }, 504, { "cache-control": "no-store" });
  }
  if (token && [401, 403, 429, 500, 502, 503, 504].indexOf(res.status) >= 0) {
    try {
      const alt = await withTimeout((signal) => fetch(rawUrl, { signal, headers: { "User-Agent": "mj-trading-worker" } }), 15000);
      if (alt.ok) res = alt;
    } catch (_) { /* keep the API's answer */ }
  }
  if (!res.ok) {
    return json({ error: `upstream ${res.status}`, file: path }, res.status === 404 ? 404 : 502,
                { "cache-control": "no-store" });
  }
  return new Response(res.body, {
    status: 200,
    headers: {
      "content-type": path.endsWith(".json") ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}

// ─── CAPITAL (MJ, 19 Dec 2026) ──────────────────────────────────────────────
// MJ sets two figures on the page: Swing capital and Small-strong basket
// capital. They are saved as capital.json in the data repo, which the live bot
// reads every run (trade-alerts capital_setting.py). This is the only writer.
//
//   POST /api/capital           {which: "swing"|"basket", amount,
//                                free_cash_entered, open_cost_at_save (Swing),
//                                confirm_big_change}
//   POST /api/capital/selftest  the same write path against capital_selftest.json,
//                               which it then deletes; never touches capital.json
//
// Rules: the password gate must be on (DASHBOARD_PASSWORD), a session is
// needed (the gate above returns 401 without one), the Origin header must be
// this site's own, whole rupees between Rs 1,00,000 and Rs 5,00,00,000, and a
// change of more than 25% from the saved figure needs confirm_big_change.
// Written with the GitHub contents API and the current sha, retrying once on a
// 409 conflict, using CAPITAL_WRITE_TOKEN (or GITHUB_TOKEN). No token is ever
// sent to the browser. Reading stays on GET /api/data/capital.json.

const CAPITAL_PATH = "capital.json";
const CAPITAL_SELFTEST_PATH = "capital_selftest.json";
const CAPITAL_MIN = 100000;          // Rs 1,00,000
const CAPITAL_MAX = 50000000;        // Rs 5,00,00,000
const CAPITAL_BIG_CHANGE = 0.25;     // more than 25% needs confirm_big_change
const CAPITAL_HISTORY_MAX = 500;

function noStore(body, status) {
  return json(body, status || 200, { "cache-control": "no-store" });
}

/** "2026-12-21 09:05" in IST. */
function istStamp(d) {
  return new Date((d || new Date()).getTime() + 330 * 60000).toISOString().slice(0, 16).replace("T", " ");
}

function utf8ToB64(s) {
  const bytes = enc.encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64ToUtf8(b64) {
  const bin = atob(String(b64 || "").replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function isWholeRupees(v) {
  return typeof v === "number" && Number.isInteger(v);
}

/** Checks a save request against the saved file. Returns {error, status, ...}
 *  or {record, historyRow}. Pure: the self-test and the real save share it. */
function capitalChange(body, current, nowStamp) {
  if (!body || typeof body !== "object") return { status: 400, error: "send a JSON object" };
  const which = body.which;
  if (which !== "swing" && which !== "basket") return { status: 400, error: "which must be \"swing\" or \"basket\"" };
  const amount = body.amount;
  if (!isWholeRupees(amount)) return { status: 400, error: "amount must be whole rupees" };
  if (amount < CAPITAL_MIN || amount > CAPITAL_MAX) {
    return { status: 400, error: "amount must be between Rs 1,00,000 and Rs 5,00,00,000" };
  }
  const record = { amount: amount };
  if (which === "swing") {
    const free = body.free_cash_entered, open = body.open_cost_at_save;
    if (!isWholeRupees(free) || free < 0) return { status: 400, error: "free_cash_entered must be whole rupees, 0 or more" };
    if (!isWholeRupees(open) || open < 0) return { status: 400, error: "open_cost_at_save must be whole rupees, 0 or more" };
    if (Math.abs(free + open - amount) > 1) {
      return { status: 400, error: "amount must equal free_cash_entered + open_cost_at_save" };
    }
    record.free_cash_entered = free;
    record.open_cost_at_save = open;
  }
  const prev = current && current[which] && isWholeRupees(current[which].amount) ? current[which].amount : null;
  if (prev && Math.abs(amount - prev) / prev > CAPITAL_BIG_CHANGE && body.confirm_big_change !== true) {
    return { status: 409, error: "confirm_big_change", needs_confirm: true, old: prev, new: amount,
             change_pct: Math.round((amount - prev) / prev * 1000) / 10 };
  }
  record.set_at_ist = nowStamp;
  record.set_by = "website";
  return { which: which, record: record, historyRow: { which: which, old: prev, new: amount, at_ist: nowStamp } };
}

/** The key /api/data reads with: GITHUB_TOKEN if set, else the capital write key. */
function dataReadToken(env) {
  return env.GITHUB_TOKEN || env.CAPITAL_WRITE_TOKEN || "";
}

function capitalToken(env) {
  if (env.CAPITAL_WRITE_TOKEN) return { token: env.CAPITAL_WRITE_TOKEN, name: "CAPITAL_WRITE_TOKEN" };
  if (env.GITHUB_TOKEN) return { token: env.GITHUB_TOKEN, name: "GITHUB_TOKEN" };
  return { token: "", name: null };
}

/** What kind of key it is, from its prefix only (the value never leaves here). */
function keyKind(token) {
  if (!token) return "none";
  if (token.indexOf("github_pat_") === 0) return "fine-grained";
  if (token.indexOf("ghp_") === 0) return "classic";
  return "other";
}

async function ghContents(env, token, path, method, payload) {
  const owner = env.DATA_OWNER || DATA_DEFAULTS.owner;
  const repo = env.DATA_REPO || DATA_DEFAULTS.repo;
  const branch = env.DATA_BRANCH || DATA_DEFAULTS.branch;
  let url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  if (method === "GET") url += `?ref=${encodeURIComponent(branch)}`;
  const init = {
    method: method,
    headers: { "User-Agent": "mj-trading-worker", Accept: "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28", Authorization: `Bearer ${token}` },
  };
  if (payload) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(Object.assign({ branch: branch }, payload));
  }
  return withTimeout((signal) => fetch(url, Object.assign(init, { signal: signal })), 15000);
}

/** {status, sha, data}: status 200 (read), 404 (no file) or the error status. */
async function readRepoJson(env, token, path) {
  const res = await ghContents(env, token, path, "GET");
  if (res.status === 404) return { status: 404, sha: null, data: null };
  if (!res.ok) return { status: res.status, sha: null, data: null };
  const meta = await res.json();
  let data = null;
  try { data = JSON.parse(b64ToUtf8(meta.content)); } catch (_) { data = null; }
  return { status: 200, sha: meta.sha || null, data: data };
}

/** Read, build, write with the current sha; on a 409 conflict read again and
 *  retry once. build(current) returns {error...} to refuse, or the next file.
 *  firstSha (self-test only) forces a stale sha on the first attempt. */
async function writeRepoJson(env, token, path, message, build, firstSha) {
  const log = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const cur = await readRepoJson(env, token, path);
    log.push({ read: cur.status });
    if (cur.status !== 200 && cur.status !== 404) return { status: cur.status, error: "read failed", log: log };
    const next = build(cur.data);
    if (next && next.error) return Object.assign({ refused: true }, next, { log: log });
    const sha = attempt === 1 && firstSha ? firstSha : cur.sha;
    const payload = { message: message, content: utf8ToB64(JSON.stringify(next, null, 2) + "\n") };
    if (sha) payload.sha = sha;
    const put = await ghContents(env, token, path, "PUT", payload);
    log.push({ write: put.status });
    if (put.status === 200 || put.status === 201) return { status: put.status, file: next, log: log };
    if (put.status === 409 && attempt === 1) continue;
    return { status: put.status, error: "write failed", log: log };
  }
  return { status: 409, error: "write conflict twice", log: log };
}

function nextCapitalFile(current, change) {
  const out = current && typeof current === "object" ? JSON.parse(JSON.stringify(current)) : {};
  out[change.which] = change.record;
  out.history = (Array.isArray(out.history) ? out.history : []).concat([change.historyRow]).slice(-CAPITAL_HISTORY_MAX);
  return out;
}

/** Same-site requests only: the browser's Origin must be this site's. */
function capitalGuard(request, env, url) {
  if (!env.DASHBOARD_PASSWORD) {
    return noStore({ error: "saving is off: the password gate (DASHBOARD_PASSWORD) is not set" }, 503);
  }
  if (request.method !== "POST") return noStore({ error: "method not allowed" }, 405);
  if (request.headers.get("Origin") !== url.origin) return noStore({ error: "wrong origin" }, 403);
  return null;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 4096) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

function writeFailure(r, key) {
  if (r.status === 403 || r.status === 404 || r.status === 401) {
    return noStore({ error: "the website's key cannot write to the data repo", github_status: r.status,
                     key_name: key.name, key_kind: keyKind(key.token) }, 502);
  }
  return noStore({ error: r.error || "write failed", github_status: r.status }, 502);
}

async function handleCapital(request, env, url) {
  const bad = capitalGuard(request, env, url);
  if (bad) return bad;
  const body = await readBody(request);
  if (!body) return noStore({ error: "send a JSON object" }, 400);
  const key = capitalToken(env);
  if (!key.token) return noStore({ error: "no write key (CAPITAL_WRITE_TOKEN) on the website", key_kind: "none" }, 503);
  const stamp = istStamp();
  let change = null;
  const r = await writeRepoJson(env, key.token, CAPITAL_PATH,
    `Capital: ${body.which === "basket" ? "basket" : "Swing"} figure saved from the website (${stamp} IST)`,
    (current) => {
      change = capitalChange(body, current, stamp);
      return change.error ? change : nextCapitalFile(current, change);
    });
  if (r.refused) {
    const out = Object.assign({}, r);
    delete out.refused; delete out.log;
    return noStore(out, r.status);
  }
  if (r.error) return writeFailure(r, key);
  return noStore({ ok: true, which: change.which, record: r.file[change.which], capital: r.file });
}

/** End-to-end check of the write path on capital_selftest.json: create, update,
 *  update with a stale sha (409 then the retry), a refused big change, read
 *  back, delete. capital.json is never named here. */
async function handleCapitalSelftest(request, env, url) {
  const bad = capitalGuard(request, env, url);
  if (bad) return bad;
  const key = capitalToken(env);
  const steps = [];
  const report = (ok, extra) => noStore(Object.assign({
    ok: ok, file: CAPITAL_SELFTEST_PATH, capital_json_touched: false,
    key_name: key.name, key_kind: keyKind(key.token), steps: steps,
  }, extra || {}), 200);
  if (!key.token) return report(false, { error: "no write key on the website" });
  const stamp = istStamp();
  const save = async (bodyIn, firstSha) => {
    let change = null;
    const r = await writeRepoJson(env, key.token, CAPITAL_SELFTEST_PATH, `Capital self-test (${stamp} IST), deleted at once`,
      (current) => {
        change = capitalChange(bodyIn, current, stamp);
        if (change.error) return change;
        const f = nextCapitalFile(current, change);
        f.selftest = "Written by the website's self-test and deleted at once. The bot never reads this file.";
        return f;
      }, firstSha);
    return r;
  };
  const swing = (amount) => ({ which: "swing", amount: amount, free_cash_entered: amount, open_cost_at_save: 0 });
  const pre = await readRepoJson(env, key.token, CAPITAL_SELFTEST_PATH);
  if (pre.status === 200) {   // a leftover from an interrupted run: remove it first
    const del0 = await ghContents(env, key.token, CAPITAL_SELFTEST_PATH, "DELETE",
                                  { message: "Capital self-test: remove a leftover", sha: pre.sha });
    steps.push({ step: "remove a leftover self-test file", ok: del0.ok, status: del0.status });
  }
  const a = await save(swing(1500000));
  steps.push({ step: "create with Rs 15,00,000", ok: a.status === 201 || a.status === 200, status: a.status, log: a.log });
  if (!(a.status === 201 || a.status === 200)) {
    return report(false, { error: (a.status === 403 || a.status === 404 || a.status === 401)
      ? "the website's key cannot write to the data repo" : "write failed", github_status: a.status });
  }
  const b = await save(swing(1600000));
  steps.push({ step: "update to Rs 16,00,000 with the current sha", ok: b.status === 200, status: b.status, log: b.log });
  const oldSha = (await readRepoJson(env, key.token, CAPITAL_SELFTEST_PATH)).sha;
  const c0 = await save(swing(1650000));
  const c = await save(swing(1700000), oldSha);   // oldSha is stale after c0: forces a 409 first
  const sawConflict = (c.log || []).some((x) => x.write === 409);
  steps.push({ step: "update with a stale sha: 409, then the retry succeeds", ok: c0.status === 200 && c.status === 200 && sawConflict,
               status: c.status, log: c.log });
  const d = await save(swing(5000000));
  steps.push({ step: "a change over 25% without confirm_big_change is refused", ok: d.refused === true && d.status === 409,
               status: d.status });
  const v = await save({ which: "swing", amount: 99999, free_cash_entered: 99999, open_cost_at_save: 0 });
  steps.push({ step: "an amount under Rs 1,00,000 is refused", ok: v.refused === true && v.status === 400, status: v.status });
  const back = await readRepoJson(env, key.token, CAPITAL_SELFTEST_PATH);
  const readOk = back.status === 200 && back.data && back.data.swing && back.data.swing.amount === 1700000 &&
                 Array.isArray(back.data.history) && back.data.history.length === 4;
  steps.push({ step: "read back: Rs 17,00,000 with 4 history rows", ok: readOk, status: back.status });
  const del = back.sha ? await ghContents(env, key.token, CAPITAL_SELFTEST_PATH, "DELETE",
                                          { message: "Capital self-test: delete", sha: back.sha }) : { ok: false, status: 0 };
  steps.push({ step: "delete the self-test file", ok: del.ok, status: del.status });
  const gone = await readRepoJson(env, key.token, CAPITAL_SELFTEST_PATH);
  steps.push({ step: "the self-test file is gone", ok: gone.status === 404, status: gone.status });
  return report(steps.every((s) => s.ok));
}

// Policies the _headers file sets for direct edge serving, repeated here
// because with run_worker_first every asset now comes through the Worker.
function withAssetHeaders(res, pathname) {
  if (!["/", "/index.html", "/sw.js", "/manifest.webmanifest"].includes(pathname)) return res;
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "no-cache, must-revalidate");
  if (pathname === "/manifest.webmanifest") out.headers.set("content-type", "application/manifest+json");
  return out;
}

/* ─── BSE from Cloudflare: a test (Dec 2026) ───────────────────────────────
   BSE refuses GitHub's runners, so FCIS reads BSE from a feed the laptop
   pushes each morning, and a day the laptop misses is a gap. This page asks
   BSE for one day the way the fetcher does (cookie page first, then the
   announcement API with Chrome's headers) and reports what came back, to
   learn whether a Cloudflare Worker can be FCIS's BSE source. Behind the
   password gate like every /api/ path; read-only; no secrets involved.
   One day is at most 1 + BSE_TEST_PAGES subrequests (free plan cap: 50). */
const BSE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BSE_COOKIE_PAGE = "https://www.bseindia.com/corporates/ann.html";
const BSE_API = "https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w";
const BSE_TEST_PAGES = 30;   // 50 filings a page; a normal day is 500-800 filings

function setCookies(res) {
  const h = res.headers;
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  if (typeof h.getAll === "function") { try { return h.getAll("set-cookie"); } catch (e) { /* not Cloudflare */ } }
  const one = h.get("set-cookie");
  return one ? [one] : [];
}

/** BSE's Akamai cookies from its announcements page, as one Cookie header. */
async function bseCookies() {
  const r = await fetch(BSE_COOKIE_PAGE, { headers: { "User-Agent": BSE_UA, "Accept": "text/html" }, redirect: "follow" });
  const jar = setCookies(r).map((c) => c.split(";")[0]).filter(Boolean);
  return { status: r.status, names: jar.map((c) => c.split("=")[0]), header: jar.join("; ") };
}

/** One page (50 filings) of a day: { status, rows } with rows null when BSE refused. */
async function bsePage(day, page, cookie) {
  const headers = {
    "User-Agent": BSE_UA, "Accept": "application/json, text/plain, */*", "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.bseindia.com/", "Origin": "https://www.bseindia.com",
    "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty",
  };
  if (cookie) headers.Cookie = cookie;
  const q = new URLSearchParams({ pageno: String(page), strCat: "-1", strPrevDate: day, strScrip: "",
    strSearch: "P", strToDate: day, strType: "C", subcategory: "-1" });
  const r = await fetch(BSE_API + "?" + q.toString(), { headers });
  const text = await r.text();
  if (r.status !== 200) return { status: r.status, rows: null, note: text.slice(0, 80) };
  try {
    return { status: 200, rows: JSON.parse(text).Table || [] };
  } catch (e) {
    return { status: 200, rows: null, note: "not JSON: " + text.slice(0, 80) };
  }
}

/* ─── BSE for FCIS (Dec 2026) ───────────────────────────────────────────────
   The FCIS run on GitHub asks here first for each BSE day of its window (the
   laptop feed is the backup). Not behind the password gate (GitHub has no
   session cookie): the X-FCIS-Key header must equal the FCIS_BSE_KEY secret,
   set in Cloudflare and in trade-alerts' GitHub secrets. Without that secret
   the endpoint is off (503).
   GET /api/bse/day?day=YYYYMMDD&from_page=1 → up to BSE_DAY_PAGES pages:
   { day, from_page, rows, complete, next_page, refused }. complete = the day's
   last page was reached; next_page = ask again from there (busy results days
   run past one call's 50-subrequest cap). Rows carry only what FCIS reads. */
const BSE_DAY_PAGES = 40;
const BSE_FIELDS = ["NEWSID", "SCRIP_CD", "DT_TM", "NEWS_DT", "HEADLINE", "NEWSSUB",
  "CATEGORYNAME", "SUBCATNAME", "ATTACHMENTNAME"];

async function handleBseDay(request, env, url) {
  const noStore = { "cache-control": "no-store" };
  if (!env.FCIS_BSE_KEY) return json({ error: "not configured" }, 503, noStore);
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405, noStore);
  if (!(await sameString(request.headers.get("x-fcis-key") || "", env.FCIS_BSE_KEY))) {
    return json({ error: "bad key" }, 401, noStore);
  }
  const day = url.searchParams.get("day") || "";
  if (!/^20\d{6}$/.test(day)) return json({ error: "day must be YYYYMMDD" }, 400, noStore);
  const fromPage = parseInt(url.searchParams.get("from_page") || "1", 10);
  if (!(fromPage >= 1 && fromPage <= 400)) return json({ error: "from_page must be 1-400" }, 400, noStore);

  const out = { day, from_page: fromPage, rows: [], complete: false, next_page: null, refused: false, pages: 0 };
  let cookie = "";
  try {
    cookie = (await bseCookies()).header;
  } catch (e) { /* the API sometimes answers without them */ }
  let page = fromPage;
  for (; page < fromPage + BSE_DAY_PAGES; page++) {
    let res;
    try {
      res = await bsePage(day, page, cookie);
    } catch (e) {
      res = { status: "error", rows: null, note: String(e && e.message || e).slice(0, 80) };
    }
    out.pages++;
    if (res.rows === null) {
      out.refused = true;
      out.note = "page " + page + ": " + res.status + (res.note ? " " + res.note : "");
      break;
    }
    if (!res.rows.length) { out.complete = true; break; }
    for (const x of res.rows) {
      const keep = {};
      for (const f of BSE_FIELDS) if (x[f] != null) keep[f] = x[f];
      out.rows.push(keep);
    }
  }
  if (!out.complete && !out.refused) out.next_page = page;
  out.filings = out.rows.length;
  return json(out, 200, noStore);
}

async function handleBseTest(request, url) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const day = url.searchParams.get("day") || "";
  if (!/^20\d{6}$/.test(day)) return json({ error: "day must be YYYYMMDD" }, 400);
  const pagesWanted = Math.min(BSE_TEST_PAGES, Math.max(1, parseInt(url.searchParams.get("pages") || "1", 10) || 1));
  const started = Date.now();
  const out = { day, colo: (request.cf && request.cf.colo) || "", cookie_page: null, cookie_names: [],
    pages: [], filings: 0, first: null, last: null, answered: false, verdict: "" };

  let cookie = "";
  try {
    const c = await bseCookies();
    out.cookie_page = c.status;
    out.cookie_names = c.names;
    cookie = c.header;
  } catch (e) {
    out.cookie_page = "error: " + String(e && e.message || e).slice(0, 120);
  }

  for (let page = 1; page <= pagesWanted; page++) {
    const rec = { page, status: null, rows: 0 };
    let res;
    try {
      res = await bsePage(day, page, cookie);
    } catch (e) {
      res = { status: "error", rows: null, note: String(e && e.message || e).slice(0, 120) };
    }
    rec.status = res.status;
    if (res.rows === null) {
      rec.note = res.note || "";
      out.pages.push(rec);
      break;
    }
    rec.rows = res.rows.length;
    out.filings += res.rows.length;
    if (res.rows.length) {
      const pick = (x) => ({ newsid: x.NEWSID, time: x.DT_TM || x.NEWS_DT, scrip: x.SCRIP_CD,
        headline: String(x.HEADLINE || x.NEWSSUB || "").slice(0, 90) });
      if (!out.first) out.first = pick(res.rows[0]);
      out.last = pick(res.rows[res.rows.length - 1]);
    }
    out.pages.push(rec);
    if (!res.rows.length) break;
  }
  out.answered = out.pages.length > 0 && out.pages[0].status === 200 && !out.pages[0].note;
  out.verdict = out.answered
    ? (out.filings ? "BSE answers Cloudflare: " + out.filings + " filings read" : "BSE answered, with no filings for that day")
    : "BSE refused Cloudflare (first page: " + (out.pages.length ? out.pages[0].status : "not reached") + ")";
  out.ms = Date.now() - started;
  return json(out, 200, { "cache-control": "no-store" });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // FCIS on GitHub: its own key instead of a session (see handleBseDay)
    if (url.pathname === "/api/bse/day") return handleBseDay(request, env, url);

    if (env.DASHBOARD_PASSWORD) {
      if (url.pathname === "/login") return handleLogin(request, env, url);
      if (url.pathname === "/logout") return handleLogout(url);
      if (!isPublicPath(url.pathname) && !(await hasSession(request, env))) {
        if (url.pathname.startsWith("/api/")) {
          return json({ error: "sign in required" }, 401, { "cache-control": "no-store" });
        }
        return loginPage(false);
      }
    } else if (url.pathname === "/login" || url.pathname === "/logout") {
      return Response.redirect(new URL("/", url).toString(), 303);
    }

    if (url.pathname.startsWith("/api/data/")) return handleData(request, env, url);
    if (url.pathname === "/api/capital") return handleCapital(request, env, url);
    if (url.pathname === "/api/capital/selftest") return handleCapitalSelftest(request, env, url);
    if (url.pathname === "/api/bse-test") return handleBseTest(request, url);

    if (url.pathname === "/api/price" || url.pathname === "/api/prices") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }

      const symbols = url.pathname === "/api/price"
        ? parseSymbols(url.searchParams.get("symbol"))
        : parseSymbols(url.searchParams.get("symbols"));

      if (!symbols.length) {
        return json({ error: "no valid symbols" }, 400);
      }

      // One budget shared by the whole invocation. A symbol that cannot be
      // funded returns null rather than taking the batch down with it.
      let spent = 0;
      const budget = { take: () => (spent < SUBREQUEST_BUDGET ? (spent++, true) : false) };

      const quotes = await mapLimited(symbols, CONCURRENCY, (s) => quoteFor(s, ctx, budget));

      if (url.pathname === "/api/price") {
        const only = quotes[symbols[0]];
        return only && only.price != null
          ? json(only)
          : json({ error: "not found", symbol: symbols[0] }, 404);
      }
      return json(quotes);
    }

    /* Everything else is the static site. With run_worker_first (see
       wrangler.jsonc) every asset request reaches this line after the gate,
       so the cache policy from _headers is applied here as well. */
    return withAssetHeaders(await env.ASSETS.fetch(request), url.pathname);
  },
};
