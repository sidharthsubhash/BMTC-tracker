import WebSocket from 'ws';

const ZOPHOP_CRTS_CONFIG_URL =
  'https://production.zophop.com/configuration/crts/live/v2/cities/bengaluru?meta=' +
  encodeURIComponent(
    JSON.stringify({
      androidModel: 'generic-client',
      androidVersionCode: 1,
      city: 'bengaluru',
      language: 'en',
      osVersion: 35,
    })
  );

export async function fetchCrtsConfig() {
  try {
    const res = await fetch(ZOPHOP_CRTS_CONFIG_URL, {
      headers: { 'User-Agent': 'okhttp/4.9.3' },
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.connection?.baseUrl && data?.connection?.path) {
        return data.connection;
      }
    }
  } catch (err) {
    console.warn('[crts] Failed to fetch CRTS config, using fallback:', err.message);
  }
  return {
    baseUrl: 'https://crtslb.chalo.com',
    path: '/products/live/partitions/0',
    pingInterval: 25000,
    timeout: 20000,
  };
}

function extractCookies(headers) {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [];
  if (raw.length > 0) {
    return raw.map((c) => c.split(';')[0]).join('; ');
  }
  const single = headers.get('set-cookie');
  if (!single) return '';
  return single
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(';')[0].trim())
    .join('; ');
}

export class CrtsSocketConnection {
  constructor(config, id = 0) {
    this.config = config;
    this.id = id;
    this.ws = null;
    this.connected = false;
    this.connecting = null;
    this.pingTimer = null;
    this.reqCounter = 0;
    this.pendingOnce = new Map(); // requestId -> { resolve, reject, timer }
    this.subscriptions = new Map(); // ref -> Set<callback>
    this.onMessageCallback = null;
    this.closedByUser = false;
  }

  async connect() {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;

    this.closedByUser = false;
    this.connecting = this._doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _doConnect() {
    const baseUrl = this.config.baseUrl.replace(/\/$/, '');
    const sockPath = this.config.path.replace(/\/$/, '');
    const pollUrl = `${baseUrl}${sockPath}/?EIO=3&transport=polling&t=${Date.now()}`;

    const res = await fetch(pollUrl, {
      headers: { 'User-Agent': 'okhttp/4.9.3' },
    });
    if (!res.ok) {
      throw new Error(`CRTS handshake HTTP ${res.status}`);
    }

    const cookieHeader = extractCookies(res.headers);
    const body = await res.text();
    const openMatch = body.match(/\d+:0(\{.*?\})(?:\d+:|$)/);
    if (!openMatch) {
      throw new Error(`Unexpected EIO3 handshake: ${body.slice(0, 120)}`);
    }

    const handshake = JSON.parse(openMatch[1]);
    const sid = handshake.sid;
    const pingInterval = handshake.pingInterval || 25000;

    const wsBase = baseUrl.replace(/^http/i, 'ws');
    const wsUrl = `${wsBase}${sockPath}/?EIO=3&transport=websocket&sid=${encodeURIComponent(sid)}`;

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: {
          'User-Agent': 'okhttp/4.9.3',
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        handshakeTimeout: 15000,
      });

      this.ws = ws;
      let upgraded = false;

      const timeout = setTimeout(() => {
        if (!upgraded) {
          ws.terminate();
          reject(new Error('CRTS WS probe timeout'));
        }
      }, 15000);

      ws.on('open', () => {
        ws.send('2probe');
      });

      ws.on('message', (raw) => {
        const msg = raw.toString();
        if (!upgraded) {
          if (msg === '3probe') {
            ws.send('5');
            upgraded = true;
            this.connected = true;
            clearTimeout(timeout);
            this._startHeartbeat(pingInterval);
            // Re-subscribe active continuous refs on reconnect
            for (const ref of this.subscriptions.keys()) {
              this._emit('subscribe', {
                requestId: `sub-${++this.reqCounter}`,
                ref,
              });
            }
            resolve();
          }
          return;
        }
        this._handlePacket(msg);
      });

      ws.on('error', (err) => {
        clearTimeout(timeout);
        if (!upgraded) {
          reject(err);
        }
      });

      ws.on('close', () => {
        clearTimeout(timeout);
        this.connected = false;
        this._stopHeartbeat();
        for (const [, p] of this.pendingOnce) {
          clearTimeout(p.timer);
          p.resolve(null);
        }
        this.pendingOnce.clear();
        if (!upgraded) {
          reject(new Error('CRTS WS closed before upgrade'));
        }
      });
    });
  }

  _startHeartbeat(intervalMs) {
    this._stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send('2');
      }
    }, Math.min(intervalMs, 20000));
  }

  _stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _handlePacket(pkt) {
    if (pkt === '3' || pkt === '40' || pkt === '6') return;
    if (pkt === '2') {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send('3');
      return;
    }
    if (!pkt.startsWith('42')) return;

    try {
      const [event, payloadStr] = JSON.parse(pkt.slice(2));
      if (event !== 'message') return;
      const msg = typeof payloadStr === 'string' ? JSON.parse(payloadStr) : payloadStr;
      if (!msg) return;

      if (msg.requestId && this.pendingOnce.has(msg.requestId)) {
        const entry = this.pendingOnce.get(msg.requestId);
        this.pendingOnce.delete(msg.requestId);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }

      if (msg.ref && this.subscriptions.has(msg.ref)) {
        for (const cb of this.subscriptions.get(msg.ref)) {
          cb(msg);
        }
      }

      if (this.onMessageCallback) {
        this.onMessageCallback(msg);
      }
    } catch {
      // Ignore malformed packet
    }
  }

  _emit(eventName, obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const pkt = '42' + JSON.stringify([eventName, JSON.stringify(obj)]);
    this.ws.send(pkt);
    return true;
  }

  async queryBatch(refs, timeoutMs = 6000) {
    if (!refs.length) return [];
    await this.connect();

    const promises = refs.map((ref) => {
      const requestId = `q-${this.id}-${++this.reqCounter}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingOnce.delete(requestId);
          resolve(null);
        }, timeoutMs);
        this.pendingOnce.set(requestId, { resolve, timer });
        const ok = this._emit('once', { requestId, ref });
        if (!ok) {
          clearTimeout(timer);
          this.pendingOnce.delete(requestId);
          resolve(null);
        }
      });
    });

    return Promise.all(promises);
  }

  async subscribe(ref, callback) {
    await this.connect();
    let set = this.subscriptions.get(ref);
    const isNew = !set;
    if (!set) {
      set = new Set();
      this.subscriptions.set(ref, set);
    }
    set.add(callback);
    if (isNew) {
      this._emit('subscribe', {
        requestId: `sub-${++this.reqCounter}`,
        ref,
      });
    }
  }

  unsubscribe(ref, callback) {
    const set = this.subscriptions.get(ref);
    if (!set) return;
    set.delete(callback);
    if (set.size === 0) {
      this.subscriptions.delete(ref);
      this._emit('unsubscribe', {
        requestId: `unsub-${++this.reqCounter}`,
        ref,
      });
    }
  }

  close() {
    this.closedByUser = true;
    this._stopHeartbeat();
    this.ws?.close();
  }
}
