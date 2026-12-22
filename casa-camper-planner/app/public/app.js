/* Camper Planner — client */
'use strict';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x'.repeat(32).replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));

const KINDS = { tappa: 'Tappa', sosta: 'Area sosta', campeggio: 'Campeggio', visita: 'Visita' };
const POI_TYPES = {
  area_camper: { label: 'Aree camper', letter: 'A', kind: 'sosta' },
  campeggio: { label: 'Campeggi', letter: 'C', kind: 'campeggio' },
  scarico: { label: 'Carico/scarico', letter: 'S', kind: 'sosta' },
  acqua: { label: 'Acqua', letter: 'W', kind: 'sosta' },
  gpl: { label: 'GPL', letter: 'G', kind: 'tappa' },
  luogo: { label: 'Luoghi da visitare', letter: 'V', kind: 'visita' }
};
const EXPENSE_CATS = {
  carburante: 'Carburante', pedaggi: 'Pedaggi', sosta: 'Aree sosta', campeggio: 'Campeggi',
  traghetto: 'Traghetti', spesa: 'Spesa', ristoranti: 'Ristoranti', visite: 'Visite e biglietti',
  manutenzione: 'Manutenzione', altro: 'Altro'
};

const fmtEur = n => (n || 0).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
const fmtKm = m => `${Math.round((m || 0) / 1000).toLocaleString('it-IT')} km`;
const fmtDur = s => { s = Math.round((s || 0) / 60); const h = Math.floor(s / 60), m = s % 60; return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; };
const parseDate = d => { if (!d) return null; const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const fmtDate = d => d ? d.toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ---------- stato ----------
const state = {
  trip: null,
  settings: null,
  dirty: false,
  saving: false,
  pois: [],
  routeSeq: 0,
  poiSeq: 0
};

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch('api' + path, {
    ...opts,
    headers: { 'X-Camper': '1', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  // sessione scaduta o password da cambiare: torna alla pagina di accesso
  if (res.status === 401 && data.accesso) { location.replace('accesso'); throw new Error('Accedi per continuare'); }
  if (res.status === 403 && data.cambioPassword) { location.replace('accesso'); throw new Error(data.error); }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.innerHTML = (isErr ? '<span class="err">✘</span> ' : '<span class="ok">✔</span> ') + esc(msg);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isErr ? 6000 : 2500);
}

function setSaveStatus(kind) {
  const el = $('#saveStatus');
  el.innerHTML = {
    dirty: '<span class="c-yellow">●</span> modifiche',
    saving: '<span class="c-cyan">…</span> salvataggio',
    saved: '<span class="ok">✔</span> salvato',
    error: '<span class="err">✘</span> non salvato'
  }[kind] || '';
}

// ---------- calcoli ----------
function stopDates(trip) {
  const start = parseDate(trip.startDate);
  let acc = 0;
  return trip.stops.map(s => {
    const arr = start ? addDays(start, acc) : null;
    acc += s.nights;
    return { arrive: arr, leave: start ? addDays(start, acc) : null, dayIndex: acc - s.nights };
  });
}
function totals(trip) {
  const nights = trip.stops.reduce((a, s) => a + (s.nights || 0), 0);
  const distance = trip.route?.distance || 0;
  const v = state.settings?.vehicle || {};
  const fuelL = distance / 1000 * (v.consumption || 0) / 100;
  const fuelCost = fuelL * (state.settings?.fuelPrice || 0);
  const spent = trip.expenses.reduce((a, e) => a + (e.amount || 0), 0);
  const spentFuel = trip.expenses.filter(e => e.category === 'carburante').reduce((a, e) => a + e.amount, 0);
  const spentTolls = trip.expenses.filter(e => e.category === 'pedaggi').reduce((a, e) => a + e.amount, 0);
  // pedaggi: solo con il percorso aggiornato che indica i tratti a pagamento
  const tolls = trip.route?.tolls && trip.route.signature === routeSignature(trip) ? trip.route.tolls : null;
  const tollKm = tolls ? tolls.reduce((a, r) => a + (r[2] ? r[1] - r[0] : 0), 0) / 1000 : null;
  const tollKmAbroad = tolls ? tolls.reduce((a, r) => a + (r[2] ? 0 : r[1] - r[0]), 0) / 1000 : 0;
  const tollCost = tollKm != null ? tollKm * tollRate() : null;
  return { nights, days: trip.stops.length ? nights + 1 : 0, distance, duration: trip.route?.duration || 0, fuelL, fuelCost, spent, spentFuel, spentTolls, tollKm, tollKmAbroad, tollCost };
}
// €/km dei pedaggi: quello scelto nel Mezzo, altrimenti la stima per la classe
function tollRate() {
  const s = state.settings || {};
  return s.tollRate > 0 ? s.tollRate : (s.tollRates?.[s.vehicle?.tollClass || 'B'] ?? 0.087);
}
const routeSignature = trip => trip.stops.map(s => `${s.lat.toFixed(5)},${s.lon.toFixed(5)}`).join(';');

// ---------- salvataggio ----------
let saveTimer;
function markDirty({ reroute = false } = {}) {
  state.dirty = true;
  setSaveStatus('dirty');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 700);
  if (reroute) scheduleRoute();
  renderSummary();
}
async function save() {
  if (!state.trip || state.saving) { if (state.saving) saveTimer = setTimeout(save, 400); return; }
  state.saving = true; state.dirty = false;
  setSaveStatus('saving');
  try {
    const saved = await api(`/trips/${state.trip.id}`, { method: 'PUT', body: state.trip });
    state.trip.updatedAt = saved.updatedAt;
    setSaveStatus(state.dirty ? 'dirty' : 'saved');
  } catch (e) {
    setSaveStatus('error'); toast('Salvataggio non riuscito: ' + e.message, true);
    state.dirty = true;
  } finally { state.saving = false; }
}
window.App = { api, toast, save: () => save(), get dirty() { return state.dirty; }, closeTrip: () => { if (state.dirty) save(); state.trip = null; } };
window.addEventListener('beforeunload', e => { if (state.dirty) { save(); e.preventDefault(); } });

// ---------- navigazione ----------
function showHome() {
  if (state.dirty) save();
  state.trip = null;
  $('#homeView').hidden = false; $('#tripView').hidden = true; $('#tabTrip').hidden = true; $('#accountView').hidden = true; $('#tabUser').classList.remove('tab-active');
  $('#tabHome').classList.add('tab-active-home');
  setSaveStatus('');
  history.replaceState(null, '', '#');
  loadTrips();
}
async function openTrip(id) {
  try {
    state.trip = await api(`/trips/${id}`);
  } catch (e) { toast(e.message, true); return showHome(); }
  state.pois = [];
  delete $('#poiScope').dataset.touched;
  $('#homeView').hidden = true; $('#tripView').hidden = false; $('#tabTrip').hidden = false; $('#accountView').hidden = true; $('#tabUser').classList.remove('tab-active');
  history.replaceState(null, '', '#' + id);
  initMap();
  setTimeout(() => map.invalidateSize(), 0);
  fillTripForm();
  renderAll();
  fitAll();
  setSaveStatus('saved');
  if (state.trip.stops.length >= 2 && state.trip.route?.signature !== routeSignature(state.trip)) scheduleRoute(0);
  else if (state.trip.route && !state.trip.route.tolls) scheduleRoute(0, true);   // percorsi delle versioni precedenti: servono i tratti a pedaggio
}

// ---------- home ----------
async function loadTrips() {
  const list = $('#tripList');
  try {
    const trips = await api('/trips');
    if (!trips.length) {
      list.innerHTML = '<p class="empty">Nessun viaggio ancora. Crea il primo con <span class="c-magenta">+ Nuovo viaggio</span>.</p>';
      return;
    }
    list.innerHTML = trips.map(t => {
      const start = parseDate(t.startDate);
      const when = start ? `${fmtDate(start)} → ${fmtDate(addDays(start, t.nights))}` : 'date da definire';
      const route = t.from ? `${esc(t.from)}${t.to && t.to !== t.from ? ' → ' + esc(t.to) : ''}` : '<span class="muted">nessuna tappa</span>';
      return `<div class="trip-row" data-id="${esc(t.id)}" tabindex="0" role="button">
        <span class="trip-title">${esc(t.name)}</span>
        <span class="trip-meta">${t.stops} tappe · ${t.nights} notti · ${fmtKm(t.distance)}</span>
        <span class="trip-sub">${route} <span class="muted">· ${when}${t.spent ? ' · speso ' + fmtEur(t.spent) : ''}</span></span>
      </div>`;
    }).join('');
  } catch (e) {
    list.innerHTML = `<p class="empty err">✘ Impossibile leggere i viaggi: ${esc(e.message)}</p>`;
  }
}
$('#tripList').addEventListener('click', e => { const r = e.target.closest('.trip-row'); if (r) openTrip(r.dataset.id); });
$('#tripList').addEventListener('keydown', e => { const r = e.target.closest('.trip-row'); if (r && e.key === 'Enter') openTrip(r.dataset.id); });
$('#btnNewTrip').addEventListener('click', async () => {
  const t = await api('/trips', { method: 'POST', body: { name: 'Nuovo viaggio', startDate: isoDate(addDays(new Date(), 7)) } });
  openTrip(t.id);
});
$('#importFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const t = await api('/trips', { method: 'POST', body: data });
    toast('Viaggio importato'); openTrip(t.id);
  } catch (err) { toast('File non valido: ' + err.message, true); }
});
$('#tabHome').addEventListener('click', showHome);
$('#tabTripClose').addEventListener('click', showHome);

// ---------- modulo viaggio ----------
function fillTripForm() {
  const t = state.trip;
  $('#tripName').value = t.name;
  $('#tripStart').value = t.startDate || '';
  $('#tripBudget').value = t.budget || '';
  $('#tripNotes').value = t.notes || '';
  $('#tabTripName').textContent = t.name;
  $('#expDate').value = t.startDate || isoDate(new Date());
  $('#planKm').value = t.plan?.maxKm || 250;
  $('#planHours').value = t.plan?.maxHours || '';
  $('#planDays').innerHTML = ''; $('#planStatus').textContent = '';
}
$('#tripName').addEventListener('input', e => { state.trip.name = e.target.value; $('#tabTripName').textContent = e.target.value || 'Viaggio'; markDirty(); });
$('#tripStart').addEventListener('change', e => { state.trip.startDate = e.target.value; renderStops(); markDirty(); });
$('#tripBudget').addEventListener('input', e => { state.trip.budget = Number(e.target.value) || 0; renderDiary(); markDirty(); });
$('#tripNotes').addEventListener('input', e => { state.trip.notes = e.target.value; markDirty(); });

$$('.subtab').forEach(b => b.addEventListener('click', () => {
  $$('.subtab').forEach(x => x.classList.toggle('active', x === b));
  $$('.pane').forEach(p => (p.hidden = p.id !== 'pane-' + b.dataset.pane));
  if (b.dataset.pane === 'fuel') renderFuelScope();
  if (b.dataset.pane === 'check') renderChecklist();
  if (b.dataset.pane === 'export') renderShare();
  if (b.dataset.pane === 'pois') { renderPoiScope(); loadCollection(); if (!state.catalog) loadCatalog(); }
  if (b.dataset.pane === 'diary') renderDiary();
}));

function renderAll() { renderChecklist(); renderShare(); renderSummary(); renderStops(); renderMapStops(); renderRoute(); renderDiary(); renderPoiScope(); renderPois(); }

function renderSummary() {
  const t = state.trip; if (!t) return;
  const tt = totals(t);
  const start = parseDate(t.startDate);
  const short = d => d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
  $('#plDates').textContent = start ? `▣ ${short(start)} → ${short(addDays(start, tt.nights))}` : '▣ senza date';
  $('#plDays').textContent = `◷ ${tt.days} gg · ${tt.nights} nt`;
  $('#plKm').textContent = tt.distance ? `${fmtKm(tt.distance)} · ${fmtDur(tt.duration)}` : `${t.stops.length} tappe`;
  $('#powerline').title = `${$('#plDates').textContent}  ${$('#plDays').textContent}  ${$('#plKm').textContent}`;
}

// ---------- tappe ----------
function renderStops() {
  const t = state.trip;
  const dates = stopDates(t);
  const legs = t.route?.signature === routeSignature(t) ? t.route.legs : [];
  const ol = $('#stopList');
  if (!t.stops.length) {
    ol.innerHTML = '<li class="empty">Nessuna tappa. Cerca un luogo o fai clic sulla mappa.</li>';
    $('#routeInfo').innerHTML = '';
    return;
  }
  ol.innerHTML = t.stops.map((s, i) => {
    const d = dates[i];
    const dateTxt = d.arrive
      ? (s.nights ? `${fmtDate(d.arrive)} → ${fmtDate(d.leave)} · giorno ${d.dayIndex + 1}` : `${fmtDate(d.arrive)} · di passaggio`)
      : (s.nights ? `${s.nights} notti` : 'di passaggio');
    const leg = i < t.stops.length - 1
      ? `<div class="leg">${legs[i] ? `↓ ${fmtKm(legs[i].distance)} · ${fmtDur(legs[i].duration)} di guida` : '↓ …'}</div>` : '';
    return `<li class="stop" data-i="${i}" draggable="true">
      <div class="stop-head">
        <span class="drag" title="Trascina per riordinare">⋮⋮</span>
        <span class="badge k-${s.kind}">${i + 1}</span>
        <input class="stop-name" data-f="name" value="${esc(s.name)}" aria-label="Nome tappa">
        <button class="btn-icon" data-a="center" title="Mostra sulla mappa">◎</button>
        <button class="btn-icon" data-a="up" title="Su" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="btn-icon" data-a="down" title="Giù" ${i === t.stops.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="btn-icon" data-a="del" title="Elimina">✕</button>
      </div>
      <div class="stop-body">
        <span class="stop-dates">${dateTxt}${acsiBadge(s.acsi)}</span>
        <label>Tipo
          <select data-f="kind">${Object.entries(KINDS).map(([k, l]) => `<option value="${k}" ${k === s.kind ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </label>
        <label>Notti
          <span class="nights"><button type="button" data-a="n-">−</button><input type="number" min="0" max="365" data-f="nights" value="${s.nights}"><button type="button" data-a="n+">+</button></span>
        </label>
        ${s.kind === 'campeggio' || s.acsi ? `<label class="full acsi-field"><span><input type="checkbox" data-f="acsi" ${s.acsi ? 'checked' : ''}> CampingCard ACSI</span>
          <span class="acsi-price">tariffa a notte € <input type="number" min="0" step="0.5" data-f="acsiPrice" value="${s.acsi?.price ?? ''}" ${s.acsi ? '' : 'disabled'}></span></label>` : ''}
        <div class="full">${navLinks(s.lat, s.lon)}</div>
        <details class="notes full" ${s.notes ? 'open' : ''}>
          <summary>Note e diario della tappa</summary>
          <textarea data-f="notes" rows="3" placeholder="Prenotazione, cosa vedere, impressioni…">${esc(s.notes)}</textarea>
        </details>
      </div>
    </li>${leg}`;
  }).join('');
  renderRouteInfo();
}

function renderRouteInfo() {
  const r = state.trip.route;
  const el = $('#routeInfo');
  if (state.trip.stops.length < 2) { el.innerHTML = '<span class="muted">Aggiungi almeno due tappe per calcolare il percorso.</span>'; return; }
  if (!r || r.signature !== routeSignature(state.trip)) { el.innerHTML = '<span class="muted">Percorso da ricalcolare…</span>'; return; }
  const tk = r.tolls ? r.tolls.reduce((a, x) => a + x[1] - x[0], 0) : null;
  el.innerHTML = `Totale <span class="c-magenta">${fmtKm(r.distance)}</span> · <span class="c-magenta">${fmtDur(r.duration)}</span> di guida${tk != null ? ` · ${tk >= 1000 ? `${fmtKm(tk)} a pedaggio` : 'senza pedaggi'}` : ''}
    <br><span class="muted">via ${esc(r.provider)}</span>${r.warning ? `<br><span class="warn">${esc(r.warning)}</span>` : ''}`;
}

const stopList = $('#stopList');
stopList.addEventListener('input', e => {
  const li = e.target.closest('.stop'); if (!li) return;
  const s = state.trip.stops[+li.dataset.i];
  const f = e.target.dataset.f;
  if (f === 'name') { s.name = e.target.value; renderMapStops(); markDirty(); }
  if (f === 'notes') { s.notes = e.target.value; markDirty(); }
});
stopList.addEventListener('change', e => {
  const li = e.target.closest('.stop'); if (!li) return;
  const s = state.trip.stops[+li.dataset.i];
  const f = e.target.dataset.f;
  if (f === 'kind') { s.kind = e.target.value; renderStops(); renderMapStops(); markDirty(); }
  if (f === 'nights') { s.nights = Math.max(0, Math.min(365, parseInt(e.target.value, 10) || 0)); renderStops(); markDirty(); }
  if (f === 'acsi') { s.acsi = e.target.checked ? { price: s.acsi?.price ?? null } : null; renderStops(); renderDiary(); markDirty(); }
  if (f === 'acsiPrice') { const n = parseFloat(e.target.value); s.acsi = { price: Number.isFinite(n) ? n : null }; renderStops(); renderDiary(); markDirty(); }
});
stopList.addEventListener('click', e => {
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const li = b.closest('.stop'); const i = +li.dataset.i;
  const stops = state.trip.stops;
  switch (b.dataset.a) {
    case 'center': map.setView([stops[i].lat, stops[i].lon], Math.max(map.getZoom(), 12)); stopMarkers[i]?.openPopup(); return;
    case 'up': [stops[i - 1], stops[i]] = [stops[i], stops[i - 1]]; break;
    case 'down': [stops[i + 1], stops[i]] = [stops[i], stops[i + 1]]; break;
    case 'del': if (!confirm(`Eliminare la tappa "${stops[i].name}"?`)) return; stops.splice(i, 1); break;
    case 'n-': stops[i].nights = Math.max(0, stops[i].nights - 1); renderStops(); return markDirty();
    case 'n+': stops[i].nights = Math.min(365, stops[i].nights + 1); renderStops(); return markDirty();
  }
  afterStopsChanged();
});

// trascina per riordinare
let dragFrom = null;
stopList.addEventListener('dragstart', e => {
  const li = e.target.closest('.stop'); if (!li || e.target.matches('input,textarea,select')) return;
  dragFrom = +li.dataset.i; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragFrom));
});
stopList.addEventListener('dragover', e => {
  if (dragFrom === null) return;
  e.preventDefault();
  $$('.stop.drop-before').forEach(x => x.classList.remove('drop-before'));
  e.target.closest('.stop')?.classList.add('drop-before');
});
stopList.addEventListener('dragend', () => { dragFrom = null; $$('.stop').forEach(x => x.classList.remove('dragging', 'drop-before')); });
stopList.addEventListener('drop', e => {
  e.preventDefault();
  const li = e.target.closest('.stop'); if (dragFrom === null || !li) return;
  let to = +li.dataset.i;
  const stops = state.trip.stops;
  const [moved] = stops.splice(dragFrom, 1);
  if (dragFrom < to) to -= 1;
  stops.splice(to, 0, moved);
  dragFrom = null;
  afterStopsChanged();
});

function afterStopsChanged() {
  renderStops(); renderMapStops(); renderRoute(); renderPoiScope(); renderExpenseStops();
  markDirty({ reroute: true });
}

function addStop(stop, index) {
  const s = { id: uid(), name: stop.name || 'Tappa', lat: +stop.lat, lon: +stop.lon, nights: stop.nights ?? 1, kind: stop.kind || 'tappa', notes: stop.notes || '', poi: stop.poi || null, acsi: stop.acsi || null };
  const stops = state.trip.stops;
  if (index == null || index > stops.length) stops.push(s); else stops.splice(index, 0, s);
  afterStopsChanged();
  toast(`Aggiunta: ${s.name}`);
}

// posizione migliore per inserire un punto (minima deviazione in linea d'aria)
function bestInsertIndex(lat, lon) {
  const st = state.trip.stops;
  if (st.length < 2) return st.length;
  const d = (a, b) => L.latLng(a).distanceTo(L.latLng(b));
  const p = [lat, lon];
  let best = st.length, cost = d([st.at(-1).lat, st.at(-1).lon], p);
  for (let i = 0; i < st.length - 1; i++) {
    const a = [st[i].lat, st[i].lon], b = [st[i + 1].lat, st[i + 1].lon];
    const c = d(a, p) + d(p, b) - d(a, b);
    if (c < cost) { cost = c; best = i + 1; }
  }
  return best;
}

$('#btnReverse').addEventListener('click', () => { state.trip.stops.reverse(); afterStopsChanged(); });
$('#btnRecalc').addEventListener('click', () => scheduleRoute(0, true));
$('#btnFit').addEventListener('click', fitAll);

// ricerca luoghi
$('#searchForm').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('#searchInput').value.trim(); if (!q) return;
  const box = $('#searchResults');
  box.innerHTML = '<div class="search-hit muted">ricerca…</div>';
  try {
    const hits = await api('/geocode?q=' + encodeURIComponent(q));
    if (!hits.length) { box.innerHTML = '<div class="search-hit muted">Nessun risultato.</div>'; return; }
    box.innerHTML = hits.map((h, i) => `<div class="search-hit">
      <div><div>${esc(h.name)}</div><div class="lbl" title="${esc(h.label)}">${esc(h.label)}</div></div>
      <span><button class="btn-icon" data-show="${i}" title="Mostra">◎</button><button class="btn" data-add="${i}">+ Tappa</button></span>
    </div>`).join('');
    box._hits = hits;
  } catch (err) { box.innerHTML = `<div class="search-hit err">✘ ${esc(err.message)}</div>`; }
});
$('#searchResults').addEventListener('click', e => {
  const box = $('#searchResults');
  const add = e.target.closest('[data-add]'), show = e.target.closest('[data-show]');
  if (add) {
    const h = box._hits[+add.dataset.add];
    addStop({ name: h.name, lat: h.lat, lon: h.lon });
    box.innerHTML = ''; $('#searchInput').value = '';
    map.setView([h.lat, h.lon], Math.max(map.getZoom(), 9));
  } else if (show) {
    const h = box._hits[+show.dataset.show];
    map.setView([h.lat, h.lon], 12);
  }
});

// ---------- mappa ----------
let map, stopLayer, routeLayer, poiLayer, planLayer, fuelLayer, stopMarkers = [];
function initMap() {
  if (map) return;
  const osmDark = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, className: 'tiles-dark', attribution: '&copy; OpenStreetMap' });
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: '&copy; OpenStreetMap, SRTM | OpenTopoMap' });
  map = L.map('map', { zoomControl: true, layers: [osmDark] }).setView([45.6, 10.2], 6);
  L.control.layers({ 'Scura': osmDark, 'Chiara': osm, 'Topografica': topo }, null, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);
  routeLayer = L.layerGroup().addTo(map);
  poiLayer = L.layerGroup().addTo(map);
  planLayer = L.layerGroup().addTo(map);
  fuelLayer = L.layerGroup().addTo(map);
  stopLayer = L.layerGroup().addTo(map);

  map.on('click', async e => {
    const { lat, lng } = e.latlng;
    const pop = L.popup().setLatLng(e.latlng).setContent('<span class="muted">cerco il nome…</span>').openOn(map);
    let name = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    try { name = (await api(`/reverse?lat=${lat}&lon=${lng}`)).name || name; } catch { /* offline: tengo le coordinate */ }
    const div = document.createElement('div');
    div.innerHTML = `<b>${esc(name)}</b><br><span class="muted">${lat.toFixed(5)}, ${lng.toFixed(5)}</span><br>
      <button class="btn" data-x="end">+ In fondo</button> <button class="btn" data-x="best">+ Nel punto migliore</button>`;
    div.addEventListener('click', ev => {
      const x = ev.target.closest('[data-x]')?.dataset.x; if (!x) return;
      addStop({ name, lat, lon: lng }, x === 'best' ? bestInsertIndex(lat, lng) : undefined);
      map.closePopup();
    });
    pop.setContent(div);
  });
}

function stopIcon(s, i) {
  return L.divIcon({ className: '', html: `<div class="stop-marker k-${s.kind}">${i + 1}</div>`, iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14] });
}
function renderMapStops() {
  if (!map) return;
  stopLayer.clearLayers(); stopMarkers = [];
  state.trip.stops.forEach((s, i) => {
    const m = L.marker([s.lat, s.lon], { icon: stopIcon(s, i), draggable: true, title: s.name })
      .bindPopup(`<b>${i + 1}. ${esc(s.name)}</b><br>${KINDS[s.kind]} · ${s.nights} notti`);
    m.on('dragend', () => {
      const p = m.getLatLng(); s.lat = p.lat; s.lon = p.lng;
      renderRoute(); markDirty({ reroute: true });
    });
    m.addTo(stopLayer); stopMarkers.push(m);
  });
}
function renderRoute() {
  if (!map) return;
  routeLayer.clearLayers();
  const t = state.trip;
  const fresh = t.route && t.route.signature === routeSignature(t);
  if (fresh && t.route.geometry?.length) {
    L.polyline(t.route.geometry, { color: '#0b0707', weight: 9, opacity: .7 }).addTo(routeLayer);
    L.polyline(t.route.geometry, { color: '#ff7a59', weight: 4.5, opacity: .95 }).addTo(routeLayer);
  } else if (t.stops.length >= 2) {
    L.polyline(t.stops.map(s => [s.lat, s.lon]), { color: '#f0c96b', weight: 2, dashArray: '6 6', opacity: .8 }).addTo(routeLayer);
  }
  renderRouteInfo();
}
function fitAll() {
  if (!map) return;
  const pts = state.trip.stops.map(s => [s.lat, s.lon]);
  if (pts.length === 1) map.setView(pts[0], 11);
  else if (pts.length) map.fitBounds(pts, { padding: [40, 40] });
}

// ---------- calcolo percorso ----------
let routeTimer;
function scheduleRoute(delay = 900, force = false) {
  clearTimeout(routeTimer);
  routeTimer = setTimeout(() => computeRoute(force), delay);
}
async function computeRoute(force) {
  const t = state.trip; if (!t) return;
  const sig = routeSignature(t);
  if (t.stops.length < 2) { t.route = null; renderRoute(); renderSummary(); return; }
  if (!force && t.route?.signature === sig) return;
  const seq = ++state.routeSeq;
  $('#mapBusy').hidden = false;
  try {
    const r = await api('/route', { method: 'POST', body: { coords: t.stops.map(s => [s.lat, s.lon]) } });
    if (seq !== state.routeSeq || state.trip !== t) return;
    t.route = { ...r, signature: sig, computedAt: new Date().toISOString() };
    if (r.warning) toast(r.warning, true);
    renderStops(); renderRoute(); renderSummary(); renderDiary(); markDirty();
    if ($('#planDays').childElementCount) { $('#planDays').innerHTML = ''; planLayer?.clearLayers(); $('#planStatus').innerHTML = '<span class="c-yellow">Il percorso è cambiato:</span> premi di nuovo "Pianifica le giornate".'; }
  } catch (e) {
    if (seq === state.routeSeq) { toast('Percorso non calcolato: ' + e.message, true); renderRoute(); }
  } finally {
    if (seq === state.routeSeq) $('#mapBusy').hidden = true;
  }
}

// ---------- aree sosta ----------
const SOURCES = {
  osm: { label: 'OpenStreetMap', short: 'OSM' },
  overture: { label: 'Overture', short: 'OVT' },
  mine: { label: 'La mia raccolta', short: 'MIA' }
};
state.collection = { total: 0, favorites: 0, imports: [] };
const punti = n => `${n.toLocaleString('it-IT')} ${n === 1 ? 'punto' : 'punti'}`;

(function initPoiTypes() {
  $('#poiTypes').innerHTML = Object.entries(POI_TYPES).map(([k, p]) =>
    `<label><input type="checkbox" value="${k}" ${['area_camper', 'campeggio', 'scarico'].includes(k) ? 'checked' : ''}>
      <span class="poi-dot c-${k}">${p.letter}</span>${p.label}</label>`).join('');
})();

function renderPoiSources() {
  const s = state.settings || {};
  // si ricorda la scelta solo per le fonti che erano già disponibili: una fonte appena attivata parte spuntata
  const prev = Object.fromEntries($$('#poiSources input').filter(i => !i.disabled).map(i => [i.value, i.checked]));
  const items = [
    { k: 'osm', on: prev.osm ?? true, note: 'aree, campeggi, servizi' },
    { k: 'overture', on: prev.overture ?? Boolean(s.openPlacesKeySet), disabled: !s.openPlacesKeySet,
      note: s.openPlacesKeySet ? 'dati aperti Meta, Microsoft, Foursquare' : 'serve la chiave gratuita (scheda Mezzo)' },
    { k: 'mine', on: prev.mine ?? state.collection.total > 0, disabled: !state.collection.total,
      note: state.collection.total ? punti(state.collection.total) : 'vuota: importa un file o salva con ★' }
  ];
  $('#poiSources').innerHTML = items.map(i => `<label class="${i.disabled ? 'off' : ''}">
    <input type="checkbox" value="${i.k}" ${i.on && !i.disabled ? 'checked' : ''} ${i.disabled ? 'disabled' : ''}>
    <span class="src src-${i.k}">${SOURCES[i.k].short}</span>${SOURCES[i.k].label} <span class="muted">· ${i.note}</span></label>`).join('');
}

async function loadCollection() {
  try { state.collection = await api('/collection'); } catch { /* resta il valore precedente */ }
  renderCollection(); renderPoiSources();
}
function renderCollection() {
  const c = state.collection;
  $('#collSummary').innerHTML = c.total
    ? `<span class="c-magenta">${punti(c.total)}</span> · <span class="c-yellow">★ ${c.favorites}</span> ${c.favorites === 1 ? 'preferito' : 'preferiti'}${c.acsi ? ` · <span class="acsi">ACSI</span> ${c.acsi}` : ''}`
    : '<span class="muted">Vuota. Importa un file o una fonte esterna qui sotto, oppure salva le aree che trovi con ☆.</span>';
  $('#collImports').innerHTML = c.imports.map(i => `<div class="coll-row">
      <span>${esc(i.name)}${i.title && i.title !== i.name ? ` <span class="c-cyan">${esc(i.title)}</span>` : ''} <span class="muted">· ${punti(i.count)} · ${new Date(i.importedAt).toLocaleDateString('it-IT')}${i.licence ? ' · ' + esc(i.licence) : ''}</span>${i.missingCount ? `<br><details class="missing"><summary class="c-yellow">${i.missingCount === 1 ? '1 indirizzo non trovato' : `${i.missingCount} indirizzi non trovati`}</summary>${i.canRetry ? `<button class="btn btn-small" data-retry="${esc(i.name)}">↻ Riprova questi indirizzi</button> ` : ''}<span class="muted">${i.missing.map(esc).join(' · ')}${i.missingCount > i.missing.length ? ' …' : ''}</span></details>` : ''}</span>
      <span class="poi-actions">${i.url ? `<button class="btn-icon" data-refresh="${esc(i.name)}" title="Riscarica la versione più recente">↻</button>` : ''}
      <button class="btn-icon" data-delimport="${esc(i.name)}" title="Rimuovi dalla raccolta">✕</button></span></div>`).join('');
  renderCatalog();
}

const FLAGS = { FR: 'Francia', ES: 'Spagna', IT: 'Italia', DE: 'Germania' };
async function loadCatalog() {
  try { state.catalog = await api('/catalog'); } catch { state.catalog = state.catalog || { sources: [], manual: [] }; }
  renderCatalog();
  $('#manualList').innerHTML = state.catalog.manual.map(m => `<div class="manual">
      <b>${esc(m.name)}</b> <span class="muted">· ${esc(m.country)}</span><br>${esc(m.what)}<br>
      <span class="muted">${esc(m.how)}</span><br><a href="${esc(m.page)}" target="_blank" rel="noopener">Apri il sito</a></div>`).join('');
}
function renderCatalog() {
  const cat = state.catalog; if (!cat) return;
  const imported = new Map(state.collection.imports.filter(i => i.catalogId).map(i => [i.catalogId, i]));
  $('#catalogList').innerHTML = cat.sources.map(s => {
    const imp = imported.get(s.id);
    return `<div class="catalog-row">
      <span class="poi-dot c-${s.category}">${POI_TYPES[s.category]?.letter || '?'}</span>
      <span class="cat-main"><b>${esc(s.name)}</b> <span class="muted">· ${FLAGS[s.country] || s.country}</span><br>
        <span class="muted">${esc(s.attribution)} · ${esc(s.licence)} · aggiornamento ${esc(s.updated)} · <a href="${esc(s.page)}" target="_blank" rel="noopener">pagina</a></span>
        ${imp ? `<br><span class="ok">✔</span> <span class="c-magenta">${punti(imp.count)}</span> <span class="muted">· ${new Date(imp.importedAt).toLocaleDateString('it-IT')}</span>` : ''}</span>
      <button class="btn ${imp ? '' : 'btn-primary'}" data-catimport="${esc(s.id)}">${imp ? 'Aggiorna' : 'Importa'}</button>
    </div>`;
  }).join('');
}
// Le importazioni lunghe (mappe collegate, indirizzi da trovare) continuano sull'Umbrel:
// qui si segue l'avanzamento finché non finiscono.
async function waitImport(r, label) {
  if (!r.job) return r;
  const line = $('#collJob');
  const phases = { lettura: 'lettura del file', download: 'download', indirizzi: 'ricerca degli indirizzi', salvataggio: 'salvataggio' };
  for (;;) {
    const j = r.job.status ? r.job : r;
    const pct = j.total ? ` ${j.done}/${j.total}` : '';
    const eta = j.phase === 'indirizzi' && j.total ? ` · circa ${Math.max(1, Math.ceil((j.total - j.done) * 1.1 / 60))} min` : '';
    line.hidden = false;
    line.innerHTML = `<span class="c-cyan">…</span> ${esc(j.name || label)}: ${esc(phases[j.phase] || j.phase)}${pct}${eta}`;
    if (j.status === 'done') { line.hidden = true; return j.result; }
    if (j.status === 'error') { line.hidden = true; throw new Error(j.error); }
    await new Promise(res => setTimeout(res, 1500));
    r = { job: await api('/collection/jobs/' + j.id) };
  }
}
function importSummary(label, r) {
  const bits = [r.retried ? `${r.added} ${r.added === 1 ? 'indirizzo trovato' : 'indirizzi trovati'}` : `${punti(r.added)} ${r.added === 1 ? 'importato' : 'importati'}`];
  if (r.linked > 1 || (r.linked === 1 && !/^https?:/.test(label))) bits.push(`da ${r.linked} ${r.linked === 1 ? 'mappa collegata' : 'mappe collegate'}`);
  if (r.missing) bits.push(r.missing === 1 ? '1 indirizzo ancora senza posizione' : `${r.missing} indirizzi ancora senza posizione`);
  if (r.unavailable) bits.push(`il servizio indirizzi non risponde: ${r.unavailable} da riprovare più tardi`);
  if (r.skipped) bits.push(`${r.skipped} ${r.skipped === 1 ? 'scartato' : 'scartati'} (coordinate non valide)`);
  if (r.shapes) bits.push(r.shapes === 1 ? '1 percorso disegnato ignorato' : `${r.shapes} percorsi disegnati ignorati`);
  return `${label}: ${bits.join(' · ')}`;
}
async function runImport(label, btn, fn) {
  const old = btn?.textContent;
  let ok = false;
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  toast(`${label}: download in corso…`);
  try {
    const r = await waitImport(await fn(), label);
    state.collection = r;
    toast(importSummary(label, r), !r.added);
    ok = true;
  } catch (err) { toast(`${label}: ${err.message}`, true); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
  renderCollection(); renderPoiSources();
  return ok;
}
$('#catalogList').addEventListener('click', e => {
  const b = e.target.closest('[data-catimport]'); if (!b) return;
  const s = state.catalog.sources.find(x => x.id === b.dataset.catimport);
  runImport(s.name, b, () => api('/collection/import-catalog', { method: 'POST', body: { id: s.id } }));
});
$('#urlForm').addEventListener('submit', e => {
  e.preventDefault();
  const url = $('#urlInput').value.trim(); if (!url) return;
  const btn = e.target.querySelector('button');
  runImport('Importazione dal web', btn, () => api('/collection/import-url', { method: 'POST', body: { url, category: $('#urlCat').value } }))
    .then(ok => { if (ok) $('#urlInput').value = ''; });
});
// Legge il file con la codifica giusta. Prima si prova UTF-8, che si riconosce con certezza
// (i file CamperOnLine dichiarano ISO-8859-1 ma sono in UTF-8); se non è valido si usa
// la codifica dichiarata o quella dei vecchi file Windows.
async function readTextFile(f) {
  const buf = await f.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* non è UTF-8 */ }
  const head = new TextDecoder('ascii').decode(buf.slice(0, 300));
  const declared = head.match(/encoding=["']([\w-]+)["']/i)?.[1]?.toLowerCase() || '';
  try { if (declared && !/8859-1|latin/.test(declared)) return new TextDecoder(declared).decode(buf); } catch { /* sconosciuta */ }
  return new TextDecoder('windows-1252').decode(buf);
}
$('#collFile').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  for (const f of files) {
    if (f.size > 20 * 1024 * 1024) { toast(`${f.name}: file troppo grande (max 20 MB)`, true); continue; }
    try {
      const r = await waitImport(await api('/collection/import', { method: 'POST', body: { filename: f.name, content: await readTextFile(f) } }), f.name);
      state.collection = r;
      toast(importSummary(f.name, r), !r.added);
      renderCollection(); renderPoiSources();
    } catch (err) { toast(`${f.name}: ${err.message}`, true); }
  }
  renderCollection(); renderPoiSources();
});
$('#collImports').addEventListener('click', async e => {
  const rt = e.target.closest('[data-retry]');
  if (rt) return runImport(rt.dataset.retry, rt, () => api('/collection/retry-missing', { method: 'POST', body: { name: rt.dataset.retry } }));
  const rf = e.target.closest('[data-refresh]');
  if (rf) return runImport(rf.dataset.refresh, rf, () => api('/collection/refresh', { method: 'POST', body: { name: rf.dataset.refresh } }));
  const b = e.target.closest('[data-delimport]'); if (!b) return;
  if (!confirm(`Rimuovere dalla raccolta i punti di "${b.dataset.delimport}"?`)) return;
  state.collection = await api('/collection/imports/' + encodeURIComponent(b.dataset.delimport), { method: 'DELETE' });
  renderCollection(); renderPoiSources();
});
$('#btnCollExport').addEventListener('click', () => { location.href = 'api/collection/export'; });

function renderPoiScope() {
  const t = state.trip; if (!t) return;
  const sel = $('#poiScope'); const prev = sel.value;
  const hasRoute = t.route?.signature === routeSignature(t);
  sel.innerHTML = (hasRoute ? '<option value="route">Lungo tutto il percorso</option>' : '') +
    t.stops.map((s, i) => `<option value="${i}">Vicino a ${i + 1}. ${esc(s.name)}</option>`).join('') +
    '<option value="view">Centro della mappa</option>';
  if (sel.dataset.touched && [...sel.options].some(o => o.value === prev)) sel.value = prev;
  else sel.value = sel.options[0].value;
}
$('#poiScope').addEventListener('change', e => (e.target.dataset.touched = '1'));
$('#btnPoiSearch').addEventListener('click', async () => {
  const types = $$('#poiTypes input:checked').map(i => i.value);
  const sources = $$('#poiSources input:checked').map(i => i.value);
  if (!types.length) return toast('Scegli almeno un tipo', true);
  if (!sources.length) return toast('Scegli almeno una fonte', true);
  const scope = $('#poiScope').value, radius = +$('#poiRadius').value;
  const body = { types, radius, sources, acsiOnly: $('#poiAcsiOnly').checked };
  const t = state.trip;
  if (scope === 'route') { body.line = t.route.geometry; body.radius = Math.min(radius, 10000); }
  else if (scope === 'view') { const c = map.getCenter(); body.center = [c.lat, c.lng]; }
  else { const s = t.stops[+scope]; body.center = [s.lat, s.lon]; }
  $('#btnPoiSearch').disabled = true;
  const seq = ++state.poiSeq;
  const pending = new Set(sources);
  let osmInfo = '';
  let fitted = false;
  const status = (r, final) => {
    const per = Object.entries(r.counts || {}).map(([k, n]) => `<span class="src src-${k}">${SOURCES[k].short}</span> ${n}`).join(' ');
    const wait = [...pending].map(k => `<span class="src src-${k}">${SOURCES[k].short}</span> …`).join(' ');
    const merged = state.pois.filter(p => p.sources.length > 1).length;
    const cache = r.osm ? (r.osm.fromCache === r.osm.tiles ? ' · <span class="muted">OSM dalla cache</span>' : r.osm.fromCache ? ` · <span class="muted">OSM ${r.osm.fromCache}/${r.osm.tiles} zone dalla cache</span>` : '') : '';
    $('#poiStatus').innerHTML = (final
      ? (state.pois.length ? `<span class="ok">✔</span> ${state.pois.length} risultati · ${per}${merged ? ` · <span class="muted">${merged} presenti in più fonti</span>` : ''}${cache}` : 'Nessun risultato: prova un raggio più ampio o un\'altra fonte.')
      : `<span class="c-cyan">…</span> ${state.pois.length} risultati finora · ${per} ${wait}${osmInfo}`) +
      (final && scope === 'route' && radius > 10000 ? '<br><span class="muted">raggio limitato a 10 km lungo il percorso</span>' : '') +
      (r.warnings || []).map(w => `<br><span class="c-yellow">⚠ ${esc(w)}</span>`).join('');
  };
  const show = (r, final) => {
    if (seq !== state.poiSeq) return;
    state.pois = r.pois || [];
    renderPois(); status(r, final);
    if (state.pois.length && (!fitted || final)) {
      map.fitBounds(state.pois.map(p => [p.lat, p.lon]).concat(t.stops.map(s => [s.lat, s.lon])), { padding: [30, 30] });
      fitted = true;
    }
  };
  status({ counts: {} }, false);
  try {
    const res = await fetch('api/pois', { method: 'POST', headers: { 'X-Camper': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, stream: true }) });
    if (!res.ok) { const j = await res.json().catch(() => ({})); if (res.status === 401) location.replace('accesso'); throw new Error(j.error || res.statusText); }
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let buf = '', last = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.progress?.osm) {
          const p = msg.progress.osm;
          const todo = p.tiles - p.cached;
          osmInfo = todo ? ` · <span class="muted">OSM: scarico ${todo} ${todo === 1 ? 'zona' : 'zone'}${p.done ? ` (${p.done - p.cached}/${todo})` : ''}</span>` : '';
          if (seq === state.poiSeq) status({ counts: last?.counts || {}, warnings: last?.warnings }, false);
        } else if (msg.final) { last = msg; pending.clear(); show(msg, true); }
        else if (msg.partial) { last = msg; pending.delete(msg.done); if (msg.done === 'osm') osmInfo = ''; show(msg, false); }
      }
    }
    if (!last?.final) throw new Error('ricerca interrotta');
    if (!last.pois.length && last.warnings.length === sources.length) $('#poiStatus').innerHTML = `<span class="err">✘</span> ${esc(last.warnings.join(' · '))}`;
  } catch (e) {
    if (seq === state.poiSeq) $('#poiStatus').innerHTML = `<span class="err">✘</span> ${esc(e.message)}`;
  } finally { if (seq === state.poiSeq) $('#btnPoiSearch').disabled = false; }
});
$('#btnPoiClear').addEventListener('click', () => { state.pois = []; renderPois(); $('#poiStatus').textContent = ''; });

function poiName(p) { return p.name || POI_TYPES[p.category]?.label.replace(/i$/, 'o') || 'Punto'; }
const acsiLabel = a => a ? `ACSI${a.price != null ? ' ' + fmtEur(a.price) : ''}` : '';
const acsiBadge = a => a ? `<span class="acsi" title="CampingCard ACSI${a.price != null ? ', tariffa a notte' : ''}">${acsiLabel(a)}</span>` : '';
function campingCardUrl(p) {
  const city = (p.tags?.address || '').split(',').pop().trim();
  return 'https://www.google.com/search?q=' + encodeURIComponent(`site:campingcard.it ${p.name || ''} ${city}`.trim());
}
function askAcsiPrice(current) {
  const v = prompt('Tariffa CampingCard ACSI a notte in € (lascia vuoto se non la sai):', current?.price ?? '');
  if (v === null) return undefined; // annullato
  const n = parseFloat(String(v).replace(',', '.'));
  return { price: Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null };
}
const srcBadges = p => p.sources.map(s => `<span class="src src-${s}" title="${SOURCES[s].label}">${SOURCES[s].short}</span>`).join('');
function poiDetails(p) {
  const t = p.tags || {}, bits = [];
  const yes = v => v === 'yes';
  if (t.fee) bits.push(yes(t.fee) ? (t.charge ? `<b>${esc(t.charge)}</b>` : 'a pagamento') : t.fee === 'no' ? '<b>gratuita</b>' : esc(t.fee));
  if (t.capacity) bits.push(`${esc(t.capacity)} posti`);
  if (yes(t.power)) bits.push('corrente');
  if (yes(t.water)) bits.push('acqua');
  if (yes(t.dump)) bits.push('scarico');
  if (yes(t.toilets)) bits.push('WC');
  if (yes(t.shower)) bits.push('docce');
  if (t.maxstay) bits.push(`max ${esc(t.maxstay)}`);
  if (t.opening) bits.push(esc(t.opening));
  if (t.address) bits.push(esc(t.address));
  if (t.closed) bits.push(`<span class="err">${esc(t.closed)}</span>`);
  if (t.list) bits.push(`da ${esc(t.list)}`);
  if (t.notes && p.sources?.every(x => x === 'mine')) bits.push(esc(t.notes.length > 140 ? t.notes.slice(0, 140) + '…' : t.notes));
  return bits.join(' · ');
}
function poiPopup(p, idx) {
  const t = p.tags || {};
  const links = [];
  if (t.website) links.push(`<a href="${esc(/^https?:/i.test(t.website) ? t.website : 'https://' + t.website)}" target="_blank" rel="noopener">sito web</a>`);
  if (p.osmType) links.push(`<a href="https://www.openstreetmap.org/${p.osmType}/${p.osmId}" target="_blank" rel="noopener">OpenStreetMap</a>`);
  links.push(`<a href="https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}" target="_blank" rel="noopener">Google Maps</a>`);
  links.push(`<br>${navLinks(p.lat, p.lon)}`);
  return `<b>${esc(poiName(p))}</b> ${srcBadges(p)} ${acsiBadge(p.acsi)}<br><span class="muted">${POI_TYPES[p.category]?.label || ''}</span>
    ${poiDetails(p) ? '<br>' + poiDetails(p) : ''}
    ${t.phone ? `<br>☎ ${esc(t.phone)}` : ''}
    <br>${links.join(' · ')}
    ${p.category === 'campeggio' || p.acsi ? `<br><a href="${campingCardUrl(p)}" target="_blank" rel="noopener">Cerca su CampingCard ACSI</a>` : ''}
    <br><button class="btn" data-addpoi="${idx}">+ Aggiungi al viaggio</button>
    <button class="btn" data-favpoi="${idx}">${p.mineId ? '★ Nella raccolta' : '☆ Salva'}</button>
    <button class="btn" data-acsipoi="${idx}">${p.acsi ? '✎ ' + acsiLabel(p.acsi) : 'Segna ACSI'}</button>`;
}
function renderPois() {
  if (!map) return;
  poiLayer.clearLayers();
  const list = $('#poiList');
  const ref = state.trip.stops.length ? state.trip.stops : null;
  state.pois.forEach((p, i) => {
    const pt = POI_TYPES[p.category] || { letter: '?' };
    const cls = p.sources.length === 1 && p.sources[0] !== 'osm' ? ` poi-${p.sources[0]}` : '';
    const icon = L.divIcon({ className: '', html: `<span class="poi-dot poi-marker c-${p.category}${cls}">${pt.letter}</span>`, iconSize: [20, 20], iconAnchor: [10, 10], popupAnchor: [0, -10] });
    p._marker = L.marker([p.lat, p.lon], { icon, title: poiName(p) }).bindPopup(() => poiPopup(p, i)).addTo(poiLayer);
  });
  list.innerHTML = state.pois.map((p, i) => {
    let near = '';
    if (ref) {
      let best = Infinity, bi = 0;
      ref.forEach((s, j) => { const d = L.latLng(s.lat, s.lon).distanceTo([p.lat, p.lon]); if (d < best) { best = d; bi = j; } });
      near = `${(best / 1000).toFixed(1)} km da ${bi + 1}`;
    }
    return `<div class="poi" data-i="${i}">
      <span class="poi-dot c-${p.category}">${POI_TYPES[p.category]?.letter || '?'}</span>
      <span class="poi-name">${esc(poiName(p))} ${srcBadges(p)} ${acsiBadge(p.acsi)}</span>
      <span class="poi-actions">
        ${p.category === 'campeggio' || p.acsi ? `<button class="btn-icon ${p.acsi ? 'acsi-on' : ''}" data-acsipoi="${i}" title="${p.acsi ? 'Modifica o togli il segno ACSI' : 'Segna come campeggio CampingCard ACSI'}">A</button>` : ''}
        <button class="btn-icon ${p.mineId ? 'fav-on' : ''}" data-favpoi="${i}" title="${p.mineId ? 'Già nella tua raccolta' : 'Salva nella raccolta'}">${p.mineId ? '★' : '☆'}</button>
        <button class="btn-icon" data-addpoi="${i}" title="Aggiungi al viaggio">＋</button>
      </span>
      <span class="poi-tags">${near ? `<span class="c-cyan">${near}</span>` : ''}${poiDetails(p) ? ' · ' + poiDetails(p) : ''}</span>
    </div>`;
  }).join('');
}
function addPoi(i) {
  const p = state.pois[i];
  addStop({ name: poiName(p), lat: p.lat, lon: p.lon, kind: POI_TYPES[p.category]?.kind || 'sosta',
    nights: ['area_camper', 'campeggio'].includes(p.category) ? 1 : 0,
    notes: poiDetails(p).replace(/<[^>]+>/g, ''),
    acsi: p.acsi || null,
    poi: { osmType: p.osmType || '', osmId: p.osmId || 0, category: p.category, sources: p.sources } }, bestInsertIndex(p.lat, p.lon));
  map.closePopup();
}
async function toggleFav(i) {
  const p = state.pois[i];
  try {
    if (p.mineId) {
      if (!p.sources.includes('mine') || !confirm(`Togliere "${poiName(p)}" dalla raccolta?`)) {
        if (!p.sources.includes('mine')) toast('Già nella raccolta');
        return;
      }
      state.collection = await api('/collection/items/' + encodeURIComponent(p.mineId), { method: 'DELETE' });
      p.mineId = null; p.sources = p.sources.filter(s => s !== 'mine');
      if (!p.sources.length) { state.pois.splice(i, 1); map.closePopup(); }
      toast('Tolto dalla raccolta');
    } else {
      const t = p.tags || {};
      const r = await api('/collection/favorites', { method: 'POST', body: {
        lat: p.lat, lon: p.lon, name: poiName(p), category: p.category, website: t.website || '', phone: t.phone || '',
        notes: poiDetails(p).replace(/<[^>]+>/g, '') } });
      state.collection = r; p.mineId = r.item.id;
      toast('★ Salvato nella raccolta');
    }
    renderPois(); renderCollection(); renderPoiSources();
  } catch (e) { toast(e.message, true); }
}
async function toggleAcsi(i) {
  const p = state.pois[i];
  let acsi;
  if (p.acsi) {
    const v = prompt(`"${poiName(p)}" è segnato ACSI. Nuova tariffa a notte in €, oppure scrivi "no" per togliere il segno:`, p.acsi.price ?? '');
    if (v === null) return;
    if (/^\s*no\s*$/i.test(v)) acsi = null;
    else { const n = parseFloat(String(v).replace(',', '.')); acsi = { price: Number.isFinite(n) && n >= 0 ? n : null }; }
  } else {
    acsi = askAcsiPrice(null);
    if (acsi === undefined) return;
  }
  try {
    const t = p.tags || {};
    const r = await api('/collection/acsi', { method: 'POST', body: {
      lat: p.lat, lon: p.lon, name: poiName(p), category: p.category, website: t.website || '', phone: t.phone || '',
      notes: poiDetails(p).replace(/<[^>]+>/g, ''), acsi } });
    state.collection = r;
    p.acsi = acsi;
    if (r.item && !p.mineId) { p.mineId = r.item.id; if (!p.sources.includes('mine')) p.sources.push('mine'); }
    // aggiorna anche le tappe del viaggio nello stesso punto
    let changed = false;
    for (const s of state.trip.stops) if (L.latLng(s.lat, s.lon).distanceTo([p.lat, p.lon]) < 60) { s.acsi = acsi; changed = true; }
    if (changed) { renderStops(); renderDiary(); markDirty(); }
    toast(acsi ? `Segnato ${acsiLabel(acsi)}` : 'Segno ACSI tolto');
    renderPois(); renderCollection(); renderPoiSources();
    map.closePopup();
  } catch (e) { toast(e.message, true); }
}
$('#poiList').addEventListener('click', e => {
  const add = e.target.closest('[data-addpoi]');
  if (add) return addPoi(+add.dataset.addpoi);
  const ac = e.target.closest('[data-acsipoi]');
  if (ac) return toggleAcsi(+ac.dataset.acsipoi);
  const fav = e.target.closest('[data-favpoi]');
  if (fav) return toggleFav(+fav.dataset.favpoi);
  const row = e.target.closest('.poi'); if (!row) return;
  const p = state.pois[+row.dataset.i];
  map.setView([p.lat, p.lon], Math.max(map.getZoom(), 13)); p._marker.openPopup();
});
document.getElementById('map').addEventListener('click', e => {
  const add = e.target.closest('[data-addpoi]'); if (add) { e.stopPropagation(); addPoi(+add.dataset.addpoi); return; }
  const fav = e.target.closest('[data-favpoi]'); if (fav) { e.stopPropagation(); toggleFav(+fav.dataset.favpoi); return; }
  const ac = e.target.closest('[data-acsipoi]'); if (ac) { e.stopPropagation(); toggleAcsi(+ac.dataset.acsipoi); }
}, true); // fase di cattura: i popup di Leaflet bloccano la propagazione

// ---------- diario e costi ----------
$('#expCat').innerHTML = Object.entries(EXPENSE_CATS).map(([k, l]) => `<option value="${k}">${l}</option>`).join('');
function renderExpenseStops() {
  const sel = $('#expStop'); const prev = sel.value;
  sel.innerHTML = '<option value="">— nessuna tappa —</option>' + state.trip.stops.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  sel.value = prev;
}
function renderDiary() {
  const t = state.trip; if (!t) return;
  renderExpenseStops();
  const tt = totals(t);
  const fuelGap = Math.max(0, tt.fuelCost - tt.spentFuel);
  const tollGap = Math.max(0, (tt.tollCost || 0) - tt.spentTolls);
  const estimate = tt.spent + fuelGap + tollGap;
  const acsiStops = t.stops.filter(s => s.acsi && s.nights > 0);
  const acsiNights = acsiStops.reduce((a, s) => a + s.nights, 0);
  const acsiKnown = acsiStops.filter(s => s.acsi.price != null);
  const acsiUnknown = acsiStops.length - acsiKnown.length;
  const acsiCost = acsiKnown.length ? acsiKnown.reduce((a, s) => a + s.acsi.price * s.nights, 0) : null;
  const rows = [
    ['Distanza', tt.distance ? fmtKm(tt.distance) : '—'],
    ['Guida', tt.duration ? fmtDur(tt.duration) : '—'],
    ['Giorni / notti', `${tt.days} / ${tt.nights}`],
    ['Carburante stimato', tt.distance ? `${Math.round(tt.fuelL)} l · ${fmtEur(tt.fuelCost)}` : '—'],
    ['Pedaggi stimati', tt.tollCost != null ? `${Math.round(tt.tollKm)} km in Italia · ${fmtEur(tt.tollCost)}${tt.tollKmAbroad >= 1 ? ` <span class="muted">+ ${Math.round(tt.tollKmAbroad)} km all'estero non stimati</span>` : ''}` : (tt.distance ? '<span class="muted">ricalcolo del percorso…</span>' : '—')],
    ...(acsiStops.length ? [['Notti ACSI stimate', `${acsiNights} notti · ${acsiCost != null ? fmtEur(acsiCost) : '—'}${acsiUnknown ? ` <span class="muted">(${acsiUnknown} senza tariffa)</span>` : ''}`]] : []),
    ['Già speso', fmtEur(tt.spent)],
    ['Costo previsto', fmtEur(estimate)],
    ...(tt.days ? [['Per giorno', fmtEur(estimate / tt.days)]] : []),
    ...(t.budget ? [['Budget residuo', `<span class="${t.budget - estimate < 0 ? 'err' : 'ok'}">${fmtEur(t.budget - estimate)}</span>`]] : [])
  ];
  $('#stats').innerHTML = rows.map(([k, v]) => { const c = k === 'Costo previsto' ? ' class="total"' : ''; return `<dt${c}>${k}</dt><dd${c}>${v}</dd>`; }).join('') +
    `<dt class="muted" style="grid-column:1/-1;font-size:12px">Il costo previsto somma le spese inserite e il carburante e i pedaggi stimati non ancora registrati. I pedaggi sono una stima a km per la classe del mezzo: il costo vero dipende dalla tratta.</dt>`;

  const byCat = {};
  t.expenses.forEach(e => (byCat[e.category] = (byCat[e.category] || 0) + e.amount));
  const max = Math.max(1, ...Object.values(byCat));
  $('#catTotals').innerHTML = Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([k, v]) =>
    `<div class="cat-row"><span>${EXPENSE_CATS[k] || k}</span><span class="cat-bar" style="width:${Math.max(2, v / max * 100)}%"></span><span class="amt">${fmtEur(v)}</span></div>`).join('');

  const stopName = id => t.stops.find(s => s.id === id)?.name || '';
  const sorted = [...t.expenses].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  $('#expenseTable').innerHTML = sorted.length ? `<tr><th>Data</th><th>Voce</th><th class="amt">€</th><th></th></tr>` + sorted.map(e => `
    <tr><td>${e.date ? fmtDate(parseDate(e.date)) : ''}</td>
      <td>${EXPENSE_CATS[e.category] || e.category}${e.description ? ` · ${esc(e.description)}` : ''}${e.stopId ? `<br><span class="muted">${esc(stopName(e.stopId))}</span>` : ''}</td>
      <td class="amt">${fmtEur(e.amount)}</td>
      <td><button class="btn-icon" data-delexp="${esc(e.id)}" title="Elimina">✕</button></td></tr>`).join('')
    : '<tr><td class="muted">Nessuna spesa registrata.</td></tr>';
}
$('#expenseForm').addEventListener('submit', e => {
  e.preventDefault();
  const amount = parseFloat($('#expAmount').value);
  if (!(amount > 0)) return toast('Importo non valido', true);
  state.trip.expenses.push({ id: uid(), date: $('#expDate').value, category: $('#expCat').value, amount: Math.round(amount * 100) / 100, description: $('#expDesc').value.trim(), stopId: $('#expStop').value });
  $('#expAmount').value = ''; $('#expDesc').value = '';
  renderDiary(); markDirty(); $('#expAmount').focus();
});
$('#expenseTable').addEventListener('click', e => {
  const b = e.target.closest('[data-delexp]'); if (!b) return;
  state.trip.expenses = state.trip.expenses.filter(x => x.id !== b.dataset.delexp);
  renderDiary(); markDirty();
});

// ---------- mezzo / impostazioni ----------
// "length" è anche una proprietà dei form: i campi si cercano per nome
const fld = (f, name) => f.querySelector(`[name="${name}"]`);
async function loadSettings() {
  state.settings = await api('/settings');
  const f = $('#vehicleForm'), s = state.settings;
  for (const k of ['name', 'length', 'width', 'height', 'weight', 'consumption', 'fuelType', 'tollClass']) fld(f, k).value = s.vehicle[k];
  fld(f, 'fuelPrice').value = s.fuelPrice;
  fld(f, 'tollRate').value = s.tollRate || '';
  fld(f, 'tollRate').placeholder = `stima ${String(s.tollRates?.[s.vehicle.tollClass] ?? '').replace('.', ',')}`;
  fld(f, 'durationFactor').value = s.durationFactor;
  fld(f, 'orsApiKey').value = '';
  fld(f, 'openPlacesKey').value = '';
  $('#opHint').innerHTML = s.openPlacesKeySet
    ? '<span class="ok">✔</span> Chiave impostata: nelle Aree sosta puoi cercare anche su Overture.'
    : `<span class="c-cyan">info</span> Aggiunge le aree sosta di Overture Maps (dati aperti), oltre a OpenStreetMap. Chiave gratuita, 10.000 ricerche al mese, su <a href="https://openplacesapi.com" target="_blank" rel="noopener">openplacesapi.com</a>.`;
  renderPoiSources();
  $('#orsHint').innerHTML = s.orsApiKeySet
    ? '<span class="ok">✔</span> Chiave impostata: il percorso usa il profilo mezzo pesante con le dimensioni del camper.'
    : `<span class="c-cyan">info</span> Senza chiave il percorso usa OSRM (profilo auto) e ignora altezza e peso. Una chiave gratuita si ottiene su <a href="https://openrouteservice.org/dev/#/signup" target="_blank" rel="noopener">openrouteservice.org</a>.`;
}
$('#vehicleForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, v = {};
  for (const k of ['name', 'length', 'width', 'height', 'weight', 'consumption', 'fuelType', 'tollClass']) v[k] = fld(f, k).value;
  const body = { vehicle: v, fuelPrice: fld(f, 'fuelPrice').value, durationFactor: fld(f, 'durationFactor').value, tollRate: fld(f, 'tollRate').value || 0 };
  if (fld(f, 'orsApiKey').value.trim()) body.orsApiKey = fld(f, 'orsApiKey').value.trim();
  if (fld(f, 'openPlacesKey').value.trim()) body.openPlacesKey = fld(f, 'openPlacesKey').value.trim();
  try {
    await api('/settings', { method: 'PUT', body });
    await loadSettings(); toast('Mezzo salvato');
    if (state.trip) { renderDiary(); if (body.orsApiKey) scheduleRoute(0, true); }
  } catch (err) { toast(err.message, true); }
});
$('#btnClearOp').addEventListener('click', async () => {
  await api('/settings', { method: 'PUT', body: { openPlacesKey: '' } });
  await loadSettings(); toast('Chiave Open Places rimossa');
});
$('#btnClearOrs').addEventListener('click', async () => {
  await api('/settings', { method: 'PUT', body: { orsApiKey: '' } });
  await loadSettings(); toast('Chiave rimossa');
});

// ---------- esporta ----------
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const safeName = s => (s || 'viaggio').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'viaggio';
$('#btnGpx').addEventListener('click', async () => { await save(); location.href = `api/trips/${state.trip.id}/gpx`; });
$('#btnJson').addEventListener('click', () => download(`${safeName(state.trip.name)}.json`, JSON.stringify(state.trip, null, 2), 'application/json'));
$('#btnDuplicate').addEventListener('click', async () => {
  await save();
  const copy = JSON.parse(JSON.stringify(state.trip)); copy.name += ' (copia)';
  const t = await api('/trips', { method: 'POST', body: copy });
  toast('Copia creata'); openTrip(t.id);
});
$('#btnDeleteTrip').addEventListener('click', async () => {
  if (!confirm(`Eliminare definitivamente "${state.trip.name}"? Non si può annullare.`)) return;
  clearTimeout(saveTimer); state.dirty = false;
  await api(`/trips/${state.trip.id}`, { method: 'DELETE' });
  toast('Viaggio eliminato'); showHome();
});
$('#btnPrint').addEventListener('click', () => { buildPrint(); window.print(); });

function buildPrint() {
  const t = state.trip, tt = totals(t), dates = stopDates(t);
  const legs = t.route?.signature === routeSignature(t) ? t.route.legs : [];
  const start = parseDate(t.startDate);
  const byCat = {};
  t.expenses.forEach(e => (byCat[e.category] = (byCat[e.category] || 0) + e.amount));
  $('#printView').innerHTML = `
    <div class="print-head"><img src="img/vc-solutions-mix-caldo.png" alt="VC Solutions"><div>
      <h1>${esc(t.name)}</h1>
      <div>${start ? `${fmtDate(start)} → ${fmtDate(addDays(start, tt.nights))} · ` : ''}${tt.days} giorni · ${tt.nights} notti · ${tt.distance ? fmtKm(tt.distance) + ' · ' + fmtDur(tt.duration) + ' di guida' : ''}</div>
      <div>${esc(state.settings.vehicle.name)} · ${state.settings.vehicle.length} × ${state.settings.vehicle.width} × ${state.settings.vehicle.height} m · ${state.settings.vehicle.weight} t</div>
    </div></div>
    <h2>Itinerario</h2>
    <table><tr><th>#</th><th>Tappa</th><th>Date</th><th class="r">Notti</th><th class="r">Tratto successivo</th></tr>
    ${t.stops.map((s, i) => `<tr><td>${i + 1}</td><td><b>${esc(s.name)}</b><br><small>${KINDS[s.kind]}${s.acsi ? ' · ' + acsiLabel(s.acsi) : ''} · ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}</small>${s.notes ? `<div class="note">${esc(s.notes)}</div>` : ''}</td>
      <td>${dates[i].arrive ? fmtDate(dates[i].arrive) + (s.nights ? ' → ' + fmtDate(dates[i].leave) : '') : ''}</td>
      <td class="r">${s.nights}</td><td class="r">${legs[i] ? fmtKm(legs[i].distance) + '<br>' + fmtDur(legs[i].duration) : ''}</td></tr>`).join('')}
    </table>
    <h2>Costi</h2>
    <table>
      <tr><td>Carburante stimato</td><td class="r">${Math.round(tt.fuelL)} l · ${fmtEur(tt.fuelCost)}</td></tr>
      ${tt.tollCost != null ? `<tr><td>Pedaggi stimati (classe ${esc(state.settings.vehicle.tollClass || 'B')})</td><td class="r">${Math.round(tt.tollKm)} km · ${fmtEur(tt.tollCost)}</td></tr>` : ''}
      ${Object.entries(byCat).map(([k, v]) => `<tr><td>${EXPENSE_CATS[k] || k}</td><td class="r">${fmtEur(v)}</td></tr>`).join('')}
      <tr><th>Totale speso</th><th class="r">${fmtEur(tt.spent)}</th></tr>
      ${t.budget ? `<tr><td>Budget</td><td class="r">${fmtEur(t.budget)}</td></tr>` : ''}
    </table>
    ${t.notes ? `<h2>Diario</h2><div class="note">${esc(t.notes)}</div>` : ''}
    ${t.checklist?.length ? `<h2>Check-list di partenza</h2><div class="print-check">${[...new Set(t.checklist.map(x => x.group))].map(g => `<div><b>${esc(g)}</b>${t.checklist.filter(x => x.group === g).map(x => `<div>${x.done ? '☑' : '☐'} ${esc(x.text)}</div>`).join('')}</div>`).join('')}</div>` : ''}`;
}

// ---------- avvio ----------

// ---------- navigazione verso un punto ----------
function navLinks(lat, lon) {
  const ll = `${(+lat).toFixed(6)},${(+lon).toFixed(6)}`;
  return `<span class="navlinks">→ Naviga: <a href="https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving" target="_blank" rel="noopener">Google Maps</a>` +
    `<a href="https://waze.com/ul?ll=${ll}&navigate=yes" target="_blank" rel="noopener">Waze</a>` +
    `<a href="https://maps.apple.com/?daddr=${ll}&dirflg=d" target="_blank" rel="noopener">Apple</a>` +
    `<a href="https://osmand.net/map?pin=${ll}#15/${(+lat).toFixed(5)}/${(+lon).toFixed(5)}" target="_blank" rel="noopener">OsmAnd</a></span>`;
}
// Una giornata intera su Google Maps: partenza, arrivo e fino a 8 tappe in mezzo.
function dayNavUrl(points) {
  const f = p => `${(+p[0]).toFixed(6)},${(+p[1]).toFixed(6)}`;
  if (points.length < 2) return '';
  const mid = points.slice(1, -1).slice(0, 8);
  return `https://www.google.com/maps/dir/?api=1&origin=${f(points[0])}&destination=${f(points.at(-1))}${mid.length ? `&waypoints=${mid.map(f).join('%7C')}` : ''}&travelmode=driving`;
}

// ---------- giornate di viaggio ----------
state.plan = null;
$('#btnPlan').addEventListener('click', async () => {
  const t = state.trip;
  if (t.stops.length < 2) return toast('Servono almeno due tappe', true);
  if (!t.route || t.route.signature !== routeSignature(t)) { toast('Prima calcolo il percorso…'); await computeRoute(true); }
  if (!t.route || t.route.signature !== routeSignature(t)) return toast('Percorso non disponibile', true);
  const maxKm = +$('#planKm').value || 0, maxHours = +$('#planHours').value || 0;
  if (!maxKm && !maxHours) return toast('Indica i km o le ore di guida al giorno', true);
  t.plan = { maxKm, maxHours }; markDirty();
  $('#planStatus').innerHTML = '<span class="c-cyan">…</span> divido il percorso e cerco le aree per la notte';
  $('#btnPlan').disabled = true;
  try {
    const sources = ['osm', ...(state.collection.total ? ['mine'] : [])];
    state.plan = await api('/plan', { method: 'POST', body: { geometry: t.route.geometry, legs: t.route.legs, startDate: t.startDate, tolls: t.route.tolls, distance: t.route.distance,
      stops: t.stops.map(s => ({ lat: s.lat, lon: s.lon, nights: s.nights, name: s.name })), maxKm, maxHours, sources } });
    renderPlan();
  } catch (e) { $('#planStatus').innerHTML = `<span class="err">✘</span> ${esc(e.message)}`; }
  finally { $('#btnPlan').disabled = false; }
});

function renderPlan() {
  const p = state.plan, t = state.trip;
  planLayer.clearLayers();
  if (!p) return;
  const driving = p.days.filter(d => !d.rest);
  const longest = Math.max(0, ...driving.map(d => d.km));
  $('#planStatus').innerHTML = `<span class="ok">✔</span> ${p.days.length} giorni · ${driving.length} di guida · ${p.totalKm} km · ${fmtDur(p.totalHours * 3600)} di guida · giornata più lunga ${longest} km` +
    (p.days.some(d => d.tollKm != null) ? ` · pedaggi circa ${fmtEur(p.days.reduce((a, d) => a + (d.tollKm || 0), 0) * tollRate())}` : '') +
    (p.nights.length ? `<br><span class="c-yellow">${p.nights.length} ${p.nights.length === 1 ? 'notte da scegliere' : 'notti da scegliere'}</span>` : '<br>Le notti che hai previsto bastano.') +
    (p.warnings || []).map(w => `<br><span class="c-yellow">⚠ ${esc(w)}</span>`).join('');
  $('#planDays').innerHTML = p.days.map(d => {
    const date = d.date ? fmtDate(parseDate(d.date)) : '';
    const wx = `<div class="wx" data-wx="${p.days.indexOf(d)}"></div>`;
    if (d.rest) return `<div class="day rest"><div class="day-head"><span><b>Giorno ${d.day}</b> ${date} · fermi a ${esc(d.to)}</span></div>${wx}</div>`;
    const night = d.night != null ? p.nights[d.night] : null;
    const nav = dayNavUrl(d.nav || []);
    const cands = night ? (night.candidates.length ? night.candidates.map((c, ci) => `<div class="cand">
        <span class="poi-dot c-${c.category}">${POI_TYPES[c.category]?.letter || '?'}</span>
        <span class="cand-name">${esc(poiName(c))} ${srcBadges(c)} ${acsiBadge(c.acsi)}</span>
        <button class="btn btn-small" data-night="${d.night}" data-cand="${ci}">+ Notte qui</button>
        <span class="cand-meta">${c.deltaKm === 0 ? 'al punto della giornata' : c.deltaKm < 0 ? `${-c.deltaKm} km prima` : `${c.deltaKm} km dopo`} · a ${c.offKm} km dal percorso${poiDetails(c) ? ' · ' + poiDetails(c) : ''}</span>
      </div>`).join('') : '<p class="hint">Nessuna area trovata vicino: prova con più km o aggiungi una tappa a mano.</p>') : '';
    return `<div class="day ${night ? 'needs' : ''}">
      <div class="day-head"><span><b>Giorno ${d.day}</b> ${date} · ${esc(d.from)} → ${night ? '<span class="c-yellow">notte da scegliere</span>' : esc(d.to)}</span>
        <span class="day-km">${d.km} km · ${fmtDur(d.hours * 3600)}</span></div>
      ${d.tollKm || d.tollKmAbroad ? `<div class="day-toll">◆ ${d.tollKm ? `${d.tollKm} km a pedaggio · circa ${fmtEur(d.tollKm * tollRate())}` : ''}${d.tollKmAbroad ? `${d.tollKm ? ' · ' : ''}${d.tollKmAbroad} km a pedaggio all'estero` : ''}</div>` : (d.tollKm === 0 ? '<div class="day-toll muted">senza pedaggi</div>' : '')}
      ${wx}
      ${nav ? `<div class="navlinks"><a href="${nav}" target="_blank" rel="noopener">→ Naviga la giornata con Google Maps</a></div>` : ''}
      ${cands}
    </div>`;
  }).join('');
  // punti dove finisce la giornata
  for (const n of p.nights) {
    L.marker(n.point, { icon: L.divIcon({ className: '', html: `<div class="night-marker"><span>${n.day}</span></div>`, iconSize: [22, 22], iconAnchor: [11, 11] }), title: `Fine del giorno ${n.day}` })
      .bindPopup(`<b>Fine del giorno ${n.day}</b><br>${n.km} km · ${fmtDur(n.hours * 3600)} dalla partenza della giornata`).addTo(planLayer);
    for (const c of n.candidates) {
      L.marker([c.lat, c.lon], { icon: L.divIcon({ className: '', html: `<span class="poi-dot poi-marker c-${c.category}">${POI_TYPES[c.category]?.letter}</span>`, iconSize: [20, 20], iconAnchor: [10, 10] }) })
        .bindPopup(`<b>${esc(poiName(c))}</b><br>notte del giorno ${n.day}${poiDetails(c) ? '<br>' + poiDetails(c) : ''}<br>${navLinks(c.lat, c.lon)}`).addTo(planLayer);
    }
  }
  loadPlanWeather();
}
// Meteo di ogni giornata, nel posto dove si dorme (o dove si resta fermi).
async function loadPlanWeather() {
  const p = state.plan, t = state.trip; if (!p) return;
  const pts = p.days.map(d => {
    const at = d.rest || !d.nav?.length ? [t.stops[d.stop]?.lat, t.stops[d.stop]?.lon] : d.nav.at(-1);
    return { lat: at[0], lon: at[1], date: d.date };
  });
  if (!pts.some(x => x.date)) {
    const el = $('#planDays [data-wx="0"]'); if (el) el.innerHTML = '<span class="muted">Imposta la data di partenza per vedere il meteo di ogni giornata.</span>';
    return;
  }
  let r;
  try { r = await api('/weather', { method: 'POST', body: { points: pts } }); }
  catch (e) { const el = $('#planDays [data-wx="0"]'); if (el) el.innerHTML = `<span class="c-yellow">⚠ meteo non disponibile: ${esc(e.message)}</span>`; return; }
  if (state.plan !== p) return;     // nel frattempo è cambiato il piano
  let shownLater = false, alerts = 0;
  r.days.forEach((w, i) => {
    const el = $(`#planDays [data-wx="${i}"]`); if (!el) return;
    if (w.missing === 'later') {
      if (!shownLater) el.innerHTML = `<span class="muted">meteo dal ${esc(fmtDate(parseDate(w.from)))} (le previsioni arrivano a 16 giorni)</span>`;
      shownLater = true; return;
    }
    if (w.missing === 'error') { el.innerHTML = '<span class="muted">meteo non disponibile</span>'; return; }
    if (w.missing) return;
    alerts += w.warnings.length ? 1 : 0;
    el.innerHTML = `<span class="wx-icon" title="${esc(w.text)}">${w.icon}</span> <span>${esc(w.text)}</span>` +
      ` · <span class="c-magenta">${w.tmax}°</span>/<span class="c-cyan">${w.tmin}°</span>` +
      (w.rain > 0 || w.rainProb >= 30 ? ` · <span title="probabilità di precipitazioni">pioggia ${w.rainProb ?? '—'}%</span>${w.rain > 0 ? ` ${String(w.rain).replace('.', ',')} mm` : ''}` : '') +
      ` · vento ${w.wind} km/h${w.gusts >= 40 ? ` (raffiche ${w.gusts})` : ''}` +
      w.warnings.map(x => `<div class="wx-warn">⚠ ${esc(x)}</div>`).join('');
  });
  if (alerts) $('#planStatus').insertAdjacentHTML('beforeend', `<br><span class="c-yellow">⚠ meteo: ${alerts} ${alerts === 1 ? 'giornata' : 'giornate'} da guardare con attenzione</span>`);
  if (r.days.some(w => !w.missing)) $('#planDays').insertAdjacentHTML('beforeend', '<p class="hint">Meteo: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0), nel posto dove passi la notte.</p>');
}
$('#planDays').addEventListener('click', e => {
  const b = e.target.closest('[data-night]'); if (!b) return;
  const n = state.plan.nights[+b.dataset.night], c = n.candidates[+b.dataset.cand];
  addStop({ name: poiName(c), lat: c.lat, lon: c.lon, nights: 1, kind: c.category === 'campeggio' ? 'campeggio' : 'sosta',
    notes: poiDetails(c).replace(/<[^>]+>/g, ''), acsi: c.acsi || null,
    poi: { osmType: c.osmType || '', osmId: c.osmId || 0, category: c.category, sources: c.sources } }, n.insertAt);
  $('#planStatus').innerHTML = '<span class="c-cyan">…</span> notte aggiunta: ricalcolo il percorso, poi ripianifica per le giornate successive.';
  $('#planDays').innerHTML = ''; planLayer.clearLayers();
  // quando il nuovo percorso è pronto, si ripianifica da solo
  const sig = routeSignature(state.trip);
  const wait = setInterval(() => {
    if (state.trip?.route?.signature === sig) { clearInterval(wait); $('#btnPlan').click(); }
  }, 700);
  setTimeout(() => clearInterval(wait), 60000);
});

// ---------- carburante ----------
state.fuel = null; state.fuelSort = 'route';
function renderFuelScope() {
  const t = state.trip; if (!t) return;
  const sel = $('#fuelScope'); const prev = sel.value;
  const hasRoute = t.route?.signature === routeSignature(t);
  sel.innerHTML = (hasRoute ? '<option value="route">Lungo tutto il percorso</option>' : '') +
    t.stops.map((s, i) => `<option value="${i}">Vicino a ${i + 1}. ${esc(s.name)}</option>`).join('') + '<option value="view">Centro della mappa</option>';
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  const ft = state.settings?.vehicle?.fuelType;
  if (!sel.dataset.init) { $('#fuelKind').value = ft === 'gpl' ? 'gpl' : ft === 'benzina' ? 'benzina' : 'gasolio'; sel.dataset.init = '1'; }
}
const fmtL = n => n == null ? '—' : n.toLocaleString('it-IT', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
$('#btnFuel').addEventListener('click', async () => {
  const t = state.trip, scope = $('#fuelScope').value;
  const body = { fuel: $('#fuelKind').value, radius: +$('#fuelRadius').value };
  if (scope === 'route') body.line = t.route.geometry;
  else if (scope === 'view') { const c = map.getCenter(); body.center = [c.lat, c.lng]; body.radius = Math.max(body.radius, 10000); }
  else { const s = t.stops[+scope]; body.center = [s.lat, s.lon]; body.radius = Math.max(body.radius, 5000); }
  $('#fuelStatus').innerHTML = '<span class="c-cyan">…</span> leggo i prezzi del Ministero (la prima volta del giorno ci vuole qualche secondo)';
  $('#btnFuel').disabled = true;
  try { state.fuel = await api('/fuel', { method: 'POST', body }); renderFuel(true); }
  catch (e) { $('#fuelStatus').innerHTML = `<span class="err">✘</span> ${esc(e.message)}`; }
  finally { $('#btnFuel').disabled = false; }
});
$('#btnFuelSort').addEventListener('click', () => {
  state.fuelSort = state.fuelSort === 'route' ? 'price' : 'route';
  $('#btnFuelSort').textContent = state.fuelSort === 'route' ? 'Ordina per prezzo' : 'Ordina lungo il percorso';
  renderFuel(false);
});
$('#btnFuelClear').addEventListener('click', () => { state.fuel = null; fuelLayer.clearLayers(); $('#fuelList').innerHTML = ''; $('#fuelStatus').textContent = ''; });
function renderFuel(fit) {
  const f = state.fuel; fuelLayer.clearLayers();
  if (!f) return;
  const label = { gasolio: 'gasolio', gpl: 'GPL', benzina: 'benzina', metano: 'metano' }[f.fuel];
  const unit = f.fuel === 'metano' ? '€/kg' : '€/l';
  const est = state.settings?.fuelPrice;
  $('#fuelStatus').innerHTML = f.stats
    ? `<span class="ok">✔</span> ${f.total} distributori di ${label} · minimo <span class="c-magenta">${fmtL(f.stats.min)}</span> · mediana <span class="c-magenta">${fmtL(f.stats.median)}</span> · massimo ${fmtL(f.stats.max)} ${unit}` +
      (f.total > f.stations.length ? `<br><span class="muted">mostro i ${f.stations.length} più convenienti e il migliore ogni 50 km (◆)</span>` : '') +
      `<br><span class="muted">prezzi MIMIT${f.pricesDate ? ' del ' + esc(f.pricesDate.split('-').reverse().join('/')) : ''}</span>` +
      (f.fuel === (state.settings?.vehicle?.fuelType === 'diesel' ? 'gasolio' : state.settings?.vehicle?.fuelType) && est ? ` · nella stima uso ${fmtL(est)} ${unit} <button class="btn btn-small" id="btnFuelUse">Usa la mediana</button>` : '') +
      (f.warning ? `<br><span class="c-yellow">⚠ ${esc(f.warning)}</span>` : '')
    : `Nessun distributore con ${label} trovato: prova ad allargare la distanza.` + (f.warning ? `<br><span class="c-yellow">⚠ ${esc(f.warning)}</span>` : '');
  const list = state.fuelSort === 'price' ? [...f.stations].sort((a, b) => a.price - b.price) : f.stations;
  $('#fuelList').innerHTML = list.map(s => `<div class="fuel ${s.bestOfBand ? 'best' : ''}" data-id="${esc(s.id)}">
      <span class="fuel-price">${fmtL(s.price)}</span>
      <span class="fuel-name">${esc(s.brand || s.name)}${s.type === 'Autostradale' ? ' <span class="muted">· autostrada</span>' : ''}</span>
      <button class="btn-icon" data-addfuel="${esc(s.id)}" title="Aggiungi come tappa">＋</button>
      <span class="fuel-meta">${f.stations.some(x => x.routeKm) ? `km ${s.routeKm} · ` : ''}a ${String(s.offKm).replace('.', ',')} km · ${s.self != null ? 'self' : 'servito'}${s.self != null && s.servito != null ? ` (servito ${fmtL(s.servito)})` : ''} · ${esc(s.address)}${s.priceAt ? ` · prezzo del ${esc(s.priceAt.split(' ')[0])}` : ''}<br>${navLinks(s.lat, s.lon)}</span>
    </div>`).join('');
  for (const s of f.stations) {
    L.marker([s.lat, s.lon], { icon: L.divIcon({ className: '', html: `<span class="fuel-marker ${s.bestOfBand ? 'best' : ''}">${fmtL(s.price)}</span>`, iconSize: null, iconAnchor: [20, 8] }), title: s.brand || s.name })
      .bindPopup(`<b>${esc(s.brand || s.name)}</b> · ${fmtL(s.price)} ${unit}<br>${esc(s.address)}<br>${navLinks(s.lat, s.lon)}`).addTo(fuelLayer);
  }
  if (fit && f.stations.length) map.fitBounds(f.stations.map(s => [s.lat, s.lon]), { padding: [30, 30] });
}
$('#fuelStatus').addEventListener('click', async e => {
  if (e.target.id !== 'btnFuelUse') return;
  try {
    await api('/settings', { method: 'PUT', body: { fuelPrice: state.fuel.stats.median } });
    await loadSettings(); renderDiary(); renderFuel(false); toast(`Stima carburante: ${fmtL(state.fuel.stats.median)} €/l`);
  } catch (x) { toast(x.message, true); }
});
$('#fuelList').addEventListener('click', e => {
  const a = e.target.closest('[data-addfuel]');
  const s = state.fuel.stations.find(x => x.id === (a || e.target.closest('.fuel'))?.dataset[a ? 'addfuel' : 'id']);
  if (!s) return;
  if (a) return addStop({ name: `${s.brand || 'Distributore'} ${fmtL(s.price)} €`, lat: s.lat, lon: s.lon, nights: 0, kind: 'tappa', notes: s.address }, bestInsertIndex(s.lat, s.lon));
  if (e.target.closest('a')) return;
  map.setView([s.lat, s.lon], Math.max(map.getZoom(), 14));
});

// ---------- condivisione in sola lettura ----------
const shareUrl = sh => new URL(`v/${sh.token}`, location.href.split('#')[0].replace(/[^/]*$/, '')).href;
function renderShare() {
  const t = state.trip; if (!t) return;
  const sh = t.share;
  $('#shareBox').innerHTML = sh?.token ? `
      <div class="share-link"><input id="shareUrl" readonly value="${esc(shareUrl(sh))}"><button class="btn btn-primary" id="btnShareCopy">Copia</button></div>
      <label class="share-opt"><input type="checkbox" id="shareNotes" ${sh.notes !== false ? 'checked' : ''}> Mostra le note delle tappe</label>
      <div class="row-actions">
        <a class="btn" href="${esc(shareUrl(sh))}" target="_blank" rel="noopener">Apri come la vedono gli altri</a>
        <button class="btn" id="btnShareRenew">Cambia link</button>
        <button class="btn btn-danger" id="btnShareStop">Smetti di condividere</button>
      </div>
      <p class="hint">Le modifiche al viaggio si vedono subito anche dal link. "Cambia link" disattiva quello vecchio.</p>`
    : `<button class="btn btn-primary" id="btnShareMake">Crea il link di condivisione</button>`;
}
async function shareCall(method, body) {
  try {
    if (state.dirty) await save();
    const r = await api(`/trips/${state.trip.id}/share`, { method, body });
    state.trip.share = r.share; renderShare(); return r.share;
  } catch (e) { toast(e.message, true); }
}
$('#shareBox').addEventListener('click', async e => {
  const id = e.target.id;
  if (id === 'btnShareMake') { if (await shareCall('POST', {})) toast('Link creato: copialo e mandalo a chi viaggia con te'); }
  if (id === 'btnShareRenew') { if (confirm('Il link attuale smetterà di funzionare. Crearne uno nuovo?') && await shareCall('POST', { renew: true, notes: state.trip.share?.notes !== false })) toast('Nuovo link creato'); }
  if (id === 'btnShareStop') { if (confirm('Il link smetterà di funzionare per tutti. Continuare?')) { await shareCall('DELETE'); toast('Condivisione disattivata'); } }
  if (id === 'btnShareCopy') {
    const inp = $('#shareUrl');
    try { await navigator.clipboard.writeText(inp.value); } catch { inp.select(); document.execCommand('copy'); }
    toast('Link copiato');
  }
});
$('#shareBox').addEventListener('change', e => { if (e.target.id === 'shareNotes') shareCall('POST', { notes: e.target.checked }); });

// ---------- check-list di partenza ----------
const checkFromModel = () => (state.settings?.checklist || []).map(x => ({ id: uid(), group: x.group, text: x.text, done: false }));
function renderChecklist() {
  const t = state.trip; if (!t || $('#pane-check').hidden) return;
  if (!Array.isArray(t.checklist) || !t.checklist.length) {
    if (!t.checklistCreated) { t.checklist = checkFromModel(); t.checklistCreated = true; if (t.checklist.length) markDirty(); }
  }
  const list = t.checklist || [];
  const groups = [...new Set(list.map(x => x.group))];
  const done = list.filter(x => x.done).length;
  $('#checkStatus').innerHTML = list.length
    ? `<span class="${done === list.length ? 'ok' : 'c-yellow'}">${done === list.length ? '✔' : '●'}</span> ${done} di ${list.length} fatte` +
      `<span class="check-bar"><span style="width:${Math.round(done / list.length * 100)}%"></span></span>`
    : 'La check-list è vuota: aggiungi le voci qui sotto o ricaricale dal modello.';
  $('#checkList').innerHTML = groups.map(g => {
    const items = list.filter(x => x.group === g), d = items.filter(x => x.done).length;
    return `<div class="check-group">
      <div class="check-head"><b>${esc(g)}</b> <span class="muted">${d}/${items.length}</span>
        ${d ? `<button class="btn-link" data-cgreset="${esc(g)}">azzera</button>` : ''}</div>
      ${items.map(x => `<label class="check-item ${x.done ? 'done' : ''}">
        <input type="checkbox" data-cid="${esc(x.id)}" ${x.done ? 'checked' : ''}><span>${esc(x.text)}</span>
        <button class="btn-icon" type="button" data-cdel="${esc(x.id)}" title="Togli questa voce">✕</button></label>`).join('')}
    </div>`;
  }).join('');
  $('#checkGroups').innerHTML = groups.map(g => `<option value="${esc(g)}">`).join('');
  $('#checkModelInfo').textContent = state.settings?.checklistCustom
    ? 'Stai usando il tuo modello: vale per i viaggi nuovi e per "Ricarica dal modello".'
    : 'Stai usando il modello predefinito dell\'app. "Salva come mio modello" lo sostituisce con questa lista.';
}
$('#checkList').addEventListener('change', e => {
  const id = e.target.dataset.cid; if (!id) return;
  const x = state.trip.checklist.find(i => i.id === id); if (!x) return;
  x.done = e.target.checked; markDirty(); renderChecklist();
});
$('#checkList').addEventListener('click', e => {
  const del = e.target.closest('[data-cdel]'), rg = e.target.closest('[data-cgreset]');
  if (del) { e.preventDefault(); state.trip.checklist = state.trip.checklist.filter(i => i.id !== del.dataset.cdel); markDirty(); renderChecklist(); }
  if (rg) { e.preventDefault(); state.trip.checklist.forEach(i => { if (i.group === rg.dataset.cgreset) i.done = false; }); markDirty(); renderChecklist(); }
});
$('#checkAdd').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#checkText').value.trim(); if (!text) return;
  const group = $('#checkGroup').value.trim() || 'Altro';
  const list = (state.trip.checklist ||= []);
  // la nuova voce va in fondo al suo gruppo
  let at = -1; list.forEach((x, i) => { if (x.group === group) at = i; });
  const item = { id: uid(), group, text, done: false };
  at < 0 ? list.push(item) : list.splice(at + 1, 0, item);
  $('#checkText').value = ''; $('#checkText').focus(); markDirty(); renderChecklist();
});
$('#btnCheckReset').addEventListener('click', () => { (state.trip.checklist || []).forEach(i => (i.done = false)); markDirty(); renderChecklist(); });
$('#btnCheckReload').addEventListener('click', () => {
  if ((state.trip.checklist || []).some(i => i.done) && !confirm('Le spunte di questo viaggio si perdono. Ricaricare la check-list dal modello?')) return;
  state.trip.checklist = checkFromModel(); markDirty(); renderChecklist(); toast('Check-list ricaricata dal modello');
});
$('#btnCheckSave').addEventListener('click', async () => {
  const list = (state.trip.checklist || []).map(x => ({ group: x.group, text: x.text }));
  if (!list.length) return toast('La check-list è vuota', true);
  try { await api('/settings', { method: 'PUT', body: { checklist: list } }); await loadSettings(); renderChecklist(); toast('Salvata come tuo modello per i prossimi viaggi'); }
  catch (x) { toast(x.message, true); }
});

(async function boot() {
  try { await loadSettings(); } catch (e) { toast('Server non raggiungibile: ' + e.message, true); }
  loadCollection();
  window.Account?.init();
  const id = location.hash.slice(1);
  if (id === 'account') return; // la apre Account.init dopo aver letto l'utente
  if (id) openTrip(id); else showHome();
})();
