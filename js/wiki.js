// Posters + short plots from Wikipedia (no key, CORS via origin=*), cached in localStorage.
//
// Speed: Wikipedia answers in ~0.6-1.7 s per request, so we never fetch one film at a time.
// `prefetch(movies)` fetches up to 20 films per request (filename of the infobox image + intro),
// and `preloadImages` warms the browser cache, so the next card's poster is ready when it shows.

const CACHE_KEY = 'did-you-watch.wiki.v2';
const MAX = 900;
const BATCH = 20; // the extracts API returns at most 20 intros per request
let cache;
try { cache = JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { cache = {}; }
try { localStorage.removeItem('did-you-watch.wiki'); } catch { /* old v1 cache */ }
const inflight = new Map(); // movie id -> promise

let persistTimer;
function persist() { // debounced: stringifying the cache on every response causes jank
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const keys = Object.keys(cache);
    if (keys.length > MAX) keys.sort((a, b) => cache[a].at - cache[b].at).slice(0, keys.length - MAX).forEach((k) => delete cache[k]);
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* quota: ignore */ }
  }, 1500);
}

export function wikiTitle(m) { return m.w || m.t; }
export function cachedSummary(m) { return cache[m.id] || null; }
export const hasSummary = (m) => !!cache[m.id];

// Non-free posters live on en.wikipedia, at a path derived from the MD5 of the file name.
function imageUrl(file, free) {
  if (!file) return null;
  if (free) return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=400`;
  const h = md5(file);
  return `https://upload.wikimedia.org/wikipedia/en/${h[0]}/${h.slice(0, 2)}/${encodeURIComponent(file)}`;
}

async function fetchBatch(movies) {
  const titles = movies.map(wikiTitle);
  const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', origin: '*', redirects: '1',
    prop: 'pageprops|extracts', ppprop: 'page_image|page_image_free',
    exintro: '1', explaintext: '1', exsentences: '4', exlimit: String(BATCH),
    titles: titles.join('|'),
  });
  const j = await fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const q = j?.query || {};
  const hop = (list, t) => list?.find((x) => x.from === t)?.to || t;
  const pages = new Map((q.pages || []).map((p) => [p.title, p]));
  const at = Date.now();
  movies.forEach((m, i) => {
    const p = pages.get(hop(q.redirects, hop(q.normalized, titles[i])));
    const free = p?.pageprops?.page_image_free;
    const file = free || p?.pageprops?.page_image;
    // on failure, cache an empty entry only if the request itself worked (avoid caching outages)
    if (p || j) cache[m.id] = { at, img: imageUrl(file, !!free && file === free), text: (p?.extract || '').replace(/\s+/g, ' ').trim() };
  });
  persist();
}

/** Fetch summaries for all `movies` not cached yet, in batches of 20. */
export function prefetch(movies) {
  const todo = [...new Set(movies)].filter((m) => m && !cache[m.id] && !inflight.has(m.id));
  const jobs = [];
  for (let i = 0; i < todo.length; i += BATCH) {
    const chunk = todo.slice(i, i + BATCH);
    const p = fetchBatch(chunk).finally(() => chunk.forEach((m) => inflight.delete(m.id)));
    chunk.forEach((m) => inflight.set(m.id, p));
    jobs.push(p);
  }
  return Promise.all(jobs);
}

export async function getSummary(m) {
  if (cache[m.id]) return cache[m.id];
  await (inflight.get(m.id) || prefetch([m]));
  return cache[m.id] || { img: null, text: '' };
}

const warmed = new Set();
/** Download poster images into the browser cache. */
export function preloadImages(movies) {
  movies.forEach((m) => {
    const src = cache[m.id]?.img;
    if (src && !warmed.has(src)) { warmed.add(src); const im = new Image(); im.decoding = 'async'; im.src = src; }
  });
}

// ---------------------------------------------------------------- md5 (for Wikimedia file paths)
function md5(str) {
  const bytes = new TextEncoder().encode(str);
  const n = ((bytes.length + 8) >> 6) + 1;
  const w = new Uint32Array(n * 16);
  bytes.forEach((b, i) => { w[i >> 2] |= b << ((i % 4) * 8); });
  w[bytes.length >> 2] |= 0x80 << ((bytes.length % 4) * 8);
  w[n * 16 - 2] = bytes.length * 8;
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let o = 0; o < w.length; o += 16) {
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const s = S[(i >> 4) * 4 + (i % 4)];
      const x = (a + f + K[i] + w[o + g]) >>> 0;
      [a, d, c] = [d, c, b];
      b = (b + ((x << s) | (x >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0].map((v) => [0, 8, 16, 24].map((s) => ((v >>> s) & 255).toString(16).padStart(2, '0')).join('')).join('');
}
