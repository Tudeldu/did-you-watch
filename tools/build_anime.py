"""
Builds data/anime.json: the 5,000 most popular anime from AniList (public GraphQL API, no key).

Run:  python tools/build_anime.py

Why AniList: MyAnimeList's own API needs a client id, and Jikan (the free MAL proxy) is often down.
Every AniList entry carries its MyAnimeList id, so the app links to MAL and can import a MAL list export.

Fields per show (short keys keep the file small):
  id  AniList id         mal  MyAnimeList id       t  English title (else romaji)    tr romaji, if different
  y   start year         fm   format (TV/MOVIE/OVA/ONA/SPECIAL/TV_SHORT)
  e   episodes           du   minutes per episode   src source material index
  g   genre indices      k    [theme index, relevance 0-100] pairs     dm demographic index
  d   main studios       p    popularity = AniList users with it on their list (the "watch count")
  s   average score      c    country index         img cover image (path on AniList's CDN)
  q   series index (sequel/prequel chain)
  w   streaming services (indices into "services"; AniList lists them without a country)
"""
import json, re, sys, time, urllib.request
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "anime.json"
CACHE = Path(__file__).resolve().parent / ".cache" / "anilist-v2"
UA = "did-you-watch-dataset-builder/1.0 (static anime recommender; python urllib)"
IMG_PREFIX = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/"

QUERY = """query($p:Int){Page(page:$p,perPage:50){pageInfo{hasNextPage}
media(type:ANIME,sort:POPULARITY_DESC,isAdult:false,format_in:[TV,TV_SHORT,MOVIE,OVA,ONA,SPECIAL]){
 id idMal title{romaji english} format episodes duration source(version:3)
 seasonYear startDate{year month} genres tags{name rank category isMediaSpoiler}
 studios(isMain:true){nodes{name}} popularity averageScore countryOfOrigin coverImage{large}
 relations{edges{relationType node{id type}}} externalLinks{site type isDisabled}}}}"""

FORMATS = ["TV", "MOVIE", "OVA", "ONA", "SPECIAL", "TV_SHORT"]
SOURCES = ["ORIGINAL", "MANGA", "LIGHT_NOVEL", "WEB", "NOVEL", "GAME", "OTHER"]
SOURCE_OF = {"ORIGINAL": "ORIGINAL", "MANGA": "MANGA", "LIGHT_NOVEL": "LIGHT_NOVEL", "WEB_NOVEL": "WEB",
             "WEB_MANGA": "WEB", "WEBTOON": "WEB", "NOVEL": "NOVEL", "VISUAL_NOVEL": "GAME", "VIDEO_GAME": "GAME",
             "GAME": "GAME", "MULTIMEDIA_PROJECT": "ORIGINAL"}
DEMOGRAPHICS = ["Shounen", "Seinen", "Shoujo", "Josei", "Kids"]
COUNTRIES = ["JP", "CN", "KR", "OTHER"]
N_THEMES = 40           # most common theme/setting tags become theme axes
THEME_CATEGORIES = ("Theme-", "Setting-")  # cast descriptors ("Male Protagonist") say little about taste
SKIP_TAGS = {"Heterosexual"}


def fetch_page(p):
    CACHE.mkdir(parents=True, exist_ok=True)
    cf = CACHE / f"page{p:03d}.json"
    if cf.exists():
        return json.loads(cf.read_text(encoding="utf-8"))
    body = json.dumps({"query": QUERY, "variables": {"p": p}}).encode()
    for attempt in range(6):
        try:
            req = urllib.request.Request("https://graphql.anilist.co", data=body, headers={
                "Content-Type": "application/json", "Accept": "application/json", "User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)["data"]["Page"]
                left = int(r.headers.get("X-RateLimit-Remaining") or 1)
            cf.write_text(json.dumps(data), encoding="utf-8")
            if left < 3:
                time.sleep(20)  # AniList allows 30 requests/minute right now
            return data
        except Exception as e:
            wait = int(getattr(e, "headers", None) and e.headers.get("Retry-After") or 0) or 10 * (attempt + 1)
            print(f"  page {p} retry {attempt + 1} in {wait}s: {e}")
            time.sleep(wait)
    raise RuntimeError(f"page {p} failed")


def main():
    raw = []
    for p in range(1, 101):
        page = fetch_page(p)
        raw += page["media"]
        if p % 10 == 0:
            print(f"  {p * 50} shows")
        if not page["pageInfo"]["hasNextPage"]:
            break
        time.sleep(2.1)
    raw = [m for m in raw if (m.get("startDate") or {}).get("year")]
    print(f"{len(raw)} shows")

    genres = sorted({g for m in raw for g in m["genres"] if g not in ("Hentai", "Ecchi")} | {"Ecchi"})
    tag_freq = Counter(t["name"] for m in raw for t in m["tags"]
                       if t["rank"] >= 60 and not t["isMediaSpoiler"] and t["category"].startswith(THEME_CATEGORIES)
                       and t["name"] not in SKIP_TAGS)
    themes = [n for n, _ in tag_freq.most_common(N_THEMES)]
    print("themes:", themes)

    def streams(m):
        alias = {"Prime Video": "Amazon Prime Video", "Disney Plus": "Disney+", "HBO Max": "Max"}
        return sorted({alias.get(l["site"], l["site"]) for l in m.get("externalLinks") or []
                       if l["type"] == "STREAMING" and not l["isDisabled"]})
    svc_freq = Counter(site for m in raw for site in streams(m))
    services = [n for n, k in svc_freq.most_common() if k >= 15]  # rare regional sites are dropped
    print("services:", services)

    ids = {m["id"] for m in raw}
    out = []
    for m in raw:
        t = m["title"]
        rec = {"id": str(m["id"]), "t": t["english"] or t["romaji"], "y": m["startDate"]["year"],
               "fm": FORMATS.index(m["format"]), "g": [genres.index(g) for g in m["genres"] if g in genres],
               "p": m["popularity"] or 0}
        if t["english"] and t["romaji"] and t["romaji"] != t["english"]:
            rec["tr"] = t["romaji"]
        if m["idMal"]:
            rec["mal"] = m["idMal"]
        if m["episodes"]:
            rec["e"] = m["episodes"]
        if m["duration"]:
            rec["du"] = m["duration"]
        rec["src"] = SOURCES.index(SOURCE_OF.get(m["source"] or "", "OTHER"))
        k = [[themes.index(x["name"]), x["rank"]] for x in m["tags"]
             if x["name"] in themes and x["rank"] >= 40 and not x["isMediaSpoiler"]]
        if k:
            rec["k"] = k
        demo = [x for x in m["tags"] if x["name"] in DEMOGRAPHICS]
        if demo:
            rec["dm"] = DEMOGRAPHICS.index(max(demo, key=lambda x: x["rank"])["name"])
        studios = [n["name"] for n in m["studios"]["nodes"]][:2]
        if studios:
            rec["d"] = studios
        if m["averageScore"]:
            rec["s"] = m["averageScore"]
        c = m["countryOfOrigin"]
        rec["c"] = COUNTRIES.index(c) if c in COUNTRIES else COUNTRIES.index("OTHER")
        img = (m["coverImage"] or {}).get("large") or ""
        if img.startswith(IMG_PREFIX):
            rec["img"] = img[len(IMG_PREFIX):]
        w = [services.index(x) for x in streams(m) if x in services]
        if w:
            rec["w"] = w
        rec["_rel"] = [e["node"]["id"] for e in m["relations"]["edges"]
                       if e["relationType"] in ("SEQUEL", "PREQUEL") and e["node"]["id"] in ids]
        rec["_date"] = (m["startDate"]["year"], m["startDate"].get("month") or 12)
        out.append(rec)

    # series = connected sequel/prequel chains (Attack on Titan S1 -> S2 -> S3 -> Final Season)
    parent = {r["id"]: r["id"] for r in out}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for r in out:
        for o in r["_rel"]:
            parent[find(r["id"])] = find(str(o))
    groups = defaultdict(list)
    for r in out:
        groups[find(r["id"])].append(r)
    series = []
    for members in groups.values():
        if not 2 <= len(members) <= 40:
            continue
        members.sort(key=lambda r: (r["_date"], r["t"]))
        first = members[0]["t"]
        label = re.sub(r"\s*(\(TV\)|Season \d+|\d+(st|nd|rd|th) Season)$", "", first).strip(" :")
        series.append({"t": label, "films": [r["id"] for r in members]})
    series.sort(key=lambda s: s["t"])
    for i, sr in enumerate(series):
        for rid in sr["films"]:
            next(r for r in out if r["id"] == rid)["q"] = i
    for r in out:
        r.pop("_rel"), r.pop("_date")
    print(f"{len(series)} series covering {sum(len(s['films']) for s in series)} shows")

    payload = {"source": "AniList (https://anilist.co) — MyAnimeList ids included", "built": time.strftime("%Y-%m-%d"),
               "imgPrefix": IMG_PREFIX, "genres": genres, "themes": themes, "demographics": DEMOGRAPHICS,
               "formats": FORMATS, "sources": SOURCES, "services": services, "countries": COUNTRIES, "series": series, "movies": out}
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {len(out)} shows -> {OUT} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
