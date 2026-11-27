// Persistence (localStorage) and the tier list -> score mapping.
//
// The ranking is ONE ordered list, best first, split into five tiers by four separators:
//   [ loved…, |good, good…, |mid, mid…, |bad, bad…, |hated, hated… ]
// Order inside a tier is kept (top of a tier = a bit more liked), so you can fine-tune later.

export const TIERS = [
  { key: 'loved', label: 'Loved it', score: 1.0 },
  { key: 'good', label: 'Good', score: 0.55 },
  { key: 'mid', label: 'Mid', score: 0 },
  { key: 'bad', label: 'Bad', score: -0.55 },
  { key: 'hated', label: 'Hated it', score: -1.0 },
];
const SEP = { good: '|good', mid: '|mid', bad: '|bad', hated: '|hated' };
export const isSep = (x) => x.startsWith('|');
let KEY = 'did-you-watch.v1';
/** Each media type (movies, anime) keeps its own tier list, history and settings. */
export function useKey(k) { KEY = k; }
const VERSION = 2;

// calibrated: when calibration was done or skipped (null = show it)
const fresh = () => ({
  v: VERSION, ranking: [SEP.good, SEP.mid, SEP.bad, SEP.hated],
  seen: {}, skipped: {}, watch: [], history: [], ratedAt: {}, favorites: {}, calibrated: null,
});

/** v1 had one ladder with a mid band; split it into the five tiers. */
function migrate(s) {
  if (s.v === VERSION) return s;
  const r = s.ranking || [], top = r.indexOf('|mid-top'), bot = r.indexOf('|mid-bottom');
  const liked = r.slice(0, top), mid = r.slice(top + 1, bot), disliked = r.slice(bot + 1);
  const split = (list, frac) => [list.slice(0, Math.ceil(list.length * frac)), list.slice(Math.ceil(list.length * frac))];
  const [loved, good] = split(liked, 0.4);            // top ~40% of the old liked zone were the "loved" ones
  const [bad, hated] = split(disliked, 0.6);          // bottom ~40% of the dislikes were the "hated" ones
  loved.push(...Object.keys(s.favorites || {}).filter((id) => !r.includes(id))); // calibration picks -> Loved it
  return {
    ...s, v: VERSION, favorites: {},
    ranking: [...loved, SEP.good, ...good, SEP.mid, ...mid, SEP.bad, ...bad, SEP.hated, ...hated],
  };
}

const valid = (s) => s && Array.isArray(s.ranking) && (s.ranking.includes(SEP.mid) || s.ranking.includes('|mid-top'));

export function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (valid(s)) { const m = migrate({ ...fresh(), ...s }); if (m !== s) save(m); return m; }
  } catch { /* fall through */ }
  return fresh();
}

export function save(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { console.warn('could not save', e); }
}

export function reset() { const s = fresh(); save(s); return s; }

export function importState(json) {
  const s = JSON.parse(json);
  if (!valid(s)) throw new Error('Not a Did-you-watch backup file.');
  const merged = migrate({ ...fresh(), ...s });
  save(merged);
  return merged;
}

export function log(state, id, a) {
  state.history.push({ id, a, at: Date.now() });
  if (state.history.length > 400) state.history.splice(0, state.history.length - 400);
}

/** { loved: [ids], good: [...], mid, bad, hated } */
export function tiers(ranking) {
  const out = Object.fromEntries(TIERS.map((t) => [t.key, []]));
  let cur = 'loved';
  for (const x of ranking) {
    if (isSep(x)) cur = x.slice(1); else out[cur].push(x);
  }
  return out;
}

export const ratedCount = (ranking) => ranking.filter((x) => !isSep(x)).length;

/** Gap index right after the last film of a tier (= "add to this tier"). */
export function tierEndGap(ranking, key) {
  const i = TIERS.findIndex((t) => t.key === key);
  const next = TIERS[i + 1];
  return next ? ranking.indexOf(SEP[next.key]) : ranking.length;
}

/** Map<id, score in [-1, 1]>: the tier's score, ±0.15 by position inside the tier. */
export function scoresFromRanking(ranking) {
  const out = new Map(), t = tiers(ranking);
  for (const { key, score } of TIERS) {
    const list = t[key];
    list.forEach((id, j) => {
      const s = score + 0.3 * (0.5 - (j + 0.5) / list.length);
      out.set(id, Math.max(-1, Math.min(1, s)));
    });
  }
  return out;
}

export function tierOf(ranking, id) {
  for (const [key, ids] of Object.entries(tiers(ranking))) if (ids.includes(id)) return key;
  return null;
}

/** Weak signals that are not ratings. */
export function signals(state) {
  const out = [];
  state.watch.forEach((w) => out.push({ id: w.id, w: 0.3 }));
  Object.keys(state.skipped).forEach((id) => out.push({ id, w: -0.2 }));
  return out;
}

/** Insert (or move) `id` at gap `gap` of the ranking *without* `id` in it (0 = very top). */
export function placeAt(state, id, gap) {
  const r = state.ranking;
  const cur = r.indexOf(id);
  if (cur !== -1) r.splice(cur, 1);
  r.splice(gap, 0, id);
  state.ratedAt[id] = Date.now();
  delete state.seen[id];
  delete state.skipped[id];
  delete state.favorites[id];
  state.watch = state.watch.filter((w) => w.id !== id);
}

/** Add films to the end of a tier (skips ones already rated). */
export function addToTier(state, ids, key) {
  ids.filter((id) => !state.ranking.includes(id)).forEach((id) => placeAt(state, id, tierEndGap(state.ranking, key)));
}

export function unrate(state, id) {
  state.ranking = state.ranking.filter((x) => x !== id);
  delete state.favorites[id];
  delete state.ratedAt[id];
}
