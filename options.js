import { $, h, send, toast, watchState, pill, stepList, logView, ago } from "./lib/ui.js";
import { REG_TEXT, CHANNEL_TEXT, MODE_TEXT } from "./lib/status.js";
import { fmt, activeWindow, nextCheck } from "./lib/schedule.js";

let filled = false;
$("#version").textContent = `v${chrome.runtime.getManifest().version}`;

$("#reg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#name").value.trim();
  if (!name) return toast("Enter a name first");
  const phase = current?.reg?.phase;
  if ((phase === "pending" || phase === "approved")
    && !confirm(`This browser is already ${phase === "approved" ? "registered" : "waiting for approval"}. Register again as "${name}"?`)) return;
  send("register", { name, label: $("#label").value.trim() }).catch(() => {});
});
$("#btn-recheck").addEventListener("click", () => send("recheck").catch(() => {}));
$("#btn-reset").addEventListener("click", () => {
  if (confirm("Forget this registration on this browser? You will need to register and be approved again.")) send("resetRegistration").catch(() => {});
});
$("#btn-clear-log").addEventListener("click", () => send("clearLog").catch(() => {}));
$("#server-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const server = $("#server").value, workspace = $("#workspace").value;
  if (server.trim().replace(/\/+$/, "") === current.server && workspace.trim() === current.workspace) return toast("No change");
  if (current?.reg?.phase && current.reg.phase !== "unregistered" && !confirm("Changing the server resets the registration. Continue?")) return;
  send("saveServer", { server, workspace }).then(() => toast("Saved")).catch(() => {});
});

let current = {};

// --- How leads are handled (engine + approval) -------------------------------------
let agentFilled = false;
$("#agent-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData($("#agent-form"));
  send("saveAgent", { engine: f.get("engine"), approval: f.get("approval") }).then(() => toast("Saved")).catch(() => {});
});
function renderAgent(s) {
  const a = s.agent || { engine: "agent", approval: "every" };
  if (!agentFilled && s.server) {
    for (const r of document.querySelectorAll('#agent-form input[name="engine"]')) r.checked = r.value === a.engine;
    for (const r of document.querySelectorAll('#agent-form input[name="approval"]')) r.checked = r.value === a.approval;
    agentFilled = true;
  }
  const label = a.engine === "agent" ? `Agent · ${{ every: "ask every action", send: "ask before sending", never: "no approval" }[a.approval]}` : "Taught procedure";
  $("#agent-status").replaceChildren(h("span", { class: `pill tone-${a.engine === "agent" ? "teach" : "idle"}` }, label));
}

// --- Today's plan (Eastern time): work windows, sent count, message checks -----------
function renderToday(s) {
  const day = s.day;
  $("#today-card").classList.toggle("hidden", !day);
  if (!day) return;
  const now = Date.now();
  const act = activeWindow(day, now);
  $("#today-date").textContent = `(${day.date}, ET)`;
  $("#today-sent").textContent = `${day.sent || 0}/${day.limit} sent`;
  $("#today-windows").replaceChildren(...day.windows.map((w) => {
    const state = w === act || (act && w.start === act.start) ? "now" : w.end <= now ? "done" : "later";
    return h("div", { class: "item row" },
      h("span", { class: "grow" }, `${fmt(w.start)} – ${fmt(w.end)}`, h("span", { class: "muted" }, `  ${w.minutes} min`)),
      h("span", { class: `pill tone-${state === "now" ? "run" : state === "done" ? "idle" : "wait"}` }, state === "now" ? "working" : state === "done" ? "done" : "later"));
  }));
  const nc = nextCheck(day);
  const mc = s.msgCheck;
  const kv = [
    ["Next batch", s.nextFetchAt ? `${fmt(s.nextFetchAt)} ET` : (s.queue || []).length ? "after the queue is done" : "when a window opens"],
    ["Next message check", nc ? `${fmt(nc)} ET` : "tomorrow"],
    ["Last message check", mc ? `${fmt(mc.at)} ET · ${mc.newMessage ? `new from ${(mc.from || []).join(", ") || "someone"}` : mc.received ? `${mc.received} received your request` : "nothing new"}` : "—"],
  ];
  $("#today-kv").replaceChildren(...kv.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

// --- Telegram alerts and image analysis key --------------------------------------
let secretsFilled = false;
const reveal = (btn, input) => btn.addEventListener("click", () => {
  input.type = input.type === "password" ? "text" : "password";
  btn.textContent = input.type === "password" ? "Show" : "Hide";
});
reveal($("#tg-show"), $("#tg-token"));
reveal($("#ai-show"), $("#ai-key"));

$("#tg-form").addEventListener("submit", (e) => {
  e.preventDefault();
  send("saveTelegram", { chatId: $("#tg-chat").value, token: $("#tg-token").value }).then(() => toast("Telegram settings saved")).catch(() => {});
});
$("#tg-test").addEventListener("click", async () => {
  const s = current.telegram || {};
  if ($("#tg-chat").value.trim() !== (s.chatId || "") || $("#tg-token").value.trim() !== (s.token || "")) return toast("Save first, then send a test.");
  $("#tg-test").disabled = true;
  try { await send("testTelegram"); toast("Test alert sent. Check Telegram."); } catch { /* toast shown */ } finally { $("#tg-test").disabled = false; }
});
$("#ai-form").addEventListener("submit", (e) => {
  e.preventDefault();
  send("saveVisionKey", { apiKey: $("#ai-key").value }).then(() => toast("API key saved")).catch(() => {});
});
$("#ai-test").addEventListener("click", async () => {
  if ($("#ai-key").value.trim() !== (current.vision?.apiKey || "")) return toast("Save first, then test.");
  $("#ai-test").disabled = true;
  try { await send("testVisionKey"); toast("The API key works."); } catch { /* toast shown */ } finally { $("#ai-test").disabled = false; }
});

function renderSecrets(s) {
  const tg = s.telegram || {};
  const ai = s.vision || {};
  if (!secretsFilled && s.server) {
    $("#tg-chat").value = tg.chatId || "";
    $("#tg-token").value = tg.token || "";
    $("#ai-key").value = ai.apiKey || "";
    secretsFilled = true;
  }
  $("#tg-status").replaceChildren(h("span", { class: `pill tone-${tg.chatId && tg.token ? "ok" : "idle"}` }, tg.chatId && tg.token ? "Set" : "Not set"));
  const aiState = !ai.apiKey ? ["idle", "Not set"] : ai.checked?.ok ? ["ok", "Works"] : ai.checked ? ["bad", "Rejected"] : ["wait", "Saved, not tested"];
  $("#ai-status").replaceChildren(h("span", { class: `pill tone-${aiState[0]}`, title: ai.checked?.message || "" }, aiState[1]));
}

// --- Messages: templates -------------------------------------------------------
const NOTE_LIMIT = 300; // LinkedIn invitation note (Premium)
let editing = null;      // null, "new", or a template id
let lastTplKey = "";

$("#btn-add-tpl").addEventListener("click", () => { editing = "new"; renderTemplates(current.templates || [], true); });

function renderTemplates(list, force = false) {
  const key = `${JSON.stringify(list)}|${editing}`;
  if (!force && key === lastTplKey) return; // keep an open editor untouched
  lastTplKey = key;
  $("#tpl-count").textContent = list.length ? `${list.length} template${list.length > 1 ? "s" : ""}` : "";
  $("#tpl-list").replaceChildren(...(list.length
    ? list.map((t, i) => (t.id === editing ? editor(t) : card(t, i)))
    : [h("p", { class: "muted small", style: "margin:0" }, "No templates yet. Add the first one.")]));
  $("#tpl-editor-slot").replaceChildren(...(editing === "new" ? [editor(null)] : []));
  $("#btn-add-tpl").hidden = editing !== null;
  const focus = document.querySelector(".tpl-editor input");
  if (focus && force) focus.focus();
}

function card(t, i) {
  const n = t.text.length;
  return h("div", { class: "tpl" },
    h("div", { class: "row" },
      h("strong", { class: "grow truncate" }, `${i + 1}. ${t.name}`),
      h("span", { class: `count${n > NOTE_LIMIT ? " over" : ""}`, title: n > NOTE_LIMIT ? "Longer than a LinkedIn invitation note allows" : "" }, `${n} chars`),
      h("button", { class: "small", onclick: () => { editing = t.id; renderTemplates(current.templates || [], true); } }, "Edit"),
      h("button", {
        class: "small danger",
        onclick: () => confirm(`Delete the template "${t.name}"?`) && send("deleteTemplate", { id: t.id }).catch(() => {}),
      }, "Delete")),
    h("p", { class: "tpl-text" }, t.text));
}

function editor(t) {
  const name = h("input", { type: "text", maxlength: "80", placeholder: "e.g. Intro note", value: t?.name || "" });
  const text = h("textarea", { placeholder: "Hi, I came across your profile and…" });
  text.value = t?.text || "";
  const count = h("span", { class: "count" });
  const updateCount = () => {
    const n = text.value.length;
    count.textContent = `${n}/${NOTE_LIMIT}${n > NOTE_LIMIT ? " · too long for an invitation note" : ""}`;
    count.className = `count${n > NOTE_LIMIT ? " over" : ""}`;
  };
  text.addEventListener("input", updateCount);
  updateCount();

  const cancel = () => { editing = null; renderTemplates(current.templates || [], true); };
  const save = async () => {
    try {
      await send("saveTemplate", { id: t?.id, name: name.value, text: text.value });
      toast(t ? "Template updated" : "Template added");
      editing = null;
      renderTemplates(current.templates || [], true);
    } catch { /* toast shown by send() */ }
  };
  const box = h("div", { class: "tpl-editor" },
    h("label", { class: "field" }, h("span", {}, "Name"), name),
    h("label", { class: "field" }, h("span", {}, "Message"), text),
    h("div", { class: "row" },
      count,
      h("span", { class: "grow" }),
      h("button", { type: "button", onclick: cancel }, "Cancel"),
      h("button", { type: "button", class: "primary", onclick: save }, t ? "Save" : "Add")));
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") cancel();
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save();
  });
  return box;
}

watchState((s) => {
  current = s;
  if (!filled && s.server) {
    $("#name").value = s.name || "";
    $("#label").value = s.label || "";
    $("#server").value = s.server;
    $("#workspace").value = s.workspace;
    filled = true;
  }
  const reg = s.reg || { phase: "unregistered" };
  renderTemplates(s.templates || []);
  renderSecrets(s);
  renderAgent(s);
  renderToday(s);
  $("#status").replaceChildren(pill(s));
  $("#steps").replaceChildren(stepList(s));
  $("#reg-msg").textContent = reg.message ? `Server: ${reg.message}` : "";
  $("#btn-register").disabled = reg.phase === "sending";
  $("#btn-register").textContent = reg.phase === "sending" ? "Sending…" : reg.phase === "unregistered" || reg.phase === "declined" || reg.phase === "error" ? "Register" : "Register again";
  $("#btn-recheck").disabled = !(reg.phase === "pending" || reg.phase === "approved");
  $("#fp").classList.toggle("hidden", !(reg.fingerprint && reg.phase === "pending"));
  $("#fp-code").textContent = reg.fingerprint || "";

  const ch = s.channel || {};
  const run = s.run || {};
  const q = s.queue || [];
  const kv = [
    ["Server", `${s.server || ""}/${s.workspace || ""}`],
    ["Connection", s.conn?.ok == null ? "Not contacted yet" : s.conn.ok ? `OK (${ago(s.conn.at) || "now"})` : `Unreachable: ${s.conn.message} (${ago(s.conn.at)})`],
    ["Registration", `${REG_TEXT[reg.phase] || reg.phase}${reg.at ? ` · ${ago(reg.at)}` : ""}`],
    ["Name", s.name || "—"],
    ["Worker id", reg.workerId ? h("code", {}, mask(reg.workerId)) : "—"],
    ["Channel", ch.phase === "allocated" ? (ch.names || []).join(", ") : `${CHANNEL_TEXT[ch.phase] || "—"}${ch.message ? ` · ${ch.message}` : ""}`],
    ["Run state", `${MODE_TEXT[run.mode || "stopped"]}${run.at ? ` · since ${ago(run.at)}` : ""}`],
    ["Linked tab", s.tabId != null ? `${s.tabTitle || "(untitled)"} — ${s.tabUrl}` : "None"],
    ["Tasks held", `${q.length}${q.length ? ` (${count(q, "queued")} queued, ${count(q, "working")} working, ${count(q, "waiting")} waiting)` : ""}`],
    ["Batch", s.batch ? `${s.batch.got}/${s.batch.target} · ${s.batch.state}${s.batch.at ? ` · ${ago(s.batch.at)}` : ""}` : "—"],
    ["Lessons", String((s.lessons || []).length)],
  ];
  $("#monitor").replaceChildren(...kv.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  $("#log").replaceChildren(logView(s.log, 300));

  const raw = s.lastRaw || {};
  $("#raw").replaceChildren(...(Object.keys(raw).length
    ? Object.entries(raw).map(([k, v]) => h("div", { style: "margin-top:8px" },
      h("strong", {}, k), h("span", { class: "muted small" }, ` · ${ago(v.at)}`),
      h("pre", { class: "raw" }, JSON.stringify(redact(v.data), null, 2))))
    : [h("p", { class: "muted small", style: "margin-top:6px" }, "None yet.")]));
});

const count = (q, st) => q.filter((t) => t.status === st).length;
const mask = (id) => (id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : "••••");

// The worker id is a password; don't print it in the raw view.
function redact(d) {
  if (!d || typeof d !== "object") return d;
  return JSON.parse(JSON.stringify(d, (k, v) => (k === "worker_id" && typeof v === "string" ? mask(v) : v)));
}
