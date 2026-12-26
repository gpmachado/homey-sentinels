'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { unitIds, groupUnits, asDevice } = require('../lib/device-units');
const { scanDevices } = require('../lib/availability-scan');
const { normalizeAvailabilitySettings } = require('../lib/availability');

const zigbee = (id, token, subDeviceId) => ({ id, ownerUri: 'homey:app:x', data: { token, ...(subDeviceId ? { subDeviceId } : {}) } });

test('the channels of one physical device share a unit, named after the main channel', () => {
  assert.deepEqual(unitIds([zigbee('usb', 't1', 'usb'), zigbee('main', 't1'), zigbee('s2', 't1', 'socket2'), zigbee('other', 't2')]), { usb: 'main', main: 'main', s2: 'main', other: 'other' });
  const wifi = (id, uuid, channel) => ({ id, ownerUri: 'homey:app:m', data: { id: uuid, uuid, channel } });
  assert.deepEqual(unitIds([wifi('b', 'u', 2), wifi('a', 'u', 0), wifi('c', 'v', 0)]), { b: 'a', a: 'a', c: 'c' });
});

test('devices without data, with only a channel number, or of different apps stay apart', () => {
  assert.deepEqual(unitIds([{ id: 'a' }, { id: 'b', data: {} }, { id: 'c', data: { channel: 1 } }, { id: 'd', data: { channel: 1 } }]), { a: 'a', b: 'b', c: 'c', d: 'd' });
  assert.deepEqual(unitIds([{ id: 'a', ownerUri: 'x', data: { id: 1 } }, { id: 'b', ownerUri: 'y', data: { id: 1 } }]), { a: 'a', b: 'b' });
});

test('a unit is unavailable with any channel and last seen with the latest', () => {
  const [unit] = groupUnits([{ id: 's', unitId: 'm', name: 'S', available: false, lastSeenAt: '2026-01-02T00:00:00Z' }, { id: 'm', unitId: 'm', name: 'M', available: true, lastSeenAt: '2026-01-01T00:00:00Z' }]);
  const device = asDevice(unit);
  assert.deepEqual([device.id, device.name, device.available, device.lastSeenAt], ['m', 'M (+1)', false, '2026-01-02T00:00:00Z']);
});

test('scan: a power strip that is gone is one problem, and a watchdog or exclusion on one channel covers all', () => {
  const strip = ['m', 'a', 'b', 'c', 'usb'].map((id) => ({ id, unitId: 'm', name: id, available: false, lastSeenAt: null, capabilitiesObj: {} }));
  const settings = normalizeAvailabilitySettings({});
  const result = scanDevices(strip, { settings });
  assert.deepEqual([result.monitored, result.counts.unavailable, result.problems.map((p) => p.name)], [1, 1, ['m (+4)']]);
  assert.equal(scanDevices(strip, { settings, watchedIds: new Set(['b']) }).monitored, 0);
  assert.equal(scanDevices(strip, { settings, exclusions: { devices: { usb: 'usb' } } }).monitored, 0);
});
