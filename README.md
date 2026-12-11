# homebridge-hue-clip

A Homebridge plugin that brings Philips Hue into Apple Home. It talks to the Hue bridge
over its **local** API (CLIP v2) and gets changes instantly from the bridge's event stream.
It needs no cloud and has no npm dependencies.

## What you get in Apple Home

| Hue | Apple Home |
| --- | --- |
| Lights | Lightbulbs with on/off, brightness, colour temperature and colour (whichever the bulb supports) |
| Rooms & zones *(optional)* | One light per room or zone, controlling the whole group |
| Scenes | Every scene from the Hue app (natural light scenes too) as a switch, grouped into one accessory per room or zone. The switch is on while that scene is active. Turn it on to set the scene; turn it off to switch the room off |
| Motion sensor | Motion, temperature and light level sensors, plus battery |
| Secure contact sensor | Contact sensor + battery |
| Dimmer switch / Tap / Smart button | Programmable switches (single press and long press) for your own automations |

Bulbs that drop off the Zigbee network show as **No Response**, the same as native accessories.

## Install

From this folder:

```bash
npm install -g .
```

With the Homebridge UI, you can instead copy the folder onto the Homebridge host and run
that command there. You can also publish the package to npm and install it by name.

## Setup

1. Add the platform to your Homebridge `config.json`, or use the settings form in the Homebridge UI:

   ```json
   {
     "platforms": [
       {
         "platform": "HueClip",
         "name": "Hue"
       }
     ]
   }
   ```

2. Restart Homebridge. The log will say **Press the LINK BUTTON on your Hue bridge**.
3. Press the round button on top of the bridge. The plugin pairs, saves the key to
   `hue-clip-keys.json` in the Homebridge storage folder, and adds your accessories.

The bridge is found automatically through Signify's discovery service. If discovery fails, or
you have more than one bridge, set `host`.

### All options

| Option | Default | Description |
| --- | --- | --- |
| `host` | discovered | Bridge IP or hostname |
| `appKey` | paired | Hue application key, if you already have one |
| `includeSensors` | `true` | Motion, temperature, light level, contact |
| `includeButtons` | `true` | Dimmer switches, Tap, smart buttons |
| `includeRooms` | `false` | Rooms and zones as lights |
| `includeScenes` | `true` | Hue app scenes as switches |
| `exclude` | `[]` | Names or IDs of devices/rooms/zones/scenes to hide |
| `refreshInterval` | `300` | Seconds between full resyncs (safety net; `0` turns it off) |

## Things to know

* **The Hue bridge (square, 2nd gen) can join Apple Home on its own.** If you've already added
  it that way, either remove it from Home or exclude the duplicated lights here, or you'll see
  everything twice.
* Commands are rate-limited to about 10 per second, as Hue recommends. Repeated commands to
  the same light are merged, so dragging a slider doesn't flood the bridge.
* Devices and scenes added, removed or renamed in the Hue app are picked up automatically.
* To hide individual scenes, add their names to `exclude`.
* Adaptive Lighting and Hue entertainment/gradient effects are not supported.

## Development

```bash
npm test
```

Runs the colour conversion tests. Run Homebridge in debug mode (`homebridge -D`) to log every
button press and sync.
