# did you watch?

A tiny, frontend-only movie picker. It asks one question — **“Did you watch *X*?”**

- **No** → that's your suggestion for tonight. Add it to *Up next* or ask for another.
- **Yes** → place it on your ladder: *loved it* at the top, a **mid** band in the middle, *didn't like it* at the bottom.
  It's about whether **you liked it**, not whether it's a good film.

Every answer sharpens the next suggestion, and your ladder slowly becomes an overview of your movie portfolio
(taste clusters + a 2-D taste map).

No accounts, no backend, no API keys. Everything is stored in your browser's `localStorage`
(export/import a backup under ⋯).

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

0. **Calibration (first visit).** A shuffled grid of the 3 highest-rated films of every genre (widely known, 1970+).
   You tap only the ones you *really* loved; each counts as a strong like (0.9) until you place it on the ladder.
   Films you don't pick have no effect. You can skip it, or redo it under ⋯.
1. **Ladder → score.** Position becomes a like-score in [-1, 1]: top = +1, mid band ≈ 0, bottom = −1.
   “I'll watch it” counts as a weak like (+0.3), “Not interested” as a weak dislike (−0.2).
2. **Taste clusters.** Liked films are clustered with weighted k-means (k ≈ √(n/1.5), max 7, k-means++ seeding).
   Each cluster keeps centroid, mass (sum of like-scores) and spread.
3. **Each proposal is either**
   - **random** – a random highly rated, well-known film, ignoring your profile, so one early like can't take over:

     | films watched (rated + calibration) | ≤ 10 | ≤ 15 | ≤ 20 | ≤ 30 | more |
     |---|---|---|---|---|---|
     | random share | 50% | 40% | 30% | 20% | 10% |

   - **explore** – a well-known film far from everything you've reacted to (farthest-point sampling, biased to
     acclaimed films you've probably seen). 80% of the non-random rest at the start, fading to 15%.
   - **exploit** – pick a cluster (∝ mass^0.7), then rank unseen films by
     `cluster kernel + 0.6·nearest liked film − 0.9·nearest disliked film + 0.3·shared director + 0.12·fame`,
     and sample from the top 8.
4. Films on *Up next* come back after a few hours as “Did you watch it yet?”.

## Data

`data/movies.json` — ~9,600 films with ≥ 20 Wikipedia language editions, from **[Wikidata](https://www.wikidata.org)** (CC0,
free to redistribute), including a combined critic score (Rotten Tomatoes, Metacritic, IMDb, …) that is used to
put acclaimed films first while the app is still learning your taste.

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
