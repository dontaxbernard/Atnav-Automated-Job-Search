// Tagging and matching for the Atnav job site. A port of hunt/cohort.py, driven by
// config.json, which `python -m hunt site-export` writes from config/cohort.yaml. The worker uses
// it to tag roles and match subscribers; the page uses it to filter the board. Keep the two
// implementations in step: site/test/parity.mjs checks them against the same roles.

const rx = (p) => new RegExp(p, "i");

export function compile(cfg) {
  return {
    cfg,
    functions: Object.entries(cfg.functions).map(([name, f]) => ({
      name,
      exclude: (f.exclude || []).map(rx),
      segments: Object.entries(f.segments).map(([seg, s]) => ({ seg, include: s.include.map(rx) })),
    })),
    levels: Object.entries(cfg.levels).map(([lv, p]) => [lv, rx(p)]),
    icManager: rx(cfg.ic_manager_titles),
    excludeTitles: cfg.exclude_titles ? rx(cfg.exclude_titles) : null,
    nonUs: cfg.non_us_markers ? rx(cfg.non_us_markers) : null,
    skip: new Set((cfg.skip_companies || []).map((s) => s.toLowerCase())),
  };
}

export function classify(title, c) {
  for (const f of c.functions) {
    if (f.exclude.some((r) => r.test(title))) continue;
    for (const s of f.segments) if (s.include.some((r) => r.test(title))) return [f.name, s.seg];
  }
  return null;
}

export function level(title, c) {
  const ic = c.icManager.test(title);
  for (const [lv, r] of c.levels) {
    if (lv === "manager" && ic) continue;
    if (r.test(title)) return lv;
  }
  return "mid";
}

const NON_US = /\b(emea|europe|uk|united kingdom|india|apac|canada|germany|london|latam|brazil|australia|singapore|japan|tokyo|dublin|ireland|amsterdam|paris|berlin|toronto|mexico|israel|korea|sydney)\b/i;
const US = /\b(us|usa|united states|americas|north america|u\.s\.)\b/i;

const CA_CITIES = ["San Francisco", "Los Angeles", "San Diego"];

// Places a role is open in, Remote first. `locs` is every location string on the posting.
export function places(locs, remote, cfg) {
  const text = locs.join("; ").toLowerCase();
  const out = [];
  for (const [name, aliases] of Object.entries(cfg.locations)) {
    if (name === "Remote") {
      // A posting counts as remote when the board says so or its location says "Remote".
      if ((remote || /\bremote\b/.test(text)) && !(NON_US.test(text) && !US.test(text))) out.push(name);
    } else if (aliases.some((a) => (a.startsWith("re:") ? new RegExp(a.slice(3)).test(text) : text.includes(a.toLowerCase())))) out.push(name);
  }
  // "California" is the rest of the state: a role already in a named California city isn't listed twice.
  return out.includes("California") && out.some((p) => CA_CITIES.includes(p)) ? out.filter((p) => p !== "California") : out;
}

// Role with function, segment, level and places, or null if it is not for the board.
export function tag(role, c) {
  const { cfg } = c;
  if (c.skip.has((role.company || "").toLowerCase())) return null;
  if (c.excludeTitles && c.excludeTitles.test(role.title)) return null;
  if (c.nonUs && c.nonUs.test(`${role.title} ${role.comp || ""}`)) return null;
  const found = classify(role.title, c);
  if (!found) return null;
  const where = places(role.locations || [role.location || ""], role.remote, cfg);
  if (!where.length) return null;
  return { ...role, function: found[0], segment: found[1], level: level(role.title, c), places: where, geo: where[0] };
}

export function payMax(comp) {
  const vals = [...String(comp || "").matchAll(/\$\s?(\d[\d,.]*)\s?([kK])?/g)].map(
    ([, n, k]) => parseFloat(n.replace(/,/g, "")) * (k ? 1000 : 1),
  );
  return vals.length ? Math.max(...vals) : null;
}

// 0-100 fit of one tagged role for one person, with reasons; 0 means it does not match.
const LEAD_DROP = { staff: 2, manager: 4, director: 8, exec: 12 };

export function score(role, person, cfg) {
  const w = cfg.weights;
  const order = cfg.level_order;
  const why = [];
  let pts = 0;
  const segs = person.segments || [];
  if (!(person.functions || []).length && person.keywords?.length) {
    // A search by title words ("storyteller"): any function, as long as the title has one of them.
    if (!titleHas(role.title, person.keywords)) return [0, []];
    pts += w.function_match;
    why.push(`title says ${person.keywords.join(" or ")}`);
  } else if ((person.functions || []).includes(role.function)) {
    // Only the specialties of this role's own function count, so "sales or marketing" keeps both.
    const mine = segs.filter((x) => cfg.functions[role.function]?.segments?.[x]);
    if (mine.length && !mine.includes(role.segment)) return [0, []];
    pts += w.function_match;
    why.push(cfg.functions[role.function].segments[role.segment]?.label || cfg.functions[role.function].label);
  } else if ((person.also_open_to || []).includes(role.function)) {
    pts += w.adjacent_function;
    why.push(`adjacent: ${cfg.functions[role.function].label}`);
  } else return [0, []];
  // A security search ("security sales", "GRC", "cyber") keeps roles at security, compliance and
  // identity companies, and security roles anywhere: both carry an edge.
  if (person.security && !role.edge) return [0, []];
  const wanted = person.levels || [];
  if (wanted.includes(role.level)) {
    pts += w.level_exact;
    why.push(`${role.level} level`);
  } else if (wanted.some((lv) => order.includes(lv) && Math.abs(order.indexOf(lv) - order.indexOf(role.level)) === 1)) {
    pts += w.level_near;
    why.push(`${role.level} level (one step off)`);
  } else return [0, []];
  // Closer titles first: a title with every word of the search beats one with only some.
  const words = person.words || [];
  if (words.length) {
    const hit = words.filter((w) => titleHas(role.title, [w])).length;
    if (hit === words.length) { pts += 12; why.push("title matches"); }
    else if (hit) pts += 6;
  }
  // No level asked for: hands-on roles first, leadership roles lower, so "data analyst" doesn't open
  // on a director. Asking for a level ("director of data") keeps them level.
  if (wanted.length >= order.length) pts -= LEAD_DROP[role.level] || 0;
  const allowed = person.remote_only ? ["Remote"] : person.locations?.length ? person.locations : Object.keys(cfg.locations);
  const geo = (role.places || [role.geo]).find((p) => allowed.includes(p));
  if (!geo) return [0, []];
  pts += w.location[geo] || 0;
  why.push(geo);
  const floor = Number(person.salary_floor || 0);
  const top = payMax(role.comp);
  if (floor && top !== null) {
    if (top < floor) return [0, []];
    pts += w.pay_meets_floor;
    why.push("pay meets floor");
  } else if (floor) {
    pts += w.pay_unknown;
    why.push("pay not posted");
  }
  if ((person.skip_companies || []).map((s) => s.toLowerCase()).includes((role.company || "").toLowerCase())) return [0, []];
  return [Math.min(pts, 100), why];
}

export function matches(roles, person, cfg) {
  return roles
    .map((r) => {
      const [fit, why] = score(r, person, cfg);
      // Share of the search words in the title; level words ("manager", "head") count half.
      const share = (ws) => (ws && ws.length ? ws.filter((w) => titleHas(r.title, [w])).length / ws.length : 0);
      const tm = share(person.words) + 0.5 * share(person.allWords);
      return fit ? { ...r, fit, why, tm } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.fit - a.fit || a.company.localeCompare(b.company) || a.title.localeCompare(b.title));
}

// ---------- plain-language search ----------
// Turns what a visitor types ("remote sales manager, or hybrid in SF, B2B SaaS") into the same
// preferences a subscriber has: functions, segments, levels, places and a pay floor.

// Words that describe every role on the board, so they say nothing about which role.
const FILLER = /\b(b2b|saas|software (tech|company|companies|startups?|space|industry)|tech (startups?|companies|company|space|industry)|startups?|in tech)\b/gi;

// Short forms people type that titles rarely use.
const ALIASES = [
  [/\bpms?\b/i, "product manager"],
  [/\baes\b/i, "account executive"],
  [/\bsdrs\b|\bbdrs\b/i, "sdr"],
  [/\bcsms?\b/i, "customer success"],
  [/\bux\b(?! ?(research|writ|engineer))|\bui\b/i, "ux designer"],
  [/\bdevops\b|\bsre\b/i, "infrastructure"],
  [/\bfront ?end\b/i, "frontend"],
  [/\bback ?end\b/i, "backend"],
  [/\bsales eng\b|\bse\b/i, "sales engineer"],
  [/\bdev ?rel\b|\bdeveloper (relations|advocate|advocacy)\b/i, "community marketing"],
  [/\brev ?ops\b/i, "revenue operations"],
  [/\bcx\b|\bcustomer service\b/i, "customer experience"],
  [/\bcmo\b/i, "marketing"],
  [/\bem\b|\beng manager\b/i, "engineering manager"],
  [/\bapm\b/i, "associate product manager"],
  [/\bfpa\b/i, "fp&a"],
  [/\bcomms\b/i, "communications"],
  [/\bml ?ops\b|\bdevsecops\b/i, "infrastructure"],
  [/\baccount exec\b/i, "account executive"],
  [/\bciso\b/i, "head of security"],
  [/\b(enginer|engeneer|enginner)/i, "engineer"],[/\bmarkt?ing\b|\bmarketting\b/i, "marketing"],[/\bdes(gi|ing)ner\b/i, "designer"],[/\bprodcut\b|\bprduct\b/i, "product"],[/\brecuiter|\brecruter/i, "recruiter"],[/\bcustomer (sucess|succes|succsess)\b/i, "customer success"],[/\bacount\b/i, "account"],
  [/^\s*it\b|\bit (jobs?|roles?|director|manager|in)\b/i, "IT"],
];

// When no specialty matches, a broad word still names the function.
const FUNCTION_WORDS = [
  ["sales_management", /\b(sales|revenue) (management|leadership)\b|\bhead of sales\b/i],
  ["engineering", /\b(engineer(ing)?|developer|swe|programmer|coder)s?\b/i],
  ["design", /\b(design(er)?|ux|ui)s?\b/i],
  ["product", /\bproduct\b/i],
  ["marketing", /\b(marketing|marketer)s?\b/i],
  ["customer_success", /\b(customer success|post[- ]sale|upsell|renewals?|account management|support)\b/i],
  ["sales", /\b(sales|selling|seller|closing|quota)\b/i],
  ["it", /\bIT\b|\b(information technology|help ?desk|sysadmin|it support)\b/],
  ["people", /\b(hr|human resources|people (ops|operations|team|partner)|recruit(er|ers|ing)?|talent acquisition)\b/i],
  ["finance", /\b(finance|accounting|accountant|fp&a|controller|bookkeep(er|ing))\b/i],
  ["operations", /\b(operations|biz ?ops|chief of staff|executive assistant|office manager)\b/i],
  ["legal", /\b(legal|lawyer|attorney|counsel|paralegal)\b/i],
];

// Words that say nothing about the job itself, left out when a search falls back to title words.
const NOT_TITLE = /^(role|roles|job|jobs|position|positions|opening|openings|work|working|looking|want|wants|need|find|any|some|hybrid|onsite|office|remote|full|part|time|contract|contractor|level|company|companies|team|teams|with|and|for|the|near|from|into|that|this|like|based|area|city|role,|career|careers|opportunity|opportunities|someone|person|people|great|good|new|next|something|anything|nice|cool|fun|interesting|best|easy|high|paying|well|stuff|things|help|hello|test|please|thanks|what|where|work|got|laid|off|lost|layoff|laidoff)$/i;

// "Storyteller" -> "storytell", so it also finds "Storytelling Lead". Short words are kept whole.
const stem = (w) => (w.length > 6 ? w.replace(/(ers|er|ing|ings|s)$/i, "") : w).toLowerCase();

// When no function or specialty is understood, the search looks for these words in job titles.
// keepLevels keeps words like "manager" or "head" (used to order results, never to filter them).
export function titleWords(q, c, keepLevels = false) {
  let t = q;
  for (const re of [...Object.values(PLACE_WORDS), ...STATE_WORDS.map(([r]) => r)]) t = t.replace(new RegExp(re.source, "gi"), " ");
  if (!keepLevels) for (const [, r] of c.levels) t = t.replace(new RegExp(r.source, "gi"), " ");
  t = t.replace(/\$?\d[\d,.]*\s?k?\+?/gi, " ").replace(/\b(mid[- ]?(level|career)?|in|at|of|on|or|a|an|to|my|me|i|is|be)\b/gi, " ");
  return [...new Set(t.split(/[^a-z0-9&+#]+/i).filter((w) => w.length >= 3 && !NOT_TITLE.test(w)).map(stem))].slice(0, 6);
}
export const titleHas = (title, words) => words.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(title || ""));

// Words that ask for the security world: security companies, and security or GRC roles.
const SECURITY_WORDS = /\b(security|cyber ?security|cyber|infosec|grc|governance|compliance|privacy|identity|iam|soc ?2|iso ?27001|zero trust|appsec|fraud)\b/i;

const PLACE_WORDS = {
  Remote: /\b(remote|anywhere|wfh|work from home|distributed)\b/i,
  "San Francisco": /\b(sf|san fran(cisco)?|bay area|silicon valley|palo alto|oakland|mountain view)\b/i,
  "New York": /\b(ny|nyc|new york|manhattan|brooklyn)\b/i,
  "Los Angeles": /\b(la|l\.a\.|los angeles|santa monica|culver city)\b/i,
  "San Diego": /\b(san diego|sd|la jolla|carlsbad)\b/i,
  California: /\b(orange county|irvine|sacramento|santa barbara)\b/i,
};
// "California" (or "Cali", "CA") means the whole state; "SoCal" and "NorCal" the halves.
const STATE_WORDS = [
  [/\b(california|cali|ca|anywhere in california|all of california)\b/i, ["San Francisco", "Los Angeles", "San Diego", "California"]],
  [/\b(socal|southern california)\b/i, ["Los Angeles", "San Diego", "California"]],
  [/\b(norcal|northern california)\b/i, ["San Francisco", "California"]],
];

export function parse(text, c) {
  const { cfg } = c;
  const raw = String(text || "").slice(0, 300);
  let q = raw.replace(FILLER, " ");
  for (const [re, to] of ALIASES) q = q.replace(re, (m) => `${m} ${to}`);

  const functions = new Set();
  const segments = new Set();
  for (const f of c.functions) {
    if (f.name === "other" || f.exclude.some((r) => r.test(q))) continue;
    const hit = f.segments.filter((s) => s.include.some((r) => r.test(q))).map((s) => s.seg);
    // The last specialty of a function is its catch-all; drop it when a narrower one matched.
    const last = f.segments[f.segments.length - 1].seg;
    for (const seg of hit.length > 1 ? hit.filter((x) => x !== last) : hit) segments.add(seg);
    if (hit.length) functions.add(f.name);
  }
  if (!segments.size) for (const [f, re] of FUNCTION_WORDS) if (re.test(q)) functions.add(f);
  const security = SECURITY_WORDS.test(raw);
  // "compliance" or "GRC" alone: GRC and security engineering roles. "Security" or "cyber" alone:
  // every function, at security companies and in security roles.
  if (security && !functions.size) {
    const grcOnly = /\b(compliance|grc|governance|privacy|soc ?2|iso ?27001)\b/i.test(raw) && !/\b(security|cyber)/i.test(raw);
    for (const f of c.functions)
      if (!grcOnly) functions.add(f.name);
      else for (const s of f.segments) if (s.seg === "grc" || s.seg === "security_eng") { functions.add(f.name); segments.add(s.seg); }
  }

  const ic = c.icManager.test(q);
  const levels = new Set();
  for (const [lv, r] of c.levels) if (!(lv === "manager" && ic) && r.test(q)) levels.add(lv);
  if (/\bmid[- ]?(level|career)?\b/i.test(q)) levels.add("mid");

  const named = new Set(Object.keys(cfg.locations).filter((p) => PLACE_WORDS[p]?.test(raw.replace(/\bla jolla\b/i, "san diego")) || (cfg.locations[p] || []).some((a) => !a.startsWith("re:") && a.length > 4 && new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(raw))));
  for (const [re, list] of STATE_WORDS) if (re.test(raw)) for (const p of list) if (cfg.locations[p]) named.add(p);
  const locations = Object.keys(cfg.locations).filter((p) => named.has(p));
  const pay = raw.match(/\$\s?(\d{2,3})(?:,000|\s?k)\b|\b(\d{2,3})\s?k\b/i);
  // Nothing understood: look for the words in job titles, across every function.
  let keywords = functions.size ? [] : titleWords(q.replace(FILLER, " "), c);
  // Only a place, level or pay ("remote", "entry level", "$150k"): every kind of role there.
  if (!functions.size && !keywords.length && (locations.length || levels.size || pay)) for (const f of c.functions) functions.add(f.name);

  return {
    query: raw.trim(),
    functions: [...functions],
    segments: [...segments],
    levels: levels.size ? [...levels] : [...cfg.level_order],
    locations: locations.length ? locations : Object.keys(cfg.locations),
    remote_only: locations.length === 1 && locations[0] === "Remote",
    salary_floor: pay ? Number(pay[1] || pay[2]) * 1000 : 0,
    security,
    words: titleWords(q.replace(FILLER, " "), c),
    allWords: titleWords(q.replace(FILLER, " "), c, true),
    ...(keywords.length ? { keywords } : {}),
  };
}

// Plain-words summary of what a search understood, for the page and the emails.
export function describe(p, cfg) {
  const segLabel = (s) => {
    for (const f of Object.values(cfg.functions)) if (f.segments[s]) return f.segments[s].label;
    return s;
  };
  const every = p.functions.length === Object.keys(cfg.functions).length && !p.segments.length;
  const what = p.keywords?.length && !p.functions.length ? [`Titles with "${p.keywords.join('" or "')}"`] : every ? ["Every role"] : p.segments.length ? p.segments.map(segLabel) : p.functions.map((f) => cfg.functions[f].label);
  const securityAlready = p.segments.some((x) => ["grc", "security_eng", "identity_access"].includes(x));
  if (p.security && !securityAlready) what[what.length - 1] += " in security, GRC and identity";
  const all = (list, full) => list.length === full.length;
  return {
    what,
    level: all(p.levels, cfg.level_order) ? "" : p.levels.join(", "),
    where: all(p.locations, Object.keys(cfg.locations)) ? `${Object.keys(cfg.locations).slice(0, -1).join(", ")} or ${Object.keys(cfg.locations).at(-1)}` : p.locations.join(" or "),
    pay: p.salary_floor ? `$${Math.round(p.salary_floor / 1000)}K+` : "",
  };
}

// Roles that fit a plain-language search, best fit first.
export function search(roles, text, c) {
  const p = parse(text, c);
  if (!p.functions.length && !p.keywords?.length) return { prefs: p, roles: [] };
  return { prefs: p, roles: matches(roles, p, c.cfg) };
}

// ---------- what a posting says, and the extras a subscriber can set ----------

const NO_SPONSOR = /\b(unable|not able|cannot|can ?not|won'?t|will not|do(es)? not|don'?t) (to )?(offer |provide |support )?(visa )?sponsor|\bno (visa )?sponsorship\b|without (the need for )?(visa )?sponsorship|sponsorship (is )?not (available|offered|provided)/i;
const YES_SPONSOR = /\b(will|can|able to|happy to|do(es)?) (offer |provide |support )?(visa )?sponsor|\bvisa sponsorship (is )?(available|offered|provided)|\bsponsorship available\b|\bopen to sponsor/i;

// Facts read from a posting's text: does it sponsor visas, and how many years does it ask for.
export function readPosting(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  const sponsor = NO_SPONSOR.test(t) ? "no" : YES_SPONSOR.test(t) ? "yes" : null;
  const ask = [...t.matchAll(/\b(\d{1,2})\s?\+?\s?(?:-\s?\d{1,2}\s?)?(?:years?|yrs?)(?:'|’)?\s+(?:of\s+)?(?:\w+\s+){0,4}?experience/gi)]
    .map((m) => Number(m[1])).filter((n) => n > 0 && n < 25);
  return { sponsor, years: ask.length ? Math.min(...ask) : null, pay: payIn(t), summary: briefOf(t) };
}

// A pay range written in the posting ("$120,000 - $150,000", "$140K–$180K"), for boards that don't
// send pay as data. Both ends must look like a yearly salary, so "$50M Series B" isn't read as pay.
export function payIn(t) {
  const m = String(t || "").match(/\$\s?(\d{2,3}(?:,\d{3})|\d{2,3}(?:\.\d)?\s?[kK])\s?(?:usd)?\s?(?:-|–|—|to)\s?\$?\s?(\d{2,3}(?:,\d{3})|\d{2,3}(?:\.\d)?\s?[kK])/i);
  if (!m) return null;
  const n = (x) => (/k/i.test(x) ? Number.parseFloat(x) * 1000 : Number(x.replace(/,/g, "")));
  const [lo, hi] = [n(m[1]), n(m[2])];
  if (!(lo >= 30000 && hi <= 900000 && hi >= lo)) return null;
  return `$${Math.round(lo / 1000)}K-$${Math.round(hi / 1000)}K`;
}

// A one- or two-sentence brief on what the job is, taken from the posting: the first sentences that
// talk about the role itself ("In this role you will..."), not the company pitch. At most 240 characters.
const ROLE_LINE = /\b(you will|you'll|in this role|this role|as an? [A-Z]?[a-z]+|as our|we're looking for|we are looking for|we are seeking|we're seeking|we're hiring|your (job|role|mission) )/i;
export function briefOf(t) {
  const sentences = String(t || "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-Z])/).map((x) => x.trim()).filter((x) => x.length > 30 && x.length < 400);
  const i = sentences.findIndex((x) => ROLE_LINE.test(x));
  if (i < 0) return null;
  let out = sentences[i];
  if (out.length < 140 && sentences[i + 1] && out.length + sentences[i + 1].length < 240) out += ` ${sentences[i + 1]}`;
  return out.length > 240 ? `${out.slice(0, 237).replace(/\s+\S*$/, "")}...` : out;
}

// Years of experience -> the levels to search, when the words don't name one.
export function yearsToLevels(years) {
  const y = Number(years);
  if (!Number.isFinite(y) || y < 0) return null;
  if (y < 2) return ["entry", "mid"];
  if (y < 5) return ["entry", "mid", "senior"];
  if (y < 8) return ["mid", "senior", "staff", "manager"];
  if (y < 12) return ["senior", "staff", "manager", "director"];
  return ["staff", "manager", "director", "exec"];
}

export const STAGES = ["seed", "series_a", "series_b", "growth"];
export const KINDS = ["full_time", "contract"];

// The optional extras: job type, sponsorship, years asked, company stage, and roles hidden
// with "Not for me". Roles we know nothing about on a point are kept.
export function fits(role, p) {
  const kind = KINDS.includes(p.kind) ? p.kind : "full_time";
  if (p.kind !== "any" && (role.kind || "full_time") !== kind) return false;
  if (p.needs_sponsorship && role.sponsor === "no") return false;
  if (Number.isFinite(p.years) && role.years != null && role.years > p.years + 2) return false;
  if (p.stages?.length && role.stage && !p.stages.includes(role.stage)) return false;
  if (p.hidden?.includes(role.id)) return false;
  return true;
}

const DAY = 86_400_000;
export const isFresh = (role, today) => role.first_seen && Date.parse(today) - Date.parse(role.first_seen) <= 3 * DAY;

// Best first: roles posted in the last 3 days, then fit, with a lift for security, GRC and identity roles and companies.
export function rank(list, today) {
  // A title with every word of the search comes first ("GRC analyst" opens on GRC Analysts), then
  // fresh roles, then fit.
  const key = (r) => 10000 * (r.tm || 0) + (isFresh(r, today) ? 1000 : 0) + (r.fit || 0) + (EDGE_LIFT[edgeKind(r.edge)] || 0);
  const sorted = list.slice().sort((a, b) => key(b) - key(a) || (b.first_seen || "").localeCompare(a.first_seen || "") || a.company.localeCompare(b.company));
  // Spread companies out: each further role from the same company drops a little, so one big
  // board doesn't fill the first screen.
  const seen = new Map();
  const spread = sorted.map((r, i) => {
    const n = seen.get(r.company) || 0;
    seen.set(r.company, n + 1);
    return { r, k: key(r) - 6 * n, i };
  });
  return spread.sort((a, b) => b.k - a.k || a.i - b.i).map((x) => x.r);
}

// Where a security and compliance background is a plus: companies in security, compliance and identity, and
// roles that are about security, compliance or trust anywhere.
const EDGE_TITLE = /\b(grc|compliance|security|trust|audit|risk|soc ?2|iso ?27001|privacy|identity)\b/i;
export const edgeOf = (role, boardEdge) => (boardEdge ? boardEdge : EDGE_TITLE.test(role.title || "") ? TITLE_EDGE : null);

// Why the edge matters, in three groups (Donta, Dec 18): the company does the same work (compliance
// and GRC), sells to the same buyer (security, identity, privacy, fraud), or the role itself is
// security or compliance work at a company outside that world.
export const TITLE_EDGE = "security and compliance work";
const SAME_FIELD = /\b(compliance automation|grc|compliance audits|security and compliance|third-party risk|privacy compliance)\b/i;
export const edgeKind = (edge) => (!edge ? null : edge === TITLE_EDGE ? "values" : SAME_FIELD.test(edge) ? "field" : "buyer");
export function edgeBadge(edge) {
  const kind = edgeKind(edge);
  if (kind === "field") return { kind, text: `Same field: ${edge}` };
  if (kind === "values") return { kind, text: "Values your background: a security and compliance role" };
  if (kind === "buyer") return { kind, text: `Same buyer: ${edge}` };
  return null;
}
const EDGE_LIFT = { field: 15, values: 12, buyer: 6 };

// LinkedIn people searches for whoever to reach out to after applying: the likely hiring manager
// (a head, director or manager of the hiring team) and the company's recruiters.
const TEAM_WORDS = { sales: "sales", sales_management: "sales", customer_success: "customer success", marketing: "marketing", product: "product", design: "design", engineering: "engineering", it: "IT", people: "recruiting", finance: "finance", operations: "operations" };
const people = (words) => `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(words)}`;
export const contactUrl = (role) =>
  people(`${role.company} (head OR director OR VP OR manager OR lead) ${TEAM_WORDS[role.function] || ""}`.trim());
export const recruiterUrl = (role) => people(`${role.company} (recruiter OR "talent acquisition" OR "talent partner")`);

// Who to reach out to after applying. Named people come from contacts.json (company -> team -> person,
// team "recruiting" for the recruiter, refreshed weekly); a LinkedIn search stands in where none is known.
const CONTACT_TEAM = { sales_management: "sales" };
const profile = (p) => (p && String(p.url || "").startsWith("https://www.linkedin.com/in/") ? p : null);
export function reachOut(role, contacts) {
  const at = (contacts && contacts[role.company]) || {};
  const hm = profile(at[CONTACT_TEAM[role.function] || role.function]);
  const rec = profile(at.recruiting);
  return {
    contact: hm ? hm.url : contactUrl(role), contact_name: hm ? hm.name : null, contact_title: hm ? hm.title : null,
    recruiter: rec ? rec.url : recruiterUrl(role), recruiter_name: rec ? rec.name : null, recruiter_title: rec ? rec.title : null,
  };
}
