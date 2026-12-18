// Atnav job site: one Cloudflare Worker.
//   GET  /                   the search page (static files in site/public)
//   GET  /api/search?q=      roles that fit a plain-language search ("remote sales manager")
//   GET  /api/ticker         60 freshly read roles (title, company, place, link) for the header's moving board
//   scheduled (every 5 min)  refresh 10 boards a run, round and round (each board about hourly);
//                            each day, the first full round after 5 AM Pacific sends the Breakdowns that are due
//   POST /api/subscribe      name, email, search -> confirmation email (double opt-in)
//   GET  /admin, /api/roles  the full board with filters, behind ADMIN_PASSWORD (us only)
//   GET|POST /confirm?t=...  GET asks; POST confirms a sign-up and sends the first Breakdown
//   GET|POST /unsubscribe?t= deletes the subscriber
//   GET|POST /often?t=&f=    (POST acts) switch to daily, weekly (Mondays) or monthly (first Monday) Breakdowns
//   GET|POST /manage?t=      edit, add (up to 3) or remove a subscriber's searches; offer referrals
//   GET|POST /refer          join (from /manage) or leave (?remove=) the former-teammates referral list
//   GET|POST /api/referrers  the referral list for us (ADMIN_PASSWORD); POST ?remove=id takes one off
//   GET|POST /fb?t=&r=&v=    (POST acts) "More like this" / "Not for me" on one role, from an email
//   GET|POST /hired?t=       "I got a job": counts the hire and removes the subscriber
//   GET  /api/stats          hires so far, people who landed this month, open roles, companies
//   POST /api/pass           "Pass it on": send a role to the people who search for that kind of work
//   POST /api/landed         "I landed": add one to this month's count, with a first name if they choose
//   GET|POST /api/landers    the names waiting to be shown, for us (ADMIN_PASSWORD); POST ?approve= or ?hide=
//   POST /api/visit          first-visit check for the page tour
//   POST /api/resend-webhook bounces and spam complaints stop emails to that address
//   scheduled                each morning: refresh the job boards a batch at a time, then email
//                            every confirmed subscriber the new roles that match them.
// Tests may set env.TODAY (YYYY-MM-DD) to pin the date a confirm records.
// Links in emails never change anything by being opened: mail scanners at work open every link.
// Each one shows a page with a button, and only that button's POST acts.
// Nothing here applies to jobs. Email goes through Cloudflare Email Service (the EMAIL binding),
// or Resend if only RESEND_API_KEY is set. Secrets: ADMIN_PASSWORD, VISITOR_SALT, optional RESEND_API_KEY and RESEND_WEBHOOK_SECRET. Vars: SITE_URL, FROM_EMAIL, REPLY_TO.

import config from "../public/config.json" with { type: "json" };
import boards from "./boards.json" with { type: "json" };
import contacts from "../public/contacts.json" with { type: "json" };
import { compile, tag, matches, parse, describe, readPosting, yearsToLevels, fits, rank, isFresh, edgeOf, edgeBadge, reachOut, STAGES, KINDS } from "../public/match.js";

const C = compile(config);
// Boards per cron run: enough that a 5-minute cron reads every board about once an hour (12 runs),
// capped at 40 so a run stays under the free plan's 50 outbound requests.
const batchSize = (n) => Math.min(40, Math.max(10, Math.ceil(n / 12)));
const MAX_EMAIL_ROLES = 10; // Donta (Dec 18): ten roles in every Breakdown, each with a short brief
// Donta (Dec 18): each subscriber picks how often. Weekly is Mondays, monthly the first Monday.
export const FREQUENCIES = ["daily", "weekly", "monthly"];
const WHEN = { daily: "every morning", weekly: "every Monday", monthly: "on the first Monday of each month" };
const PERIOD = { daily: "today", weekly: "this week", monthly: "this month" };
const freqOf = (s) => (FREQUENCIES.includes(s?.frequency) ? s.frequency : "weekly");

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      // Awaited here, so an error anywhere in a route gets the JSON answer below, not a platform error page.
      const res = await route(req, url, env, ctx);
      if (res) return res;
    } catch (e) {
      console.error(e);
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(morning(env, new Date(event.scheduledTime)));
  },
};

const MAX_BODY = 64 * 1024; // every form and sign-up is far smaller

async function route(req, url, env, ctx) {
      if (req.method === "POST" && Number(req.headers.get("content-length") || 0) > MAX_BODY) return json({ error: "That's too much to send." }, 413);
      if (url.pathname === "/api/search" && req.method === "GET") return cached(req, ctx, () => searchResponse(url, env));
      if (url.pathname === "/api/ticker" && req.method === "GET") return tickerResponse(env);
      if (url.pathname === "/api/roles" || url.pathname === "/api/visitors" || url.pathname === "/api/referrers" || url.pathname === "/api/landers" || url.pathname.startsWith("/admin")) {
        if (!isAdmin(req, env))
          return new Response("Sign in", { status: 401, headers: { "www-authenticate": 'Basic realm="admin"' } });
        if (url.pathname === "/api/roles") return rolesResponse(env);
        if (url.pathname === "/api/visitors") return visitorsResponse(env);
        if (url.pathname === "/api/referrers") return referrersAdmin(req, url, env);
        if (url.pathname === "/api/landers") return landersAdmin(req, url, env);
      }
      if (url.pathname === "/api/subscribe" && req.method === "POST") return subscribe(req, env);
      if (url.pathname === "/confirm") return confirm(req, url, env);
      if (url.pathname === "/unsubscribe") return unsubscribe(req, url, env);
      if (url.pathname === "/often") return often(req, url, env);
      if (url.pathname === "/manage") return manage(req, url, env);
      if (url.pathname === "/refer") return refer(req, url, env);
      if (url.pathname === "/fb") return feedback(req, url, env);
      if (url.pathname === "/hired") return hired(req, url, env);
      if (url.pathname === "/api/stats" && req.method === "GET") return statsResponse(env);
      if (url.pathname === "/api/visit" && req.method === "POST") return visit(req, env);
      if (url.pathname === "/api/pass" && req.method === "POST") return pass(req, env);
      if (url.pathname === "/api/landed" && req.method === "POST") return landed(req, env);
      if (url.pathname === "/api/resend-webhook" && req.method === "POST") return resendWebhook(req, env);
      return null;
}

// ---------- roles ----------

// The admin pages and the full role list: HTTP Basic sign-in, any user name, ADMIN_PASSWORD.
// Without ADMIN_PASSWORD set they stay closed.
function isAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const [kind, value] = (req.headers.get("authorization") || "").split(" ");
  if (kind !== "Basic" || !value) return false;
  let pass;
  try {
    pass = atob(value).split(":").slice(1).join(":");
  } catch {
    return false;
  }
  const a = new TextEncoder().encode(pass);
  const b = new TextEncoder().encode(env.ADMIN_PASSWORD);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function rolesResponse(env) {
  return json(await openRoles(env), 200, { "cache-control": "private, max-age=300" });
}

const MAX_RESULTS = 200;

// A few recent roles for the moving board in the header: title, company and place only.
async function tickerResponse(env) {
  const { results } = await env.DB.prepare(
    "SELECT title, company, geo, url, first_seen FROM roles WHERE open = 1 ORDER BY last_seen DESC, first_seen DESC LIMIT 60",
  ).all();
  return json(results.filter((r) => String(r.url).startsWith("https://")), 200, { "cache-control": "public, max-age=600" });
}

async function searchResponse(url, env) {
  const q = (url.searchParams.get("q") || "").slice(0, 300);
  const prefs = parse(q, C);
  if (!understood(prefs))
    return json({ understood: null, roles: [], total: 0 }, 200, { "cache-control": "public, max-age=300" });
  const found = rank(matches(await openRoles(env), prefs, config), env.TODAY || today());
  const team = await teammates(env);
  const passed = await passCounts(env);
  const roles = found.slice(0, MAX_RESULTS).map((r) => ({
    id: r.id, company: r.company, title: r.title, url: r.url, comp: r.comp, level: r.level, places: r.places, geo: r.geo,
    first_seen: r.first_seen, kind: r.kind, sponsor: r.sponsor, years: r.years, edge: r.edge, stage: r.stage, fit: r.fit, ...reachOut(r, contacts),
    teammates: team[r.company] || [],
    ...(passed[r.id] ? { passed: passed[r.id] } : {}),
  }));
  return json({ understood: describe(prefs, config), roles, total: found.length }, 200, { "cache-control": "public, max-age=300" });
}

const today = (d = new Date()) => d.toISOString().slice(0, 10);

// A search names a kind of role, or failing that, words to look for in job titles.
const understood = (p) => p.functions.length > 0 || (p.keywords?.length ?? 0) > 0;

// Searches are read-heavy: keep each answer in Cloudflare's edge cache for 5 minutes, keyed on the
// lower-cased words, so a busy day reads the roles table once per search rather than once per visitor.
async function cached(req, ctx, make) {
  const cache = globalThis.caches?.default;
  if (!cache) return make();
  const url = new URL(req.url);
  url.search = `?q=${encodeURIComponent((url.searchParams.get("q") || "").trim().toLowerCase().replace(/\s+/g, " "))}`;
  const key = new Request(url.toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await make();
  if (res.ok) ctx?.waitUntil?.(cache.put(key, res.clone()));
  return res;
}

// Resend tells us when an address bounces for good or marks us as spam; we stop emailing it at once,
// which keeps the sending domain's reputation healthy. Signed with Svix (RESEND_WEBHOOK_SECRET).
export async function verifySvix(req, body, secret) {
  const id = req.headers.get("svix-id"), ts = req.headers.get("svix-timestamp"), sigs = req.headers.get("svix-signature") || "";
  if (!secret || !id || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  let raw;
  try {
    raw = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  const want = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return sigs.split(" ").some((s) => s.split(",")[1] === want);
}

async function resendWebhook(req, env) {
  const body = await req.text();
  if (!(await verifySvix(req, body, env.RESEND_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 401);
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return json({ error: "bad body" }, 400);
  }
  const hard = event.type === "email.complained" || (event.type === "email.bounced" && (event.data?.bounce?.type || "Permanent") === "Permanent");
  if (hard)
    for (const to of [].concat(event.data?.to || []))
      await env.DB.batch([
        env.DB.prepare("DELETE FROM feedback WHERE subscriber_id IN (SELECT id FROM subscribers WHERE email = ?)").bind(String(to).trim().toLowerCase()),
        env.DB.prepare("DELETE FROM subscribers WHERE email = ?").bind(String(to).trim().toLowerCase()),
      ]);
  return json({ ok: true });
}

async function statsResponse(env) {
  const hires = await env.DB.prepare("SELECT value FROM state WHERE key = 'hires'").first();
  const open = await env.DB.prepare("SELECT count(*) AS roles, count(DISTINCT company) AS companies FROM roles WHERE open = 1").first();
  const month = `${(env.TODAY || today()).slice(0, 7)}-01`;
  const land = await env.DB.prepare("SELECT count(*) AS n FROM landed WHERE at >= ?").bind(month).first();
  const { results: names } = await env.DB.prepare(
    "SELECT name FROM landed WHERE at >= ? AND show = 1 AND approved = 1 AND name IS NOT NULL ORDER BY at DESC LIMIT 8",
  ).bind(month).all();
  return json({ hires: Number(hires?.value || 0), landed: land?.n || 0, names: names.map((x) => x.name), roles: open?.roles || 0, companies: open?.companies || 0 },
    200, { "cache-control": "public, max-age=300" });
}

// ---------- in this together ----------

// "Pass it on": someone saw a role that isn't right for them and sent it on. It goes into the next
// Breakdown of every subscriber whose search it fits, and the page shows how many passed it on.
// Nothing is posted anywhere and nobody is named. One visitor counts once a role, up to 30 an hour.
const PASS_DAYS = 30;
async function pass(req, env) {
  const body = await req.json().catch(() => ({}));
  const id = typeof body?.id === "string" ? body.id.slice(0, 200) : "";
  const role = id && (await env.DB.prepare("SELECT id FROM roles WHERE id = ? AND open = 1").bind(id).first());
  if (!role) return json({ error: "That role isn't open any more." }, 404);
  const who = (await visitorHash(req, env)) || "unknown";
  const hour = new Date(Date.now() - 3_600_000).toISOString();
  const recent = await env.DB.prepare("SELECT count(*) AS n FROM passes WHERE hash = ? AND at > ?").bind(who, hour).first();
  if ((recent?.n || 0) >= 30) return json({ error: "That's a lot of passing on. Try again in an hour." }, 429);
  await env.DB.prepare("INSERT OR IGNORE INTO passes (role_id, hash, at) VALUES (?, ?, ?)").bind(id, who, new Date().toISOString()).run();
  PASSES.delete(env.DB);
  const n = await env.DB.prepare("SELECT count(*) AS n FROM passes WHERE role_id = ?").bind(id).first();
  return json({ ok: true, passed: n?.n || 1 });
}

// How many people passed on each role in the last 30 days, re-read each minute.
const PASSES = new WeakMap();
async function passCounts(env) {
  const hit = PASSES.get(env.DB);
  if (!env.TODAY && hit && Date.now() - hit.at < 60e3) return hit.map;
  const since = new Date(Date.now() - PASS_DAYS * 864e5).toISOString();
  const { results } = await env.DB.prepare("SELECT role_id, count(*) AS n FROM passes WHERE at > ? GROUP BY role_id").bind(since).all();
  const map = Object.fromEntries(results.map((r) => [r.role_id, r.n]));
  PASSES.set(env.DB, { at: Date.now(), map });
  return map;
}

// Roles passed on since `since` (an ISO time), with when they were last passed on.
async function passedSince(env, since) {
  const { results } = await env.DB.prepare("SELECT role_id, max(at) AS at FROM passes WHERE at > ? GROUP BY role_id").bind(since).all();
  return new Map(results.map((r) => [r.role_id, r.at]));
}

// A first name to show: one word of letters, up to 20. Anything else is kept off the page.
export function firstName(v) {
  const w = String(v || "").trim().split(/\s+/)[0] || "";
  return /^[\p{L}][\p{L}'’-]{0,19}$/u.test(w) ? w[0].toUpperCase() + w.slice(1) : null;
}

// "I landed": one more on this month's count. A first name shows only after we approve it.
// One visitor counts once a month.
async function landed(req, env) {
  const body = await req.json().catch(() => ({}));
  if (body?.website) return json({ ok: true }); // honeypot
  const who = await visitorHash(req, env);
  const now = new Date();
  const month = `${(env.TODAY || today(now)).slice(0, 7)}-01`;
  if (who && (await env.DB.prepare("SELECT id FROM landed WHERE hash = ? AND at >= ?").bind(who, month).first())) return json({ ok: true, again: true });
  const name = firstName(body?.name);
  await env.DB.prepare("INSERT INTO landed (hash, name, show, approved, at) VALUES (?, ?, ?, 0, ?)")
    .bind(who, name, name && body?.show ? 1 : 0, env.TODAY ? `${env.TODAY}T12:00:00Z` : now.toISOString()).run();
  return json({ ok: true });
}

// Admin: names waiting to be shown; approve or hide one.
async function landersAdmin(req, url, env) {
  if (req.method === "POST") {
    const id = Number(url.searchParams.get("approve") || url.searchParams.get("hide"));
    if (id) await env.DB.prepare("UPDATE landed SET approved = ?, show = ? WHERE id = ?")
      .bind(url.searchParams.has("approve") ? 1 : 0, url.searchParams.has("approve") ? 1 : 0, id).run();
    return json({ ok: true });
  }
  const { results } = await env.DB.prepare("SELECT id, name, approved, at FROM landed WHERE show = 1 OR approved = 1 ORDER BY at DESC LIMIT 100").all();
  return json(results, 200, { "cache-control": "no-store" });
}

// The page tour shows once per visitor. A visitor is a salted SHA-256 of the IP address (the
// address itself is never stored). The page also remembers the tour in localStorage, so people
// who share an IP address (an office, a phone carrier) can still be told apart by browser.
// One IPv6 home or phone gets a whole /64 block, so its first four groups count as one address.
export function ipKey(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export async function visitorHash(req, env) {
  const ip = ipKey(req.headers.get("cf-connecting-ip") || "");
  if (!ip) return null;
  const salt = env.VISITOR_SALT || "atnav-visitors";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${ip}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function visit(req, env) {
  const body = await req.json().catch(() => ({}));
  const hash = await visitorHash(req, env);
  if (!hash) return json({ first: false });
  const now = new Date().toISOString();
  const tour = body.tour === "done" || body.tour === "skipped" ? body.tour : null;
  if (tour) {
    await env.DB.prepare("UPDATE visitors SET tour = ?, last_seen = ? WHERE hash = ?").bind(tour, now, hash).run();
    return json({ ok: true });
  }
  const added = await env.DB.prepare("INSERT OR IGNORE INTO visitors (hash, first_seen, last_seen) VALUES (?, ?, ?)").bind(hash, now, now).run();
  if (!added.meta?.changes) {
    await env.DB.prepare("UPDATE visitors SET last_seen = ? WHERE hash = ?").bind(now, hash).run();
    return json({ first: false });
  }
  return json({ first: true });
}

// Admin: how many new visitors came each day (last 30 days) and how the tour went.
async function visitorsResponse(env) {
  const days = await env.DB.prepare(
    "SELECT substr(first_seen, 1, 10) AS day, count(*) AS visitors, sum(tour = 'done') AS toured, sum(tour = 'skipped') AS skipped FROM visitors WHERE first_seen >= date('now', '-30 days') GROUP BY day ORDER BY day DESC",
  ).all();
  const total = await env.DB.prepare("SELECT count(*) AS n FROM visitors").first();
  return json({ total: total?.n || 0, days: days.results || [] }, 200, { "cache-control": "no-store" });
}

// One cron run (every 5 minutes): refresh the next batch of boards, round and round, so every
// board is read about once an hour. The first full round that ends after 5 AM Pacific (sendHour) each day
// sends that day's Breakdowns.
export async function morning(env, now = new Date()) {
  const day = today(now);
  const stamp = now.toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM visitors WHERE last_seen < ?").bind(new Date(now - 180 * 864e5).toISOString()),
    env.DB.prepare("DELETE FROM signups WHERE at < ?").bind(new Date(now - 864e5).toISOString()),
    // Sign-ups never confirmed within a week are dropped.
    env.DB.prepare("DELETE FROM subscribers WHERE confirmed = 0 AND created_at < ?").bind(new Date(now - 7 * 864e5).toISOString()),
  ]);
  const state = await getState(env);
  const batch = boards.slice(state.cursor, state.cursor + batchSize(boards.length));
  for (const b of batch) {
    try {
      const roles = await fetchBoard(b);
      await saveBoard(env, b, roles, day, stamp);
    } catch (e) {
      console.error(`board failed: ${b.name} (${b.ats}/${b.slug}): ${e.message}`);
    }
  }
  state.cursor += batch.length;
  let sendNow = false;
  if (state.cursor >= boards.length) {
    state.cursor = 0;
    state.round_started = state.next_round || stamp;
    sendNow = now.getUTCHours() >= sendHour(now) && state.sent_day !== day && state.round_started.slice(0, 10) === day;
  }
  if (state.cursor === 0) state.next_round = stamp;
  // Saved before sending, so a run that starts while this one is still emailing reads the next
  // batch of boards instead of starting the send again.
  await putState(env, state);
  let sent = null;
  if (sendNow) {
    if (!(await takeLease(env, now))) sent = "busy";
    else {
      try {
        sent = await sendDaily(env, day, stamp);
        if (typeof sent === "number") { // some failed or some are left: the next round tries those
          const latest = await getState(env);
          latest.sent_day = day;
          await putState(env, latest);
        }
      } finally {
        await env.DB.prepare("DELETE FROM state WHERE key = 'send_lock'").run();
      }
    }
  }
  return { day, cursor: state.cursor, sent };
}

// Only one run sends at a time. A lease older than 20 minutes is from a run that died, so it is taken over.
async function takeLease(env, now) {
  const res = await env.DB.prepare(
    "INSERT INTO state (key, value) VALUES ('send_lock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE state.value < ?",
  ).bind(now.toISOString(), new Date(now - 20 * 60e3).toISOString()).run();
  return (res.meta?.changes ?? 0) > 0;
}

// Breakdowns go out from 5 AM Pacific: 13:00 UTC in winter, 12:00 UTC in summer.
export function sendHour(now) {
  const la = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(now));
  return 5 + ((now.getUTCHours() - la + 24) % 24);
}

async function getState(env) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = 'refresh'").first();
  try {
    const st = row ? JSON.parse(row.value) : null;
    if (st && typeof st === "object" && Number.isInteger(st.cursor) && st.cursor >= 0) return st;
  } catch {}
  return { cursor: 0, sent_day: null }; // missing or damaged: start a fresh round

}

async function putState(env, state) {
  await env.DB.prepare("INSERT INTO state (key, value) VALUES ('refresh', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(state)).run();
}

const BOARD_URL = {
  ashby: (s) => `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(s)}?includeCompensation=true`,
  greenhouse: (s) => `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(s)}/jobs?content=true`,
  lever: (s) => `https://api.lever.co/v0/postings/${encodeURIComponent(s)}?mode=json`,
};

export async function fetchBoard(b, get = (u) => fetch(u, { headers: { "user-agent": "alumni-job-board" } })) {
  const make = BOARD_URL[b.ats];
  if (!make) throw new Error(`unknown board type ${b.ats}`);
  const res = await get(make(b.slug));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // A board this big would use most of a run's memory; skip it and say so in the logs.
  if (Number(res.headers?.get?.("content-length") || 0) > 20e6) throw new Error("board too large (over 20 MB)");
  return parseBoard(b, await res.json());
}

const unescape = (h) => String(h || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const plain = (h) => unescape(h).replace(/<[^>]+>/g, " ");

// One board's postings in a common shape. `text` (the description) is read for sponsorship and
// years asked, then dropped. Interns and part-time roles are left out; contract roles are kept.
// The day a job board says a role was posted (YYYY-MM-DD), or null. Ashby and Greenhouse give ISO
// times, Lever milliseconds.
export function postedDay(v) {
  if (v == null || v === "") return null;
  const d = new Date(typeof v === "number" ? v : String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export function parseBoard(b, data) {
  const base = (id, f, text) => {
    const { pay, ...read } = readPosting(text);
    return { id: `${b.ats}:${b.slug}:${id}`, company: b.name, ...f, ...read, comp: f.comp || pay };
  };
  // Interns are left out even when the board calls the job full-time.
  const intern = (t) => /\bintern(ship)?s?\b/i.test(t || "");
  const kindOf = (s) => (/intern|part[- ]?time/i.test(s || "") ? null : /contract|temporary|temp\b|freelance|fixed[- ]term/i.test(s || "") ? "contract" : "full_time");
  if (b.ats === "ashby")
    return (data.jobs || [])
      .filter((j) => j.isListed !== false)
      .map((j) => ({ j, kind: kindOf(j.employmentType) }))
      .filter(({ j, kind }) => kind && !intern(j.title))
      .map(({ j, kind }) =>
        base(j.id, {
          title: (j.title || "").trim(),
          locations: [j.location, ...(j.secondaryLocations || []).map((x) => x.location)].filter(Boolean),
          remote: Boolean(j.isRemote) || j.workplaceType === "Remote",
          url: j.jobUrl,
          comp: j.compensation?.compensationTierSummary || null,
          kind,
          posted: postedDay(j.publishedAt),
        }, j.descriptionPlain || plain(j.descriptionHtml)),
      );
  if (b.ats === "greenhouse")
    return (data.jobs || [])
      .map((j) => ({ j, kind: kindOf(j.title) }))
      .filter(({ kind }) => kind)
      .map(({ j, kind }) =>
        base(j.id, {
          title: (j.title || "").trim(),
          locations: [j.location?.name || ""],
          remote: /remote/i.test(j.location?.name || ""),
          url: j.absolute_url,
          comp: null,
          kind,
          posted: postedDay(j.first_published || j.updated_at),
        }, plain(j.content)),
      );
  return (data || [])
    .map((j) => ({ j, kind: kindOf(j.categories?.commitment) }))
    .filter(({ j, kind }) => kind && !intern(j.text))
    .map(({ j, kind }) =>
      base(j.id, {
        title: (j.text || "").trim(),
        locations: [j.categories?.location || "", ...(j.categories?.allLocations || [])],
        remote: j.workplaceType === "remote",
        url: j.hostedUrl,
        comp: j.salaryRange ? `$${Math.round(j.salaryRange.min / 1000)}K-$${Math.round(j.salaryRange.max / 1000)}K` : null,
        kind,
        posted: postedDay(j.createdAt),
      }, [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text} ${plain(l.content)}`), j.additionalPlain].join(" ")),
    );
}

// Upsert this board's tagged roles; roles of this board missing from this read are closed.
async function saveBoard(env, b, roles, day, stamp = `${day}T23:59:59Z`) {
  const tagged = roles.filter((r) => r.url && r.url.startsWith("https://")).map((r) => tag(r, C)).filter(Boolean);
  const stmts = tagged.map((r) =>
    env.DB.prepare(
      `INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, kind, sponsor, years, edge, stage, summary, first_seen, last_seen, found_at, open)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, url = excluded.url, comp = excluded.comp,
         function = excluded.function, segment = excluded.segment, level = excluded.level,
         places = excluded.places, geo = excluded.geo, kind = excluded.kind, sponsor = excluded.sponsor,
         years = excluded.years, edge = excluded.edge, stage = excluded.stage, summary = excluded.summary, last_seen = excluded.last_seen, open = 1,
         first_seen = MIN(roles.first_seen, excluded.first_seen)`,
    ).bind(r.id, `${b.ats}:${b.slug}`, r.company, r.title, r.url, r.comp, r.function, r.segment, r.level, JSON.stringify(r.places), r.geo,
      r.kind || "full_time", r.sponsor ?? null, r.years ?? null, edgeOf(r, b.edge), STAGES.includes(b.stage) ? b.stage : null, r.summary ?? null,
      // "Just posted" goes by the board's own posting date when it gives one, so a role isn't new
      // just because we read it for the first time.
      // A role first read today keeps the time we read it, so the Monday email can tell roles that
      // appeared after it went out from roles that were already in it.
      // found_at is when we first read it (never updated), which is what "new since your last
      // Breakdown" goes by: a role posted the day before we found it is still new to subscribers.
      r.posted && r.posted < day ? r.posted : stamp, stamp, stamp),
  );
  stmts.push(env.DB.prepare("UPDATE roles SET open = 0 WHERE board = ? AND last_seen < ?").bind(`${b.ats}:${b.slug}`, stamp));
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
  ROLES.delete(env.DB);
}

// ---------- subscribers ----------

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;

// The optional sign-up extras, kept only when they are known values.
export function cleanExtras(x) {
  if (!x || typeof x !== "object") x = {};
  const out = {};
  if (KINDS.includes(x.kind) || x.kind === "any") out.kind = x.kind;
  if (x.needs_sponsorship === true) out.needs_sponsorship = true;
  const y = Number(x.years);
  if (x.years !== "" && x.years != null && Number.isFinite(y) && y >= 0 && y <= 50) out.years = Math.round(y);
  const st = (Array.isArray(x.stages) ? x.stages : []).filter((v) => STAGES.includes(v));
  if (st.length) out.stages = [...new Set(st)];
  return out;
}

export function cleanPrefs(p) {
  if (!p || typeof p !== "object") p = {};
  const fns = Object.keys(config.functions);
  const segs = new Set(fns.flatMap((f) => Object.keys(config.functions[f].segments)));
  const pick = (list, allowed) => [...new Set((Array.isArray(list) ? list : []).filter((x) => allowed.has(x)))];
  const prefs = {
    functions: pick(p.functions, new Set(fns)),
    segments: pick(p.segments, segs),
    levels: pick(p.levels, new Set(config.level_order)),
    locations: pick(p.locations, new Set(Object.keys(config.locations))),
    remote_only: Boolean(p.remote_only),
    salary_floor: Math.max(0, Math.min(1_000_000, Math.round(Number(p.salary_floor) || 0))),
    security: Boolean(p.security),
  };
  // A search by title words ("storyteller", "nurse"): short plain words only.
  const words = (Array.isArray(p.keywords) ? p.keywords : []).filter((w) => typeof w === "string" && /^[a-z0-9&+#]{3,30}$/i.test(w)).slice(0, 6);
  if (words.length && !prefs.functions.length) prefs.keywords = words;
  if (!prefs.levels.length) prefs.levels = [...config.level_order];
  if (!prefs.locations.length) prefs.locations = Object.keys(config.locations);
  return prefs;
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function subscribe(req, env) {
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Send the form as JSON." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Send the form as JSON." }, 400);
  if (body.website) return json({ ok: true }); // honeypot: bots fill every field
  const email = String(body.email || "").trim().toLowerCase();
  const name = (typeof body.name === "string" ? body.name : "").trim().slice(0, 80);
  if (!EMAIL.test(email) || email.length > 200) return json({ error: "That email address doesn't look right." }, 400);
  if (!name) return json({ error: "Add your name." }, 400);
  const frequency = FREQUENCIES.includes(body.frequency) ? body.frequency : "weekly";
  const query = (typeof body.query === "string" ? body.query : "").trim().slice(0, 300);
  const prefs = { ...(query ? parse(query, C) : cleanPrefs(body.prefs)), ...cleanExtras(body.extras) };
  if (!understood(prefs)) return json({ error: "Tell us the kind of role first, like \"remote account executive\"." }, 400);
  // Years of experience pick the levels, unless the words already named one.
  if (prefs.years != null && prefs.levels.length === config.level_order.length) prefs.levels = yearsToLevels(prefs.years) || prefs.levels;

  // At most 5 sign-ups an hour from one IP address (kept as a salted hash; an IPv6 /64 counts as
  // one), so nobody can flood strangers' inboxes with confirmation emails. The attempt is written
  // first and counted after, so many requests at once can't all slip under the limit.
  const hour = new Date(Date.now() - 3_600_000).toISOString();
  const who = await visitorHash(req, env);
  if (who) {
    await env.DB.prepare("INSERT INTO signups (hash, at) VALUES (?, ?)").bind(who, new Date().toISOString()).run();
    const recent = await env.DB.prepare("SELECT count(*) AS n FROM signups WHERE hash = ? AND at > ?").bind(who, hour).first();
    if ((recent?.n || 0) > 5) return json({ error: "Too many sign-ups from here. Try again in an hour." }, 429);
  }
  // Every answer below is the same { ok: true }, so nobody can use the form to learn whether an
  // address is signed up.
  const existing = await env.DB.prepare("SELECT name, token, confirmed, created_at FROM subscribers WHERE email = ?").bind(email).first();
  if (existing?.confirmed) {
    // Already subscribed: email them a link to add this search on their own searches page, so nobody
    // can change someone else's Breakdown by typing their address. At most one such email an hour.
    const mailKey = `mail:${await sha256(email)}`;
    await env.DB.prepare("INSERT INTO signups (hash, at) VALUES (?, ?)").bind(mailKey, new Date().toISOString()).run();
    const asked = await env.DB.prepare("SELECT count(*) AS n FROM signups WHERE hash = ? AND at > ?").bind(mailKey, hour).first();
    if ((asked?.n || 0) > 1) return json({ ok: true });
    try {
      await sendEmail(env, [manageEmail(env, { email, name: existing.name, token: existing.token }, query)]);
    } catch (e) {
      console.error(`manage email failed: ${e.message}`);
      return json({ error: "We couldn't send the email just now. Please try again in a minute." }, 502);
    }
    return json({ ok: true });
  }
  if (existing && Date.now() - Date.parse(existing.created_at) < 60_000) return json({ ok: true }); // the email just went
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  await env.DB.prepare(
    `INSERT INTO subscribers (email, name, prefs, token, confirmed, frequency, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(email) DO UPDATE SET name = excluded.name, prefs = excluded.prefs, token = excluded.token,
       confirmed = 0, frequency = excluded.frequency, created_at = excluded.created_at, last_sent = NULL`,
  ).bind(email, name, JSON.stringify(prefs), token, frequency, new Date().toISOString()).run();
  try {
    await sendEmail(env, [confirmEmail(env, { email, name, token, frequency })]);
  } catch (e) {
    // The email didn't go: say so, and let them try again at once instead of waiting out the minute.
    console.error(`confirmation email failed: ${e.message}`);
    await env.DB.prepare("UPDATE subscribers SET created_at = ? WHERE email = ?").bind("1970-01-01T00:00:00Z", email).run();
    return json({ error: "We couldn't send your confirmation email just now. Please try again in a minute." }, 502);
  }
  return json({ ok: true });
}

async function confirm(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const sub = t && (await env.DB.prepare("SELECT * FROM subscribers WHERE token = ?").bind(t).first());
  if (!sub) return page("Link expired", "This link is no longer valid. Sign up again on the site to get a new one.", env);
  if (!sub.confirmed && req.method !== "POST")
    return page("One tap to finish", `Hi ${sub.name}. Confirm and we'll send your first Breakdown now, then one ${WHEN[freqOf(sub)]}.`, env,
      `<form method="post" action="${esc(`${env.SITE_URL}/confirm?t=${t}`)}"><button class="btn" type="submit" style="${BTN}">Confirm and send my Breakdown</button></form>`);
  if (!sub.confirmed) {
    // last_sent is the moment the first Breakdown goes, so roles that appear later that day count as new next time.
    // Only the request that flips confirmed sends, so a double tap sends one email.
    const at = env.TODAY ? `${env.TODAY}T12:00:00Z` : new Date().toISOString();
    const flip = await env.DB.prepare("UPDATE subscribers SET confirmed = 1, last_sent = ? WHERE id = ? AND confirmed = 0").bind(at, sub.id).run();
    if ((flip.meta?.changes ?? 1) === 1) {
      try {
        const found = forSubscriber(await openRoles(env), JSON.parse(sub.prefs), env.TODAY || today());
        await sendEmail(env, [breakdownEmail(env, sub, found, "Your first Breakdown", false, false, env.TODAY || today(), await teammates(env))]);
      } catch (e) {
        // They're confirmed either way; with no last_sent, the next morning's run sends the first Breakdown.
        console.error(`first Breakdown failed: ${e.message}`);
        await env.DB.prepare("UPDATE subscribers SET last_sent = NULL WHERE id = ?").bind(sub.id).run();
        return page("You're in", `Thanks, ${sub.name}. Your first Breakdown is taking a little longer and will arrive tomorrow morning. After that you'll get one ${WHEN[freqOf(sub)]}.`, env,
          `<p><a class="btn" href="${esc(`${env.SITE_URL}/manage?t=${t}`)}">Add or edit your searches</a></p>`);
      }
    }
  }
  return page("You're in", `Thanks, ${sub.name}. Your first Breakdown is on its way. After that you'll get one ${WHEN[freqOf(sub)]}.`, env,
    `<p><a class="btn" href="${esc(`${env.SITE_URL}/manage?t=${t}`)}">Add or edit your searches</a></p>`);
}


async function often(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const f = url.searchParams.get("f") || "";
  const sub = t && (await env.DB.prepare("SELECT id, name FROM subscribers WHERE token = ? AND confirmed = 1").bind(t).first());
  if (!sub || !FREQUENCIES.includes(f)) return page("Link expired", "This link is no longer valid. Use the links in your latest Breakdown.", env);
  if (req.method !== "POST")
    return page("Switch?", `Get your Breakdown ${WHEN[f]} instead?`, env,
      `<form method="post" action="${esc(`${env.SITE_URL}/often?t=${t}&f=${f}`)}"><button class="btn" type="submit" style="${BTN}">Yes, ${esc(WHEN[f])}</button></form>`);
  await env.DB.prepare("UPDATE subscribers SET frequency = ? WHERE id = ?").bind(f, sub.id).run();
  return page("Done", `You'll get your Breakdown ${WHEN[f]} from now on, with the ${MAX_EMAIL_ROLES} best new roles for you.`, env);
}

// "More like this" adds the role's specialty to the search; "Not for me" hides the role.
async function feedback(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const rid = (url.searchParams.get("r") || "").slice(0, 200);
  const v = url.searchParams.get("v");
  const sub = t && (await env.DB.prepare("SELECT id, prefs FROM subscribers WHERE token = ?").bind(t).first());
  const role = rid && (await env.DB.prepare("SELECT id, title, company, function, segment FROM roles WHERE id = ?").bind(rid).first());
  const list = sub ? searchesOf(sub.prefs) : [];
  if (!sub || !role || !["more", "less"].includes(v) || !list.length) return page("Link expired", "This link is no longer valid. Use the links in your latest Breakdown.", env);
  if (req.method !== "POST")
    return page(v === "less" ? "Hide this role?" : "More like this?", v === "less"
      ? `We'll stop showing you ${role.title} at ${role.company}.`
      : `We'll add roles like ${role.title} to your Breakdown.`, env,
      `<form method="post" action="${esc(`${env.SITE_URL}/fb?t=${t}&r=${encodeURIComponent(rid)}&v=${v}`)}"><button class="btn" type="submit" style="${BTN}">${v === "less" ? "Yes, hide it" : "Yes, show more"}</button></form>`);
  if (v === "less") {
    for (const prefs of list) prefs.hidden = [...new Set([...(prefs.hidden || []), role.id])].slice(-500);
  } else {
    // Widen the search that already covers this kind of role, or else the first one.
    const prefs = list.find((p) => p.functions.includes(role.function)) || list[0];
    if (!prefs.functions.includes(role.function)) prefs.functions.push(role.function);
    if (prefs.segments?.length && !prefs.segments.includes(role.segment)) prefs.segments.push(role.segment);
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE subscribers SET prefs = ? WHERE id = ?").bind(JSON.stringify(list.length === 1 ? list[0] : list), sub.id),
    env.DB.prepare("INSERT INTO feedback (subscriber_id, role_id, vote, at) VALUES (?, ?, ?, ?)").bind(sub.id, role.id, v, new Date().toISOString()),
  ]);
  return v === "less"
    ? page("Got it", `We won't show you ${role.title} at ${role.company} again.`, env)
    : page("Got it", `You'll see more roles like ${role.title} in your next Breakdown.`, env);
}

// "I got a job": a page to confirm, then the hire is counted and the subscriber removed.
async function hired(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const sub = t && (await env.DB.prepare("SELECT id, name, email, frequency FROM subscribers WHERE token = ? AND confirmed = 1").bind(t).first());
  if (!sub) return page("Congratulations", "This link is no longer active, but if you landed a role: congratulations, and good luck.", env);
  if (req.method !== "POST")
    return page("You got a job?", `That's huge, ${sub.name}. Tap below and we'll stop your Breakdowns, delete your details and add you to the count of people hired.`, env,
      `<form method="post" action="${esc(`${env.SITE_URL}/hired?t=${t}`)}">${referFields("Can you refer others at your new company? (optional)")}
      <button class="btn" type="submit" style="${BTN}">Yes, I got a job</button></form>`);
  const offer = referralFrom(await req.formData().catch(() => new FormData()));
  if (offer) await saveReferrer(env, { email: sub.email, name: sub.name }, offer);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO state (key, value) VALUES ('hires', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1"),
    env.DB.prepare("INSERT INTO landed (hash, name, show, approved, at) VALUES (NULL, NULL, 0, 0, ?)").bind(new Date().toISOString()),
    env.DB.prepare("DELETE FROM feedback WHERE subscriber_id = ?").bind(sub.id),
    env.DB.prepare("DELETE FROM subscribers WHERE id = ?").bind(sub.id),
  ]);
  return page("Congratulations!", "We've stopped your emails and deleted your details. Go celebrate, and if you know someone still looking, send them our way.", env, CONFETTI);
}

// A short burst of confetti on the "you got a job" page (still for people who turn motion off).
const CONFETTI = `<div aria-hidden="true" style="position:fixed;inset:0;pointer-events:none;overflow:hidden">${Array.from({ length: 36 }, (_, i) =>
  `<i style="position:absolute;top:-12px;left:${(i * 37) % 100}%;width:8px;height:14px;border-radius:2px;background:${["#007f55", "#ffd6e0", "#052e1f", "#ffc94d"][i % 4]};animation:fall ${2.2 + (i % 5) * 0.35}s ${(i % 9) * 0.12}s ease-in forwards;transform:rotate(${i * 29}deg)"></i>`).join("")}</div>
<style>@keyframes fall{to{transform:translateY(105vh) rotate(540deg);opacity:.2}}@media(prefers-reduced-motion:reduce){[aria-hidden] i{display:none}}</style>`;

// Whether a subscriber's Breakdown is due on `day` (UTC date; the send runs after 5 AM Pacific):
// daily every day, weekly from Monday, monthly from the first Monday of the month. A Breakdown
// missed on its Monday (the mail service was down, say) goes out the next day, not a week or a
// month later. Never twice a day. No last_sent means the first Breakdown never went: due now.
const firstMonday = (y, m) => {
  const f = new Date(Date.UTC(y, m, 1));
  f.setUTCDate(1 + ((8 - f.getUTCDay()) % 7));
  return f;
};
export function due(frequency, lastSent, day) {
  if (!lastSent) return true;
  const last = lastSent.slice(0, 10);
  if (last >= day) return false;
  if (frequency === "daily") return true;
  const d = new Date(`${day}T00:00:00Z`);
  let since = new Date(d - ((d.getUTCDay() + 6) % 7) * 864e5); // this week's Monday
  if (frequency === "monthly") {
    since = firstMonday(d.getUTCFullYear(), d.getUTCMonth());
    if (since > d) since = firstMonday(d.getUTCFullYear(), d.getUTCMonth() - 1);
  }
  return last < since.toISOString().slice(0, 10);
}

// The email link opens a page that asks once; leaving takes one more tap.
// Mail apps' one-click unsubscribe (List-Unsubscribe-Post) sends a POST and is honoured at once.
async function unsubscribe(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const sub = t && (await env.DB.prepare("SELECT id, name, email FROM subscribers WHERE token = ?").bind(t).first());
  if (req.method === "POST") {
    if (sub)
      await env.DB.batch([
        env.DB.prepare("DELETE FROM referrers WHERE email = ?").bind(sub.email),
        env.DB.prepare("DELETE FROM feedback WHERE subscriber_id = ?").bind(sub.id),
        env.DB.prepare("DELETE FROM subscribers WHERE id = ?").bind(sub.id),
      ]);
    return page("Unsubscribed", "You won't get any more emails, and we've deleted your details. Good luck out there, and come back any time.", env);
  }
  if (!sub) return page("Already done", "This link is no longer active, so you won't get emails from it.", env);
  const others = FREQUENCIES.filter((f) => f !== freqOf(sub));
  const link = (f) => `${env.SITE_URL}/often?t=${t}&f=${f}`;
  const cap = (x) => x[0].toUpperCase() + x.slice(1);
  const pick = (f) => `<form method="post" action="${esc(link(f))}" style="display:inline"><button class="btn" type="submit" style="${BTN};margin:0 6px 8px 0;text-decoration:none">${esc(cap(WHEN[f]))}</button></form>`;
  return page(
    "Before you go",
    `Too many emails, ${sub.name}? You can get your Breakdown ${others.map((f) => WHEN[f]).join(" or ")} instead.`,
    env,
    `<p>${others.map(pick).join(" ")}</p>
    <form method="post" action="${esc(`${env.SITE_URL}/unsubscribe?t=${t}`)}"><button type="submit">Unsubscribe and delete my details</button></form>`,
  );
}


// Every search and confirm reads all open roles. One copy per worker instance, re-read each minute
// (or as soon as this instance refreshes a board), keeps that to a few milliseconds and a few MB
// however many people search at once. Tests that pin the date (env.TODAY) always read fresh.
const ROLES = new WeakMap();
function openRoles(env) {
  const hit = ROLES.get(env.DB);
  if (!env.TODAY && hit && Date.now() - hit.at < 60e3) return hit.list;
  const list = env.DB.prepare("SELECT * FROM roles WHERE open = 1").all()
    .then(({ results }) => results.map((r) => ({ ...r, places: JSON.parse(r.places) })));
  if (!env.TODAY) {
    ROLES.set(env.DB, { at: Date.now(), list });
    list.catch(() => ROLES.delete(env.DB));
  }
  return list;
}

// Roles for one subscriber, best first: their search, their extras, fresh and edge roles first.
// With more than one search, every search's roles go into one list, each role once.
export function forSubscriber(roles, prefs, day) {
  const found = new Map();
  for (const p of searchesOf(prefs)) for (const r of matches(roles, p, config)) if (!found.has(r.id) && fits(r, p)) found.set(r.id, r);
  return rank([...found.values()], day);
}

// Every confirmed subscriber gets a Breakdown as often as they chose (daily, weekly or monthly) until
// they unsubscribe: the roles that fit their search and opened since the last one, or, when none
// did, the best ones still open.
const PER_RUN = 1000; // Breakdowns one run sends; any more go on the next round, about an hour later

export async function sendDaily(env, day, now = `${day}T23:59:59Z`) {
  const open = await openRoles(env);
  const team = await teammates(env);
  const byId = new Map(open.map((r) => [r.id, r]));
  const passes = await passedSince(env, new Date(Date.parse(`${day}T00:00:00Z`) - 35 * 864e5).toISOString());
  const { results: subs } = await env.DB.prepare("SELECT * FROM subscribers WHERE confirmed = 1 AND (last_sent IS NULL OR last_sent < ?)").bind(day).all();
  const monday = new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
  const todo = subs.filter((s) => due(freqOf(s), s.last_sent, day));
  // Emails are built and sent 100 at a time, so memory stays flat however many people are due.
  // Each one is marked sent only once the mail service accepts it, so a failed one is retried on the
  // next round and nobody gets the same email twice.
  let sent = 0, failed = 0, quiet = 0;
  for (let i = 0; i < Math.min(todo.length, PER_RUN); i += 100) {
    const mails = [];
    const ids = [];
    for (const s of todo.slice(i, Math.min(i + 100, PER_RUN))) {
      const freq = freqOf(s);
      const all = forSubscriber(open, JSON.parse(s.prefs), day);
      // found_at, first_seen and last_sent are times, so a role first read after an email went out
      // counts as new in the next one. Older rows may only have a day.
      const seen = (r) => r.found_at || r.first_seen;
      // Roles someone passed on since this subscriber's last Breakdown that fit their search: up to 3, on top.
      const since = s.last_sent || s.created_at || "";
      const handed = [...passes].filter(([id, at]) => at > since && byId.has(id)).map(([id]) => byId.get(id));
      const passedOn = handed.length ? forSubscriber(handed, JSON.parse(s.prefs), day).slice(0, 3) : [];
      const onTop = new Set(passedOn.map((r) => r.id));
      const fresh = all.filter((r) => !onTop.has(r.id) && (s.last_sent ? seen(r) > s.last_sent : seen(r).slice(0, 10) === day));
      // Daily subscribers hear from us on quiet days only on Mondays, not the same list every morning.
      if (!fresh.length && !passedOn.length && freq === "daily" && !monday && s.last_sent) { quiet++; continue; }
      const n = Math.min(fresh.length, MAX_EMAIL_ROLES);
      const subject = fresh.length
        ? `Your Breakdown: ${n === MAX_EMAIL_ROLES ? `the ${n} best` : n} new role${n === 1 ? "" : "s"} for you ${PERIOD[freq]}`
        : `Your Breakdown: no new roles ${PERIOD[freq]}${all.length ? `, ${all.length} still open` : ""}`;
      const list = fresh.length ? fresh : all.filter((r) => !onTop.has(r.id));
      mails.push(breakdownEmail(env, s, list, subject, fresh.length > 0, !fresh.length, day, team, passedOn));
      ids.push(s.id);
    }
    let done;
    try {
      done = await sendEmail(env, mails);
    } catch (e) {
      failed += mails.length;
      console.error(`breakdown batch ${i / 100 + 1} failed: ${e.message}`);
      continue;
    }
    const ok = ids.filter((_, k) => done[k]);
    sent += ok.length;
    failed += mails.length - ok.length;
    // The emails went: record that, trying twice, so a database hiccup doesn't send them again.
    for (let attempt = 0; ok.length && attempt < 2; attempt++) {
      try {
        await env.DB.batch(ok.map((id) => env.DB.prepare("UPDATE subscribers SET last_sent = ? WHERE id = ?").bind(now, id)));
        break;
      } catch (e) {
        console.error(`marking ${ok.length} Breakdowns sent failed: ${e.message}`);
      }
    }
  }
  const left = Math.max(0, todo.length - PER_RUN);
  if (quiet) console.log(`${quiet} daily subscribers had nothing new today`);
  return failed || left ? { sent, failed, left } : sent;
}

// ---------- searches and referrals ----------

const MAX_SEARCHES = 3;
const BTN = "border:0;font-weight:700;color:#fff;background:#007f55;padding:10px 16px;border-radius:6px;cursor:pointer;text-decoration:none";
const FIELD = "display:block;width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border:2px solid #052e1f;border-radius:8px;margin:4px 0 2px";
const COMPANIES = [...new Set(boards.map((b) => b.name))].sort((a, b) => a.localeCompare(b));
const LINKEDIN = /^https:\/\/(www\.)?linkedin\.com\/in\/[A-Za-z0-9\-_%.]+\/?$/;

// A subscriber's searches: prefs holds one search (older rows) or a list of up to 3.
export function searchesOf(prefs) {
  const p = typeof prefs === "string" ? JSON.parse(prefs) : prefs;
  return Array.isArray(p) ? p : [p];
}

// The parts of a search that aren't in its words: sign-up extras and roles they hid.
const EXTRAS = ["kind", "needs_sponsorship", "years", "stages", "hidden"];
const extrasOf = (p = {}) => Object.fromEntries(EXTRAS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));

// A search from its words, keeping the extras of the search it replaces.
export function searchFrom(text, keep = {}) {
  const prefs = { ...parse(text, C), ...extrasOf(keep) };
  if (!understood(prefs)) return null;
  if (prefs.years != null && prefs.levels.length === config.level_order.length) prefs.levels = yearsToLevels(prefs.years) || prefs.levels;
  return prefs;
}

function manageEmail(env, sub, query) {
  const link = `${env.SITE_URL}/manage?t=${sub.token}${query ? `&add=${encodeURIComponent(query)}` : ""}`;
  const { html, headers } = shell(env, sub, `<h2>You're already getting Breakdowns</h2>
    <p>Hi ${esc(sub.name)}, someone (we hope you) asked to add a search to your Breakdown. To add it, or to change your searches, open your searches page.</p>
    <p><a href="${esc(link)}" style="background:#007f55;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Open my searches</a></p>
    <p style="font-size:13px">If you didn't ask for this, ignore this email and nothing will change.</p>`);
  return { to: sub.email, subject: "Add a search to your Breakdown", html, headers };
}

const summary = (p) => {
  const d = describe(p, config);
  return [d.what.join(", "), d.level, d.where, d.pay].filter(Boolean).join(" · ");
};

// One page for a subscriber's searches: change the words of any search, clear one to drop it, or
// add another (up to 3). Below it, people who've landed somewhere can offer referrals.
async function manage(req, url, env) {
  const t = url.searchParams.get("t") || "";
  const sub = t && (await env.DB.prepare("SELECT * FROM subscribers WHERE token = ? AND confirmed = 1").bind(t).first());
  if (!sub) return page("Link expired", "This link is no longer valid. Use the link in your latest Breakdown.", env);
  let list = searchesOf(sub.prefs);
  let note = "";
  if (req.method === "POST") {
    const form = await req.formData().catch(() => new FormData());
    const next = [];
    const bad = [];
    for (let i = 0; i < list.length; i++) {
      const text = String(form.get(`q${i}`) ?? list[i].query ?? "").trim().slice(0, 300);
      if (!text) continue; // cleared: drop this search
      if (text === list[i].query) next.push(list[i]);
      else {
        const p = searchFrom(text, list[i]);
        p ? next.push(p) : bad.push(text);
      }
    }
    const added = String(form.get("add") || "").trim().slice(0, 300);
    if (added) {
      const p = searchFrom(added, list[0]);
      if (!p) bad.push(added);
      else if (next.length >= MAX_SEARCHES) note = `You can keep ${MAX_SEARCHES} searches. Clear one to add another.`;
      else next.push(p);
    }
    if (bad.length) note = `We couldn't tell what kind of role “${bad[0]}” is. Try words like “remote account executive” or “senior product designer in NYC”.`;
    else if (!next.length) note = "Keep at least one search. To stop the emails, use Unsubscribe in any Breakdown.";
    else {
      list = next;
      await env.DB.prepare("UPDATE subscribers SET prefs = ? WHERE id = ?").bind(JSON.stringify(list.length === 1 ? list[0] : list), sub.id).run();
      note = note || "Saved. Your next Breakdown uses these searches.";
    }
  }
  const add = url.searchParams.get("add") || "";
  const rows = list.map((p, i) => `<label style="display:block;margin:14px 0 0;font-weight:600">Search ${i + 1}
      <input name="q${i}" value="${esc(p.query || "")}" maxlength="300" style="${FIELD}"></label>
      <small style="color:#555">${esc(summary(p))}</small>`).join("");
  const more = list.length < MAX_SEARCHES
    ? `<label style="display:block;margin:14px 0 0;font-weight:600">Add a search
      <input name="add" value="${esc(add)}" maxlength="300" placeholder="remote customer success manager" style="${FIELD}"></label>`
    : "";
  return page("Your searches", `Hi ${sub.name}. ${cap1(WHEN[freqOf(sub)])} you get the ${MAX_EMAIL_ROLES} best new roles across these searches. Clear a box to drop that search.`, env,
    `${note ? `<p role="status" style="background:#e9f7f0;padding:10px 12px;border-radius:6px">${esc(note)}</p>` : ""}
    <form method="post" action="${esc(`${env.SITE_URL}/manage?t=${t}`)}">${rows}${more}
    <p style="margin-top:16px"><button type="submit" style="${BTN}">Save my searches</button></p></form>
    <h2 style="font-size:20px;margin-top:36px">Landed somewhere? Help the next person in</h2>
    <p>Offer referrals at your new company. Your name and LinkedIn will show on that company's roles as a former teammate who's happy to refer. You can take yourself off any time.</p>
    <form method="post" action="${esc(`${env.SITE_URL}/refer?t=${t}`)}">${referFields("")}
    <p><button type="submit" style="${BTN}">Offer referrals</button></p></form>`);
}

// The referral fields, used on the searches page and the "I got a job" page.
function referFields(title) {
  return `${title ? `<p style="font-weight:600;margin-top:16px">${esc(title)}</p>` : ""}
    <label style="display:block;margin:10px 0 0">Company you work at now
      <select name="company" style="${FIELD}"><option value="">Choose a company</option>${COMPANIES.map((c) => `<option>${esc(c)}</option>`).join("")}</select></label>
    <label style="display:block;margin:10px 0 0">Your LinkedIn profile
      <input name="linkedin" type="url" placeholder="https://www.linkedin.com/in/your-name" maxlength="200" style="${FIELD}"></label>
    <label style="display:flex;gap:8px;align-items:flex-start;margin:10px 0 0;font-size:15px"><input type="checkbox" name="consent" value="yes" style="margin-top:5px">
      Show my name and LinkedIn on this company's roles so people can ask me for a referral.</label>`;
}

// A referral offer from a form, or null if it isn't complete.
export function referralFrom(form) {
  const company = String(form.get("company") || "");
  const linkedin = String(form.get("linkedin") || "").trim().replace(/^https:\/\/linkedin\.com\//, "https://www.linkedin.com/");
  if (form.get("consent") !== "yes" || !COMPANIES.includes(company) || !LINKEDIN.test(linkedin)) return null;
  return { company, linkedin };
}

// One company per person: offering at a new company moves them there.
async function saveReferrer(env, who, offer) {
  await env.DB.prepare("DELETE FROM referrers WHERE email = ? AND company != ?").bind(who.email, offer.company).run();
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  await env.DB.prepare(
    `INSERT INTO referrers (email, name, company, linkedin, token, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(email, company) DO UPDATE SET name = excluded.name, linkedin = excluded.linkedin`,
  ).bind(who.email, who.name, offer.company, offer.linkedin, token, new Date().toISOString()).run();
  const row = await env.DB.prepare("SELECT token FROM referrers WHERE email = ? AND company = ?").bind(who.email, offer.company).first();
  const link = `${env.SITE_URL}/refer?remove=${row.token}`;
  try {
    await sendEmail(env, [{ to: who.email, subject: `You're offering referrals at ${offer.company}`,
      html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:640px;margin:auto;color:#111"><h2>Thank you, ${esc(who.name)}</h2>
        <p>Your name and LinkedIn now show on ${esc(offer.company)}'s roles on <a href="${esc(env.SITE_URL)}">Atnav</a>, as a former teammate who's happy to refer.</p>
        <p style="font-size:13px">Changed your mind? <a href="${esc(link)}">Take me off the referral list</a>.</p></div>`,
      headers: {} }]);
  } catch (e) {
    console.error(`referral email failed: ${e.message}`);
  }
}

// Join the referral list (from /manage), or leave it with the link from that email.
async function refer(req, url, env) {
  const remove = url.searchParams.get("remove");
  if (remove) {
    const row = await env.DB.prepare("SELECT id, company FROM referrers WHERE token = ?").bind(remove).first();
    if (!row) return page("Already off the list", "You're not on the referral list.", env);
    if (req.method !== "POST")
      return page("Leave the referral list?", `Your name will stop showing on ${row.company}'s roles.`, env,
        `<form method="post" action="${esc(`${env.SITE_URL}/refer?remove=${remove}`)}"><button type="submit" style="${BTN}">Take me off</button></form>`);
    await env.DB.prepare("DELETE FROM referrers WHERE id = ?").bind(row.id).run();
    return page("Done", `You're off the referral list for ${row.company}. Thanks for helping while you could.`, env);
  }
  const t = url.searchParams.get("t") || "";
  const sub = t && (await env.DB.prepare("SELECT name, email FROM subscribers WHERE token = ? AND confirmed = 1").bind(t).first());
  if (!sub || req.method !== "POST") return page("Link expired", "This link is no longer valid. Use the link in your latest Breakdown.", env);
  const offer = referralFrom(await req.formData().catch(() => new FormData()));
  if (!offer)
    return page("Almost", "Pick your company, add your LinkedIn profile link (linkedin.com/in/...) and tick the box to show your name.", env,
      `<p><a class="btn" href="${esc(`${env.SITE_URL}/manage?t=${t}`)}">Back to your searches</a></p>`);
  await saveReferrer(env, sub, offer);
  return page("You're on the list", `Thank you. Your name now shows on ${offer.company}'s roles as a former teammate who's happy to refer.`, env,
    `<p><a class="btn" href="${esc(`${env.SITE_URL}/manage?t=${t}`)}">Back to your searches</a></p>`);
}

// Up to 3 people offering referrals at each company, newest first.
export async function teammates(env) {
  let results = [];
  try {
    ({ results } = await env.DB.prepare("SELECT name, company, linkedin FROM referrers ORDER BY created_at DESC").all());
  } catch (e) {
    console.error(`referrers not readable (run schema.sql): ${e.message}`); // search keeps working
  }
  const out = {};
  for (const r of results) if ((out[r.company] ||= []).length < 3) out[r.company].push({ name: r.name, linkedin: r.linkedin });
  return out;
}

// The referral list for us: GET lists it, POST ?remove=id takes someone off.
async function referrersAdmin(req, url, env) {
  if (req.method === "POST" && url.searchParams.get("remove")) {
    await env.DB.prepare("DELETE FROM referrers WHERE id = ?").bind(Number(url.searchParams.get("remove"))).run();
    return json({ ok: true });
  }
  const { results } = await env.DB.prepare("SELECT id, name, email, company, linkedin, created_at FROM referrers ORDER BY created_at DESC").all();
  return json(results);
}

// ---------- email ----------

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const cap1 = (x) => x[0].toUpperCase() + x.slice(1);

function shell(env, sub, inner) {
  const unsub = `${env.SITE_URL}/unsubscribe?t=${sub.token}`;
  const freq = freqOf(sub);
  const switches = FREQUENCIES.filter((f) => f !== freq)
    .map((f) => `<a href="${esc(`${env.SITE_URL}/often?t=${sub.token}&f=${f}`)}">${f}</a>`).join(" or ");
  return {
    html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:640px;margin:auto;color:#111">${inner}
      <p style="font-size:14px;margin-top:28px;padding:12px;background:#e9f7f0;border-radius:6px">Know someone else looking? Send them <a href="${esc(env.SITE_URL)}" style="color:#05603f">${esc(env.SITE_URL.replace(/^https?:\/\//, ""))}</a>.
      Landed a role? <a href="${esc(`${env.SITE_URL}/hired?t=${sub.token}`)}" style="color:#05603f">Tell us you got a job</a> and we'll stop the emails.</p>
      <p style="font-size:12px;color:#555;margin-top:20px">You get this Breakdown ${WHEN[freq]}. Switch to ${switches}. <a href="${esc(`${env.SITE_URL}/manage?t=${sub.token}`)}">Edit your searches</a>.<br>
      You signed up at <a href="${esc(env.SITE_URL)}">${esc(env.SITE_URL)}</a>.
      <a href="${esc(unsub)}">Unsubscribe</a></p></div>`,
    headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

// The confirmation has a footer of its own: nothing is set up yet, so there are no searches to
// edit or frequencies to switch, only a way out.
function confirmEmail(env, sub) {
  const link = `${env.SITE_URL}/confirm?t=${sub.token}`;
  const unsub = `${env.SITE_URL}/unsubscribe?t=${sub.token}`;
  const when = WHEN[freqOf(sub)];
  const html = `<div style="font-family:Helvetica,Arial,sans-serif;max-width:640px;margin:auto;color:#111"><h2>Confirm your sign-up</h2>
    <p>Hi ${esc(sub.name)}, tap below to get the 10 best new startup roles for your search ${esc(when)}, each with a short brief, the pay and who to reach out to.</p>
    <p><a href="${esc(link)}" style="background:#007f55;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Confirm and send my Breakdown</a></p>
    <p style="font-size:13px">If you didn't sign up, ignore this email and nothing will be sent.</p>
    <p style="font-size:12px;color:#555;margin-top:20px">You asked for a Breakdown ${esc(when)} at <a href="${esc(env.SITE_URL)}">${esc(env.SITE_URL)}</a>. <a href="${esc(unsub)}">Unsubscribe</a></p></div>`;
  return { to: sub.email, subject: `Confirm your job Breakdown, ${when}`, html,
    headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } };
}

// The brief under each role: what the job is, from the posting, then why it fits this person.
export function brief(r) {
  const why = (r.why || []).filter((w) => !/pay not posted/.test(w));
  const fit = why.length ? `Fits you: ${why.join(", ")}.` : "";
  return [r.summary, fit].filter(Boolean).join(" ");
}

export function breakdownEmail(env, sub, found, subject, onlyNew, quiet = false, day = today(), team = {}, passedOn = []) {
  const fb = (r, v) => `${env.SITE_URL}/fb?t=${sub.token}&r=${encodeURIComponent(r.id)}&v=${v}`;
  const link = "color:#05603f;font-size:12px;margin-right:12px";
  const row = (r) => {
    const who = reachOut(r, contacts);
    const person = (url, name, role, fallback) =>
      `<a href="${esc(url)}" style="color:#05603f">${esc(name ? `${name}, ${role}` : fallback)}</a>`;
    const tags = [isFresh(r, day) && "New", edgeBadge(r.edge)?.text, r.kind === "contract" && "Contract",
      r.sponsor === "yes" && "Sponsors visas"].filter(Boolean);
    return `<tr><td style="padding:10px 0;border-bottom:1px solid #eee">
      <a href="${esc(r.url)}" style="color:#052e1f;font-weight:bold;font-size:16px">${esc(r.title)}</a><br>
      <span style="font-size:13px;color:#444">${esc(r.company)}, ${esc(r.geo)}, ${esc(r.comp || "pay not posted")}</span>
      ${brief(r) ? `<br><span style="display:inline-block;margin-top:6px;font-size:14px;color:#222;line-height:1.45">${esc(brief(r))}</span>` : ""}
      ${tags.length ? `<br>${tags.map((t) => `<span style="display:inline-block;font-size:11px;background:#e9f7f0;color:#05603f;border-radius:4px;padding:1px 6px;margin:4px 4px 0 0">${esc(t)}</span>`).join("")}` : ""}
      <br><span style="display:inline-block;margin-top:6px;font-size:13px;color:#444">Reach out after you apply. Likely hiring manager: ${person(who.contact, who.contact_name, who.contact_title, "find them on LinkedIn")}. Recruiter: ${person(who.recruiter, who.recruiter_name, "recruiter", "find them on LinkedIn")}</span>
      ${(team[r.company] || []).length ? `<br><span style="display:inline-block;margin-top:6px;font-size:13px;color:#444">Former teammate here, happy to refer: ${team[r.company].map((m) => `<a href="${esc(m.linkedin)}" style="color:#05603f">${esc(m.name)}</a>`).join(", ")}</span>` : ""}
      <br><span style="display:inline-block;margin-top:6px"><a href="${esc(fb(r, "more"))}" style="${link}">More like this</a><a href="${esc(fb(r, "less"))}" style="${link}">Not for me</a></span></td></tr>`;
  };
  const list = found.slice(0, MAX_EMAIL_ROLES);
  const today_ = list.filter((r) => isFresh(r, day));
  const rest = list.filter((r) => !isFresh(r, day));
  const table = (rows) => `<table style="width:100%;border-collapse:collapse">${rows.map(row).join("")}</table>`;
  const sections = (today_.length
    ? `<h3 style="margin:18px 0 0;font-size:15px">Apply today: posted in the last 3 days</h3><p style="margin:2px 0 0;font-size:12px;color:#555">Early applicants hear back far more often.</p>${table(today_)}`
    : "") + (rest.length ? `${today_.length ? '<h3 style="margin:18px 0 0;font-size:15px">Also open</h3>' : ""}${table(rest)}` : "");
  const more = found.length > MAX_EMAIL_ROLES ? `<p>${found.length - MAX_EMAIL_ROLES} more on <a href="${esc(env.SITE_URL)}">Atnav</a>.</p>` : "";
  const intro = quiet
    ? found.length
      ? `no new roles fit your search since your last Breakdown. Here are the best ones still open, in case you missed them.`
      : "no roles fit your search yet. We check every board each morning and will list them here as soon as they open."
    : found.length
      ? `${found.length} ${onlyNew ? "new " : ""}role${found.length === 1 ? "" : "s"} match what you're looking for, best fit first.`
      : "nothing matches yet. We'll list roles here as soon as they open.";
  const handed = passedOn.length
    ? `<h3 style="margin:18px 0 0;font-size:15px">Passed on to you</h3><p style="margin:2px 0 0;font-size:12px;color:#555">Someone saw ${passedOn.length === 1 ? "this one" : "these"} and passed ${passedOn.length === 1 ? "it" : "them"} on to people searching for this kind of work.</p>${table(passedOn)}`
    : "";
  const asked = sub.prefs ? searchesOf(sub.prefs).map((p) => p.query).filter(Boolean) : [];
  const search = asked.length ? `<p style="font-size:13px;color:#444">Your search${asked.length > 1 ? "es" : ""}: ${asked.map((q) => `“${esc(q)}”`).join(", ")}</p>` : "";
  const { html, headers } = shell(env, sub, `<h2 style="margin-bottom:4px">${esc(subject)}</h2><p>Hi ${esc(sub.name)}, ${intro}</p>${search}
    ${handed}${sections}${more}`);
  return { to: sub.email, subject, html, headers };
}

// Sends emails and returns, for each one, whether the mail service took it. Cloudflare Email Service
// (the EMAIL binding in wrangler.toml) is used when it is set up; Resend (RESEND_API_KEY) is the
// fallback. With neither, emails are only logged.
// The plain-text copy of an email, for mail apps that don't show HTML (and for spam filters, which
// trust mail that has one).
export function textOf(html) {
  return unescape(String(html)
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, "$2 ($1)")
    .replace(/<(br|\/p|\/tr|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+/g, " ").replace(/\n\s+/g, "\n").trim();
}

export async function sendEmail(env, mails) {
  if (!mails.length) return [];
  mails = mails.map((m) => ({ ...m, text: m.text || textOf(m.html) }));
  if (env.EMAIL) {
    const done = await sendCloudflare(env, mails);
    if (mails.length === 1 && !done[0]) throw new Error("email send failed");
    return done;
  }
  if (!env.RESEND_API_KEY) {
    console.log(`email not sent (no mail service set up): ${mails.map((m) => m.subject).join(", ")}`);
    return mails.map(() => false);
  }
  const body = mails.map((m) => ({ from: env.FROM_EMAIL, reply_to: env.REPLY_TO || undefined, ...m }));
  let res;
  for (let attempt = 0; attempt < 3; attempt++) { // Resend allows a few requests a second: wait and retry
    res = await fetch(mails.length === 1 ? "https://api.resend.com/emails" : "https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(mails.length === 1 ? body[0] : body),
    });
    if (res.status !== 429 && res.status < 500) break;
    await new Promise((r) => setTimeout(r, (env.RETRY_MS ?? 1000) * (attempt + 1)));
  }
  if (!res.ok) throw new Error(`email send failed: HTTP ${res.status} ${await res.text()}`);
  return mails.map(() => true);
}

// "Atnav <jobs@atnav.org>" -> { name: "Atnav", email: "jobs@atnav.org" }
export function address(text) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(text || "");
  return m ? (m[1] ? { name: m[1].replace(/^"|"$/g, ""), email: m[2] } : m[2]) : String(text || "").trim();
}

// Cloudflare sends one email per call, so a Breakdown run is one call per subscriber. Addresses
// that bounced or marked us as spam are on Cloudflare's suppression list and are dropped there.
const RETRY = new Set(["E_RATE_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR"]);
const STOP = new Set(["E_DAILY_LIMIT_EXCEEDED", "E_ACCOUNT_SUSPENDED", "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_EMAIL_SENDING_NOT_READY", "E_SENDER_NOT_VERIFIED"]);

// A send that hangs counts as a server error (retried), so a stuck mail service can't hold a sign-up open.
function withTimeout(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(Object.assign(new Error("email send timed out"), { code: "E_INTERNAL_SERVER_ERROR" })), ms); })])
    .finally(() => clearTimeout(timer));
}

async function sendCloudflare(env, mails) {
  const from = address(env.FROM_EMAIL);
  const replyTo = env.REPLY_TO ? address(env.REPLY_TO) : undefined;
  const done = mails.map(() => false);
  let limited = 0; // emails in a row that ran out of retries on the rate limit
  for (const [k, m] of mails.entries()) {
    if (limited >= 3) {
      console.error(`email sending paused: rate limited; ${mails.length - k} left for the next round`);
      return done;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await withTimeout(env.EMAIL.send({ from, ...(replyTo ? { replyTo } : {}), to: m.to, subject: m.subject, html: m.html, text: m.text, headers: m.headers }), env.SEND_TIMEOUT_MS ?? 5000);
        done[k] = true;
        limited = 0;
        break;
      } catch (e) {
        if (attempt === 2 && e?.code === "E_RATE_LIMIT_EXCEEDED") limited++;
        if (e?.code === "E_RECIPIENT_SUPPRESSED") { done[k] = true; break; } // bounced or complained: skip for good
        if (STOP.has(e?.code)) {
          console.error(`email sending stopped: ${e.code}; ${mails.length - k} left for the next round`);
          return done;
        }
        if (!RETRY.has(e?.code)) { console.error(`email to one subscriber failed: ${e?.code || e?.message}`); break; }
        await new Promise((r) => setTimeout(r, (env.RETRY_MS ?? 1000) * (attempt + 1)));
      }
    }
  }
  return done;
}

// ---------- helpers ----------

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

function page(title, text, env, extra = "") {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)}</title><style>body{font:17px/1.55 system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 20px;color:#111}
    h1{font-size:40px;margin:0 0 12px}a{color:#007f55}.btn{display:inline-block;background:#007f55;color:#fff;font-weight:700;text-decoration:none;padding:10px 16px;border-radius:6px;margin:0 6px 8px 0}
    button{font:inherit;font-size:14px;background:none;border:0;padding:8px 0;color:#555;text-decoration:underline;cursor:pointer}</style></head>
    <body><h1>${esc(title)}</h1><p>${esc(text)}</p>${extra}
    <p><a href="${esc(env.SITE_URL || "/")}">Back to Atnav</a></p></body></html>`,
    // These pages carry a personal link: keep them out of caches and out of Referer headers.
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );
}
