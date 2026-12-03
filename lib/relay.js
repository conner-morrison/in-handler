// Client for the relay server's worker endpoints (see /openapi.json on the server):
//   POST /{ws}/enrol            {name, label}      -> ticket (+ fingerprint)
//   GET  /{ws}/enrol/{ticket}?wait=N               -> pending | approved (worker_id) | 404 declined/expired
//   GET  /{ws}/messages?wait=N&limit=N  Bearer id  -> work from the channels this worker is in
//   POST /{ws}/ack      {channel, seq}  Bearer id
//   POST /{ws}/publish  {channel, body, id?} Bearer id

export class RelayError extends Error {
  constructor(status, data, message) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function call(cfg, method, path, { token, body, signal, timeoutMs = 15000 } = {}) {
  const url = `${cfg.server.replace(/\/+$/, "")}/${encodeURIComponent(cfg.workspace)}${path}`;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);

  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      cache: "no-store",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new RelayError(0, null, e?.name === "TimeoutError" ? "Server did not answer in time" : `Cannot reach server (${e?.message || e})`);
  }

  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = typeof data?.detail === "string" ? data.detail
      : Array.isArray(data?.detail) ? data.detail.map((d) => d.msg).join("; ") : "";
    throw new RelayError(res.status, data, data?.message || detail || `HTTP ${res.status}`);
  }
  if (data === null) throw new RelayError(res.status, null, "Server answered with something that is not JSON");
  return data;
}

// --- reading the server's answers ------------------------------------------
// The response bodies are untyped in the schema, so read them tolerantly and
// keep the raw answer visible in Settings > Monitor.

export function readEnrol(d) {
  return {
    ticket: d.ticket ?? d.ref ?? null,
    fingerprint: d.fingerprint ?? null,
    status: String(d.status ?? "pending"),
    message: d.message ?? "",
  };
}

export function readEnrolled(d) {
  const status = String(d.status ?? "").toLowerCase();
  const workerId = d.worker_id ?? ((/approv|regist|accept/.test(status)) ? (d.id ?? d.token ?? null) : null);
  let phase = "pending";
  if (workerId) phase = "approved";
  else if (/declin|reject|refus/.test(status)) phase = "declined";
  return { phase, workerId, name: d.name ?? null, status, message: d.message ?? "" };
}

export function readMessages(d) {
  const msgs = Array.isArray(d) ? d
    : Array.isArray(d.messages) ? d.messages
    : Array.isArray(d.items) ? d.items : [];
  let chans = d.channels;
  if (chans && !Array.isArray(chans) && typeof chans === "object") chans = Object.keys(chans);
  let channelsKnown = Array.isArray(chans);
  chans = (Array.isArray(chans) ? chans : [])
    .map((c) => (typeof c === "string" ? c : c?.name ?? c?.channel))
    .filter(Boolean);
  for (const m of msgs) if (m?.channel && !chans.includes(m.channel)) chans.push(m.channel);
  if (chans.length) channelsKnown = true;
  // The server announces membership changes once, as notices:
  //   {kind: "joined", channel, message: "added to #X"}; leaving is read the same way.
  const notices = Array.isArray(d.notices) ? d.notices : [];
  const joined = [], left = [];
  for (const n of notices) {
    if (!n?.channel) continue;
    const kind = String(n.kind || "").toLowerCase();
    if (/join|add/.test(kind)) joined.push(n.channel);
    else if (/left|leave|remov|kick|delet/.test(kind)) left.push(n.channel);
  }
  return {
    messages: msgs,
    channels: chans,
    channelsKnown,
    notices,
    joined,
    left,
    status: String(d.status ?? ""),
    message: d.message ?? "",
  };
}
