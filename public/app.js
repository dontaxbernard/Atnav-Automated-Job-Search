// The search page: one box. The worker turns the words into a role search (/api/search);
// a preview without the worker searches a bundled copy of the roles the same way.
import { compile, search, describe, fits, rank, isFresh, yearsToLevels, reachOut, edgeBadge } from "./match.js";

{
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const LEVEL = { entry: "Entry", mid: "Mid", senior: "Senior", staff: "Staff", manager: "Manager", director: "Director", exec: "VP+" };
  const PAGE = 25;
  const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i; // the same check the worker makes
  const today = new Date().toISOString().slice(0, 10);
  let levelAsked = false;
  let pending = 0; // the search that runs when typing pauses
  const passedHere = new Set(); // roles passed on from this page, so a re-render keeps the thank-you
  let all = [], total = 0, found = [], shown = PAGE, current = "", local = null, axis = null;

  // "$125.6K-$180.6K" -> [125600, 180600]; "$180K" -> [180000, 180000]; no pay -> null.
  const range = (comp) => {
    if (/\b(per|an?) hour\b|\/ ?h(ou)?r\b|hourly/i.test(comp || "")) return null; // hourly pay doesn't belong on a yearly scale
    const v = [...String(comp || "").matchAll(/\$\s?(\d[\d,.]*)\s?([kK])?/g)].map(([, n, k]) => parseFloat(n.replace(/,/g, "")) * (k ? 1000 : 1));
    return v.length ? [Math.min(...v), Math.max(...v)] : null;
  };
  const money = (n) => (n < 1000 ? "$0" : `$${Math.round(n / 1000)}K`);
  // "Software engineers (general)" reads as "Software engineers" on the page.
  const plainLabel = (t) => String(t).replace(/\s*\(general\)/gi, "");
  // Every place we cover, said briefly.
  const ALL_PLACES = "Remote, San Francisco, New York, Los Angeles, San Diego or California";
  const placesText = (w) => (w === ALL_PLACES ? "remote or anywhere in California and New York" : w.replace(/San Francisco/g, "SF Bay Area"));
  const floor = () => Number($("floor").value) || 0;
  const pos = (n) => `${((n - axis[0]) / (axis[1] - axis[0] || 1)) * 100}%`;

  async function viaWorker(q) {
    const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { cache: "no-cache" });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) throw new Error("no worker");
    return r.json();
  }

  async function viaPreview(q) {
    if (!local) {
      const [cfg, roles, people] = await Promise.all([fetch("config.json").then((r) => r.json()), fetch("roles.json").then((r) => r.json()),
        fetch("contacts.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({}))]);
      local = { cfg, c: compile(cfg), roles, people };
    }
    const out = search(local.roles, q, local.c);
    const roles = rank(out.roles, today).map((r) => ({ ...r, ...reachOut(r, local.people) }));
    return { understood: out.prefs.functions.length || out.prefs.keywords?.length ? describe(out.prefs, local.cfg) : null, roles, total: roles.length };
  }

  // Back to a blank page: no results, no sign-up, no ?q= in the address.
  function reset() {
    current = "";
    clearTimeout(pending);
    all = []; found = []; total = 0;
    $("results").hidden = true;
    $("results").classList.remove("stale");
    $("list").innerHTML = "";
    $("count").textContent = "";
    $("understood").textContent = "";
    $("more").hidden = true;
    $("pay").hidden = true;
    $("signup").hidden = true;
    $("jump").hidden = true;
    $("msg").textContent = "";
    axis = null;
    // The "Filters" answers belong to the last search too.
    $("refine").hidden = true;
    $("refine").open = false;
    $("years").value = "";
    $("sponsor").checked = false;
    document.querySelectorAll("input[name=stage]").forEach((el) => (el.checked = false));
    const ft = document.querySelector("input[name=kind][value=full_time]");
    if (ft) ft.checked = true;
    try { history.replaceState(null, "", location.pathname); } catch {}
  }

  async function run(q, go = false) {
    q = q.trim();
    clearTimeout(pending);
    if (!q) { reset(); $("q").focus(); return; }
    if (q === current && !$("results").hidden && !$("results").classList.contains("stale")) return;
    current = q;
    try { history.replaceState(null, "", `?q=${encodeURIComponent(q)}`); } catch {}
    $("results").hidden = false;
    $("count").textContent = "Searching…";
    $("understood").textContent = "";
    $("list").innerHTML = "";
    $("more").hidden = true;
    $("signup").hidden = true;
    $("jump").hidden = true;
    $("results").classList.remove("stale");
    $("msg").textContent = "";
    $("refine").hidden = true;
    $("pay").hidden = true;
    let out;
    try { out = await viaWorker(q); } catch { out = await viaPreview(q); }
    if (q !== current) return;
    all = out.roles;
    levelAsked = Boolean(out.understood?.level);
    total = out.total;
    $("floor").value = 0;
    shown = PAGE;
    let u = out.understood;
    // Nothing in a named city: try the same search as remote, and say so.
    let note = "";
    if (u && !out.total && !/remote/i.test(q) && !/^Remote|, Remote| or Remote/.test(u.where)) {
      let wide = null;
      const rq = `${q}, remote`;
      try { wide = await viaWorker(rq); } catch { wide = await viaPreview(rq).catch(() => null); }
      if (q !== current) return;
      if (wide?.total) {
        note = `None in ${placesText(u.where)} yet. Here are ${wide.total.toLocaleString()} remote:`;
        out = wide; all = out.roles; total = out.total; u = out.understood;
      }
    }
    // A search we couldn't read, or title words that found nothing: say how to search instead.
    if (!u || (!out.total && /^Titles with/.test(u.what[0] || ""))) {
      $("count").textContent = "Which kind of role?";
      const ex = ["account executive", "product manager", "backend engineer", "customer success", "remote"];
      $("refine").hidden = true;
      $("pay").hidden = true;
      $("list").innerHTML = `<li class="empty"><div>We couldn't find roles for that. Try the kind of role, like:<br>${ex.map((x) => `<button type="button" class="ex">${esc(x)}</button>`).join(" ")}</div></li>`;
      return;
    }
    const bits = [u.level && `${esc(u.level)} level`, esc(placesText(u.where)), u.pay && `paying ${esc(u.pay)}`].filter(Boolean);
    $("understood").innerHTML = `<b>${esc(plainLabel(u.what.join(", ")))}</b>, ${bits.join(", ")}`;
    $("count").textContent = out.total ? `${out.total.toLocaleString()} open role${out.total === 1 ? "" : "s"}` : "None open right now";
    $("signupTitle").textContent = out.total ? "Get roles like these by email" : "Hear first when one opens";
    $("signup").hidden = false;
    $("jump").hidden = false;
    $("form").querySelectorAll(".fields, .often").forEach((el) => (el.hidden = false));
    $("refine").hidden = !all.length;
    meter();
    slide();
    if (note) $("count").textContent = note;
    // A search you sent (Enter, Find roles or an example) slides down to the results when they start
    // below the fold; typing never moves the page under your fingers.
    if (go && $("results").getBoundingClientRect().top > innerHeight * 0.7) $("results").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  // The pay meter: every posted range on one axis, the middle marked, and a slider for a floor.
  function meter() {
    const paid = all.map((r) => range(r.comp)).filter(Boolean);
    $("pay").hidden = paid.length < 2;
    axis = null;
    if (paid.length < 2) return;
    const lo = Math.floor(Math.min(...paid.map((p) => p[0])) / 10000) * 10000;
    const hi = Math.ceil(Math.max(...paid.map((p) => p[1])) / 10000) * 10000;
    axis = [lo, hi];
    const mids = paid.map((p) => (p[0] + p[1]) / 2).sort((a, b) => a - b);
    const median = mids[Math.floor(mids.length / 2)];
    $("payNote").textContent = `${paid.length} of ${all.length} list pay. The middle is about ${money(median)}.`;
    $("axLo").textContent = money(lo);
    $("axHi").textContent = money(hi);
    $("floor").min = lo; $("floor").max = hi; $("floor").value = lo;
    const rows = 8;
    $("strip").style.height = `${Math.min(rows, paid.length) * 7 + 4}px`;
    $("strip").innerHTML = paid.map((p, i) => `<i data-top="${p[1]}" style="left:${pos(p[0])};width:max(4px,calc(${pos(p[1])} - ${pos(p[0])}));top:${(i % rows) * 7}px"></i>`).join("") +
      `<b style="left:${pos(median)}" title="Middle"></b><span class="fl" style="left:0"></span>`;
  }

  function slide() {
    const f = axis && floor() > axis[0] ? floor() : 0;
    $("floorOut").textContent = f ? `${money(f)}+` : "any";
    if (axis) {
      $("strip").querySelector(".fl").style.left = pos(Math.max(f, axis[0]));
      $("strip").querySelectorAll("i").forEach((el) => el.classList.toggle("out", f > 0 && Number(el.dataset.top) < f));
    }
    const x = extras();
    const lv = !levelAsked && x.years != null ? yearsToLevels(x.years) : null;
    const narrowed = Object.keys(x).length > 1 || x.kind !== "full_time";
    found = all.filter((r) => { const p = range(r.comp); return (!f || !p || p[1] >= f) && fits(r, x) && (!lv || lv.includes(r.level)); });
    const n = f || narrowed || found.length !== all.length ? found.length : total;
    $("count").textContent = n ? `${n.toLocaleString()} open role${n === 1 ? "" : "s"}` : f ? "None open at that pay yet" : "None open right now";
    shown = PAGE;
    render();
  }

  function badges(r) {
    const edge = edgeBadge(r.edge);
    const b = [isFresh(r, today) && ["new", "New"], edge && [edge.kind === "buyer" ? "" : "edge", edge.text, edge.kind === "values" ? "Security and compliance role" : ""],
      r.kind === "contract" && ["", "Contract"], r.sponsor === "yes" && ["", "Sponsors visas"], r.sponsor === "no" && ["", "No visa sponsorship"],
      r.years != null && ["", `${r.years}+ years of experience`],
      r.passed && ["", `Passed on by ${r.passed} ${r.passed === 1 ? "person" : "people"}`]].filter(Boolean);
    return b.length ? `<div class="badges">${b.map(([c, t, short]) => `<span class="badge ${c}">${short ? `<span class="full">${esc(t)}</span><span class="short">${esc(short)}</span>` : esc(t)}</span>`).join("")}</div>` : "";
  }

  // The optional "Filters" answers, in the shape the worker saves with a sign-up.
  function extras() {
    const x = { kind: document.querySelector("input[name=kind]:checked")?.value || "full_time" };
    const y = $("years").value;
    if (y !== "" && Number(y) >= 0) x.years = Math.round(Number(y));
    if ($("sponsor").checked) x.needs_sponsorship = true;
    const st = [...document.querySelectorAll("input[name=stage]:checked")].map((i) => i.value);
    if (st.length) x.stages = st;
    return x;
  }

  const li = (u) => (String(u || "").startsWith("https://www.linkedin.com/") ? u : "#");

  function render() {
    $("list").innerHTML = found.length
      ? found.slice(0, shown).map((r) => {
          const tags = r.places.map((p) => `<span class="tag ${p === "Remote" ? "" : "city"}">${esc(p === "San Francisco" ? "SF Bay Area" : p === "Los Angeles" ? "LA" : p)}</span>`).join(" ");
          const url = String(r.url).startsWith("https://") ? r.url : "#";
          const p = range(r.comp);
          const bar = p && axis ? `<span class="bar" aria-hidden="true"><i style="left:${pos(p[0])};width:calc(${pos(p[1])} - ${pos(p[0])})"></i></span>` : "";
          return `<li><div><a class="t" href="${esc(url)}" target="_blank" rel="noopener">${esc(r.title)}</a>
            <div class="meta"><span class="co">${esc(r.company)}</span><span>${esc(LEVEL[r.level] || r.level)}</span><span>${esc(r.comp || "Pay not listed")}</span>${bar}</div>
            ${badges(r)}
            <span class="contact">After you apply, ${r.contact_name ? "message" : "look up"} <a href="${esc(li(r.contact))}" target="_blank" rel="noopener">${esc(r.contact_name ? `${r.contact_name} (${r.contact_title})` : "the hiring manager")}</a> or <a href="${esc(li(r.recruiter))}" target="_blank" rel="noopener">${esc(r.recruiter_name ? `${r.recruiter_name} (recruiter)` : "a recruiter")}</a>${r.contact_name && r.recruiter_name ? "" : " on LinkedIn"}.</span>
            ${(r.teammates || []).length ? `<span class="contact mate">Former teammate here, happy to refer: ${r.teammates.map((m) => `<a href="${esc(li(m.linkedin))}" target="_blank" rel="noopener">${esc(m.name)}</a>`).join(", ")}</span>` : ""}
            ${r.id ? `<div><button type="button" class="pass" data-id="${esc(r.id)}"${passedHere.has(r.id) ? " disabled" : ""}>${passedHere.has(r.id) ? "Passed on. People looking for this kind of work will see it." : "Not for me? Pass it on"}</button></div>` : ""}</div>
            <div>${tags}</div></li>`;
        }).join("")
      : `<li class="empty">No open roles fit this yet. Sign up below and we'll email you when one appears.</li>`;
    $("more").hidden = found.length <= shown;
  }

  // The slider's floor travels with the saved search, unless the words already name a pay.
  function withFloor() {
    const f = axis && floor() > axis[0] ? floor() : 0;
    return f && !/\$\s?\d|\d\s?k\b/i.test(current) ? `${current}, $${Math.round(f / 1000)}k+` : current;
  }

  function showTogether(pop) {
    const t = $("together");
    if (!t || !t.hidden) return;
    t.hidden = false;
    if (pop && !matchMedia("(prefers-reduced-motion: reduce)").matches) t.classList.add("pop");
  }
  try { if (localStorage.getItem("atnav-joined")) showTogether(false); } catch {}

  async function signup(e) {
    e.preventDefault();
    const msg = $("msg");
    if (!$("name").value.trim()) { msg.textContent = "Add your name."; $("name").focus(); return; }
    if (!$("email").value || !$("email").checkValidity() || !EMAIL.test($("email").value.trim())) { msg.textContent = "Check your email address."; $("email").focus(); return; }
    msg.textContent = "Sending…";
    const button = $("form").querySelector("button[type=submit], button:not([type])");
    if (button) button.disabled = true;
    try {
      const r = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: $("name").value.trim(), email: $("email").value.trim(), website: $("website").value, frequency: document.querySelector("input[name=frequency]:checked")?.value || "weekly", query: withFloor(), extras: extras() }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.error || "offline");
      // The same answer whether or not the address was already signed up, so nobody can check who is.
      msg.textContent = "Check your inbox. Tap the link in our email to confirm, or to add this search if you're already signed up.";
      $("name").value = ""; $("email").value = "";
      $("form").querySelectorAll(".fields, .often").forEach((el) => (el.hidden = true));
      // Pass it on / I landed / Wear a smile only shows once someone has signed up (Donta: the page was too busy).
      try { localStorage.setItem("atnav-joined", "1"); } catch {}
      showTogether(true);
    } catch (err) {
      msg.textContent = err.message && err.message !== "offline" && !/fetch|network|JSON/i.test(err.message) ? err.message
        : location.hostname.endsWith("atnav.org") ? "Something went wrong. Please try again in a minute." : "Sign-up opens when the site goes live. This is a preview.";
    } finally {
      if (button) button.disabled = false;
    }
  }

  $("find").addEventListener("submit", (e) => { e.preventDefault(); run($("q").value, true); });
  // Typing searches by itself once you pause; emptying the box (or the X) clears every result at once.
  // While you type, the old results fade so it's clear they belong to the last search.
  $("q").addEventListener("input", () => {
    const q = $("q").value.trim();
    $("clear").hidden = !$("q").value;
    clearTimeout(pending);
    if (!q) { reset(); return; }
    if (q !== current && !$("results").hidden) $("results").classList.add("stale");
    if (q.length >= 3) pending = setTimeout(() => run(q), 450);
  });
  $("clear").addEventListener("click", () => {
    $("q").value = "";
    $("clear").hidden = true;
    reset();
    // Stop any slide down to the results (phones) and bring the empty box back into view.
    scrollTo({ top: scrollY, behavior: "instant" }); // cancels a slide that is still running
    $("find").scrollIntoView({ block: "center", behavior: "instant" });
    $("q").focus({ preventScroll: true });
  });
  // A blank box means blank: the moving example text hides while you're in the box (after X too),
  // and comes back once you leave it empty.
  const hint = $("q").placeholder;
  $("q").addEventListener("focus", () => { $("q").placeholder = ""; });
  $("q").addEventListener("blur", () => { if (!$("q").value) $("q").placeholder = hint; });
  $("q").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("q").value) { e.preventDefault(); $("clear").click(); }
  });
  document.querySelector(".try").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) { $("q").value = b.textContent; $("clear").hidden = false; run(b.textContent, true); }
  });
  $("list").addEventListener("click", (e) => {
    const b = e.target.closest("button.ex");
    if (b) { $("q").value = b.textContent; $("clear").hidden = false; run(b.textContent, true); }
  });
  $("more").addEventListener("click", () => { shown += PAGE; render(); });
  $("floor").addEventListener("input", slide);
  $("refine").addEventListener("input", slide);
  $("refine").addEventListener("change", slide);

  // Header line: how many roles we watch, people hired so far, and a share button.
  async function stats() {
    let st;
    try {
      const r = await fetch("/api/stats");
      if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) throw new Error("no worker");
      st = await r.json();
    } catch {
      const roles = await fetch("roles.json").then((r) => r.json());
      st = { roles: roles.length, companies: new Set(roles.map((r) => r.company)).size, hires: 0 };
    }
    $("sRoles").textContent = `${st.roles.toLocaleString()} open roles at ${st.companies} startups`;
    landedLine(st);
    $("stats").hidden = false;
  }
  // "Pass the smile": private first. Phones open their own share sheet (a text, a DM, an email);
  // computers get a small menu to copy a message, email a friend or copy the link. No feed post button:
  // anyone who wants to post can paste the link themselves.
  const SITE = "https://atnav.org";
  const NOTE = "Thought of you 🙂 This is a free job search that's actually easy to use:";
  const menu = $("shareMenu");
  const closeMenu = () => { menu.hidden = true; $("share").setAttribute("aria-expanded", "false"); };
  const said = (text) => { $("share").textContent = text; setTimeout(() => ($("share").textContent = "Pass the smile"), 2200); };
  $("share").addEventListener("click", async (e) => {
    e.stopPropagation();
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      try { await navigator.share({ title: "Atnav", text: NOTE, url: SITE }); } catch {}
      return;
    }
    menu.hidden = !menu.hidden;
    $("share").setAttribute("aria-expanded", String(!menu.hidden));
    if (!menu.hidden) menu.querySelector("button, a").focus();
  });
  menu.querySelector("[data-share=email]").href = `mailto:?subject=${encodeURIComponent("Thought of you")}&body=${encodeURIComponent(`${NOTE} ${SITE}`)}`;
  menu.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-share]");
    if (!b) return;
    const kind = b.dataset.share;
    if (kind !== "email") {
      e.preventDefault();
      try { await navigator.clipboard.writeText(kind === "message" ? `${NOTE} ${SITE}` : SITE); said(kind === "message" ? "Message copied. Paste it to a friend." : "Link copied"); } catch { said("Copy didn't work. The link is atnav.org"); }
    }
    closeMenu();
    $("share").focus();
  });
  document.addEventListener("click", (e) => { if (!menu.hidden && !e.target.closest(".share-wrap")) closeMenu(); });
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); $("share").focus(); } });

  // "Pass it on": a role that isn't for you goes to people searching for that kind of work.
  $("list").addEventListener("click", async (e) => {
    const b = e.target.closest("button.pass");
    if (!b || b.disabled) return;
    b.disabled = true;
    b.textContent = "Passing it on…";
    try {
      const r = await fetch("/api/pass", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: b.dataset.id }) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.error || "offline");
      passedHere.add(b.dataset.id);
      b.textContent = "Passed on. People looking for this kind of work will see it.";
    } catch (err) {
      b.disabled = false;
      b.textContent = err.message && err.message !== "offline" && !/fetch|network|JSON/i.test(err.message) ? err.message : "That didn't go through. Tap to try again.";
    }
  });

  // The quiet count of people who landed this month. It stays hidden until five have, and the
  // number is never made up. First names show only after a quick check on our side.
  const SHOW_FROM = 5;
  let landedNow = null;
  function landedLine(st) {
    landedNow = st;
    const n = st.landed || 0;
    const line = $("landedLine");
    if (n < SHOW_FROM) { line.hidden = true; return; }
    const names = (st.names || []).slice(0, 6);
    const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    line.textContent = `${n.toLocaleString()} people landed a role this month${names.length ? `, including ${list}` : ""}.`;
    line.hidden = false;
  }
  // Confetti pops out of the congratulations box: when it opens, and again on "Count me in".
  // It lives inside the dialog so it shows above the dimmed page. Skipped when motion is turned off.
  function confetti(burst = 48) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = $("landedDialog");
    const layer = document.createElement("div");
    layer.className = "confetti";
    layer.setAttribute("aria-hidden", "true");
    const colors = ["#007f55", "#ffc94d", "#ff5c93", "#3aa8ff", "#ffffff", "#ff7a1a"];
    for (let i = 0; i < burst; i++) {
      const p = document.createElement("i");
      const angle = (Math.random() * 2 - 1) * Math.PI * 0.55 - Math.PI / 2; // mostly upward
      const speed = 220 + Math.random() * 260;
      p.style.setProperty("--x", `${Math.cos(angle) * speed}px`);
      p.style.setProperty("--y", `${Math.sin(angle) * speed}px`);
      p.style.setProperty("--r", `${Math.round(Math.random() * 720 - 360)}deg`);
      p.style.setProperty("--d", `${1.1 + Math.random() * 0.8}s`);
      p.style.background = colors[i % colors.length];
      if (i % 3 === 0) p.style.borderRadius = "50%";
      layer.appendChild(p);
    }
    box.appendChild(layer);
    setTimeout(() => layer.remove(), 2200);
  }
  $("landedBtn").addEventListener("click", () => {
    $("landedMsg").textContent = "";
    $("landedGo").hidden = false;
    $("landedCancel").textContent = "Not yet";
    $("landedDialog").showModal();
    confetti();
  });
  $("landedCancel").addEventListener("click", () => $("landedDialog").close());
  $("landedForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if ($("landedGo").hidden) { $("landedDialog").close(); return; }
    $("landedGo").disabled = true;
    $("landedMsg").textContent = "Adding you…";
    try {
      const r = await fetch("/api/landed", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: $("landedName").value.trim(), show: $("landedShow").checked, website: $("landedSite").value }) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.error || "offline");
      $("landedMsg").textContent = out.again ? "You're already in this month's count. Congratulations again!" : "You're in this month's count. Go celebrate, and pass the smile to someone still looking.";
      if (!out.again && landedNow) landedLine({ ...landedNow, landed: (landedNow.landed || 0) + 1 });
      confetti(70);
      $("landedGo").hidden = true;
      $("landedCancel").textContent = "Close";
      $("landedName").value = "";
      $("landedShow").checked = false;
    } catch (err) {
      $("landedMsg").textContent = err.message && err.message !== "offline" && !/fetch|network|JSON/i.test(err.message) ? err.message
        : location.hostname.endsWith("atnav.org") ? "That didn't go through. Please try again in a minute." : "This opens when the site goes live. This is a preview.";
    } finally {
      $("landedGo").disabled = false;
    }
  });
  if (new Date().getMonth() !== 11) $("hat")?.remove(); // Dotty wears the Santa hat in December only
  stats().catch(() => {});
  $("form").addEventListener("submit", signup);
  // The header's moving board: real open roles drifting past, newest marked with a yellow dot.
  async function ticker() {
    let list;
    try {
      const r = await fetch("/api/ticker");
      if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) throw new Error("no worker");
      list = await r.json();
    } catch {
      const roles = await fetch("roles.json").then((r) => r.json());
      list = roles.slice().sort((a, b) => b.first_seen.localeCompare(a.first_seen)).slice(0, 60)
        .map(({ title, company, geo, url, first_seen }) => ({ title, company, geo, url, first_seen }));
    }
    if (list.length < 6) return;
    const dayOf = (r) => (r.first_seen || "").slice(0, 10);
    let newest = list.reduce((m, r) => (dayOf(r) > m ? dayOf(r) : m), "");
    if (list.every((r) => dayOf(r) === newest)) newest = null; // only mark when some are newer
    const where = (g) => (g === "San Francisco" ? "SF Bay Area" : g === "New York" ? "New York" : g === "Los Angeles" ? "LA" : g);
    list = list.filter((r) => String(r.url).startsWith("https://"));
    const item = (r, copy) => `<a href="${esc(r.url)}" target="_blank" rel="noopener"${copy ? ' tabindex="-1" aria-hidden="true"' : ' tabindex="-1"'}>${dayOf(r) === newest ? '<i class="new"></i>' : ""}<b>${esc(r.title)}</b> at ${esc(r.company)}, ${esc(where(r.geo))}</a>`;
    const half = Math.ceil(list.length / 2);
    $("ticker").querySelectorAll(".track").forEach((t, i) => {
      const part = i ? list.slice(half) : list.slice(0, half);
      t.innerHTML = part.map((r) => item(r, false)).join("") + part.map((r) => item(r, true)).join(""); // twice, so the loop is seamless
    });
    $("ticker").hidden = false;
    // A slow, steady drift whatever the row length: about 30 and 20 pixels a second.
    $("ticker").querySelectorAll(".track").forEach((t, i) => {
      t.style.setProperty("--t", `${Math.round(t.scrollWidth / 2 / (i ? 20 : 30))}s`);
    });
  }

  // The empty search box cycles through things people actually type.
  function typing() {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = $("q");
    const lines = ["Remote sales manager, or hybrid in San Francisco", "Entry level SDR, remote", "Staff backend engineer in NYC, $200k+",
      "Product designer, remote", "Customer success, post-sale, remote", "Head of marketing in New York"];
    let n = 0, i = 0, del = false;
    const tick = () => {
      if (box.value || document.activeElement === box) { setTimeout(tick, 800); return; }
      const line = lines[n % lines.length];
      i += del ? -1 : 1;
      box.placeholder = line.slice(0, i) || " ";
      let wait = del ? 18 : 42;
      if (!del && i >= line.length) { del = true; wait = 2200; }
      else if (del && i <= 0) { del = false; n++; wait = 350; }
      setTimeout(tick, wait);
    };
    setTimeout(tick, 2500);
  }

  ticker().catch(() => {});
  setInterval(() => ticker().catch(() => {}), 60 * 60 * 1000); // the boards are re-read about hourly
  typing();
  const start = new URLSearchParams(location.search).get("q");
  if (start) { $("q").value = start; $("clear").hidden = false; run(start); }
}
