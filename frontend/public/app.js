// Mandate dashboard: progressive enhancement only. Without this script every
// figure, stamp and link is already in the server-rendered page.
(() => {
  "use strict";
  const doc = document.documentElement;
  doc.classList.add("js");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ── stamps land as they scroll into view: 260 ms land + 90 ms settle, staggered
  const land = (el, delay) => {
    if (reduced) { el.classList.add("is-landed"); return; }
    setTimeout(() => {
      el.classList.remove("is-landing");
      void el.offsetWidth; // restart the animation on replay
      el.classList.add("is-landing", "is-landed");
      const host = el.closest(".slip, .row, .gov__item, .cheque");
      if (host) {
        setTimeout(() => {
          host.classList.remove("thud");
          void host.offsetWidth;
          host.classList.add("thud");
        }, 200);
      }
    }, delay);
  };

  const watch = (root) => {
    const stamps = [...root.querySelectorAll("[data-stamp]:not(.is-landed)")];
    if (!("IntersectionObserver" in window)) { stamps.forEach((s) => s.classList.add("is-landed")); return; }
    const io = new IntersectionObserver((entries) => {
      let i = 0;
      for (const e of entries) {
        if (e.isIntersecting) {
          io.unobserve(e.target);
          land(e.target, Math.min(i++, 3) * 260);
        } else if (e.boundingClientRect.bottom < 0) {
          // scrolled past before it was seen: show it without the animation
          io.unobserve(e.target);
          e.target.classList.add("is-landed");
        }
      }
    }, { threshold: 0.35 });
    stamps.forEach((s) => io.observe(s));
    // A jump (End key, scrollbar drag) can carry a stamp from below the viewport to above it
    // without any threshold crossing, so the observer never fires: show those directly.
    let queued = false;
    const sweep = () => {
      queued = false;
      for (const s of stamps) {
        if (!s.classList.contains("is-landed") && s.getBoundingClientRect().bottom < 0) {
          io.unobserve(s);
          s.classList.add("is-landed");
        }
      }
    };
    addEventListener("scroll", () => { if (!queued) { queued = true; requestAnimationFrame(sweep); } }, { passive: true });
  };

  // ── copy buttons
  document.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-copy]");
    if (btn) {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        btn.classList.add("is-copied");
        setTimeout(() => btn.classList.remove("is-copied"), 1400);
      } catch {
        btn.setAttribute("title", btn.dataset.copy);
      }
      return;
    }
    const replay = ev.target.closest("[data-replay]");
    if (replay) {
      const pair = replay.closest(".pair");
      const stamps = pair ? [...pair.querySelectorAll(".pair__grid [data-stamp]")] : [];
      stamps.forEach((s) => { s.classList.remove("is-landing", "is-landed"); });
      stamps.forEach((s, i) => land(s, 120 + i * 520));
    }
  });

  // ── countdown to the owner's earliest Apply
  const tick = () => {
    for (const el of document.querySelectorAll("[data-countdown]")) {
      const ms = Number(el.dataset.countdown) - Date.now();
      if (ms <= 0) { el.textContent = "(apply is open)"; continue; }
      const s = Math.floor(ms / 1000);
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
      el.textContent = `(in ${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(r).padStart(2, "0")})`;
    }
  };
  tick();
  setInterval(tick, 1000);

  // ── live networks refresh the cheque and the source line every 30 s
  if (document.body.dataset.live === "1") {
    const net = document.body.dataset.net;
    setInterval(async () => {
      if (document.hidden) return;
      try {
        const res = await fetch(`/?net=${encodeURIComponent(net)}`, { headers: { accept: "text/html" } });
        if (!res.ok) return;
        const next = new DOMParser().parseFromString(await res.text(), "text/html");
        for (const id of ["cheque", "source"]) {
          const cur = document.getElementById(id), fresh = next.getElementById(id);
          if (cur && fresh) {
            fresh.querySelectorAll("[data-stamp]").forEach((s) => s.classList.add("is-landed"));
            cur.replaceWith(fresh);
          }
        }
        tick();
      } catch { /* offline: keep the last read */ }
    }, 30000);
  }

  watch(document);
})();
