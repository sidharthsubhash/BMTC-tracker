import './styles.css';
import { BusMapEngine } from './mapEngine.js';
import { decodePolyline } from './polyline.js';

const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '');
const apiUrl = (p) => `${API_BASE}${p}`;

const BENGALURU_HUBS = [
  { name: 'Majestic (KBS)', lat: 12.9776, lon: 77.5713 },
  { name: 'Silk Board', lat: 12.9177, lon: 77.6238 },
  { name: 'KR Puram', lat: 13.0012, lon: 77.6959 },
  { name: 'Hebbal', lat: 13.0358, lon: 77.597 },
  { name: 'Banashankari', lat: 12.9255, lon: 77.5468 },
  { name: 'Electronic City', lat: 12.8452, lon: 77.6602 },
  { name: 'KIA Airport', lat: 13.1986, lon: 77.7066 },
  { name: 'Whitefield', lat: 12.9698, lon: 77.75 },
];

const QUICK_ROUTES = ['500-D', 'KIA-8', 'V-500CA', '335-E', '401-K', '201'];

const CLASS_LABELS = {
  ALL: 'All',
  VAJRA: 'AC Vajra',
  VAYU_VAJRA: 'Airport KIA',
  EXPRESS: 'Express',
  ORDINARY: 'Ordinary',
};

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatEta(sec) {
  if (sec === null || sec === undefined || sec < 0) return 'Live';
  if (sec <= 45) return 'Due now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const hrs = Math.floor(min / 60);
  const rem = min % 60;
  return `${hrs}h ${rem}m`;
}

function formatDist(meters) {
  if (!Number.isFinite(meters)) return '';
  if (meters < 1000) return `${meters}m`;
  return `${(meters / 1000).toFixed(1)}km`;
}

function shortenPlatformLabel(rmsStopName = '', fallback = '') {
  const m = rmsStopName.match(/\(([^)]+)\)/);
  if (m) return m[1];
  return fallback;
}

function loadWatchlist() {
  try {
    const raw = localStorage.getItem('nammapulse_watchlist');
    const routes = raw ? JSON.parse(raw) : [];
    return Array.isArray(routes) ? routes.filter(r => r?.routeId) : [];
  } catch {
    return [];
  }
}

function saveWatchlist(list) {
  try {
    localStorage.setItem('nammapulse_watchlist', JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

const state = {
  theme: localStorage.getItem('nammapulse_theme') || 'light',
  stats: {
    totalBuses: 0,
    activeRoutes: 0,
    totalRoutes: 0,
    totalStops: 0,
    initialSweepDone: false,
    countsByClass: {},
  },
  filterClass: 'ALL',
  watchlist: loadWatchlist(), // [{ routeId, routeName, serviceClass }]
  watchlistOnly: false,
  sheetSnap: 'peek', // 'peek' | 'half' | 'full'
  mode: 'overview', // 'overview' | 'bus' | 'route' | 'stop'
  followBus: false,
  selectedBus: null,
  selectedRoute: null, // { route, buses }
  selectedStop: null, // { stop, arrivals, servingRoutes }
  nearbyPlatforms: [],
  searchQuery: '',
  searchResults: { routes: [], stops: [] },
  searchOpen: false,
  loadingDetail: false,
};

document.documentElement.setAttribute('data-theme', state.theme);

const root = document.getElementById('app');
root.innerHTML = `
  <div id="map" class="map-canvas"></div>

  <header class="top-hud">
    <div class="brand-row">
      <img src="/bus-icon.svg" alt="" width="38" height="38">
      <div><h1>NammaPulse</h1><span class="network-name">Bengaluru · BMTC</span></div>
      <span id="live-pill" class="live-pill" data-status="waiting">Connecting</span>
    </div>
    <div class="search-row">
      <div class="search-box">
        <span class="search-glass" aria-hidden="true"></span>
        <input
          id="search-input"
          class="search-input"
          type="search"
          autocomplete="off"
          aria-label="Search routes and bus stops" placeholder="Search a route or bus stop"
        />
        <button id="clear-search" class="clear-btn" style="display:none" aria-label="Clear search">✕</button>

      </div>
      <button id="theme-btn" class="icon-btn" aria-label="Toggle theme" title="Day / Night Map">
        ${state.theme === 'light' ? '🌙' : '☀️'}
      </button>
    </div>

    <div id="chip-strip" class="chip-strip"></div>
    <div id="search-dropdown" class="search-dropdown" style="display:none"></div>
  </header>

  <div id="fab-stack" class="fab-stack">
    <button id="nearest-stop-btn" class="fab-btn primary" title="Nearest Stop Radar" aria-label="Nearest Stop Radar">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/>
      </svg>
    </button>
    <button id="locate-btn" class="fab-btn" title="My Location" aria-label="My Location">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="3 11 22 2 13 21 11 13 3 11"/>
      </svg>
    </button>
  </div>

  <section id="bottom-sheet" class="bottom-sheet">
    <button type="button" aria-label="Resize details panel" id="sheet-handle-area" class="sheet-handle-area">
      <span class="sheet-handle"></span>
    </button>
    <div id="sheet-content" class="sheet-content"></div>
  </section>
`;

const els = {
  map: document.getElementById('map'),
  searchInput: document.getElementById('search-input'),
  clearSearch: document.getElementById('clear-search'),
  livePill: document.getElementById('live-pill'),
  themeBtn: document.getElementById('theme-btn'),
  chipStrip: document.getElementById('chip-strip'),
  searchDropdown: document.getElementById('search-dropdown'),
  fabStack: document.getElementById('fab-stack'),
  nearestStopBtn: document.getElementById('nearest-stop-btn'),
  locateBtn: document.getElementById('locate-btn'),
  bottomSheet: document.getElementById('bottom-sheet'),
  sheetHandleArea: document.getElementById('sheet-handle-area'),
  sheetContent: document.getElementById('sheet-content'),
};

let nearbyFetchTimer = null;
let stopRefreshTimer = null;
let detailVersion = 0;

const mapEngine = new BusMapEngine(els.map, {
  theme: state.theme,
  onBusSelect: (bus) => {
    selectBus(bus);
  },
  onStopSelect: (stop) => {
    openStopRadar(stop.stopId, stop);
  },
  onMapTap: () => {
    if (state.searchOpen) {
      state.searchOpen = false;
      renderSearchDropdown();
      els.searchInput.blur();
    }
  },
  onViewportChange: (info) => {
    if (info.zoom >= 13.3) {
      clearTimeout(nearbyFetchTimer);
      nearbyFetchTimer = setTimeout(() => {
        fetchNearbyStopsForMap(info.center.lat, info.center.lon);
      }, 250);
    } else {
      mapEngine.setNearbyStops([]);
    }
  },
});

async function fetchNearbyStopsForMap(lat, lon) {
  try {
    const res = await fetch(apiUrl(`/api/stops/nearby?lat=${lat}&lon=${lon}&radius=1300&limit=50`));
    if (!res.ok) return;
    const data = await res.json();
    mapEngine.setNearbyStops(data.stops || []);
  } catch {
    // ignore
  }
}

function setSheetSnap(snap) {
  state.sheetSnap = snap;
  els.bottomSheet.style.height = '';
  els.bottomSheet.classList.remove('snap-half', 'snap-full');
  els.fabStack.classList.remove('sheet-half', 'sheet-full');
  if (snap === 'half') {
    els.bottomSheet.classList.add('snap-half');
    els.fabStack.classList.add('sheet-half');
  } else if (snap === 'full') {
    els.bottomSheet.classList.add('snap-full');
    els.fabStack.classList.add('sheet-full');
  }
}

function syncMapFilters() {
  const watchedIds = state.watchlistOnly
    ? state.watchlist.map((w) => w.routeId)
    : [];
  mapEngine.setFilters({
    filterClass: state.filterClass,
    watchedRouteIds: watchedIds,
    selectedBusId: state.selectedBus?.id || null,
    selectedRouteId: state.selectedRoute?.route?.routeId || state.selectedBus?.routeId || null,
  });
}

function renderChips() {
  const classChips = [
    { key: 'ALL', label: 'All Buses', dot: null },
    { key: 'VAJRA', label: 'AC Vajra', dot: '#6366f1' },
    { key: 'VAYU_VAJRA', label: 'Airport KIA', dot: '#0ea5e9' },
    { key: 'EXPRESS', label: 'Express', dot: '#10b981' },
    { key: 'ELECTRIC', label: 'Electric', dot: '#14b8a6' },
    { key: 'ORDINARY', label: 'Ordinary', dot: '#f59e0b' },
  ];

  const watchToggle = state.watchlist.length
    ? `<button class="chip chip-watch ${state.watchlistOnly ? 'active' : ''}" data-action="toggle-watchlist-only">
         ★ Watchlist (${state.watchlist.length})
       </button>`
    : '';

  const pinnedChips = state.watchlist
    .map(
      (w) =>
        `<button class="chip chip-watch" data-watch-route="${escapeHtml(w.routeId)}" title="Focus route ${escapeHtml(
          w.routeName
        )}">
          ★ ${escapeHtml(w.routeName)}
        </button>`
    )
    .join('');

  els.chipStrip.innerHTML =
    watchToggle +
    pinnedChips +
    classChips
      .map(
        (c) =>
          `<button class="chip ${state.filterClass === c.key ? 'active' : ''}" aria-pressed="${state.filterClass === c.key}" data-filter-class="${c.key}">
            ${c.dot ? `<span class="swatch" style="background:${c.dot}"></span>` : ''}
            ${c.label}
          </button>`
      )
      .join('');
}

function renderSearchDropdown() {
  if (!state.searchOpen) {
    els.searchDropdown.style.display = 'none';
    return;
  }

  const { routes, stops } = state.searchResults;
  let html = '';

  if (routes.length) {
    html += `<div class="search-section-title">Routes</div>`;
    html += routes
      .map(
        (r) => `
      <button class="search-item" data-pick-route="${escapeHtml(r.routeId)}">
        <div class="search-item-main">
          <span class="route-badge cls-${escapeHtml(r.serviceClass)}">${escapeHtml(r.routeName)}</span>
          <div class="search-item-text">
            <div class="search-item-title">${escapeHtml(r.firstStop)} → ${escapeHtml(r.lastStop)}</div>
            <div class="search-item-sub">${escapeHtml(CLASS_LABELS[r.serviceClass] || 'BMTC')} · ${
          r.liveCount > 0 ? `${r.liveCount} live now` : 'Check schedule'
        }</div>
          </div>
        </div>
        <span style="color:var(--accent);font-size:12px;font-weight:700">${r.liveCount > 0 ? '● LIVE' : '→'}</span>
      </button>`
      )
      .join('');
  }

  if (stops.length) {
    html += `<div class="search-section-title">Bus Stops</div>`;
    html += stops
      .map(
        (s) => `
      <button class="search-item" data-pick-stop="${escapeHtml(s.stopId)}">
        <div class="search-item-main">
          <span class="route-badge" style="background:#334155;min-width:36px">STOP</span>
          <div class="search-item-text">
            <div class="search-item-title">${escapeHtml(s.name)}</div>
            ${s.knName ? `<div class="search-item-sub">${escapeHtml(s.knName)}</div>` : ''}
          </div>
        </div>
        <span style="color:var(--text-muted);font-size:12px">Arrivals →</span>
      </button>`
      )
      .join('');
  }

  els.searchDropdown.innerHTML = html || '<p class="search-message">No matching routes or stops.</p>';
  els.searchDropdown.style.display = 'block';
}

function isRouteWatched(routeId) {
  return state.watchlist.some((w) => w.routeId === routeId);
}

function toggleWatchRoute(route) {
  if (!route?.routeId) return;
  const idx = state.watchlist.findIndex((w) => w.routeId === route.routeId);
  if (idx >= 0) {
    state.watchlist.splice(idx, 1);
    if (state.watchlist.length === 0) state.watchlistOnly = false;
  } else {
    state.watchlist.unshift({
      routeId: route.routeId,
      routeName: route.routeName,
      serviceClass: route.serviceClass || 'ORDINARY',
    });
    if (state.watchlist.length > 8) state.watchlist.pop();
    fetch(apiUrl('/api/watch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeIds: state.watchlist.map((w) => w.routeId) }),
    }).catch(() => {});
  }
  saveWatchlist(state.watchlist);
  renderChips();
  syncMapFilters();
  renderSheet();
}

function renderOverviewCountersInPlace() {
  const c = state.stats.countsByClass || {};
  const setText = (sel, val) => {
    const el = els.sheetContent.querySelector(sel);
    if (el) el.textContent = val;
  };
  setText('[data-stat="total-buses"]', (state.stats.totalBuses || 0).toLocaleString());
  setText('[data-stat="active-routes"]', (state.stats.activeRoutes || 0).toLocaleString());
  setText('[data-stat="sweep-note"]', state.stats.initialSweepDone ? '' : ' · discovering fleet...');
  setText('[data-stat="cls-ordinary"]', (c.ORDINARY || 0).toLocaleString());
  setText('[data-stat="cls-vajra"]', (c.VAJRA || 0).toLocaleString());
  setText('[data-stat="cls-vayu"]', (c.VAYU_VAJRA || 0).toLocaleString());
  setText('[data-stat="cls-exp"]', ((c.EXPRESS || 0) + (c.ELECTRIC || 0)).toLocaleString());
}

function renderSheet() {
  const c = state.stats.countsByClass || {};
  if (state.mode !== 'overview' && (state.detailError || (!state.selectedRoute && !state.selectedBus && !state.selectedStop))) {
    els.sheetContent.innerHTML = `<div class="sheet-header-row"><div class="sheet-title">${state.detailError ? 'Live details unavailable' : 'Loading details…'}</div><button class="btn" data-action="close-detail">Close</button></div>`;
    return;
  }

  if (state.mode === 'stop' && state.selectedStop) {
    const { stop, arrivals, servingRoutes } = state.selectedStop;
    const platforms = state.nearbyPlatforms || [];

    els.sheetContent.innerHTML = `
      <div class="sheet-header-row">
        <div style="min-width:0">
          <div class="sheet-title">${escapeHtml(stop.name)}</div>
          <div class="sheet-sub">${stop.knName ? `${escapeHtml(stop.knName)} · ` : ''}${
      arrivals.length
    } live approaching buses</div>
        </div>
        <button class="btn" data-action="close-detail">✕ Close</button>
      </div>

      <div class="radar-banner">
        <span>📡 Stop Radar Active</span>
        <span style="margin-left:auto;font-size:11px;opacity:0.85">Auto-refreshing 6s</span>
      </div>

      ${
        platforms.length > 1
          ? `<div class="search-section-title" style="padding-left:0;margin-bottom:4px">Switch Platform / Direction</div>
             <div class="hub-grid" style="margin-bottom:10px">
               ${platforms
                 .map(
                   (p) =>
                     `<button class="hub-pill ${p.stopId === stop.stopId ? 'active' : ''}" data-pick-stop="${escapeHtml(
                       p.stopId
                     )}">${escapeHtml(shortenPlatformLabel(p.rmsStopName, p.name))} (${p.distance}m)</button>`
                 )
                 .join('')}
             </div>`
          : ''
      }

      ${
        state.loadingDetail && !arrivals.length
          ? `<div class="sheet-sub" style="padding:16px 0">Scanning live buses approaching this stop...</div>`
          : arrivals.length
          ? `<div class="card-list">
              ${arrivals
                .map(
                  (a) => `
                <button class="arrival-card ${state.selectedBus?.id === a.id ? 'selected' : ''}" data-focus-arrival="${escapeHtml(
                    a.id
                  )}" data-arrival-route="${escapeHtml(a.routeId)}">
                  <div class="search-item-main">
                    <span class="route-badge cls-${escapeHtml(a.serviceClass)}">${escapeHtml(a.routeName)}</span>
                    <div class="search-item-text">
                      <div class="search-item-title">Towards ${escapeHtml(a.destination || 'Destination')}</div>
                      <div class="search-item-sub">
                        <span class="plate-tag">${escapeHtml(a.vNo)}</span>
                        ${a.isHalted ? ' · Halted' : ' · Moving'}
                        ${a.estimated ? ' · Est' : ''}
                      </div>
                    </div>
                  </div>
                  <div class="eta-box">
                    <div class="eta-min ${a.etaSec <= 45 ? 'due' : ''}">${formatEta(a.etaSec)}</div>
                    <div class="eta-dist">${formatDist(a.distanceMeters)}</div>
                  </div>
                </button>`
                )
                .join('')}
            </div>`
          : `<div class="sheet-sub" style="padding:10px 0">No live buses tracked nearby right now. Serving routes below:</div>`
      }

      ${
        servingRoutes?.length
          ? `<div class="search-section-title" style="padding-left:0;margin-top:12px">Routes at this stop</div>
             <div class="hub-grid">
               ${servingRoutes
                 .map(
                   (r) => `<button class="hub-pill" data-pick-route="${escapeHtml(r.routeId)}">${escapeHtml(
                     r.routeName
                   )} ${r.liveCount > 0 ? `(${r.liveCount})` : ''}</button>`
                 )
                 .join('')}
             </div>`
          : ''
      }
    `;
    return;
  }

  if ((state.mode === 'bus' || state.mode === 'route') && (state.selectedBus || state.selectedRoute)) {
    const bus = state.selectedBus;
    const route = state.selectedRoute?.route;
    const routeBuses = state.selectedRoute?.buses || [];
    const routeId = route?.routeId || bus?.routeId;
    const routeName = route?.routeName || bus?.routeName || 'BMTC';
    const serviceClass = route?.serviceClass || bus?.serviceClass || 'ORDINARY';
    const firstStop = route?.firstStop || bus?.firstStop || '';
    const lastStop = route?.lastStop || bus?.lastStop || '';
    const watched = isRouteWatched(routeId);

    els.sheetContent.innerHTML = `
      <div class="sheet-header-row">
        <div style="display:flex;align-items:center;gap:10px;min-width:0">
          <span class="route-badge cls-${escapeHtml(serviceClass)}" style="font-size:15px;padding:6px 11px">${escapeHtml(
      routeName
    )}</span>
          <div style="min-width:0">
            <div class="sheet-title" style="font-size:15px">${escapeHtml(firstStop)} → ${escapeHtml(lastStop)}</div>
            <div class="sheet-sub">
              ${bus ? `<span class="plate-tag">${escapeHtml(bus.vNo)}</span> · ` : ''}
              <span data-bus-status>${
                bus ? (bus.isHalted ? 'Halted at stop/traffic' : 'Moving live') : `${routeBuses.length} live buses on route`
              }</span>
            </div>
          </div>
        </div>
        <button class="btn" data-action="close-detail">✕</button>
      </div>

      ${
        bus?.nextStopName
          ? `<div class="radar-banner" style="margin-bottom:8px">
               <span>Next stop: <strong data-bus-next>${escapeHtml(bus.nextStopName)}</strong></span>
               <span style="margin-left:auto" data-bus-eta>${formatEta(bus.eta)}</span>
             </div>`
          : ''
      }

      <div class="action-row">
        <button class="btn btn-watch ${watched ? 'active' : ''}" data-action="toggle-watch-current">
          ${watched ? '★ Pinned' : '☆ Pin Route'}
        </button>
        ${
          bus
            ? `<button class="btn ${state.followBus ? 'btn-primary' : ''}" data-action="toggle-follow-bus">
                 ${state.followBus ? '🎯 Following' : '🎯 Follow'}
               </button>`
            : ''
        }
        ${
          route?.reverseRouteId
            ? `<button class="btn" data-pick-route="${escapeHtml(route.reverseRouteId)}">⇄ Reverse</button>`
            : ''
        }
        <button class="btn" data-action="toggle-expand">${state.sheetSnap === 'full' ? 'Collapse' : 'All Stops'}</button>
      </div>

      ${
        routeBuses.length > 0
          ? `<div class="search-section-title" style="padding-left:0">Live Buses on ${escapeHtml(routeName)} (${
              routeBuses.length
            })</div>
             <div class="card-list">
               ${routeBuses
                 .map(
                   (b) => `
                 <button class="arrival-card ${bus?.id === b.id ? 'selected' : ''}" data-focus-route-bus="${escapeHtml(
                     b.id
                   )}">
                   <div>
                     <div class="search-item-title"><span class="plate-tag">${escapeHtml(b.vNo)}</span> ${
                     b.nextStopName ? `→ ${escapeHtml(b.nextStopName)}` : ''
                   }</div>
                     <div class="search-item-sub">${b.isHalted ? 'Halted' : 'Moving'} · Bearing ${Math.round(
                     b.bearing
                   )}°</div>
                   </div>
                   <div class="eta-box">
                     <div class="eta-min">${formatEta(b.eta)}</div>
                   </div>
                 </button>`
                 )
                 .join('')}
             </div>`
          : `<div class="sheet-sub">No live GPS signal on this direction right now.</div>`
      }

      ${
        route?.stops?.length
          ? `<div class="search-section-title" style="padding-left:0;margin-top:14px">Stops (${
              route.stops.length
            })</div>
             <div class="stop-timeline">
               ${route.stops
                 .map(
                   (s) => `
                 <div class="stop-node ${bus?.nextStopId === s.stopId ? 'next-stop' : ''}" data-pick-stop="${escapeHtml(
                     s.stopId
                   )}">
                   <span>${escapeHtml(s.name)}</span>
                   <span style="font-size:11px;color:var(--text-muted)">Tap for ETAs</span>
                 </div>`
                 )
                 .join('')}
             </div>`
          : state.loadingDetail
          ? `<div class="sheet-sub" style="padding:12px 0">Loading route polyline & stops...</div>`
          : ''
      }
    `;
    return;
  }

  // Overview / Default Peek State
  els.sheetContent.innerHTML = `
    <div class="sheet-header-row" style="margin-bottom:8px">
      <div>
        <div class="sheet-title">Network overview</div>
        <div class="sheet-sub">
          Tracking <strong data-stat="total-buses">${state.stats.totalBuses.toLocaleString()}</strong> live buses across
          <strong data-stat="active-routes">${state.stats.activeRoutes.toLocaleString()}</strong> active routes<span data-stat="sweep-note">${
    state.stats.initialSweepDone ? '' : ' · discovering fleet...'
  }</span>
        </div>
      </div>
      <button class="btn btn-primary" data-action="nearest-stop">Nearest stop</button>
    </div>

    <h2 class="group-title">Transit hubs</h2>
    <div class="hub-grid overview-grid" style="margin-bottom:8px">
      ${BENGALURU_HUBS.map(
        (h) => `<button class="hub-pill" data-hub-lat="${h.lat}" data-hub-lon="${h.lon}">${escapeHtml(h.name)}</button>`
      ).join('')}
    </div>

    <h2 class="group-title">Quick routes</h2>
    <div class="hub-grid overview-grid quick-routes">
      ${QUICK_ROUTES.map(
        (r) => `<button class="hub-pill" data-quick-route="${escapeHtml(r)}">${escapeHtml(r)}</button>`
      ).join('')}
    </div>

    <h2 class="group-title">Fleet by service</h2>
    <div class="stats-strip">
      <div class="stat-tile">
        <div class="stat-val" style="color:var(--ordinary)" data-stat="cls-ordinary">${(
          c.ORDINARY || 0
        ).toLocaleString()}</div>
        <div class="stat-lbl">Ordinary</div>
      </div>
      <div class="stat-tile">
        <div class="stat-val" style="color:var(--vajra)" data-stat="cls-vajra">${(c.VAJRA || 0).toLocaleString()}</div>
        <div class="stat-lbl">AC Vajra</div>
      </div>
      <div class="stat-tile">
        <div class="stat-val" style="color:var(--vayu)" data-stat="cls-vayu">${(
          c.VAYU_VAJRA || 0
        ).toLocaleString()}</div>
        <div class="stat-lbl">Airport KIA</div>
      </div>
      <div class="stat-tile">
        <div class="stat-val" style="color:var(--express)" data-stat="cls-exp">${(
          (c.EXPRESS || 0) + (c.ELECTRIC || 0)
        ).toLocaleString()}</div>
        <div class="stat-lbl">Exp / EV</div>
      </div>
    </div>
  `;
}

async function selectBus(bus) {
  const version = ++detailVersion;
  state.detailError = false;
  state.selectedRoute = null;
  mapEngine.setRouteOverlay(null);
  clearTimeout(stopRefreshTimer);
  state.mode = 'bus';
  state.followBus = false;
  state.selectedBus = bus;
  state.selectedStop = null;
  state.nearbyPlatforms = [];
  state.loadingDetail = true;
  mapEngine.setRadarStop(null);
  syncMapFilters();
  setSheetSnap('half');
  renderSheet();

  mapEngine.flyTo(bus.lon, bus.lat, Math.max(mapEngine.map.getZoom(), 14.5));

  try {
    const res = await fetch(apiUrl(`/api/routes/${encodeURIComponent(bus.routeId)}`));
    if (!res.ok) throw new Error('Unavailable');
    const data = await res.json();
    if (version !== detailVersion) return;
    state.detailError = false;
    state.selectedRoute = data;
    mapEngine.setRouteOverlay(data.route);
    if (data.buses?.length) {
      mapEngine.ingestBuses(data.buses, false);
      const fresh = data.buses.find((b) => b.id === bus.id);
      if (fresh) state.selectedBus = fresh;
    }
  } catch {
    if (version === detailVersion) state.detailError = true;
  } finally {
    if (version !== detailVersion) return;
    state.loadingDetail = false;
    syncMapFilters();
    renderSheet();
  }
}

async function selectRoute(routeId) {
  const version = ++detailVersion;
  state.detailError = false;
  state.selectedRoute = null;
  mapEngine.setRouteOverlay(null);
  clearTimeout(stopRefreshTimer);
  state.mode = 'route';
  state.followBus = false;
  state.selectedBus = null;
  state.selectedStop = null;
  state.nearbyPlatforms = [];
  state.loadingDetail = true;
  state.searchOpen = false;
  renderSearchDropdown();
  mapEngine.setRadarStop(null);
  setSheetSnap('half');
  renderSheet();

  try {
    const res = await fetch(apiUrl(`/api/routes/${encodeURIComponent(routeId)}`));
    if (!res.ok) throw new Error('Unavailable');
    const data = await res.json();
    if (version !== detailVersion) return;
    state.detailError = false;
    state.selectedRoute = data;
    mapEngine.setRouteOverlay(data.route);
    if (data.buses?.length) {
      mapEngine.ingestBuses(data.buses, false);
    }
    const coords = data.route?.polyline
      ? decodePolyline(data.route.polyline)
      : (data.route?.stops || []).map((s) => [s.lon, s.lat]);
    if (coords.length >= 2) {
      mapEngine.fitRouteCoords(coords);
    } else if (data.buses?.length) {
      mapEngine.flyTo(data.buses[0].lon, data.buses[0].lat, 13.5);
    }
  } catch {
    if (version === detailVersion) state.detailError = true;
  } finally {
    if (version !== detailVersion) return;
    state.loadingDetail = false;
    syncMapFilters();
    renderSheet();
  }
}

async function openQuickRoute(routeName) {
  try {
    const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(routeName)}`));
    if (!res.ok) throw new Error('Unavailable');
    const data = await res.json();
    const match =
      (data.routes || []).find((r) => r.routeName.toUpperCase() === routeName.toUpperCase() && r.liveCount > 0) ||
      (data.routes || []).find((r) => r.routeName.toUpperCase() === routeName.toUpperCase()) ||
      data.routes?.[0];
    if (match) selectRoute(match.routeId);
  } catch {
    // ignore
  }
}

async function openStopRadar(stopId, previewStop = null) {
  const version = ++detailVersion;
  state.detailError = false;
  clearTimeout(stopRefreshTimer);
  state.mode = 'stop';
  state.followBus = false;
  state.selectedBus = null;
  state.selectedRoute = null;
  state.searchOpen = false;
  renderSearchDropdown();
  mapEngine.setRouteOverlay(null);

  state.selectedStop = null;
  state.nearbyPlatforms = [];
  mapEngine.setRadarStop(null);
  if (previewStop) {
    state.selectedStop = { stop: previewStop, arrivals: [], servingRoutes: [] };
    mapEngine.setRadarStop(previewStop);
    mapEngine.flyTo(previewStop.lon, previewStop.lat, 15.2);
  }
  state.loadingDetail = true;
  setSheetSnap('half');
  syncMapFilters();
  renderSheet();

  const loadStop = async (fly = true) => {
    try {
      const res = await fetch(apiUrl(`/api/stops/${encodeURIComponent(stopId)}/live`));
      if (!res.ok) throw new Error('Unavailable');
      const data = await res.json();
      if (version !== detailVersion) return;
      state.detailError = false;
      state.selectedStop = data;
      mapEngine.setRadarStop(data.stop);
      if (fly && !previewStop) {
        mapEngine.flyTo(data.stop.lon, data.stop.lat, 15.2);
      }
      if (fly && data.stop) {
        fetch(apiUrl(`/api/stops/nearby?lat=${data.stop.lat}&lon=${data.stop.lon}&radius=260&limit=8`))
          .then((r) => (r.ok ? r.json() : null))
          .then((nb) => {
            if (nb?.stops && state.selectedStop?.stop?.stopId === stopId) {
              state.nearbyPlatforms = nb.stops;
              renderSheet();
            }
          })
          .catch(() => {});
      }
    } catch {
      if (version === detailVersion) state.detailError = true;
    } finally {
      if (version !== detailVersion) return;
      state.loadingDetail = false;
      renderSheet();
    }
  };

  async function refresh(first) {
    if (version !== detailVersion) return;
    await loadStop(first);
    if (version === detailVersion) stopRefreshTimer = setTimeout(() => refresh(false), 6000);
  }
  await refresh(true);
}

function closeDetail() {
  detailVersion++;
  clearTimeout(stopRefreshTimer);
  state.mode = 'overview';
  state.followBus = false;
  state.selectedBus = null;
  state.selectedRoute = null;
  state.selectedStop = null;
  state.nearbyPlatforms = [];
  mapEngine.setRouteOverlay(null);
  mapEngine.setRadarStop(null);
  syncMapFilters();
  setSheetSnap('peek');
  renderSheet();
}

async function triggerNearestStop() {
  const useCoord = async (lat, lon) => {
    const res = await fetch(apiUrl(`/api/stops/nearby?lat=${lat}&lon=${lon}&radius=1500&limit=8`));
    if (!res.ok) return;
    const data = await res.json();
    state.nearbyPlatforms = (data.stops || []).filter((s) => s.distance <= 300);
    const nearest = data.stops?.[0];
    if (nearest) {
      openStopRadar(nearest.stopId, nearest);
    }
  };

  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        mapEngine.setUserLocation(latitude, longitude);
        useCoord(latitude, longitude);
      },
      () => {
        const c = mapEngine.getBoundsInfo().center;
        useCoord(c.lat, c.lon);
      },
      { enableHighAccuracy: true, timeout: 4500 }
    );
  } else {
    const c = mapEngine.getBoundsInfo().center;
    useCoord(c.lat, c.lon);
  }
}

function locateMe() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      mapEngine.setUserLocation(latitude, longitude);
      mapEngine.flyTo(longitude, latitude, 15.2);
    },
    () => {
      mapEngine.flyTo(77.5946, 12.9716, 13);
    },
    { enableHighAccuracy: true, timeout: 5000 }
  );
}

// Event Wiring
els.themeBtn.addEventListener('click', () => {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('nammapulse_theme', state.theme);
  document.documentElement.setAttribute('data-theme', state.theme);
  els.themeBtn.textContent = state.theme === 'light' ? '🌙' : '☀️';
  mapEngine.setTheme(state.theme);
});

els.nearestStopBtn.addEventListener('click', triggerNearestStop);
els.locateBtn.addEventListener('click', locateMe);

let searchDebounce = null;
els.searchInput.addEventListener('input', (e) => {
  const q = e.target.value;
  state.searchQuery = q;
  els.clearSearch.style.display = q ? 'grid' : 'none';

  clearTimeout(searchDebounce);
  if (q.trim().length < 1) {
    state.searchOpen = false;
    state.searchResults = { routes: [], stops: [] };
    renderSearchDropdown();
    return;
  }

  searchDebounce = setTimeout(async () => {
    try {
      const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q.trim())}`));
      if (!res.ok) return;
      const results = await res.json();
      if (els.searchInput.value !== q || document.activeElement !== els.searchInput) return;
      state.searchResults = results;
      state.searchOpen = true;
      renderSearchDropdown();
    } catch {
      // ignore
    }
  }, 160);
});

els.clearSearch.addEventListener('click', () => {
  els.searchInput.value = '';
  state.searchQuery = '';
  state.searchOpen = false;
  els.clearSearch.style.display = 'none';
  renderSearchDropdown();
});

els.searchDropdown.addEventListener('click', (e) => {
  const routeBtn = e.target.closest('[data-pick-route]');
  if (routeBtn) {
    selectRoute(routeBtn.dataset.pickRoute);
    return;
  }
  const stopBtn = e.target.closest('[data-pick-stop]');
  if (stopBtn) {
    openStopRadar(stopBtn.dataset.pickStop);
  }
});

els.chipStrip.addEventListener('click', (e) => {
  const filterBtn = e.target.closest('[data-filter-class]');
  if (filterBtn) {
    state.filterClass = filterBtn.dataset.filterClass;
    renderChips();
    syncMapFilters();
    return;
  }
  const watchToggle = e.target.closest('[data-action="toggle-watchlist-only"]');
  if (watchToggle) {
    state.watchlistOnly = !state.watchlistOnly;
    renderChips();
    syncMapFilters();
    return;
  }
  const watchRoute = e.target.closest('[data-watch-route]');
  if (watchRoute) {
    selectRoute(watchRoute.dataset.watchRoute);
  }
});

els.sheetContent.addEventListener('click', (e) => {
  const actionBtn = e.target.closest('[data-action]');
  if (actionBtn) {
    const act = actionBtn.dataset.action;
    if (act === 'close-detail') closeDetail();
    else if (act === 'nearest-stop') triggerNearestStop();
    else if (act === 'toggle-expand') setSheetSnap(state.sheetSnap === 'full' ? 'half' : 'full');
    else if (act === 'toggle-watch-current') {
      const route = state.selectedRoute?.route || state.selectedBus;
      toggleWatchRoute(route);
    } else if (act === 'toggle-follow-bus') {
      state.followBus = !state.followBus;
      if (state.followBus && state.selectedBus) {
        mapEngine.flyTo(state.selectedBus.lon, state.selectedBus.lat, Math.max(mapEngine.map.getZoom(), 15));
      }
      renderSheet();
    }
    return;
  }

  const hubBtn = e.target.closest('[data-hub-lat]');
  if (hubBtn) {
    mapEngine.flyTo(Number(hubBtn.dataset.hubLon), Number(hubBtn.dataset.hubLat), 14.5);
    return;
  }

  const quickBtn = e.target.closest('[data-quick-route]');
  if (quickBtn) {
    openQuickRoute(quickBtn.dataset.quickRoute);
    return;
  }

  const routeBtn = e.target.closest('[data-pick-route]');
  if (routeBtn) {
    selectRoute(routeBtn.dataset.pickRoute);
    return;
  }

  const stopBtn = e.target.closest('[data-pick-stop]');
  if (stopBtn) {
    openStopRadar(stopBtn.dataset.pickStop);
    return;
  }

  const routeBusBtn = e.target.closest('[data-focus-route-bus]');
  if (routeBusBtn) {
    const bus = mapEngine.displayBuses.get(routeBusBtn.dataset.focusRouteBus);
    if (bus) {
      selectBus(bus);
    }
    return;
  }

  const arrivalBtn = e.target.closest('[data-focus-arrival]');
  if (arrivalBtn) {
    const id = arrivalBtn.dataset.focusArrival;
    const bus = mapEngine.displayBuses.get(id);
    if (bus) {
      selectBus(bus);
    } else {
      selectRoute(arrivalBtn.dataset.arrivalRoute);
    }
  }
});

// Real-time finger-following touch drag + tap on sheet handle
let dragStartY = null;
let dragStartHeight = 0;
let dragMoved = false;

els.sheetHandleArea.addEventListener('pointerdown', (e) => {
  dragStartY = e.clientY;
  dragStartHeight = els.bottomSheet.getBoundingClientRect().height;
  dragMoved = false;
  els.bottomSheet.classList.add('dragging');
  els.sheetHandleArea.setPointerCapture?.(e.pointerId);
});

els.sheetHandleArea.addEventListener('pointermove', (e) => {
  if (dragStartY === null) return;
  const dy = dragStartY - e.clientY;
  if (Math.abs(dy) > 4) dragMoved = true;
  const maxH = window.innerHeight * 0.85;
  const minH = 135;
  const nextH = Math.max(minH, Math.min(maxH, dragStartHeight + dy));
  els.bottomSheet.style.height = `${nextH}px`;
});

const finishSheetDrag = (e) => {
  if (dragStartY === null) return;
  const dy = dragStartY - e.clientY;
  const finalH = els.bottomSheet.getBoundingClientRect().height;
  dragStartY = null;
  els.bottomSheet.classList.remove('dragging');
  els.bottomSheet.style.height = '';

  if (!dragMoved) {
    setSheetSnap(state.sheetSnap === 'peek' ? 'half' : state.sheetSnap === 'half' ? 'full' : 'peek');
    return;
  }

  const vh = window.innerHeight;
  if (dy > 45 && state.sheetSnap === 'peek') {
    setSheetSnap(finalH > vh * 0.62 ? 'full' : 'half');
  } else if (dy < -45 && state.sheetSnap === 'full') {
    setSheetSnap(finalH < vh * 0.28 ? 'peek' : 'half');
  } else if (finalH > vh * 0.62) {
    setSheetSnap('full');
  } else if (finalH > vh * 0.28) {
    setSheetSnap('half');
  } else {
    setSheetSnap('peek');
  }
};

els.sheetHandleArea.addEventListener('click', (e) => {
  if (e.detail === 0) setSheetSnap(state.sheetSnap === 'peek' ? 'half' : state.sheetSnap === 'half' ? 'full' : 'peek');
});
els.sheetHandleArea.addEventListener('pointerup', finishSheetDrag);
els.sheetHandleArea.addEventListener('pointercancel', finishSheetDrag);

// Throttled live SSE batching so UI never janks during fleet sweeps
const pendingDeltaMap = new Map();
let streamOpen = false;
let pendingStats = null;

function updateStats(stats) {
  if (!stats) return;
  state.stats = stats;
  if (streamOpen) {
    els.livePill.textContent = stats.connectedSockets ? `${stats.totalBuses.toLocaleString()} live` : 'Awaiting GPS';
    els.livePill.dataset.status = stats.connectedSockets ? 'live' : 'waiting';
  }
  if (state.mode === 'overview') {
    renderOverviewCountersInPlace();
  }
}

function flushPendingDeltas() {
  if (pendingStats) {
    updateStats(pendingStats);
    pendingStats = null;
  }
  if (pendingDeltaMap.size === 0) return;
  const batch = Array.from(pendingDeltaMap.values());
  pendingDeltaMap.clear();
  mapEngine.ingestBuses(batch, false);

  if (state.selectedBus) {
    const updated = batch.find((b) => b.id === state.selectedBus.id);
    if (updated) {
      state.selectedBus = updated;
      if (state.followBus) {
        mapEngine.easeTo(updated.lon, updated.lat);
      }
      if (state.mode === 'bus') {
        const statusEl = els.sheetContent.querySelector('[data-bus-status]');
        const nextEl = els.sheetContent.querySelector('[data-bus-next]');
        const etaEl = els.sheetContent.querySelector('[data-bus-eta]');
        if (statusEl) statusEl.textContent = updated.isHalted ? 'Halted at stop/traffic' : 'Moving live';
        if (nextEl && updated.nextStopName) nextEl.textContent = updated.nextStopName;
        if (etaEl) etaEl.textContent = formatEta(updated.eta);
      }
    }
  }
}

let snapshotPending = false;
async function fetchInitialBuses() {
  if (snapshotPending) return;
  snapshotPending = true;
  try {
    const res = await fetch(apiUrl('/api/buses'));
    if (!res.ok) return;
    const data = await res.json();
    updateStats(data.stats);
    if (Array.isArray(data.buses)) {
      mapEngine.ingestBuses(data.buses, true);
    }
  } catch {
    // EventSource reconnects independently of snapshot requests.
  } finally {
    snapshotPending = false;
  }
}

function connectStream() {
  const es = new EventSource(apiUrl('/api/stream'));
  es.addEventListener('hello', (e) => {
    const payload = JSON.parse(e.data);
    streamOpen = true;
    updateStats(payload.stats);
    fetchInitialBuses();
  });
  es.addEventListener('delta', (e) => {
    const payload = JSON.parse(e.data);
    pendingStats = payload.stats;
    if (payload.buses?.length) {
      for (const b of payload.buses) {
        const queued = pendingDeltaMap.get(b.id);
        if (!queued || b.ts >= queued.ts) pendingDeltaMap.set(b.id, b);
      }
    }
  });
  es.addEventListener('snapshot', () => {
    fetchInitialBuses();
  });
  es.onerror = () => {
    streamOpen = false;
    els.livePill.dataset.status = 'waiting';
    els.livePill.textContent = 'Reconnecting';
  };
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

renderChips();
renderSheet();
connectStream();
fetchInitialBuses();
setInterval(flushPendingDeltas, 1000);
setInterval(fetchInitialBuses, 30000);
