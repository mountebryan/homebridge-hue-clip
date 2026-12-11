'use strict';

const { hsToXy, xyToHs, clamp } = require('./color');
const { deepMerge } = require('./hueClient');

/** HomeKit names must start and end with a letter or number. */
function cleanName(name, fallback = 'Hue') {
  let n = String(name || '')
    .replace(/[^\p{L}\p{N}\s'’,.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  n = n.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '');
  return n || fallback;
}

function dropCharacteristic(service, C) {
  if (service.testCharacteristic(C)) service.removeCharacteristic(service.getCharacteristic(C));
}

/**
 * One Hue resource (light, motion, button, ...) mapped onto one HomeKit service.
 * `ctx` is { name } — the parent device/room name.
 */
class BaseHandler {
  constructor(platform, accessory, resource, ctx) {
    this.platform = platform;
    this.hap = platform.api.hap;
    this.accessory = accessory;
    this.rid = resource.id;
    this.rtype = resource.type;
    this.state = deepMerge({}, resource);
    this.ctx = ctx;
    this.reachable = true;
    this.services = [];
  }

  get log() {
    return this.platform.log;
  }

  get C() {
    return this.hap.Characteristic;
  }

  get S() {
    return this.hap.Service;
  }

  /** Get or create this handler's HomeKit service (subtype = Hue resource id). */
  service(type, name) {
    let s = this.accessory.getServiceById(type, this.rid);
    if (!s) {
      s = this.accessory.addService(type, name, this.rid);
      // Only set the shown name on creation so renames in the Home app stick.
      if (!s.testCharacteristic(this.C.ConfiguredName)) s.addOptionalCharacteristic(this.C.ConfiguredName);
      s.setCharacteristic(this.C.ConfiguredName, name);
    }
    this.services.push(s);
    return s;
  }

  /** Apply a (partial) resource update from the bridge. */
  merge(data) {
    deepMerge(this.state, data);
    this.refresh();
  }

  setReachable(ok) {
    this.reachable = ok;
  }

  /** Make HomeKit show "No Response" when the bridge says the device is unreachable. */
  guard(value) {
    if (!this.reachable) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return value;
  }

  async send(body, rtype = this.rtype, rid = this.rid) {
    try {
      await this.platform.client.put(rtype, rid, body);
    } catch (e) {
      this.log.error(`[${this.accessory.displayName}] Failed to update ${rtype}: ${e.message}`);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  setup() {}

  refresh() {}
}

/** Works for both `light` and `grouped_light` (rooms/zones). */
class LightHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    const name = cleanName((this.state.metadata && this.state.metadata.name) || this.ctx.name);
    const s = (this.svc = this.service(S.Lightbulb, name));

    s.getCharacteristic(C.On)
      .onGet(() => this.guard(this.on))
      .onSet(async (v) => {
        this.state.on = { on: !!v };
        await this.send({ on: { on: !!v } });
      });

    this.hasDim = !!(this.state.dimming && typeof this.state.dimming.brightness === 'number');
    if (this.hasDim) {
      s.getCharacteristic(C.Brightness)
        .onGet(() => this.guard(this.brightness))
        .onSet(async (v) => {
          const b = clamp(Number(v), 1, 100);
          this.state.dimming.brightness = b;
          await this.send({ dimming: { brightness: b } });
        });
    } else {
      dropCharacteristic(s, C.Brightness);
    }

    const ct = this.state.color_temperature;
    this.ctSchema = ct && ct.mirek_schema && ct.mirek_schema.mirek_minimum ? ct.mirek_schema : null;
    if (this.ctSchema) {
      const { mirek_minimum: min, mirek_maximum: max } = this.ctSchema;
      const ctChar = s.getCharacteristic(C.ColorTemperature);
      // Move the current value into range first, or HAP warns when narrowing the props.
      ctChar.updateValue(clamp(Number(ctChar.value) || min, min, max));
      ctChar
        .setProps({ minValue: min, maxValue: max })
        .onGet(() => this.guard(this.mirek))
        .onSet(async (v) => {
          const m = clamp(Math.round(Number(v)), min, max);
          this.state.color_temperature.mirek = m;
          this.state.color_temperature.mirek_valid = true;
          await this.send({ color_temperature: { mirek: m } });
        });
    } else {
      dropCharacteristic(s, C.ColorTemperature);
    }

    this.hasColor = !!(this.state.color && this.state.color.xy);
    if (this.hasColor) {
      s.getCharacteristic(C.Hue)
        .onGet(() => this.guard(this.hs.h))
        .onSet((v) => this.queueColor('h', Number(v)));
      s.getCharacteristic(C.Saturation)
        .onGet(() => this.guard(this.hs.s))
        .onSet((v) => this.queueColor('s', Number(v)));
    } else {
      dropCharacteristic(s, C.Hue);
      dropCharacteristic(s, C.Saturation);
    }

    this.refresh();
  }

  get on() {
    return !!(this.state.on && this.state.on.on);
  }

  get brightness() {
    const b = this.state.dimming ? this.state.dimming.brightness : 100;
    return clamp(Math.round(b || 0), 1, 100);
  }

  get mirek() {
    const ct = this.state.color_temperature || {};
    if (typeof ct.mirek === 'number') this.lastMirek = ct.mirek;
    const { mirek_minimum: min, mirek_maximum: max } = this.ctSchema;
    return clamp(this.lastMirek || min, min, max);
  }

  get hs() {
    const xy = this.state.color && this.state.color.xy;
    return xy ? xyToHs(xy.x, xy.y) : { h: 0, s: 0 };
  }

  /** HomeKit sets hue and saturation separately; batch them into one xy command. */
  queueColor(key, value) {
    this.pendingColor = this.pendingColor || {};
    this.pendingColor[key] = value;
    if (!this.pendingPromise) {
      this.pendingPromise = new Promise((r) => setTimeout(r, 50)).then(() => {
        const cur = this.hs;
        const pending = this.pendingColor;
        this.pendingColor = null;
        this.pendingPromise = null;
        const xy = hsToXy(pending.h !== undefined ? pending.h : cur.h, pending.s !== undefined ? pending.s : cur.s);
        this.state.color.xy = xy;
        if (this.state.color_temperature) this.state.color_temperature.mirek_valid = false;
        return this.send({ color: { xy } });
      });
    }
    return this.pendingPromise;
  }

  refresh() {
    const { C } = this;
    const s = this.svc;
    s.updateCharacteristic(C.On, this.on);
    if (this.hasDim) s.updateCharacteristic(C.Brightness, this.brightness);
    const ct = this.state.color_temperature;
    if (this.ctSchema && ct && ct.mirek_valid !== false && typeof ct.mirek === 'number') {
      s.updateCharacteristic(C.ColorTemperature, this.mirek);
    }
    if (this.hasColor) {
      const { h, s: sat } = this.hs;
      s.updateCharacteristic(C.Hue, h);
      s.updateCharacteristic(C.Saturation, sat);
    }
  }
}

class MotionHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.MotionSensor, cleanName(`${this.ctx.name} Motion`));
    this.svc.getCharacteristic(C.MotionDetected).onGet(() => this.guard(this.value));
    this.svc.getCharacteristic(C.StatusActive).onGet(() => this.state.enabled !== false);
    this.refresh();
  }

  get value() {
    const m = this.state.motion || {};
    return !!(m.motion_report ? m.motion_report.motion : m.motion);
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.MotionDetected, this.value);
    this.svc.updateCharacteristic(this.C.StatusActive, this.state.enabled !== false);
  }
}

class TemperatureHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.TemperatureSensor, cleanName(`${this.ctx.name} Temperature`));
    this.svc
      .getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100 })
      .onGet(() => this.guard(this.value));
    this.refresh();
  }

  get value() {
    const t = this.state.temperature || {};
    const v = t.temperature_report ? t.temperature_report.temperature : t.temperature;
    return typeof v === 'number' ? Number(v.toFixed(1)) : 0;
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.CurrentTemperature, this.value);
  }
}

class LightLevelHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.LightSensor, cleanName(`${this.ctx.name} Light Level`));
    this.svc.getCharacteristic(C.CurrentAmbientLightLevel).onGet(() => this.guard(this.value));
    this.refresh();
  }

  get value() {
    const l = this.state.light || {};
    const v = l.light_level_report ? l.light_level_report.light_level : l.light_level;
    // Hue reports 10000 * log10(lux) + 1
    const lux = typeof v === 'number' && v > 0 ? Math.pow(10, (v - 1) / 10000) : 0.0001;
    return clamp(Math.round(lux * 100) / 100, 0.0001, 100000);
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.CurrentAmbientLightLevel, this.value);
  }
}

class ContactHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.ContactSensor, cleanName(`${this.ctx.name} Contact`));
    this.svc.getCharacteristic(C.ContactSensorState).onGet(() => this.guard(this.value));
    this.refresh();
  }

  get value() {
    const r = this.state.contact_report || {};
    const C = this.C.ContactSensorState;
    return r.state === 'no_contact' ? C.CONTACT_NOT_DETECTED : C.CONTACT_DETECTED;
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.ContactSensorState, this.value);
  }
}

class BatteryHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.Battery || S.BatteryService, cleanName(`${this.ctx.name} Battery`));
    this.svc.getCharacteristic(C.BatteryLevel).onGet(() => this.level);
    this.svc.getCharacteristic(C.StatusLowBattery).onGet(() => this.low);
    this.svc.setCharacteristic(C.ChargingState, C.ChargingState.NOT_CHARGEABLE);
    this.refresh();
  }

  get level() {
    const p = this.state.power_state || {};
    return clamp(Math.round(p.battery_level || 0), 0, 100);
  }

  get low() {
    const p = this.state.power_state || {};
    const L = this.C.StatusLowBattery;
    return p.battery_state === 'low' || p.battery_state === 'critical' ? L.BATTERY_LEVEL_LOW : L.BATTERY_LEVEL_NORMAL;
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.BatteryLevel, this.level);
    this.svc.updateCharacteristic(this.C.StatusLowBattery, this.low);
  }
}

/** Dimmer switch / Tap / Smart button buttons → stateless programmable switches. */
class ButtonHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.index = (this.state.metadata && this.state.metadata.control_id) || 1;
    this.svc = this.service(S.StatelessProgrammableSwitch, cleanName(`${this.ctx.name} Button ${this.index}`));
    const E = C.ProgrammableSwitchEvent;
    this.svc
      .getCharacteristic(E)
      .setProps({ validValues: [E.SINGLE_PRESS, E.LONG_PRESS] })
      .onGet(() => null);
    this.svc.setCharacteristic(C.ServiceLabelIndex, this.index);
  }

  merge(data) {
    deepMerge(this.state, data);
    const b = data.button || {};
    const event = (b.button_report && b.button_report.event) || b.last_event;
    const E = this.C.ProgrammableSwitchEvent;
    const value = { short_release: E.SINGLE_PRESS, long_press: E.LONG_PRESS }[event];
    if (value === undefined) return;
    this.log.debug(`[${this.accessory.displayName}] Button ${this.index}: ${event}`);
    const c = this.svc.getCharacteristic(E);
    if (typeof c.sendEventNotification === 'function') c.sendEventNotification(value);
    else c.updateValue(value);
  }
}

/**
 * Scene or smart scene (natural light) → switch.
 * On = the scene is currently active. Turning it on recalls the scene; turning it off
 * deactivates a smart scene, or switches off the room/zone a regular scene belongs to.
 */
class SceneHandler extends BaseHandler {
  setup() {
    const { C, S } = this;
    this.svc = this.service(S.Switch, cleanName(this.state.metadata && this.state.metadata.name, 'Scene'));
    this.svc
      .getCharacteristic(C.On)
      .onGet(() => this.active)
      .onSet(async (v) => {
        const smart = this.rtype === 'smart_scene';
        if (v) {
          await this.send({ recall: { action: smart ? 'activate' : 'active' } });
          if (smart) this.state.state = 'active';
          else if (this.state.status) this.state.status.active = 'static';
          // Older bridge firmware doesn't report scene status: behave like a momentary button.
          if (!this.hasStatus) setTimeout(() => this.svc.updateCharacteristic(C.On, false), 1000);
        } else if (smart) {
          this.state.state = 'inactive';
          await this.send({ recall: { action: 'deactivate' } });
        } else if (this.ctx.groupedLightId) {
          if (this.state.status) this.state.status.active = 'inactive';
          await this.send({ on: { on: false } }, 'grouped_light', this.ctx.groupedLightId);
        }
      });
    this.refresh();
  }

  get hasStatus() {
    if (this.rtype === 'smart_scene') return typeof this.state.state === 'string';
    return !!(this.state.status && this.state.status.active);
  }

  get active() {
    if (this.rtype === 'smart_scene') return this.state.state === 'active';
    const a = this.state.status && this.state.status.active;
    return !!a && a !== 'inactive';
  }

  refresh() {
    this.svc.updateCharacteristic(this.C.On, this.active);
  }
}

const HANDLERS = {
  light: LightHandler,
  grouped_light: LightHandler,
  motion: MotionHandler,
  temperature: TemperatureHandler,
  light_level: LightLevelHandler,
  contact: ContactHandler,
  device_power: BatteryHandler,
  button: ButtonHandler,
  scene: SceneHandler,
  smart_scene: SceneHandler,
};

module.exports = { HANDLERS, cleanName };
