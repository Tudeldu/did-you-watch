// Media adapters: everything that differs between movies and anime lives here.
// The recommender, tier list, calibration and views are shared.

import { loadCatalog } from './data.js';
import { loadAnime } from './anime.js';
import { getSummary, cachedSummary, hasSummary, prefetch, preloadImages, wikiTitle } from './wiki.js';
import { escapeHtml as esc } from './recommender.js';

const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text} ↗</a>`;
const hm = (min) => `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;

// ---------------------------------------------------------------- movies
const movies = {
  key: 'movies', label: 'Movies', storeKey: 'did-you-watch.v1',
  one: 'film', many: 'films', seriesPart: 'films',
  load: () => loadCatalog('data/movies.json'),
  posterUrl: (m) => cachedSummary(m)?.img || null,
  isReady: hasSummary,
  summary: getSummary,
  cachedText: (m) => cachedSummary(m)?.text || '',
  warm: (list) => prefetch(list).then(() => preloadImages(list)),
  needsPosterFetch: true,
  meta: (m) => [m.y, m.r && hm(m.r)].filter(Boolean),
  facts: (cat, m) => [
    m.d?.length && ['Director', esc(m.d.slice(0, 2).join(' & '))],
    ['Genre', esc(cat.genreLabel(m).slice(0, 4).join(', '))],
    m.s != null && ['Critics', `<span class="score" style="--p:${m.s}">${m.s}</span><span class="muted">/100</span>`],
    ['Origin', esc(cat.originLabel(m))],
  ].filter(Boolean),
  links: (m) => [
    m.m && link(`https://www.themoviedb.org/movie/${m.m}/watch`, 'Where to watch'),
    m.i && link(`https://www.imdb.com/title/${m.i}/`, 'IMDb'),
    link(`https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTitle(m).replace(/ /g, '_'))}`, 'Wikipedia'),
  ].filter(Boolean).join(''),
  // watch counts are 60-day page views: this year's releases are inflated by their release buzz
  calibExclude: (m) => m.y >= new Date().getFullYear(),
  about: (cat) => `
    <p>Every film is a point in a <b>30-dimensional taste space</b>: 19 genre axes, era, runtime, fame (how widely it’s known), prestige (awards &amp; nominations) and region of origin.</p>
    <h2>Data</h2>
    <p>${cat.movies.length.toLocaleString()} films from <a href="https://www.wikidata.org" target="_blank" rel="noopener">Wikidata</a> (CC0), built ${esc(cat.built || '')}.
    The watch count blends recent English Wikipedia page views (60 days) with long-term reach (number of Wikipedia language editions). Posters and plots load live from Wikipedia.</p>`,
};

// ---------------------------------------------------------------- anime
// Plot summaries come from AniList (50 per request), cached locally.
const DESC_KEY = 'did-you-watch.anime-desc';
let desc = {};
try { desc = JSON.parse(localStorage.getItem(DESC_KEY)) || {}; } catch { desc = {}; }
const descInflight = new Map();
let descTimer;
const saveDesc = () => { clearTimeout(descTimer); descTimer = setTimeout(() => { try { localStorage.setItem(DESC_KEY, JSON.stringify(desc)); } catch { /* quota */ } }, 1500); };
const cleanDesc = (s) => (s || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/\(Source:[^)]*\)/gi, '')
  .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

function animeDescriptions(list) {
  const todo = [...new Set(list)].filter((m) => m && desc[m.id] == null && !descInflight.has(m.id)).slice(0, 50);
  if (!todo.length) return Promise.resolve();
  const p = fetch('https://graphql.anilist.co', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: 'query($ids:[Int]){Page(perPage:50){media(id_in:$ids,type:ANIME){id description(asHtml:false)}}}', variables: { ids: todo.map((m) => +m.id) } }),
  }).then((r) => (r.ok ? r.json() : null)).then((j) => {
    (j?.data?.Page?.media || []).forEach((x) => { desc[String(x.id)] = cleanDesc(x.description); });
    if (j) todo.forEach((m) => { if (desc[m.id] == null) desc[m.id] = ''; });
    saveDesc();
  }).catch(() => {}).finally(() => todo.forEach((m) => descInflight.delete(m.id)));
  todo.forEach((m) => descInflight.set(m.id, p));
  return p;
}

const anime = {
  key: 'anime', label: 'Anime', storeKey: 'did-you-watch.anime.v1',
  one: 'show', many: 'shows', seriesPart: 'entries',
  load: () => loadAnime('data/anime.json'),
  // covers ship with the catalog (always instant); the big card gets AniList's large size
  posterUrl: (m, big) => (big ? m.imgUrl?.replace('/medium/', '/large/') : m.imgUrl),
  isReady: () => true,
  summary: async (m) => {
    await (descInflight.get(m.id) || animeDescriptions([m]));
    if (desc[m.id] == null) { // rate-limited or offline: one more try after a pause
      await new Promise((r) => setTimeout(r, 2500));
      await (descInflight.get(m.id) || animeDescriptions([m]));
    }
    return { text: desc[m.id] || '' };
  },
  cachedText: (m) => desc[m.id] || '',
  warm: (list) => animeDescriptions(list),
  needsPosterFetch: false,
  meta: (m) => {
    const fmt = ['TV', 'Movie', 'OVA', 'ONA', 'Special', 'TV short'][m.fm];
    if (m.fm === 1) return [m.y, fmt, m.du && hm(m.du)].filter(Boolean);
    return [m.y, fmt, m.e ? `${m.e} ep${m.e === 1 ? '' : 's'}` : 'airing', m.du && `${m.du} min`].filter(Boolean);
  },
  facts: (cat, m) => [
    m.d?.length && ['Studio', esc(m.d.join(' & '))],
    ['Genre', esc(cat.genreLabel(m).slice(0, 4).join(', '))],
    m.s != null && ['Score', `<span class="score" style="--p:${m.s}">${m.s}</span><span class="muted">/100</span>`],
    ['Source', esc(cat.sourceLabel(m))],
    cat.demoLabel(m) && ['Audience', esc(cat.demoLabel(m))],
    cat.themeLabel(m).length && ['Themes', esc(cat.themeLabel(m).slice(0, 3).join(', '))],
  ].filter(Boolean),
  links: (m) => [
    m.mal && link(`https://myanimelist.net/anime/${m.mal}`, 'MyAnimeList'),
    link(`https://anilist.co/anime/${m.id}`, 'AniList'),
  ].filter(Boolean).join(''),
  calibExclude: () => false,
  about: (cat) => `
    <p>Every show is a point in a <b>${cat.D}-dimensional taste space</b> built for anime: genres, 40 theme tags weighted by
    relevance (isekai, mecha, iyashikei, …), demographic (shounen, seinen, shoujo, josei, kids), format (TV / movie / OVA),
    total watch time (one evening ↔ 500 episodes), source material, era, popularity and country. Studios work like directors do for films.</p>
    <h2>Data</h2>
    <p>The ${cat.movies.length.toLocaleString()} most popular anime from <a href="https://anilist.co" target="_blank" rel="noopener">AniList</a>, built ${esc(cat.built || '')}.
    Every entry links to MyAnimeList. The watch count is the number of AniList members with the show on their list.</p>`,
};

export const MEDIA = { movies, anime };
const PICK_KEY = 'did-you-watch.media';
export function currentMedia() {
  const q = new URLSearchParams(location.search).get('m');
  if (q && MEDIA[q]) return MEDIA[q];
  try { return MEDIA[localStorage.getItem(PICK_KEY)] || movies; } catch { return movies; }
}
export function switchMedia(key) {
  try { localStorage.setItem(PICK_KEY, key); } catch { /* ignore */ }
  const url = new URL(location.href); url.searchParams.delete('m'); url.hash = '';
  location.replace(url.toString()); // a full page load: no state leaks between media
}
