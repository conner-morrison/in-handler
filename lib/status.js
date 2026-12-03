// One place that turns stored state into what the user sees. Used by the
// service worker (badge) and both pages.
import { activeWindow, nextWindow, fmt } from "./schedule.js";

export const REG_TEXT = {
  unregistered: "Not registered",
  sending: "Sending registration…",
  pending: "Waiting for server approval",
  approved: "Approved",
  declined: "Declined or expired",
  error: "Registration failed",
};

export const CHANNEL_TEXT = {
  unknown: "Not checked yet",
  waiting: "Waiting for a channel",
  allocated: "Channel allocated",
};

export const MODE_TEXT = {
  stopped: "Stopped",
  running: "Running",
  paused: "Paused",
  teaching: "Teaching",
};

export function isReady(s) {
  return s.reg?.phase === "approved" && s.channel?.phase === "allocated";
}

// { key, text, tone } tone: idle | wait | ok | run | teach | warn | bad
export function overall(s) {
  const reg = s.reg?.phase || "unregistered";
  if (reg === "unregistered") return { key: "unregistered", text: "Not registered", tone: "idle", badge: "!" };
  if (reg === "sending" || reg === "pending") return { key: "pending", text: REG_TEXT[reg], tone: "wait", badge: "…" };
  if (reg === "declined" || reg === "error") return { key: reg, text: REG_TEXT[reg], tone: "bad", badge: "x" };
  if (s.channel?.phase !== "allocated") return { key: "channel", text: "Waiting for a channel", tone: "wait", badge: "…" };
  if (s.conn?.ok === false) return { key: "offline", text: "Server unreachable", tone: "bad", badge: "x" };
  const mode = s.run?.mode || "stopped";
  if (mode === "running") {
    const day = s.day;
    if (day && (day.sent || 0) >= day.limit) return { key: "limit", text: "Daily limit reached", tone: "ok", badge: "MAX" };
    if (day && !activeWindow(day) && !s.runOverride) {
      const next = nextWindow(day);
      return { key: "idle", text: next ? `Idle until ${fmt(next.start)} ET` : "Idle until tomorrow", tone: "ok", badge: "Zz" };
    }
    return { key: "running", text: "Running", tone: "run", badge: "RUN" };
  }
  if (mode === "teaching") return { key: "teaching", text: "Teaching", tone: "teach", badge: "T" };
  if (mode === "paused") return { key: "paused", text: "Paused", tone: "warn", badge: "II" };
  return { key: "ready", text: "Ready", tone: "ok", badge: "" };
}

// Which buttons may be pressed now, and why not.
export function controls(s) {
  const ready = isReady(s);
  const linked = s.tabId != null;
  const mode = s.run?.mode || "stopped";
  const why = !ready ? overall(s).text : !linked ? "Link a tab first" : "";
  return {
    link: { on: mode === "stopped" || mode === "paused", why: "Stop first to link another tab" },
    run: { on: ready && linked && mode === "stopped", why: why || "Already active" },
    teach: { on: ready && linked && mode === "stopped", why: why || "Already active" },
    pause: { on: mode === "running" || mode === "teaching", why: "Nothing to pause" },
    resume: { on: mode === "paused" && ready && linked, why: mode !== "paused" ? "Not paused" : why },
    stop: { on: mode !== "stopped", why: "Already stopped" },
  };
}
