// First-visit tour of the search box. It shows once per browser (localStorage); "Take the tour"
// under the search box replays it. Visitors can skip it from the first card or from any step.
{
  const KEY = "atnav-tour";
  const form = document.getElementById("find");
  const input = document.getElementById("q");
  if (!form || !input) throw new Error("no search box");

  const STEPS = [
    { title: "Start with the role", body: "Type the job you want in plain words, like account executive, product designer or SRE.", value: "account executive" },
    { title: "Add your level", body: "Entry, mid, senior, manager, director or VP. Leave it out to see every level.", value: "senior account executive" },
    { title: "Add where you want to work", body: "Remote anywhere in the US, anywhere in California, or anywhere in New York. Hybrid works too.", value: "senior account executive, remote or San Francisco" },
    { title: "Press Find roles", body: "Your matches show up right below. Once you see them, you can set the pay range you want.", value: "senior account executive, remote or San Francisco", find: true },
    { title: "Get them by email", body: "Add your name and email, and we send the 10 best new roles that fit your search, each with a short brief. Every morning, every Monday or once a month: you pick.", target: "signup", last: true },
  ];
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let step = -1, before = "", typing = 0, card, ring, shield;

  const remember = (tour) => {
    try { localStorage.setItem(KEY, tour || "seen"); } catch {}
    if (tour) fetch("/api/visit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tour }) }).catch(() => {});
  };

  // Shown once per browser (Donta, Dec 18: people sharing Wi-Fi each get it). The worker still
  // counts new visitors by a salted hash of the IP address.
  async function firstVisit() {
    fetch("/api/visit", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
    try { return !localStorage.getItem(KEY); } catch { return true; }
  }

  const el = (tag, cls, html) => Object.assign(document.createElement(tag), { className: cls, innerHTML: html || "" });

  const target = () => (STEPS[step]?.target && document.querySelector(`.${STEPS[step].target}`)) || form;

  function place() {
    const box = target().getBoundingClientRect();
    if (ring) Object.assign(ring.style, { top: `${box.top + scrollY - 8}px`, left: `${box.left + scrollX - 8}px`, width: `${box.width + 16}px`, height: `${box.height + 16}px` });
    const w = Math.min(380, innerWidth - 32);
    const left = Math.max(16, Math.min(box.left + scrollX, innerWidth - w - 16));
    Object.assign(card.style, { top: `${box.bottom + scrollY + 18}px`, left: `${left}px`, width: `${w}px` });
    card.style.setProperty("--arrow", `${Math.max(24, Math.min(w - 24, box.left + 40 - left))}px`);
  }

  function type(text) {
    clearInterval(typing);
    if (still || !text.startsWith(input.value) || input.value === text) { input.value = text; return; }
    typing = setInterval(() => {
      input.value = text.slice(0, input.value.length + 1);
      if (input.value === text) clearInterval(typing);
    }, 38);
  }

  function intro() {
    card = el("div", "tour-card intro");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Tour of the search");
    card.innerHTML = `<p class="tour-h">New here?</p><p>Take a 20-second tour of how to search.</p>
      <div class="tour-btns"><button type="button" class="tour-go">Show me around</button><button type="button" class="tour-skip">Skip tour</button></div>`;
    document.body.append(card);
    place();
    card.querySelector(".tour-go").addEventListener("click", start);
    card.querySelector(".tour-skip").addEventListener("click", () => end("skipped"));
    addEventListener("resize", place);
    document.addEventListener("keydown", keys); // Esc skips, Tab stays in the card
    card.querySelector(".tour-go").focus({ preventScroll: true });
  }

  function start() {
    before = input.value;
    shield = el("div", "tour-shield");
    ring = el("div", "tour-ring");
    document.body.append(shield, ring);
    card.classList.remove("intro");
    card.setAttribute("aria-modal", "true");
    document.addEventListener("keydown", keys);
    form.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    show(0);
  }

  function show(n) {
    step = n;
    const s = STEPS[n];
    card.innerHTML = `<p class="tour-n">Step ${n + 1} of ${STEPS.length}</p><p class="tour-h" tabindex="-1">${s.title}</p><p>${s.body}</p>
      <div class="tour-btns">${s.find ? '<button type="button" class="tour-go" data-a="find">Find roles</button>' : s.last ? '<button type="button" class="tour-go" data-a="done">Done</button>' : '<button type="button" class="tour-go" data-a="next">Next</button>'}
      ${n ? '<button type="button" class="tour-back" data-a="back">Back</button>' : ""}${s.last ? "" : '<button type="button" class="tour-skip" data-a="skip">Skip tour</button>'}</div>`;
    card.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => act(b.dataset.a)));
    if (s.value) type(s.value);
    if (s.target) target().scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    place();
    setTimeout(place, 350);
    card.querySelector(".tour-h").focus({ preventScroll: true });
  }

  function act(a) {
    if (a === "next") show(step + 1);
    else if (a === "back") show(step - 1);
    else if (a === "find") findThenOften();
    else end(a === "done" || step === STEPS.length - 1 ? "done" : "skipped");
  }

  // Run the example search, then point at the sign-up under the results.
  async function findThenOften() {
    clearInterval(typing);
    input.value = STEPS[step].value;
    card.hidden = true;
    form.requestSubmit();
    const signup = document.getElementById("signup");
    for (let i = 0; i < 40 && signup?.hidden !== false; i++) await new Promise((r) => setTimeout(r, 100));
    card.hidden = false;
    if (signup?.hidden === false) show(step + 1);
    else end("done");
  }

  function keys(e) {
    if (e.key === "Escape") end("skipped");
    if (e.key === "Tab") { // keep focus inside the card while the tour runs
      const f = [...card.querySelectorAll("button")];
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
      else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
    }
  }

  function end(how) {
    clearInterval(typing);
    if (how === "skipped" && step >= 0 && !STEPS.slice(0, step).some((s) => s.find)) input.value = before;
    [card, ring, shield].forEach((x) => x?.remove());
    document.removeEventListener("keydown", keys);
    removeEventListener("resize", place);
    remember(how);
    input.focus({ preventScroll: true });
  }

  firstVisit().then((first) => first && setTimeout(intro, 700));
  // "Take the tour" replays it from the top, straight into step 1.
  document.getElementById("tourLink")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (card?.isConnected) return;
    scrollTo({ top: 0, behavior: still ? "auto" : "smooth" });
    step = -1;
    intro();
    start();
  });
}
