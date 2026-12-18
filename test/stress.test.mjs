// Stress tests: a launch-day load (thousands of roles, hundreds of subscribers), Resend failing part
// way through, odd and hostile input, sign-up flooding and bounce webhooks.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import config from "../public/config.json" with { type: "json" };
import { compile, parse, search } from "../public/match.js";
import worker, { sendDaily, esc, address } from "../src/worker.js";

const C = compile(config);
const real = JSON.parse(readFileSync(new URL("../data/roles.json", import.meta.url)));

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ success: true, meta: { changes: db.prepare(sql).run(...args).changes } }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) await s.run(); } };
}

const DAY = "2026-12-21";
const env = (extra = {}) => ({ DB: fakeD1(), SITE_URL: "https://jobs.test", FROM_EMAIL: "Atnav <jobs@x.test>", RESEND_API_KEY: "test", RETRY_MS: 1, ASSETS: { fetch: () => new Response("page") }, ...extra });

// 3,000 open roles: the real board six times over, spread across the last three weeks.
function seedRoles(e, copies = 6) {
  const ins = e.DB.raw.prepare(`INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, kind, first_seen, last_seen, open)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'full_time', ?, ?, 1)`);
  let n = 0;
  for (let c = 0; c < copies; c++)
    for (const r of real) {
      const d = new Date(Date.parse(DAY) - ((n * 7) % 21) * 864e5).toISOString().slice(0, 10);
      ins.run(`${r.id}#${c}`, `${r.ats}:${r.slug}`, r.company, r.title, r.url, r.comp, r.function, r.segment, r.level, JSON.stringify(r.places), r.geo, d, `${DAY}T12:00:00Z`);
      n++;
    }
  return n;
}

const QUERIES = ["remote account executive", "senior backend engineer in NYC", "entry level SDR, remote", "product designer",
  "customer success manager, $120k+", "remote recruiter", "senior accountant in San Francisco", "IT support", "head of sales",
  "marketing manager in LA", "chief of staff", "staff engineer remote", "product manager, hybrid in SF", "people partner"];

function seedSubscribers(e, n) {
  const ins = e.DB.raw.prepare("INSERT INTO subscribers (email, name, prefs, token, confirmed, frequency, created_at, last_sent) VALUES (?, ?, ?, ?, 1, ?, ?, ?)");
  const freqs = ["daily", "daily", "weekly", "monthly"];
  for (let i = 0; i < n; i++) {
    const last = i % 5 === 0 ? null : new Date(Date.parse(DAY) - ((i % 40) + 1) * 864e5).toISOString().slice(0, 10);
    ins.run(`p${i}@example.com`, `Person ${i}`, JSON.stringify(parse(QUERIES[i % QUERIES.length], C)), `tok${i}`.padEnd(64, "x"), freqs[i % 4], `${DAY}T00:00:00Z`, last);
  }
}

function resend({ failCall = 0, status = 500 } = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.resend.com/")) {
      const body = JSON.parse(init.body);
      calls.push(Array.isArray(body) ? body : [body]);
      if (failCall && calls.length >= failCall && calls.length < failCall + 3) return new Response("down", { status });
      return new Response("{}", { status: 200 });
    }
    return real(url, init);
  };
  return { calls, restore: () => (globalThis.fetch = real) };
}

test("launch day: 3,000 roles and 600 subscribers are emailed once, in batches of 100, fast", async () => {
  const e = env();
  assert.ok(seedRoles(e) >= 2900);
  seedSubscribers(e, 600);
  const mail = resend();
  try {
    const t0 = performance.now();
    const sent = await sendDaily(e, DAY);
    const ms = performance.now() - t0;
    const due = e.DB.raw.prepare("SELECT count(*) AS n FROM subscribers WHERE last_sent = ?").get(`${DAY}T23:59:59Z`).n;
    assert.equal(sent, due);
    assert.ok(sent > 300, `sent ${sent}`);
    assert.ok(mail.calls.every((c) => c.length <= 100));
    assert.equal(mail.calls.flat().length, sent);
    assert.equal(new Set(mail.calls.flat().map((m) => m.to)).size, sent, "nobody gets two emails");
    assert.ok(mail.calls.flat().every((m) => m.headers["List-Unsubscribe-Post"] && m.html.includes("/unsubscribe?t=")));
    // Run again the same day: nothing goes out twice.
    assert.equal(await sendDaily(e, DAY), 0);
    console.log(`  ${sent} Breakdowns over ${mail.calls.length} Resend calls in ${Math.round(ms)} ms`);
    assert.ok(ms < 20_000);
  } finally { mail.restore(); }
});

test("a Resend outage part way through: sent batches stick, the rest go out on the next round, no duplicates", async () => {
  const e = env();
  seedRoles(e, 2);
  seedSubscribers(e, 450);
  let mail = resend({ failCall: 2 }); // the 2nd batch fails on every retry
  let first;
  try { first = await sendDaily(e, DAY); } finally { mail.restore(); }
  assert.equal(typeof first, "object");
  assert.ok(first.failed > 0 && first.sent > 0);
  const got = new Set(mail.calls.slice(0, 1).concat(mail.calls.slice(4)).flat().map((m) => m.to));
  mail = resend();
  try {
    const second = await sendDaily(e, DAY);
    assert.equal(second, first.failed);
    const again = mail.calls.flat().map((m) => m.to);
    assert.ok(again.every((to) => !got.has(to)), "the retry only emails people who were missed");
  } finally { mail.restore(); }
});

test("Resend rate limiting (429) is waited out and retried", async () => {
  const e = env();
  seedRoles(e, 1);
  seedSubscribers(e, 150);
  const mail = resend({ failCall: 1, status: 429 }); // first call answers 429 three times... then the next call works
  try {
    const out = await sendDaily(e, DAY);
    assert.equal(typeof out, "object"); // 3 tries used up on batch 1
    assert.ok(out.sent > 0);
  } finally { mail.restore(); }
});

test("hostile and odd searches never crash, stay fast, and come back escaped", async () => {
  const e = env();
  seedRoles(e, 1);
  const odd = ["", " ", "a".repeat(300), "😀🎉 remote 💼", "<script>alert(1)</script> engineer", "'; DROP TABLE roles; --",
    "senior senior senior ".repeat(20), "$999999k sales", "remote".repeat(60), "工程师 remote", "\u0000\u200b account executive",
    "((((((((((((((((((((", "\\\\\\\\ engineer", "sales ".repeat(55) + "!", "%00%27 recruiter", "a|b|c|d|e|f|g".repeat(20)];
  for (let i = 0; i < 300; i++) odd.push(Array.from({ length: 1 + (i % 40) }, (_, j) => String.fromCharCode(32 + ((i * 31 + j * 17) % 95))).join(""));
  for (const q of odd) {
    const t0 = performance.now();
    const res = await worker.fetch(new Request(`https://jobs.test/api/search?q=${encodeURIComponent(q)}`), e);
    assert.equal(res.status, 200, q);
    const body = await res.json();
    assert.ok(Array.isArray(body.roles));
    assert.ok(performance.now() - t0 < 500, `slow on ${q.slice(0, 40)}`);
    assert.ok(!JSON.stringify(body.understood || "").includes("<script"), "the echoed words carry no markup");
  }
  for (const q of odd) search(real, q, C); // the preview's in-browser search too
  assert.ok(e.DB.raw.prepare("SELECT count(*) AS n FROM roles").get().n > 0, "the roles table is still there");
});

test("a job title with markup is escaped in the email", async () => {
  const e = env();
  e.DB.raw.prepare(`INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, first_seen, last_seen)
    VALUES ('x', 'ashby:x', 'Evil <b>Co</b>', '<img src=x onerror=alert(1)> Account Executive', 'https://x.test/1', NULL, 'sales', 'account_executive', 'mid', '["Remote"]', 'Remote', ?, ?)`).run(DAY, `${DAY}T12:00:00Z`);
  seedSubscribers(e, 1);
  e.DB.raw.prepare("UPDATE subscribers SET prefs = ?").run(JSON.stringify(parse("remote account executive", C)));
  const mail = resend();
  try { await sendDaily(e, DAY); } finally { mail.restore(); }
  const html = mail.calls.flat()[0].html;
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes(esc("<img src=x onerror=alert(1)>")));
});

test("sign-up flooding: 5 an hour from one address, then a polite no", async () => {
  const e = env();
  const mail = resend();
  try {
    const codes = [];
    for (let i = 0; i < 8; i++) {
      const r = await worker.fetch(new Request("https://jobs.test/api/subscribe", {
        method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
        body: JSON.stringify({ name: "X", email: `victim${i}@example.com`, query: "remote account executive", frequency: "weekly" }),
      }), e);
      codes.push(r.status);
    }
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
    assert.equal(mail.calls.flat().length, 5);
    const other = await worker.fetch(new Request("https://jobs.test/api/subscribe", {
      method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.4" },
      body: JSON.stringify({ name: "Y", email: "fine@example.com", query: "product designer", frequency: "monthly" }),
    }), e);
    assert.equal(other.status, 200, "someone else is not blocked");
    const row = e.DB.raw.prepare("SELECT frequency FROM subscribers WHERE email = 'fine@example.com'").get();
    assert.equal(row.frequency, "monthly", "the choice from the sign-up form is kept");
  } finally { mail.restore(); }
});

test("hard bounces and spam complaints stop emails; unsigned webhooks are refused", async () => {
  const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
  const e = env({ RESEND_WEBHOOK_SECRET: secret });
  seedSubscribers(e, 3);
  const sign = async (body, id = "msg_1", ts = String(Math.floor(Date.now() / 1000))) => {
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)))));
    return { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${mac}` };
  };
  const hook = async (event, headers) => worker.fetch(new Request("https://jobs.test/api/resend-webhook", { method: "POST", body: JSON.stringify(event), headers: headers ?? (await sign(JSON.stringify(event))) }), e);
  assert.equal((await hook({ type: "email.bounced", data: { to: ["p0@example.com"] } }, { "svix-id": "x", "svix-timestamp": "1", "svix-signature": "v1,nope" })).status, 401);
  assert.equal((await hook({ type: "email.bounced", data: { to: ["p0@example.com"], bounce: { type: "Permanent" } } })).status, 200);
  assert.equal((await hook({ type: "email.complained", data: { to: ["P1@Example.com"] } })).status, 200);
  assert.equal((await hook({ type: "email.bounced", data: { to: ["p2@example.com"], bounce: { type: "Transient" } } })).status, 200);
  const left = e.DB.raw.prepare("SELECT email FROM subscribers ORDER BY email").all().map((r) => r.email);
  assert.deepEqual(left, ["p2@example.com"], "a temporary bounce keeps the subscriber");
});

// Cloudflare Email Service: one send per subscriber through the EMAIL binding.
function cfMail({ fail = {} } = {}) {
  const sent = [];
  return {
    sent,
    send: async (m) => {
      const code = fail[m.to];
      if (code) { const e = new Error(code); e.code = code; throw e; }
      sent.push(m);
      return { messageId: String(sent.length) };
    },
  };
}

test("Cloudflare Email Service: every due subscriber gets one email with the one-click unsubscribe header", async () => {
  const EMAIL = cfMail();
  const e = env({ RESEND_API_KEY: undefined, EMAIL });
  seedRoles(e, 1);
  seedSubscribers(e, 120);
  const sent = await sendDaily(e, DAY);
  assert.ok(sent > 0);
  assert.equal(EMAIL.sent.length, sent);
  assert.equal(new Set(EMAIL.sent.map((m) => m.to)).size, sent);
  assert.deepEqual(EMAIL.sent[0].from, { name: "Atnav", email: "jobs@x.test" });
  assert.ok(EMAIL.sent.every((m) => m.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" && m.headers["List-Unsubscribe"].startsWith("<https://")));
  assert.equal(await sendDaily(e, DAY), 0);
});

test("Cloudflare Email Service: the daily limit stops the run and the rest go out next round", async () => {
  const e = env({ RESEND_API_KEY: undefined, EMAIL: cfMail() });
  seedRoles(e, 1);
  seedSubscribers(e, 60);
  const due = await sendDaily({ ...e, EMAIL: cfMail() }, DAY);
  // Fresh database for the limit case.
  const e2 = env({ RESEND_API_KEY: undefined });
  seedRoles(e2, 1);
  seedSubscribers(e2, 60);
  const addrs = e2.DB.raw.prepare("SELECT email FROM subscribers ORDER BY id").all().map((r) => r.email);
  let calls = 0;
  const limited = { send: async (m) => { if (++calls > 10) { const x = new Error("limit"); x.code = "E_DAILY_LIMIT_EXCEEDED"; throw x; } return { messageId: "1" }; } };
  const first = await sendDaily({ ...e2, EMAIL: limited }, DAY);
  assert.equal(first.sent, 10);
  assert.equal(first.sent + first.failed, due);
  const EMAIL = cfMail();
  assert.equal(await sendDaily({ ...e2, EMAIL }, DAY), first.failed);
  assert.ok(EMAIL.sent.every((m) => addrs.includes(m.to)));
});

test("Cloudflare Email Service: suppressed addresses are skipped, rate limits are retried", async () => {
  const e = env({ RESEND_API_KEY: undefined });
  seedRoles(e, 1);
  seedSubscribers(e, 5);
  const [a, b] = e.DB.raw.prepare("SELECT email FROM subscribers ORDER BY id LIMIT 2").all().map((r) => r.email);
  let tries = 0;
  const EMAIL = { sent: [], send: async (m) => {
    if (m.to === a) { const x = new Error("s"); x.code = "E_RECIPIENT_SUPPRESSED"; throw x; }
    if (m.to === b && tries++ < 2) { const x = new Error("r"); x.code = "E_RATE_LIMIT_EXCEEDED"; throw x; }
    EMAIL.sent.push(m); return { messageId: "1" };
  } };
  const out = await sendDaily({ ...e, EMAIL }, DAY);
  assert.equal(typeof out, "number");
  assert.ok(EMAIL.sent.some((m) => m.to === b));
  assert.ok(!EMAIL.sent.some((m) => m.to === a));
});

test("the From line is split into name and address for Cloudflare", () => {
  assert.deepEqual(address("Atnav <jobs@atnav.org>"), { name: "Atnav", email: "jobs@atnav.org" });
  assert.equal(address("jobs@atnav.org"), "jobs@atnav.org");
  assert.equal(address("<jobs@atnav.org>"), "jobs@atnav.org");
});

test("a failed confirmation email says so and lets the person try again right away", async () => {
  let fail = true;
  const EMAIL = { send: async () => { if (fail) { const x = new Error("down"); x.code = "E_DELIVERY_FAILED"; throw x; } return { messageId: "1" }; } };
  const e = env({ RESEND_API_KEY: undefined, EMAIL });
  const req = () => new Request("https://jobs.test/api/subscribe", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Z", email: "z@example.com", query: "remote account executive" }) });
  let r = await worker.fetch(req(), e);
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /try again/);
  fail = false;
  r = await worker.fetch(req(), e);
  assert.equal(r.status, 200);
});
