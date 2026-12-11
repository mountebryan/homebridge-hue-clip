'use strict';

const fs = require('fs');
const path = require('path');
const { HueClient } = require('./hueClient');
const { HANDLERS, cleanName } = require('./services');

const PLUGIN_NAME = 'homebridge-hue-clip';
const PLATFORM_NAME = 'HueClip';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SENSOR_TYPES = new Set(['motion', 'temperature', 'light_level', 'contact']);

class HueClipPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.config = {
      includeSensors: true,
      includeButtons: true,
      includeRooms: false,
      includeScenes: true,
      exclude: [],
      refreshInterval: 300,
      ...(config || {}),
    };
    this.cached = new Map(); // UUID -> PlatformAccessory restored from cache
    this.handlers = new Map(); // Hue resource id -> handler
    this.connectivity = new Map(); // zigbee_connectivity id -> handlers
    this.excluded = new Set((this.config.exclude || []).map((s) => String(s).toLowerCase().trim()));

    api.on('didFinishLaunching', () => {
      this.start().catch((e) => this.log.error('Startup failed:', e.message));
    });
    api.on('shutdown', () => {
      clearInterval(this.refreshTimer);
      if (this.client) this.client.close();
    });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  // ---------------------------------------------------------------- startup

  async start() {
    const host = await this.resolveHost();
    const appKey = await this.resolveAppKey(host);
    this.client = new HueClient({ host, appKey, log: this.log });

    for (;;) {
      try {
        await this.sync();
        break;
      } catch (e) {
        if (e.statusCode === 403 || e.statusCode === 401) {
          this.log.error('The bridge rejected the application key. Remove "appKey" from the config (and the');
          this.log.error(`stored key in ${this.storagePath()}) and restart Homebridge to pair again.`);
          return;
        }
        this.log.warn(`Could not reach the Hue bridge at ${host} (${e.message}), retrying in 15s.`);
        await sleep(15000);
      }
    }

    let streamWasUp = false;
    this.client.on('event', (type, item) => this.onEvent(type, item));
    this.client.on('connected', () => {
      this.log.info('Connected to the Hue event stream.');
      if (streamWasUp) this.scheduleSync(500); // catch up on anything we missed
      streamWasUp = true;
    });
    this.client.on('disconnected', (reason) => this.log.warn(`Hue event stream disconnected (${reason}), reconnecting...`));
    this.client.startEventStream();

    const interval = Number(this.config.refreshInterval);
    if (interval > 0) {
      this.refreshTimer = setInterval(() => this.scheduleSync(0), Math.max(30, interval) * 1000);
    }
  }

  async resolveHost() {
    if (this.config.host) return this.config.host;
    for (;;) {
      try {
        const bridges = await HueClient.discover();
        if (bridges.length) {
          const host = bridges[0].internalipaddress;
          this.log.info(`Discovered Hue bridge at ${host}. Set "host" in the config to skip discovery.`);
          if (bridges.length > 1) {
            this.log.warn(`Found ${bridges.length} bridges: ${bridges.map((b) => b.internalipaddress).join(', ')}.`
              + ' Using the first. Add one platform entry per bridge with "host" set to use the others.');
          }
          return host;
        }
        this.log.warn('No Hue bridge found on the network. Set "host" in the config. Retrying in 60s.');
      } catch (e) {
        this.log.warn(`Bridge discovery failed (${e.message}). Set "host" in the config. Retrying in 60s.`);
      }
      await sleep(60000);
    }
  }

  storagePath() {
    return path.join(this.api.user.storagePath(), 'hue-clip-keys.json');
  }

  readKeys() {
    try {
      return JSON.parse(fs.readFileSync(this.storagePath(), 'utf8'));
    } catch (e) {
      return {};
    }
  }

  async resolveAppKey(host) {
    if (this.config.appKey) return this.config.appKey;
    const stored = this.readKeys()[host];
    if (stored) return stored;

    this.log.warn('==============================================================');
    this.log.warn(`  Press the LINK BUTTON on your Hue bridge (${host}) to pair.`);
    this.log.warn('==============================================================');
    let tries = 0;
    for (;;) {
      try {
        const key = await HueClient.pair(host);
        if (key) {
          const keys = this.readKeys();
          keys[host] = key;
          fs.writeFileSync(this.storagePath(), JSON.stringify(keys, null, 2), { mode: 0o600 });
          this.log.info(`Paired with the Hue bridge. Key saved to ${this.storagePath()}.`);
          this.log.info(`(Optional) add  "appKey": "${key}"  to the config to keep it with your settings.`);
          return key;
        }
      } catch (e) {
        this.log.warn(`Pairing attempt failed: ${e.message}`);
      }
      if (++tries % 10 === 0) this.log.warn('Still waiting for the link button on the Hue bridge to be pressed...');
      await sleep(3000);
    }
  }

  // ------------------------------------------------------------------ sync

  isExcluded(...keys) {
    return keys.some((k) => k && this.excluded.has(String(k).toLowerCase().trim()));
  }

  includeResource(r) {
    if (r.type === 'light') return true;
    if (SENSOR_TYPES.has(r.type)) return this.config.includeSensors !== false;
    if (r.type === 'button') return this.config.includeButtons !== false;
    if (r.type === 'device_power') return !!(r.power_state && typeof r.power_state.battery_level === 'number');
    return false;
  }

  /** Work out which accessories should exist from the bridge's full resource list. */
  buildSpecs(resources) {
    const { Categories } = this.api.hap;
    const byId = new Map(resources.map((r) => [r.id, r]));
    const uuid = (s) => this.api.hap.uuid.generate(`hue-clip:${s}`);
    const specs = [];

    for (const dev of resources.filter((r) => r.type === 'device')) {
      const refs = dev.services || [];
      if (refs.some((s) => s.rtype === 'bridge')) continue;
      const name = (dev.metadata && dev.metadata.name) || 'Hue device';
      if (this.isExcluded(name, dev.id)) continue;

      const res = refs.map((s) => byId.get(s.rid)).filter((r) => r && this.includeResource(r));
      if (!res.some((r) => r.type !== 'device_power')) continue;

      const pd = dev.product_data || {};
      const category = res.some((r) => r.type === 'light')
        ? Categories.LIGHTBULB
        : res.some((r) => r.type === 'button')
          ? Categories.PROGRAMMABLE_SWITCH
          : Categories.SENSOR;
      const conn = refs.find((s) => s.rtype === 'zigbee_connectivity');
      specs.push({
        uuid: uuid(`device:${dev.id}`),
        name,
        category,
        resources: res,
        connectivity: conn && byId.get(conn.rid),
        info: {
          manufacturer: pd.manufacturer_name || 'Signify',
          model: pd.product_name || pd.model_id || 'Hue',
          serial: dev.id,
          firmware: pd.software_version,
        },
      });
    }

    if (this.config.includeRooms) {
      for (const group of resources.filter((r) => r.type === 'room' || r.type === 'zone')) {
        const name = (group.metadata && group.metadata.name) || group.type;
        if (this.isExcluded(name, group.id)) continue;
        const ref = (group.services || []).find((s) => s.rtype === 'grouped_light');
        const gl = ref && byId.get(ref.rid);
        if (!gl) continue;
        specs.push({
          uuid: uuid(`group:${group.id}`),
          name: `${name} Lights`,
          category: Categories.LIGHTBULB,
          resources: [gl],
          info: { manufacturer: 'Signify', model: group.type === 'room' ? 'Hue Room' : 'Hue Zone', serial: group.id },
        });
      }
    }

    if (this.config.includeScenes) {
      const byGroup = new Map();
      for (const scene of resources.filter((r) => r.type === 'scene' || r.type === 'smart_scene')) {
        const gid = scene.group && scene.group.rid;
        const sname = scene.metadata && scene.metadata.name;
        if (!gid || this.isExcluded(sname, scene.id)) continue;
        if (!byGroup.has(gid)) byGroup.set(gid, []);
        byGroup.get(gid).push(scene);
      }
      for (const [gid, scenes] of byGroup) {
        const group = byId.get(gid);
        const gname = (group && group.metadata && group.metadata.name) || 'Hue';
        if (this.isExcluded(gname, gid)) continue;
        const glRef = group && (group.services || []).find((s) => s.rtype === 'grouped_light');
        specs.push({
          uuid: uuid(`scenes:${gid}`),
          name: `${gname} Scenes`,
          category: Categories.SWITCH,
          resources: scenes.sort((a, b) => ((a.metadata && a.metadata.name) || '').localeCompare((b.metadata && b.metadata.name) || '')),
          ctx: { groupedLightId: glRef && glRef.rid },
          info: { manufacturer: 'Signify', model: 'Hue Scenes', serial: gid },
        });
      }
    }

    return specs;
  }

  async sync() {
    const resources = await this.client.getAll();
    const specs = this.buildSpecs(resources);
    const handlers = new Map();
    const connectivity = new Map();
    const toRegister = [];
    const keep = new Set();

    for (const spec of specs) {
      keep.add(spec.uuid);
      let acc = this.cached.get(spec.uuid);
      if (!acc) {
        acc = new this.api.platformAccessory(cleanName(spec.name), spec.uuid, spec.category);
        this.cached.set(spec.uuid, acc);
        toRegister.push(acc);
        this.log.info(`Adding ${spec.name}`);
      }
      const accHandlers = this.setupAccessory(acc, spec);
      for (const h of accHandlers) handlers.set(h.rid, h);
      if (spec.connectivity) {
        connectivity.set(spec.connectivity.id, accHandlers);
        const ok = spec.connectivity.status === 'connected';
        accHandlers.forEach((h) => h.setReachable(ok));
      }
    }

    if (toRegister.length) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister);

    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      stale.forEach((a) => {
        this.log.info(`Removing ${a.displayName}`);
        this.cached.delete(a.UUID);
      });
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }

    this.handlers = handlers;
    this.connectivity = connectivity;
    this.log.debug(`Synced ${specs.length} accessories, ${handlers.size} services.`);
  }

  setupAccessory(acc, spec) {
    const { Service: S, Characteristic: C } = this.api.hap;
    acc.context.hueId = spec.info.serial;

    const info = acc.getService(S.AccessoryInformation);
    info
      .setCharacteristic(C.Manufacturer, spec.info.manufacturer)
      .setCharacteristic(C.Model, spec.info.model)
      .setCharacteristic(C.SerialNumber, spec.info.serial);
    const fw = /\d+(\.\d+){0,2}/.exec(spec.info.firmware || '');
    if (fw) info.setCharacteristic(C.FirmwareRevision, fw[0]);

    const keepServices = new Set([info]);
    if (spec.resources.some((r) => r.type === 'button')) {
      const label = acc.getService(S.ServiceLabel) || acc.addService(S.ServiceLabel);
      label.setCharacteristic(C.ServiceLabelNamespace, C.ServiceLabelNamespace.ARABIC_NUMERALS);
      keepServices.add(label);
    }

    const order = ['light', 'grouped_light', 'scene', 'smart_scene', 'button', 'motion', 'contact', 'temperature', 'light_level', 'device_power'];
    const sorted = [...spec.resources].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));

    const result = [];
    for (const r of sorted) {
      const Handler = HANDLERS[r.type];
      if (!Handler) continue;
      const h = new Handler(this, acc, r, { name: spec.name.replace(/ (Lights|Scenes)$/, ''), ...(spec.ctx || {}) });
      try {
        h.setup();
      } catch (e) {
        this.log.error(`[${spec.name}] Could not set up ${r.type}: ${e.message}`);
        continue;
      }
      h.services.forEach((s) => keepServices.add(s));
      result.push(h);
    }

    for (const s of [...acc.services]) {
      if (!keepServices.has(s)) acc.removeService(s);
    }
    return result;
  }

  scheduleSync(delay) {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.sync().catch((e) => this.log.warn(`Refresh from the Hue bridge failed: ${e.message}`));
    }, delay);
  }

  // ---------------------------------------------------------------- events

  onEvent(type, item) {
    if (type === 'update') {
      if (item.type === 'zigbee_connectivity') {
        const hs = this.connectivity.get(item.id);
        if (hs && item.status) {
          const ok = item.status === 'connected';
          if (hs.length && hs[0].reachable !== ok) {
            this.log.info(`${hs[0].accessory.displayName} is ${ok ? 'reachable again' : 'unreachable'}.`);
          }
          hs.forEach((h) => h.setReachable(ok));
        }
        return;
      }
      const h = this.handlers.get(item.id);
      if (h) h.merge(item);
      else if (item.type === 'device' || item.type === 'room' || item.type === 'zone') this.scheduleSync(2000); // renamed / moved
    } else if (type === 'add' || type === 'delete') {
      this.scheduleSync(3000);
    }
  }
}

module.exports = { HueClipPlatform, PLATFORM_NAME, PLUGIN_NAME };
