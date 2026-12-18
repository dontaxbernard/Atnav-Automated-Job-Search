// Admin board (behind the worker's ADMIN_PASSWORD): every open role, with filters.
import { payMax } from "../match.js";

{
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const LEVEL_NAMES = { entry: "Entry", mid: "Mid", senior: "Senior", staff: "Staff / principal", manager: "Manager", director: "Director / head", exec: "VP and up" };
  const PAGE = 40;
  let cfg, roles = [], shown = PAGE;
  const sel = { fns: new Set(), lvls: new Set(), locs: new Set() };

  const saved = (() => { try { return JSON.parse(localStorage.getItem("alumni-filters") || "null"); } catch { return null; } })();
  const remember = () => { try { localStorage.setItem("alumni-filters", JSON.stringify(prefs())); } catch {} };

  async function load(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    return r.json();
  }

  async function visitors() {
    try {
      const v = await load("/api/visitors");
      const day = new Date().toISOString().slice(0, 10);
      const now = v.days.find((d) => d.day === day);
      $("nVisit").textContent = now ? now.visitors : 0;
      const toured = v.days.reduce((n, d) => n + (d.toured || 0), 0), skipped = v.days.reduce((n, d) => n + (d.skipped || 0), 0);
      $("nVisit").parentElement.title = `${v.total} visitors in all. Last 30 days: ${toured} took the tour, ${skipped} skipped it.`;
    } catch { $("nVisit").parentElement.hidden = true; }
  }

  // First names from "I landed": approve one to show it on the page, or hide it.
  async function landers() {
    let list;
    try { list = await load("/api/landers"); } catch { return; }
    $("landers").hidden = !list.length;
    $("landersList").innerHTML = list.map((x) => `<li style="display:flex;gap:10px;align-items:center;padding:6px 0;border-top:1px solid #e4e4e4">
      <b style="min-width:120px">${esc(x.name)}</b><span style="font-size:13px;color:#555">${esc(x.at.slice(0, 10))}</span>
      ${x.approved ? '<span style="font-size:13px;color:#007f55">Shown</span>' : `<button type="button" data-act="approve" data-id="${x.id}">Approve</button>`}
      <button type="button" data-act="hide" data-id="${x.id}">Hide</button></li>`).join("");
  }
  $("landersList").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    b.disabled = true;
    await fetch(`/api/landers?${b.dataset.act}=${encodeURIComponent(b.dataset.id)}`, { method: "POST" }).catch(() => {});
    landers();
  });

  async function start() {
    visitors();
    landers();
    cfg = await load("../config.json");
    try { roles = await load("/api/roles"); } catch { roles = await load("../roles.json"); }
    const order = cfg.display_order;
    const fnCount = (f) => roles.filter((r) => r.function === f).length;
    $("fns").innerHTML = order.map((f) => `<button class="chip" type="button" data-v="${f}" aria-pressed="false">${esc(cfg.functions[f].label)} <small>${fnCount(f)}</small></button>`).join("");
    $("lvls").innerHTML = cfg.level_order.map((l) => `<button class="chip" type="button" data-v="${l}" aria-pressed="false">${LEVEL_NAMES[l] || l}</button>`).join("");
    $("locs").innerHTML = Object.keys(cfg.locations).map((l) => `<button class="chip" type="button" data-v="${l}" aria-pressed="false">${esc(l)}</button>`).join("");
    if (saved) {
      (saved.functions || []).forEach((v) => sel.fns.add(v));
      (saved.levels || []).forEach((v) => sel.lvls.add(v));
      (saved.locations || []).forEach((v) => sel.locs.add(v));
      $("pay").value = saved.salary_floor || "";
    }
    fillSegments(saved?.segments?.[0]);
    for (const [id, set] of [["fns", sel.fns], ["lvls", sel.lvls], ["locs", sel.locs]]) {
      $(id).addEventListener("click", (e) => {
        const b = e.target.closest(".chip");
        if (!b) return;
        set.has(b.dataset.v) ? set.delete(b.dataset.v) : set.add(b.dataset.v);
        if (id === "fns") fillSegments();
        shown = PAGE;
        render();
      });
    }
    for (const id of ["seg", "q", "pay"]) $(id).addEventListener("input", () => { shown = PAGE; render(); });
    $("reset").addEventListener("click", () => {
      sel.fns.clear(); sel.lvls.clear(); sel.locs.clear();
      $("q").value = ""; $("pay").value = ""; fillSegments(); render();
    });
    $("more").addEventListener("click", () => { shown += PAGE; render(); });
    $("form").addEventListener("submit", signup);
    const cos = new Set(roles.map((r) => r.company));
    $("nTotal").textContent = roles.length.toLocaleString();
    $("nRemote").textContent = roles.filter((r) => r.places.includes("Remote")).length.toLocaleString();
    $("nCos").textContent = cos.size;
    render();
  }

  function fillSegments(keep = $("seg").value) {
    const fns = sel.fns.size ? [...sel.fns] : cfg.display_order;
    const opts = fns.flatMap((f) => Object.entries(cfg.functions[f].segments).map(([k, s]) => [k, s.label, f]));
    $("seg").innerHTML = `<option value="">Any specialty</option>` +
      opts.map(([k, label, f]) => `<option value="${k}">${esc(label)}${sel.fns.size === 1 ? "" : ` (${esc(cfg.functions[f].label)})`}</option>`).join("");
    $("seg").value = opts.some(([k]) => k === keep) ? keep : "";
  }

  function prefs() {
    return {
      functions: [...sel.fns],
      segments: $("seg").value ? [$("seg").value] : [],
      levels: [...sel.lvls],
      locations: [...sel.locs],
      remote_only: sel.locs.size === 1 && sel.locs.has("Remote"),
      salary_floor: Number($("pay").value) || 0,
    };
  }

  function filtered() {
    const p = prefs();
    const q = $("q").value.trim().toLowerCase();
    const geoRank = Object.keys(cfg.locations);
    return roles
      .filter((r) =>
        (!p.functions.length || p.functions.includes(r.function)) &&
        (!p.segments.length || p.segments.includes(r.segment)) &&
        (!p.levels.length || p.levels.includes(r.level)) &&
        (!p.locations.length || r.places.some((x) => p.locations.includes(x))) &&
        (!p.salary_floor || (payMax(r.comp) ?? Infinity) >= p.salary_floor) &&
        (!q || `${r.title} ${r.company}`.toLowerCase().includes(q)))
      .sort((a, b) => geoRank.indexOf(a.places[0]) - geoRank.indexOf(b.places[0]) || b.first_seen.localeCompare(a.first_seen) || a.company.localeCompare(b.company));
  }

  function render() {
    for (const [id, set] of [["fns", sel.fns], ["lvls", sel.lvls], ["locs", sel.locs]])
      $(id).querySelectorAll(".chip").forEach((b) => b.setAttribute("aria-pressed", set.has(b.dataset.v)));
    const list = filtered();
    $("count").textContent = `${list.length.toLocaleString()} role${list.length === 1 ? "" : "s"} match`;
    $("list").innerHTML = list.length
      ? list.slice(0, shown).map((r) => {
          const seg = cfg.functions[r.function].segments[r.segment]?.label || "";
          const tags = r.places.map((p) => `<span class="tag ${p === "Remote" ? "" : p === "San Francisco" ? "sf" : "ny"}">${esc(p === "San Francisco" ? "SF" : p === "New York" ? "NY" : p)}</span>`).join(" ");
          const url = String(r.url).startsWith("https://") ? r.url : "#";
          return `<li><div><a class="t" href="${esc(url)}" target="_blank" rel="noopener">${esc(r.title)}</a>
            <div class="meta">${esc(r.company)} · ${esc(seg)} · ${esc(LEVEL_NAMES[r.level] || r.level)} · ${esc(r.comp || "pay not posted")}</div></div>
            <div>${tags}</div></li>`;
        }).join("")
      : `<li class="empty">Nothing matches these filters yet. Try another level or add Remote.</li>`;
    $("more").hidden = list.length <= shown;
    const p = prefs();
    const names = (arr, f) => (arr.length ? arr.map(f).join(", ") : "Any");
    $("prefs").innerHTML = `<b>You'll get:</b> ${esc(names(p.functions, (f) => cfg.functions[f].label))}` +
      (p.segments.length ? ` · ${esc(cfg.functions[Object.keys(cfg.functions).find((f) => cfg.functions[f].segments[p.segments[0]])].segments[p.segments[0]].label)}` : "") +
      `<br><b>Level:</b> ${esc(names(p.levels, (l) => LEVEL_NAMES[l]))} · <b>Where:</b> ${esc(names(p.locations, (l) => l))}` +
      (p.salary_floor ? ` · <b>Pay:</b> $${p.salary_floor.toLocaleString()}+` : "");
    remember();
  }

  async function signup(e) {
    e.preventDefault();
    const msg = $("msg");
    const p = prefs();
    if (!p.functions.length) { msg.textContent = "Pick at least one role type above first."; return; }
    if (!$("name").value.trim()) { msg.textContent = "Add your name."; $("name").focus(); return; }
    if (!$("email").checkValidity() || !$("email").value) { msg.textContent = "Check your email address."; $("email").focus(); return; }
    msg.textContent = "Sending…";
    try {
      const r = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: $("name").value.trim(), email: $("email").value.trim(), website: $("website").value, prefs: p }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.error || "Sign-up isn't open yet.");
      msg.textContent = "Check your inbox and tap the confirm link to start.";
      $("form").reset();
    } catch (err) {
      msg.textContent = err.message && !/fetch|network|JSON/i.test(err.message) ? err.message : "Sign-up isn't open on this preview yet. It works once the site is live.";
    }
  }

  start().catch((err) => { $("count").textContent = "Couldn't load roles. Refresh to try again."; console.error(err); });
}
