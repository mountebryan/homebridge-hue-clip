'use strict';

const https = require('https');
const { EventEmitter } = require('events');

// Hue bridges serve HTTPS with a certificate signed by Signify's private CA, whose
// common name is the bridge ID rather than its IP, so normal verification fails.
// Traffic stays on the local network.
const bridgeAgent = new https.Agent({ keepAlive: true, maxSockets: 4, rejectUnauthorized: false });
const streamAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseHost(input) {
  const s = String(input).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return { hostname: s, port: 443 };
  return { hostname: m[1].replace(/^\[|\]$/g, ''), port: m[2] ? Number(m[2]) : 443 };
}

function httpsJson({ host, method = 'GET', path, headers = {}, body, agent, timeout = 10000 }) {
  const { hostname, port } = parseHost(host);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        hostname,
        port,
        method,
        path,
        agent,
        timeout,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json;
          try {
            json = data ? JSON.parse(data) : {};
          } catch (e) {
            const err = new Error(`HTTP ${res.statusCode}, invalid JSON from ${path}`);
            err.statusCode = res.statusCode;
            return reject(err);
          }
          if (res.statusCode >= 400) {
            const desc = Array.isArray(json.errors) && json.errors.length
              ? json.errors.map((e) => e.description).join('; ')
              : `HTTP ${res.statusCode}`;
            const err = new Error(desc);
            err.statusCode = res.statusCode;
            return reject(err);
          }
          resolve(json);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`Request to ${path} timed out`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (isPlainObject(v) && isPlainObject(target[k])) deepMerge(target[k], v);
    else target[k] = isPlainObject(v) ? deepMerge({}, v) : v;
  }
  return target;
}

/**
 * Minimal client for the Hue CLIP v2 API: REST + server-sent event stream.
 * Emits:
 *   'event'        (eventType, resourceData)   for every item in the event stream
 *   'connected'    when the event stream (re)connects
 *   'disconnected' (reason)
 */
class HueClient extends EventEmitter {
  constructor({ host, appKey, log }) {
    super();
    this.host = host;
    this.appKey = appKey;
    this.log = log;
    this.queue = [];
    this.pumping = false;
    this.lastSend = 0;
    this.minInterval = 100; // Hue recommends ~10 commands/s max
    this.backoff = 1000;
    this.closed = false;
  }

  request(method, path, body) {
    return httpsJson({
      host: this.host,
      method,
      path,
      body,
      agent: bridgeAgent,
      headers: { 'hue-application-key': this.appKey },
    });
  }

  async getAll() {
    const res = await this.request('GET', '/clip/v2/resource');
    return res.data || [];
  }

  /**
   * Queue a PUT. Commands to the same resource that are still waiting are merged,
   * so dragging a slider in the Home app doesn't flood the bridge.
   */
  put(type, id, body) {
    const key = `${type}/${id}`;
    let entry = this.queue.find((e) => e.key === key);
    if (entry) {
      if (body.color) delete entry.body.color_temperature;
      if (body.color_temperature) delete entry.body.color;
      deepMerge(entry.body, body);
    } else {
      entry = { key, type, id, body: deepMerge({}, body), waiters: [] };
      this.queue.push(entry);
    }
    const p = new Promise((resolve, reject) => entry.waiters.push({ resolve, reject }));
    this.pump();
    return p;
  }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const wait = this.lastSend + this.minInterval - Date.now();
        if (wait > 0) await sleep(wait);
        const entry = this.queue.shift();
        this.lastSend = Date.now();
        const path = `/clip/v2/resource/${entry.type}/${entry.id}`;
        try {
          let attempt = 0;
          for (;;) {
            try {
              await this.request('PUT', path, entry.body);
              break;
            } catch (e) {
              if (e.statusCode === 429 && attempt++ < 3) {
                await sleep(1000 * attempt);
                continue;
              }
              throw e;
            }
          }
          entry.waiters.forEach((w) => w.resolve());
        } catch (e) {
          entry.waiters.forEach((w) => w.reject(e));
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  startEventStream() {
    if (this.closed) return;
    const { hostname, port } = parseHost(this.host);
    let buf = '';
    let ended = false;
    const fail = (reason) => {
      if (ended) return;
      ended = true;
      if (this.closed) return;
      this.emit('disconnected', reason);
      const delay = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 60000);
      this.reconnectTimer = setTimeout(() => this.startEventStream(), delay);
    };

    const req = https.request(
      {
        hostname,
        port,
        method: 'GET',
        path: '/eventstream/clip/v2',
        agent: streamAgent,
        headers: { 'hue-application-key': this.appKey, Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return fail(`HTTP ${res.statusCode}`);
        }
        this.backoff = 1000;
        this.emit('connected');
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk.replace(/\r/g, '');
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            this.handleBlock(block);
          }
        });
        res.on('end', () => fail('stream closed by bridge'));
        res.on('error', (e) => fail(e.message));
      },
    );
    req.on('socket', (s) => s.setKeepAlive(true, 30000));
    req.on('error', (e) => fail(e.message));
    req.end();
    this.streamReq = req;
  }

  handleBlock(block) {
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('');
    if (!data) return;
    let events;
    try {
      events = JSON.parse(data);
    } catch (e) {
      this.log.debug('Ignoring unparsable event:', data.slice(0, 200));
      return;
    }
    for (const ev of Array.isArray(events) ? events : [events]) {
      for (const item of ev.data || []) this.emit('event', ev.type, item);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    if (this.streamReq) this.streamReq.destroy();
  }

  /** Find bridges via Signify's cloud discovery endpoint. */
  static async discover() {
    const res = await httpsJson({ host: 'discovery.meethue.com', path: '/' });
    return Array.isArray(res) ? res : [];
  }

  /**
   * Try to create an application key. Returns the key, or null if the link button
   * hasn't been pressed yet.
   */
  static async pair(host) {
    const res = await httpsJson({
      host,
      method: 'POST',
      path: '/api',
      agent: bridgeAgent,
      body: { devicetype: 'homebridge#hue-clip', generateclientkey: true },
    });
    const item = Array.isArray(res) ? res[0] : res;
    if (item && item.success && item.success.username) return item.success.username;
    if (item && item.error && item.error.type === 101) return null; // link button not pressed
    throw new Error((item && item.error && item.error.description) || 'Unexpected pairing response');
  }
}

module.exports = { HueClient, deepMerge };
