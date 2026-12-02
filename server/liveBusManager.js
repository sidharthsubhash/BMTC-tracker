import { fetchCrtsConfig, CrtsSocketConnection } from './crtsClient.js';

const POOL_SIZE = 8;
const BATCH_SIZE = 75;
const QUERY_TIMEOUT_MS = 2800;
const STALE_BUS_MS = 180_000; // 3 minutes without update -> evict
const ACTIVE_TTL_MS = 180_000; // keep route in active fast-loop for 3 mins after last seen bus

function routePriorityScore(routeName = '') {
  const n = routeName.toUpperCase();
  if (n.startsWith('KIA')) return 0;
  if (n.startsWith('V-500') || n.startsWith('500')) return 1;
  if (n.startsWith('V-')) return 2;
  if (n.startsWith('335') || n.startsWith('401') || n.startsWith('201') || n.startsWith('G-')) return 3;
  if (n.startsWith('KBS') || n.startsWith('600') || n.startsWith('365') || n.startsWith('215')) return 4;
  return 5;
}

export class LiveBusManager {
  constructor(catalog) {
    this.catalog = catalog;
    this.sockets = [];
    this.buses = new Map(); // busId -> LiveBus
    this.busesByRoute = new Map(); // routeId -> Map<busId, LiveBus>
    this.activeRoutes = new Map(); // routeId -> lastSeenBusAt
    this.priorityRoutes = new Map(); // routeId -> expiresAt
    this.listeners = new Set(); // SSE callbacks
    this.running = false;
    this.dormantCursor = 0;
    this.initialSweepDone = false;
    this.lastSweepAt = 0;
    this.sweepCount = 0;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const config = await fetchCrtsConfig();

    for (let i = 0; i < POOL_SIZE; i++) {
      const sock = new CrtsSocketConnection(config, i);
      this.sockets.push(sock);
    }

    // Connect pool in parallel
    await Promise.allSettled(this.sockets.map((s) => s.connect()));
    console.log(`[live] Connected ${this.sockets.filter((s) => s.connected).length}/${POOL_SIZE} CRTS sockets`);

    // Start background loops
    this._runDiscoveryAndRefreshLoop();
    this._runPriorityLoop();
    this._runPruneLoop();
  }

  stop() {
    this.running = false;
    for (const s of this.sockets) s.close();
    this.sockets = [];
  }

  onUpdate(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  _emitUpdate(payload) {
    for (const cb of this.listeners) {
      try {
        cb(payload);
      } catch {
        // ignore listener errors
      }
    }
  }

  prioritizeRoutes(routeIds = [], ttlMs = 60_000) {
    const expiresAt = Date.now() + ttlMs;
    for (const rid of routeIds) {
      if (rid) this.priorityRoutes.set(rid, expiresAt);
    }
  }

  _parseVehicleRecord(routeId, rawKey, rawVal) {
    let data;
    try {
      data = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
    } catch {
      return null;
    }
    if (!data) return null;

    const lat = Number(data._latitude ?? data.lat);
    const lon = Number(data._longitude ?? data.lng ?? data.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    // Sanity check for Bengaluru metro area bounds
    if (lat < 12.4 || lat > 13.5 || lon < 77.1 || lon > 78.2) return null;

    const rawTime = Number(data.tS);
    const ts = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime || Date.now();
    if (Date.now() - ts > STALE_BUS_MS) return null;

    const route = this.catalog.getRoute(routeId);
    const nextStop = data.sId ? this.catalog.getStop(data.sId) : null;
    const prevStop = data.psId ? this.catalog.getStop(data.psId) : null;
    const lastStopObj = data.lSId ? this.catalog.getStop(data.lSId) : null;

    const vNo = data.vNo || rawKey;
    const id = vNo || `${routeId}:${rawKey}`;

    return {
      id,
      tripKey: rawKey,
      vNo,
      routeId,
      routeName: route?.routeName || '',
      serviceClass: route?.serviceClass || 'ORDINARY',
      firstStop: route?.firstStop || '',
      lastStop: route?.lastStop || lastStopObj?.name || '',
      directionStop: route?.directionStop || lastStopObj?.name || '',
      lat,
      lon,
      bearing: Number.isFinite(Number(data.bearing)) ? Number(data.bearing) : 0,
      isHalted: Boolean(data._isHalted ?? data.isHalted),
      eta: Number.isFinite(Number(data.eta)) ? Number(data.eta) : null,
      nextStopId: data.sId || null,
      nextStopName: nextStop?.name || '',
      prevStopId: data.psId || null,
      prevStopName: prevStop?.name || '',
      lastStopId: data.lSId || null,
      psTime: Number(data.psTime) || null,
      ts,
      updatedAt: Date.now(),
    };
  }

  _ingestRouteMessage(msg) {
    if (!msg?.ref || !msg.ref.startsWith('routes:')) return [];
    const routeId = msg.ref.slice('routes:'.length);
    const res = msg.res;
    const now = Date.now();
    const updated = [];

    if (res && typeof res === 'object' && Object.keys(res).length > 0) {
      this.activeRoutes.set(routeId, now);
      let routeMap = this.busesByRoute.get(routeId);
      if (!routeMap) {
        routeMap = new Map();
        this.busesByRoute.set(routeId, routeMap);
      }

      const seenIds = new Set();
      for (const [k, v] of Object.entries(res)) {
        const bus = this._parseVehicleRecord(routeId, k, v);
        if (!bus) continue;
        seenIds.add(bus.id);
        const prior = this.buses.get(bus.id);
        if (prior && bus.ts < prior.ts) continue;
        if (prior && prior.routeId !== routeId) this.busesByRoute.get(prior.routeId)?.delete(bus.id);
        this.buses.set(bus.id, bus);
        routeMap.set(bus.id, bus);
        if (!prior || bus.ts !== prior.ts || bus.routeId !== prior.routeId ||
            bus.lat !== prior.lat || bus.lon !== prior.lon || bus.eta !== prior.eta ||
            bus.isHalted !== prior.isHalted || bus.nextStopId !== prior.nextStopId ||
            bus.bearing !== prior.bearing) updated.push(bus);
      }

      // Remove buses that left this route
      for (const existingId of routeMap.keys()) {
        if (!seenIds.has(existingId)) {
          routeMap.delete(existingId);
          const globalBus = this.buses.get(existingId);
          if (globalBus && globalBus.routeId === routeId) {
            this.buses.delete(existingId);
          }
        }
      }
    } else {
      // Clear buses previously mapped to this route if empty
      const routeMap = this.busesByRoute.get(routeId);
      if (routeMap && routeMap.size > 0) {
        for (const existingId of routeMap.keys()) {
          const globalBus = this.buses.get(existingId);
          if (globalBus && globalBus.routeId === routeId) {
            this.buses.delete(existingId);
          }
        }
        routeMap.clear();
      }
    }

    return updated;
  }

  async _queryRoutesDistributed(routeIds) {
    if (!routeIds.length || !this.sockets.length) return [];
    let cursor = 0;
    const allUpdated = [];

    // Worker pool: each socket continuously pulls the next batch without waiting on stragglers
    await Promise.all(
      this.sockets.map(async (sock) => {
        while (this.running) {
          const start = cursor;
          cursor += BATCH_SIZE;
          if (start >= routeIds.length) break;
          const batch = routeIds.slice(start, start + BATCH_SIZE);
          const refs = batch.map((id) => `routes:${id}`);
          try {
            const responses = await sock.queryBatch(refs, QUERY_TIMEOUT_MS);
            const batchUpdated = [];
            for (const msg of responses) {
              if (msg) {
                const upd = this._ingestRouteMessage(msg);
                if (upd.length) {
                  batchUpdated.push(...upd);
                  allUpdated.push(...upd);
                }
              }
            }
            if (batchUpdated.length > 0) {
              this._emitUpdate({ type: 'delta', buses: batchUpdated, total: this.buses.size });
            }
          } catch (err) {
            console.warn(`[live] Batch error on sock ${sock.id}:`, err.message);
          }
        }
      })
    );

    return allUpdated;
  }

  async _runDiscoveryAndRefreshLoop() {
    // Prioritize trunk routes (KIA, 500, V-, 335, etc.) first so key corridors appear in ~1s
    const allIds = [...this.catalog.routes]
      .sort((a, b) => routePriorityScore(a.routeName) - routePriorityScore(b.routeName))
      .map((r) => r.routeId);
    console.log(`[live] Starting initial discovery sweep across ${allIds.length} routes...`);
    const t0 = Date.now();
    await this._queryRoutesDistributed(allIds);
    this.initialSweepDone = true;
    this.lastSweepAt = Date.now();
    this.sweepCount++;
    console.log(
      `[live] Initial sweep done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${this.buses.size} live buses across ${this.activeRoutes.size} routes`
    );
    this._emitUpdate({ type: 'snapshot', total: this.buses.size });

    // 2. Continuous refresh: active routes every cycle + rotating slice of dormant routes
    while (this.running) {
      const cycleStart = Date.now();
      const activeIds = Array.from(this.activeRoutes.keys());

      if (activeIds.length > 0) {
        await this._queryRoutesDistributed(activeIds);
      }

      // Sweep ~750 dormant routes per cycle so newly started routes are discovered steadily
      const dormantBatch = [];
      let scanned = 0;
      while (dormantBatch.length < 750 && scanned < allIds.length) {
        const rid = allIds[this.dormantCursor % allIds.length];
        this.dormantCursor = (this.dormantCursor + 1) % allIds.length;
        scanned++;
        if (!this.activeRoutes.has(rid)) {
          dormantBatch.push(rid);
        }
      }
      if (dormantBatch.length > 0) {
        await this._queryRoutesDistributed(dormantBatch);
      }

      this.lastSweepAt = Date.now();
      this.sweepCount++;

      const elapsed = Date.now() - cycleStart;
      const waitMs = Math.max(800, 3500 - elapsed);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  async _runPriorityLoop() {
    while (this.running) {
      const now = Date.now();
      const due = [];
      for (const [rid, exp] of this.priorityRoutes.entries()) {
        if (exp <= now) {
          this.priorityRoutes.delete(rid);
        } else {
          due.push(rid);
        }
      }
      if (due.length > 0 && this.sockets.length > 0) {
        const sock = this.sockets[0];
        const refs = due.slice(0, 60).map((id) => `routes:${id}`);
        try {
          const responses = await sock.queryBatch(refs, 4000);
          const updated = [];
          for (const msg of responses) {
            if (msg) updated.push(...this._ingestRouteMessage(msg));
          }
          if (updated.length > 0) {
            this._emitUpdate({ type: 'delta', buses: updated, total: this.buses.size });
          }
        } catch {
          // ignore
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  _runPruneLoop() {
    setInterval(() => {
      if (!this.running) return;
      const now = Date.now();
      for (const [id, bus] of this.buses.entries()) {
        if (now - Math.min(bus.ts, bus.updatedAt) > STALE_BUS_MS) {
          this.buses.delete(id);
          const routeMap = this.busesByRoute.get(bus.routeId);
          routeMap?.delete(id);
        }
      }
      for (const [rid, lastSeen] of this.activeRoutes.entries()) {
        if (now - lastSeen > ACTIVE_TTL_MS && (!this.busesByRoute.get(rid) || this.busesByRoute.get(rid).size === 0)) {
          this.activeRoutes.delete(rid);
        }
      }
    }, 15_000).unref();
  }

  async fetchStopEtas(stopId, routeIds = []) {
    if (!routeIds.length || !this.sockets.length) return [];
    const sock = this.sockets[this.sweepCount % this.sockets.length] || this.sockets[0];
    const uniqueRoutes = [...new Set(routeIds)].slice(0, 35);
    const refs = uniqueRoutes.map((rid) => `etas:${stopId}:${rid}`);
    const responses = await sock.queryBatch(refs, 4500);

    const arrivals = [];
    for (const msg of responses) {
      if (!msg?.ref || !msg.res || typeof msg.res !== 'object') continue;
      const parts = msg.ref.split(':');
      const routeId = parts[2];
      const route = this.catalog.getRoute(routeId);

      for (const [tripKey, rawVal] of Object.entries(msg.res)) {
        try {
          const item = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
          const etaVal = Number(item?.eta);
          if (!item || !Number.isFinite(etaVal) || etaVal < 0) continue;
          const vNo = item.vNo || tripKey;
          const liveBus = this.buses.get(vNo);
          arrivals.push({
            id: vNo,
            vNo,
            routeId,
            routeName: item.rN || route?.routeName || '',
            serviceClass: route?.serviceClass || 'ORDINARY',
            destination: item.dest || route?.lastStop || '',
            etaSec: etaVal,
            isHalted: Boolean(item.isHalted),
            distanceMeters: Number.isFinite(Number(item.dist)) ? Number(item.dist) : null,
            lat: liveBus?.lat ?? null,
            lon: liveBus?.lon ?? null,
            bearing: liveBus?.bearing ?? 0,
            ts: Number(item.tS) || Date.now(),
          });
        } catch {
          // ignore
        }
      }
    }

    arrivals.sort((a, b) => a.etaSec - b.etaSec);
    return arrivals;
  }

  getBuses({ bbox, serviceClass, routeIds } = {}) {
    const classSet = serviceClass && serviceClass !== 'ALL' ? new Set(serviceClass.split(',')) : null;
    const routeSet = routeIds && routeIds.length ? new Set(routeIds) : null;

    let minLon = -Infinity, minLat = -Infinity, maxLon = Infinity, maxLat = Infinity;
    if (bbox && bbox.length === 4) {
      [minLon, minLat, maxLon, maxLat] = bbox;
    }

    const out = [];
    for (const bus of this.buses.values()) {
      if (bus.lon < minLon || bus.lon > maxLon || bus.lat < minLat || bus.lat > maxLat) continue;
      if (classSet && !classSet.has(bus.serviceClass)) continue;
      if (routeSet && !routeSet.has(bus.routeId)) continue;
      out.push(bus);
    }
    return out;
  }

  getRouteBuses(routeId) {
    const map = this.busesByRoute.get(routeId);
    return map ? Array.from(map.values()) : [];
  }

  getStats() {
    const countsByClass = {
      ORDINARY: 0,
      EXPRESS: 0,
      VAJRA: 0,
      VAYU_VAJRA: 0,
      ELECTRIC: 0,
    };
    for (const b of this.buses.values()) {
      countsByClass[b.serviceClass] = (countsByClass[b.serviceClass] || 0) + 1;
    }
    return {
      totalBuses: this.buses.size,
      activeRoutes: this.activeRoutes.size,
      totalRoutes: this.catalog.routes.length,
      totalStops: this.catalog.stops.length,
      initialSweepDone: this.initialSweepDone,
      lastSweepAt: this.lastSweepAt,
      connectedSockets: this.sockets.filter((s) => s.connected).length,
      countsByClass,
    };
  }
}
