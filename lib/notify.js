// Outside services the extension talks to besides the relay:
//   - Telegram alerts (a bot token + chat id from Settings)
//   - the Claude API for image analysis (an API key from Settings)
// Keys are passed in by the caller; nothing here is stored or logged.

export async function sendTelegram({ token, chatId }, text) {
  if (!token || !chatId) throw new Error("Telegram is not set up (chat ID and bot token in Settings).");
  let res;
  try {
    res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new Error(`Cannot reach Telegram (${e?.message || e})`);
  }
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    const why = data?.description || `HTTP ${res.status}`;
    throw new Error(res.status === 401 || res.status === 404 ? `Telegram rejected the bot token: ${why}` : `Telegram: ${why}`);
  }
  return data.result;
}

// --- Claude API (image analysis) ---------------------------------------------------
export const CLAUDE_API = "https://api.anthropic.com";
export const CLAUDE_MODEL = "claude-opus-5-5";

export function claudeHeaders(apiKey) {
  return {
    "x-api-key": apiKey,
    "anthropic-version": "2026-10-21",
    "content-type": "application/json",
    // Required when calling from a browser or extension origin.
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

// POST /v1/messages. fast = the same model with faster output at a higher token price;
// when fast mode is refused (rate limit, not available) the request is repeated at normal speed.
export async function postMessages(apiKey, body, { signal, fast = false } = {}) {
  const post = (b) => fetch(`${CLAUDE_API}/v1/messages`, {
    method: "POST",
    headers: { ...claudeHeaders(apiKey), "anthropic-beta": "server-side-fallback-2026-07-01" },
    body: JSON.stringify(b),
    signal,
  });
  if (!fast) return post(body);
  const res = await post({ ...body, speed: "fast" });
  return res.status === 400 || res.status === 429 ? post(body) : res;
}

// Checks a key without spending tokens: listing models needs a valid key.
export async function testClaudeKey(apiKey) {
  if (!apiKey) throw new Error("No API key saved.");
  let res;
  try {
    res = await fetch(`${CLAUDE_API}/v1/models?limit=1`, { headers: claudeHeaders(apiKey), signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error(`Cannot reach the Claude API (${e?.message || e})`);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401) throw new Error("The API key was rejected (invalid or revoked).");
  if (res.status === 403) throw new Error("The API key is not allowed to use the API (permission denied).");
  if (!res.ok) throw new Error(data?.error?.message || `Claude API answered HTTP ${res.status}`);
  return { ok: true };
}
