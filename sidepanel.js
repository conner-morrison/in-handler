import { $, h, send, toast, watchState, pill, logView, describeStep, ago } from "./lib/ui.js";
import { controls, isReady, overall } from "./lib/status.js";
import { fmt, activeWindow, nextCheck } from "./lib/schedule.js";

const BUTTONS = ["run", "teach", "pause", "resume", "stop"];

for (const b of BUTTONS) {
  $(`#btn-${b}`).addEventListener("click", () => send(b).catch(() => {}));
}

$("#btn-link").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return toast("No active tab found");
  send("link", { tabId: tab.id }).catch(() => {});
});
$("#btn-unlink").addEventListener("click", () => send("unlink").catch(() => {}));
$("#btn-focus").addEventListener("click", () => send("focusTab").catch(() => {}));
$("#btn-settings-top").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("#btn-clear-log").addEventListener("click", () => send("clearLog").catch(() => {}));
let approvalId = null;
$("#btn-approve").addEventListener("click", () => approvalId && send("approve", { id: approvalId }).catch(() => {}));
$("#btn-approve-all").addEventListener("click", () => approvalId && send("approve", { id: approvalId, all: true }).catch(() => {}));
$("#btn-reject").addEventListener("click", () => {
  if (!approvalId) return;
  send("reject", { id: approvalId, note: $("#reject-note").value }).then(() => { $("#reject-note").value = ""; }).catch(() => {});
});$("#btn-clear-queue").addEventListener("click", () => {
  if (confirm("Remove every lead from the queue?\n\nThey are not marked done on the server. The next Run fetches a new batch of 6-10.")) {
    send("forgetQueue").catch(() => {});
  }
});

const addNote = () => {
  const text = $("#note").value.trim();
  if (!text) return;
  send("note", { text }).then(() => { $("#note").value = ""; }).catch(() => {});
};
$("#btn-note").addEventListener("click", addNote);
$("#note").addEventListener("keydown", (e) => { if (e.key === "Enter") addNote(); });

watchState((s) => {
  const mode = s.run?.mode || "stopped";
  $("#who").textContent = `v${chrome.runtime.getManifest().version} · ${s.name ? `${s.name} · ${s.workspace || ""}` : "Not registered"}`;
  $("#status").replaceChildren(pill(s));

  // Agent approval
  const ap = s.approval;
  approvalId = ap?.id || null;
  const apCard = $("#approval-card");
  apCard.classList.toggle("hidden", !ap);
  apCard.classList.toggle("sends", !!ap?.sends);
  if (ap) {
    $("#approval-lead").textContent = `${ap.lead} · ${ago(ap.at)}`;
    $("#approval-action").textContent = (ap.sends ? "⚠️ Sends: " : "") + ap.action;
    $("#approval-reason").textContent = ap.reason ? `Agent: ${ap.reason}` : "";
  }

  // Registration lives only in Settings. Here: the channel, once there is one.
  const gate = $("#gate");
  const fill = (...kids) => gate.replaceChildren(...kids.filter(Boolean));
  gate.classList.toggle("hidden", !isReady(s));
  if (isReady(s)) {
    fill(
      h("div", { class: "row" },
        h("div", { class: "grow" },
          h("div", { class: "small muted" }, "Channel"),
          h("strong", {}, (s.channel?.names || []).join(", "))),
        s.conn?.ok === false ? h("span", { class: "pill tone-bad" }, "Server unreachable") : h("span", { class: "pill tone-ok" }, "Connected")),
      s.conn?.ok === false ? h("p", { class: "notice bad small", style: "margin-top:8px" }, s.conn.message) : null);
  }

  // Today's plan (Eastern time)
  const day = s.day;
  $("#today-card").classList.toggle("hidden", !day);
  if (day) {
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

  // Linked tab
  const linked = s.tabId != null;
  $("#tab-title").textContent = linked ? (s.tabTitle || "(untitled)") : "No tab linked";
  $("#tab-url").textContent = linked ? s.tabUrl : "Open the page to work on, then press Link this tab.";
  $("#btn-unlink").classList.toggle("hidden", !linked);
  $("#btn-focus").classList.toggle("hidden", !linked);
  const c = controls(s);
  $("#btn-link").disabled = !c.link.on;
  $("#btn-link").textContent = linked ? "Link this tab instead" : "Link this tab";
  $("#btn-link").title = c.link.on ? "" : c.link.why;

  // Teach bridge (Claude drives the extension while teaching)
  const br = s.bridge;
  const bs = $("#bridge-status");
  if (bs) {
    bs.className = `pill tone-${mode !== "teaching" ? "idle" : br?.ok ? "teach" : "warn"}`;
    bs.textContent = mode !== "teaching" ? "Bridge off" : br?.ok ? (br.busy ? `Claude: ${br.busy}` : "Claude connected") : "Waiting for Claude";
  }

  // Controls
  for (const b of BUTTONS) {
    const el = $(`#btn-${b}`);
    el.disabled = !c[b].on;
    el.title = c[b].on ? "" : c[b].why;
  }
  $("#btn-run").classList.toggle("on", mode === "running");
  $("#btn-teach").classList.toggle("on", mode === "teaching");
  $("#btn-pause").classList.toggle("on", mode === "paused");
  $("#why").textContent = !c.run.on && mode === "stopped" ? c.run.why
    : mode === "paused" ? `Paused ${ago(s.run.at)} (was ${s.run.prev || "running"})`
    : mode !== "stopped" ? `${overall(s).text} since ${ago(s.run.at)}` : "";

  // Teach
  const rec = s.recording;
  $("#teach-card").classList.toggle("hidden", !rec);
  if (rec) {
    $("#teach-count").textContent = `(${rec.steps.length} steps${mode === "paused" ? ", paused" : ""})`;
    $("#teach-steps").replaceChildren(...(rec.steps.length
      ? rec.steps.slice().reverse().map((st, i) => h("div", { class: "item" }, h("span", { class: "muted" }, `${rec.steps.length - i}. `), describeStep(st)))
      : [h("div", { class: "muted small" }, "Waiting for your first action in the linked tab…")]));
    $("#note").disabled = mode !== "teaching";
    $("#btn-note").disabled = mode !== "teaching";
  }

  // Queue
  const q = s.queue || [];
  $("#btn-clear-queue").classList.toggle("hidden", !q.length);
  const b = s.batch;
  $("#queue-count").textContent = b?.state === "fetching" ? `Fetching batch: ${b.got}/${b.target}`
    : q.length ? `${q.length} in queue · next batch when all are handled` : "";
  $("#queue").replaceChildren(...(q.length
    ? q.slice().reverse().map((t) => h("div", { class: "item" },
      h("div", { class: "row" },
        h("strong", { class: "grow truncate" }, preview(t.body)),
        h("span", { class: `pill tone-${t.status === "working" ? "run" : t.status === "waiting" ? "warn" : "idle"}` }, t.status)),
      h("div", { class: "muted small" }, `#${t.channel} · seq ${t.seq} · ${ago(t.receivedAt)}${t.note ? ` · ${t.note}` : ""}`)))
    : [h("div", { class: "muted small" }, mode === "running" ? "Waiting for leads from the channel…" : "No leads. A batch of 6–10 is fetched when you press Run.")]));

  // Lessons
  const lessons = s.lessons || [];
  $("#lessons").replaceChildren(...(lessons.length
    ? lessons.slice().reverse().map((l) => h("div", { class: "item row" },
      h("div", { class: "grow" },
        h("strong", {}, l.name), " ",
        h("span", { class: "muted small" }, `${l.steps.length} steps · ${ago(l.createdAt)}`)),
      h("button", { class: "small", title: "Download as JSON", onclick: () => download(l) }, "Export"),
      h("button", { class: "small danger", onclick: () => confirm(`Delete ${l.name}?`) && send("deleteLesson", { id: l.id }) }, "Delete")))
    : [h("div", { class: "muted small" }, "Nothing taught yet. Press Teach, do the task in the linked tab, then Stop.")]));

  $("#log").replaceChildren(logView(s.log, 80));
});

function preview(body) {
  if (body == null) return "(empty)";
  if (typeof body === "string") return body.slice(0, 120);
  const who = [body.first_name, body.last_name].filter(Boolean).join(" ");
  const main = body.title || body.name || who || body.text;
  const extra = body.url ? ` · ${body.url.replace(/^https?:\/\/(www\.)?/, "")}` : "";
  return ((main || JSON.stringify(body)) + (main ? extra : "")).toString().slice(0, 120);
}

function download(lesson) {
  const blob = new Blob([JSON.stringify(lesson, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `${lesson.name.replace(/\W+/g, "-")}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
