// Fixes from the Dec 18 crash test (security, email, load and search audits), each checked here
// against a SQLite stand-in for D1 and a stub of the EMAIL binding that sends nothing.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import config from "../public/config.json" with { type: "json" };
import { compile, parse, search, describe, classify, score, matches, rank } from "../public/match.js";
import worker, { morning, sendDaily, ipKey, sendHour, textOf, due } from "../src/worker.js";

const C = compile(config);
const roles = JSON.parse(readFileSync(new URL("../data/roles.json", import.meta.url)));

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const tick = () => new Promise((r) => setImmediate(r)); // let requests running at once interleave
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { await tick(); return { success: true, meta: { changes: db.prepare(sql).run(...args).changes } }; },
    first: async () => { await tick(); return db.prepare(sql).get(...args) ?? null; },
    all: async () => { await tick(); return { results: db.prepare(sql).all(...args) }; },
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) await s.run(); } };
}

function env(extra = {}) {
  const sent = [];
  const e = {
    DB: fakeD1(), SITE_URL: "https://jobs.test", FROM_EMAIL: "Board <jobs@x.test>", RETRY_MS: 0,
    EMAIL: { send: async (m) => { sent.push(m); } },
    ASSETS: { fetch: () => new Response("page") }, ...extra,
  };
  return { e, sent };
}

const post = (body, ip = "203.0.113.9") => new Request("https://jobs.test/api/subscribe", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", "cf-connecting-ip": ip } });

function addSubscriber(e, { email = "a@x.test", prefs = "remote account executive", frequency = "weekly", last_sent = "2026-12-14T13:00:00Z", confirmed = 1 } = {}) {
  const token = `tok${Math.random().toString(16).slice(2)}`;
  e.DB.raw.prepare("INSERT INTO subscribers (email, name, prefs, token, confirmed, frequency, created_at, last_sent) VALUES (?, 'Pat', ?, ?, ?, ?, '2026-12-01', ?)")
    .run(email, JSON.stringify(parse(prefs, C)), token, confirmed, frequency, last_sent);
  return token;
}

function addRole(e, id, { title = "Account Executive", first_seen = "2026-12-20T10:00:00Z", found_at = first_seen } = {}) {
  e.DB.raw.prepare(`INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, kind, first_seen, last_seen, found_at, open)
    VALUES (?, 'ashby:t', 'Acme', ?, ?, '$120K-$150K', 'sales', 'account_executive', 'mid', '["Remote"]', 'Remote', 'full_time', ?, ?, ?, 1)`)
    .run(id, title, `https://x.test/${id}`, first_seen, first_seen, found_at);
}

test("broken requests get a plain error, never a crash page", async () => {
  const { e } = env();
  const token = addSubscriber(e);
  const bad = [
    post("null"),
    post({ name: "A", email: "a@b.test", query: "sdr", prefs: null, extras: null }),
    post({ name: { toString: 1 }, email: "a@b.test", query: "sdr" }),
    new Request(`https://jobs.test/manage?t=${token}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
    new Request(`https://jobs.test/refer?t=${token}`, { method: "POST" }),
    new Request("https://jobs.test/api/subscribe", { method: "POST", body: "x".repeat(70_000), headers: { "content-length": "70000" } }),
  ];
  for (const req of bad) {
    const res = await worker.fetch(req, e);
    assert.ok(res.status < 500 || (await res.clone().json()).error, `${req.url} answered`);
  }
  // a damaged refresh state starts a fresh round instead of failing every run
  e.DB.raw.prepare("INSERT INTO state (key, value) VALUES ('refresh', 'not json')").run();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ jobs: [] }));
  try {
    assert.ok((await morning(e, new Date("2026-12-20T08:00:00Z"))).cursor > 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("opening email links changes nothing; only the button does", async () => {
  const { e } = env();
  addRole(e, "r1");
  const token = addSubscriber(e);
  for (const path of [`/fb?t=${token}&r=r1&v=less`, `/often?t=${token}&f=monthly`, `/hired?t=${token}`]) {
    const res = await worker.fetch(new Request(`https://jobs.test${path}`), e);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  }
  let sub = e.DB.raw.prepare("SELECT prefs, frequency FROM subscribers").get();
  assert.equal(sub.frequency, "weekly");
  assert.ok(!sub.prefs.includes("hidden"));
  await worker.fetch(new Request(`https://jobs.test/fb?t=${token}&r=r1&v=less`, { method: "POST" }), e);
  sub = e.DB.raw.prepare("SELECT prefs FROM subscribers").get();
  assert.deepEqual(JSON.parse(sub.prefs).hidden, ["r1"]);
});

test("an unconfirmed sign-up can't add to the hires count", async () => {
  const { e } = env();
  const token = addSubscriber(e, { confirmed: 0 });
  await worker.fetch(new Request(`https://jobs.test/hired?t=${token}`, { method: "POST" }), e);
  assert.equal(e.DB.raw.prepare("SELECT value FROM state WHERE key = 'hires'").get(), undefined);
});

test("sign-up limits hold for IPv6 and for many requests at once", async () => {
  assert.equal(ipKey("2001:db8:0:0:1::5"), ipKey("2001:db8::ffff"));
  assert.notEqual(ipKey("2001:db8:0:1::5"), ipKey("2001:db8:0:2::5"));
  assert.equal(ipKey("203.0.113.7"), "203.0.113.7");
  let { e, sent } = env();
  // a new address inside the same IPv6 /64 each time still counts as one place
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await worker.fetch(post({ name: "A", email: `v${i}@x.test`, query: "sdr" }, `2001:db8::${i + 1}`), e)).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
  assert.equal(sent.length, 5);
  // 40 at once can't all slip under the limit before any is counted
  ({ e, sent } = env());
  const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => worker.fetch(post({ name: "A", email: `b${i}@x.test`, query: "sdr" }), e)));
  assert.ok(burst.filter((r) => r.status === 200).length <= 5);
  assert.ok(sent.length <= 5);
  // the same new address again within a minute: the same answer, no second email
  ({ e, sent } = env());
  await worker.fetch(post({ name: "A", email: "same@x.test", query: "sdr" }), e);
  const again = await worker.fetch(post({ name: "A", email: "same@x.test", query: "sdr" }, "198.51.100.1"), e);
  assert.deepEqual(await again.json(), { ok: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /every Monday/);
  assert.ok(sent[0].text.includes("Confirm and send my Breakdown (https://jobs.test/confirm?t="));
  assert.ok(!sent[0].html.includes("/hired"), "the confirmation has its own short footer");
});

test("a confirm link opened twice at once sends one first Breakdown", async () => {
  const { e, sent } = env({ TODAY: "2026-12-19" });
  const token = addSubscriber(e, { confirmed: 0, last_sent: null });
  await Promise.all([1, 2, 3].map(() => worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e)));
  assert.equal(sent.length, 1);
});

test("a first Breakdown that fails to send goes out with the next morning's run", async () => {
  const { e, sent } = env({ TODAY: "2026-12-19" });
  addRole(e, "r1");
  const token = addSubscriber(e, { confirmed: 0, last_sent: null });
  const ok = e.EMAIL.send;
  e.EMAIL.send = async () => { throw Object.assign(new Error("down"), { code: "E_INTERNAL_SERVER_ERROR" }); };
  const res = await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /tomorrow morning/);
  assert.equal(e.DB.raw.prepare("SELECT last_sent FROM subscribers").get().last_sent, null);
  e.EMAIL.send = ok;
  assert.equal(await sendDaily(e, "2026-12-20"), 1); // a Sunday, but the first one is owed
  assert.equal(sent.length, 1);
});

test("two cron runs at once never email anyone twice", async () => {
  const { e, sent } = env();
  addRole(e, "r1");
  for (let i = 0; i < 30; i++) addSubscriber(e, { email: `s${i}@x.test` });
  e.EMAIL.send = async (m) => { await new Promise((r) => setTimeout(r, 2)); sent.push(m); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ jobs: [] }));
  try {
    const monday = new Date("2026-12-21T13:30:00Z");
    // put the cursor at the last batch, so the next run finishes a round and sends
    for (let i = 0; i < 40; i++) {
      const st = await morning(e, new Date("2026-12-21T12:59:00Z"));
      if (st.cursor === 0) break;
    }
    let st;
    for (let i = 0; i < 40; i++) {
      const row = JSON.parse(e.DB.raw.prepare("SELECT value FROM state WHERE key='refresh'").get().value);
      if (row.cursor + 30 >= 300) break; // close to the end of the round
      st = await morning(e, monday);
    }
    await Promise.all([morning(e, monday), morning(e, monday), morning(e, monday)]);
    for (let i = 0; i < 40; i++) await morning(e, monday);
    assert.equal(sent.length, 30);
    assert.equal(new Set(sent.map((m) => m.to)).size, 30);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("daily subscribers get no email on a quiet weekday, and new means new to Atnav", async () => {
  const { e, sent } = env();
  // posted on the 19th, but first read on the 22nd after the last email: still new
  addRole(e, "late", { first_seen: "2026-12-19", found_at: "2026-12-22T01:00:00Z" });
  addSubscriber(e, { email: "d@x.test", frequency: "daily", last_sent: "2026-12-21T13:00:00Z" });
  assert.equal(await sendDaily(e, "2026-12-22"), 1);
  assert.match(sent[0].subject, /1 new role/);
  assert.equal(await sendDaily(e, "2026-12-23"), 0); // Wednesday, nothing new: no email
  assert.equal(await sendDaily(e, "2026-12-28"), 1); // Monday: the still-open roles
  assert.match(sent[1].subject, /no new roles today, 1 still open/);
});

test("Breakdowns go out from 5 AM Pacific, winter and summer", () => {
  assert.equal(sendHour(new Date("2026-12-21T13:00:00Z")), 13);
  assert.equal(sendHour(new Date("2027-06-21T12:00:00Z")), 12);
  assert.equal(due("weekly", "2026-12-28T13:00:00Z", "2027-01-05"), true);
});

test("emails have a plain-text copy with the links written out", () => {
  const t = textOf('<h2>Hi</h2><p>See <a href="https://x.test/a?b=1&amp;c=2">this role</a>.</p>');
  assert.equal(t, "Hi\nSee this role (https://x.test/a?b=1&c=2).");
});

test("a referral offer covers one company per person", async () => {
  const { e } = env();
  const token = addSubscriber(e);
  const boards = JSON.parse(readFileSync(new URL("../src/boards.json", import.meta.url)));
  const [a, b] = [...new Set(boards.map((x) => x.name))];
  for (const company of [a, b])
    await worker.fetch(new Request(`https://jobs.test/refer?t=${token}`, { method: "POST", body: new URLSearchParams({ company, linkedin: "https://www.linkedin.com/in/pat", consent: "yes" }) }), e);
  assert.deepEqual(e.DB.raw.prepare("SELECT company FROM referrers").all().map((r) => r.company), [b]);
});

test("searches people actually type find roles", () => {
  const n = (q) => search(roles, q, C).roles.length;
  for (const q of ["remote", "entry level", "it", "it director", "devrel", "rev ops", "markting", "prodcut manager", "customer sucess", "ae in berkeley"])
    assert.ok(n(q) > 0, q);
  assert.deepEqual(parse("ae in berkeley", C).locations, ["San Francisco"]);
  assert.ok(!parse("designer in la jolla", C).locations.includes("Los Angeles"));
  assert.deepEqual(describe(parse("remote", C), config).what, ["Every role"]);
  // "compliance" alone means GRC and security engineering, not every role at a security company
  assert.deepEqual(parse("compliance", C).segments.sort(), ["grc", "security_eng"]);
  assert.ok(n("compliance") < n("cybersecurity"));
  // a role is checked only against the specialties of its own function
  const both = parse("account executive or product designer", C);
  assert.ok(search(roles, "account executive or product designer", C).roles.some((r) => r.function === "design") || !both.functions.includes("design"));
});

test("ranking: closer titles and hands-on levels first; assistants stay out of engineering", () => {
  const C = compile(config);
  assert.deepEqual(classify("Executive Assistant, Engineering", C)?.[0], "operations");
  const mk = (title, lv) => ({ title, company: "Co", function: "customer_success", segment: "csm", level: lv, places: ["Remote"], geo: "Remote" });
  const p = parse("customer success manager", C);
  const [csm] = score(mk("Customer Success Manager", "mid"), p, config);
  const [dir] = score(mk("Customer Success Director", "director"), p, config);
  assert.ok(csm > dir, `${csm} > ${dir}`);
  const asked = parse("director of customer success", C);
  const [dir2] = score(mk("Director of Customer Success", "director"), asked, config);
  assert.ok(dir2 >= csm - 2);
});

test("ranking: titles with every search word come first", () => {
  const C = compile(config);
  const today = "2026-12-18";
  const base = { company: "Co", function: "it", segment: "grc", level: "mid", places: ["Remote"], geo: "Remote", edge: "security and compliance work" };
  const list = [
    { ...base, title: "Audit Program Manager", first_seen: today },
    { ...base, title: "GRC Analyst", first_seen: "2026-11-01" },
  ];
  const p = parse("GRC analyst", C);
  const out = rank(matches(list, p, config), today);
  assert.equal(out[0].title, "GRC Analyst");
});

test("ranking: level words in a search order the results (compliance manager, CISO)", () => {
  const C = compile(config);
  const today = "2026-12-18";
  const base = { company: "Co", function: "it", segment: "grc", places: ["Remote"], geo: "Remote", edge: "security and compliance work" };
  let list = [
    { ...base, level: "manager", title: "Compliance Specialist", first_seen: today },
    { ...base, level: "manager", title: "Compliance Manager", first_seen: "2026-11-01" },
  ];
  let out = rank(matches(list, parse("compliance manager", C), config), today);
  assert.equal(out[0].title, "Compliance Manager");
  list = [
    { ...base, level: "exec", title: "VP, Security Services", first_seen: today },
    { ...base, level: "exec", title: "Head of Security", first_seen: "2026-11-01" },
  ];
  out = rank(matches(list, parse("CISO", C), config), today);
  assert.equal(out[0].title, "Head of Security");
});
