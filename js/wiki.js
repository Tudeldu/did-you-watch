// Poster + short plot from the Wikipedia REST API (no key, CORS enabled), cached locally.

const CACHE_KEY = 'did-you-watch.wiki';
const MAX = 600;
let cache;
try { cache = JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { cache = {}; }
const inflight = new Map();

function persist() {
  const keys = Object.keys(cache);
  if (keys.length > MAX) keys.sort((a, b) => cache[a].at - cache[b].at).slice(0, keys.length - MAX).forEach((k) => delete cache[k]);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* quota: ignore */ }
}

export function wikiTitle(m) { return m.w || m.t; }

export function getSummary(m) {
  const title = wikiTitle(m);
  if (cache[m.id]) return Promise.resolve(cache[m.id]);
  if (inflight.has(m.id)) return inflight.get(m.id);
  const p = fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      const entry = {
        at: Date.now(),
        img: j?.thumbnail?.source?.replace(/\?.*$/, '') || null,
        text: j?.extract || '',
      };
      cache[m.id] = entry; persist();
      return entry;
    })
    .catch(() => ({ img: null, text: '' }))
    .finally(() => inflight.delete(m.id));
  inflight.set(m.id, p);
  return p;
}

export function cachedSummary(m) { return cache[m.id] || null; }
