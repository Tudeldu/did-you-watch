import { loadCatalog } from './data.js';
import * as store from './store.js';
import { MID_TOP, MID_BOT } from './store.js';
import { buildProfile, recommend, describeCluster, pca2, rng, acclaimedPool, excludedIds, escapeHtml as esc } from './recommender.js';
import { getSummary, cachedSummary, hasSummary, prefetch, preloadImages, wikiTitle } from './wiki.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const HOUR = 3600 * 1000;

let cat, state, profile;
let current = null;      // { movie, mode, reason, cluster? }
let stage = 'ask';       // 'ask' | 'try'
let undoSnapshot = null;

// ================================================================= boot
(async function init() {
  try {
    cat = await loadCatalog();
  } catch (e) {
    $('#view-watch').innerHTML = `<div class="empty"><h2>Couldn’t load the movie catalog</h2>
      <p>${esc(e.message)}</p><p class="muted">If you opened <code>index.html</code> directly from disk, serve the folder instead
      (e.g. <code>python -m http.server</code>) — browsers block <code>fetch</code> on <code>file://</code>.</p></div>`;
    return;
  }
  state = store.load();
  refreshProfile();
  window.addEventListener('hashchange', route);
  document.addEventListener('keydown', onKey);
  $('#sheet').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });
  nextProposal();
  route();
})();

function refreshProfile() {
  profile = buildProfile(cat, state);
  const rated = state.ranking.length - 2 + Object.keys(state.favorites).length;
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
  const s = cachedSummary(m);
  const img = s?.img ? `<img src="${esc(s.img)}" alt="" ${cls === 'big' ? 'fetchpriority="high"' : 'loading="lazy"'}>` : '';
  return `<div class="poster ${cls} ${img ? 'has-img' : ''}" data-poster="${m.id}" style="--h:${hue(m.t)}">
    ${img}<span class="poster-fallback">${esc(m.t)}</span></div>`;
}

/** Fill in posters (and optional plot) once Wikipedia answers. */
function hydrate(root = document) {
  const els = $$('[data-poster]', root).filter((el) => !el.classList.contains('has-img') && !el.dataset.loading);
  const plots = $$('[data-plot]', root);
  // one Wikipedia request per 20 films instead of one per film
  prefetch([...els.map((el) => el.dataset.poster), ...plots.map((el) => el.dataset.plot)].map((id) => cat.byId.get(id)));
  els.forEach((el) => {
    const m = cat.byId.get(el.dataset.poster); if (!m) return;
    el.dataset.loading = '1';
    getSummary(m).then((s) => {
      if (!s?.img) return;
      const img = new Image(); img.alt = ''; img.src = s.img;
      img.onload = () => { el.prepend(img); el.classList.add('has-img'); };
    });
  });
  $$('[data-plot]', root).forEach((el) => {
    const m = cat.byId.get(el.dataset.plot);
    getSummary(m).then((s) => { if (s?.text) { el.textContent = s.text; el.classList.remove('loading'); } else el.remove(); });
  });
}

function meta(m) {
  const bits = [m.y];
  if (m.d?.length) bits.push(m.d.slice(0, 2).join(' & '));
  if (m.r) bits.push(`${Math.floor(m.r / 60)}h ${String(m.r % 60).padStart(2, '0')}m`);
  return bits.map(esc).join(' <span class="dot">·</span> ');
}

function links(m) {
  const wiki = `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTitle(m).replace(/ /g, '_'))}`;
  const out = [];
  if (m.m) out.push(`<a href="https://www.themoviedb.org/movie/${m.m}/watch" target="_blank" rel="noopener">Where to watch ↗</a>`);
  if (m.i) out.push(`<a href="https://www.imdb.com/title/${m.i}/" target="_blank" rel="noopener">IMDb ↗</a>`);
  out.push(`<a href="${wiki}" target="_blank" rel="noopener">Wikipedia ↗</a>`);
  return out.join('');
}

// ================================================================= watch view
function nextProposal(opts = {}) {
  const now = Date.now();
  const due = !opts.cluster && state.watch.find((w) => now - w.at > 4 * HOUR && now - (w.asked || 0) > 20 * HOUR);
  if (due && cat.byId.has(due.id)) {
    current = { movie: cat.byId.get(due.id), mode: 'reminder', reason: 'It’s on your <b>Up next</b> list — did you get to it?' };
  } else {
    current = recommend(cat, state, profile, { ...opts, isReady: hasSummary });
  }
  stage = 'ask';
}

/** While idle, fetch posters for the films most likely to come next (both modes, every cluster). */
let warmToken = 0;
function warmUpcoming() {
  const token = ++warmToken; // a newer card cancels the previous warm-up
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 30));
  const warm = (list) => prefetch(list).then(() => preloadImages(list));
  if (current?.alternates) warm(current.alternates.slice(0, 8));
  // a random handful of the acclaimed pool, so random picks have their poster ready as well
  const pool = acclaimedPool(cat, excludedIds(state));
  warm(Array.from({ length: Math.min(6, pool.length) }, () => pool[Math.floor(Math.random() * pool.length)]));
  // one recommendation pass per idle slot, so a tap is never stuck behind this work
  const tasks = [{ mode: 'explore' }, ...profile.clusters.map((c) => ({ cluster: c }))];
  const step = () => {
    if (token !== warmToken || !tasks.length) return;
    const r = recommend(cat, state, profile, { ...tasks.shift(), rand: rng(state.history.length) });
    if (r) warm([r.movie, ...r.alternates.slice(0, 6)]);
    idle(step);
  };
  idle(step);
}

// ================================================================= calibration
/**
 * The 3 highest-rated films of every genre, deduplicated, shuffled. Limited to the most widely known
 * films since 1970: critic scores alone surface 1920s silent classics few people have seen.
 */
function calibrationSet() {
  const taken = new Set([...state.ranking, ...Object.keys(state.favorites)]);
  const out = [];
  cat.genres.forEach((g, gi) => {
    cat.movies
      .filter((m) => m.g.includes(gi) && m.s != null && m.fameP >= 0.85 && m.y >= 1970 && !taken.has(m.id))
      .sort((a, b) => b.s - a.s || b.f - a.f)
      .slice(0, 3)
      .forEach((m) => { taken.add(m.id); out.push(m); });
  });
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

let calib = null; // { films, picked: Set }
function renderCalibration(v) {
  if (!calib) calib = { films: calibrationSet(), picked: new Set() };
  const n = calib.picked.size;
  v.innerHTML = `
    <section class="calib">
      <div class="calib-head">
        <p class="eyebrow">Let’s calibrate</p>
        <h1>Which of these did you <em>really</em> love?</h1>
        <p class="muted">Pick only the films you truly loved — the ones you’d happily watch again. Leave out anything you
          just liked, didn’t like or haven’t seen: films you don’t pick have no effect at all. Pick as many as you want.</p>
      </div>
      <ul class="calib-grid">${calib.films.map((m) => `
        <li><button class="calib-tile ${calib.picked.has(m.id) ? 'on' : ''}" data-id="${m.id}" aria-pressed="${calib.picked.has(m.id)}">
          ${posterHtml(m, 'grid')}<span class="calib-check" aria-hidden="true">♥</span>
          <span class="calib-title">${esc(m.t)}</span><span class="calib-year">${m.y}</span>
        </button></li>`).join('')}
      </ul>
      <div class="calib-bar">
        <button class="btn yes" id="calib-done" ${n ? '' : 'disabled'}>${n ? `I loved ${n === 1 ? 'this one' : `these ${n}`}` : 'Tap the films you loved'}</button>
        <button class="btn ghost" id="calib-skip">Nothing here I love — skip</button>
      </div>
    </section>`;
  $$('.calib-tile', v).forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.id;
      calib.picked.has(id) ? calib.picked.delete(id) : calib.picked.add(id);
      b.classList.toggle('on'); b.setAttribute('aria-pressed', calib.picked.has(id));
      const k = calib.picked.size, done = $('#calib-done');
      done.disabled = !k; done.textContent = k ? `I loved ${k === 1 ? 'this one' : `these ${k}`}` : 'Tap the films you loved';
    };
  });
  $('#calib-done').onclick = () => finishCalibration([...calib.picked]);
  $('#calib-skip').onclick = () => finishCalibration([]);
  hydrate(v);
}

function finishCalibration(ids) {
  const now = Date.now();
  ids.forEach((id) => { state.favorites[id] = now; });
  state.calibrated = now;
  calib = null;
  commit();
  nextProposal(); renderWatch(); window.scrollTo(0, 0);
}

function renderWatch() {
  const v = $('#view-watch');
  if (!state.calibrated) { renderCalibration(v); return; }
  if (!current) {
    v.innerHTML = `<div class="empty"><h2>You’ve been through the whole catalog.</h2><p class="muted">Impressive. Clear your “not interested” films in settings to see them again.</p></div>`;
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
          <p class="meta">${metaShort(m)}</p>
          <div class="actions">
            <button class="btn yes" id="btn-a">Yes</button>
            <button class="btn no" id="btn-b">${current.mode === 'reminder' ? 'Not yet' : 'No'}</button>
          </div>
          <button class="link" id="btn-c">Not interested</button>
        </div>
      </article>`;
  } else {
    // deciding whether to watch it: give enough to judge
    const facts = [];
    if (m.d?.length) facts.push(`<div><dt>Director</dt><dd>${esc(m.d.slice(0, 2).join(' & '))}</dd></div>`);
    facts.push(`<div><dt>Genre</dt><dd>${esc(cat.genreLabel(m).slice(0, 4).join(', '))}</dd></div>`);
    if (m.s != null) facts.push(`<div><dt>Critics</dt><dd><span class="score" style="--p:${m.s}">${m.s}</span><span class="muted">/100</span></dd></div>`);
    facts.push(`<div><dt>Origin</dt><dd>${esc(cat.originLabel(m))}</dd></div>`);
    v.innerHTML = `
      <article class="card try">
        <div class="card-poster">${posterHtml(m, 'big')}</div>
        <div class="card-body">
          <p class="eyebrow">Watch it tonight?</p>
          <h1 class="title">${esc(m.t)}</h1>
          <p class="meta">${metaShort(m)}</p>
          <dl class="facts">${facts.join('')}</dl>
          <p class="plot loading" data-plot="${m.id}">${esc(cachedSummary(m)?.text || 'Loading the plot…')}</p>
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
  hydrate(v);
  warmUpcoming();
}

function metaShort(m) {
  const bits = [m.y];
  if (m.r) bits.push(`${Math.floor(m.r / 60)}h ${String(m.r % 60).padStart(2, '0')}m`);
  return bits.join(' <span class="dot">·</span> ');
}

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

// ================================================================= rating ladder
function openLadder(movie, onPlace) {
  // the ranking as it would be without this movie (for re-ranking)
  const r = state.ranking.filter((id) => id !== movie.id);
  const top = r.indexOf(MID_TOP), bot = r.indexOf(MID_BOT);
  const row = (id, i) => {
    const m = cat.byId.get(id);
    return `<li class="row" data-i="${i}">${posterHtml(m, 'tiny')}<span class="row-title">${esc(m.t)}</span><span class="row-year">${m.y}</span></li>`;
  };
  const slot = (gap, label) => `<li class="slot" data-gap="${gap}"><span>${label}</span></li>`;
  const liked = r.slice(0, top).map((id, j) => row(id, j)).join('') || slot(0, 'I liked it');
  const mids = r.slice(top + 1, bot).map((id, j) => row(id, top + 1 + j)).join('') || slot(top + 1, 'It was mid');
  const disliked = r.slice(bot + 1).map((id, j) => row(id, bot + 1 + j)).join('') || slot(r.length, 'I didn’t like it');
  const isMove = state.ranking.includes(movie.id);

  openSheet(`
    <header class="ladder-head">
      ${posterHtml(movie, 'small')}
      <div>
        <h2 id="sheet-title">Did you <em>like</em> ${esc(movie.t)}?</h2>
        <p class="muted">Not whether it’s good — whether <b>you</b> enjoyed it. Tap where it belongs.</p>
      </div>
      <button class="icon-btn" data-close aria-label="Close">✕</button>
    </header>
    <div class="ladder-scroll">
      <ol class="ladder">
        <li class="zone-label up">Loved it</li>
        ${liked}
        <li class="band"><ol>
          <li class="band-label">mid</li>
          ${mids}
        </ol></li>
        ${disliked}
        <li class="zone-label down">Didn’t like it</li>
      </ol>
    </div>
    ${isMove ? '<footer class="ladder-foot"><button class="link danger" id="btn-unrate">Remove from my portfolio</button></footer>' : ''}`, 'ladder-sheet');

  const panel = $('.sheet-panel');
  const ladder = $('.ladder', panel);
  let marker = null;
  const gapFor = (e) => {
    const slotEl = e.target.closest('.slot');
    if (slotEl) return { gap: +slotEl.dataset.gap, el: slotEl, where: 'in' };
    const rowEl = e.target.closest('.row');
    if (!rowEl) return null;
    const rect = rowEl.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    return { gap: +rowEl.dataset.i + (after ? 1 : 0), el: rowEl, where: after ? 'after' : 'before' };
  };
  ladder.addEventListener('pointermove', (e) => {
    const g = gapFor(e);
    if (marker) marker.el.classList.remove('ins-before', 'ins-after', 'ins-in');
    marker = g; if (g) g.el.classList.add(`ins-${g.where}`);
  });
  ladder.addEventListener('pointerleave', () => { if (marker) marker.el.classList.remove('ins-before', 'ins-after', 'ins-in'); marker = null; });
  ladder.addEventListener('click', (e) => {
    const g = gapFor(e); if (!g) return;
    g.el.classList.add(`ins-${g.where}`, 'chosen');
    setTimeout(() => { closeSheet(); onPlace(g.gap); }, 70);
  });
  const un = $('#btn-unrate', panel);
  if (un) un.onclick = () => { snapshot(); store.unrate(state, movie.id); commit(); closeSheet(); toast(`Removed <b>${esc(movie.t)}</b>.`); route(); };

  // start centred on the mid band
  const band = $('.band', panel), scroller = $('.ladder-scroll', panel);
  scroller.scrollTop = band.offsetTop - scroller.clientHeight / 2 + band.offsetHeight / 2;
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
  const r = state.ranking, top = r.indexOf(MID_TOP), bot = r.indexOf(MID_BOT);
  const nLiked = top, nMid = bot - top - 1, nDis = r.length - bot - 1;
  const total = nLiked + nMid + nDis;
  const favs = Object.keys(state.favorites).map((id) => cat.byId.get(id)).filter(Boolean);

  const row = (id, n) => {
    const m = cat.byId.get(id); if (!m) return '';
    return `<li class="prow" data-id="${id}">${n ? `<span class="rank">${n}</span>` : ''}${posterHtml(m, 'tiny')}
      <span class="row-title">${esc(m.t)}</span><span class="row-year">${m.y}</span><span class="row-genres">${esc(cat.genreLabel(m).slice(0, 2).join(', '))}</span></li>`;
  };

  v.innerHTML = `
    <div class="page-head">
      <h1>Your portfolio</h1>
      <p class="muted">${favs.length ? `${favs.length} loved in calibration · ` : ''}${total ? `${total} film${total === 1 ? '' : 's'} rated · <span class="c-like">${nLiked} liked</span> · <span class="c-mid">${nMid} mid</span> · <span class="c-dis">${nDis} not for you</span>` : favs.length ? 'nothing on the ladder yet' : 'Nothing rated yet — answer a few “Did you watch?” questions and your portfolio builds itself.'}</p>
    </div>

    <div class="add-box">
      <input type="search" id="search" placeholder="Add a film you’ve seen…" autocomplete="off">
      <ul id="search-results" class="search-results"></ul>
    </div>

    ${total + favs.length >= 3 ? `
    <section class="panel">
      <h2>Taste map</h2>
      <p class="muted small">Every film in the catalog sits in a 30-dimensional space (genres, era, runtime, fame, awards, origin). This is a 2-D shadow of it. Rings are your taste clusters.</p>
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

    ${favs.length ? `
    <section class="panel">
      <h2>Films you loved</h2>
      <p class="muted small">From calibration — they already count as strong likes. Tap one to give it its exact spot on the ladder.</p>
      <ul class="fav-list">${favs.map((m) => `<li class="prow" data-id="${m.id}">${posterHtml(m, 'tiny')}<span class="row-title">${esc(m.t)}</span><span class="row-year">${m.y}</span></li>`).join('')}</ul>
    </section>` : ''}

    ${total ? `
    <section class="panel">
      <h2>The ladder</h2>
      <p class="muted small">Tap a film to move it up or down.</p>
      <ol class="pladder">
        <li class="zone-label up">Loved it</li>
        ${r.slice(0, top).map((id, j) => row(id, j + 1)).join('')}
        <li class="band"><ol><li class="band-label">mid</li>${r.slice(top + 1, bot).map((id) => row(id)).join('')}</ol></li>
        ${r.slice(bot + 1).map((id) => row(id)).join('')}
        <li class="zone-label down">Didn’t like it</li>
      </ol>
    </section>` : ''}`;

  $$('.prow', v).forEach((el) => {
    el.onclick = () => {
      const m = cat.byId.get(el.dataset.id);
      openLadder(m, (gap) => { snapshot(); store.placeAt(state, m.id, gap); commit(); renderPortfolio(); });
    };
  });
  $$('[data-cluster]', v).forEach((b) => {
    b.onclick = () => { nextProposal({ cluster: profile.clusters[+b.dataset.cluster] }); go('watch'); };
  });
  setupSearch();
  if (total + favs.length >= 3) drawMap();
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
      const t = norm(m.t);
      if (t.includes(q)) hits.push({ m, s: (t.startsWith(q) ? 2 : 0) + (t === q ? 3 : 0) });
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
  const rated = [...profile.scores, ...Object.keys(state.favorites).map((id) => [id, 0.9])]
    .map(([id, s]) => ({ m: cat.byId.get(id), s })).filter((x) => x.m);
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
      <p class="muted">${items.length ? 'Films you said you’d try. Watched one? Rate it and it moves into your portfolio.' : 'Nothing here yet. When you haven’t seen a suggestion, tap “I’ll watch it”.'}</p></div>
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
        <button class="btn ghost small" id="btn-recal">Calibrate again</button>
        <button class="btn ghost small danger" id="btn-reset">Reset everything</button>
      </div>
    </section>
    <section class="panel prose">
      <h2>How recommendations work</h2>
      <p>Every film is a point in a <b>30-dimensional taste space</b>: 19 genre axes, era, runtime, fame (how widely it’s known), prestige (awards &amp; nominations) and region of origin.</p>
      <p>Your ladder turns into a like-score from +1 (top) through 0 (mid) to −1 (bottom). Films you liked are grouped with <b>weighted k-means</b> into taste clusters; films you didn’t like push nearby films away.</p>
      <p>Each suggestion either <b>explores</b> — a well-known film far from anything you’ve rated, to map your taste — or <b>exploits</b>: it picks one of your clusters and finds the unseen film that sits closest to it and to your favourites in it, avoiding your dislikes and favouring directors you liked. Exploring fades from ~95% to 15% as you rate.</p>
      <p>The question is always <i>did you like it</i>, never <i>is it good</i>: a film you loved that critics hated belongs at the top.</p>
      <h2>Data</h2>
      <p>${cat.movies.length.toLocaleString()} films from <a href="https://www.wikidata.org" target="_blank" rel="noopener">Wikidata</a> (CC0), built ${esc(cat.built || '')}. Posters and plots are loaded live from Wikipedia.</p>
    </section>`;
  $('#btn-export').onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `did-you-watch-${new Date().toISOString().slice(0, 10)}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('#file-import').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { state = store.importState(await f.text()); refreshProfile(); nextProposal(); toast('Backup imported.', false); }
    catch (err) { toast(esc(err.message), false); }
  };
  const unskip = $('#btn-unskip'); if (unskip) unskip.onclick = () => { snapshot(); state.skipped = {}; commit(); renderSettings(); toast('Cleared.'); };
  const unseen = $('#btn-unseen'); if (unseen) unseen.onclick = () => { snapshot(); state.seen = {}; commit(); renderSettings(); toast('Cleared.'); };
  $('#btn-recal').onclick = () => { state.calibrated = null; calib = null; store.save(state); go('watch'); };
  $('#btn-reset').onclick = () => {
    if (!confirm('Delete your whole portfolio, Up next list and history from this browser?')) return;
    snapshot(); state = store.reset(); refreshProfile(); nextProposal(); toast('Everything reset.'); renderSettings();
  };
}

window.addEventListener('resize', () => { if (!$('#view-portfolio').hidden) drawMap(); });
