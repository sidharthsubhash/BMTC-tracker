import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(__dirname, '..', 'data', 'cache');
const ZOPHOP_BASE = 'https://production.zophop.com';

const DEFAULT_HEADERS = {
  'User-Agent': 'okhttp/4.9.3',
  Accept: 'application/json',
};

const META_PARAM = JSON.stringify({
  city: 'bengaluru',
  osVersion: 35,
  language: 'en',
  androidModel: 'generic-client',
  androidVersionCode: 1340,
});

function getBengaluruDay() {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
  }).format(new Date());
}

function normalizeServiceClass(spf = [], routeName = '') {
  const joined = `${spf.join(' ')} ${routeName}`.toLowerCase();
  if (joined.includes('vayu vajra') || routeName.toUpperCase().startsWith('KIA')) {
    return 'VAYU_VAJRA';
  }
  if (joined.includes('vajra') || routeName.toUpperCase().startsWith('V-')) {
    return 'VAJRA';
  }
  if (joined.includes('electric') || joined.includes('ac')) {
    return 'ELECTRIC';
  }
  if (joined.includes('express') || routeName.toUpperCase().includes('EXP')) {
    return 'EXPRESS';
  }
  return 'ORDINARY';
}

export class BmtcCatalog {
  constructor() {
    this.routes = [];
    this.routesById = new Map();
    this.stops = [];
    this.stopsById = new Map();
    this.routeDetailsCache = new Map(); // routeId -> { data, fetchedAt }
    this.stopTimetableCache = new Map(); // stopId -> { data, fetchedAt }
    this.lastCatalogSync = 0;
  }

  async init() {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await Promise.all([this.loadRoutes(), this.loadStops()]);
    this.lastCatalogSync = Date.now();
  }

  async fetchJson(url, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: DEFAULT_HEADERS,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async readCache(filename, maxAgeMs) {
    try {
      const file = path.join(CACHE_DIR, filename);
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
      const raw = await fs.readFile(file, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async writeCache(filename, data) {
    try {
      const file = path.join(CACHE_DIR, filename);
      await fs.writeFile(file, JSON.stringify(data), 'utf8');
    } catch (err) {
      console.warn(`[catalog] Failed to write cache ${filename}:`, err.message);
    }
  }

  async loadRoutes() {
    const day = getBengaluruDay();
    const cacheName = `routes-${day}.json`;
    let raw = await this.readCache(cacheName, 12 * 60 * 60 * 1000);
    if (!raw) {
      const url = `${ZOPHOP_BASE}/scheduler_v4/v4/bengaluru/autocomplete/route?day=${encodeURIComponent(day)}`;
      console.log(`[catalog] Fetching Bengaluru routes for ${day}...`);
      raw = await this.fetchJson(url, 30000);
      if (Array.isArray(raw) && raw.length > 0) {
        await this.writeCache(cacheName, raw);
      }
    } else {
      console.log(`[catalog] Loaded ${raw.length} cached routes for ${day}`);
    }

    this.routes = (raw || []).map((r) => {
      const serviceClass = normalizeServiceClass(r.spf || [], r.route_name || '');
      const item = {
        routeId: r.route_id,
        routeName: r.route_name || '',
        firstStop: r.first_stop_name || '',
        lastStop: r.last_stop_name || '',
        directionStop: r.direction_stop_name || r.last_stop_name || '',
        spf: r.spf || [],
        serviceClass,
        isFreeRide: Boolean(r.isFreeRide),
      };
      this.routesById.set(item.routeId, item);
      return item;
    });

    console.log(`[catalog] Ready: ${this.routes.length} directional routes`);
  }

  async loadStops() {
    const cacheName = 'stops-bengaluru.json';
    let raw = await this.readCache(cacheName, 24 * 60 * 60 * 1000);
    if (!raw) {
      const url = `${ZOPHOP_BASE}/scheduler_v4/v4/bengaluru/stops/id?mode=bus`;
      console.log('[catalog] Fetching Bengaluru stops catalog...');
      raw = await this.fetchJson(url, 30000);
      if (Array.isArray(raw) && raw.length > 0) {
        await this.writeCache(cacheName, raw);
      }
    } else {
      console.log(`[catalog] Loaded ${raw.length} cached stops`);
    }

    this.stops = (raw || [])
      .filter((s) => Number.isFinite(s.stop_lat) && Number.isFinite(s.stop_lon))
      .map((s) => {
        const item = {
          stopId: s.stop_id,
          name: s.stop_name || '',
          knName: s.localeMap?.kn?.stop_name || '',
          lat: Number(s.stop_lat),
          lon: Number(s.stop_lon),
          shortId: s.short_id || null,
          rmsStopName: s.rmsStopName || '',
        };
        this.stopsById.set(item.stopId, item);
        return item;
      });

    console.log(`[catalog] Ready: ${this.stops.length} bus stops`);
  }

  getRoute(routeId) {
    return this.routesById.get(routeId) || null;
  }

  getStop(stopId) {
    return this.stopsById.get(stopId) || null;
  }

  async getRouteDetails(routeId) {
    const cached = this.routeDetailsCache.get(routeId);
    if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
      return cached.data;
    }

    const day = getBengaluruDay();
    const url = `${ZOPHOP_BASE}/scheduler_v4/v4/bengaluru/routedetails?route_id=${encodeURIComponent(
      routeId
    )}&day=${encodeURIComponent(day)}&meta=${encodeURIComponent(META_PARAM)}`;

    const raw = await this.fetchJson(url, 15000);
    if (!raw?.route) return null;

    const r = raw.route;
    const stops = (r.stopSequenceWithDetails || []).map((s, idx) => ({
      index: idx,
      stopId: s.stop_id,
      name: s.stop_name,
      lat: Number(s.stop_lat),
      lon: Number(s.stop_lon),
      shortId: s.short_id,
      knName: s.localeMap?.kn?.stop_name || '',
    }));

    const data = {
      routeId: r.route_id,
      routeName: r.route_name,
      reverseRouteId: r.reverse_routeId || null,
      direction: r.direction || '',
      firstStop: (typeof r.first_stop === 'string' ? r.first_stop : r.first_stop?.stop_name) || stops[0]?.name || '',
      lastStop: (typeof r.last_stop === 'string' ? r.last_stop : r.last_stop?.stop_name) || stops[stops.length - 1]?.name || '',
      directionStop: r.direction_stop || '',
      spf: r.spf || [],
      serviceClass: normalizeServiceClass(r.spf || [], r.route_name || ''),
      totalDistance: r.totalDistance || 0,
      isLive: Boolean(r.isLive),
      polyline: r.polyline || '',
      stops,
      timeTableCount: Array.isArray(raw.timeTable) ? raw.timeTable.length : 0,
      timeTableSample: (raw.timeTable || []).slice(0, 12),
    };

    if (this.routeDetailsCache.size > 400) {
      const oldestKey = this.routeDetailsCache.keys().next().value;
      this.routeDetailsCache.delete(oldestKey);
    }
    this.routeDetailsCache.set(routeId, { data, fetchedAt: Date.now() });
    return data;
  }

  async getStopScheduledTrips(stopId) {
    const cached = this.stopTimetableCache.get(stopId);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return cached.data;
    }

    const day = getBengaluruDay();
    const url = `${ZOPHOP_BASE}/scheduler_v4/v4/bengaluru/stopdetails?stop_id=${encodeURIComponent(
      stopId
    )}&day=${encodeURIComponent(day)}`;
    const raw = await this.fetchJson(url, 15000);
    const data = Array.isArray(raw) ? raw : [];

    if (this.stopTimetableCache.size > 300) {
      const oldestKey = this.stopTimetableCache.keys().next().value;
      this.stopTimetableCache.delete(oldestKey);
    }
    this.stopTimetableCache.set(stopId, { data, fetchedAt: Date.now() });
    return data;
  }

  searchRoutes(query, limit = 30) {
    const q = (query || '').trim().toLowerCase();
    if (!q) return [];
    const exact = [];
    const prefix = [];
    const substring = [];

    for (const r of this.routes) {
      const name = r.routeName.toLowerCase();
      const from = r.firstStop.toLowerCase();
      const to = r.lastStop.toLowerCase();
      if (name === q) exact.push(r);
      else if (name.startsWith(q)) prefix.push(r);
      else if (name.includes(q) || from.includes(q) || to.includes(q)) substring.push(r);
      if (exact.length + prefix.length + substring.length >= limit * 3) break;
    }

    return [...exact, ...prefix, ...substring].slice(0, limit);
  }

  searchStops(query, limit = 25) {
    const q = (query || '').trim().toLowerCase();
    if (!q) return [];
    const prefix = [];
    const substring = [];

    for (const s of this.stops) {
      const name = s.name.toLowerCase();
      if (name.startsWith(q)) prefix.push(s);
      else if (name.includes(q)) substring.push(s);
      if (prefix.length + substring.length >= limit * 2) break;
    }

    return [...prefix, ...substring].slice(0, limit);
  }

  findNearbyStops(lat, lon, radiusMeters = 1200, limit = 25) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const lat1 = toRad(lat);
    const cosLat1 = Math.cos(lat1);

    const results = [];
    // Fast bounding-box prefilter (~0.015 deg ~ 1.6km)
    const latDelta = radiusMeters / 111320 + 0.002;
    const lonDelta = radiusMeters / (111320 * Math.max(0.2, cosLat1)) + 0.002;

    for (const s of this.stops) {
      if (Math.abs(s.lat - lat) > latDelta || Math.abs(s.lon - lon) > lonDelta) continue;
      const dLat = toRad(s.lat - lat);
      const dLon = toRad(s.lon - lon);
      const a =
        Math.sin(dLat / 2) ** 2 +
        cosLat1 * Math.cos(toRad(s.lat)) * Math.sin(dLon / 2) ** 2;
      const dist = 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      if (dist <= radiusMeters) {
        results.push({ ...s, distance: Math.round(dist) });
      }
    }

    results.sort((a, b) => a.distance - b.distance);
    return results.slice(0, limit);
  }
}
