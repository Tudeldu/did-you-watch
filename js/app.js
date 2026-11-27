import { currentMedia, switchMedia, MEDIA } from './media.js';
import { readMalExport, applyMalImport } from './malimport.js';
import * as streaming from './streaming.js';
import * as store from './store.js';
import { TIERS, tiers, tierEndGap, ratedCount } from './store.js';
import { buildProfile, recommend, describeCluster, pca2, rng, acclaimedPool, excludedIds, escapeHtml as esc } from './recommender.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const HOUR = 3600 * 1000;

const media = currentMedia(); // movies or anime: catalog, posters, wording, links
store.useKey(media.storeKey);
let cat, state, profile;
let current = null;      // { movie, mode, reason, cluster? }
let stage = 'ask';       // 'ask' | 'try'
let undoSnapshot = null;

// ================================================================= boot
(async function init() {
  document.body.dataset.media = media.key;
  $('#media-switch').innerHTML = Object.values(MEDIA).map((x) =>
    `<button data-media="${x.key}" aria-pressed="${x.key === media.key}" class="${x.key === media.key ? 'on' : ''}">${x.label}</button>`).join('');
  $$('#media-switch button').forEach((b) => { b.onclick = () => { if (b.dataset.media !== media.key) switchMedia(b.dataset.media); }; });
  try {
    cat = await media.load();
  } catch (e) {
    $('#view-watch').innerHTML = `<div class="empty"><h2>Couldn’t load the ${media.label.toLowerCase()} catalog</h2>
      <p>${esc(e.message)}</p><p class="muted">If you opened <code>index.html</code> directly from disk, serve the folder instead
      (e.g. <code>python -m http.server</code>) — browsers block <code>fetch</code> on <code>file://</code>.</p></div>`;
    return;
  }
  state = store.load();
  state.filter = state.filter || { on: false, region: null, services: [] };
  refreshProfile();
  if (media.key === 'movies' && state.filter.on) loadAvailability(); // runs in the background
  window.addEventListener('hashchange', route);
  document.addEventListener('keydown', onKey);
  $('#sheet').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });
  nextProposal();
  route();
})();

function refreshProfile() {
  profile = buildProfile(cat, state);
  const rated = ratedCount(state.ranking);
  $('#count-rated').textContent = rated || '';
  $('#count-next').textContent = state.watch.length || '';
}

function commit() { store.save(state); refreshProfile(); }
function snapshot() { undoSnapshot = { state: JSON.stringify(state), current, stage }; }

// ================================================================= routing
function route() {
  const tab = (location.hash || '#watch').slice(1);
  const views = ['watch', 'portfolio', 'next', 'settings'];
  const active = views.includes(tab) ? tab : 'watch';
  views.forEach((v) => { $(`#view-${v}`).hidden = v !== active; });
  $$('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === active));
  if (active === 'watch') renderWatch();
  if (active === 'portfolio') renderPortfolio();
  if (active === 'next') renderNext();
  if (active === 'settings') renderSettings();
  window.scrollTo(0, 0);
}
const go = (tab) => { if (location.hash === `#${tab}`) route(); else location.hash = tab; };

function onKey(e) {
  if (e.target.matches('input, textarea')) return;
  if (!$('#sheet').hidden) { if (e.key === 'Escape') closeSheet(); return; }
  if ($('#view-watch').hidden || !current || !state.calibrated) return;
  const k = e.key.toLowerCase();
  if (k === 'y') (stage === 'ask' ? answerYes : tryIt)();
  if (k === 'n') (stage === 'ask' ? answerNo : passOn)();
}

// ================================================================= posters
function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

function posterHtml(m, cls = '') {
  const src = media.posterUrl(m, cls === 'big');
  const img = src ? `<img src="${esc(src)}" alt="" ${cls === 'big' ? 'fetchpriority="high"' : 'loading="lazy"'}>` : '';
  return `<div class="poster ${cls} ${img ? 'has-img' : ''}" data-poster="${m.id}" style="--h:${hue(m.t)}">
    ${img}<span class="poster-fallback">${esc(m.t)}</span></div>`;
}

/** Fill in posters (movies: from Wikipedia) and plots once they arrive. */
function hydrate(root = document) {
  const els = media.needsPosterFetch
    ? $$('[data-poster]', root).filter((el) => !el.classList.contains('has-img') && !el.dataset.loading) : [];
  const plots = $$('[data-plot]', root);
  // batched: one request covers 20 (movies) or 50 (anime) titles
  media.warm([...els.map((el) => el.dataset.poster), ...plots.map((el) => el.dataset.plot)].map((id) => cat.byId.get(id)).filter(Boolean));
  els.forEach((el) => {
    const m = cat.byId.get(el.dataset.poster); if (!m) return;
    el.dataset.loading = '1';
    media.summary(m).then((s) => {
      if (!s?.img) return;
      const img = new Image(); img.alt = ''; img.src = s.img;
      img.onload = () => { el.prepend(img); el.classList.add('has-img'); };
    });
  });
  plots.forEach((el) => {
    const m = cat.byId.get(el.dataset.plot);
    media.summary(m).then((s) => { if (s?.text) { el.textContent = s.text; el.classList.remove('loading'); } else el.remove(); });
  });
}

const meta = (m) => media.meta(m).map(esc).join(' <span class="dot">·</span> ');

const links = (m) => media.links(m);

// ================================================================= watch view
function nextProposal(opts = {}) {
  const now = Date.now();
  const due = !opts.cluster && state.watch.find((w) => now - w.at > 4 * HOUR && now - (w.asked || 0) > 20 * HOUR);
  if (due && cat.byId.has(due.id)) {
    current = { movie: cat.byId.get(due.id), mode: 'reminder', reason: 'It’s on your <b>Up next</b> list — did you get to it?' };
  } else {
    current = recommend(cat, state, profile, { ...opts, isReady: media.isReady, allow: filterAllow() });
  }
  stage = 'ask';
}

/** While idle, fetch posters / plots for what most likely comes next (both modes, every cluster). */
let warmToken = 0;
function warmUpcoming() {
  const token = ++warmToken; // a newer card cancels the previous warm-up
  if (!media.needsPosterFetch) {
    // anime: covers ship with the catalog, only plots are fetched — one batched request per card
    // (AniList allows ~30 requests a minute)
    media.warm([current?.movie, ...(current?.alternates || []).slice(0, 30)].filter(Boolean));
    return;
  }
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 30));
  const warm = media.warm;
  if (current?.alternates) warm(current.alternates.slice(0, 8));
  // a random handful of the acclaimed pool, so random picks have their poster ready as well
  const allow = filterAllow();
  const pool = acclaimedPool(cat, excludedIds(cat, state)).filter((m) => !allow || allow(m));
  warm(Array.from({ length: Math.min(6, pool.length) }, () => pool[Math.floor(Math.random() * pool.length)]));
  // one recommendation pass per idle slot, so a tap is never stuck behind this work
  const tasks = [{ mode: 'explore' }, ...profile.clusters.map((c) => ({ cluster: c }))];
  const step = () => {
    if (token !== warmToken || !tasks.length) return;
    const r = recommend(cat, state, profile, { ...tasks.shift(), rand: rng(state.history.length), allow: filterAllow() });
    if (r) warm([r.movie, ...r.alternates.slice(0, 6)]);
    idle(step);
  };
  idle(step);
}

// ================================================================= calibration
const CALIB_SIZE = 56; // 7 × 8 on wide screens, 4 × 14 on tablets, 2 × 28 on phones

/**
 * Calibration "units": a film, or a whole series as one tile (Godfather 1–3 = one choice).
 * Watch count of a series = the average of its films.
 */
function calibrationUnits() {
  const rated = new Set(state.ranking);
  const units = [];
  cat.series.forEach((sr) => {
    if (sr.films.every((m) => rated.has(m.id))) return;
    const views = sr.films.reduce((a, m) => a + m.viewsP, 0) / sr.films.length; // watch count (percentile)
    units.push({ key: `s:${sr.id}`, films: sr.films, cover: sr.films[0], title: sr.t,
      sub: `${sr.films.length} ${media.seriesPart} · ${sr.films[0].y}–${sr.films[sr.films.length - 1].y}`,
      views, genres: new Set(sr.films.flatMap((m) => m.g)) });
  });
  cat.movies.forEach((m) => {
    if (m.series != null || rated.has(m.id) || media.calibExclude(m)) return;
    units.push({ key: m.id, films: [m], cover: m, title: m.t, sub: String(m.y), views: m.viewsP, genres: new Set(m.g) });
  });
  return units.sort((a, b) => b.views - a.views);
}

/** The 3 most-watched units of every genre (no repeats), trimmed or topped up to exactly 56, shuffled. */
function calibrationSet() {
  const units = calibrationUnits(); // most watched first
  const taken = new Set(), out = [];
  cat.genres.forEach((g, gi) => {
    units.filter((u) => u.genres.has(gi) && !taken.has(u.key)).slice(0, 3)
      .forEach((u) => { taken.add(u.key); out.push(u); });
  });
  out.sort((a, b) => b.views - a.views).splice(CALIB_SIZE);              // too many: drop the least watched
  for (const u of units) { if (out.length >= CALIB_SIZE) break; if (!taken.has(u.key)) { taken.add(u.key); out.push(u); } }
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

let calib = null; // { units, picked: Set<key> }
function renderCalibration(v) {
  if (!calib) calib = { units: calibrationSet(), picked: new Set() };
  const label = (k) => (k ? `I loved ${k === 1 ? 'this one' : `these ${k}`}` : `Tap the ${media.many} you loved`);
  v.innerHTML = `
    <section class="calib">
      <div class="calib-head">
        <p class="eyebrow">Let’s calibrate</p>
        <h1>Which of these did you <em>really</em> love?</h1>
        <p class="muted">Pick only the ${media.many} you truly loved — the ones you’d happily watch again. Leave out anything you
          just liked, didn’t like or haven’t seen: ${media.many} you don’t pick have no effect at all. Pick as many as you want.</p>
        ${media.key === 'anime' ? `<p class="calib-import">Have a MyAnimeList account? ${malButton('Import your list instead')}</p>` : ''}
      </div>
      <ul class="calib-grid">${calib.units.map((u) => `
        <li><button class="calib-tile ${calib.picked.has(u.key) ? 'on' : ''}" data-key="${esc(u.key)}" aria-pressed="${calib.picked.has(u.key)}">
          ${posterHtml(u.cover, 'grid')}<span class="calib-check" aria-hidden="true">♥</span>
          ${u.films.length > 1 ? `<span class="calib-stack" aria-hidden="true">${u.films.length} ${media.seriesPart}</span>` : ''}
          <span class="calib-title">${esc(u.title)}</span><span class="calib-year">${esc(u.sub)}</span>
        </button></li>`).join('')}
      </ul>
      <div class="calib-bar">
        <button class="btn yes" id="calib-done" ${calib.picked.size ? '' : 'disabled'}>${label(calib.picked.size)}</button>
        <button class="btn ghost" id="calib-skip">Nothing here I love — skip</button>
      </div>
    </section>`;
  $$('.calib-tile', v).forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.key;
      calib.picked.has(k) ? calib.picked.delete(k) : calib.picked.add(k);
      b.classList.toggle('on'); b.setAttribute('aria-pressed', calib.picked.has(k));
      const done = $('#calib-done'); done.disabled = !calib.picked.size; done.textContent = label(calib.picked.size);
    };
  });
  $('#calib-done').onclick = () => finishCalibration(calib.units.filter((u) => calib.picked.has(u.key)).flatMap((u) => u.films.map((m) => m.id)));
  $('#calib-skip').onclick = () => finishCalibration([]);
  bindMalImport(v);
  hydrate(v);
}

function finishCalibration(ids) {
  store.addToTier(state, ids, 'loved'); // calibration picks go straight into "Loved it" (a series: all its films)
  state.calibrated = Date.now();
  calib = null;
  commit();
  nextProposal(); renderWatch(); window.scrollTo(0, 0);
}

function renderWatch() {
  const v = $('#view-watch');
  if (!state.calibrated) { renderCalibration(v); return; }
  if (!current) {
    v.innerHTML = filterBar() + (filterAllow()
      ? `<div class="empty"><h2>Nothing left on your services.</h2><p class="muted">Every ${media.one} we’d suggest that’s on them, you’ve already answered. Add a service or turn the filter off.</p></div>`
      : `<div class="empty"><h2>You’ve been through the whole catalog.</h2><p class="muted">Impressive. Clear your “not interested” ${media.many} in settings to see them again.</p></div>`);
    bindFilterBar(v);
    return;
  }
  const m = current.movie;
  if (stage === 'ask') {
    v.innerHTML = `
      <article class="card ask">
        <div class="card-poster">${posterHtml(m, 'big')}</div>
        <div class="card-body">
          <p class="eyebrow">Did you watch</p>
          <h1 class="title">${esc(m.t)}<span class="q">?</span></h1>
          <p class="meta">${metaShort(m)}</p>${seriesTag(m)}
          <div class="actions">
            <button class="btn yes" id="btn-a">Yes</button>
            <button class="btn no" id="btn-b">${current.mode === 'reminder' ? 'Not yet' : 'No'}</button>
          </div>
          <button class="link" id="btn-c">Not interested</button>
        </div>
      </article>`;
  } else {
    // deciding whether to watch it: give enough to judge
    const facts = media.facts(cat, m).map(([dt, dd]) => `<div><dt>${dt}</dt><dd>${dd}</dd></div>`);
    v.innerHTML = `
      <article class="card try">
        <div class="card-poster">${posterHtml(m, 'big')}</div>
        <div class="card-body">
          <p class="eyebrow">Watch it tonight?</p>
          <h1 class="title">${esc(m.t)}</h1>
          <p class="meta">${metaShort(m)}</p>${seriesTag(m)}
          <dl class="facts">${facts.join('')}</dl>
          <p class="where" id="where" hidden></p>
          <p class="plot loading" data-plot="${m.id}">${esc(media.cachedText(m) || 'Loading the plot…')}</p>
          <div class="links">${links(m)}</div>
          <div class="actions">
            <button class="btn yes" id="btn-a">I’ll watch it</button>
            <button class="btn no" id="btn-b">Another one</button>
          </div>
          <button class="link" id="btn-c">Not interested</button>
        </div>
      </article>`;
  }
  const ask = stage === 'ask';
  $('#btn-a').onclick = ask ? answerYes : tryIt;
  $('#btn-b').onclick = ask ? answerNo : passOn;
  $('#btn-c').onclick = notInterested;
  v.insertAdjacentHTML('afterbegin', filterBar());
  bindFilterBar(v);
  if (stage === 'try') showWhere(m);
  hydrate(v);
  warmUpcoming();
}

function seriesTag(m) {
  if (m.series == null) return '';
  const sr = cat.series[m.series];
  return `<p class="series-tag">Part ${m.part} of ${sr.films.length} · ${esc(sr.t)}</p>`;
}

const metaShort = meta;

function answerYes() {
  const m = current.movie;
  openLadder(m, (gap) => {
    snapshot();
    store.placeAt(state, m.id, gap);
    store.log(state, m.id, 'rated');
    commit();
    nextProposal(); renderWatch();
  });
}

function answerNo() {
  const m = current.movie;
  if (current.mode === 'reminder') {
    const w = state.watch.find((x) => x.id === m.id); if (w) w.asked = Date.now();
    commit();
    nextProposal(); renderWatch(); return;
  }
  store.log(state, m.id, 'unseen');
  store.save(state);
  stage = 'try'; renderWatch();
}

function tryIt() {
  snapshot();
  state.watch.push({ id: current.movie.id, at: Date.now() });
  commit();
  nextProposal(); renderWatch();
}

function passOn() { nextProposal(); renderWatch(); }

/** Not interested: never propose it again, and treat it as a mild dislike. */
function notInterested() {
  const m = current.movie;
  state.skipped[m.id] = Date.now();
  state.watch = state.watch.filter((w) => w.id !== m.id);
  store.log(state, m.id, 'skip');
  commit();
  nextProposal(); renderWatch();
}

// ================================================================= tier list
/**
 * Tier list markup for `r` (a ranking). Each tier row is a tap target ("add at the end of this tier");
 * each film is one too ("put it just before this film"). Gap indices refer to `r`.
 */
function tierListHtml(r, { size = 'tl', captions = false, emptyHint = true } = {}) {
  const t = tiers(r);
  const idx = new Map(r.map((id, i) => [id, i]));
  return `<div class="tierlist">${TIERS.map(({ key, label }) => {
    const end = tierEndGap(r, key);
    const films = t[key].map((id) => {
      const m = cat.byId.get(id); if (!m) return '';
      return `<button class="tl-film" data-i="${idx.get(id)}" data-id="${id}" title="${esc(m.t)} (${m.y})">${posterHtml(m, size)}${captions ? `<span class="tl-cap">${esc(m.t)}</span>` : ''}</button>`;
    }).join('');
    return `<div class="tier tier-${key}" data-gap="${end}">
      <div class="tier-label" data-gap="${end}"><span>${label}</span><small>${t[key].length || ''}</small></div>
      <div class="tier-films" data-gap="${end}">${films}${emptyHint ? '<span class="tl-add" aria-hidden="true">+</span>' : ''}</div>
    </div>`;
  }).join('')}</div>`;
}

function openLadder(movie, onPlace) {
  // the ranking as it would be without this movie (re-ranking moves it)
  const r = state.ranking.filter((id) => id !== movie.id);
  const isMove = state.ranking.includes(movie.id);

  openSheet(`
    <header class="ladder-head">
      ${posterHtml(movie, 'small')}
      <div>
        <h2 id="sheet-title">Did you <em>like</em> ${esc(movie.t)}?</h2>
        <p class="muted">Not whether it’s good — whether <b>you</b> enjoyed it. Tap a tier, or a film to slot it in just before.</p>
      </div>
      <button class="icon-btn" data-close aria-label="Close">✕</button>
    </header>
    <div class="ladder-scroll">${tierListHtml(r)}</div>
    ${isMove ? '<footer class="ladder-foot"><button class="link danger" id="btn-unrate">Remove from my portfolio</button></footer>' : ''}`, 'ladder-sheet');

  const panel = $('.sheet-panel');
  const list = $('.tierlist', panel);
  let marker = null;
  const target = (e) => {
    const film = e.target.closest('.tl-film');
    if (film) return { gap: +film.dataset.i, el: film, cls: 'ins-before' };
    const tier = e.target.closest('.tier');
    return tier ? { gap: +tier.dataset.gap, el: tier, cls: 'ins-tier' } : null;
  };
  const clear = () => { if (marker) marker.el.classList.remove(marker.cls); marker = null; };
  list.addEventListener('pointermove', (e) => { const g = target(e); if (g?.el === marker?.el) return; clear(); marker = g; if (g) g.el.classList.add(g.cls); });
  list.addEventListener('pointerleave', clear);
  list.addEventListener('click', (e) => {
    const g = target(e); if (!g) return;
    g.el.classList.add(g.cls, 'chosen');
    setTimeout(() => { closeSheet(); onPlace(g.gap); }, 70);
  });
  const un = $('#btn-unrate', panel);
  if (un) un.onclick = () => { snapshot(); store.unrate(state, movie.id); commit(); closeSheet(); toast(`Removed <b>${esc(movie.t)}</b>.`); route(); };
  hydrate(panel);
}

// ================================================================= sheet + toast
function openSheet(html, cls = '') {
  const s = $('#sheet'); const p = $('.sheet-panel', s);
  p.className = `sheet-panel ${cls}`; p.innerHTML = html; s.hidden = false;
  document.body.classList.add('no-scroll');
}
function closeSheet() { $('#sheet').hidden = true; document.body.classList.remove('no-scroll'); }

let toastTimer;
function toast(html, undo = true) {
  const t = $('#toast');
  t.innerHTML = `<span>${html}</span>${undo && undoSnapshot ? '<button class="link" id="btn-undo">Undo</button>' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
  const u = $('#btn-undo', t);
  if (u) u.onclick = () => {
    state = JSON.parse(undoSnapshot.state); current = undoSnapshot.current; stage = undoSnapshot.stage; undoSnapshot = null;
    commit(); t.hidden = true; route();
  };
}

// ================================================================= portfolio
function renderPortfolio() {
  const v = $('#view-portfolio');
  const r = state.ranking, t = tiers(r);
  const total = ratedCount(r);

  v.innerHTML = `
    <div class="page-head">
      <h1>Your portfolio</h1>
      <p class="muted">${total ? `${total} ${total === 1 ? media.one : media.many} rated · ${TIERS.map(({ key, label }) => `<span class="c-${key}">${t[key].length} ${label.toLowerCase()}</span>`).join(' · ')}` : 'Nothing rated yet — answer a few “Did you watch?” questions and your portfolio builds itself.'}</p>
      ${media.key === 'anime' ? `<p class="small">${malButton('Import my MyAnimeList list')}</p>` : ''}
    </div>

    <div class="add-box">
      <input type="search" id="search" placeholder="Add a ${media.one} you’ve seen…" autocomplete="off">
      <ul id="search-results" class="search-results"></ul>
    </div>

    ${total >= 3 ? `
    <section class="panel">
      <h2>Taste map</h2>
      <p class="muted small">Every ${media.one} in the catalog sits in a ${cat.D}-dimensional taste space. This is a 2-D shadow of it. Rings are your taste clusters.</p>
      <div class="map-wrap"><canvas id="map"></canvas><div id="map-tip" class="map-tip" hidden></div></div>
    </section>` : ''}

    ${profile.clusters.length ? `
    <section class="panel">
      <h2>Taste clusters</h2>
      <div class="clusters">${profile.clusters.map((c, i) => {
        const members = c.members.filter((p) => p.rated);
        return `<div class="cluster">
          <div class="cluster-head"><span class="cnum" style="--h:${(i * 67 + 140) % 360}">${i + 1}</span><h3>${esc(describeCluster(cat, c, true))}</h3></div>
          <p class="cluster-films">${members.slice(0, 6).map((p) => esc(cat.movies[p.idx].t)).join(' · ') || '<span class="muted">(from your Up next list)</span>'}${members.length > 6 ? ` <span class="muted">+${members.length - 6}</span>` : ''}</p>
          <button class="btn small ghost" data-cluster="${i}">Find me one like these</button>
        </div>`;
      }).join('')}</div>
    </section>` : ''}

    ${total ? `
    <section class="panel">
      <h2>Your tier list</h2>
      <p class="muted small">Tap a ${media.one} to move it to another tier.</p>
      ${tierListHtml(r, { size: 'tlbig', captions: true, emptyHint: false })}
    </section>` : ''}`;

  $$('.tl-film', v).forEach((el) => {
    el.onclick = () => {
      const m = cat.byId.get(el.dataset.id);
      openLadder(m, (gap) => { snapshot(); store.placeAt(state, m.id, gap); commit(); renderPortfolio(); });
    };
  });
  $$('[data-cluster]', v).forEach((b) => {
    b.onclick = () => { nextProposal({ cluster: profile.clusters[+b.dataset.cluster] }); go('watch'); };
  });
  setupSearch();
  bindMalImport(v);
  if (total >= 3) drawMap();
  hydrate(v);
}

function norm(s) { return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }

function setupSearch() {
  const input = $('#search'), list = $('#search-results');
  const render = () => {
    const q = norm(input.value.trim());
    if (q.length < 2) { list.innerHTML = ''; return; }
    const hits = [];
    for (const m of cat.movies) { // sorted by fame, so the famous match wins
      const t = norm(m.tr ? `${m.t} ${m.tr}` : m.t); // anime: English and romaji titles
      if (t.includes(q)) hits.push({ m, s: (t.startsWith(q) ? 2 : 0) + (norm(m.t) === q ? 3 : 0) });
      if (hits.length > 60) break;
    }
    hits.sort((a, b) => b.s - a.s);
    list.innerHTML = hits.slice(0, 8).map(({ m }) => {
      const rated = state.ranking.includes(m.id);
      return `<li data-id="${m.id}">${posterHtml(m, 'tiny')}<span class="row-title">${esc(m.t)}</span><span class="row-year">${m.y}</span>
        <span class="pill">${rated ? 'Re-rank' : 'Rate'}</span></li>`;
    }).join('') || '<li class="muted">No match in the catalog.</li>';
    $$('li[data-id]', list).forEach((li) => {
      li.onclick = () => {
        const m = cat.byId.get(li.dataset.id);
        openLadder(m, (gap) => { snapshot(); store.placeAt(state, m.id, gap); store.log(state, m.id, 'rated'); commit(); renderPortfolio(); });
      };
    });
    hydrate(list);
  };
  input.addEventListener('input', render);
}

function scoreColor(s, alpha = 1) {
  // mid = amber, liked -> green, disliked -> red
  const lerp = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
  const mid = [255, 181, 71], good = [74, 222, 152], bad = [255, 99, 99];
  const c = s >= 0 ? lerp(mid, good, Math.min(1, s * 1.25)) : lerp(mid, bad, Math.min(1, -s * 1.25));
  return `rgba(${c.join(',')},${alpha})`;
}

let pcaCache;
function mapPca() {
  if (!pcaCache) { const sample = []; for (let i = 0; i < Math.min(cat.movies.length, 3000); i += 3) sample.push(i); pcaCache = pca2(cat, sample); }
  return pcaCache;
}

function drawMap() {
  const canvas = $('#map'); if (!canvas) return;
  const wrap = canvas.parentElement;
  const W = wrap.clientWidth, H = Math.round(Math.min(460, Math.max(300, W * 0.62)));
  const dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);

  // axes come from a fixed slice of the catalog, so the map doesn't jump around as you rate
  const pca = mapPca();
  const rated = [...profile.scores].map(([id, s]) => ({ m: cat.byId.get(id), s })).filter((x) => x.m);
  const ratedPts = rated.map((x) => ({ ...x, p: pca.project(cat.vec(x.m.idx)) }));
  const all = [...pca.pts, ...ratedPts.map((x) => x.p)];
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  const pad = 26;
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const sx = (x) => pad + ((x - x0) / (x1 - x0 || 1)) * (W - 2 * pad);
  const sy = (y) => H - pad - ((y - y0) / (y1 - y0 || 1)) * (H - 2 * pad);

  const css = getComputedStyle(document.body);
  ctx.fillStyle = css.getPropertyValue('--map-dot').trim();
  pca.pts.forEach((p) => { ctx.beginPath(); ctx.arc(sx(p[0]), sy(p[1]), 1.3, 0, 7); ctx.fill(); });

  profile.clusters.forEach((c, i) => {
    const p = pca.project(c.centroid);
    ctx.strokeStyle = `hsla(${(i * 67 + 140) % 360}, 80%, 70%, .75)`; ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.arc(sx(p[0]), sy(p[1]), 16 + Math.sqrt(c.mass) * 7, 0, 7); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = `hsla(${(i * 67 + 140) % 360}, 80%, 70%, .95)`; ctx.font = '600 12px Inter, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(String(i + 1), sx(p[0]), sy(p[1]) + 4);
  });
  ratedPts.forEach(({ p, s }) => {
    ctx.fillStyle = scoreColor(s, 0.95);
    ctx.beginPath(); ctx.arc(sx(p[0]), sy(p[1]), 4.5, 0, 7); ctx.fill();
  });

  ctx.fillStyle = css.getPropertyValue('--muted').trim(); ctx.font = '11px Inter, sans-serif';
  const [ax, ay] = pca.axes;
  ctx.textAlign = 'left'; ctx.fillText(`← ${ax.neg}`, 8, H - 8);
  ctx.textAlign = 'right'; ctx.fillText(`${ax.pos} →`, W - 8, H - 8);
  ctx.save(); ctx.translate(12, H / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center';
  ctx.fillText(`← ${ay.neg}   ·   ${ay.pos} →`, 0, 0); ctx.restore();

  const tip = $('#map-tip');
  canvas.onpointermove = (e) => {
    const r = canvas.getBoundingClientRect(); const mx = e.clientX - r.left, my = e.clientY - r.top;
    let best = null, bd = 144;
    ratedPts.forEach((x) => { const d = (sx(x.p[0]) - mx) ** 2 + (sy(x.p[1]) - my) ** 2; if (d < bd) { bd = d; best = x; } });
    if (!best) { tip.hidden = true; return; }
    tip.hidden = false; tip.innerHTML = `<b>${esc(best.m.t)}</b> <span class="muted">${best.m.y}</span>`;
    tip.style.left = `${sx(best.p[0])}px`; tip.style.top = `${sy(best.p[1])}px`;
  };
  canvas.onpointerleave = () => { tip.hidden = true; };
}

// ================================================================= up next
function renderNext() {
  const v = $('#view-next');
  const items = state.watch.map((w) => ({ ...w, m: cat.byId.get(w.id) })).filter((x) => x.m).reverse();
  v.innerHTML = `
    <div class="page-head"><h1>Up next</h1>
      <p class="muted">${items.length ? `${media.many[0].toUpperCase() + media.many.slice(1)} you said you’d try. Watched one? Rate it and it moves into your portfolio.` : 'Nothing here yet. When you haven’t seen a suggestion, tap “I’ll watch it”.'}</p></div>
    <div class="next-grid">${items.map(({ m, at }) => `
      <div class="next-item" data-id="${m.id}">
        ${posterHtml(m, 'mid')}
        <div class="next-body">
          <h3>${esc(m.t)}</h3>
          <p class="meta small">${meta(m)}</p>
          <p class="muted small">added ${new Date(at).toLocaleDateString()}</p>
          <div class="links small">${links(m)}</div>
          <div class="actions small">
            <button class="btn yes small" data-act="rate">Watched it</button>
            <button class="btn ghost small" data-act="drop">Remove</button>
          </div>
        </div>
      </div>`).join('')}</div>`;
  $$('.next-item', v).forEach((el) => {
    const m = cat.byId.get(el.dataset.id);
    $('[data-act=rate]', el).onclick = () => openLadder(m, (gap) => {
      snapshot(); store.placeAt(state, m.id, gap); store.log(state, m.id, 'rated'); commit(); renderNext();
    });
    $('[data-act=drop]', el).onclick = () => {
      snapshot(); state.watch = state.watch.filter((w) => w.id !== m.id); commit(); toast(`Removed <b>${esc(m.t)}</b> from Up next.`); renderNext();
    };
  });
  hydrate(v);
}

// ================================================================= settings
function renderSettings() {
  const v = $('#view-settings');
  const nSkip = Object.keys(state.skipped).length, nSeen = Object.keys(state.seen).length;
  v.innerHTML = `
    <div class="page-head"><h1>Settings & about</h1></div>
    <section class="panel">
      <h2>Your data</h2>
      <p class="muted small">Everything lives in this browser’s local storage — nothing is sent anywhere. Export a backup to move it to another device.</p>
      <div class="actions wrap">
        <button class="btn ghost small" id="btn-export">Export backup</button>
        <label class="btn ghost small">Import backup<input type="file" id="file-import" accept="application/json" hidden></label>
        ${nSkip ? `<button class="btn ghost small" id="btn-unskip">Clear ${nSkip} “not interested”</button>` : ''}
        ${nSeen ? `<button class="btn ghost small" id="btn-unseen">Forget ${nSeen} “can’t remember”</button>` : ''}
        ${media.key === 'anime' ? malButton('Import MyAnimeList list', 'btn ghost small') : ''}
        <button class="btn ghost small" id="btn-recal">Calibrate again</button>
        <button class="btn ghost small danger" id="btn-reset">Reset everything</button>
      </div>
    </section>
    <section class="panel prose">
      <h2>How recommendations work</h2>
      <p>Your tiers turn into a like-score: Loved it +1, Good +0.55, Mid 0, Bad −0.55, Hated it −1. ${media.many[0].toUpperCase() + media.many.slice(1)} you liked are grouped with <b>weighted k-means</b> into taste clusters; ones you didn’t like push their neighbours away.</p>
      <p>Each suggestion is either a <b>random</b> highly rated, widely watched pick (half of them while you’ve rated ten or fewer, fading to 10%), an <b>explore</b> pick far from anything you’ve rated, or an <b>exploit</b> pick: the unseen ${media.one} closest to one of your clusters and your favourites in it.</p>
      <p>The question is always <i>did you like it</i>, never <i>is it good</i>.</p>
      ${media.about(cat)}
    </section>`;
  $('#btn-export').onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `did-you-watch-${media.key}-${new Date().toISOString().slice(0, 10)}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('#file-import').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { state = store.importState(await f.text()); refreshProfile(); nextProposal(); toast('Backup imported.', false); }
    catch (err) { toast(esc(err.message), false); }
  };
  const unskip = $('#btn-unskip'); if (unskip) unskip.onclick = () => { snapshot(); state.skipped = {}; commit(); renderSettings(); toast('Cleared.'); };
  const unseen = $('#btn-unseen'); if (unseen) unseen.onclick = () => { snapshot(); state.seen = {}; commit(); renderSettings(); toast('Cleared.'); };
  bindMalImport(v);
  $('#btn-recal').onclick = () => { state.calibrated = null; calib = null; store.save(state); go('watch'); };
  $('#btn-reset').onclick = () => {
    if (!confirm('Delete your whole portfolio, Up next list and history from this browser?')) return;
    snapshot(); state = store.reset(); refreshProfile(); nextProposal(); toast('Everything reset.'); renderSettings();
  };
}

// ================================================================= streaming filter
// state.filter = { on, region, services: [{ id, name, logo }] }  (per media: movies use TMDB provider ids
// and a country; anime use the service names AniList lists, which carry no country)
let avail = null;          // movies: Map(providerId -> Set(tmdbId)) once loaded
let availProgress = '';    // "Netflix 40/120" while loading

function filterAllow() {
  const f = state.filter;
  if (!f?.on || !f.services.length) return null;
  if (media.key === 'anime') {
    const sel = new Set(f.services.map((x) => cat.services.indexOf(x.id)));
    return (m) => !!m.w?.some((i) => sel.has(i));
  }
  if (!avail) return null; // still loading: don't block suggestions
  return (m) => !!m.m && f.services.some((x) => avail.get(x.id)?.has(m.m));
}

async function loadAvailability() {
  const f = state.filter;
  avail = null;
  if (!f.on || !f.services.length || !streaming.tmdbKey.get()) return;
  const map = new Map();
  try {
    for (const x of f.services) {
      availProgress = `Loading ${x.name}…`; updateFilterBar();
      map.set(x.id, await streaming.availability(f.region, x.id, (p, n) => { availProgress = `Loading ${x.name} ${Math.round((100 * p) / n)}%`; updateFilterBar(); }));
    }
    avail = map;
  } catch (e) {
    toast(`Couldn’t load streaming data: ${esc(e.message)}`, false);
  }
  availProgress = '';
  if (!$('#view-watch').hidden && state.calibrated && stage === 'ask') { nextProposal(); renderWatch(); } else updateFilterBar();
}

function filterLabel() {
  const f = state.filter;
  if (availProgress) return availProgress;
  if (!f?.on || !f.services.length) return 'All services';
  const names = f.services.map((x) => x.name);
  return `On ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`;
}
const filterBar = () => `<div class="filter-bar"><button class="filter-pill ${state.filter?.on ? 'on' : ''}" id="btn-filter">
  <span class="filter-icon" aria-hidden="true">▶</span><span id="filter-label">${esc(filterLabel())}</span></button></div>`;
function updateFilterBar() { const l = $('#filter-label'); if (l) l.textContent = filterLabel(); }
function bindFilterBar(root) { const b = $('#btn-filter', root); if (b) b.onclick = openFilter; }

async function showWhere(m) {
  const el = $('#where'); if (!el) return;
  let list = [];
  if (media.key === 'anime') {
    list = (m.w || []).map((i) => ({ name: cat.services[i] }));
  } else if (m.m && streaming.tmdbKey.get()) {
    try { list = await streaming.whereToWatch(m.m, state.filter.region || streaming.defaultRegion()); } catch { return; }
  } else return;
  if ($('#where') !== el) return; // card changed meanwhile
  const mine = new Set((state.filter.services || []).map((x) => x.name));
  el.innerHTML = list.length
    ? `<span class="where-label">${media.key === 'anime' ? 'Streams on' : `Streaming in ${esc(state.filter.region || streaming.defaultRegion())}`}</span>`
      + list.map((x) => `<span class="svc ${mine.has(x.name) ? 'mine' : ''}">${x.logo ? `<img src="${streaming.logoUrl(x.logo)}" alt="">` : ''}${esc(x.name)}</span>`).join('')
    : `<span class="where-label">Not on a streaming subscription${media.key === 'anime' ? '' : ` in ${esc(state.filter.region || streaming.defaultRegion())}`} right now</span>`;
  el.hidden = false;
}

async function openFilter() {
  const f = state.filter;
  if (media.key === 'movies' && !streaming.tmdbKey.get()) return openKeyForm();
  const picked = new Set(f.services.map((x) => x.id));
  let region = f.region || streaming.defaultRegion();
  let options = [], regions = [];
  if (media.key === 'anime') {
    options = cat.services.map((name) => ({ id: name, name }));
  } else {
    openSheet('<div class="filter-sheet"><p class="muted">Loading streaming services…</p></div>', 'filter-panel');
    try { [regions, options] = await Promise.all([streaming.regions(), streaming.providers(region)]); }
    catch (e) { closeSheet(); toast(esc(e.message), false); if (/key/i.test(e.message)) openKeyForm(); return; }
  }
  const render = () => {
    openSheet(`
      <header class="ladder-head">
        <div><h2 id="sheet-title">Your streaming services</h2>
        <p class="muted">Suggestions will only be ${media.many} on at least one of these.${media.key === 'anime'
          ? ' AniList doesn’t say which country a service carries a show in, so availability can differ where you live.'
          : ' Availability by JustWatch, via TMDB.'}</p></div>
        <button class="icon-btn" data-close aria-label="Close">✕</button>
      </header>
      <div class="filter-sheet">
        ${media.key === 'movies' ? `<label class="region">Country
          <select id="f-region">${regions.map((r) => `<option value="${r.code}" ${r.code === region ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>` : ''}
        <div class="svc-grid">${options.slice(0, media.key === 'movies' ? 30 : 40).map((o) => `
          <button class="svc-toggle ${picked.has(o.id) ? 'on' : ''}" data-id="${esc(String(o.id))}">
            ${o.logo ? `<img src="${streaming.logoUrl(o.logo)}" alt="">` : `<span class="svc-dot" style="--h:${hue(o.name)}"></span>`}<span>${esc(o.name)}</span>
          </button>`).join('')}</div>
      </div>
      <footer class="ladder-foot filter-foot">
        <button class="btn yes small" id="f-apply">Apply</button>
        <button class="btn ghost small" id="f-clear">Show everything</button>
        ${media.key === 'movies' ? '<button class="link" id="f-key">Change TMDB key</button>' : ''}
      </footer>`, 'filter-panel');
    $$('.svc-toggle').forEach((b) => {
      b.onclick = () => {
        const id = media.key === 'movies' ? +b.dataset.id : b.dataset.id;
        picked.has(id) ? picked.delete(id) : picked.add(id);
        b.classList.toggle('on');
      };
    });
    const sel = $('#f-region');
    if (sel) sel.onchange = async () => { region = sel.value; picked.clear(); options = await streaming.providers(region); render(); };
    $('#f-apply').onclick = () => applyFilter(options.filter((o) => picked.has(o.id)), region);
    $('#f-clear').onclick = () => applyFilter([], region);
    const k = $('#f-key'); if (k) k.onclick = openKeyForm;
  };
  render();
}

function applyFilter(services, region) {
  state.filter = { on: services.length > 0, region, services: services.map(({ id, name, logo }) => ({ id, name, logo })) };
  store.save(state);
  closeSheet();
  if (media.key === 'movies') { avail = null; loadAvailability(); }
  if (stage === 'try') stage = 'ask';
  nextProposal(); renderWatch();
}

function openKeyForm() {
  openSheet(`
    <header class="ladder-head">
      <div><h2 id="sheet-title">Connect TMDB for streaming data</h2>
      <p class="muted">Which service streams which film in your country comes from TMDB (data by JustWatch). It needs a free
      API key: create a TMDB account, then <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">Settings → API</a>
      and copy the <b>API Key</b> or the <b>API Read Access Token</b>.</p>
      <p class="muted small">The key is stored only in this browser and only sent to TMDB.</p></div>
      <button class="icon-btn" data-close aria-label="Close">✕</button>
    </header>
    <div class="filter-sheet">
      <input type="password" id="tmdb-key" class="key-input" placeholder="Paste your TMDB key" value="${esc(streaming.tmdbKey.get())}" autocomplete="off">
      <p class="key-msg small" id="key-msg"></p>
    </div>
    <footer class="ladder-foot filter-foot">
      <button class="btn yes small" id="key-save">Save key</button>
      ${streaming.tmdbKey.get() ? '<button class="btn ghost small" id="key-remove">Remove key</button>' : ''}
    </footer>`, 'filter-panel');
  $('#key-save').onclick = async () => {
    const val = $('#tmdb-key').value.trim(), msg = $('#key-msg');
    if (!val) return;
    const old = streaming.tmdbKey.get();
    streaming.tmdbKey.set(val); msg.textContent = 'Checking…';
    try { await streaming.testKey(); openFilter(); }
    catch (e) { streaming.tmdbKey.set(old); msg.textContent = e.message; }
  };
  const rm = $('#key-remove');
  if (rm) rm.onclick = () => { streaming.tmdbKey.set(''); applyFilter([], state.filter.region); };
}

// ================================================================= MyAnimeList import
function malButton(text, cls = 'link-btn') {
  return `<label class="${cls} mal-import">${text}<input type="file" accept=".xml,.gz,application/xml,application/gzip" hidden></label>`;
}

function bindMalImport(root) {
  $$('.mal-import input', root).forEach((input) => {
    input.onchange = async () => {
      const f = input.files[0]; if (!f) return;
      try {
        const entries = await readMalExport(f);
        snapshot();
        const r = applyMalImport(cat, state, entries);
        if (r.rated >= 10) state.calibrated = state.calibrated || Date.now(); // a list this size calibrates better than the grid
        calib = null;
        commit(); nextProposal(); route();
        toast(`Imported from MyAnimeList: <b>${r.rated}</b> rated, ${r.planned} to Up next, ${r.seen} marked seen`
          + `${r.kept ? `, ${r.kept} kept as you rated them here` : ''}${r.missing ? `, ${r.missing} not in the catalog` : ''}.`);
      } catch (e) { toast(esc(e.message), false); }
      input.value = '';
    };
  });
}

window.addEventListener('resize', () => { if (!$('#view-portfolio').hidden) drawMap(); });
