import { $, h, send, toast, watchState, pill, stepList, ago } from "./lib/ui.js";
import { isReady, REG_TEXT } from "./lib/status.js";
import { fmt, activeWindow, nextCheck, etToEpoch } from "./lib/schedule.js";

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
// Messages card folds; remember whether it was open.
const msgFold = $("#messages");
msgFold.open = localStorage.getItem("messagesOpen") !== "0";
msgFold.addEventListener("toggle", () => localStorage.setItem("messagesOpen", msgFold.open ? "1" : "0"));

let current = {};

// --- How leads are handled (engine + approval) -------------------------------------
let agentFilled = false;
$("#agent-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData($("#agent-form"));
  send("saveAgent", { engine: f.get("engine"), approval: f.get("approval"), withoutNote: f.has("withoutNote"), fastMode: f.has("fastMode") }).then(() => toast("Saved")).catch(() => {});
});
function renderAgent(s) {
  const a = s.agent || { engine: "agent", approval: "every" };
  if (!agentFilled && s.server) {
    for (const r of document.querySelectorAll('#agent-form input[name="engine"]')) r.checked = r.value === a.engine;
    for (const r of document.querySelectorAll('#agent-form input[name="approval"]')) r.checked = r.value === a.approval;
    $('#agent-form input[name="withoutNote"]').checked = !!a.withoutNote;
    $('#agent-form input[name="fastMode"]').checked = !!a.fastMode;
    agentFilled = true;
  }
  const label = (a.engine === "agent" ? `Agent · ${{ every: "ask every action", send: "ask before sending", never: "no approval" }[a.approval]}` : "Taught procedure") + (a.withoutNote ? " · without a note" : " · with a note") + (a.fastMode ? " · fast" : "");
  $("#agent-status").replaceChildren(h("span", { class: `pill tone-${a.engine === "agent" ? "teach" : "idle"}` }, label));
}

// --- Today's plan (Eastern time): work windows, sent count, message checks -----------
function renderToday(s) {
  const day = s.day;
  $("#today-card").classList.toggle("hidden", !day);
  if (!day) return;
  const now = Date.now();
  const act = activeWindow(day, now);
  $("#today-date").textContent = `· ${day.date} ET`;
  $("#today-sent").textContent = `${day.sent || 0} / ${day.limit} sent`;
  $("#today-meter").style.width = `${Math.min(100, ((day.sent || 0) / day.limit) * 100)}%`;
  const stateOf = (w) => (act && w.start === act.start ? "now" : w.end <= now ? "done" : "later");

  // Timeline of the 07:00-23:00 ET day with the work windows on it.
  const d0 = etToEpoch(day.date, 7 * 60), d1 = etToEpoch(day.date, 23 * 60);
  const pct = (t) => `${Math.max(0, Math.min(100, ((t - d0) / (d1 - d0)) * 100))}%`;
  const segs = day.windows.map((w) => h("div", {
    class: `seg ${stateOf(w)}`, title: `${fmt(w.start)} – ${fmt(w.end)} ET (${w.minutes} min)`,
    style: `left:${pct(w.start)};width:calc(${pct(w.end)} - ${pct(w.start)})`,
  }));
  if (now > d0 && now < d1) segs.push(h("div", { class: "nowline", title: `Now ${fmt(now)} ET`, style: `left:${pct(now)}` }));
  $("#today-timeline").replaceChildren(...segs);

  $("#today-windows").replaceChildren(...day.windows.map((w) => {
    const state = stateOf(w);
    return h("span", { class: "win" },
      h("strong", {}, `${fmt(w.start)} – ${fmt(w.end)}`), h("span", { class: "muted" }, `${w.minutes} min`),
      h("span", { class: `pill tone-${state === "now" ? "run" : state === "done" ? "idle" : "wait"}` }, state === "now" ? "working" : state));
  }));
  const nc = nextCheck(day);
  const mc = s.msgCheck;
  const kv = [
    ["Next batch", s.nextFetchAt ? `${fmt(s.nextFetchAt)} ET` : (s.queue || []).length ? "after the queue is done" : "when a window opens"],
    ["Next message check", nc ? `${fmt(nc)} ET` : "tomorrow"],
    ["Last message check", mc ? `${fmt(mc.at)} ET · ${mc.newMessage ? `new from ${(mc.from || []).join(", ") || "someone"}` : mc.received ? `${mc.received} received your request` : "nothing new"}` : "—"],
  ];
  $("#today-kv").replaceChildren(...kv.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))));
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
    filled = true;
  }
  const reg = s.reg || { phase: "unregistered" };
  renderTemplates(s.templates || []);
  renderSecrets(s);
  renderAgent(s);
  renderToday(s);
  $("#status").replaceChildren(pill(s));
  // The step-by-step status only while registering; once done, the Register card says so.
  $("#status-card").classList.toggle("hidden", isReady(s));
  $("#steps").replaceChildren(stepList(s));
  const regTone = isReady(s) ? "ok" : reg.phase === "declined" || reg.phase === "error" ? "bad" : reg.phase === "unregistered" ? "idle" : "wait";
  const regText = isReady(s) ? `Registered as ${s.name}` : reg.phase === "approved" ? "Approved · waiting for a channel" : REG_TEXT[reg.phase] || reg.phase;
  $("#reg-status").replaceChildren(h("span", { class: `pill tone-${regTone}` }, regText));
  $("#reg-msg").textContent = reg.message ? `Server: ${reg.message}` : "";
  $("#btn-register").disabled = reg.phase === "sending";
  $("#btn-register").textContent = reg.phase === "sending" ? "Sending…" : reg.phase === "unregistered" || reg.phase === "declined" || reg.phase === "error" ? "Register" : "Register again";
  $("#btn-recheck").disabled = !(reg.phase === "pending" || reg.phase === "approved");
  $("#fp").classList.toggle("hidden", !(reg.fingerprint && reg.phase === "pending"));
  $("#fp-code").textContent = reg.fingerprint || "";

  renderAccount(s);
  renderQueue(s);
  renderLog(s);
});

// Registered summary inside the Registration card: name, channel, connection.
let lastReady = null;
function renderAccount(s) {
  const ready = isReady(s);
  const approved = s.reg?.phase === "approved";
  $("#reg-summary").classList.toggle("hidden", !approved);
  if (approved) {
    const ch = s.channel || {};
    const tile = (k, v, sub) => h("div", { class: "t" }, h("div", { class: "k" }, k), h("div", { class: "v" }, v), sub ? h("div", { class: "s", title: sub }, sub) : null);
    const off = s.conn?.ok === false;
    $("#reg-summary").replaceChildren(
      tile("Worker", s.name || "—", s.label || ""),
      tile("Channel", ch.phase === "allocated" ? (ch.names || []).join(", ") : h("span", { class: "pill tone-wait" }, "Waiting"),
        ch.phase === "allocated" ? "Leads come from this channel" : "A channel has not been assigned yet"),
      tile("Server", h("span", { class: `pill tone-${off ? "bad" : s.conn?.ok ? "ok" : "idle"}` }, off ? "Unreachable" : s.conn?.ok ? "Connected" : "Not contacted"),
        off ? s.conn.message : s.conn?.at ? `Checked ${ago(s.conn.at) || "just now"}` : ""));
  }
  // Fold the edit form away once everything is set up; open it while registering.
  if (ready !== lastReady) { $("#reg-edit").open = !ready; lastReady = ready; }
}

$("#btn-clear-queue").addEventListener("click", () => {
  if (confirm("Remove every lead from the queue?\n\nThey are not marked done on the server. The next Run fetches a new batch of 6-10.")) {
    send("forgetQueue").catch(() => {});
  }
});

function renderQueue(s) {
  const mode = s.run?.mode || "stopped";
  const q = s.queue || [];
  $("#btn-clear-queue").classList.toggle("hidden", !q.length);
  const b = s.batch;
  $("#queue-count").textContent = b?.state === "fetching" ? `Fetching batch: ${b.got}/${b.target}`
    : q.length ? `${q.length} in queue · next batch when all are handled` : "";
  $("#queue").replaceChildren(...(q.length
    ? q.slice().reverse().map((t) => h("div", { class: "q-item" },
      h("div", { class: "q-avatar" }, initials(t.body)),
      h("div", { class: "q-main" },
        h("strong", {}, preview(t.body)),
        h("div", { class: "muted" }, `#${t.channel} · seq ${t.seq} · ${ago(t.receivedAt)}${t.note ? ` · ${t.note}` : ""}`)),
      h("span", { class: `pill tone-${t.status === "working" ? "run" : t.status === "waiting" ? "warn" : "idle"}` }, t.status)))
    : [h("div", { class: "empty" }, mode === "running" ? "Waiting for leads from the channel…" : "No leads yet. A batch of 6–10 is fetched when you press Run.")]));
}

// --- Activity log download ---------------------------------------------------------
// Local time with the UTC offset, e.g. 2026-12-24 09:05:03.120 +02:00
function stamp(t) {
  const d = new Date(t);
  const off = -d.getTimezoneOffset();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)} `
    + `${off < 0 ? "-" : "+"}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

$("#btn-download-log").addEventListener("click", () => {
  const entries = current.log || [];
  if (!entries.length) return toast("The log is empty.");
  const now = Date.now();
  const lines = [
    `In-Handler v${chrome.runtime.getManifest().version} activity log`,
    `Exported ${stamp(now)}, ${entries.length} entries`,
    "",
    // Multi-line messages: continuation lines are indented.
    ...entries.map((e) => `${stamp(e.t)}  ${String(e.level).toUpperCase().padEnd(5)}  ${String(e.text).replace(/\r?\n/g, "\n    ")}`),
  ];
  const url = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" }));
  h("a", { href: url, download: `in-handler-${stamp(now).slice(0, 19).replace(" ", "_").replace(/:/g, "-")}.log` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

function renderLog(s) {
  const log = s.log || [];
  $("#btn-download-log").disabled = !log.length;
  $("#log-info").textContent = log.length
    ? `${log.length} entr${log.length > 1 ? "ies" : "y"} since ${new Date(log[0].t).toLocaleString()}` : "Nothing logged yet.";
}

function initials(body) {
  const b = body && typeof body === "object" ? body : {};
  const name = [b.first_name, b.last_name].filter(Boolean).join(" ") || b.name || "";
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "•";
}

// Highlight the sidebar link of the section in view.
const navLinks = [...document.querySelectorAll(".side a")];
const spy = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    for (const a of navLinks) a.classList.toggle("active", a.getAttribute("href") === `#${e.target.id}`);
  }
}, { rootMargin: "-90px 0px -60% 0px" });
document.querySelectorAll(".sec").forEach((sec) => spy.observe(sec));

function preview(body) {
  if (body == null) return "(empty)";
  if (typeof body === "string") return body.slice(0, 120);
  const who = [body.first_name, body.last_name].filter(Boolean).join(" ");
  const main = body.title || body.name || who || body.text;
  const extra = body.url ? ` · ${body.url.replace(/^https?:\/\/(www\.)?/, "")}` : "";
  return ((main || JSON.stringify(body)) + (main ? extra : "")).toString().slice(0, 120);
}
