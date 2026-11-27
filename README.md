# did you watch?

A tiny, frontend-only movie picker. It asks one question — **“Did you watch *X*?”**

- **No** → that's your suggestion for tonight. Add it to *Up next* or ask for another.
- **Yes** → put it in your tier list: **Loved it · Good · Mid · Bad · Hated it**.
  It's about whether **you liked it**, not whether it's a good film.

Every answer sharpens the next suggestion, and your tier list slowly becomes an overview of your movie portfolio
(taste clusters + a 2-D taste map). Film series (The Godfather, The Lord of the Rings, …) are kept in order:
you're never asked about Part II before Part I.

No accounts, no backend, no API keys. Everything is stored in your browser's `localStorage`
(export/import a backup under ⋯).

## Movies and anime

A switch in the header flips between **Movies** and **Anime**. Each has its own catalog, tier list, calibration and
history; the recommender, tiers and calibration grid are shared.

Anime get their own taste space (80 dimensions, `js/anime.js`), because what makes two shows alike differs from films:

| Block        | Dims | What it captures                                                  |
|--------------|-----:|-------------------------------------------------------------------|
| Genre        |   19 | AniList genres                                                    |
| Themes       |   40 | theme/setting tags weighted by relevance: school, isekai, iyashikei, military, … |
| Demographic  |    5 | shounen, seinen, shoujo, josei, kids                              |
| Format       |    3 | TV series, movie, OVA/ONA/special                                 |
| Commitment   |    1 | total watch time (episodes × minutes): one evening ↔ 500 episodes |
| Era, popularity | 2 | start year; AniList members (the watch count)                    |
| Source       |    7 | original, manga, light novel, web, novel, game, other             |
| Country      |    4 | Japan, China, Korea, other                                        |

Studios play the role directors play for films. Series are sequel/prequel chains (Attack on Titan S1 → Final Season).

**Import your MyAnimeList list:** on myanimelist.net export your anime list (Profile → Export), then use
*Import my MyAnimeList list* (calibration screen, portfolio or ⋯). The `.xml.gz` is read in the browser, nothing is
uploaded. Scores 9–10 → Loved it, 7–8 → Good, 5–6 → Mid, 3–4 → Bad, 1–2 → Hated it; unscored + dropped → Bad;
other unscored → seen; Plan to Watch → Up next. Shows you already rated here keep your rating.

Data: `data/anime.json`, the 5,000 most popular anime from [AniList](https://anilist.co) (`python tools/build_anime.py`),
each linked to its MyAnimeList id. (MAL's own API needs a client id, and Jikan, the free MAL proxy, is often down.)

## Streaming filter

The pill above each suggestion (“All services” / “On Netflix, …”) limits suggestions to what's on your services.
Every pick (random, explore, exploit) respects it, and “Watch it tonight?” shows where the title streams.

- **Movies:** availability per country comes from [TMDB](https://www.themoviedb.org) (data by JustWatch). TMDB needs a
  free API key; the site is static, so a key in the repo would be public. Instead you paste your own key in the app
  (themoviedb.org → Settings → API). It stays in your browser's localStorage and is only sent to TMDB. For each
  service the app asks TMDB for everything it streams in your country (subscription, free or with ads) and caches the
  list for 3 days.
- **Anime:** the streaming services AniList lists for each show are bundled in `data/anime.json` (no key). AniList
  doesn't say which country a service carries a show in, so availability can differ where you live.

## The recommender

### Dimensions (30-d taste space)

| Block     | Dims | What it captures                                   | Encoding                     |
|-----------|-----:|----------------------------------------------------|------------------------------|
| Genre     |   19 | action, comedy, horror, sci-fi, arthouse, …        | multi-hot, L2-normalised     |
| Era       |    1 | old ↔ new                                          | release-year percentile      |
| Runtime   |    1 | tight ↔ epic                                       | runtime percentile           |
| Fame      |    1 | deep cut ↔ blockbuster                             | Wikipedia-language-count pct |
| Prestige  |    1 | unawarded ↔ showered in awards                     | awards + ½·nominations pct   |
| Origin    |    7 | US, UK/Commonwealth, Europe, East Asia, South Asia & Iran, Latin America, other | one-hot, from original language (+ countries) |

Blocks are weighted (`WEIGHTS` in `js/data.js`) so none dominates the Euclidean distance.
Prestige describes a film; it only influences you if your own likes correlate with it.

### Algorithm (`js/recommender.js`)

0. **Calibration (first visit).** Exactly 56 tiles (7 × 8 on wide screens, 4 × 14 on tablets, 2 × 28 on phones):
   the 3 most-watched films of every genre, with a series shown as one tile (its watch count = the average of its
   films), shuffled. You tap only the ones you *really* loved; they go straight into **Loved it** (a series: all its
   films). Films you don't pick have no effect. You can skip it, or redo it under ⋯.
1. **Tier → score.** Loved it +1, Good +0.55, Mid 0, Bad −0.55, Hated it −1, ±0.15 by position inside the tier.
   Mid is neutral (doesn't pull or push).
   “I'll watch it” counts as a weak like (+0.3), “Not interested” as a weak dislike (−0.2).
2. **Taste clusters.** Liked films are clustered with weighted k-means (k ≈ √(n/1.5), max 7, k-means++ seeding).
   Each cluster keeps centroid, mass (sum of like-scores) and spread.
3. **Each proposal is either**
   - **random** – a random highly rated, widely watched film, ignoring your profile, so one early like can't take over:

     | films rated | ≤ 10 | ≤ 15 | ≤ 20 | ≤ 30 | more |
     |---|---|---|---|---|---|
     | random share | 50% | 40% | 30% | 20% | 10% |

   - **explore** – a well-known film far from everything you've reacted to (farthest-point sampling, biased to
     acclaimed, widely watched films). 80% of the non-random rest at the start, fading to 15%.
   - **exploit** – pick a cluster (∝ mass^0.7), then rank unseen films by
     `cluster kernel + 0.6·nearest liked film − 0.9·nearest disliked film + 0.3·shared director + 0.12·fame`,
     and sample from the top 8.
4. **Series:** only the next part you haven't seen can be proposed; “Not interested” in one part drops the rest.
5. Films on *Up next* come back after a few hours as “Did you watch it yet?”.

## Data

`data/movies.json` — ~9,600 films with ≥ 20 Wikipedia language editions, from **[Wikidata](https://www.wikidata.org)** (CC0,
free to redistribute), including
- a combined **critic score** (Rotten Tomatoes, Metacritic, IMDb, …), used to put acclaimed films first while the app
  is still learning your taste,
- **film series** (Wikidata “part of the series”, without lists and studio catalogues like “BBC's 100 Greatest…”),
- a **watch count**: nobody publishes open viewing numbers, so the proxy blends English Wikipedia page views over the
  last 60 days (recent interest) with the number of Wikipedia language editions (long-term reach). Page views alone
  follow the season (Halloween pushes horror up) and miss evergreen classics. (Lifetime page views exist, but that
  API is throttled to a few dozen requests a minute.)

Posters and plot summaries load live from Wikipedia (no key needed). Wikipedia takes ~1 s per request, so the app
batches 20 films per request and, while you're reading a card, quietly fetches posters for the films most likely
to come next. Among near-equal candidates it prefers one whose poster is already loaded.

Rebuild / enlarge the catalog:

```bash
python tools/build_dataset.py 20   # min. number of Wikipedia sitelinks; lower = more, obscurer films
```

(IMDb's and MovieLens' datasets would be richer, but their licences forbid republishing them on a public site.)

## Run locally

```bash
python tools/serve.py   # http://localhost:8765
```

(`fetch` doesn't work from `file://`, so opening `index.html` directly won't load the catalog.)

## Host on GitHub Pages

1. Push this folder to a GitHub repository.
2. *Settings → Pages → Build and deployment → Deploy from a branch*, pick `main` / `(root)`.
3. Open `https://<you>.github.io/<repo>/`.

No build step — it's plain HTML, CSS and ES modules.
