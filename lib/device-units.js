'use strict';

// One physical device can be several Homey devices: a power strip has one per socket, a wall switch one per gang. They
// share a radio, so they are reachable or lost together, and the Availability tab and scan treat them as one unit.
// Homey tells which belong together: a driver gives them the same `data` except for the channel. Pure.
const CHANNEL_KEYS = ['subDeviceId', 'channel', 'endpoint'];

function sharedData(device) {
  const data = device.data && typeof device.data === 'object' ? device.data : {};
  const rest = Object.keys(data).filter((key) => !CHANNEL_KEYS.includes(key)).sort().map((key) => [key, data[key]]);
  return rest.length ? JSON.stringify([device.ownerUri || null, rest]) : null;
}

// The main channel is the one without a sub-device id (Zigbee) or with the lowest channel number.
function channelOrder(device) {
  const data = device.data || {};
  if (data.subDeviceId !== undefined) return 1000;
  return Number(data.channel ?? data.endpoint ?? 0) || 0;
}

// { deviceId: id of the main channel } for the raw devices. `data` can hold a driver's own keys, so it goes no further than this.
function unitIds(devices) {
  const main = new Map();
  const keyOf = (device) => sharedData(device) ?? `id:${device.id}`;
  for (const device of devices) {
    const known = main.get(keyOf(device));
    if (!known || channelOrder(device) < channelOrder(known)) main.set(keyOf(device), device);
  }
  return Object.fromEntries(devices.map((device) => [device.id, main.get(keyOf(device)).id]));
}

// The slim devices as units: [{ main, channels }], the main channel first, in the order of the list.
function groupUnits(devices) {
  const units = new Map();
  for (const device of devices) {
    const id = device.unitId || device.id;
    if (!units.has(id)) units.set(id, []);
    units.get(id).push(device);
  }
  return [...units].map(([id, channels]) => {
    const main = channels.find((device) => device.id === id) || channels[0];
    return { main, channels: [main, ...channels.filter((device) => device !== main)] };
  });
}

// A unit as one device: unavailable when any channel is, last seen when the latest one was. "+3" says how many more channels it has.
function asDevice({ main, channels }) {
  if (channels.length === 1) return main;
  const seen = channels.map((device) => device.lastSeenAt).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  const down = channels.find((device) => device.available === false);
  const withBattery = channels.find((device) => device.capabilitiesObj?.measure_battery);
  return {
    ...main, name: `${main.name} (+${channels.length - 1})`, available: !down, lastSeenAt: seen.at(-1) || null,
    unavailableMessage: down?.unavailableMessage || null, capabilitiesObj: (withBattery || main).capabilitiesObj
  };
}

module.exports = { unitIds, groupUnits, asDevice };
