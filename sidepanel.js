import { $, h, send, toast, watchState, pill, logView, describeStep, ago } from "./lib/ui.js";
import { controls, overall } from "./lib/status.js";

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

  $("#log").replaceChildren(logView(s.log, 80));
});
