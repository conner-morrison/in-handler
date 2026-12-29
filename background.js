// In-Handler service worker: registration with the relay, channel watch,
// the run/teach/pause/resume/stop state machine, and the linked tab.
//
// All state lives in chrome.storage.local (top-level keys below) so the side
// panel and settings page can render it live, and so a restarted service
// worker picks up where it left off.

import { call, readEnrol, readEnrolled, readMessages } from "./lib/relay.js";
import { overall } from "./lib/status.js";
import { handleTask, checkMessages } from "./tasks.js";
import { etDate, makeDay, activeWindow, nextWindow, dueCheck, describe, fmt } from "./lib/schedule.js";
import { capturePage, shoot, scrollTab, measureTab } from "./lib/capture.js";
import { loadKnowledge } from "./lib/knowledge.js";
import { sendTelegram, testClaudeKey } from "./lib/notify.js";
import { analyze, thumbprint, changed } from "./lib/vision.js";
import { Input } from "./lib/input.js";
import { runAgent } from "./lib/agent.js";

const DEFAULTS = {
  server: "https://relay-production-7643.up.railway.app",
  workspace: "upwork",
  name: "",
  label: "",
  reg: { phase: "unregistered", ticket: null, fingerprint: null, workerId: null, message: "", at: 0 },
  channel: { phase: "unknown", names: [], message: "", at: 0 },
  conn: { ok: null, message: "", at: 0 },
  run: { mode: "stopped", prev: null, at: 0 },
  tabId: null,
  tabTitle: "",
  tabUrl: "",
  queue: [],
  seen: [],
  recording: null,
  lessons: [],
  lastRaw: {},
  batch: null,
  templates: [],
  runLimit: null,
  runOverride: false, // a limited test run started with "now": ignores the work windows until its limit is used up
  agent: { engine: "agent", approval: "every", withoutNote: false, fastMode: false }, // engine: agent | scripted ; approval: every | send | never ; withoutNote: send invitations with no message ; fastMode: faster Claude answers at a higher token price
  approval: null,     // the action waiting for the user's approval (agent mode)
  day: null,          // today's plan (lib/schedule.js): windows, limit, sent, message checks
  nextFetchAt: null,  // the next batch is fetched at this time (10-20 min after the queue empties)
  msgTop: "",         // who was at the top of the Messaging list at the last check
  msgCheck: null,     // last message check result
  runStep: null,
  visionUsage: { calls: 0, input: 0, output: 0 },
  telegram: { chatId: "", token: "", at: 0 },
  vision: { apiKey: "", model: "claude-opus-5-5", checked: null, at: 0 },
  bridge: { ok: false, busy: "", at: 0 },
  log: [],
};

const LOG_MAX = 300;
const SEEN_MAX = 1000;
const LONG_POLL = 20;          // seconds the server holds a request open
const PROBE_WAIT_MS = 8000;    // channel check while waiting for allocation

let S = null;
let ready = null;

// --- state -----------------------------------------------------------------
function load() {
  if (!ready) {
    ready = chrome.storage.local.get(null).then(async (stored) => {
      S = { ...structuredClone(DEFAULTS), ...stored };
      const missing = Object.fromEntries(Object.keys(DEFAULTS).filter((k) => !(k in stored)).map((k) => [k, S[k]]));
      if (Object.keys(missing).length) await chrome.storage.local.set(missing);
    });
  }
  return ready;
}

async function patch(obj) {
  Object.assign(S, obj);
  await chrome.storage.local.set(obj);
  updateBadge();
}

async function log(level, text) {
  const entry = { t: Date.now(), level, text };
  S.log = [...S.log, entry].slice(-LOG_MAX);
  await chrome.storage.local.set({ log: S.log });
  // Copy to the teach bridge (if connected) so Claude can follow the activity log.
  if (S.bridge?.ok) {
    fetch(`${BRIDGE}/log`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entry), signal: AbortSignal.timeout(30000),
    }).catch(() => {});
  }
}

// Telegram alert when Telegram is set up in Settings. Never throws: a failed
// alert is logged and the caller carries on.
async function alert(text) {
  if (!S.telegram?.chatId || !S.telegram?.token) return false;
  try {
    await sendTelegram(S.telegram, `In-Handler${S.name ? ` (${S.name})` : ""}: ${text}`);
    return true;
  } catch (e) {
    await log("warn", `Telegram alert failed: ${e.message}`);
    return false;
  }
}

async function raw(endpoint, data) {
  S.lastRaw = { ...S.lastRaw, [endpoint]: { at: Date.now(), data } };
  await chrome.storage.local.set({ lastRaw: S.lastRaw });
}

const cfg = () => ({ server: S.server, workspace: S.workspace });

function updateBadge() {
  if (!S) return;
  const o = overall(S);
  const colors = { idle: "#6b7280", wait: "#d97706", ok: "#16a34a", run: "#2563eb", teach: "#9333ea", warn: "#d97706", bad: "#dc2626" };
  chrome.action.setBadgeText({ text: o.badge || "" });
  chrome.action.setBadgeBackgroundColor({ color: colors[o.tone] || "#6b7280" });
  chrome.action.setTitle({ title: `In-Handler: ${o.text}` });
}

// --- sleeping that a state change can cut short ------------------------------
const wakers = new Set();
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); wakers.delete(done); signal?.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, ms);
    wakers.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}
function wake() { for (const w of [...wakers]) w(); }

// --- keep the worker alive while it has loops to run ---------------------------
let keepAlive = 0;
function setKeepAlive(on) {
  if (on && !keepAlive) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  if (!on && keepAlive) { clearInterval(keepAlive); keepAlive = 0; }
}

// --- loops ---------------------------------------------------------------------
const loops = { enrol: null, worker: null };

function stopLoops() {
  for (const k of Object.keys(loops)) { loops[k]?.abort(); loops[k] = null; }
  setKeepAlive(false);
}

function ensureLoops() {
  if (S.reg.phase === "pending" && !loops.enrol) {
    const ac = new AbortController();
    loops.enrol = ac;
    enrolLoop(ac.signal).finally(() => { if (loops.enrol === ac) loops.enrol = null; refreshKeepAlive(); ensureLoops(); });
  }
  if (S.reg.phase === "approved" && !loops.worker) {
    const ac = new AbortController();
    loops.worker = ac;
    workerLoop(ac.signal).finally(() => { if (loops.worker === ac) loops.worker = null; refreshKeepAlive(); });
  }
  refreshKeepAlive();
}
function refreshKeepAlive() { setKeepAlive(!!(loops.enrol || loops.worker)); }

// Step 1-3: send the name, then wait for a person to approve it.
async function register(name, label) {
  name = (name || "").trim();
  label = (label || "").trim();
  if (!name) throw new Error("Enter a name first");
  if (S.run.mode !== "stopped") await setMode("stopped", "registering again");
  stopLoops();
  await patch({
    name, label,
    reg: { ...DEFAULTS.reg, phase: "sending", at: Date.now() },
    channel: { ...DEFAULTS.channel },
    run: { ...DEFAULTS.run, at: Date.now() },
    queue: [], seen: [],
  });
  await log("info", `Sending registration for "${name}" to ${S.server}/${S.workspace}`);
  try {
    const d = await call(cfg(), "POST", "/enrol", { body: label ? { name, label } : { name } });
    await raw("enrol", d);
    const e = readEnrol(d);
    if (!e.ticket) throw new Error(`Server gave no ticket: ${JSON.stringify(d)}`);
    await patch({
      reg: { ...S.reg, phase: "pending", ticket: e.ticket, fingerprint: e.fingerprint, message: e.message || "Registration received. Waiting for approval.", at: Date.now() },
      conn: { ok: true, message: "", at: Date.now() },
    });
    await log("ok", `Registration sent.${e.fingerprint ? ` Fingerprint ${e.fingerprint}` : ""} Waiting for approval.`);
    ensureLoops();
  } catch (err) {
    await patch({ reg: { ...S.reg, phase: "error", message: err.message, at: Date.now() } });
    await log("error", `Registration failed: ${err.message}`);
  }
}

async function enrolLoop(signal) {
  while (!signal.aborted && S.reg.phase === "pending") {
    const started = Date.now();
    try {
      const d = await call(cfg(), "GET", `/enrol/${encodeURIComponent(S.reg.ticket)}?wait=${LONG_POLL}`,
        { signal, timeoutMs: (LONG_POLL + 15) * 1000 });
      if (signal.aborted) return;
      await raw("enrolled", d);
      if (S.conn.ok !== true) await patch({ conn: { ok: true, message: "", at: Date.now() } });
      const r = readEnrolled(d);
      if (r.phase === "approved") {
        await patch({
          name: r.name || S.name,
          reg: { ...S.reg, phase: "approved", workerId: r.workerId, message: r.message || "Approved by the server.", at: Date.now() },
          channel: { ...DEFAULTS.channel, phase: "waiting", message: "Checking for a channel…", at: Date.now() },
        });
        await log("ok", `Approved. Worker id received. Waiting for a channel.`);
        alert("✅ Registration approved. Waiting for a channel.");
        return;
      }
      if (r.phase === "declined") {
        await patch({ reg: { ...S.reg, phase: "declined", message: r.message || "The server declined this registration.", at: Date.now() } });
        await log("error", `Registration declined: ${r.message || r.status}`);
        alert(`❌ Registration declined: ${r.message || r.status}`);
        return;
      }
      if (r.message && r.message !== S.reg.message) await patch({ reg: { ...S.reg, message: r.message } });
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 404) {
        await raw("enrolled", err.data);
        await patch({ reg: { ...S.reg, phase: "declined", message: err.message, at: Date.now() } });
        await log("error", `Registration ended: ${err.message}`);
        return;
      }
      await patch({ conn: { ok: false, message: err.message, at: Date.now() } });
      await log("warn", `Approval check failed: ${err.message}. Retrying.`);
      await sleep(5000, signal);
      continue;
    }
    if (Date.now() - started < 2000) await sleep(3000, signal); // server answered at once: don't spin
  }
}

// Step 4-5 and the work itself.
//
// Every call to /messages can hand over a lead (the server ignores limit=0 and
// gives one per call), so the server is asked only when:
//   - no channel is known yet: one small check now and then, to find out; or
//   - Running and the queue is empty: collect a batch of 6-10 leads.
// While the queue holds anything, nothing more is fetched until all of it is handled.
const BATCH_MIN = 6, BATCH_MAX = 10;

async function fetchMessages(path, signal) {
  const d = await call(cfg(), "GET", path, { token: S.reg.workerId, signal, timeoutMs: (LONG_POLL + 15) * 1000 });
  await raw("messages", d);
  if (S.conn.ok !== true) {
    await patch({ conn: { ok: true, message: "", at: Date.now() } });
    await log("ok", "Server reachable");
  }
  const r = readMessages(d);
  await applyChannels(r);
  return r;
}

async function fetchBatch(signal) {
  const target = BATCH_MIN + Math.floor(Math.random() * (BATCH_MAX - BATCH_MIN + 1));
  await patch({ batch: { target, got: 0, at: Date.now(), state: "fetching" } });
  await log("info", `Fetching a batch of ${target} leads`);
  let got = 0;
  while (!signal.aborted && S.run.mode === "running" && got < target) {
    // Waiting long only while the batch is empty; once there is something,
    // a short wait that comes back empty means the channel has no more for now.
    const r = await fetchMessages(`/messages?wait=${got ? 5 : LONG_POLL}&limit=${target - got}`, signal);
    const fresh = await enqueue(r.messages, { quiet: true });
    got += fresh;
    await patch({ batch: { ...S.batch, got } });
    if (!fresh && got) break;
    if (!fresh && r.messages.length) await sleep(5000, signal); // only leads already held: don't spin
  }
  if (got) {
    await patch({ batch: { ...S.batch, got, state: "working" } });
    await log("ok", `Batch received: ${got} lead${got > 1 ? "s" : ""}${got < target ? ` (channel had no more; wanted ${target})` : ""}`);
  }
}

async function workerLoop(signal) {
  while (!signal.aborted && S.reg.phase === "approved") {
    const running = S.run.mode === "running" && S.channel.phase === "allocated";
    try {
      if (S.channel.phase !== "allocated") {
        // No channel yet: a small check (this can hand over one lead, kept in the queue).
        const r = await fetchMessages("/messages?limit=1", signal);
        await enqueue(r.messages);
        await sleep(PROBE_WAIT_MS, signal);
        continue;
      }
      if (!running) {
        // Channel known, not running: don't ask the server at all. Run/Resume wakes this.
        await sleep(10 * 60 * 1000, signal);
        continue;
      }
      // Running: work only inside today's windows and under the daily limit.
      await ensureDay();
      if (!canWork()) { await sleep(60 * 1000, signal); continue; }
      if (checkingMessages) { await sleep(5000, signal); continue; }
      if (S.queue.length === 0) {
        // The next batch comes 10-20 minutes after the queue was emptied.
        if (S.nextFetchAt && Date.now() < S.nextFetchAt) { await sleep(Math.min(60 * 1000, S.nextFetchAt - Date.now()), signal); continue; }
        await fetchBatch(signal);
        if (signal.aborted) return;
        await patch({ nextFetchAt: null });
      }
      await processQueue(signal);
      // Leads still in the queue (not handled, or the window closed): look again in a minute.
      if (S.queue.length) {
        if (S.batch?.state !== "waiting") await patch({ batch: { ...(S.batch || {}), state: "waiting" } });
        await sleep(60 * 1000, signal);
      }
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 401) {
        await raw("messages", err.data);
        await patch({
          reg: { ...DEFAULTS.reg, phase: "unregistered", message: `Server no longer accepts this worker id: ${err.message}. Register again.`, at: Date.now() },
          channel: { ...DEFAULTS.channel },
          run: { ...DEFAULTS.run, at: Date.now() },
        });
        await log("error", `Worker id rejected (${err.message}). Register again.`);
        alert(`❌ The server no longer accepts this worker id. Register again.`);
        await syncTab();
        return;
      }
      await patch({ conn: { ok: false, message: err.message, at: Date.now() } });
      await log("warn", `Server check failed: ${err.message}. Retrying.`);
      await sleep(5000, signal);
    }
  }
}

// Channel membership is remembered: the server says "joined"/"left" once, in
// notices, and every message names its channel. A reply with neither changes nothing.
async function applyChannels(r) {
  const before = S.channel.phase;
  for (const n of r.notices || []) if (n?.message) await log("info", `Server: ${n.message}`);
  const names = [...new Set([...(S.channel.names || []), ...r.channels, ...r.joined])]
    .filter((c) => !r.left.includes(c) || r.channels.includes(c));
  const phase = names.length ? "allocated" : "waiting";
  const message = phase === "allocated" ? `Channel${names.length > 1 ? "s" : ""}: ${names.join(", ")}`
    : r.message || r.status || "No channel allocated yet";
  const changed = phase !== before || names.join() !== S.channel.names.join() || message !== S.channel.message;
  if (!changed) return;
  await patch({ channel: { phase, names, message, at: Date.now() } });
  if (phase === "allocated" && before !== "allocated") await log("ok", `Channel allocated: ${names.join(", ")}. Ready to work.`);
  if (phase === "allocated" && before !== "allocated") alert(`✅ Channel allocated: ${names.join(", ")}. Ready to work.`);
  if (phase !== "allocated" && before === "allocated") {
    await log("warn", "Channel removed. Work stops until a channel is allocated again.");
    alert("⚠️ Channel removed: work stops until a channel is allocated again.");
    if (S.run.mode !== "stopped") await setMode("paused", "Channel removed");
  }
}

async function enqueue(messages, { quiet = false } = {}) {
  let fresh = 0;
  const have = new Set([...S.queue.map((t) => t.key), ...S.seen]);
  const add = [];
  for (const m of messages) {
    const seq = m?.seq ?? m?.id;
    const key = `${m?.channel ?? "?"}:${seq ?? JSON.stringify(m).slice(0, 40)}`;
    if (have.has(key)) continue;
    have.add(key);
    add.push({ key, channel: m?.channel, seq, body: m?.body ?? m, raw: m, receivedAt: Date.now(), status: "queued", note: "" });
    fresh++;
  }
  if (add.length) {
    await patch({ queue: [...S.queue, ...add] });
    if (!quiet) await log("info", `${add.length} new task${add.length > 1 ? "s" : ""} received`);
  }
  return fresh;
}

let processing = false;
let taskAbort = null;
const PACE_MIN_MS = 120000, PACE_MAX_MS = 300000; // gap between leads: stay well inside LinkedIn's invitation limits

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    while (S.run.mode === "running" && canWork()) {
      while (checkingMessages) await new Promise((r) => setTimeout(r, 1000)); // never act during a message check
      const task = S.queue.find((t) => t.status === "queued");
      if (!task) break;
      await setTask(task.key, { status: "working", note: "" });
      taskAbort = new AbortController();
      const tabForPointer = S.tabId;
      const input = new Input(tabForPointer, (x, y, click, path) => chrome.tabs.sendMessage(tabForPointer, { type: "pointer", x, y, click, path }));
      let result;
      try {
        await input.attach();
        await new Promise((r) => setTimeout(r, 1200)); // let the debugging bar settle before measuring anything
        result = await handleTask({ ...makeCtx(task, taskAbort.signal, input), knowledge: await loadKnowledge() });
      } catch (err) {
        const why = err?.message || String(err);
        result = { done: false, reason: `Error: ${why}` };
        if (S.run.mode === "running") {
          await log("error", `Task ${task.key} failed: ${why}`);
          await setMode("paused", `error on ${task.key}`);
          alert(`⚠️ Paused: task ${task.key} failed: ${why}`);
        }
      } finally {
        await input.detach();
      }
      taskAbort = null;
      if (result?.done) {
        try {
          if (result.report !== undefined && task.channel) {
            await call(cfg(), "POST", "/publish", { token: S.reg.workerId, body: { channel: task.channel, body: result.report } });
          }
          if (task.channel != null && task.seq != null) {
            await call(cfg(), "POST", "/ack", { token: S.reg.workerId, body: { channel: task.channel, seq: task.seq } });
          }
          await patch({ queue: S.queue.filter((t) => t.key !== task.key), seen: [...S.seen, task.key].slice(-SEEN_MAX) });
          await log("ok", `Task ${task.key} done`);
          if (result.sent) {
            const day = { ...S.day, sent: (S.day?.sent || 0) + 1 };
            await patch({ day });
            if (day.sent >= day.limit) {
              await log("ok", `Daily limit reached (${day.sent}/${day.limit}). Idle until tomorrow.`);
              alert(`рџ“Љ Daily limit reached: ${day.sent} invitations sent today. Idle until tomorrow 07:00 ET.`);
            }
          }
          if (!S.queue.length) {
            const nextFetchAt = Date.now() + (10 + Math.random() * 10) * 60 * 1000; // 10-20 minutes
            await patch({ batch: { ...(S.batch || {}), state: "done" }, nextFetchAt });
            await log("ok", `Queue empty: all leads handled. Next batch at ${fmt(nextFetchAt)} ET.`);
          }
        } catch (err) {
          await setTask(task.key, { status: "waiting", note: `Done, but reporting failed: ${err.message}` });
          await log("error", `Task ${task.key}: could not report to server: ${err.message}`);
        }
      } else {
        await setTask(task.key, { status: "queued", note: result?.reason || "" });
      }

      // Run limit (e.g. "run one lead"): pause when used up.
      if (S.runLimit != null) {
        const left = S.runLimit - 1;
        await patch({ runLimit: left > 0 ? left : null, runOverride: left > 0 ? S.runOverride : false });
        if (left <= 0 && S.run.mode === "running") { await setMode("paused", "run limit reached"); break; }
      }
      // Pacing before the next lead.
      if (S.run.mode === "running" && canWork() && S.queue.some((t) => t.status === "queued")) {
        const gap = PACE_MIN_MS + Math.floor(Math.random() * (PACE_MAX_MS - PACE_MIN_MS));
        await patch({ runStep: { task: null, step: "pacing", until: Date.now() + gap, at: Date.now() } });
        await log("info", `Next lead in ${Math.round(gap / 1000)} s`);
        await sleep(gap);
      }
    }
  } finally {
    processing = false;
  }
}

async function setTask(key, fields) {
  await patch({ queue: S.queue.map((t) => (t.key === key ? { ...t, ...fields } : t)) });
}

// Screenshot of the linked tab -> Claude -> structured answer. The page itself
// is never read; positions come back in page (CSS) pixels for Input.
let shotNo = 0;
// One screenshot of the linked tab. With input attached it goes through the debugger
// connection (quick, no rate limit); otherwise, or if that fails, through the tabs API.
async function capture(tabId, input = null) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  const m = await measureTab(tabId).catch(() => null);
  const dpr = m?.dpr || 1;
  if (input?.attached) {
    try { return { dataUrl: await input.screenshot(), dpr }; } catch { /* use the tabs API */ }
  }
  const visible = () => chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const dataUrl = await visible().catch(async () => { // e.g. more than 2 captures in a second
    await new Promise((r) => setTimeout(r, 700));
    return visible();
  });
  return { dataUrl, dpr };
}

// Screenshot once the page has reacted and stopped moving.
//   before: the screenshot from before the last action; waits (up to 1.2 s) until the page differs from it
async function settle(tabId, input, before, wait) {
  const t0 = Date.now();
  let moved = !before?.thumb, prev = null;
  while (true) {
    const shot = await capture(tabId, input);
    shot.thumb = await thumbprint(shot.dataUrl);
    const ms = Date.now() - t0;
    if (!moved && (changed(before.thumb, shot.thumb) > 0.01 || ms > 1200)) moved = true;
    if ((moved && prev && changed(prev.thumb, shot.thumb) < 0.004) || ms > 2500) return shot;
    prev = shot;
    await wait(100);
  }
}

// Has the page changed since this screenshot (e.g. a dialog still sliding into place)?
async function movedSince(tabId, input, shot) {
  const now = await capture(tabId, input);
  return changed(shot.thumb, await thumbprint(now.dataUrl)) > 0.004;
}

async function see(task, step, prompt, schema, points, signal, shot = null, fast = false) {
  if (signal?.aborted) throw new Error("Stopped");
  const { dataUrl, dpr } = shot || await capture(S.tabId);
  const n = ++shotNo;
  monitor(`run-${task.key}`, n, dataUrl, null);
  const { answer, usage } = await analyze({ apiKey: S.vision.apiKey, dataUrl, dpr, prompt, schema, points, signal, fast });
  const u = S.visionUsage || { calls: 0, input: 0, output: 0 };
  await patch({
    visionUsage: { calls: u.calls + 1, input: u.input + (usage?.input_tokens || 0), output: u.output + (usage?.output_tokens || 0) },
    runStep: { task: task.key, step, at: Date.now(), answer },
  });
  monitor(`run-${task.key}`, n, null, { step, answer, usage });
  await log("info", `AI ${step}: ${JSON.stringify(answer).slice(0, 220)}`);
  return answer;
}

// Best effort: copy run screenshots and AI answers to the teach bridge so
// Claude can watch a run. Silent when the bridge is not running.
function monitor(id, n, dataUrl, info) {
  const safe = id.replace(/[^\w.-]/g, "_");
  (async () => {
    if (dataUrl) {
      const blob = await (await fetch(dataUrl)).blob();
      await fetch(`${BRIDGE}/shot?id=${safe}&n=${n}`, { method: "POST", headers: { "Content-Type": "image/png" }, body: blob, signal: AbortSignal.timeout(10000) });
    }
    if (info) {
      await fetch(`${BRIDGE}/result?id=${safe}-${String(n).padStart(2, "0")}-${info.step}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(info), signal: AbortSignal.timeout(10000),
      });
    }
  })().catch(() => {});
}

function makeCtx(task, signal, input) {
  const tabId = S.tabId;
  const fast = !!S.agent?.fastMode;
  const wait = (ms) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Stopped"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("Stopped")); }, { once: true });
  });
  return {
    task, tabId, signal, input, wait,
    lessons: S.lessons,
    templates: S.templates,
    log: (level, text) => log(level, text),
    alert: (text) => alert(text),
    pause: (reason) => setMode("paused", reason),
    settle: (before) => settle(tabId, input, before, wait),
    moved: (shot) => movedSince(tabId, input, shot),
    see: (step, prompt, schema, points = [], shot = null) => see(task, step, prompt, schema, points, signal, shot, fast),
    engine: S.agent?.engine || "agent",
    withoutNote: !!S.agent?.withoutNote,
    approve: (req) => requestApproval(task, req, input, signal),
    runAgent: ({ system, task: text, act, onStep, done }) => runAgent({
      apiKey: S.vision.apiKey, system, task: text, act, onStep, signal, done, fast,
      shoot: async () => {
        const shot = await settle(tabId, input, null, wait);
        monitor(`run-${task.key}`, ++shotNo, shot.dataUrl, null);
        return shot;
      },
    }),
    exec: async (func, ...args) => {
      const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
      return res?.result;
    },
    navigate: (url) => navigateTab(tabId, url),
  };
}

// Load url in a tab and resolve when it has finished loading (or after 30s).
function navigateTab(tabId, url) {
  return new Promise((resolve, reject) => {
    let started = false;
    const done = () => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(onUpd); resolve(); };
    const onUpd = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") started = true;
      if (started && info.status === "complete") done();
    };
    const t = setTimeout(done, 30000);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.update(tabId, { url, active: true }).catch((e) => {
      clearTimeout(t); chrome.tabs.onUpdated.removeListener(onUpd); reject(e);
    });
  });
}

// --- approvals (agent mode): the user OKs actions in the side panel ------------------------
let approvalWaiter = null;

async function requestApproval(task, req, input, signal) {
  const mode = S.agent?.approval || "every";
  if (mode === "never" || (mode === "send" && !req.sends)) return { ok: true };
  if (req.point) await input.showPointer(req.point.x, req.point.y, false); // show where it would click
  const id = `A${Date.now()}`;
  const lead = [task.body?.first_name, task.body?.last_name].filter(Boolean).join(" ") || task.key;
  await patch({ approval: { id, lead, action: req.action, reason: req.reason || "", sends: !!req.sends, at: Date.now() } });
  await log("info", `Waiting for approval: ${req.action}`);
  const nag = setTimeout(() => alert(`рџ™‹ Approval waiting for ${lead}: ${req.action}. Open the In-Handler side panel.`), 2 * 60 * 1000);
  try {
    return await new Promise((resolve, reject) => {
      approvalWaiter = { id, resolve };
      signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
    });
  } finally {
    clearTimeout(nag);
    approvalWaiter = null;
    await patch({ approval: null });
  }
}

// --- daily plan: work windows, daily limit, hourly message checks -------------------------
async function ensureDay() {
  const today = etDate();
  if (S.day?.date === today) return S.day;
  const day = makeDay(today);
  await patch({ day });
  await log("info", `Today's plan: ${describe(day)}`);
  return day;
}

// May the extension work on leads right now?
function canWork() {
  return S.run.mode === "running" && (S.runOverride || !!activeWindow(S.day)) && (S.day.sent || 0) < S.day.limit;
}

// Once an hour at a random minute (07:00-23:00 ET), whatever the work windows:
// open the Messaging panel and look for new messages / invitations received.
let checkingMessages = false;
async function maybeCheckMessages() {
  if (checkingMessages || processing) return;              // never in the middle of a lead
  if (S.run.mode !== "running" && S.run.mode !== "paused") return;
  if (S.tabId == null || !S.vision?.apiKey) return;
  await ensureDay();
  if (!dueCheck(S.day)) return;
  // Run one check now; checks missed while the browser was closed are skipped.
  let done = S.day.checksDone;
  while (done < S.day.checks.length && S.day.checks[done] <= Date.now()) done++;
  await patch({ day: { ...S.day, checksDone: done } });
  await runMessageCheck();
}

async function runMessageCheck() {
  if (checkingMessages || processing) throw new Error("Busy with a lead or another check");
  if (S.tabId == null) throw new Error("No linked tab");
  checkingMessages = true;
  const tabId = S.tabId;
  const input = new Input(tabId, (x, y, click, path) => chrome.tabs.sendMessage(tabId, { type: "pointer", x, y, click, path }));
  try {
    await log("info", "Hourly message check");
    await input.attach();
    await new Promise((r) => setTimeout(r, 1200)); // let the debugging bar settle before measuring anything
    const r = await checkMessages({
      see: (step, prompt, schema, points = []) => see({ key: "messages" }, step, prompt, schema, points, null),
      input,
      wait: (ms) => new Promise((res) => setTimeout(res, ms)),
      log: (level, text) => log(level, text),
      alert: (text) => alert(text),
      lastTop: S.msgTop,
      lastUnread: S.msgCheck?.newMessage ? (S.msgCheck.from || []) : [],
    });
    if (r) await patch({ msgTop: r.top || S.msgTop, msgCheck: { at: Date.now(), ...r } });
  } catch (err) {
    await log("warn", `Message check failed: ${err?.message || err}`);
  } finally {
    await input.detach();
    checkingMessages = false;
  }
}

// --- teach bridge: Claude drives the extension while teaching ------------------------------
// In Teach mode the extension asks a small local server (tools/bridge.ps1, run by
// Claude) for commands, runs them in the linked tab, and posts back results and
// screenshots. Nothing is read from the page except scroll positions and pixels.
const BRIDGE = "http://127.0.0.1:47615";
const VERSION = chrome.runtime.getManifest().version;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let bridgeAbort = null;

function ensureBridge() {
  const want = S.run.mode !== "stopped";
  if (want && !bridgeAbort) {
    const ac = new AbortController();
    bridgeAbort = ac;
    bridgeLoop(ac.signal).finally(() => { if (bridgeAbort === ac) bridgeAbort = null; });
  }
  if (!want && bridgeAbort) {
    bridgeAbort.abort();
    bridgeAbort = null;
    patch({ bridge: { ok: false, busy: "", at: Date.now() } });
  }
}

function bridgeFetch(path, opts = {}, ms = 35000) {
  const signals = [AbortSignal.timeout(ms)];
  if (opts.signal) signals.push(opts.signal);
  return fetch(BRIDGE + path, { ...opts, cache: "no-store", signal: AbortSignal.any(signals) });
}

async function bridgeLoop(signal) {
  setKeepAlive(true);
  try {
    while (!signal.aborted && S.run.mode !== "stopped") {
      let c;
      try {
        const r = await bridgeFetch(`/next?v=${VERSION}`, { signal });
        if (!S.bridge?.ok) {
          await patch({ bridge: { ok: true, busy: "", at: Date.now() } });
          await log("ok", "Connected to Claude (teach bridge)");
        }
        if (r.status !== 200) continue;
        c = await r.json();
      } catch {
        if (signal.aborted) return;
        if (S.bridge?.ok !== false) await patch({ bridge: { ok: false, busy: "", at: Date.now() } });
        await pause(5000);
        continue;
      }
      await patch({ bridge: { ...S.bridge, busy: c.cmd } });
      let out;
      try { out = { id: c.id, ok: true, data: await bridgeExec(c, signal) }; }
      catch (e) { out = { id: c.id, ok: false, error: e?.message || String(e) }; }
      await patch({ bridge: { ...S.bridge, busy: "" } });
      try {
        await bridgeFetch(`/result?id=${encodeURIComponent(c.id)}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(out), signal,
        });
      } catch { /* bridge gone: it will see no result */ }
      if (c.cmd === "reload" && out.ok) return; // about to restart: take no more commands
    }
  } finally {
    refreshKeepAlive();
  }
}

async function bridgeShot(id, n, dataUrl, signal) {
  const blob = await (await fetch(dataUrl)).blob();
  await bridgeFetch(`/shot?id=${encodeURIComponent(id)}&n=${n}`, {
    method: "POST", headers: { "Content-Type": "image/png" }, body: blob, signal,
  });
}

async function bridgeExec(c, signal) {
  const tabId = () => { if (S.tabId == null) throw new Error("No linked tab"); return S.tabId; };
  switch (c.cmd) {
    case "ping":
      return { version: VERSION, mode: S.run.mode };
    case "state":
      return {
        version: VERSION, mode: S.run.mode, channel: S.channel, batch: S.batch,
        tab: { id: S.tabId, title: S.tabTitle, url: S.tabUrl },
        queue: S.queue.map((t) => ({ key: t.key, seq: t.seq, status: t.status, body: t.body })),
        lessons: S.lessons.map((l) => ({ id: l.id, name: l.name, steps: l.steps.length })),
        recording: S.recording,
        templates: S.templates,
        day: S.day, nextFetchAt: S.nextFetchAt, msgTop: S.msgTop, msgCheck: S.msgCheck,
      };
    case "open": {
      const id = tabId();
      await log("info", `Claude: opening ${c.url}`);
      await navigateTab(id, c.url);
      await pause(c.settle ?? 2500);
      const t = await chrome.tabs.get(id);
      return { url: t.url, title: t.title };
    }
    case "capture": {
      const id = tabId();
      await log("info", "Claude: capturing the page screen by screen");
      const meta = await capturePage({ tabId: id, name: c.name, signal, sink: (shot, dataUrl) => bridgeShot(c.id, shot.n, dataUrl, signal) });
      await log("ok", `Claude: captured ${meta.shots.length} screens`);
      return meta;
    }
    case "screenshot": {
      const id = tabId();
      const d = await shoot(id);
      await bridgeShot(c.id, 1, d, signal);
      return await measureTab(id);
    }
    case "scroll":
      return scrollTab(tabId(), c.y ?? 0);
    case "run":
      await commands.run({ limit: c.limit, now: !!c.now });
      return { mode: S.run.mode, runLimit: S.runLimit };
    case "pause":
      await commands.pause();
      return { mode: S.run.mode };
    case "stop":
      await commands.stop();
      return { mode: S.run.mode };
    case "saveTemplate":
      // Same path as Settings > Messages, so the same checks apply.
      await commands.saveTemplate({ id: c.templateId, name: c.name, text: c.text });
      return S.templates.find((t) => t.id === c.templateId) || S.templates[S.templates.length - 1];
    case "checkMessages":
      await runMessageCheck();
      return S.msgCheck;
    case "knowledge": {
      // What the extension has loaded from knowledge/, so Claude can check it.
      const k = await loadKnowledge();
      return Object.fromEntries(Object.entries(k.entries).map(([id, e]) => [id, { file: e.file, version: e.data.version, sections: (e.data.sections || []).map((s) => s.id) }]));
    }
    case "reload":
      // Pick up new code. Teach mode and the linked tab are kept in storage.
      await log("info", "Claude: reloading the extension to load new code");
      setTimeout(() => chrome.runtime.reload(), 300);
      return { reloading: true, from: VERSION };
    default:
      throw new Error(`Unknown bridge command ${c.cmd}`);
  }
}

// --- run / teach / pause / resume / stop ----------------------------------------------
async function setMode(mode, why = "") {
  const prev = S.run.mode;
  if (prev === mode) return;
  const run = { mode, prev: mode === "paused" ? prev : null, at: Date.now() };

  if (mode === "teaching" && prev === "stopped") {
    await patch({ recording: { startedAt: Date.now(), url: S.tabUrl, steps: [] } });
  }
  if (mode === "stopped" && S.recording) {
    const rec = S.recording;
    if (rec.steps.length) {
      const lesson = { id: `L${Date.now()}`, name: `Lesson ${S.lessons.length + 1}`, createdAt: rec.startedAt, url: rec.url, steps: rec.steps };
      await patch({ lessons: [...S.lessons, lesson] });
      await log("ok", `Saved ${lesson.name} (${rec.steps.length} steps)`);
    }
    await patch({ recording: null });
  }
  if (mode === "running" && prev === "stopped") {
    await patch({ queue: S.queue.map((t) => (t.status === "waiting" || t.status === "working" ? { ...t, status: "queued" } : t)) });
  }
  if (mode !== "running") taskAbort?.abort();

  await patch({ run });
  await log(mode === "stopped" ? "info" : "ok", `${label(mode)}${why ? ` (${why})` : ""}`);
  await syncTab();
  wake();
  ensureLoops();
  ensureBridge();
}
const label = (m) => ({ running: "Running", teaching: "Teaching started", paused: "Paused", stopped: "Stopped" })[m];

function requireWorkable() {
  if (S.reg.phase !== "approved") throw new Error("Not registered and approved yet. Open Settings to register.");
  if (S.channel.phase !== "allocated") throw new Error("No channel allocated yet. The extension cannot work until the server allocates one.");
  if (S.tabId == null) throw new Error("Link a tab first.");
}

// --- linked tab ---------------------------------------------------------------------
async function link(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:|^file:/.test(tab.url || "")) throw new Error("This page cannot be controlled by an extension (browser or store page). Open a normal web page.");
  await patch({ tabId: tab.id, tabTitle: tab.title || "", tabUrl: tab.url || "" });
  await log("ok", `Linked tab: ${tab.title || tab.url}`);
  await syncTab();
}

async function unlink(reason) {
  if (S.tabId == null) return;
  const old = S.tabId;
  if (S.run.mode !== "stopped") await setMode("paused", reason || "tab unlinked");
  await patch({ tabId: null, tabTitle: "", tabUrl: "" });
  await log("warn", `Tab unlinked${reason ? `: ${reason}` : ""}`);
  chrome.tabs.sendMessage(old, { type: "mode", mode: "stopped" }).catch(() => {});
}

// Put the content script in the linked tab and tell it the current mode.
async function syncTab() {
  if (S.tabId == null) return;
  const mode = S.run.mode;
  try {
    if (mode !== "stopped") {
      await chrome.scripting.executeScript({ target: { tabId: S.tabId }, files: ["content.js"] });
    }
    await chrome.tabs.sendMessage(S.tabId, { type: "mode", mode, name: S.name });
  } catch (err) {
    if (mode !== "stopped") await log("warn", `Could not reach the linked tab: ${err.message}`);
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await load();
  if (tabId === S.tabId) await unlink("the tab was closed");
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  await load();
  if (tabId !== S.tabId) return;
  if (info.url && S.run.mode === "teaching" && S.recording) {
    await addStep({ type: "navigate", url: info.url });
  }
  if (info.title || info.url) await patch({ tabTitle: tab.title || S.tabTitle, tabUrl: tab.url || S.tabUrl });
  if (info.status === "complete" && S.run.mode !== "stopped") await syncTab();
});

async function addStep(step) {
  if (!S.recording) return;
  if (S.bridge?.busy) return; // Claude is driving the tab: not something you taught
  const steps = [...S.recording.steps, { t: Date.now(), ...step }];
  await patch({ recording: { ...S.recording, steps } });
}

// --- messages from the pages and the content script -------------------------------------
const commands = {
  async register({ name, label }) { await register(name, label); },
  async recheck() {
    if (S.reg.phase === "pending") { loops.enrol?.abort(); loops.enrol = null; ensureLoops(); }
    else if (S.reg.phase === "approved") { wake(); ensureLoops(); }
    await log("info", "Checking status with the server…");
  },
  async resetRegistration() {
    stopLoops();
    if (S.run.mode !== "stopped") await setMode("stopped", "registration reset");
    await patch({ reg: { ...DEFAULTS.reg }, channel: { ...DEFAULTS.channel }, conn: { ...DEFAULTS.conn }, queue: [], seen: [] });
    await log("warn", "Registration reset on this browser");
  },
  async saveServer({ server, workspace }) {
    server = (server || "").trim().replace(/\/+$/, "");
    workspace = (workspace || "").trim().replace(/^\/+|\/+$/g, "");
    if (!/^https?:\/\//.test(server)) throw new Error("Server must start with https://");
    if (!workspace) throw new Error("Workspace is required");
    if (server === S.server && workspace === S.workspace) return;
    await commands.resetRegistration();
    await patch({ server, workspace });
    await log("info", `Server set to ${server}/${workspace}`);
  },
  async link({ tabId }) { await link(tabId); },
  async unlink() { await unlink("by you"); },
  // limit: process at most this many leads, then pause (null = no limit).
  async run({ limit, now } = {}) {
    requireWorkable();
    if (!S.vision?.apiKey) throw new Error("Save an image analysis API key in Settings first: the extension needs it to see the page.");
    if (!S.agent?.withoutNote && !S.templates?.length) throw new Error("Add at least one message template in Settings first.");
    const lim = Number.isInteger(limit) && limit > 0 ? limit : null;
    await patch({ runLimit: lim, runOverride: !!(now && lim) });
    if (now && lim) await log("info", `Test run: ${lim} lead${lim > 1 ? "s" : ""} now, outside the schedule`);
    wake(); // the work loop may be idling between windows: look again now
    await setMode("running");
    const day = await ensureDay();
    const w = activeWindow(day), next = nextWindow(day);
    if ((day.sent || 0) >= day.limit) await log("info", `Daily limit already reached (${day.sent}/${day.limit}): idle until tomorrow`);
    else if (w) await log("info", `In a work window until ${fmt(w.end)} ET (${day.sent || 0}/${day.limit} sent today)`);
    else await log("info", next ? `Outside work windows: idle until ${fmt(next.start)} ET` : "No more work windows today: idle until tomorrow");
  },
  async teach() { requireWorkable(); await setMode("teaching"); },
  async pause() { if (S.run.mode === "running" || S.run.mode === "teaching") await setMode("paused"); },
  async resume() {
    if (S.run.mode !== "paused") return;
    requireWorkable();
    await setMode(S.run.prev || "running");
  },
  async stop() { await setMode("stopped"); },
  async note({ text }) {
    if (S.run.mode !== "teaching") throw new Error("Notes are recorded in teach mode");
    if (text?.trim()) await addStep({ type: "note", text: text.trim() });
  },
  // Telegram alerts (Settings > Telegram alerts).
  async saveTelegram({ chatId, token }) {
    chatId = String(chatId || "").trim();
    token = String(token || "").trim();
    if (token && !/^\d+:[\w-]{20,}$/.test(token)) throw new Error("That does not look like a bot token (it should be like 123456789:AA…).");
    if (chatId && !/^-?\d+$|^@\w+$/.test(chatId)) throw new Error("Chat ID should be a number (like 8401438560 or -100…) or @channelname.");
    await patch({ telegram: { chatId, token, at: Date.now() } });
    await log("info", chatId && token ? "Telegram alerts saved" : "Telegram alerts cleared");
  },
  async testTelegram() {
    await sendTelegram(S.telegram, `✅ In-Handler test alert${S.name ? ` from ${S.name}` : ""}. Telegram alerts are working.`);
    await log("ok", "Telegram test alert sent");
  },
  // Image analysis key (Settings > Image analysis).
  async saveVisionKey({ apiKey }) {
    apiKey = String(apiKey || "").trim();
    if (apiKey && !/^sk-ant-[\w-]{20,}$/.test(apiKey)) throw new Error("That does not look like an Anthropic API key (it starts with sk-ant-).");
    await patch({ vision: { ...S.vision, apiKey, checked: null, at: Date.now() } });
    await log("info", apiKey ? "Image analysis API key saved" : "Image analysis API key removed");
  },
  async testVisionKey() {
    try {
      await testClaudeKey(S.vision.apiKey);
      await patch({ vision: { ...S.vision, checked: { ok: true, at: Date.now() } } });
      await log("ok", "Image analysis API key works");
    } catch (err) {
      await patch({ vision: { ...S.vision, checked: { ok: false, at: Date.now(), message: err.message } } });
      throw err;
    }
  },
  // Message templates (Settings > Messages).
  async saveTemplate({ id, name, text }) {
    name = (name || "").trim();
    text = (text || "").replace(/\r\n/g, "\n").trim();
    if (!name) throw new Error("Give the template a name.");
    if (!text) throw new Error("The message is empty.");
    const now = Date.now();
    if (id) {
      if (!S.templates.some((t) => t.id === id)) throw new Error("That template no longer exists.");
      await patch({ templates: S.templates.map((t) => (t.id === id ? { ...t, name, text, updatedAt: now } : t)) });
      await log("info", `Message template "${name}" updated`);
    } else {
      await patch({ templates: [...S.templates, { id: `T${now}`, name, text, createdAt: now, updatedAt: now }] });
      await log("ok", `Message template "${name}" added`);
    }
  },
  async deleteTemplate({ id }) {
    const t = S.templates.find((x) => x.id === id);
    if (!t) return;
    await patch({ templates: S.templates.filter((x) => x.id !== id) });
    await log("info", `Message template "${t.name}" deleted`);
  },
  // Approvals from the side panel (agent mode).
  async approve({ id, all }) {
    if (!approvalWaiter || approvalWaiter.id !== id) throw new Error("That approval is no longer waiting.");
    await log("ok", `Approved${all ? " (all for this lead)" : ""}: ${S.approval?.action || ""}`);
    approvalWaiter.resolve({ ok: true, all: !!all });
  },
  async reject({ id, note }) {
    if (!approvalWaiter || approvalWaiter.id !== id) throw new Error("That approval is no longer waiting.");
    await log("warn", `Rejected: ${S.approval?.action || ""}${note ? ` (${note})` : ""}`);
    approvalWaiter.resolve({ ok: false, note: (note || "").trim() });
  },
  async saveAgent({ engine, approval, withoutNote, fastMode }) {
    if (!["agent", "scripted"].includes(engine)) throw new Error("Unknown engine");
    if (!["every", "send", "never"].includes(approval)) throw new Error("Unknown approval mode");
    await patch({ agent: { engine, approval, withoutNote: !!withoutNote, fastMode: !!fastMode } });
    await log("info", `Lead handling: ${engine === "agent" ? "agent" : "taught procedure"}, approval: ${approval}, invitations ${withoutNote ? "without" : "with"} a note, fast mode ${fastMode ? "on" : "off"}`);
  },
  async deleteLesson({ id }) { await patch({ lessons: S.lessons.filter((l) => l.id !== id) }); },
  async clearLog() { await patch({ log: [] }); },
  async forgetQueue() { await patch({ queue: [], batch: null, nextFetchAt: null }); await log("info", "Local task queue cleared (nothing was acknowledged)"); wake(); },
  async focusTab() {
    if (S.tabId == null) return;
    const tab = await chrome.tabs.update(S.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    await load();
    // From the content script in a web page. Extension pages (settings opens
    // in a tab too) have the extension's own URL and fall through to commands.
    const fromExtensionPage = (sender.url || "").startsWith(chrome.runtime.getURL(""));
    if (sender.tab && !fromExtensionPage) {
      if (sender.tab.id !== S.tabId) return { mode: "stopped" };
      if (msg.cmd === "hello") return { mode: S.run.mode, name: S.name };
      if (msg.cmd === "step" && S.run.mode === "teaching") { await addStep(msg.step); return { ok: true }; }
      return { ok: false };
    }
    // From the side panel / settings page
    const fn = commands[msg.cmd];
    if (!fn) throw new Error(`Unknown command ${msg.cmd}`);
    await fn(msg);
    return { ok: true };
  })().then(
    (res) => reply(res),
    (err) => reply({ ok: false, error: err?.message || String(err) }),
  );
  return true;
});

// --- start-up ---------------------------------------------------------------------
async function boot() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await load();
  if (S.reg.phase === "sending") {
    await patch({ reg: { ...S.reg, phase: "error", message: "Registration was interrupted. Register again." } });
  }
  if (S.tabId != null) {
    try { await chrome.tabs.get(S.tabId); } catch { await unlink("the tab no longer exists"); }
  }
  await log("info", `In-Handler v${chrome.runtime.getManifest().version} started`);
  // After an extension reload the old in-page script is dead: put it back.
  if (S.tabId != null && S.run.mode !== "stopped") await syncTab();
  updateBadge();
  ensureLoops();
  ensureBridge();
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms.create("watchdog", { periodInMinutes: 0.5 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms.create("watchdog", { periodInMinutes: 0.5 });
});
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === "watchdog") { await load(); updateBadge(); ensureLoops(); ensureBridge(); maybeCheckMessages(); }
});

boot();
