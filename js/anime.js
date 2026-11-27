// Loads the AniList anime catalog and embeds every show in an anime-specific taste space.
//
// Anime differ from films in what makes two shows "alike", so the space has its own axes (81 dims):
//   19  genres        multi-hot, L2-normalised
//   40  themes        AniList theme/setting tags (school, isekai, iyashikei, military, …) weighted by relevance
//    5  demographic   shounen / seinen / shoujo / josei / kids — who it's made for
//    3  format        TV series / movie / OVA-ONA-special
//    1  commitment    total watch time (episodes × minutes): one evening <-> 500 episodes
//    1  era           start-year percentile
//    1  popularity    AniList members percentile (= the watch count): niche <-> mainstream
//    7  source        original / manga / light novel / web / novel / game / other
//    4  country       Japan / China / Korea / other
// Studios act like directors for films: a small bonus for studios you liked.

const W = { genre: 1.0, theme: 0.8, demo: 0.5, format: 0.45, length: 0.6, era: 0.7, pop: 0.55, source: 0.4, country: 0.4 };

const GENRE_NAMES = { 'Sci-Fi': 'Sci-fi', 'Slice of Life': 'Slice of life', 'Mahou Shoujo': 'Magical girl' };
const SOURCE_NAMES = ['Original', 'Manga', 'Light novel', 'Web novel / webtoon', 'Novel', 'Game', 'Other'];
const COUNTRY_NAMES = ['Japan', 'China', 'Korea', 'Elsewhere'];
const FORMAT_NAMES = ['TV', 'Movie', 'OVA', 'ONA', 'Special', 'TV short'];
const FORMAT_GROUP = [0, 1, 2, 2, 2, 0]; // TV, MOVIE, OVA, ONA, SPECIAL, TV_SHORT -> TV / movie / other

function percentileFn(values) {
  const s = Float64Array.from(values).sort();
  const n = s.length;
  const lower = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < v) lo = m + 1; else hi = m; } return lo; };
  const upper = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] <= v) lo = m + 1; else hi = m; } return lo; };
  const f = (v) => ((lower(v) + upper(v)) / 2) / n;
  f.inverse = (p) => s[Math.max(0, Math.min(n - 1, Math.round(p * (n - 1))))];
  return f;
}

/** Total minutes; null when the episode count is unknown (usually still airing). */
const totalMinutes = (m) => (m.e ? m.e * (m.du || 24) : null);

export async function loadAnime(url = 'data/anime.json') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  const raw = await res.json();
  const { genres, themes, demographics, movies } = raw;

  const G = genres.length, T = themes.length, DM = demographics.length, F = 3, S = raw.sources.length, C = raw.countries.length;
  const OFF = { genre: 0, theme: G, demo: G + T, format: G + T + DM };
  OFF.length = OFF.format + F; OFF.era = OFF.length + 1; OFF.pop = OFF.era + 1; OFF.source = OFF.pop + 1; OFF.country = OFF.source + S;
  const D = OFF.country + C;

  const yearP = percentileFn(movies.map((m) => m.y));
  const lenP = percentileFn(movies.map(totalMinutes).filter((x) => x).map(Math.log));
  const popP = percentileFn(movies.map((m) => Math.log1p(m.p)));
  const scoreP = percentileFn(movies.filter((m) => m.s != null).map((m) => m.s));

  const X = new Float32Array(movies.length * D);
  const byId = new Map(), byMal = new Map();
  movies.forEach((m, i) => {
    m.idx = i;
    byId.set(m.id, m);
    if (m.mal) byMal.set(m.mal, m);
    m.imgUrl = m.img ? raw.imgPrefix + m.img : null;
    m.yearP = yearP(m.y);
    m.viewsP = m.fameP = popP(Math.log1p(m.p)); // watch count = members who have it on their list
    m.acclaim = m.s != null ? scoreP(m.s) : 0.4;
    m.v = m.p;
    const o = i * D;
    const gw = W.genre / Math.sqrt(m.g.length || 1);
    for (const g of m.g) X[o + OFF.genre + g] = gw;
    if (m.k) {
      const norm = Math.hypot(...m.k.map(([, r]) => r / 100)) || 1;
      for (const [t, r] of m.k) X[o + OFF.theme + t] = (W.theme * r) / 100 / norm;
    }
    if (m.dm != null) X[o + OFF.demo + m.dm] = W.demo;
    X[o + OFF.format + FORMAT_GROUP[m.fm]] = W.format;
    const mins = totalMinutes(m);
    X[o + OFF.length] = W.length * (mins ? lenP(Math.log(mins)) : 0.5);
    X[o + OFF.era] = W.era * m.yearP;
    X[o + OFF.pop] = W.pop * m.fameP;
    X[o + OFF.source + m.src] = W.source;
    X[o + OFF.country + m.c] = W.country;
  });

  const genreName = (g) => GENRE_NAMES[g] || g;
  const dimNames = [...genres.map(genreName), ...themes, ...demographics, 'TV series', 'Movie', 'OVA/ONA/special',
    'Long', 'Recent', 'Popular', ...SOURCE_NAMES, ...COUNTRY_NAMES];

  const series = (raw.series || []).map((sr, i) => {
    const films = sr.films.map((id) => byId.get(id)).filter(Boolean);
    films.forEach((m, k) => { m.series = i; m.part = k + 1; });
    return { id: `a${i}`, t: sr.t, films };
  });

  /** Short human label for a taste cluster centroid. */
  function describe(c, long = false) {
    const top = (off, n, names, min) => names.map((name, i) => ({ name, v: c[off + i] })).sort((a, b) => b.v - a.v)
      .filter((x, j, arr) => j < n && x.v > Math.max(min, arr[0].v * 0.45)).map((x) => x.name);
    const parts = [top(OFF.genre, long ? 2 : 2, genres.map(genreName), 0.05).join(' & ')];
    const th = top(OFF.theme, long ? 2 : 1, themes, 0.08);
    if (th.length) parts.push(th.join(', '));
    const dm = top(OFF.demo, 1, demographics, W.demo * 0.4);
    if (dm.length) parts.push(dm[0].toLowerCase());
    if (c[OFF.format + 1] > W.format * 0.5) parts.push('movies');
    const year = yearP.inverse(c[OFF.era] / W.era);
    parts.push(`${String(Math.floor(year / 10) * 10).slice(2)}s`);
    const len = c[OFF.length] / W.length;
    if (len > 0.9) parts.push('long-runners'); else if (len < 0.2) parts.push('short watches');
    return parts.filter(Boolean).join(' · ');
  }

  return {
    kind: 'anime', movies, byId, byMal, series, genres, X, D, OFF, dimNames, describe,
    services: raw.services || [],  // streaming services AniList lists (no per-country info)
    byViews: [...movies].sort((a, b) => b.p - a.p),
    built: raw.built,
    vec: (i) => X.subarray(i * D, i * D + D),
    yearAt: (p) => yearP.inverse(p),
    genreLabel: (m) => m.g.map((g) => genreName(genres[g])),
    themeLabel: (m) => (m.k || []).slice().sort((a, b) => b[1] - a[1]).map(([t]) => themes[t]),
    originLabel: (m) => COUNTRY_NAMES[m.c],
    sourceLabel: (m) => SOURCE_NAMES[m.src],
    formatLabel: (m) => FORMAT_NAMES[m.fm],
    demoLabel: (m) => (m.dm != null ? demographics[m.dm] : null),
  };
}
