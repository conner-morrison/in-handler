// Agent mode: Claude works the linked tab step by step, the way Claude in
// Chrome does. Each turn it gets a screenshot, picks ONE action (a tool call),
// the user approves it (depending on the approval setting), the extension
// carries it out, and a new screenshot goes back. The page is only ever seen
// through screenshots; nothing is read from it.

import { CLAUDE_API, CLAUDE_MODEL, claudeHeaders } from "./notify.js";
import { prepare } from "./vision.js";

const MAX_STEPS = 25;

export const AGENT_TOOLS = [
  {
    name: "click",
    description: "Left-click at a point of the current screenshot. Use the center of the thing to click.",
    strict: true,
    input_schema: {
      type: "object", additionalProperties: false, required: ["x", "y", "w", "h", "target", "sends"],
      properties: {
        x: { type: "number", description: "x in screenshot pixels" },
        y: { type: "number", description: "y in screenshot pixels" },
        w: { type: "number", description: "width of the element being clicked, in screenshot pixels" },
        h: { type: "number", description: "height of the element being clicked, in screenshot pixels" },
        target: { type: "string", description: "What you are clicking, e.g. 'More button in the intro card'" },
        sends: { type: "boolean", description: "true if this click sends an invitation or a message" },
      },
    },
  },
  {
    name: "paste_message",
    description: "Paste the prepared invitation note into the focused text box, all at once. Click the note box first. You cannot write or change the text.",
    strict: true,
    input_schema: { type: "object", additionalProperties: false, required: [], properties: {} },
  },
  {
    name: "press_key",
    description: "Press one key.",
    strict: true,
    input_schema: {
      type: "object", additionalProperties: false, required: ["key"],
      properties: { key: { type: "string", enum: ["Escape", "Enter", "Tab"] } },
    },
  },
  {
    name: "scroll",
    description: "Scroll the page with the mouse wheel at a point.",
    strict: true,
    input_schema: {
      type: "object", additionalProperties: false, required: ["x", "y", "direction", "pixels"],
      properties: {
        x: { type: "number" }, y: { type: "number" },
        direction: { type: "string", enum: ["up", "down"] },
        pixels: { type: "integer", description: "100 to 1500" },
      },
    },
  },
  {
    name: "wait",
    description: "Wait for the page to finish loading or updating, then get a new screenshot.",
    strict: true,
    input_schema: {
      type: "object", additionalProperties: false, required: ["seconds"],
      properties: { seconds: { type: "integer", description: "1 to 5" } },
    },
  },
  {
    name: "finish",
    description: "End the task and report how it ended.",
    strict: true,
    input_schema: {
      type: "object", additionalProperties: false, required: ["status", "detail"],
      properties: {
        status: { type: "string", enum: ["sent", "skipped_connected", "skipped_pending", "skipped_email", "skipped_not_found", "premium_out", "error"] },
        detail: { type: "string", description: "One sentence: what you saw that proves this status" },
      },
    },
  },
];

async function callClaude(apiKey, body, signal) {
  const signals = [AbortSignal.timeout(120000)];
  if (signal) signals.push(signal);
  let res;
  try {
    res = await fetch(`${CLAUDE_API}/v1/messages`, {
      method: "POST",
      headers: { ...claudeHeaders(apiKey), "anthropic-beta": "server-side-fallback-2026-07-01" },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`Cannot reach the Claude API (${e?.message || e})`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Agent request failed: ${data?.error?.message || `HTTP ${res.status}`}`);
  if (data.stop_reason === "refusal") throw new Error(`Agent declined (${data.stop_details?.category || "refusal"})`);
  return data;
}

// Runs the agent until it calls finish (or fails).
//   system, task       instructions and the task text
//   shoot()            -> { dataUrl, dpr }  current screenshot
//   act(name, input)   carries out an action (coordinates already in page pixels);
//                      returns a short text for the agent, or throws
//   onStep(info)       progress callback (for the log)
// Returns { status, detail, steps, usage }.
export async function runAgent({ apiKey, system, task, shoot, act, onStep, signal }) {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
  let shot = await snapshot(shoot);
  const messages = [{ role: "user", content: [shot.block, { type: "text", text: task }] }];
  let nudges = 0;

  for (let step = 1; step <= MAX_STEPS; step++) {
    if (signal?.aborted) throw new Error("Stopped");
    const data = await callClaude(apiKey, {
      model: CLAUDE_MODEL,
      max_tokens: 4000,
      system,
      tools: AGENT_TOOLS,
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" }, // the conversation is resent every step: cache it
      fallbacks: "default",
      messages,
    }, signal);
    usage.calls++;
    usage.input += data.usage?.input_tokens || 0;
    usage.output += data.usage?.output_tokens || 0;
    usage.cacheRead += data.usage?.cache_read_input_tokens || 0;
    usage.cacheWrite += data.usage?.cache_creation_input_tokens || 0;
    messages.push({ role: "assistant", content: data.content });

    const said = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
    const call = (data.content || []).find((b) => b.type === "tool_use");
    if (!call) {
      if (data.stop_reason === "max_tokens" || ++nudges > 2) throw new Error("The agent stopped without finishing");
      messages.push({ role: "user", content: [{ type: "text", text: "Continue: take the next action with a tool, or call finish." }] });
      continue;
    }

    if (call.name === "finish") {
      await onStep?.({ step, tool: "finish", input: call.input, said });
      return { ...call.input, steps: step, usage };
    }

    // Screenshot pixels -> page pixels for anything with coordinates.
    const input = { ...call.input };
    if (typeof input.x === "number") {
      input.x = Math.round(input.x / shot.scale / shot.dpr);
      input.y = Math.round(input.y / shot.scale / shot.dpr);
    }
    if (typeof input.w === "number") input.w = Math.round(input.w / shot.scale / shot.dpr);
    if (typeof input.h === "number") input.h = Math.round(input.h / shot.scale / shot.dpr);
    await onStep?.({ step, tool: call.name, input, said });

    let resultText, isError = false;
    try {
      resultText = (await act(call.name, input, said)) || "Done.";
    } catch (e) {
      if (signal?.aborted) throw e;
      resultText = e?.message || String(e);
      isError = true;
    }
    if (call.name !== "wait") await new Promise((r) => setTimeout(r, 600)); // let the page react
    shot = await snapshot(shoot);
    messages.push({
      role: "user",
      content: [{
        type: "tool_result", tool_use_id: call.id, is_error: isError,
        content: [{ type: "text", text: resultText }, shot.block],
      }],
    });
  }
  throw new Error(`The agent used ${MAX_STEPS} steps without finishing`);
}

async function snapshot(shoot) {
  const { dataUrl, dpr } = await shoot();
  const img = await prepare(dataUrl, dpr || 1);
  return {
    dpr: dpr || 1,
    scale: img.scale,
    block: { type: "image", source: { type: "base64", media_type: "image/png", data: img.base64 } },
  };
}
