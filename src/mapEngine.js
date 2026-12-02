import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { decodePolyline } from './polyline.js';

const BENGALURU_CENTER = [77.5946, 12.9716];

const CLASS_COLORS = {
  ORDINARY: '#f59e0b',
  EXPRESS: '#10b981',
  VAJRA: '#6366f1',
  VAYU_VAJRA: '#0ea5e9',
  ELECTRIC: '#14b8a6',
};

function getStyleUrl(theme) {
  return theme === 'light'
    ? 'https://tiles.openfreemap.org/styles/liberty'
    : 'https://tiles.openfreemap.org/styles/dark';
}

function createBusArrowImage(color, isSelected = false) {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  const cx = size / 2;
  const cy = size / 2 + 2;

  if (isSelected) {
    ctx.beginPath();
    ctx.arc(cx, cy, 27, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
    ctx.fill();
  }

  // Directional pointer triangle on top (pointing North = 0 deg)
  ctx.beginPath();
  ctx.moveTo(cx, 5);
  ctx.lineTo(cx + 11, 21);
  ctx.lineTo(cx - 11, 21);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(cx, 8);
  ctx.lineTo(cx + 8, 20);
  ctx.lineTo(cx - 8, 20);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();

  // Main circular bus body
  ctx.beginPath();
  ctx.arc(cx, cy + 2, isSelected ? 16 : 13.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy + 2, isSelected ? 13 : 11, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();

  // Inner windshield dot
  ctx.beginPath();
  ctx.arc(cx, cy + 2, isSelected ? 4.5 : 3.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  return ctx.getImageData(0, 0, size, size);
}

export class BusMapEngine {
  constructor(container, { theme = 'dark', onBusSelect, onStopSelect, onViewportChange, onMapTap } = {}) {
    this.container = container;
    this.theme = theme;
    this.onBusSelect = onBusSelect;
    this.onStopSelect = onStopSelect;
    this.onViewportChange = onViewportChange;
    this.onMapTap = onMapTap;

    this.displayBuses = new Map(); // id -> { ...bus, curLat, curLon, startLat, startLon, targetLat, targetLon, animStart }
    this.animatingIds = new Set();
    this.selectedBusId = null;
    this.selectedRouteId = null;
    this.watchedRouteIds = new Set();
    this.activeFilterClass = 'ALL';
    this.radarStop = null;
    this.nearbyStops = [];
    this.routeOverlay = null; // { polylineCoords, stops }
    this.userPos = null;
    this.rafId = null;
    this.dirtyRender = false;
    this.lastRenderAt = 0;

    this.map = new maplibregl.Map({
      container,
      style: getStyleUrl(theme),
      center: BENGALURU_CENTER,
      zoom: 12.2,
      minZoom: 10,
      maxZoom: 18.5,
      pitchWithRotate: false,
      dragRotate: false,
      attributionControl: { compact: true },
    });

    this.map.on('style.load', () => this._setupLayers());
    this._bindInteractions();
    this.map.on('load', () => {
      this._startAnimLoop();
    });

    this.map.on('moveend', () => {
      this.dirtyRender = true;
      this.onViewportChange?.(this.getBoundsInfo());
    });

    this.map.on('click', (e) => {
      const hitLayers = ['buses-icon', 'stops-nearby-circle', 'route-stops-circle'].filter((id) =>
        this.map.getLayer(id)
      );
      const features = hitLayers.length ? this.map.queryRenderedFeatures(e.point, { layers: hitLayers }) : [];
      if (!features.length) {
        this.onMapTap?.();
      }
    });
  }

  _registerIcons() {
    for (const [cls, color] of Object.entries(CLASS_COLORS)) {
      const id = `bus-${cls}`;
      if (!this.map.hasImage(id)) {
        this.map.addImage(id, createBusArrowImage(color, false), { pixelRatio: 2 });
      }
    }
    if (!this.map.hasImage('bus-SELECTED')) {
      this.map.addImage('bus-SELECTED', createBusArrowImage('#38bdf8', true), { pixelRatio: 2 });
    }
  }

  _setupLayers() {
    this._registerIcons();

    this.map.addSource('route-line', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'route-line-casing',
      type: 'line',
      source: 'route-line',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.55 },
    });
    this.map.addLayer({
      id: 'route-line-core',
      type: 'line',
      source: 'route-line',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#0ea5e9', 'line-width': 4.5, 'line-opacity': 0.95 },
    });

    this.map.addSource('stops-nearby', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'stops-nearby-circle',
      type: 'circle',
      source: 'stops-nearby',
      minzoom: 13.3,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 13.3, 3.5, 16, 6],
        'circle-color': '#ffffff',
        'circle-stroke-color': '#0284c7',
        'circle-stroke-width': 2,
      },
    });
    this.map.addLayer({
      id: 'stops-nearby-label',
      type: 'symbol',
      source: 'stops-nearby',
      minzoom: 15.0,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Bold'],
        'text-size': 11,
        'text-offset': [0, 1.1],
        'text-anchor': 'top',
        'text-max-width': 10,
      },
      paint: {
        'text-color': this.theme === 'light' ? '#0f172a' : '#e2e8f0',
        'text-halo-color': this.theme === 'light' ? '#ffffff' : '#090e1a',
        'text-halo-width': 1.5,
      },
    });

    this.map.addSource('route-stops', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'route-stops-circle',
      type: 'circle',
      source: 'route-stops',
      paint: {
        'circle-radius': 5,
        'circle-color': '#ffffff',
        'circle-stroke-color': '#0ea5e9',
        'circle-stroke-width': 2.5,
      },
    });

    this.map.addSource('radar-stop', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'radar-stop-ring',
      type: 'circle',
      source: 'radar-stop',
      paint: {
        'circle-radius': 24,
        'circle-color': 'rgba(56, 189, 248, 0.18)',
        'circle-stroke-color': '#38bdf8',
        'circle-stroke-width': 2.5,
      },
    });
    this.map.addLayer({
      id: 'radar-stop-core',
      type: 'circle',
      source: 'radar-stop',
      paint: {
        'circle-radius': 8,
        'circle-color': '#38bdf8',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.5,
      },
    });

    this.map.addSource('user-loc', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'user-loc-halo',
      type: 'circle',
      source: 'user-loc',
      paint: {
        'circle-radius': 16,
        'circle-color': 'rgba(59, 130, 246, 0.22)',
      },
    });
    this.map.addLayer({
      id: 'user-loc-dot',
      type: 'circle',
      source: 'user-loc',
      paint: {
        'circle-radius': 6.5,
        'circle-color': '#3b82f6',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.5,
      },
    });

    this.map.addSource('buses', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });

    this.map.addLayer({
      id: 'buses-icon',
      type: 'symbol',
      source: 'buses',
      layout: {
        'icon-image': [
          'case',
          ['==', ['get', 'selected'], 1],
          'bus-SELECTED',
          ['concat', 'bus-', ['get', 'serviceClass']],
        ],
        'icon-size': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10.5,
          0.62,
          13.5,
          0.92,
          16.5,
          1.15,
        ],
        'icon-rotate': ['get', 'bearing'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: {
        'icon-opacity': ['get', 'opacity'],
      },
    });

    this.map.addLayer({
      id: 'buses-label',
      type: 'symbol',
      source: 'buses',
      layout: {
        'text-field': [
          'step', ['zoom'],
          ['case', ['==', ['get', 'highlight'], 1], ['get', 'routeName'], ''],
          12.6, ['get', 'routeName'],
        ],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['case', ['==', ['get', 'highlight'], 1], 12, 10.5],
        'text-offset': [0, 1.45],
        'text-anchor': 'top',
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': this.theme === 'light' ? '#0f172a' : '#f8fafc',
        'text-halo-color': this.theme === 'light' ? 'rgba(255,255,255,0.95)' : 'rgba(9,14,26,0.95)',
        'text-halo-width': 2,
        'text-opacity': ['get', 'opacity'],
      },
    });

    this._syncRouteOverlay();
    this._syncRadarStop();
    this._syncNearbyStops();
    this._syncUserPos();
    this._renderBusesGeoJson();
  }

  _bindInteractions() {
    this.map.on('click', 'buses-icon', (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const busId = f.properties.id;
      const bus = this.displayBuses.get(busId);
      if (bus) this.onBusSelect?.(bus);
    });

    this.map.on('click', 'stops-nearby-circle', (e) => {
      const f = e.features?.[0];
      if (!f) return;
      this.onStopSelect?.({
        stopId: f.properties.stopId,
        name: f.properties.name,
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
      });
    });

    this.map.on('click', 'route-stops-circle', (e) => {
      const f = e.features?.[0];
      if (!f) return;
      this.onStopSelect?.({
        stopId: f.properties.stopId,
        name: f.properties.name,
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
      });
    });

    this.map.on('mouseenter', 'buses-icon', () => {
      this.map.getCanvas().style.cursor = 'pointer';
    });
    this.map.on('mouseleave', 'buses-icon', () => {
      this.map.getCanvas().style.cursor = '';
    });

  }

  setTheme(theme) {
    this.theme = theme;
    this.map.setStyle(getStyleUrl(theme), { diff: false });
  }

  getBoundsInfo() {
    const b = this.map.getBounds();
    const c = this.map.getCenter();
    return {
      zoom: this.map.getZoom(),
      center: { lat: c.lat, lon: c.lng },
      bbox: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
    };
  }

  flyTo(lon, lat, zoom = 14.8) {
    this.map.flyTo({ center: [lon, lat], zoom, speed: 1.4, curve: 1.15, essential: false });
  }

  easeTo(lon, lat) {
    this.map.easeTo({ center: [lon, lat], duration: 850, essential: true });
  }

  fitRouteCoords(coords = []) {
    if (!coords || coords.length < 2) return;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const [lon, lat] of coords) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    if (!Number.isFinite(minLon)) return;
    const isMobile = window.innerWidth < 768;
    this.map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      {
        padding: isMobile
          ? { top: 170, bottom: Math.round(window.innerHeight * 0.48), left: 32, right: 32 }
          : { top: 110, bottom: 60, left: 35, right: 60 },
        maxZoom: 14.5,
        duration: 700,
      }
    );
  }

  ingestBuses(buses, replaceAll = false) {
    const now = performance.now();
    if (replaceAll) {
      const incomingIds = new Set(buses.map((b) => b.id));
      for (const existingId of this.displayBuses.keys()) {
        if (!incomingIds.has(existingId)) {
          this.displayBuses.delete(existingId);
          this.animatingIds.delete(existingId);
        }
      }
    }

    for (const b of buses) {
      const prev = this.displayBuses.get(b.id);
      if (prev && b.ts && prev.ts && b.ts < prev.ts) continue;
      if (prev && !b.isHalted && prev.targetLat === b.lat && prev.targetLon === b.lon) {
        Object.assign(prev, b);
        continue;
      }

      // Interpolate only between confirmed positions. After a long gap, snap to the fix.
      const interval = prev ? now - prev.lastMoveAt : 0;
      const animate = prev && !b.isHalted && interval <= 90000 && prev.routeId === b.routeId;
      this.displayBuses.set(b.id, {
        ...b,
        startLat: animate ? prev.curLat : b.lat,
        startLon: animate ? prev.curLon : b.lon,
        curLat: animate ? prev.curLat : b.lat,
        curLon: animate ? prev.curLon : b.lon,
        targetLat: b.lat,
        targetLon: b.lon,
        lastMoveAt: now,
        animStart: now,
        duration: Math.min(30000, Math.max(1000, interval)),
      });
      if (animate) this.animatingIds.add(b.id);
      else this.animatingIds.delete(b.id);
    }
    this.dirtyRender = true;
  }

  setFilters({ filterClass, watchedRouteIds, selectedBusId, selectedRouteId }) {
    if (filterClass !== undefined) this.activeFilterClass = filterClass;
    if (watchedRouteIds !== undefined) this.watchedRouteIds = new Set(watchedRouteIds);
    if (selectedBusId !== undefined) this.selectedBusId = selectedBusId;
    if (selectedRouteId !== undefined) this.selectedRouteId = selectedRouteId;
    this.dirtyRender = true;
  }

  setRouteOverlay(routeDetails) {
    if (!routeDetails) {
      this.routeOverlay = null;
    } else {
      const coords = routeDetails.polyline
        ? decodePolyline(routeDetails.polyline)
        : (routeDetails.stops || []).map((s) => [s.lon, s.lat]);
      this.routeOverlay = {
        coords,
        stops: routeDetails.stops || [],
      };
    }
    this._syncRouteOverlay();
  }

  setRadarStop(stop) {
    this.radarStop = stop;
    this._syncRadarStop();
  }

  setNearbyStops(stops) {
    this.nearbyStops = stops || [];
    this._syncNearbyStops();
  }

  setUserLocation(lat, lon) {
    this.userPos = { lat, lon };
    this._syncUserPos();
  }

  _syncRouteOverlay() {
    const lineSrc = this.map.getSource('route-line');
    const stopsSrc = this.map.getSource('route-stops');
    if (!lineSrc || !stopsSrc) return;

    if (!this.routeOverlay) {
      lineSrc.setData({ type: 'FeatureCollection', features: [] });
      stopsSrc.setData({ type: 'FeatureCollection', features: [] });
      return;
    }

    lineSrc.setData({
      type: 'FeatureCollection',
      features: this.routeOverlay.coords.length >= 2
        ? [{
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: this.routeOverlay.coords },
          }]
        : [],
    });

    stopsSrc.setData({
      type: 'FeatureCollection',
      features: this.routeOverlay.stops.map((s) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
        properties: { stopId: s.stopId, name: s.name },
      })),
    });
  }

  _syncRadarStop() {
    const src = this.map.getSource('radar-stop');
    if (!src) return;
    src.setData({
      type: 'FeatureCollection',
      features: this.radarStop
        ? [{
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [this.radarStop.lon, this.radarStop.lat] },
            properties: { name: this.radarStop.name },
          }]
        : [],
    });
  }

  _syncNearbyStops() {
    const src = this.map.getSource('stops-nearby');
    if (!src) return;
    src.setData({
      type: 'FeatureCollection',
      features: this.nearbyStops.map((s) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
        properties: { stopId: s.stopId, name: s.name },
      })),
    });
  }

  _syncUserPos() {
    const src = this.map.getSource('user-loc');
    if (!src) return;
    src.setData({
      type: 'FeatureCollection',
      features: this.userPos
        ? [{
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [this.userPos.lon, this.userPos.lat] },
          }]
        : [],
    });
  }

  _startAnimLoop() {
    const tick = (now) => {
      let animating = false;


      if (this.animatingIds.size > 0) {
        for (const id of this.animatingIds) {
          const b = this.displayBuses.get(id);
          if (!b) {
            this.animatingIds.delete(id);
            continue;
          }
          const t = Math.min(1, (now - b.animStart) / b.duration);
          if (t < 1) {
            b.curLat = b.startLat + (b.targetLat - b.startLat) * t;
            b.curLon = b.startLon + (b.targetLon - b.startLon) * t;
            animating = true;
          } else {
            b.curLat = b.targetLat;
            b.curLon = b.targetLon;
            this.animatingIds.delete(id);
            this.dirtyRender = true;
          }
        }
      }

      if ((animating || this.dirtyRender) && now - this.lastRenderAt >= 65) {
        this._renderBusesGeoJson();
        this.dirtyRender = false;
        this.lastRenderAt = now;
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _renderBusesGeoJson() {
    const src = this.map.getSource('buses');
    if (!src) return;

    const bounds = this.map.getBounds();
    const w = bounds.getWest();
    const e = bounds.getEast();
    const s = bounds.getSouth();
    const n = bounds.getNorth();
    const padLon = (e - w) * 0.35;
    const padLat = (n - s) * 0.35;
    const minLon = w - padLon;
    const maxLon = e + padLon;
    const minLat = s - padLat;
    const maxLat = n + padLat;

    const hasWatchlist = this.watchedRouteIds.size > 0;
    const hasSelectedRoute = Boolean(this.selectedRouteId);
    const features = [];

    for (const b of this.displayBuses.values()) {
      if (this.activeFilterClass !== 'ALL' && b.serviceClass !== this.activeFilterClass) {
        continue;
      }

      const isSelected = b.id === this.selectedBusId;
      const isWatched = this.watchedRouteIds.has(b.routeId);
      if (hasWatchlist && !isWatched && !isSelected) continue;
      const isOnSelectedRoute = hasSelectedRoute && b.routeId === this.selectedRouteId;
      const highlight = isSelected || isWatched || isOnSelectedRoute ? 1 : 0;

      // Viewport culling for non-highlighted buses keeps mobile WebGL at 60fps
      if (
        !highlight &&
        (b.curLon < minLon || b.curLon > maxLon || b.curLat < minLat || b.curLat > maxLat)
      ) {
        continue;
      }

      let opacity = 1;
      if (hasSelectedRoute && !isOnSelectedRoute && !isSelected) {
        opacity = 0.42;
      } else if (hasWatchlist && !isWatched && !isSelected) {
        opacity = 0.42;
      }

      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [b.curLon, b.curLat],
        },
        properties: {
          id: b.id,
          routeName: b.routeName || 'BMTC',
          serviceClass: b.serviceClass || 'ORDINARY',
          bearing: b.bearing || 0,
          selected: isSelected ? 1 : 0,
          highlight,
          opacity,
        },
      });
    }

    src.setData({ type: 'FeatureCollection', features });
  }
}
