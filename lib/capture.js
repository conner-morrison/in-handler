// Screen capture of a whole page, one screenful at a time. No page content is
// read: only scroll positions and what is visible, as PNG screenshots.
//
// Each step scrolls by exactly one viewport height, so every shot shows an
// entirely new screen. Each shot is handed to sink(shot, dataUrl); in teach
// mode the sink sends it to the teach bridge.

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs inside the page. Finds what scrolls (the window, or a big inner
// container), moves it, and reports positions. Hides our status badge while capturing.
function scroller(action, y) {
  const badge = document.querySelector("in-handler-badge");
  if (badge) badge.style.display = action === "end" ? "" : "none";

  const pick = () => {
    const root = document.scrollingElement || document.documentElement;
    if (root.scrollHeight > root.clientHeight + 50) return root;
    let best = null;
    for (const el of document.querySelectorAll("body *")) {
      if (el.scrollHeight <= el.clientHeight + 50 || el.clientHeight < innerHeight * 0.5) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== "auto" && oy !== "scroll") continue;
      if (!best || el.scrollHeight > best.scrollHeight) best = el;
    }
    return best || root;
  };
  if (action === "start" || !window.__ihScroller?.isConnected) window.__ihScroller = pick();
  const el = window.__ihScroller;
  const isRoot = el === document.scrollingElement || el === document.documentElement;

  if (action === "to") el.scrollTo({ top: y, behavior: "instant" });
  if (action === "end") el.scrollTo({ top: 0, behavior: "instant" });
  return {
    top: Math.round(el.scrollTop),
    height: el.scrollHeight,
    view: isRoot ? innerHeight : el.clientHeight,
    width: innerWidth,
    dpr: devicePixelRatio,
    scroller: isRoot ? "window" : (el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "")),
  };
}

async function run(tabId, action, y = 0) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: scroller, args: [action, y] });
  return res?.result;
}

// One screenshot of what the tab shows now.
export async function shoot(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  return chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
}

export const scrollTab = (tabId, y) => run(tabId, "to", y);
export const measureTab = (tabId) => run(tabId, "measure");

// sink(shot, dataUrl) receives each screenshot.
// overlap: px each step goes back, so a sticky bar over the top of the page
// (LinkedIn: ~50 px) does not hide a strip between two shots.
export async function capturePage({ tabId, name, signal, sink, maxShots = 40, overlap = 60 }) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});

  let m = await run(tabId, "start");
  await pause(1200);

  // Warm-up: pages like LinkedIn load sections only when scrolled near them,
  // and the page grows as they arrive. Walk to the bottom until the height
  // stops changing, so the capture pass sees the finished page.
  let stable = 0, last = -1;
  for (let i = 0; i < 80 && stable < 2; i++) {
    if (signal?.aborted) throw new Error("Capture cancelled");
    m = await run(tabId, "to", m.top + m.view);
    await pause(700);
    m = await run(tabId, "measure");
    const atBottom = m.top + m.view >= m.height - 2;
    if (atBottom) {
      await pause(1200);
      m = await run(tabId, "measure");
      stable = m.height === last ? stable + 1 : 0;
      last = m.height;
    }
  }
  await run(tabId, "to", 0);
  await pause(1200);

  const shots = [];
  let y = 0, grewTries = 0;

  while (shots.length < maxShots) {
    if (signal?.aborted) throw new Error("Capture cancelled");
    m = await run(tabId, "to", y);
    await pause(1000);                      // let lazy content and images render
    m = await run(tabId, "measure");
    // Content that arrived late can shift the page: go back to the exact spot,
    // so no strip between two shots is skipped.
    if (m.top !== y && y <= m.height - m.view) {
      await run(tabId, "to", y);
      await pause(500);
      m = await run(tabId, "measure");
    }
    if (shots.some((s) => s.top === m.top)) break;  // could not move any further

    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    const shot = { n: shots.length + 1, top: m.top, view: m.view, pageHeight: m.height };
    shots.push(shot);
    await sink(shot, dataUrl);

    if (m.top + m.view >= m.height - 2) {
      // At the bottom. Pages that load more on scroll grow: give them a moment.
      await pause(1500);
      const again = await run(tabId, "measure");
      if (again.height <= m.height || ++grewTries > 3) break;
      m = again;
    }
    y = m.top + m.view - (shots.length ? overlap : 0);
    await pause(600);                        // Chrome allows ~2 captures per second
  }

  const end = await run(tabId, "end");
  const meta = {
    url: (await chrome.tabs.get(tabId)).url,
    name,
    capturedAt: new Date().toISOString(),
    viewport: { width: end.width, height: end.view, devicePixelRatio: end.dpr },
    scroller: end.scroller,
    pageHeight: m.height,
    shots,
  };
  return meta;
}
