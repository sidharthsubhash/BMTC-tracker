import express from 'express';
import cors from 'cors';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BmtcCatalog } from './bmtcCatalog.js';
import { LiveBusManager } from './liveBusManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);

const app = express();
app.use(cors());
app.use(compression());
app.use(express.json());

const catalog = new BmtcCatalog();
const liveManager = new LiveBusManager(catalog);

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ...liveManager.getStats() });
});

app.get('/api/buses', (req, res) => {
  let bbox = null;
  if (typeof req.query.bbox === 'string') {
    const parts = req.query.bbox.split(',').map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) bbox = parts;
  }
  const serviceClass = typeof req.query.class === 'string' ? req.query.class : 'ALL';
  const routeIds =
    typeof req.query.routes === 'string' && req.query.routes.trim()
      ? req.query.routes.split(',').map((s) => s.trim()).filter(Boolean)
      : null;

  const buses = liveManager.getBuses({ bbox, serviceClass, routeIds });
  res.json({
    stats: liveManager.getStats(),
    buses,
  });
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent('hello', { stats: liveManager.getStats() });

  const unsubscribe = liveManager.onUpdate((payload) => {
    if (payload.type === 'delta' && payload.buses?.length) {
      sendEvent('delta', {
        buses: payload.buses,
        stats: liveManager.getStats(),
      });
    } else if (payload.type === 'snapshot') {
      sendEvent('snapshot', { stats: liveManager.getStats() });
    }
  });

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

app.get('/api/search', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  if (q.trim().length < 1) {
    return res.json({ routes: [], stops: [] });
  }
  const routes = catalog.searchRoutes(q, 24).map((r) => ({
    ...r,
    liveCount: liveManager.getRouteBuses(r.routeId).length,
  }));
  const stops = catalog.searchStops(q, 20);
  res.json({ routes, stops });
});

app.get('/api/routes/:routeId', async (req, res) => {
  try {
    const { routeId } = req.params;
    liveManager.prioritizeRoutes([routeId], 90_000);

    const [details] = await Promise.all([
      catalog.getRouteDetails(routeId),
      liveManager._queryRoutesDistributed([routeId]),
    ]);

    if (!details) {
      return res.status(404).json({ error: 'Route not found' });
    }

    const buses = liveManager.getRouteBuses(routeId);
    res.json({ route: details, buses });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stops/nearby', (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const radius = Math.min(5000, Math.max(200, Number(req.query.radius || 1200)));
  const limit = Math.min(80, Math.max(5, Number(req.query.limit || 45)));

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: 'Valid lat and lon required' });
  }

  const stops = catalog.findNearbyStops(lat, lon, radius, limit);
  res.json({ stops });
});

app.get('/api/stops/:stopId/live', async (req, res) => {
  try {
    const { stopId } = req.params;
    const stop = catalog.getStop(stopId);
    if (!stop) {
      return res.status(404).json({ error: 'Stop not found' });
    }

    // 1. Scheduled routes at this stop
    let scheduled = [];
    try {
      scheduled = await catalog.getStopScheduledTrips(stopId);
    } catch (err) {
      console.warn(`[api] stopdetails failed for ${stopId}:`, err.message);
    }

    const servingRouteIds = [];
    const seenRoutes = new Set();
    const routesMeta = [];
    for (const entry of scheduled) {
      const rid = entry?.trip?.route_id;
      if (!rid || seenRoutes.has(rid)) continue;
      seenRoutes.add(rid);
      servingRouteIds.push(rid);
      const r = catalog.getRoute(rid);
      if (r) {
        routesMeta.push({
          ...r,
          liveCount: liveManager.getRouteBuses(rid).length,
        });
      }
    }

    // Prioritize polling all routes serving this stop
    liveManager.prioritizeRoutes(servingRouteIds.slice(0, 40), 90_000);

    // 2. Query official CRTS ETAs for routes serving this stop + refresh their live locations
    const [crtsArrivals] = await Promise.all([
      liveManager.fetchStopEtas(stopId, servingRouteIds),
      servingRouteIds.length ? liveManager._queryRoutesDistributed(servingRouteIds.slice(0, 30)) : Promise.resolve([]),
    ]);

    // 3. Also look for buses whose nextStopId matches this stop or on serving routes within 6km
    const arrivalMap = new Map();
    for (const a of crtsArrivals) {
      arrivalMap.set(a.id, a);
    }

    for (const rid of servingRouteIds) {
      const rBuses = liveManager.getRouteBuses(rid);
      for (const b of rBuses) {
        if (arrivalMap.has(b.id)) {
          const existing = arrivalMap.get(b.id);
          existing.lat = b.lat;
          existing.lon = b.lon;
          existing.bearing = b.bearing;
          continue;
        }
        const dist = haversineMeters(b.lat, b.lon, stop.lat, stop.lon);
        if (b.nextStopId === stopId || dist <= 5000) {
          const estEtaSec =
            b.nextStopId === stopId && b.eta !== null && b.eta >= 0
              ? b.eta
              : Math.round(dist / 5.5); // ~20 km/h urban Bengaluru speed estimate
          arrivalMap.set(b.id, {
            id: b.id,
            vNo: b.vNo,
            routeId: b.routeId,
            routeName: b.routeName,
            serviceClass: b.serviceClass,
            destination: b.lastStop || b.directionStop,
            etaSec: estEtaSec,
            estimated: b.nextStopId !== stopId,
            isHalted: b.isHalted,
            distanceMeters: dist,
            lat: b.lat,
            lon: b.lon,
            bearing: b.bearing,
            ts: b.ts,
          });
        }
      }
    }

    const arrivals = Array.from(arrivalMap.values()).sort((a, b) => a.etaSec - b.etaSec);

    res.json({
      stop,
      arrivals: arrivals.slice(0, 35),
      servingRoutes: routesMeta.slice(0, 40),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/watch', (req, res) => {
  const routeIds = Array.isArray(req.body?.routeIds) ? req.body.routeIds : [];
  liveManager.prioritizeRoutes(routeIds.slice(0, 20), 120_000);
  res.json({ ok: true, watched: routeIds.length });
});

// Serve built frontend in production
const distDir = path.join(__dirname, '..', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

async function main() {
  await catalog.init();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[server] NammaPulse BMTC backend listening on http://localhost:${PORT}`);
  });
  await liveManager.start();
}

main().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
