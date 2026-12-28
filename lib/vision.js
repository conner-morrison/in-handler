// Screenshot analysis with Claude: the only way the extension "sees" a page.
// Nothing is read from the page itself; a screenshot goes in, structured JSON
// (states and click positions) comes out.

import { CLAUDE_MODEL, postMessages } from "./notify.js";

const MAX_EDGE = 1568; // larger images are downscaled by the API anyway; do it here so coordinates map back exactly
// Images are sent at half the page's CSS size (a quarter of the pixels, so about a
// quarter of the image tokens), whatever the screen's device pixel ratio.
const IMAGE_SCALE = 0.5;
const MIN_EDGE = 640;  // a very narrow window is not shrunk below this, or text gets unreadable

// scale = sent image px / captured px. Callers map answers back with px / scale / dpr.
export async function prepare(dataUrl, dpr = 1) {
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const long = Math.max(bmp.width, bmp.height);
  let scale = IMAGE_SCALE / (dpr || 1);
  scale = Math.max(scale, MIN_EDGE / long);
  scale = Math.min(1, scale, MAX_EDGE / long);
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  let out = blob;
  if (scale < 1) {
    const canvas = new OffscreenCanvas(w, h);
    const g = canvas.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, w, h);
    out = await canvas.convertToBlob({ type: "image/png" });
  }
  bmp.close?.();
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { base64: btoa(bin), width: w, height: h, scale };
}

// Ask Claude about a screenshot.
//   prompt: what to look for (the knowledge base is folded in by the caller)
//   schema: JSON schema of the answer (objects need additionalProperties:false and required)
//   points: names of {x,y} fields in the answer to map back to page (CSS px) coordinates
// Returns { answer, usage }.
export async function analyze({ apiKey, dataUrl, dpr = 1, prompt, schema, points = [], signal, fast = false }) {
  if (!apiKey) throw new Error("No image analysis API key (Settings > Image analysis).");
  const img = await prepare(dataUrl, dpr);
  const body = {
    model: CLAUDE_MODEL,
    max_tokens: 4000,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    fallbacks: "default",
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: img.base64 } },
        {
          type: "text",
          text: `This is a screenshot of a browser tab, ${img.width}x${img.height} pixels. ` +
            `Give every position as the pixel at the CENTER of the thing, in this image's pixels (x from the left, y from the top).\n\n${prompt}`,
        },
      ],
    }],
  };
  const signals = [AbortSignal.timeout(90000)];
  if (signal) signals.push(signal);
  let res;
  try {
    res = await postMessages(apiKey, body, { signal: AbortSignal.any(signals), fast });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`Cannot reach the Claude API (${e?.message || e})`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Image analysis failed: ${data?.error?.message || `HTTP ${res.status}`}`);
  if (data.stop_reason === "refusal") throw new Error(`Image analysis declined (${data.stop_details?.category || "refusal"})`);
  if (data.stop_reason === "max_tokens") throw new Error("Image analysis answer was cut off");
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let answer;
  try { answer = JSON.parse(text); } catch { throw new Error("Image analysis returned something that is not JSON"); }

  // Image pixels -> page (CSS) pixels: undo our downscale, then the device pixel ratio.
  const toPage = (p) => (p && typeof p.x === "number" && typeof p.y === "number")
    ? {
        ...p,
        x: Math.round(p.x / img.scale / dpr),
        y: Math.round(p.y / img.scale / dpr),
        w: (typeof p.w === "number") ? Math.round(p.w / img.scale / dpr) : undefined,
        h: (typeof p.h === "number") ? Math.round(p.h / img.scale / dpr) : undefined,
      }
    : p;
  for (const k of points) if (answer[k]) answer[k] = toPage(answer[k]);
  return { answer, usage: data.usage };
}

// A tiny grey copy of a screenshot, to tell whether the page changed or is still moving.
const TW = 96, TH = 54;
export async function thumbprint(dataUrl) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const g = new OffscreenCanvas(TW, TH).getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "medium";
  g.drawImage(bmp, 0, 0, TW, TH);
  bmp.close?.();
  const d = g.getImageData(0, 0, TW, TH).data;
  const out = new Uint8Array(TW * TH);
  for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return out;
}
// Share of the picture (0-1) that differs between two thumbprints.
export function changed(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 10) n++;
  return n / a.length;
}

// Schema helper: where to click. Used when the answer's state already says whether it is there.
export const spot = (description) => ({
  type: "object", additionalProperties: false, required: ["x", "y", "w", "h"],
  description: `${description}: center x, y and size w, h in screenshot pixels; all 0 if it is not there`,
  properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
});

// Schema helper for a clickable target: found + position + element size.
export const target = (description) => ({
  type: "object",
  additionalProperties: false,
  required: ["found", "x", "y", "w", "h"],
  properties: {
    found: { type: "boolean", description: `Whether ${description} is visible` },
    x: { type: "number", description: "center x of the element in screenshot pixels" },
    y: { type: "number", description: "center y of the element in screenshot pixels" },
    w: { type: "number", description: "width of the element in screenshot pixels" },
    h: { type: "number", description: "height of the element in screenshot pixels" },
  },
});
