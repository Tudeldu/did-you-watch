// Loads the Wikidata movie catalog and embeds every film in the taste space.
//
// THE TASTE SPACE (30 dimensions)
//   19  genre axes     multi-hot, L2-normalised (a film with 3 genres is not "more" than one with 1)
//    1  era            release-year percentile           (old  <-> new)
//    1  runtime        runtime percentile                (tight <-> epic)
//    1  fame           Wikipedia-sitelinks percentile    (deep cut <-> blockbuster)
//    1  prestige       awards & nominations percentile   (unawarded <-> showered in awards)
//    7  origin         region one-hot                    (US, UK/AUS, Europe, East Asia, ...)
// Each block is weighted so that no single block drowns the others in Euclidean distance.
// Prestige is a *descriptor* of a film, not a quality prior: the recommender only learns
// from it if your own likes line up with it.

export const WEIGHTS = { genre: 1.0, era: 0.85, runtime: 0.3, fame: 0.6, prestige: 0.45, region: 0.5 };

export const GENRE_NAMES = {
  action: 'Action', adventure: 'Adventure', animation: 'Animation', comedy: 'Comedy', crime: 'Crime',
  documentary: 'Documentary', drama: 'Drama', family: 'Family', fantasy: 'Fantasy', history: 'History',
  horror: 'Horror', music: 'Music', mystery: 'Mystery', romance: 'Romance', scifi: 'Sci-fi',
  thriller: 'Thriller', war: 'War', western: 'Western', arthouse: 'Arthouse',
};
export const REGION_NAMES = {
  us: 'American', uk: 'British & Commonwealth', europe: 'European', eastasia: 'East Asian',
  southasia: 'South Asian & Iranian', latam: 'Latin American', other: 'World',
};

const ORIGIN_NAMES = {
  us: 'USA / Canada', uk: 'UK, Ireland & Commonwealth', europe: 'Europe', eastasia: 'East Asia',
  southasia: 'South Asia & Iran', latam: 'Latin America', other: 'Elsewhere',
};

function percentileFn(values) {
  const s = Float64Array.from(values).sort();
  const n = s.length;
  const lower = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < v) lo = m + 1; else hi = m; } return lo; };
  const upper = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] <= v) lo = m + 1; else hi = m; } return lo; };
  const f = (v) => ((lower(v) + upper(v)) / 2) / n;
  f.inverse = (p) => s[Math.max(0, Math.min(n - 1, Math.round(p * (n - 1))))];
  return f;
}

export async function loadCatalog(url = 'data/movies.json') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  const raw = await res.json();
  const genres = raw.genres, regions = raw.regions, movies = raw.movies;

  const G = genres.length, R = regions.length;
  const OFF = { genre: 0, era: G, runtime: G + 1, fame: G + 2, prestige: G + 3, region: G + 4 };
  const D = G + 4 + R;

  const yearP = percentileFn(movies.map((m) => m.y));
  const runP = percentileFn(movies.filter((m) => m.r).map((m) => m.r));
  const fameP = percentileFn(movies.map((m) => Math.log(m.f)));
  const presP = percentileFn(movies.map((m) => Math.log1p((m.a || 0) + 0.5 * (m.n || 0))));
  const scoreP = percentileFn(movies.filter((m) => m.s != null).map((m) => m.s));
  // watch count = English Wikipedia page views since 2015 (proxy for how many people watched it)
  const viewsP = percentileFn(movies.filter((m) => m.v != null).map((m) => Math.log1p(m.v)));

  const X = new Float32Array(movies.length * D);
  const byId = new Map();
  movies.forEach((m, i) => {
    m.idx = i;
    byId.set(m.id, m);
    const o = i * D;
    const gw = WEIGHTS.genre / Math.sqrt(m.g.length || 1);
    for (const g of m.g) X[o + OFF.genre + g] = gw;
    m.fameP = fameP(Math.log(m.f));
    m.yearP = yearP(m.y);
    // watch count: half recent interest (60-day page views), half long-term reach (Wikipedia editions);
    // page views alone follow the season (Halloween pushes horror) and miss evergreen classics
    m.viewsP = 0.5 * (m.v != null ? viewsP(Math.log1p(m.v)) : 0.3) + 0.5 * m.fameP;
    // acclaim (critic/audience scores + awards). NOT part of the taste space — only used to
    // put highly rated films first while the recommender is still learning your taste.
    const pres = presP(Math.log1p((m.a || 0) + 0.5 * (m.n || 0)));
    m.acclaim = m.s != null ? 0.75 * scoreP(m.s) + 0.25 * pres : 0.6 * pres;
    X[o + OFF.era] = WEIGHTS.era * yearP(m.y);
    X[o + OFF.runtime] = WEIGHTS.runtime * (m.r ? runP(m.r) : 0.5);
    X[o + OFF.fame] = WEIGHTS.fame * m.fameP;
    X[o + OFF.prestige] = WEIGHTS.prestige * presP(Math.log1p((m.a || 0) + 0.5 * (m.n || 0)));
    X[o + OFF.region + m.o] = WEIGHTS.region;
  });

  const dimNames = [
    ...genres.map((g) => GENRE_NAMES[g] || g),
    'Era', 'Runtime', 'Fame', 'Prestige',
    ...regions.map((r) => REGION_NAMES[r] || r),
  ];

  // series: films in release order; each film knows its series and its part number
  const series = (raw.series || []).map((sr, i) => {
    const films = sr.films.map((id) => byId.get(id)).filter(Boolean);
    films.forEach((m, k) => { m.series = i; m.part = k + 1; });
    return { id: sr.id, t: sr.t, films };
  });

  return {
    movies, byId, series,
    byViews: [...movies].sort((a, b) => b.viewsP - a.viewsP), genres, regions, X, D, OFF, dimNames,
    built: raw.built,
    vec: (i) => X.subarray(i * D, i * D + D),
    yearAt: (p) => yearP.inverse(p),
    genreLabel: (m) => m.g.map((g) => GENRE_NAMES[genres[g]] || genres[g]),
    originLabel: (m) => ORIGIN_NAMES[regions[m.o]] || regions[m.o],
  };
}

export function dist2(a, b) {
  let s = 0;
  for (let k = 0; k < a.length; k++) { const d = a[k] - b[k]; s += d * d; }
  return s;
}
