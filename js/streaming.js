// Movie streaming availability from TMDB (data by JustWatch), per country.
//
// TMDB needs an API key. The site is static, so a key in the repo would be public: instead you paste your own
// (free: themoviedb.org → Settings → API) and it stays in this browser's localStorage. Requests go straight
// from your browser to TMDB.
//
// For each service you pick we ask TMDB's "discover" endpoint for every movie that service streams in your
// country (20 per page, most popular first), then match them to the catalog by TMDB id. Cached for 3 days.

const KEY = 'did-you-watch.tmdb-key';
const API = 'https://api.themoviedb.org/3';
const DAY = 24 * 3600 * 1000;
const MAX_PAGES = 250; // 5,000 films per service is far more than any catalogue overlaps with ours

export const tmdbKey = {
  get: () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } },
  set: (k) => { try { k ? localStorage.setItem(KEY, k.trim()) : localStorage.removeItem(KEY); } catch { /* ignore */ } },
};

async function tmdb(path, params = {}) {
  const key = tmdbKey.get();
  if (!key) throw new Error('No TMDB key');
  const bearer = key.startsWith('eyJ'); // v4 "read access token" vs v3 "API key"
  const url = new URL(API + path);
  Object.entries({ ...params, ...(bearer ? {} : { api_key: key }) }).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, bearer ? { headers: { Authorization: `Bearer ${key}` } } : undefined);
  if (res.status === 401) throw new Error('TMDB didn’t accept that key.');
  if (!res.ok) throw new Error(`TMDB error ${res.status}`);
  return res.json();
}

function cached(name, maxAge, load) {
  const k = `did-you-watch.tmdb.${name}`;
  try {
    const c = JSON.parse(localStorage.getItem(k));
    if (c && Date.now() - c.at < maxAge) return Promise.resolve(c.data);
  } catch { /* ignore */ }
  return load().then((data) => { try { localStorage.setItem(k, JSON.stringify({ at: Date.now(), data })); } catch { /* quota */ } return data; });
}

/** Quick check that a key works (used when you paste one). */
export const testKey = () => tmdb('/configuration');

export function defaultRegion() {
  const m = (navigator.language || '').match(/-([A-Z]{2})$/i);
  return m ? m[1].toUpperCase() : 'US';
}

export const regions = () => cached('regions', 30 * DAY, () => tmdb('/watch/providers/regions')
  .then((j) => j.results.map((r) => ({ code: r.iso_3166_1, name: r.english_name })).sort((a, b) => a.name.localeCompare(b.name))));

/** Streaming services in a country, most prominent first. */
export const providers = (region) => cached(`providers.${region}`, 7 * DAY, () => tmdb('/watch/providers/movie', { watch_region: region })
  .then((j) => j.results
    .map((p) => ({ id: p.provider_id, name: p.provider_name, logo: p.logo_path, rank: p.display_priorities?.[region] ?? p.display_priority }))
    .sort((a, b) => a.rank - b.rank)));

export const logoUrl = (path) => (path ? `https://image.tmdb.org/t/p/w92${path}` : '');

/** TMDB ids of every movie the service streams (subscription, free or with ads) in the region. */
export function availability(region, providerId, onPage) {
  return cached(`avail.${region}.${providerId}`, 3 * DAY, async () => {
    const q = (page) => tmdb('/discover/movie', {
      watch_region: region, with_watch_providers: providerId, with_watch_monetization_types: 'flatrate|free|ads',
      sort_by: 'popularity.desc', include_adult: 'false', page,
    });
    const first = await q(1);
    const ids = first.results.map((r) => String(r.id));
    const pages = Math.min(first.total_pages, MAX_PAGES);
    for (let p = 2; p <= pages; p += 8) { // 8 requests at a time: TMDB allows ~40/s
      const batch = await Promise.all(Array.from({ length: Math.min(8, pages - p + 1) }, (_, i) => q(p + i).catch(() => ({ results: [] }))));
      batch.forEach((j) => j.results.forEach((r) => ids.push(String(r.id))));
      onPage?.(Math.min(p + 7, pages), pages);
    }
    return ids;
  }).then((ids) => new Set(ids));
}

/** Where one movie streams in a region (subscription, free, with ads): [{ name, logo }]. */
export function whereToWatch(tmdbId, region) {
  return cached(`where.${region}.${tmdbId}`, 3 * DAY, () => tmdb(`/movie/${tmdbId}/watch/providers`).then((j) => j.results?.[region] || {}))
    .then((r) => {
      const seen = new Set();
      return [...(r.flatrate || []), ...(r.free || []), ...(r.ads || [])]
        .filter((p) => !seen.has(p.provider_id) && seen.add(p.provider_id))
        .map((p) => ({ name: p.provider_name, logo: p.logo_path }));
    });
}
