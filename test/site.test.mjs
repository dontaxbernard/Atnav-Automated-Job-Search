// Tests for the job site: JS tagging matches the Python rules, and the worker's sign-up,
// confirm, unsubscribe, board refresh and daily email work against a local SQLite stand-in for D1.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import config from "../public/config.json" with { type: "json" };
import { compile, classify, level, tag, matches, parse, search, describe, readPosting, edgeBadge, rank } from "../public/match.js";
import worker, { morning, parseBoard, cleanPrefs, esc, due, forSubscriber, teammates, brief } from "../src/worker.js";

const C = compile(config);
const roles = JSON.parse(readFileSync(new URL("../data/roles.json", import.meta.url)));
const boards = JSON.parse(readFileSync(new URL("../src/boards.json", import.meta.url)));

test("JS tagging agrees with the Python rules on every saved role", () => {
  assert.ok(roles.length > 300);
  for (const r of roles) {
    assert.deepEqual(classify(r.title, C), [r.function, r.segment], r.title);
    assert.equal(level(r.title, C), r.level, r.title);
  }
});

test("tag drops skipped companies, other functions, foreign roles and other cities", () => {
  const base = { company: "Acme", remote: true, locations: ["Remote (US)"], url: "https://x.test/1" };
  assert.equal(tag({ ...base, title: "Account Executive", company: "Skipco" }, compile({ ...config, skip_companies: ["Skipco"] })), null);
  assert.equal(tag({ ...base, title: "Senior Corporate Counsel" }, C).function, "legal");
  assert.equal(tag({ ...base, title: "Clinical Nurse Educator" }, C).function, "other"); // every title is kept
  assert.deepEqual([tag({ ...base, title: "Technical Recruiter" }, C).function, tag({ ...base, title: "Senior Accountant" }, C).function, tag({ ...base, title: "Chief of Staff" }, C).function], ["people", "finance", "operations"]);
  assert.deepEqual(parse("remote recruiter", C).functions, ["people"]);
  assert.equal(tag({ ...base, title: "Software Engineer", comp: "£80K" }, C), null);
  assert.equal(tag({ ...base, title: "Product Manager", remote: false, locations: ["Austin, TX"] }, C), null);
  assert.equal(tag({ ...base, title: "Account Executive", locations: ["Remote - EMEA"] }, C), null);
  const t = tag({ ...base, title: "Product Manager", locations: ["Remote (US)", "New York, NY"] }, C);
  assert.deepEqual([t.function, t.places], ["product", ["Remote", "New York"]]);
});

test("searches never come back empty for real job words", () => {
  const pool = [
    { id: 1, company: "A", title: "Social Storytelling Lead", function: "marketing", segment: "content_brand", level: "senior", places: ["Remote"], geo: "Remote" },
    { id: 2, company: "B", title: "Clinical Nurse Educator", function: "other", segment: "other_roles", level: "mid", places: ["New York"], geo: "New York" },
    { id: 3, company: "C", title: "Senior Data Analyst", function: "engineering", segment: "data", level: "senior", places: ["Remote"], geo: "Remote" },
    { id: 4, company: "D", title: "Corporate Counsel", function: "legal", segment: "legal", level: "mid", places: ["Remote"], geo: "Remote" },
  ];
  const titles = (q) => search(pool, q, C).roles.map((r) => r.title);
  assert.deepEqual(titles("storyteller"), ["Social Storytelling Lead"]);
  assert.deepEqual(titles("remote data analyst"), ["Senior Data Analyst"]);
  assert.deepEqual(titles("legal counsel"), ["Corporate Counsel"]);
  // words the search doesn't know are looked for in job titles
  assert.deepEqual(parse("nurse in NYC", C).keywords, ["nurse"]);
  assert.deepEqual(titles("nurse in NYC"), ["Clinical Nurse Educator"]);
  assert.match(describe(parse("nurse", C), config).what[0], /nurse/);
});

test("matching keeps a remote-only person's roles that are open remotely anywhere", () => {
  const person = { functions: ["sales"], segments: ["sdr_bdr"], levels: ["entry"], remote_only: true, salary_floor: 80000 };
  const pool = [
    { company: "A", title: "SDR", function: "sales", segment: "sdr_bdr", level: "entry", places: ["Remote", "New York"], geo: "Remote", comp: "$85K-$100K" },
    { company: "B", title: "SDR", function: "sales", segment: "sdr_bdr", level: "entry", places: ["New York"], geo: "New York", comp: "$90K" },
    { company: "C", title: "SDR", function: "sales", segment: "sdr_bdr", level: "entry", places: ["Remote"], geo: "Remote", comp: "$60K-$70K" },
  ];
  assert.deepEqual(matches(pool, person, config).map((r) => r.company), ["A"]);
});

test("preferences are cleaned to known values", () => {
  const p = cleanPrefs({ functions: ["sales", "hacker"], levels: ["guru"], locations: ["Boston"], salary_floor: "-5" });
  assert.deepEqual(p.functions, ["sales"]);
  assert.deepEqual(p.levels, config.level_order);
  assert.deepEqual(p.locations, Object.keys(config.locations));
  assert.equal(p.salary_floor, 0);
  assert.equal(esc(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
});

test("each board type parses to the same fields", () => {
  const ashby = parseBoard({ ats: "ashby", slug: "acme", name: "Acme" }, { jobs: [
    { id: "1", title: "SDR", location: "New York", secondaryLocations: [{ location: "Remote (US)" }], isRemote: true, jobUrl: "https://x.test/1", employmentType: "FullTime", compensation: { compensationTierSummary: "$80K – $100K" } },
    { id: "2", title: "Intern", location: "SF", jobUrl: "https://x.test/2", employmentType: "Intern" },
  ] });
  assert.deepEqual(ashby.map((r) => [r.id, r.locations, r.remote]), [["ashby:acme:1", ["New York", "Remote (US)"], true]]);
  const gh = parseBoard({ ats: "greenhouse", slug: "g", name: "G" }, { jobs: [{ id: 5, title: "AE", location: { name: "Remote - US" }, absolute_url: "https://x.test/5" }] });
  assert.equal(gh[0].remote, true);
  const lever = parseBoard({ ats: "lever", slug: "l", name: "L" }, [{ id: "a", text: "CSM", categories: { location: "New York" }, workplaceType: "onsite", hostedUrl: "https://x.test/a", salaryRange: { min: 90000, max: 120000 } }]);
  assert.equal(lever[0].comp, "$90K-$120K");
});

// ---------- worker against a SQLite stand-in for D1 ----------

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

function env() {
  return { DB: fakeD1(), SITE_URL: "https://jobs.test", FROM_EMAIL: "Board <jobs@x.test>", RESEND_API_KEY: "test", ASSETS: { fetch: () => new Response("page") } };
}

function captureEmail() {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.resend.com/")) {
      const body = JSON.parse(init.body);
      sent.push(...(Array.isArray(body) ? body : [body]));
      return new Response("{}", { status: 200 });
    }
    if (String(url).startsWith("https://api.ashbyhq.com/")) {
      if (!String(url).includes("/linear?")) return new Response(JSON.stringify({ jobs: [] }));
      return new Response(JSON.stringify({ jobs: [
        { id: "n1", title: "Sales Development Representative", location: "Remote (US)", isRemote: true, jobUrl: "https://x.test/n1", employmentType: "FullTime", compensation: { compensationTierSummary: "$85K – $105K" } },
        { id: "n2", title: "Senior Backend Engineer", location: "New York", jobUrl: "https://x.test/n2", employmentType: "FullTime" },
      ] }));
    }
    // Every other job board answers empty, so tests never read live listings.
    if (/^https:\/\/(boards-api\.greenhouse\.io|api\.lever\.co)\//.test(String(url)))
      return new Response(String(url).includes("lever") ? "[]" : JSON.stringify({ jobs: [] }));
    return real(url, init);
  };
  return { sent, restore: () => (globalThis.fetch = real) };
}

const post = (body) => new Request("https://jobs.test/api/subscribe", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

test("sign up, confirm, Monday email, unsubscribe", async () => {
  const e = env();
  const mail = captureEmail();
  try {
    const prefs = { query: "Entry level SDR, remote, $80k" };
    let r = await worker.fetch(post({ name: "Sam", email: "bad", ...prefs }), e);
    assert.equal(r.status, 400);
    r = await worker.fetch(post({ name: "Sam", email: "sam@example.com", query: "something nice" }), e);
    assert.equal(r.status, 400);
    r = await worker.fetch(post({ name: "Sam", email: "Sam@Example.com", ...prefs }), e);
    assert.equal(r.status, 200);
    assert.equal(mail.sent.length, 1);
    assert.match(mail.sent[0].subject, /Confirm/);
    const token = e.DB.raw.prepare("SELECT token FROM subscribers").get().token;
    assert.ok(mail.sent[0].html.includes(`/confirm?t=${token}`));
    assert.ok(mail.sent[0].headers["List-Unsubscribe"].includes(token));

    // bots that fill the hidden field get a quiet OK and nothing is stored
    await worker.fetch(post({ name: "Bot", email: "bot@x.test", website: "spam", ...prefs }), e);
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM subscribers").get().n, 1);

    // nothing is emailed until confirmed
    const day = new Date("2026-12-19T13:00:00Z");
    for (let i = 0; i < 20; i++) await morning(e, day);
    assert.equal(mail.sent.length, 1);

    e.TODAY = "2026-12-19"; // the confirm happens on the 19th (the worker uses the real date)
    // opening the link (as a work mail scanner does) only shows a button; nothing changes
    r = await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`), e);
    assert.match(await r.text(), /One tap to finish/);
    assert.equal(e.DB.raw.prepare("SELECT confirmed FROM subscribers").get().confirmed, 0);
    assert.equal(mail.sent.length, 1);
    r = await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e);
    assert.match(await r.text(), /You&#39;re in/);
    assert.equal(mail.sent.length, 2);
    await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e); // a second tap sends nothing
    assert.equal(mail.sent.length, 2);
    assert.match(mail.sent[1].subject, /first Breakdown/);
    assert.ok(mail.sent[1].html.includes("Sales Development Representative"));

    // Sunday: the boards refresh but nothing is sent; Breakdowns only go out on Mondays
    for (let i = 0; i < 20; i++) await morning(e, new Date("2026-12-20T13:00:00Z"));
    assert.equal(mail.sent.length, 2);
    const tick = await (await worker.fetch(new Request("https://jobs.test/api/ticker"), e)).json();
    assert.ok(tick.length > 0 && tick.every((r) => r.url.startsWith("https://")));

    // Monday: rounds before 5 AM Pacific send nothing; then a fresh role is emailed once
    e.DB.raw.prepare("DELETE FROM roles").run();
    for (let i = 0; i < 20; i++) await morning(e, new Date("2026-12-21T08:00:00Z"));
    assert.equal(mail.sent.length, 2);
    const monday = new Date("2026-12-21T13:00:00Z");
    for (let i = 0; i < 20; i++) await morning(e, monday);
    assert.equal(mail.sent.length, 3);
    assert.match(mail.sent[2].subject, /1 new role for you this week/);
    assert.ok(!mail.sent[2].html.includes("Backend"));
    for (let i = 0; i < 5; i++) await morning(e, monday); // only one email a week
    assert.equal(mail.sent.length, 3);
    // a role that opens later that Monday, after the email went out, counts as new the next Monday
    e.DB.raw.prepare(`INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, kind, first_seen, last_seen, open)
      SELECT 'late', 'test:late', company, 'Senior Sales Development Representative', url || '?late', comp, function, segment, level, places, geo, kind,
      '2026-12-21T18:00:00.000Z', '2026-12-31T00:00:00Z', 1 FROM roles LIMIT 1`).run();
    for (let i = 0; i < 30; i++) await morning(e, new Date("2026-12-28T13:00:00Z"));
    assert.equal(mail.sent.length, 4);
    assert.match(mail.sent[3].subject, /1 new role for you this week/);
    assert.ok(mail.sent[3].html.includes("Senior Sales Development Representative"));
    e.DB.raw.prepare("DELETE FROM roles WHERE id = 'late'").run();

    // the Monday after: nothing new, but the Breakdown still comes, with the roles still open
    for (let i = 0; i < 30; i++) await morning(e, new Date("2027-01-04T13:00:00Z")); // a full round that starts on the 4th
    assert.equal(mail.sent.length, 5);
    assert.match(mail.sent[4].subject, /no new roles this week, 1 still open/);
    assert.ok(mail.sent[4].html.includes("Sales Development Representative"));

    const s = await (await worker.fetch(new Request("https://jobs.test/api/search?q=remote%20sdr"), e)).json();
    assert.deepEqual(s.roles.map((x) => x.title), ["Sales Development Representative"]);
    assert.equal(s.understood.where, "Remote");
    assert.ok(!("function" in s.roles[0]));

    // the full list and the admin board need ADMIN_PASSWORD
    assert.equal((await worker.fetch(new Request("https://jobs.test/api/roles"), e)).status, 401);
    assert.equal((await worker.fetch(new Request("https://jobs.test/admin/"), e)).status, 401);
    e.ADMIN_PASSWORD = "pw";
    const auth = (pw) => ({ headers: { authorization: `Basic ${btoa(`us:${pw}`)}` } });
    assert.equal((await worker.fetch(new Request("https://jobs.test/api/roles", auth("nope")), e)).status, 401);
    assert.equal(await (await worker.fetch(new Request("https://jobs.test/admin/", auth("pw")), e)).text(), "page");
    const roleRows = await (await worker.fetch(new Request("https://jobs.test/api/roles", auth("pw")), e)).json();
    assert.deepEqual(roleRows.map((x) => x.title).sort(), ["Senior Backend Engineer", "Sales Development Representative"].sort());

    // the email footer says when it comes and offers the other choices
    assert.ok(mail.sent[3].html.includes("every Monday"));
    assert.ok(mail.sent[3].html.includes(`/often?t=${token}&amp;f=daily`));
    r = await worker.fetch(new Request(`https://jobs.test/often?t=${token}&f=daily`), e);
    assert.match(await r.text(), /Switch\?/);
    assert.equal(e.DB.raw.prepare("SELECT frequency FROM subscribers").get().frequency, "weekly"); // opening the link changes nothing
    r = await worker.fetch(new Request(`https://jobs.test/often?t=${token}&f=daily`, { method: "POST" }), e);
    assert.match(await r.text(), /every morning/);
    assert.equal(e.DB.raw.prepare("SELECT frequency FROM subscribers").get().frequency, "daily");

    // the unsubscribe link asks once; leaving is one more tap (a POST)
    r = await worker.fetch(new Request(`https://jobs.test/unsubscribe?t=${token}`), e);
    const text = await r.text();
    assert.match(text, /Before you go/);
    assert.match(text, /once a month|first Monday/); // fewer emails are offered before leaving
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM subscribers").get().n, 1);
    r = await worker.fetch(new Request(`https://jobs.test/unsubscribe?t=${token}`, { method: "POST" }), e);
    assert.match(await r.text(), /Unsubscribed/);
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM subscribers").get().n, 0);
  } finally {
    mail.restore();
  }
});

test("plain-language search finds the role, level, places and pay", () => {
  const p = parse("looking for a sales manager role that is remote, or hybrid based out of San Francisco in B2B SaaS software tech", C);
  assert.deepEqual([p.functions, p.segments, p.levels, p.locations], [["sales_management"], ["ae_leadership"], ["manager"], ["Remote", "San Francisco"]]);
  const q = parse("Senior backend engineer in NYC, $180k", C);
  assert.deepEqual([q.segments, q.levels, q.locations, q.salary_floor, q.remote_only], [["backend"], ["senior"], ["New York"], 180000, false]);
  assert.deepEqual(parse("PM", C).segments, ["product_manager"]);
  assert.deepEqual(parse("customer success, post-sale", C).functions, ["customer_success"]);
  const any = parse("designer", C);
  assert.deepEqual([any.functions, any.locations.length, any.levels.length], [["design"], Object.keys(config.locations).length, config.level_order.length]);
  assert.deepEqual(parse("account executive in LA or remote", C).locations, ["Remote", "Los Angeles"]);
  assert.deepEqual(parse("something in tech", C).functions, []);
  const hits = search(roles, "entry level SDR remote", C).roles;
  assert.ok(hits.length > 0 && hits.every((r) => r.segment === "sdr_bdr" && r.places.includes("Remote")));
});

test("Breakdowns come daily, on Mondays, or on the first Monday of the month", () => {
  assert.equal(due("weekly", null, "2026-12-20"), true); // the first Breakdown never went: send it now
  assert.equal(due("weekly", "2026-12-21T13:00:00Z", "2026-12-21"), false); // never twice a day
  assert.equal(due("weekly", "2026-12-19", "2026-12-21"), true);
  assert.equal(due("weekly", "2026-12-21", "2026-12-28"), true);
  assert.equal(due("weekly", "2026-12-21", "2026-12-24"), false);
  assert.equal(due("daily", "2026-12-21T13:00:00Z", "2026-12-22"), true);
  assert.equal(due("daily", "2026-12-22T13:00:00Z", "2026-12-22"), false);
  assert.equal(due("monthly", "2026-12-07", "2026-12-28"), false); // a Monday, but not the first
  assert.equal(due("monthly", "2026-12-07", "2027-01-04"), true); // first Monday of January
  // a Monday the mail service missed goes out the next day, not a week or a month later
  assert.equal(due("weekly", "2026-12-28T13:00:00Z", "2027-01-05"), true);
  assert.equal(due("weekly", "2027-01-05T13:00:00Z", "2027-01-06"), false);
  assert.equal(due("monthly", "2026-12-07T13:00:00Z", "2027-01-05"), true);
  assert.equal(due("monthly", "2027-01-05T13:00:00Z", "2027-01-11"), false);
  assert.equal(due("monthly", "2027-01-04T13:00:00Z", "2027-02-01"), true);
  assert.equal(due("monthly", "2027-01-30T13:00:00Z", "2027-02-01"), true); // Feb 1 is a first Monday
});

test("each role in a Breakdown has a brief from the posting, and pay written in the text is read", () => {
  const text = "Acme builds payroll software for 5,000 teams. In this role you will own renewals for our largest customers. You'll work with sales and support. The salary range is $120,000 - $150,000 plus equity.";
  const read = readPosting(text);
  assert.match(read.summary, /^In this role you will own renewals/);
  assert.equal(read.pay, "$120K-$150K");
  assert.equal(readPosting("We raised a $50M Series B and are growing fast.").pay, null);
  assert.equal(brief({ summary: read.summary, why: ["Account management", "senior level", "Remote", "pay not posted"] }),
    `${read.summary} Fits you: Account management, senior level, Remote.`);
});

test("the page tour shows once per visitor, and only a hash of the IP is kept", async () => {
  const e = { ...env(), ADMIN_PASSWORD: "pw" };
  const hit = (ip, body = {}) => worker.fetch(new Request("https://jobs.test/api/visit", { method: "POST", body: JSON.stringify(body), headers: { "cf-connecting-ip": ip } }), e).then((r) => r.json());
  assert.deepEqual(await hit("203.0.113.7"), { first: true });
  assert.deepEqual(await hit("203.0.113.7"), { first: false });
  assert.deepEqual(await hit("198.51.100.2"), { first: true });
  await hit("198.51.100.2", { tour: "skipped" });
  const rows = e.DB.raw.prepare("SELECT * FROM visitors").all();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.hash) && !JSON.stringify(r).includes("203.0.113.7")));
  const denied = await worker.fetch(new Request("https://jobs.test/api/visitors"), e);
  assert.equal(denied.status, 401);
  const v = await (await worker.fetch(new Request("https://jobs.test/api/visitors", { headers: { authorization: `Basic ${btoa("a:pw")}` } }), e)).json();
  assert.equal(v.total, 2);
  assert.equal(v.days[0].visitors, 2);
  assert.equal(v.days[0].skipped, 1);
});

test("each role names who to reach out to, or falls back to a LinkedIn search", async () => {
  const { reachOut } = await import("../public/match.js");
  const people = {
    Acme: {
      sales: { name: "Jo Lee", title: "VP Sales", url: "https://www.linkedin.com/in/jolee/" },
      recruiting: { name: "Ann Ray", title: "Recruiter", url: "https://www.linkedin.com/in/annray/" },
      design: { name: "Bad Link", title: "Head of Design", url: "javascript:alert(1)" },
    },
  };
  const named = reachOut({ company: "Acme", function: "sales_management" }, people);
  assert.equal(named.contact, "https://www.linkedin.com/in/jolee/");
  assert.equal(named.contact_name, "Jo Lee");
  assert.equal(named.recruiter_name, "Ann Ray");
  const unsafe = reachOut({ company: "Acme", function: "design" }, people);
  assert.equal(unsafe.contact_name, null);
  assert.ok(unsafe.contact.startsWith("https://www.linkedin.com/search/results/people/"));
  const unknown = reachOut({ company: "Nobody Inc", function: "engineering" }, people);
  assert.equal(unknown.recruiter_name, null);
  assert.ok(unknown.recruiter.includes("Nobody%20Inc"));
  // every saved contact is a LinkedIn profile
  const saved = JSON.parse(readFileSync(new URL("../public/contacts.json", import.meta.url), "utf8"));
  for (const teams of Object.values(saved)) for (const p of Object.values(teams)) assert.ok(p.url.startsWith("https://www.linkedin.com/in/"));
});

test("a security search keeps security companies and security roles", async () => {
  const { search } = await import("../public/match.js");
  const C2 = compile(config);
  const role = (company, title, edge) => ({ id: `${company}:${title}`, company, title, edge, geo: "Remote", places: ["Remote"], level: "mid", ...classifyRole(title) });
  function classifyRole(title) { const t = tag({ company: "x", title, remote: true, locations: ["Remote"] }, C2); return { function: t.function, segment: t.segment, level: t.level }; }
  const roles = [
    role("Wiz", "Account Executive", "cloud security"),
    role("Ramp", "Account Executive", null),
    role("Ramp", "Security Engineer", "security and compliance work"),
    role("Notion", "GRC Analyst", "security and compliance work"),
  ];
  const sales = search(roles, "remote security sales", C2);
  assert.ok(sales.prefs.security);
  assert.deepEqual(sales.roles.map((r) => r.company), ["Wiz"]);
  const all = search(roles, "cybersecurity", C2);
  assert.deepEqual(all.roles.map((r) => `${r.company} ${r.title}`).sort(), ["Notion GRC Analyst", "Ramp Security Engineer", "Wiz Account Executive"]);
  assert.equal(search(roles, "remote sales", C2).roles.length, 2);
});

test("the edge badge says why: same field, same buyer, or a security role elsewhere", () => {
  assert.deepEqual(edgeBadge("GRC automation"), { kind: "field", text: "Same field: GRC automation" });
  assert.deepEqual(edgeBadge("privacy compliance"), { kind: "field", text: "Same field: privacy compliance" });
  assert.deepEqual(edgeBadge("identity verification"), { kind: "buyer", text: "Same buyer: identity verification" });
  assert.equal(edgeBadge("security and compliance work").kind, "values");
  assert.equal(edgeBadge(null), null);
  // Same field ranks above a security role elsewhere, which ranks above same buyer.
  const r = (company, edge) => ({ id: company, company, title: "AE", edge, fit: 50, first_seen: "2026-12-01" });
  assert.deepEqual(rank([r("B", "cloud security"), r("V", "security and compliance work"), r("F", "GRC automation"), r("N", null)], "2026-12-18").map((x) => x.company), ["F", "V", "B", "N"]);
});

// ---------- searches page and referrals ----------

test("subscribers can edit, add and drop searches, up to 3", async () => {
  const e = env();
  const mail = captureEmail();
  try {
    await worker.fetch(post({ name: "Ana", email: "ana@example.com", query: "remote account executive" }), e);
    const token = e.DB.raw.prepare("SELECT token FROM subscribers").get().token;
    e.TODAY = "2026-12-19";
    await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e);
    const form = (fields) => new Request(`https://jobs.test/manage?t=${token}`, { method: "POST", body: new URLSearchParams(fields) });
    let page = await (await worker.fetch(new Request(`https://jobs.test/manage?t=${token}&add=product%20designer`), e)).text();
    assert.match(page, /Your searches/);
    assert.ok(page.includes('value="product designer"'), "the add box is prefilled from the link");
    // add a second search
    page = await (await worker.fetch(form({ q0: "remote account executive", add: "senior product designer in NYC" }), e)).text();
    assert.match(page, /Saved/);
    let prefs = JSON.parse(e.DB.raw.prepare("SELECT prefs FROM subscribers").get().prefs);
    assert.equal(prefs.length, 2);
    assert.deepEqual(prefs[1].functions, ["design"]);
    // words we can't read are refused and nothing changes
    page = await (await worker.fetch(form({ q0: "something nice", q1: "senior product designer in NYC" }), e)).text();
    assert.match(page, /couldn&#39;t tell/);
    assert.equal(JSON.parse(e.DB.raw.prepare("SELECT prefs FROM subscribers").get().prefs).length, 2);
    // a third, then a fourth is refused
    await worker.fetch(form({ q0: "remote account executive", q1: "senior product designer in NYC", add: "SDR" }), e);
    page = await (await worker.fetch(form({ q0: "remote account executive", q1: "senior product designer in NYC", q2: "SDR", add: "recruiter" }), e)).text();
    assert.match(page, /keep 3 searches/);
    assert.equal(JSON.parse(e.DB.raw.prepare("SELECT prefs FROM subscribers").get().prefs).length, 3);
    // clearing a box drops that search; clearing all is refused
    await worker.fetch(form({ q0: "remote account executive", q1: "", q2: "" }), e);
    prefs = JSON.parse(e.DB.raw.prepare("SELECT prefs FROM subscribers").get().prefs);
    assert.ok(!Array.isArray(prefs) && prefs.query === "remote account executive");
    page = await (await worker.fetch(form({ q0: "" }), e)).text();
    assert.match(page, /Keep at least one search/);
    // signing up again with the same address emails a link to add the search instead of resetting
    const before = mail.sent.length;
    const r = await worker.fetch(post({ name: "Ana", email: "ana@example.com", query: "customer success manager" }), e);
    assert.deepEqual(await r.json(), { ok: true }); // the same answer as a new sign-up: nobody can check who's subscribed
    assert.equal(mail.sent.length, before + 1);
    assert.ok(!mail.sent.at(-1).html.includes("customer success manager")); // typed words aren't echoed into the email
    await worker.fetch(post({ name: "Ana", email: "ana@example.com", query: "sales" }), e);
    assert.equal(mail.sent.length, before + 1, "at most one such email an hour");
    assert.ok(mail.sent.at(-1).html.includes(`/manage?t=${token}&amp;add=customer%20success%20manager`));
    assert.equal(e.DB.raw.prepare("SELECT confirmed FROM subscribers").get().confirmed, 1);
    // an unknown token gets nothing
    assert.match(await (await worker.fetch(new Request("https://jobs.test/manage?t=nope"), e)).text(), /Link expired/);
  } finally {
    mail.restore();
  }
});

test("Breakdowns combine every search, each role once", () => {
  const a = parse("remote account executive", C);
  const d = parse("product designer", C);
  const one = forSubscriber(roles, a, "2026-12-18");
  const both = forSubscriber(roles, [a, d], "2026-12-18");
  assert.ok(both.length > one.length);
  assert.equal(new Set(both.map((r) => r.id)).size, both.length);
});

test("former teammates can offer referrals, show on that company's roles, and leave", async () => {
  const e = env();
  const mail = captureEmail();
  try {
    await worker.fetch(post({ name: "Kai", email: "kai@example.com", query: "remote account executive" }), e);
    const token = e.DB.raw.prepare("SELECT token FROM subscribers").get().token;
    await worker.fetch(new Request(`https://jobs.test/confirm?t=${token}`, { method: "POST" }), e);
    const company = boards[0].name;
    const offer = (fields) => new Request(`https://jobs.test/refer?t=${token}`, { method: "POST", body: new URLSearchParams(fields) });
    // no consent or a non-LinkedIn link: refused
    assert.match(await (await worker.fetch(offer({ company, linkedin: "https://www.linkedin.com/in/kai" }), e)).text(), /Almost/);
    assert.match(await (await worker.fetch(offer({ company, linkedin: "https://evil.test/kai", consent: "yes" }), e)).text(), /Almost/);
    assert.match(await (await worker.fetch(offer({ company, linkedin: "https://linkedin.com/in/kai", consent: "yes" }), e)).text(), /on the list/);
    const team = await teammates(e);
    assert.deepEqual(team[company], [{ name: "Kai", linkedin: "https://www.linkedin.com/in/kai" }]);
    assert.match(mail.sent.at(-1).subject, /offering referrals/);
    // the admin list needs the password
    assert.equal((await worker.fetch(new Request("https://jobs.test/api/referrers"), e)).status, 401);
    // leaving: one confirm tap
    const rm = e.DB.raw.prepare("SELECT token FROM referrers").get().token;
    assert.match(await (await worker.fetch(new Request(`https://jobs.test/refer?remove=${rm}`), e)).text(), /Leave the referral list/);
    await worker.fetch(new Request(`https://jobs.test/refer?remove=${rm}`, { method: "POST" }), e);
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM referrers").get().n, 0);
    // offering from the "I got a job" page keeps the offer after the subscriber is removed
    await worker.fetch(new Request(`https://jobs.test/hired?t=${token}`, { method: "POST", body: new URLSearchParams({ company, linkedin: "https://www.linkedin.com/in/kai", consent: "yes" }) }), e);
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM subscribers").get().n, 0);
    assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM referrers").get().n, 1);
  } finally {
    mail.restore();
  }
});

test("roles take the board's own posting date, so old postings aren't 'Just posted'", () => {
  const a = parseBoard({ ats: "ashby", slug: "a", name: "A" }, { jobs: [{ id: "1", title: "Account Executive", location: "Remote", isRemote: true, jobUrl: "https://x.test/1", employmentType: "FullTime", publishedAt: "2026-11-02T10:00:00.000+00:00" }] });
  assert.equal(a[0].posted, "2026-11-02");
  const g = parseBoard({ ats: "greenhouse", slug: "g", name: "G" }, { jobs: [{ id: 2, title: "AE", location: { name: "Remote" }, absolute_url: "https://x.test/2", first_published: "2026-12-10T08:00:00-05:00" }] });
  assert.equal(g[0].posted, "2026-12-10");
  const l = parseBoard({ ats: "lever", slug: "l", name: "L" }, [{ id: "c", text: "CSM", categories: { location: "Remote" }, workplaceType: "remote", hostedUrl: "https://x.test/c", createdAt: Date.UTC(2026, 9, 1) }]);
  assert.equal(l[0].posted, "2026-10-01");
});

test("Pass it on: a role goes into matching subscribers' next Breakdown; I landed counts the month", async () => {
  const e = env();
  const mail = captureEmail();
  try {
    e.TODAY = "2026-12-21";
    const ins = (id, title, segment, fn) => e.DB.raw.prepare(`INSERT INTO roles (id, board, company, title, url, comp, function, segment, level, places, geo, kind, first_seen, last_seen, open)
      VALUES (?, 'test:a', 'Acme', ?, ?, '$90K', ?, ?, 'entry', '["Remote"]', 'Remote', 'full_time', '2026-11-01', '2026-12-31T00:00:00Z', 1)`).run(id, title, `https://x.test/${id}`, fn, segment);
    ins("sdr1", "Sales Development Representative", "sdr_bdr", "sales");
    ins("be1", "Backend Engineer", "backend", "engineering");
    const ip = (n) => ({ "content-type": "application/json", "cf-connecting-ip": `203.0.113.${n}` });
    const pass = (id, n = 1) => worker.fetch(new Request("https://jobs.test/api/pass", { method: "POST", headers: ip(n), body: JSON.stringify({ id }) }), e);
    assert.equal((await pass("nope")).status, 404); // only open roles
    let r = await pass("sdr1");
    assert.equal((await r.json()).passed, 1);
    await pass("sdr1"); // the same person twice counts once
    r = await pass("sdr1", 2);
    assert.equal((await r.json()).passed, 2);
    const s = await (await worker.fetch(new Request("https://jobs.test/api/search?q=remote%20sdr"), e)).json();
    assert.equal(s.roles.find((x) => x.id === "sdr1").passed, 2);

    // a confirmed SDR searcher gets it on top, under "Passed on to you"; a backend searcher doesn't
    const add = (email, query) => e.DB.raw.prepare("INSERT INTO subscribers (email, name, prefs, token, confirmed, frequency, created_at, last_sent) VALUES (?, 'Sam', ?, ?, 1, 'weekly', '2026-12-01T00:00:00Z', '2026-12-14T14:00:00Z')")
      .run(email, JSON.stringify(parse(query, C)), email.replace(/\W/g, ""));
    add("sdr@x.test", "remote sdr");
    add("be@x.test", "remote backend engineer");
    e.DB.raw.prepare("UPDATE passes SET at = '2026-12-20T10:00:00Z'").run();
    const { sendDaily } = await import("../src/worker.js");
    await sendDaily(e, "2026-12-21");
    const sdr = mail.sent.find((m) => m.to === "sdr@x.test" || m.to?.[0] === "sdr@x.test");
    const be = mail.sent.find((m) => m.to === "be@x.test" || m.to?.[0] === "be@x.test");
    assert.match(sdr.html, /Passed on to you/);
    assert.ok(sdr.html.indexOf("Passed on to you") < sdr.html.indexOf("Sales Development Representative"));
    assert.equal(sdr.html.split("Sales Development Representative").length - 1, 1); // listed once
    assert.doesNotMatch(be.html, /Passed on to you/);

    // I landed: one per visitor a month, names only after approval
    const land = (body, n = 1) => worker.fetch(new Request("https://jobs.test/api/landed", { method: "POST", headers: ip(n), body: JSON.stringify(body) }), e);
    await land({ name: "priya", show: true });
    assert.equal((await (await land({ name: "Priya" })).json()).again, true);
    await land({ name: "<b>x</b>", show: true }, 2); // not a first name: counted, never shown
    await land({}, 3);
    let st = await (await worker.fetch(new Request("https://jobs.test/api/stats"), e)).json();
    assert.equal(st.landed, 3);
    assert.deepEqual(st.names, []);
    assert.equal((await worker.fetch(new Request("https://jobs.test/api/landers"), e)).status, 401);
    e.ADMIN_PASSWORD = "pw";
    const auth = { authorization: `Basic ${btoa("us:pw")}` };
    const list = await (await worker.fetch(new Request("https://jobs.test/api/landers", { headers: auth }), e)).json();
    assert.deepEqual(list.map((x) => x.name), ["Priya"]);
    await worker.fetch(new Request(`https://jobs.test/api/landers?approve=${list[0].id}`, { method: "POST", headers: auth }), e);
    st = await (await worker.fetch(new Request("https://jobs.test/api/stats"), e)).json();
    assert.deepEqual(st.names, ["Priya"]);
  } finally {
    mail.restore();
  }
});
