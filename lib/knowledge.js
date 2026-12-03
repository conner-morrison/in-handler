// The extension's knowledge base: knowledge/*.json, bundled with the extension.
// Each entry describes a kind of page (how it looks, where things are, pitfalls).

let cache = null;

async function readJson(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  if (!res.ok) throw new Error(`Cannot read ${path}`);
  return res.json();
}

export async function loadKnowledge() {
  if (cache) return cache;
  const index = await readJson("knowledge/index.json");
  const entries = {};
  for (const e of index.entries) entries[e.id] = { ...e, data: await readJson(`knowledge/${e.file}`) };
  cache = {
    entries,
    get: (id) => entries[id]?.data ?? null,
    // The entry whose URL pattern matches, or null.
    forUrl: (url) => Object.values(entries).find((e) => new RegExp(e.matches).test(url || ""))?.data ?? null,
  };
  return cache;
}
