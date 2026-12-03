// Small helpers shared by the side panel and the settings page.
import { REG_TEXT, CHANNEL_TEXT, MODE_TEXT, overall } from "./status.js";

export const $ = (sel, root = document) => root.querySelector(sel);

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

export async function send(cmd, args = {}) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ cmd, ...args });
  } catch (e) {
    const msg = `Extension background not responding: ${e.message}. Reload the extension in chrome://extensions.`;
    toast(msg);
    throw new Error(msg);
  }
  if (!res || res.ok !== true) {
    const msg = res?.error || `The extension did not accept "${cmd}". Reload it in chrome://extensions.`;
    toast(msg);
    throw new Error(msg);
  }
  return res;
}

let toastTimer = 0;
export function toast(text) {
  let el = $("#toast");
  if (!el) { el = h("div", { id: "toast" }); document.body.append(el); }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// Calls render(state) now and whenever storage changes.
export async function watchState(render) {
  let state = await chrome.storage.local.get(null);
  let queued = false;
  const go = () => { queued = false; render(state); };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    state = { ...state };
    for (const [k, { newValue }] of Object.entries(changes)) state[k] = newValue;
    if (!queued) { queued = true; requestAnimationFrame(go); }
  });
  go();
  // Relative times ("12s ago") keep moving.
  setInterval(() => render(state), 5000);
}

export function ago(t) {
  if (!t) return "";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleString();
}

export const clock = (t) => new Date(t).toLocaleTimeString([], { hour12: false });

export function pill(s) {
  const o = overall(s);
  return h("span", { class: `pill tone-${o.tone}` }, o.text);
}

// The registration steps shown in both pages.
export function stepList(s) {
  const reg = s.reg || {};
  const ch = s.channel || {};
  const phase = reg.phase || "unregistered";
  const order = ["unregistered", "sending", "pending", "approved"];
  const at = order.indexOf(phase);
  const bad = phase === "declined" || phase === "error";

  const items = [
    {
      c: bad ? "bad" : at >= 2 || phase === "approved" ? "done" : phase === "sending" ? "now" : "",
      title: "1. Registration sent",
      detail: bad ? `${REG_TEXT[phase]}: ${reg.message || ""}` : at >= 2 ? `As "${s.name}"` : phase === "sending" ? "Sending…" : "Enter a name and press Register",
    },
    {
      c: phase === "approved" ? "done" : phase === "pending" ? "now" : "",
      title: "2. Server approval",
      detail: phase === "approved" ? "Approved"
        : phase === "pending" ? h("span", {}, "Waiting for a person to approve. ",
          reg.fingerprint ? h("span", {}, "Fingerprint ", h("code", {}, reg.fingerprint)) : "")
        : "",
    },
    {
      c: ch.phase === "allocated" ? "done" : phase === "approved" ? "now" : "",
      title: "3. Channel allocated",
      detail: ch.phase === "allocated" ? (ch.names || []).join(", ")
        : phase === "approved" ? `${CHANNEL_TEXT[ch.phase] || ""}${ch.message ? ` · ${ch.message}` : ""}` : "",
    },
    {
      c: phase === "approved" && ch.phase === "allocated" ? "done" : "",
      title: "4. Ready to work",
      detail: phase === "approved" && ch.phase === "allocated" ? MODE_TEXT[s.run?.mode || "stopped"] : "Works only after a channel is allocated",
    },
  ];
  return h("ol", { class: "steps" }, items.map((it) =>
    h("li", { class: it.c },
      h("span", { class: "mark" }, it.c === "done" ? "✓" : it.c === "bad" ? "!" : ""),
      h("div", {}, h("div", { class: "title" }, it.title), it.detail ? h("div", { class: "detail" }, it.detail) : null))));
}

export function logView(entries = [], max = 150) {
  const rows = entries.slice(-max).reverse();
  if (!rows.length) return h("div", { class: "muted small" }, "Nothing yet.");
  return h("div", { class: "log" }, rows.map((e) =>
    h("div", {}, h("span", { class: "t" }, clock(e.t)), h("span", { class: e.level }, e.text))));
}

export function describeStep(st) {
  switch (st.type) {
    case "click": return `Click ${st.tag}${st.text ? ` "${st.text}"` : ""}`;
    case "input": return `Type into ${st.field || st.tag}: ${JSON.stringify(st.value)}`;
    case "submit": return "Submit form";
    case "key": return `Press ${st.key}`;
    case "navigate": return `Go to ${st.url}`;
    case "note": return `Note: ${st.text}`;
    default: return st.type;
  }
}
