// Injected into the linked tab. Shows a small status badge on the page and,
// in teach mode, records what you do (clicks, typing, form submits, keys) and
// sends each step to the extension.
(() => {
  // Already running and still connected to the extension: nothing to do.
  if (window.__inHandlerAlive?.()) return;
  // A copy left over from before an extension reload: tell it to shut down.
  document.dispatchEvent(new CustomEvent("in-handler-takeover"));
  window.__inHandlerAlive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  let mode = "stopped";
  let host = null, badge = null;
  document.addEventListener("in-handler-takeover", () => { mode = "stopped"; render(); }, { once: true });

  // --- badge -------------------------------------------------------------------
  const COLORS = { running: "#2563eb", teaching: "#9333ea", paused: "#d97706" };
  const TEXT = { running: "In-Handler: running", teaching: "In-Handler: teaching (recording)", paused: "In-Handler: paused" };

  function render() {
    if (mode === "stopped") { host?.remove(); host = null; return; }
    if (!host) {
      host = document.createElement("in-handler-badge");
      const root = host.attachShadow({ mode: "closed" });
      badge = document.createElement("div");
      badge.style.cssText = "position:fixed;z-index:2147483647;top:10px;right:10px;padding:6px 10px;border-radius:999px;"
        + "font:600 12px/1.2 system-ui,sans-serif;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;"
        + "display:flex;gap:6px;align-items:center";
      root.appendChild(badge);
      document.documentElement.appendChild(host);
    }
    badge.style.background = COLORS[mode] || "#6b7280";
    badge.textContent = (mode === "teaching" ? "● " : "") + (TEXT[mode] || mode);
    if (mode !== "running") hidePointer();
  }

  // --- visible pointer: shows where the extension is about to click ----------------------
  // Only a drawing over the page (pointer-events: none). The clicks themselves are
  // sent by the extension at the same coordinates.
  let pHost = null, pointer = null, ripple = null, hideTimer = 0;

  function ensurePointer() {
    if (pHost?.isConnected) return;
    pHost = document.createElement("in-handler-pointer");
    const root = pHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .p { position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none; width: 26px; height: 26px;
           transform: translate(-100px, -100px); transition: opacity .3s; opacity: 0;
           filter: drop-shadow(0 1px 2px rgba(0,0,0,.45)); }
      .r { position: fixed; left: 0; top: 0; z-index: 2147483646; pointer-events: none; width: 34px; height: 34px;
           margin: -17px 0 0 -17px; border-radius: 50%; border: 3px solid #2563eb; opacity: 0; }
      .r.go { animation: ripple .55s ease-out; }
      @keyframes ripple { from { transform: var(--at) scale(.3); opacity: .9; } to { transform: var(--at) scale(1.6); opacity: 0; } }`;
    pointer = document.createElement("div");
    pointer.className = "p";
    // Arrow cursor, tip at the top-left corner (0,0) of the box.
    pointer.innerHTML = `<svg viewBox="0 0 26 26" width="26" height="26"><path d="M2 1.5 L2 21 L7.2 16.3 L10.6 24 L14.2 22.5 L10.9 14.9 L17.8 14.6 Z"
      fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
    ripple = document.createElement("div");
    ripple.className = "r";
    root.append(style, ripple, pointer);
    document.documentElement.appendChild(pHost);
  }

  // The drawn pointer travels along a random curve each time: a gentle arc or an
  // S-shape, random bend and speed, sometimes a small overshoot that settles.
  // Visual only: the page receives a single click at the target, nothing else.
  let pos = null, anim = 0, arrived = Promise.resolve();
  const rnd = (a, b) => a + Math.random() * (b - a);
  const place = (x, y) => { pointer.style.transform = `translate(${x}px, ${y}px)`; };

  // path: pre-computed params from input.js so visual matches the DevTools mouse exactly.
  //       When null/undefined (e.g. approval preview), all params are generated randomly.
  function travel(x, y, path) {
    cancelAnimationFrame(anim);
    const from = path?.from || pos || { x: x + rnd(-260, 260), y: y + rnd(120, 300) }; // first move comes in from nearby
    const dx = x - from.x, dy = y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = path?.nx ?? (-dy / dist), ny = path?.ny ?? (dx / dist);    // perpendicular to the line
    let c1, c2, overshoot, end, dur, warp, shake, settleDur;
    if (path) {
      ({ c1, c2, overshoot, end, dur, shake } = path);
      warp = speedProfile(path.power, path.bumps);
      settleDur = path.settleDur;
    } else {
      const bend1 = dist * rnd(0.08, 0.45) * (Math.random() < 0.5 ? -1 : 1);
      const bend2 = Math.random() < 0.35 ? -bend1 * rnd(0.4, 1) : bend1 * rnd(0.2, 0.9); // sometimes an S
      const t1 = rnd(0.15, 0.4), t2 = rnd(0.55, 0.85);
      c1 = { x: from.x + dx * t1 + nx * bend1, y: from.y + dy * t1 + ny * bend1 };
      c2 = { x: from.x + dx * t2 + nx * bend2, y: from.y + dy * t2 + ny * bend2 };
      overshoot = dist > 80 && Math.random() < 0.55 ? rnd(4, 11) : 0;
      end = overshoot ? { x: x + (dx / dist) * overshoot, y: y + (dy / dist) * overshoot } : { x, y };
      dur = Math.min(1150, 360 + dist * rnd(0.5, 0.85));
      warp = speedProfile();                                               // random surges and slow-downs
      shake = {
        amp: rnd(0.6, 2.2), along: rnd(0.2, 0.6),
        f1: rnd(4, 9), f2: rnd(10, 17), p1: rnd(0, 6.28), p2: rnd(0, 6.28),
      };
      settleDur = rnd(90, 170);
    }
    // Shake: a small wobble across and along the path, zero at both ends.
    const wobble = (t) => {
      const env = Math.sin(Math.PI * t);
      return shake.amp * env * (0.65 * Math.sin(6.283 * shake.f1 * t + shake.p1) + 0.35 * Math.sin(6.283 * shake.f2 * t + shake.p2));
    };
    const bez = (a, b, c, d, t) => { const u = 1 - t; return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d; };
    const tx = path?.ptx ?? (dx / dist), ty = path?.pty ?? (dy / dist);
    const start = performance.now();
    arrived = new Promise((done) => {
      const finish = () => tremor(x, y, path, () => { pos = { x, y }; done(); });
      const step = (now) => {
        const t = Math.min(1, (now - start) / dur), e = warp(t), w = wobble(t);
        place(bez(from.x, c1.x, c2.x, end.x, e) + nx * w + tx * w * shake.along,
              bez(from.y, c1.y, c2.y, end.y, e) + ny * w + ty * w * shake.along);
        if (t < 1) { anim = requestAnimationFrame(step); return; }
        if (!overshoot) { finish(); return; }
        const s0 = performance.now();                                      // settle back onto the target
        const settle = (n) => {
          const k = Math.min(1, (n - s0) / settleDur), q = 1 - (1 - k) * (1 - k);
          place(end.x + (x - end.x) * q, end.y + (y - end.y) * q);
          if (k < 1) anim = requestAnimationFrame(settle); else finish();
        };
        anim = requestAnimationFrame(settle);
      };
      anim = requestAnimationFrame(step);
    });
  }

  // Progress over time with a random speed profile: the usual start slow / end
  // slow, plus 2-4 random bumps where it speeds up or holds back.
  // Accepts pre-computed power+bumps from input.js so both sides use the same warp.
  function speedProfile(power, bumps) {
    const n = 120;
    if (power === undefined) {
      power = rnd(1.2, 2.2);
      bumps = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, () => ({ c: rnd(0.12, 0.88), w: rnd(0.04, 0.16), a: rnd(-0.6, 1.1) }));
    }
    const speed = (t) => Math.max(0.04, Math.pow(Math.sin(Math.PI * t), power)
      * (1 + bumps.reduce((s, b) => s + b.a * Math.exp(-(((t - b.c) / b.w) ** 2)), 0)));
    const cum = [0];
    for (let i = 1; i <= n; i++) cum.push(cum[i - 1] + speed((i - 0.5) / n));
    const total = cum[n];
    return (t) => {
      const f = Math.min(n - 1e-9, Math.max(0, t * n)), i = Math.floor(f);
      return (cum[i] + (cum[i + 1] - cum[i]) * (f - i)) / total;
    };
  }

  // A short tiny tremor on the spot, then rest exactly on the target.
  // params: pre-computed values from input.js (tremorDur/tremorAmp/tremorK1/tremorK2); null = generate random.
  function tremor(x, y, params, then) {
    const s0 = performance.now();
    const sd = params?.tremorDur ?? rnd(110, 260);
    const a  = params?.tremorAmp ?? rnd(0.4, 1.1);
    const k1 = params?.tremorK1  ?? rnd(0, 6.28);
    const k2 = params?.tremorK2  ?? rnd(0, 6.28);
    const shiver = (n) => {
      const k = sd > 0 ? (n - s0) / sd : 1; // 0 = no tremor
      if (k >= 1) { place(x, y); then(); return; }
      const fade = 1 - k;
      place(x + a * fade * Math.sin(n / 23 + k1), y + a * fade * Math.sin(n / 29 + k2));
      anim = requestAnimationFrame(shiver);
    };
    anim = requestAnimationFrame(shiver);
  }

  async function showPointer(x, y, click, path) {
    ensurePointer();
    clearTimeout(hideTimer);
    pointer.style.opacity = "1";
    if (!pos || pos.x !== x || pos.y !== y) travel(x, y, path);
    if (click) {
      await arrived; // ripple when the drawn pointer is on the spot
      ripple.style.setProperty("--at", `translate(${x}px, ${y}px)`);
      ripple.classList.remove("go");
      void ripple.offsetWidth; // restart the animation
      ripple.classList.add("go");
    }
    hideTimer = setTimeout(hidePointer, 8000); // fade out when idle
  }

  function hidePointer() {
    if (pointer) pointer.style.opacity = "0";
  }

  // --- recording -------------------------------------------------------------------
  const cssEsc = (s) => (window.CSS?.escape ? CSS.escape(s) : s.replace(/[^\w-]/g, "\\$&"));

  function selector(el) {
    if (!(el instanceof Element)) return "";
    if (el.id && document.querySelectorAll(`#${cssEsc(el.id)}`).length === 1) return `#${cssEsc(el.id)}`;
    for (const a of ["data-testid", "data-test", "data-qa", "name", "aria-label"]) {
      const v = el.getAttribute(a);
      if (v) {
        const s = `${el.tagName.toLowerCase()}[${a}="${v.replace(/"/g, '\\"')}"]`;
        try { if (document.querySelectorAll(s).length === 1) return s; } catch { /* bad selector */ }
      }
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 6) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift(`#${cssEsc(cur.id)}`); break; }
      const sibs = cur.parentElement ? [...cur.parentElement.children].filter((c) => c.tagName === cur.tagName) : [];
      if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  const text = (el) => (el?.innerText || el?.value || el?.getAttribute?.("aria-label") || el?.title || "").trim().replace(/\s+/g, " ").slice(0, 80);
  const isOurs = (el) => host && (el === host || host.contains(el));

  function describe(el) {
    const target = el.closest("a,button,input,select,textarea,label,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]") || el;
    return {
      selector: selector(target),
      tag: target.tagName.toLowerCase(),
      text: text(target),
      href: target.href || undefined,
    };
  }

  function send(step) {
    if (mode !== "teaching") return;
    try {
      chrome.runtime.sendMessage({ cmd: "step", step: { ...step, page: location.href } }).catch(() => {});
    } catch {
      mode = "stopped"; render(); // extension was reloaded: this copy is dead
    }
  }

  document.addEventListener("click", (e) => {
    if (mode !== "teaching" || isOurs(e.target)) return;
    send({ type: "click", ...describe(e.target) });
  }, true);

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (mode !== "teaching" || !(el instanceof Element)) return;
    const secret = el.type === "password" || /pass|secret|token|card|cvv/i.test(el.name || el.id || "");
    let value = el.type === "checkbox" || el.type === "radio" ? el.checked : el.value;
    if (el.tagName === "SELECT") value = el.options[el.selectedIndex]?.text ?? el.value;
    send({ type: "input", selector: selector(el), tag: el.tagName.toLowerCase(), field: el.name || el.placeholder || el.getAttribute("aria-label") || "", value: secret ? "••••" : value });
  }, true);

  document.addEventListener("submit", (e) => {
    if (mode !== "teaching") return;
    send({ type: "submit", selector: selector(e.target) });
  }, true);

  document.addEventListener("keydown", (e) => {
    if (mode !== "teaching") return;
    if (["Enter", "Escape", "Tab"].includes(e.key) || ((e.ctrlKey || e.metaKey) && e.key.length === 1)) {
      send({ type: "key", key: `${e.ctrlKey ? "Ctrl+" : ""}${e.metaKey ? "Meta+" : ""}${e.shiftKey ? "Shift+" : ""}${e.key}`, selector: selector(e.target) });
    }
  }, true);

  // --- talk to the extension ----------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "mode") { mode = msg.mode; render(); }
    if (msg?.type === "pointer" && mode === "running") showPointer(msg.x, msg.y, !!msg.click, msg.path);
  });
  chrome.runtime.sendMessage({ cmd: "hello" }).then((r) => { if (r?.mode) { mode = r.mode; render(); } }).catch(() => {});
})();
