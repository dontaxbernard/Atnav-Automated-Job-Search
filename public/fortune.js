// The smiley period: one tap winks, two taps blink, three stick its tongue out. Taps less than
// 350 ms apart count together; the face plays once they stop.
const dot = document.getElementById("dot");
if (dot) {
  let taps = 0, wait = 0, back = 0;
  const FACES = { 1: ["wink-1", 700], 2: ["blink-2", 700], 3: ["tongue-3", 1300] };
  dot.addEventListener("click", () => {
    taps = Math.min(taps + 1, 3);
    clearTimeout(wait);
    wait = setTimeout(() => {
      const [face, ms] = FACES[taps];
      taps = 0;
      clearTimeout(back);
      dot.classList.remove("wink-1", "blink-2", "tongue-3");
      void dot.offsetWidth; // restart the animation if the same face plays twice in a row
      dot.classList.add(face);
      back = setTimeout(() => dot.classList.remove(face), ms);
    }, taps === 3 ? 0 : 350);
  });
}

// The fortune cookie: tap "Read your fortune", the cookie wobbles, cracks in two and a paper slip
// slides out. "Open another" closes it and cracks a new one. One million fortunes come from one small
// file, fortune/fortunes.json: 100 openings x 100 nudges x 100 lucky lines. Fortune n (0 to 999,999)
// is open[n / 10000] + nudge[n / 100 % 100] + lucky[n % 100], so each number is its own fortune and
// nobody sees the same one twice in a visit.
const box = document.getElementById("cookie");
if (box) {
  const btn = document.getElementById("cookieBtn");
  const slip = document.getElementById("slip");
  const text = document.getElementById("slipText");
  const by = document.getElementById("slipBy");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let busy = false;
  let parts = null;
  const seen = new Set();

  const load = async () => {
    if (parts) return;
    try { parts = await (await fetch("fortune/fortunes.json")).json(); } catch { parts = null; }
  };
  const draw = () => {
    const P = parts, size = P ? P.open.length * P.nudge.length * P.lucky.length : 0;
    if (!size) return { text: "Good things are on their way to you." };
    let n;
    do n = Math.floor(Math.random() * size); while (seen.has(n) && seen.size < size);
    seen.add(n);
    const L = P.lucky.length, N = P.nudge.length;
    return {
      text: `${P.open[Math.floor(n / (L * N))]} ${P.nudge[Math.floor(n / L) % N]}`,
      by: `${P.lucky[n % L]}\nNo. ${(n + 1).toLocaleString("en-US")} of ${size.toLocaleString("en-US")}`,
    };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, still.matches ? 0 : ms));

  // The small "Read your fortune" link in the header scrolls to the cookie and cracks it.
  document.getElementById("fortuneLink")?.addEventListener("click", (e) => {
    e.preventDefault();
    box.scrollIntoView({ behavior: still.matches ? "auto" : "smooth", block: "center" });
    setTimeout(() => btn.click(), still.matches ? 0 : 500);
  });

  btn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    await load();
    if (box.classList.contains("open")) {
      box.classList.remove("open", "split");
      await wait(450);
    }
    const f = draw();
    text.textContent = f.text;
    by.textContent = f.by ? `${f.by}` : "";
    by.hidden = !f.by;
    box.classList.add("shake");
    await wait(700);
    box.classList.remove("shake");
    box.classList.add("split");
    await wait(260);
    box.classList.add("open");
    slip.removeAttribute("aria-hidden");
    btn.textContent = "Open another";
    btn.disabled = false;
    busy = false;
  });
}
