"""
Builds data/movies.json from Wikidata (CC0 licensed, free to redistribute).

Run:  python tools/build_dataset.py [min_sitelinks]

Each film gets the raw facts the recommender turns into its feature space:
  year, runtime, coarse genres, origin region, fame (sitelink count),
  prestige (awards won / nominated), directors, and ids for linking out.
"""
import csv, io, json, sys, time, re, urllib.request, urllib.parse, urllib.error
from collections import defaultdict
from pathlib import Path

ENDPOINT = "https://query.wikidata.org/sparql"
UA = "did-you-watch-dataset-builder/1.0 (static movie recommender; python urllib)"
MIN_SITELINKS = int(sys.argv[1]) if len(sys.argv) > 1 else 20
OUT = Path(__file__).resolve().parent.parent / "data" / "movies.json"

FILTER = f"""
  VALUES ?type {{ wd:Q11424 wd:Q202866 wd:Q20650540 }}   # film, animated film, anime film
  ?f wdt:P31 ?type; wikibase:sitelinks ?sl.
  FILTER(?sl >= {MIN_SITELINKS})
  ?art schema:about ?f; schema:isPartOf <https://en.wikipedia.org/>.
"""


CACHE = Path(__file__).resolve().parent / ".cache"


def sparql(query, tries=4):
    """Runs a query; raw results are cached in tools/.cache so re-assembly is instant (delete to refresh)."""
    import hashlib
    CACHE.mkdir(exist_ok=True)
    cf = CACHE / (hashlib.sha1(query.encode()).hexdigest()[:16] + ".json")
    if cf.exists():
        return json.loads(cf.read_text(encoding="utf-8"))
    res = _sparql(query, tries)
    cf.write_text(json.dumps(res), encoding="utf-8")
    return res


def _sparql(query, tries):
    data = urllib.parse.urlencode({"query": query}).encode()
    for attempt in range(tries):
        try:
            req = urllib.request.Request(ENDPOINT, data=data, headers={
                "User-Agent": UA, "Accept": "text/csv",  # CSV: ~3x smaller than JSON, avoids truncated responses
                "Content-Type": "application/x-www-form-urlencoded"})
            with urllib.request.urlopen(req, timeout=300) as r:
                rows = list(csv.DictReader(io.StringIO(r.read().decode("utf-8"))))
            # same shape as the JSON bindings: {var: {"value": ...}}, unbound vars left out
            return [{k: {"value": val} for k, val in row.items() if val != ""} for row in rows]
        except Exception as e:  # timeouts / 429
            print(f"  retry {attempt + 1}: {e}")
            time.sleep(5 * (attempt + 1))
    raise RuntimeError("query failed")


def num(x):
    """Numeric literal -> int; None for missing or 'unknown value' blank nodes."""
    try:
        return round(float(x))
    except (TypeError, ValueError):
        return None


def qid(uri):
    return uri.rsplit("/", 1)[-1]


def v(b, k):
    return b[k]["value"] if k in b else None


# ---------------------------------------------------------------- genres
# Coarse genre axes. A Wikidata genre label maps onto one or more axes by keyword.
GENRES = ["action", "adventure", "animation", "comedy", "crime", "documentary",
          "drama", "family", "fantasy", "history", "horror", "music",
          "mystery", "romance", "scifi", "thriller", "war", "western", "arthouse"]
GENRE_RULES = [
    (r"action|martial arts|superhero|heist|disaster|spy|swashbuckler|kung fu|wuxia", ["action"]),
    (r"superhero", ["fantasy"]),
    (r"adventure|road movie|survival|sword-and-sandal|swashbuckler|treasure|jungle", ["adventure"]),
    (r"anim|anime|stop-motion|cartoon|computer-generated", ["animation"]),
    (r"comed|parody|satir|farce|spoof|slapstick|mockumentary|humor", ["comedy"]),
    (r"crime|gangster|heist|neo-noir|film noir|mafia|yakuza|caper|prison|detective|police", ["crime"]),
    (r"(?<!pseudo-)(?<!pseudo )(?<!mock)documentary|concert film", ["documentary"]),  # not docudrama / found footage
    (r"docudrama", ["drama", "history"]),
    (r"drama|melodrama|coming-of-age|tragedy|legal|sports film|social", ["drama"]),
    (r"family|children", ["family"]),  # "Christmas film" / "teen film" put Eyes Wide Shut and Carrie here
    (r"fantasy|fairy|sword and sorcery|supernatural|magic|myth", ["fantasy"]),
    (r"histor|biograph|biopic|period|epic|sword-and-sandal|costume", ["history"]),
    (r"horror|slasher|zombie|vampire|monster|splatter|gore|found footage|giallo|werewolf", ["horror"]),
    (r"music|dance|concert|rock opera", ["music"]),
    (r"myster|whodunit|detective|neo-noir|film noir|giallo", ["mystery"]),
    (r"romanc|romantic|love", ["romance"]),
    (r"science fiction|sci-fi|cyberpunk|space|dystopi|post-apocalyptic|time travel|kaiju|alien|robot", ["scifi"]),
    (r"thriller|suspense|psychological|erotic thriller|conspiracy|giallo|slasher", ["thriller"]),
    (r"war|military|anti-war|world war", ["war"]),
    (r"western", ["western"]),
    (r"art film|independent|experimental|avant-garde|arthouse|slow cinema|surreal|new wave|silent film", ["arthouse"]),
    (r"buddy cop|vigilante|girls with guns|ninja|rape and revenge|exploitation|hood film", ["action", "crime"]),
    (r"buddy", ["comedy"]),
    (r"ghost|gothic|haunted", ["horror"]),
    (r"time-travel|apocalyptic|biopunk|speculative", ["scifi"]),
    (r"sport|boxing|football|baseball|basketball|trial film|lgbt", ["drama"]),
    (r"trial film", ["crime"]),
    (r"medieval", ["history"]),
    (r"pirate", ["adventure"]),
    (r"erotic", ["romance"]),
]


def map_genre(label):
    label = (label or "").lower()
    out = set()
    for pat, gs in GENRE_RULES:
        if re.search(pat, label):
            out.update(gs)
    # "warrior", "software" etc. -> avoid false 'war' hits
    if "war" in out and not re.search(r"\bwar\b|military|world war|anti-war", label):
        out.discard("war")
    return out


# ---------------------------------------------------------------- regions
REGIONS = ["us", "uk", "europe", "eastasia", "southasia", "latam", "other"]
REGION_OF = {}
for n in ["United States", "United States of America", "Canada"]:
    REGION_OF[n] = "us"
for n in ["United Kingdom", "Ireland", "Australia", "New Zealand", "Kingdom of Great Britain", "South Africa"]:
    REGION_OF[n] = "uk"
for n in ["France", "Germany", "Italy", "Spain", "Sweden", "Denmark", "Norway", "Finland", "Netherlands",
          "Belgium", "Switzerland", "Austria", "Poland", "Czech Republic", "Czechoslovakia", "Hungary",
          "Soviet Union", "Russia", "Greece", "Portugal", "Romania", "West Germany", "East Germany",
          "Yugoslavia", "Iceland", "Luxembourg", "Bulgaria", "Serbia", "Croatia", "Ukraine", "Slovakia",
          "Slovenia", "Estonia", "Latvia", "Lithuania", "Bosnia and Herzegovina", "Georgia",
          "Weimar Republic", "Nazi Germany", "Kingdom of Italy", "Turkey", "Israel", "German Reich",
          "Federal Republic of Yugoslavia", "Socialist Federal Republic of Yugoslavia", "Russian Empire",
          "Polish People's Republic", "Belarus", "Kingdom of Denmark", "Socialist Republic of Romania"]:
    REGION_OF[n] = "europe"
for n in ["Japan", "South Korea", "China", "People's Republic of China", "Hong Kong", "Taiwan", "Thailand",
          "Indonesia", "Philippines", "Vietnam", "Singapore", "Malaysia", "North Korea", "Mongolia",
          "Republic of China", "British Hong Kong"]:
    REGION_OF[n] = "eastasia"
for n in ["India", "Pakistan", "Bangladesh", "Sri Lanka", "Nepal", "Iran", "Afghanistan"]:
    REGION_OF[n] = "southasia"
for n in ["Mexico", "Brazil", "Argentina", "Chile", "Colombia", "Cuba", "Peru", "Venezuela", "Uruguay",
          "Bolivia", "Ecuador", "Puerto Rico"]:
    REGION_OF[n] = "latam"


def per_film(films, template, batch=1000):
    """Runs `template` (with a {vals} slot for film ids) in batches: big result sets get cut off
    by the query service, and CSV can't tell a cut-off response from a complete one."""
    ids, out = sorted(films), []
    for i in range(0, len(ids), batch):
        out += sparql(template.format(vals=" ".join(f"wd:{q}" for q in ids[i:i + batch])))
    return out


def labels(qids, batch=300):
    """QID -> English label (falls back to the language-neutral 'mul' label)."""
    qids, out = sorted(qids), {}
    for i in range(0, len(qids), batch):
        vals = " ".join(f"wd:{q}" for q in qids[i:i + batch])
        for b in sparql(f"""
        SELECT ?x ?l (LANG(?l) AS ?lang) WHERE {{
          VALUES ?x {{ {vals} }}
          ?x rdfs:label ?l. FILTER(LANG(?l) IN ("en", "mul"))
        }}"""):
            q = qid(v(b, "x"))
            if v(b, "lang") == "en" or q not in out:
                out[q] = v(b, "l")
    return out


# original language -> region; None = decided by the production countries
LANG_REGION = {}
for n in ["Japanese", "Korean", "Mandarin Chinese", "Chinese", "Cantonese", "Standard Chinese", "Thai",
          "Indonesian", "Tagalog", "Filipino", "Vietnamese", "Malay", "Mongolian", "Taiwanese Hokkien"]:
    LANG_REGION[n] = "eastasia"
for n in ["Hindi", "Tamil", "Telugu", "Malayalam", "Kannada", "Bengali", "Marathi", "Punjabi", "Urdu",
          "Persian", "Gujarati", "Nepali", "Sinhala", "Hindustani"]:
    LANG_REGION[n] = "southasia"
for n in ["French", "German", "Italian", "Swedish", "Danish", "Norwegian", "Finnish", "Dutch", "Polish", "Czech",
          "Hungarian", "Russian", "Greek", "Romanian", "Serbian", "Croatian", "Ukrainian", "Turkish", "Hebrew",
          "Icelandic", "Slovak", "Slovene", "Bulgarian", "Estonian", "Latvian", "Lithuanian", "Georgian",
          "Catalan", "Basque", "Galician", "Bosnian", "Serbo-Croatian", "Flemish", "Swiss German", "Yiddish"]:
    LANG_REGION[n] = "europe"
LATAM_COUNTRIES = {c for c, r in REGION_OF.items() if r == "latam"}


def origin_region(f):
    regions = [REGION_OF[c] for c in f["c"] if c in REGION_OF]
    by_country = max(set(regions), key=regions.count) if regions else ("other" if f["c"] else "us")
    langs = f.get("langs") or []
    if "English" in langs and "us" in regions:  # Bridge of Spies has German dialogue, still American
        return "us"
    lang =langs[0] if len(langs) == 1 else next((l for l in langs if l != "English"), langs[0] if langs else None)
    if lang in LANG_REGION:
        return LANG_REGION[lang]
    if lang in ("Spanish", "Portuguese"):
        return "latam" if f["c"] & LATAM_COUNTRIES else "europe"
    if lang == "English" or lang is None:
        # English-language: American unless it's a UK/Commonwealth film without a US producer
        if "us" in regions or not regions:
            return "us"
        return "uk" if "uk" in regions else by_country
    return by_country


# ---------------------------------------------------------------- watch counts
# Nobody publishes open "times watched" numbers. The proxy: English Wikipedia page views over the
# last 60 days (public data). The per-article pageviews API would give lifetime totals, but it is
# throttled to a few dozen requests a minute; the Action API returns 50 titles per request.
PV_CACHE = Path(__file__).resolve().parent / ".cache" / "pageviews60.json"


def pageviews(titles, batch=50):
    """title -> page views in the last 60 days (cached; delete the cache file to refresh)."""
    PV_CACHE.parent.mkdir(exist_ok=True)
    cache = json.loads(PV_CACHE.read_text(encoding="utf-8")) if PV_CACHE.exists() else {}
    todo = sorted({t for t in titles if t not in cache})
    for i in range(0, len(todo), batch):
        chunk = todo[i:i + batch]
        params = {"action": "query", "format": "json", "formatversion": "2", "redirects": "1",
                  "prop": "pageviews", "pvipdays": "60", "titles": "|".join(chunk)}
        found = {}
        while True:  # follow continuation until every title has its numbers
            for attempt in range(5):
                try:
                    req = urllib.request.Request("https://en.wikipedia.org/w/api.php?" + urllib.parse.urlencode(params),
                                                 headers={"User-Agent": UA})
                    with urllib.request.urlopen(req, timeout=60) as r:
                        j = json.load(r)
                    break
                except Exception as e:
                    wait = int(getattr(e, "headers", {}).get("retry-after") or 0) if hasattr(e, "headers") and e.headers else 0
                    wait = max(wait, 15 * (attempt + 1))
                    print(f"  retry {attempt + 1} in {wait}s: {e}")
                    time.sleep(wait)
            else:
                raise RuntimeError("pageviews failed")
            q = j.get("query", {})
            back = {}
            for lst in (q.get("normalized", []), q.get("redirects", [])):
                for x in lst:
                    back[x["to"]] = back.get(x["from"], x["from"])
            for pg in q.get("pages", []):
                if "pageviews" in pg:
                    found[back.get(pg["title"], pg["title"])] = sum(v or 0 for v in pg["pageviews"].values())
            if "continue" not in j:
                break
            params.update(j["continue"])
        for t in chunk:
            cache[t] = found.get(t, 0)
        if (i // batch) % 20 == 19:
            print(f"  {i + batch}/{len(todo)}")
            PV_CACHE.write_text(json.dumps(cache), encoding="utf-8")
        time.sleep(0.5)
    PV_CACHE.write_text(json.dumps(cache), encoding="utf-8")
    return cache


# ---------------------------------------------------------------- series
# Wikidata's "part of the series" (P179) also holds lists and studio catalogues
# ("BBC's 100 Greatest Films…", "Walt Disney Animation Studios feature film", "Marvel Cinematic Universe").
NOT_A_SERIES = re.compile(r"\blist\b|films?$|feature|greatest|universe|filmography|productions|studio|"
                          r"\bbest\b|award|collection|catalog|\bclassics\b", re.I)
MAX_SERIES = 12


def main():
    print(f"min sitelinks: {MIN_SITELINKS}")

    print("base facts ...")
    rows = sparql(f"""
    SELECT ?f ?art ?sl (MIN(YEAR(?d)) AS ?year) (MAX(?dur) AS ?runtime)
           (SAMPLE(?imdb) AS ?imdbId) (SAMPLE(?tmdb) AS ?tmdbId) WHERE {{
      {FILTER}
      OPTIONAL {{ ?f wdt:P577 ?d }}
      OPTIONAL {{ ?f wdt:P2047 ?dur }}
      OPTIONAL {{ ?f wdt:P345 ?imdb }}
      OPTIONAL {{ ?f wdt:P4947 ?tmdb }}
    }} GROUP BY ?f ?art ?sl""")
    films = {}
    for b in rows:
        q = qid(v(b, "f"))
        year = v(b, "year")
        if not year:
            continue
        art = urllib.parse.unquote(v(b, "art").rsplit("/wiki/", 1)[-1]).replace("_", " ")
        films[q] = {
            # title fallback = Wikipedia article title without "(1999 film)" etc.
            "id": q, "t": re.sub(r"\s*\([^()]*\bfilm\)$", "", art), "y": int(float(year)),
            "r": num(v(b, "runtime")),
            "w": art, "fame": int(v(b, "sl")),
            "imdb": v(b, "imdbId"), "tmdb": v(b, "tmdbId"),
            "g": set(), "c": set(), "d": [], "aw": 0, "nom": 0,
        }
    print(f"  {len(films)} films")

    # Wikidata is moving many labels from "en" to the language-neutral "mul": accept both, prefer en
    print("labels ...")
    for b in sparql(f"""
    SELECT ?f ?l WHERE {{
      {FILTER}
      ?f rdfs:label ?l. FILTER(LANG(?l) = "en")
    }}"""):
        q = qid(v(b, "f"))
        if q in films:
            films[q]["t"] = v(b, "l")

    print("genres ...")
    genre_labels = {}
    for b in sparql(f"""
    SELECT ?f ?g ?gl WHERE {{
      {FILTER}
      {{ ?f wdt:P136 ?g }} UNION {{ ?f wdt:P31 ?g FILTER(?g != wd:Q11424) }}
      ?g rdfs:label ?gl. FILTER(LANG(?gl) IN ("en", "mul"))
    }}"""):
        q = qid(v(b, "f"))
        if q in films:
            gl = v(b, "gl")
            genre_labels[gl] = genre_labels.get(gl, 0) + 1
            films[q]["g"].update(map_genre(gl))

    # Big joins are fetched as bare ids (keeps responses small enough not to get truncated);
    # their labels come from a second, batched lookup.
    print("countries ...")
    film_countries = sparql(f"""
    SELECT ?f ?c WHERE {{
      {FILTER}
      ?f wdt:P495 ?c.
    }}""")
    clabel = labels({qid(v(b, "c")) for b in film_countries})
    unmapped = defaultdict(int)
    for b in film_countries:
        q = qid(v(b, "f"))
        cl = clabel.get(qid(v(b, "c")))
        if q in films and cl:
            films[q]["c"].add(cl)
            if cl not in REGION_OF:
                unmapped[cl] += 1

    print("directors ...")
    film_dirs = sparql(f"""
    SELECT ?f ?dir WHERE {{
      {FILTER}
      ?f wdt:P57 ?dir.
    }}""")
    dlabel = labels({qid(v(b, "dir")) for b in film_dirs})
    for b in film_dirs:
        q = qid(v(b, "f"))
        dl = dlabel.get(qid(v(b, "dir")))
        if q in films and dl and dl not in films[q]["d"] and len(films[q]["d"]) < 3:
            films[q]["d"].append(dl)
    for f in films.values():
        f["d"].sort()

    # Critic / audience scores (Rotten Tomatoes, Metacritic, IMDb, AllMovie, ...), "x%" or "x/y".
    # Averaged per source, then across sources -> one 0..100 "acclaim" score.
    print("review scores ...")
    per = defaultdict(lambda: defaultdict(list))
    for b in per_film(films, """
    SELECT ?f ?by ?sc WHERE {{
      VALUES ?f {{ {vals} }}
      ?f p:P444 ?st. ?st ps:P444 ?sc.
      OPTIONAL {{ ?st pq:P447 ?by }}
    }}"""):
        q, sc = qid(v(b, "f")), (v(b, "sc") or "").strip()
        m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*%", sc) or re.fullmatch(r"(\d+(?:\.\d+)?)\s*/\s*(\d+(?:\.\d+)?)", sc)
        if q not in films or not m:
            continue
        val = float(m.group(1)) / (float(m.group(2)) if m.lastindex == 2 else 100.0)
        if 0 <= val <= 1:
            per[q][v(b, "by") or "?"].append(val)
    for q, srcs in per.items():
        means = [sum(x) / len(x) for x in srcs.values()]
        films[q]["score"] = round(100 * sum(means) / len(means))

    # Original language decides the film culture far better than co-production countries
    # (Bridge of Spies has an Indian co-producer, but it's an American film).
    print("languages ...")
    film_langs = per_film(films, """
    SELECT ?f ?lang WHERE {{
      VALUES ?f {{ {vals} }}
      ?f wdt:P364 ?lang.
    }}""")
    llabel = labels({qid(v(b, "lang")) for b in film_langs})
    for b in film_langs:
        q, ll = qid(v(b, "f")), llabel.get(qid(v(b, "lang")))
        if q in films and ll:
            films[q].setdefault("langs", []).append(ll)

    print("awards ...")
    for prop, key in (("P166", "aw"), ("P1411", "nom")):
        for b in per_film(films, f"""
        SELECT ?f (COUNT(DISTINCT ?a) AS ?n) WHERE {{{{
          VALUES ?f {{{{ {{vals}} }}}}
          ?f wdt:{prop} ?a.
        }}}} GROUP BY ?f"""):
            q = qid(v(b, "f"))
            if q in films:
                films[q][key] = int(v(b, "n"))

    print("series ...")
    film_series = per_film(films, """
    SELECT ?f ?s WHERE {{
      VALUES ?f {{ {vals} }}
      ?f wdt:P179 ?s.
    }}""")
    slabel = labels({qid(v(b, "s")) for b in film_series})
    for b in film_series:
        q = qid(v(b, "f"))
        if q in films:
            films[q].setdefault("series", set()).add(qid(v(b, "s")))

    print("watch counts (Wikipedia page views) ...")
    views = pageviews([f["w"] for f in films.values()])
    for f in films.values():
        f["views"] = views.get(f["w"])

    # ---------------------------------------------------------- assemble
    out = []
    for f in films.values():
        if f["y"] < 1915 or f["y"] > 2027:
            continue
        region = origin_region(f)
        g = sorted(f["g"])
        if not g:
            g = ["drama"]
        f["t"] = re.sub(r"\s*\([^()]*\bfilm\)$", "", f["t"])
        rec = {"id": f["id"], "t": f["t"], "y": f["y"],
               "g": [GENRES.index(x) for x in g], "o": REGIONS.index(region),
               "f": f["fame"]}
        if f["r"] and 40 <= f["r"] <= 400:
            rec["r"] = f["r"]
        if f.get("score") is not None:
            rec["s"] = f["score"]
        if f["aw"]:
            rec["a"] = f["aw"]
        if f["nom"]:
            rec["n"] = f["nom"]
        if f["d"]:
            rec["d"] = sorted(f["d"])
        if f["w"] != f["t"]:
            rec["w"] = f["w"]
        if f["imdb"]:
            rec["i"] = f["imdb"]
        if f["tmdb"]:
            rec["m"] = f["tmdb"]
        if f.get("views") is not None:
            rec["v"] = f["views"]
        rec["_series"] = f.get("series", set())
        out.append(rec)
    out.sort(key=lambda r: -r["f"])

    # series: real (not a list/catalogue), 2..12 films in the catalogue; a film in several -> the smallest
    members = defaultdict(list)
    for r in out:
        for sid in r["_series"]:
            members[sid].append(r)
    valid = {sid: ms for sid, ms in members.items()
             if 2 <= len(ms) <= MAX_SERIES and slabel.get(sid) and not NOT_A_SERIES.search(slabel[sid])}
    series = []
    for r in out:
        own = [sid for sid in r.pop("_series") if sid in valid]
        r["_s"] = min(own, key=lambda sid: (len(valid[sid]), sid)) if own else None
    for sid, ms in valid.items():
        ms = sorted((r for r in ms if r["_s"] == sid), key=lambda r: (r["y"], r["t"]))
        if len(ms) >= 2:
            label = re.sub(r"\s+(film )?(series|franchise)$", "", slabel[sid], flags=re.I)
            series.append({"id": sid, "t": label, "films": [r["id"] for r in ms]})
    series.sort(key=lambda x: x["t"])
    index = {m: i for i, sr in enumerate(series) for m in sr["films"]}
    for r in out:
        r.pop("_s")
        if r["id"] in index:
            r["q"] = index[r["id"]]
    print(f"  {len(series)} series covering {len(index)} films")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {"source": "Wikidata (CC0) — https://www.wikidata.org",
               "built": time.strftime("%Y-%m-%d"), "genres": GENRES, "regions": REGIONS,
               "series": series, "movies": out}
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {len(out)} films -> {OUT} ({OUT.stat().st_size // 1024} KB)")

    print("\nmost common unmapped countries:", sorted(unmapped.items(), key=lambda x: -x[1])[:15])
    unmapped_g = [(k, n) for k, n in genre_labels.items() if not map_genre(k)]
    print("most common unmapped genre labels:", sorted(unmapped_g, key=lambda x: -x[1])[:30])


if __name__ == "__main__":
    main()
