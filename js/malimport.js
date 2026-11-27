// Import a MyAnimeList list export (myanimelist.net → Profile → Export → Anime List).
// MAL hands out an .xml.gz; the browser unzips it itself (DecompressionStream), nothing is uploaded.
//
// Mapping (MAL scores 1–10 → tiers):
//   9–10 Loved it · 7–8 Good · 5–6 Mid · 3–4 Bad · 1–2 Hated it
//   no score + Dropped        → Bad (dropping is a signal)
//   no score + other statuses → "seen" (never proposed again, no effect on taste)
//   Plan to Watch             → Up next
// Shows you already rated in this app keep your rating here.

import { placeAt, tierEndGap } from './store.js';

const TIER_OF = (score) => (score >= 9 ? 'loved' : score >= 7 ? 'good' : score >= 5 ? 'mid' : score >= 3 ? 'bad' : 'hated');

export async function readMalExport(file) {
  let text;
  const gz = file.name.endsWith('.gz') || (await file.slice(0, 2).arrayBuffer().then((b) => new Uint8Array(b))).join() === '31,139';
  if (gz) {
    if (!('DecompressionStream' in window)) throw new Error('This browser can’t unzip .gz files — unzip the export first and pick the .xml.');
    text = await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).text();
  } else {
    text = await file.text();
  }
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const rows = [...doc.querySelectorAll('myanimelist > anime')];
  if (!rows.length) throw new Error('That doesn’t look like a MyAnimeList anime list export.');
  const val = (el, tag) => el.querySelector(tag)?.textContent.trim() || '';
  return rows.map((el) => ({
    mal: +val(el, 'series_animedb_id'), title: val(el, 'series_title'),
    score: +val(el, 'my_score') || 0, status: val(el, 'my_status'),
  }));
}

export function applyMalImport(cat, state, entries) {
  const res = { rated: 0, seen: 0, planned: 0, kept: 0, missing: 0 };
  const already = new Set(state.ranking);
  const byTier = { loved: [], good: [], mid: [], bad: [], hated: [] };
  for (const e of entries) {
    const m = cat.byMal.get(e.mal);
    if (!m) { res.missing++; continue; }
    if (already.has(m.id)) { res.kept++; continue; }
    if (/plan/i.test(e.status)) {
      if (!state.watch.some((w) => w.id === m.id)) { state.watch.push({ id: m.id, at: Date.now() }); res.planned++; }
    } else if (e.score) {
      byTier[TIER_OF(e.score)].push({ m, score: e.score });
    } else if (/drop/i.test(e.status)) {
      byTier.bad.push({ m, score: 0 });
    } else {
      state.seen[m.id] = Date.now(); res.seen++;
    }
  }
  for (const [key, list] of Object.entries(byTier)) {
    list.sort((a, b) => b.score - a.score || b.m.p - a.m.p) // higher MAL score first inside a tier
      .forEach(({ m }) => { placeAt(state, m.id, tierEndGap(state.ranking, key)); res.rated++; });
  }
  return res;
}
