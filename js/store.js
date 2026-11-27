// Persistence (localStorage) and the ranking -> score mapping.
//
// The ranking is ONE ordered list, best at the top. Two sentinels mark the "mid" band:
//   [ loved ... liked,  MID_TOP,  meh ... meh,  MID_BOT,  disliked ... hated ]

export const MID_TOP = '|mid-top';
export const MID_BOT = '|mid-bottom';
const KEY = 'did-you-watch.v1';

// favorites: films picked in calibration as "really loved" (strong likes until placed on the ladder)
// calibrated: when calibration was done or skipped (null = show it)
const fresh = () => ({ v: 1, ranking: [MID_TOP, MID_BOT], seen: {}, skipped: {}, watch: [], history: [], ratedAt: {}, favorites: {}, calibrated: null });

export function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && Array.isArray(s.ranking) && s.ranking.includes(MID_TOP)) return { ...fresh(), ...s };
  } catch { /* fall through */ }
  return fresh();
}

export function save(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { console.warn('could not save', e); }
}

export function reset() { const s = fresh(); save(s); return s; }

export function importState(json) {
  const s = JSON.parse(json);
  if (!s || !Array.isArray(s.ranking) || !s.ranking.includes(MID_TOP) || !s.ranking.includes(MID_BOT)) throw new Error('Not a Did-you-watch backup file.');
  const merged = { ...fresh(), ...s };
  save(merged);
  return merged;
}

export function log(state, id, a) {
  state.history.push({ id, a, at: Date.now() });
  if (state.history.length > 400) state.history.splice(0, state.history.length - 400);
}

/** Map<id, score in [-1, 1]> from ladder position. */
export function scoresFromRanking(ranking) {
  const top = ranking.indexOf(MID_TOP), bot = ranking.indexOf(MID_BOT);
  const above = ranking.slice(0, top), mid = ranking.slice(top + 1, bot), below = ranking.slice(bot + 1);
  const out = new Map();
  above.forEach((id, j) => out.set(id, 0.25 + 0.75 * (above.length - j) / above.length));
  mid.forEach((id, j) => out.set(id, 0.15 - 0.3 * (j + 0.5) / mid.length));
  below.forEach((id, j) => out.set(id, -(0.25 + 0.75 * (j + 1) / below.length)));
  return out;
}

/** Weak signals that are not ladder ratings. */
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

export function unrate(state, id) {
  state.ranking = state.ranking.filter((x) => x !== id);
  delete state.favorites[id];
  delete state.ratedAt[id];
}

export function zoneOf(ranking, id) {
  const i = ranking.indexOf(id), top = ranking.indexOf(MID_TOP), bot = ranking.indexOf(MID_BOT);
  return i < top ? 'liked' : i < bot ? 'mid' : 'disliked';
}
