// Real input into the linked tab through Chrome's DevTools protocol
// (chrome.debugger): clicks at page coordinates, pasting text, keys, wheel
// scrolling. It reads nothing from the page. While attached, Chrome shows a
// bar saying the extension is debugging the browser.

const PROTOCOL = "1.3";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

// Rebuild the speed-warp function from serialisable params (mirrors speedProfile in content.js).
function mkWarp(power, bumps) {
  const n = 120;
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

// Compute all random parameters for one curved mouse move (mirrors travel() in content.js).
// The returned object is JSON-serialisable and is passed to content.js so the visual
// cursor follows the exact same path as the DevTools mouse.
function planPath(fromPos, x, y) {
  const from = fromPos ?? { x: x + rnd(-260, 260), y: y + rnd(120, 300) };
  const dx = x - from.x, dy = y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const nx = -dy / dist, ny = dx / dist;
  const bend1 = dist * rnd(0.08, 0.45) * (Math.random() < 0.5 ? -1 : 1);
  const bend2 = Math.random() < 0.35 ? -bend1 * rnd(0.4, 1) : bend1 * rnd(0.2, 0.9);
  const t1 = rnd(0.15, 0.4), t2 = rnd(0.55, 0.85);
  const c1 = { x: from.x + dx * t1 + nx * bend1, y: from.y + dy * t1 + ny * bend1 };
  const c2 = { x: from.x + dx * t2 + nx * bend2, y: from.y + dy * t2 + ny * bend2 };
  const overshoot = dist > 80 && Math.random() < 0.55 ? rnd(4, 11) : 0;
  const end = overshoot ? { x: x + (dx / dist) * overshoot, y: y + (dy / dist) * overshoot } : { x, y };
  const dur = Math.min(750, 220 + dist * rnd(0.35, 0.6));
  const power = rnd(1.2, 2.2);
  const bumps = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, () =>
    ({ c: rnd(0.12, 0.88), w: rnd(0.04, 0.16), a: rnd(-0.6, 1.1) }));
  const shake = {
    amp: rnd(0.6, 2.2), along: rnd(0.2, 0.6),
    f1: rnd(4, 9), f2: rnd(10, 17), p1: rnd(0, 6.28), p2: rnd(0, 6.28),
  };
  return {
    from, c1, c2, end, overshoot, dur, power, bumps, shake, nx, ny,
    ptx: dx / dist, pty: dy / dist,
    settleDur: overshoot ? rnd(60, 120) : 0,
    tremorDur: rnd(70, 160), tremorAmp: rnd(0.4, 1.1),
    tremorK1: rnd(0, 6.28), tremorK2: rnd(0, 6.28),
  };
}

export class Input {
  // onPointer(x, y, click, path): lets the page show where a click is about to happen.
  constructor(tabId, onPointer = null) {
    this.target = { tabId };
    this.attached = false;
    this.onPointer = onPointer;
    this.mousePos = null; // last known DevTools mouse position
    this.quick = false;   // true = short, direct mouse moves and no extra pauses
  }

  // The visible part of the tab as a PNG data URL.
  async screenshot() {
    await this.attach();
    let timer;
    try {
      const r = await Promise.race([
        this.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }),
        new Promise((_, no) => { timer = setTimeout(() => no(new Error("Screenshot timed out")), 5000); }),
      ]);
      return `data:image/png;base64,${r.data}`;
    } finally { clearTimeout(timer); }
  }

  plan(x, y) {
    const path = planPath(this.mousePos, x, y);
    if (this.quick) {
      path.dur = Math.min(260, path.dur * 0.4);
      path.overshoot = 0;
      path.end = { x, y };
      path.settleDur = 0;
      path.tremorDur = 0;
    }
    return path;
  }

  async showPointer(x, y, click, path) {
    if (!this.onPointer) return;
    try { await this.onPointer(x, y, click, path); } catch { /* the page may be navigating */ }
  }

  async attach() {
    if (this.attached) return;
    try {
      await chrome.debugger.attach(this.target, PROTOCOL);
    } catch (e) {
      if (!/already attached/i.test(e?.message || "")) throw new Error(`Cannot control the tab: ${e?.message || e}`);
    }
    this.attached = true;
  }

  async detach() {
    if (!this.attached) return;
    this.attached = false;
    await chrome.debugger.detach(this.target).catch(() => {});
  }

  send(method, params = {}) { return chrome.debugger.sendCommand(this.target, method, params); }

  // Shared path-follower: moves the DevTools mouse along a pre-planned curved path
  // (bezier + optional overshoot settle + tremor) and updates this.mousePos.
  async _movePath(path, tx, ty) {
    const warp = mkWarp(path.power, path.bumps);
    const bez = (a, b, c, d, t) => { const u = 1 - t; return u*u*u*a + 3*u*u*t*b + 3*u*t*t*c + t*t*t*d; };
    const wobble = (t) => {
      const env = Math.sin(Math.PI * t);
      return path.shake.amp * env * (0.65 * Math.sin(6.283 * path.shake.f1 * t + path.shake.p1)
                                   + 0.35 * Math.sin(6.283 * path.shake.f2 * t + path.shake.p2));
    };
    const STEP = 16;
    const tStart = Date.now();
    while (true) {
      const t = Math.min(1, (Date.now() - tStart) / path.dur);
      const e = warp(t), wv = wobble(t);
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved", button: "none",
        x: Math.round(bez(path.from.x, path.c1.x, path.c2.x, path.end.x, e) + path.nx * wv + path.ptx * wv * path.shake.along),
        y: Math.round(bez(path.from.y, path.c1.y, path.c2.y, path.end.y, e) + path.ny * wv + path.pty * wv * path.shake.along),
      });
      if (t >= 1) break;
      await pause(STEP);
    }
    if (path.overshoot) {
      const s0 = Date.now();
      while (true) {
        const k = Math.min(1, (Date.now() - s0) / path.settleDur);
        const q = 1 - (1 - k) * (1 - k);
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseMoved", button: "none",
          x: Math.round(path.end.x + (tx - path.end.x) * q),
          y: Math.round(path.end.y + (ty - path.end.y) * q),
        });
        if (k >= 1) break;
        await pause(STEP);
      }
    }
    const t0 = Date.now();
    while (path.tremorDur > 0) { // 0 = no tremor (quick mode); dividing by it would give NaN positions
      const now = Date.now();
      const k = (now - t0) / path.tremorDur;
      if (k >= 1) break;
      const fade = 1 - k;
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved", button: "none",
        x: Math.round(tx + path.tremorAmp * fade * Math.sin(now / 23 + path.tremorK1)),
        y: Math.round(ty + path.tremorAmp * fade * Math.sin(now / 29 + path.tremorK2)),
      });
      await pause(STEP);
    }
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tx, y: ty, button: "none" });
    this.mousePos = { x: tx, y: ty };
  }

  // With ~20 % probability, drift to a wrong spot nearby, hesitate, then correct.
  // No click there: the page is never read, so a stray click could hit Follow,
  // Report or "Send without a note".
  async maybeMistakeClick(nearX, nearY) {
    if (Math.random() > 0.20) return;
    const dist = rnd(55, 170);
    const angle = rnd(0, Math.PI * 2);
    const mx = Math.round(nearX + Math.cos(angle) * dist);
    const my = Math.round(nearY + Math.sin(angle) * dist);
    const mp = planPath(this.mousePos, mx, my);
    mp.overshoot = 0;
    mp.end = { x: mx, y: my };
    await this.showPointer(mx, my, false, mp);
    await this._movePath(mp, mx, my);
    await pause(Math.round(rnd(200, 450)));
  }

  // Move the mouse to (x, y) along a human-like curved path without clicking.
  async move(x, y) {
    await this.attach();
    const path = planPath(this.mousePos, x, y);
    await this.showPointer(x, y, false, path);
    await this._movePath(path, x, y);
  }

  async click(x, y, w, h) {
    await this.attach();
    const jx = w ? (w / 2) * 0.45 : 14;
    const jy = h ? (h / 2) * 0.40 : 6;
    const lx = Math.round(x + rnd(-jx, jx));
    const ly = Math.round(y + rnd(-jy, jy));
    if (!this.quick) await this.maybeMistakeClick(lx, ly);
    const path = this.plan(lx, ly);
    await this.showPointer(lx, ly, false, path);
    await this._movePath(path, lx, ly);
    await pause(this.quick ? 40 : Math.round(rnd(180, 380)));
    await this.showPointer(lx, ly, true);
    await pause(this.quick ? 20 : 80);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: lx, y: ly, button: "left", buttons: 1, clickCount: 1 });
    await pause(this.quick ? 40 : 70);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: lx, y: ly, button: "left", buttons: 0, clickCount: 1 });
    return { x: lx, y: ly };
  }

  // Inserts the whole text at the focused field in one go, like a paste
  // (no key-by-key typing).
  async paste(text) {
    await this.attach();
    await this.send("Input.insertText", { text });
  }

  async key(key) {
    await this.attach();
    const codes = { Escape: 27, Enter: 13, Tab: 9 };
    const base = { key, code: key, windowsVirtualKeyCode: codes[key] || 0 };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...base });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async wheel(x, y, deltaY) {
    await this.attach();
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
  }
}
