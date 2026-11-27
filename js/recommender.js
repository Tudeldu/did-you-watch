// Taste model + recommender.
//
// 1. Your ranking ladder turns into a like-score per film in [-1, 1].
// 2. Liked films are grouped with weighted k-means in the 30-d taste space -> "taste clusters".
//    Each cluster has a centroid, a mass (how much you liked its members) and a spread.
// 3. Disliked / skipped films are kept as individual repulsion points.
// 4. Every proposal is either
//      - EXPLORE: a well-known film far away from everything you have touched so far
//                 (maps your taste quickly, and you have probably seen it), or
//      - EXPLOIT: pick a taste cluster (weighted by mass), score unseen films by
//                 cluster kernel + nearest liked films + shared directors - nearby dislikes.
//    Explore dominates while the profile is thin and fades to ~15%.

import { dist2 } from './data.js';
import { scoresFromRanking, signals } from './store.js';

// ------------------------------------------------------------ small utils
export function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const kernel = (d2, s) => Math.exp(-d2 / (2 * s * s));

function pickWeighted(items, weightOf, rand) {
  const ws = items.map(weightOf);
  const total = ws.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let i = 0; i < items.length; i++) { r -= ws[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

// ------------------------------------------------------------ clustering
function kmeansWeighted(points, k, cat, rand) {
  const D = cat.D;
  const vec = (p) => cat.vec(p.idx);
  // k-means++ seeding, first seed = most-liked film (stable clusters between renders)
  const centers = [Float32Array.from(vec(points.reduce((a, b) => (b.w > a.w ? b : a))))];
  while (centers.length < k) {
    const next = pickWeighted(points, (p) => p.w * Math.min(...centers.map((c) => dist2(vec(p), c))) + 1e-9, rand);
    centers.push(Float32Array.from(vec(next)));
  }
  let assign = new Array(points.length).fill(0);
  for (let iter = 0; iter < 30; iter++) {
    let moved = false;
    points.forEach((p, i) => {
      let best = 0, bd = Infinity;
      centers.forEach((c, j) => { const d = dist2(vec(p), c); if (d < bd) { bd = d; best = j; } });
      if (assign[i] !== best) { assign[i] = best; moved = true; }
    });
    centers.forEach((c, j) => {
      const acc = new Float32Array(D); let W = 0;
      points.forEach((p, i) => { if (assign[i] !== j) return; const v = vec(p); for (let d = 0; d < D; d++) acc[d] += v[d] * p.w; W += p.w; });
      if (W > 0) for (let d = 0; d < D; d++) c[d] = acc[d] / W;
    });
    if (!moved && iter > 0) break;
  }
  return centers.map((c, j) => {
    const members = points.filter((_, i) => assign[i] === j);
    const mass = members.reduce((a, p) => a + p.w, 0);
    const spread = Math.sqrt(members.reduce((a, p) => a + p.w * dist2(vec(p), c), 0) / (mass || 1));
    return { centroid: c, mass, sigma: Math.min(1.1, Math.max(0.45, spread * 1.3)), members: members.sort((a, b) => b.w - a.w) };
  }).filter((c) => c.members.length);
}

export function buildProfile(cat, state) {
  const scores = scoresFromRanking(state.ranking);
  const pos = [], neg = [];
  for (const [id, s] of scores) {
    const m = cat.byId.get(id); if (!m) continue;
    // the mid band (|s| <= 0.15) is neutral: seen, neither pulls nor pushes
    if (s > 0.2) pos.push({ idx: m.idx, w: s, rated: true });
    else if (s < -0.2) neg.push({ idx: m.idx, w: -s, rated: true });
  }
  // weak signals: "I'll watch it" is a mild like, "not for me" a mild dislike
  for (const { id, w } of signals(state)) {
    const m = cat.byId.get(id); if (!m || scores.has(id)) continue;
    (w > 0 ? pos : neg).push({ idx: m.idx, w: Math.abs(w), rated: false });
  }
  const rated = pos.filter((p) => p.rated).length;
  const k = rated < 3 ? 1 : Math.min(7, Math.round(Math.sqrt(rated / 1.5)));
  const clusters = pos.length ? kmeansWeighted(pos, Math.min(k, pos.length), cat, rng(7 + pos.length)) : [];
  clusters.sort((a, b) => b.mass - a.mass);
  return { scores, pos, neg, clusters, nRated: scores.size };
}

// ------------------------------------------------------------ recommending
export function recommend(cat, state, profile, opts = {}) {
  const rand = opts.rand || Math.random;
  const seen = excludedIds(cat, state);
  // optional filter (e.g. "only what's on my streaming services"): films it rejects are never proposed
  const exclude = opts.allow ? { has: (id) => seen.has(id) || !opts.allow(cat.byId.get(id)) } : seen;
  const n = profile.nRated;
  // Of what's left after random picks: explore (map new ground) vs exploit (your clusters)
  const pExplore = profile.clusters.length === 0 ? 1 : Math.max(0.15, 0.8 - n * 0.04);
  let mode = opts.mode || (opts.cluster ? 'exploit' : null);
  if (!mode) mode = rand() < randomShare(n) ? 'random' : rand() < pExplore ? 'explore' : 'exploit';
  // films whose poster is already loaded are preferred among near-equal picks (no visible loading)
  const ready = opts.isReady || (() => true);
  if (mode === 'random') return randomAcclaimed(cat, exclude, rand, ready);
  return mode === 'explore' ? explore(cat, state, profile, exclude, rand, ready) : exploit(cat, profile, exclude, rand, opts.cluster, ready);
}

/**
 * Share of proposals that ignore your profile entirely and pick a random highly rated film.
 * Stops one early like (say, an anime film) from taking over before the profile has breadth.
 */
export function randomShare(nWatched) {
  if (nWatched <= 10) return 0.5;
  if (nWatched <= 15) return 0.4;
  if (nWatched <= 20) return 0.3;
  if (nWatched <= 30) return 0.2;
  return 0.1;
}

/** Highly rated, reasonably well-known films: the pool for random picks. */
export function acclaimedPool(cat, exclude) {
  return cat.movies.filter((m) => m.acclaim >= 0.75 && m.viewsP >= 0.6 && !exclude.has(m.id));
}

function randomAcclaimed(cat, exclude, rand, ready) {
  const pool = acclaimedPool(cat, exclude);
  if (!pool.length) return null;
  // usually take one whose poster is already loaded (the app pre-warms a random handful)
  const warm = pool.filter(ready);
  const from = warm.length && rand() < 0.9 ? warm : pool;
  const movie = from[Math.floor(rand() * from.length)];
  return { movie, mode: 'random', reason: 'A random, highly rated pick.', alternates: [] };
}

export function excludedIds(cat, state) {
  const ex = new Set();
  state.ranking.forEach((id) => ex.add(id));
  Object.keys(state.seen).forEach((id) => ex.add(id));
  state.watch.forEach((w) => ex.add(w.id));
  Object.keys(state.skipped).forEach((id) => ex.add(id)); // "not interested" is permanent
  state.history.slice(-40).forEach((h) => ex.add(h.id));
  // series: only the next part you haven't seen is eligible (never Part II before Part I);
  // "not interested" in one part drops the rest of the series
  const done = (id) => state.ranking.includes(id) || state.seen[id];
  for (const sr of cat.series || []) {
    let open = false;
    for (const m of sr.films) {
      if (open || state.skipped[m.id]) { ex.add(m.id); open = true; continue; }
      if (!done(m.id)) open = true; // this is the next part; everything after it waits
    }
  }
  return ex;
}

function explore(cat, state, profile, exclude, rand, ready) {
  // touched = everything you've reacted to; we want well-known films far from all of it
  const touched = [...profile.pos, ...profile.neg].map((p) => cat.vec(p.idx));
  state.history.slice(-25).forEach((h) => { const m = cat.byId.get(h.id); if (m) touched.push(cat.vec(m.idx)); });
  const poolSize = Math.min(2500, 600 + profile.nRated * 40);
  const learn = learning(profile);
  const cands = [];
  // most-watched first: the films you have most likely seen
  for (let k = 0; k < cat.byViews.length && cands.length < poolSize; k++) {
    const m = cat.byViews[k];
    if (exclude.has(m.id)) continue;
    const v = cat.vec(m.idx);
    let dmin = touched.length ? Infinity : 1;
    for (const t of touched) { const d = dist2(v, t); if (d < dmin) dmin = d; }
    const familiar = 0.4 + 0.6 * m.viewsP; // watch count: how likely you've already seen it
    // while learning, highly rated films come first
    const acclaim = 1 - 0.85 * learn + 0.85 * learn * Math.pow(m.acclaim, 1.5);
    cands.push({ m, s: Math.sqrt(dmin) * familiar * acclaim + 0.15 * rand() });
  }
  cands.sort((a, b) => b.s - a.s);
  const top = cands.slice(0, 6);
  const pick = top.length && pickWeighted(top, (c) => (ready(c.m) ? 1 : 0.15), rand);
  return pick && {
    movie: pick.m, mode: 'explore', alternates: cands.slice(0, 14).map((c) => c.m),
    reason: profile.nRated < 3 ? 'Mapping your taste with a well-known film.' : 'Charting a corner of the map you haven’t rated yet.',
  };
}

/** 1 while the profile is empty, fading to 0 at ~25 rated films. */
const learning = (profile) => Math.max(0, 1 - profile.nRated / 25);

function exploit(cat, profile, exclude, rand, forced, ready) {
  const learn = learning(profile);
  const cluster = forced || pickWeighted(profile.clusters, (c) => Math.pow(c.mass, 0.7), rand);
  const N = cat.movies.length;
  // pass 1: cluster kernel for every film, keep the closest few hundred
  const pre = [];
  for (let i = 0; i < N; i++) {
    const m = cat.movies[i];
    if (exclude.has(m.id)) continue;
    pre.push({ m, k: kernel(dist2(cat.vec(i), cluster.centroid), cluster.sigma) });
  }
  pre.sort((a, b) => b.k - a.k);
  const shortlist = pre.slice(0, 350);

  // directors you liked / disliked
  const dirScore = new Map();
  for (const [id, s] of profile.scores) {
    const m = cat.byId.get(id);
    (m?.d || []).forEach((d) => { const cur = dirScore.get(d) || 0; if (Math.abs(s) > Math.abs(cur)) dirScore.set(d, s); });
  }

  for (const c of shortlist) {
    const v = cat.vec(c.m.idx);
    let near = 0, nearIdx = [];
    for (const p of profile.pos) {
      const k = p.w * kernel(dist2(v, cat.vec(p.idx)), 0.38);
      if (k > 0.05) nearIdx.push({ idx: p.idx, k, rated: p.rated });
      if (k > near) near = k;
    }
    let repel = 0;
    for (const n of profile.neg) repel = Math.max(repel, n.w * kernel(dist2(v, cat.vec(n.idx)), 0.4));
    let dir = 0;
    (c.m.d || []).forEach((d) => { if (dirScore.has(d)) dir = Math.max(dir, dirScore.get(d)); });
    c.dir = dir;
    c.near = nearIdx.filter((n) => n.rated).sort((a, b) => b.k - a.k).slice(0, 2);
    c.s = c.k + 0.6 * near - 0.9 * repel + 0.3 * dir + 0.12 * c.m.fameP + (0.05 + 0.4 * learn) * c.m.acclaim;
  }
  shortlist.sort((a, b) => b.s - a.s);
  const top = shortlist.slice(0, 8);
  if (!top.length) return null;
  const best = top[0].s;
  const pick = pickWeighted(top, (c) => Math.exp((c.s - best) / 0.08) * (ready(c.m) ? 1 : 0.3), rand);

  const names = pick.near.map((n) => cat.movies[n.idx].t);
  let reason = `From your “${describeCluster(cat, cluster)}” cluster`;
  if (names.length) reason += ` — close to ${names.map((t) => `<b>${escapeHtml(t)}</b>`).join(' and ')}`;
  if (pick.dir > 0.3) reason += `. Same director as something you liked`;
  return { movie: pick.m, mode: 'exploit', reason: reason + '.', cluster, alternates: shortlist.slice(0, 14).map((c) => c.m) };
}

// ------------------------------------------------------------ describing clusters
export function describeCluster(cat, cluster, long = false) {
  if (cat.describe) return cat.describe(cluster.centroid, long); // anime has its own axes
  const c = cluster.centroid, { OFF, genres, regions } = cat;
  const gv = genres.map((g, i) => ({ i, v: c[OFF.genre + i] })).sort((a, b) => b.v - a.v);
  const gl = gv.filter((g, j) => j < (long ? 3 : 2) && g.v > gv[0].v * 0.45).map((g) => cat.dimNames[g.i]);
  const parts = [gl.join(' & ')];
  const year = cat.yearAt(c[OFF.era] / 0.85);
  parts.push(year < 1960 ? 'classics' : `${String(Math.floor(year / 10) * 10).slice(2)}s`);
  const fame = c[OFF.fame] / 0.6;
  if (fame > 0.78) parts.push('crowd-pleasers'); else if (fame < 0.38) parts.push('deep cuts');
  let rb = 0, rv = 0;
  regions.forEach((r, i) => { if (c[OFF.region + i] > rv) { rv = c[OFF.region + i]; rb = i; } });
  if (regions[rb] !== 'us' && rv > 0.3) parts.push(cat.dimNames[OFF.region + rb].split(' ')[0].replace('South', 'South Asian'));
  return parts.filter(Boolean).join(' · ');
}

// ------------------------------------------------------------ 2-d taste map (PCA)
export function pca2(cat, idxs) {
  const D = cat.D, n = idxs.length;
  const mean = new Float64Array(D);
  idxs.forEach((i) => { const v = cat.vec(i); for (let d = 0; d < D; d++) mean[d] += v[d] / n; });
  const centered = idxs.map((i) => { const v = cat.vec(i); return Float64Array.from({ length: D }, (_, d) => v[d] - mean[d]); });
  const comps = [];
  for (let c = 0; c < 2; c++) {
    let w = Float64Array.from({ length: D }, (_, d) => Math.sin(d * 1.7 + c * 3.1 + 1));
    for (let it = 0; it < 60; it++) {
      const nw = new Float64Array(D);
      for (const x of centered) { let p = 0; for (let d = 0; d < D; d++) p += x[d] * w[d]; for (let d = 0; d < D; d++) nw[d] += p * x[d]; }
      for (const prev of comps) { let p = 0; for (let d = 0; d < D; d++) p += nw[d] * prev[d]; for (let d = 0; d < D; d++) nw[d] -= p * prev[d]; }
      const norm = Math.hypot(...nw) || 1; w = nw.map((x) => x / norm);
    }
    comps.push(w);
  }
  const pts = centered.map((x) => comps.map((w) => x.reduce((a, v, d) => a + v * w[d], 0)));
  const axisLabel = (w) => {
    const order = [...w].map((v, d) => ({ v, d })).sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
    const pos = order.filter((o) => o.v > 0).slice(0, 2).map((o) => cat.dimNames[o.d]);
    const neg = order.filter((o) => o.v < 0).slice(0, 2).map((o) => cat.dimNames[o.d]);
    return { pos: pos.join(', '), neg: neg.join(', ') };
  };
  return { pts, axes: comps.map(axisLabel), project: (v) => comps.map((w) => v.reduce((a, x, d) => a + (x - mean[d]) * w[d], 0)) };
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
