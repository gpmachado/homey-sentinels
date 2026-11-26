'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SentinelStore = require('../lib/store');
const { openHistoryDb, removeOtherHistoryFiles } = require('../lib/history-db');

function homeySettings(initial = {}) {
  const data = {};
  for (const [key, value] of Object.entries(initial)) data[key] = JSON.stringify(value);
  const calls = { set: [], unset: [] };
  return {
    calls, raw: data,
    get: (key) => (key in data ? JSON.parse(data[key]) : undefined),
    set: async (key, value) => { calls.set.push(key); data[key] = JSON.stringify(value); },
    unset: (key) => { calls.unset.push(key); delete data[key]; },
    getKeys: () => Object.keys(data)
  };
}

const activityPeriod = (i, over = {}) => ({
  startedAt: 1000 + i * 60000, endedAt: 1000 + i * 60000 + 60000, state: i % 2 ? 'ACTIVE' : 'STANDBY', seconds: 60,
  energy: i % 3 ? 0.25 : null, minPower: 5, maxPower: 9, powerSum: 70, sampleCount: 10, maxCurrent: null, currentSum: 0,
  currentSampleCount: 0, current: null, meterReset: false, ...over
});
const voltagePeriod = (i, over = {}) => ({
  startedAt: 5000 + i * 300000, endedAt: 5000 + i * 300000 + 300000, seconds: 300, state: 'NORMAL',
  minVoltage: 218.3, maxVoltage: 222.1, voltageSum: 2640.5, sampleCount: 12, ...over
});
const cycle = (i) => ({ startedAt: 10 + i, endedAt: 500 + i, duration: 490, averagePower: 850.5, maxPower: 900, averageCurrent: null, maxCurrent: null, energy: 0.2 });

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinels-db-'));
  return { file: path.join(dir, 'history.sqlite'), dir };
}

async function populated(settings, history) {
  const store = new SentinelStore(settings, { history });
  await store.load();
  const activity = store.createMonitor({ device: { id: 'a', name: 'Bomba do poço' }, threshold: 50 });
  activity.periods = Array.from({ length: 50 }, (_, i) => activityPeriod(i));
  activity.cycles = [cycle(0), cycle(1)];
  const volt = store.createVoltageMonitor({ device: { id: 'v', name: 'Volt A' }, minVoltage: 200, maxVoltage: 240 });
  volt.periods = Array.from({ length: 100 }, (_, i) => voltagePeriod(i));
  return { store, activity, volt };
}

// counts the rows the store writes, by wrapping the database's transaction api
function countWrites(history) {
  const counts = { upsert: 0, clear: 0, dropMonitor: 0 };
  const realTransaction = history.transaction.bind(history);
  history.transaction = (work) => realTransaction((db) => work({
    upsert: (...a) => { counts.upsert += 1; return db.upsert(...a); },
    clear: (...a) => { counts.clear += 1; return db.clear(...a); },
    dropMonitor: (...a) => { counts.dropMonitor += 1; return db.dropMonitor(...a); }
  }));
  return counts;
}

test('the history database opens with WAL and reports null when it cannot be opened', () => {
  const { file } = tempDb();
  const logs = [];
  const db = openHistoryDb(file, { log: (m) => logs.push(m) });
  assert.ok(db);
  db.close();
  assert.equal(openHistoryDb('/nonexistent-dir/x/history.sqlite', { log: (m) => logs.push(m) }), null);
  assert.ok(logs.length > 0); // it says why
});

test('series round-trip through the database and settings hold only the small meta', async () => {
  const { file } = tempDb();
  const settings = homeySettings();
  const history = openHistoryDb(file);
  const { store, activity, volt } = await populated(settings, history);
  await store.save();
  assert.deepEqual(Object.keys(settings.raw), ['sentinels:v3']);
  assert.ok(settings.raw['sentinels:v3'].length < 6000);
  history.close();
  const reopened = openHistoryDb(file);
  const reloaded = new SentinelStore(settings, { history: reopened });
  await reloaded.load();
  assert.equal(reloaded.migratedFrom, null);
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, activity.periods);
  assert.deepEqual(reloaded.data.monitors[activity.id].cycles, activity.cycles);
  assert.deepEqual(reloaded.data.voltageMonitors[volt.id].periods, volt.periods);
  reopened.close();
});

test('a save writes only the changed tail rows, and nothing when nothing changed', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, volt, activity } = await populated(settings, history);
  await store.save();
  const counts = countWrites(history);
  settings.calls.set.length = 0;
  await store.save();
  assert.deepEqual(counts, { upsert: 0, clear: 0, dropMonitor: 0 });
  assert.deepEqual(settings.calls.set, []);
  // the engine extends the last period in place, then a new one is appended
  const last = volt.periods[volt.periods.length - 1];
  last.endedAt += 60000; last.seconds += 60; last.sampleCount += 12;
  await store.save();
  assert.deepEqual(counts, { upsert: 1, clear: 0, dropMonitor: 0 });
  volt.periods.push(voltagePeriod(500));
  activity.periods.push(activityPeriod(99));
  await store.save();
  assert.equal(counts.upsert, 1 + 2 + 2); // the re-written last row plus the new one, for each of the two series
  assert.equal(counts.clear, 0);
});

test('folding, reset and consolidation rewrite the affected series and stay correct', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, activity, volt } = await populated(settings, history);
  await store.save();
  activity.periods = activity.periods.slice(10); // old periods folded away from the front
  await store.save();
  let reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(reloaded.data.monitors[activity.id].periods.length, 40);
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, activity.periods);
  store.resetMonitor(activity);
  await store.save();
  reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, []);
  assert.deepEqual(reloaded.data.monitors[activity.id].cycles, []);
  assert.deepEqual(reloaded.data.voltageMonitors[volt.id].periods, volt.periods);
});

test('a rolled-back save is retried in full on the next one', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, volt } = await populated(settings, history);
  await store.save();
  volt.periods.push(voltagePeriod(500));
  const realTransaction = history.transaction.bind(history);
  let fail = true;
  history.transaction = (work) => realTransaction((db) => { const result = work(db); if (fail) { fail = false; throw new Error('disk full'); } return result; });
  await assert.rejects(store.save(), /disk full/);
  await store.save();
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(reloaded.data.voltageMonitors[volt.id].periods.length, 101);
});

test('deleting a monitor removes its rows, and orphan rows are cleaned on load', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, volt } = await populated(settings, history);
  await store.save();
  assert.ok(history.monitors().includes(volt.id));
  store.deleteVoltageMonitor(volt.id);
  await store.save();
  assert.equal(history.monitors().includes(volt.id), false);
  history.transaction((db) => db.upsert('ghost', 'p', 0, [1, 2]));
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(history.monitors().includes('ghost'), false);
});

test('a v2 store (series inside the settings key) is migrated into the database', async () => {
  const { encodeRows } = require('../lib/storage-format');
  const meta = {
    monitors: { m1: { id: 'm1', name: 'Pump', deviceId: 'a', deviceName: 'Pump', capability: 'measure_power', threshold: 50, totals: { cycleCount: 1 } } },
    voltageMonitors: { v1: { id: 'v1', name: 'V', deviceId: 'v', deviceName: 'V', minVoltage: 200, maxVoltage: 240 } },
    groups: {}
  };
  const settings = homeySettings({ 'sentinels:v2': { schemaVersion: 2, meta, series: {
    m1: { periods: encodeRows('activityPeriod', [activityPeriod(0), activityPeriod(1)]), cycles: encodeRows('cycle', [cycle(0)]) },
    v1: { periods: encodeRows('voltagePeriod', [voltagePeriod(0)]) }
  } } });
  const history = openHistoryDb(':memory:');
  const store = new SentinelStore(settings, { history });
  await store.load();
  assert.match(store.migratedFrom, /history database/);
  assert.deepEqual(Object.keys(settings.raw), ['sentinels:v3']);
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(reloaded.data.monitors.m1.periods.length, 2);
  assert.deepEqual(reloaded.data.monitors.m1.cycles, [cycle(0)]);
  assert.deepEqual(reloaded.data.voltageMonitors.v1.periods, [voltagePeriod(0)]);
});

test('a v3 store whose database does not open keeps its key and its rows, and finds its history again on the next start', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, activity } = await populated(settings, history);
  await store.save();
  const noDb = new SentinelStore(settings, { history: null });
  await noDb.load();
  assert.ok(noDb.warnings.length > 0);
  assert.equal(noDb.data.monitors[activity.id].name, 'Bomba do poço');
  noDb.data.monitors[activity.id].name = 'Renamed while degraded';
  await noDb.save();
  assert.deepEqual(Object.keys(settings.raw), ['sentinels:v3']); // never moved back to the settings key
  assert.equal(history.load(activity.id, 'p').length, 50); // the rows were not touched
  const back = new SentinelStore(settings, { history });
  await back.load();
  assert.equal(back.data.monitors[activity.id].name, 'Renamed while degraded');
  assert.equal(back.data.monitors[activity.id].periods.length, 50);
});

test('without a database and without a v3 store the store keeps everything in the settings key', async () => {
  const settings = homeySettings();
  const store = new SentinelStore(settings, { history: null });
  await store.load();
  store.createMonitor({ device: { id: 'a', name: 'Bomba' }, threshold: 50 }).periods = [activityPeriod(0)];
  await store.save();
  assert.deepEqual(Object.keys(settings.raw), ['sentinels:v2']);
});

test('an unreadable block is skipped with a log line instead of stopping the load, and the series is rewritten without it', async () => {
  const { file } = tempDb();
  const settings = homeySettings();
  let history = openHistoryDb(file, { chunkRows: 10 });
  const { store, activity } = await populated(settings, history);
  await store.save();
  history.close();
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE chunks SET data = '{broken' WHERE monitor = ? AND tag = 'p' AND chunk = 0").run(activity.id);
  raw.close();
  const logs = [];
  history = openHistoryDb(file, { log: (m) => logs.push(m), chunkRows: 10 });
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(reloaded.data.monitors[activity.id].periods.length, 40); // the first block of 10 is lost
  assert.ok(logs.some((m) => m.includes('unreadable')));
  await reloaded.save();
  const after = history.load(activity.id, 'p');
  assert.equal(after.length, 40);
  assert.ok(!history.isDamaged(activity.id, 'c'));
  history.close();
});

test('consolidation rewrites only the monitors it changed, and nothing when there is nothing to fold', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const store = new SentinelStore(settings, { history });
  await store.load();
  const now = Date.UTC(2026, 9, 20);
  const recent = (i) => activityPeriod(i, { startedAt: now - 3600000 + i * 60000, endedAt: now - 3600000 + i * 60000 + 60000 });
  const quiet = store.createMonitor({ device: { id: 'a', name: 'Recent only' }, threshold: 50 });
  quiet.periods = Array.from({ length: 20 }, (_, i) => recent(i));
  const old = store.createMonitor({ device: { id: 'b', name: 'Has old rows' }, threshold: 50 });
  old.periods = [activityPeriod(0, { startedAt: now - 10 * 86400000, endedAt: now - 10 * 86400000 + 60000 }), recent(0)];
  await store.save();
  const counts = countWrites(history);
  assert.equal(store.consolidateHistory('UTC', now), 1);
  await store.save();
  assert.deepEqual(counts, { upsert: 1, clear: 2, dropMonitor: 0 }); // only "Has old rows": its periods (now one row) and its empty cycles
  counts.upsert = 0; counts.clear = 0;
  assert.equal(store.consolidateHistory('UTC', now), 0);
  await store.save();
  assert.deepEqual(counts, { upsert: 0, clear: 0, dropMonitor: 0 });
});

test('a damaged database file is kept aside under another name and a new one is started', () => {
  const { file, dir } = tempDb();
  const garbage = 'this is not a sqlite database at all, just some text that is long enough to be read as a header'.repeat(20);
  fs.writeFileSync(file, garbage);
  const logs = [];
  const db = openHistoryDb(file, { log: (m) => logs.push(m) });
  assert.ok(db);
  db.transaction((api) => api.upsert('m', 'p', 0, [1]));
  assert.deepEqual(db.load('m', 'p'), [[1]]); // the new database works
  db.close();
  const kept = fs.readdirSync(dir).filter((name) => !name.startsWith('history.sqlite'));
  assert.equal(kept.length, 1); // the damaged file was not deleted, and is not at the original name
  assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), garbage);
  assert.ok(logs.length > 0); // it says what it did
});

test('incremental writes keep the database identical to a full rewrite across many engine-like steps', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, volt, activity } = await populated(settings, history);
  await store.save();
  for (let step = 0; step < 60; step += 1) {
    const last = volt.periods[volt.periods.length - 1];
    if (step % 5 === 0) volt.periods.push(voltagePeriod(200 + step));
    else { last.endedAt += 1000; last.seconds += 1; last.sampleCount += 1; last.minVoltage = Math.min(last.minVoltage, 210 + (step % 3)); }
    if (step % 7 === 0) activity.periods.push(activityPeriod(300 + step));
    if (step % 11 === 0) activity.cycles.push(cycle(50 + step));
    if (step === 30) activity.periods = activity.periods.slice(5);
    await store.save();
  }
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.deepEqual(reloaded.data.voltageMonitors[volt.id].periods, volt.periods);
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, activity.periods);
  assert.deepEqual(reloaded.data.monitors[activity.id].cycles, activity.cycles);
});

test('sizeBytes counts the WAL, and a checkpoint moves the data into the main file', async () => {
  const { file } = tempDb();
  const history = openHistoryDb(file);
  const settings = homeySettings();
  await populated(settings, history).then(({ store }) => store.save());
  const before = history.sizeBytes();
  assert.ok(before > 4096, `expected data to be counted, got ${before}`);
  assert.equal(history.checkpoint(), true);
  assert.equal(fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0, 0);
  assert.ok(fs.statSync(file).size > 4096);
  history.close();
  assert.equal(history.checkpoint(), false); // closed: reports failure instead of throwing
});

test('in the degraded mode a reset is refused, so the rows that come back at the next start still match the meta', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, activity, volt } = await populated(settings, history);
  await store.save();
  const noDb = new SentinelStore(settings, { history: null });
  await noDb.load();
  assert.throws(() => noDb.resetMonitor(noDb.data.monitors[activity.id]), /not available/);
  assert.throws(() => noDb.resetVoltageMonitor(noDb.data.voltageMonitors[volt.id]), /not available/);
  assert.ok(noDb.warnings.some((w) => w.includes('refused')));
});

test('a row that parses but is not a row is skipped like an unreadable one', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store, activity } = await populated(settings, history);
  await store.save();
  history.transaction((db) => { db.upsert(activity.id, 'p', 0, null); db.upsert(activity.id, 'p', 1, 7); });
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.equal(reloaded.data.monitors[activity.id].periods.length, 48);
  assert.ok(history.isDamaged(activity.id, 'p'));
});

test('a leftover v2 key next to a working v3 store is removed', async () => {
  const history = openHistoryDb(':memory:');
  const settings = homeySettings();
  const { store } = await populated(settings, history);
  await store.save();
  settings.raw['sentinels:v2'] = JSON.stringify({ schemaVersion: 2, meta: {}, series: {} });
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.deepEqual(Object.keys(settings.raw), ['sentinels:v3']);
});

// Homey serves /userdata on the local network without authentication: with a key, the file holds no readable history.
test('with a key every row is encrypted: the series round-trip, and the file has no readable history in it', async () => {
  const { file } = tempDb();
  const key = crypto.randomBytes(32);
  const settings = homeySettings();
  const history = openHistoryDb(file, { key });
  const { store, activity } = await populated(settings, history);
  await store.save();
  history.checkpoint();
  history.close();
  const bytes = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f))).toString('latin1');
  const marker = String(activity.periods[0].startedAt);
  assert.ok(!bytes.includes(marker) && !bytes.includes('STANDBY') && !bytes.includes('ACTIVE'), 'no plain row in the file');
  const reopened = openHistoryDb(file, { key });
  const reloaded = new SentinelStore(settings, { history: reopened });
  await reloaded.load();
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, activity.periods);
  assert.deepEqual(reloaded.data.monitors[activity.id].cycles, activity.cycles);
  reopened.close();
});

test('rows encrypted with another key read as unreadable, are skipped and the series is marked for rewriting', async () => {
  const { file } = tempDb();
  const settings = homeySettings();
  const history = openHistoryDb(file, { key: crypto.randomBytes(32) });
  const { store, activity } = await populated(settings, history);
  await store.save();
  history.close();
  const logs = [];
  const other = openHistoryDb(file, { key: crypto.randomBytes(32), log: (m) => logs.push(m) });
  assert.deepEqual(other.load(activity.id, 'p'), []);
  assert.equal(other.isDamaged(activity.id, 'p'), true);
  assert.ok(logs.some((m) => /unreadable/.test(m)));
  other.close();
});

test('a database written before encryption is encrypted in place on open, keeps its history, and loses its plain pages', async () => {
  const { file } = tempDb();
  const settings = homeySettings();
  const plain = openHistoryDb(file);
  const { store, activity } = await populated(settings, plain);
  await store.save();
  plain.checkpoint();
  plain.close();
  assert.ok(fs.readFileSync(file).toString('latin1').includes(String(activity.periods[0].startedAt)), 'the plain file does hold the row');
  fs.writeFileSync(path.join(path.dirname(file), `damaged-2026-01-01-abc-${path.basename(file)}`), 'old plain copy');
  const key = crypto.randomBytes(32);
  const logs = [];
  const history = openHistoryDb(file, { key, log: (m) => logs.push(m) });
  assert.ok(logs.some((m) => /encrypted \d+ block\(s\) written before encryption/.test(m)), logs.join(' | '));
  const reloaded = new SentinelStore(settings, { history });
  await reloaded.load();
  assert.deepEqual(reloaded.data.monitors[activity.id].periods, activity.periods);
  history.close();
  const bytes = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f))).toString('latin1');
  const marker = String(activity.periods[0].startedAt);
  assert.ok(!bytes.includes(marker) && !bytes.includes('STANDBY') && !bytes.includes('ACTIVE'), 'the old plain rows are gone from the file');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('damaged-')), []);
});

test('a key of the wrong size is refused', () => {
  assert.throws(() => openHistoryDb(':memory:', { key: Buffer.alloc(16) }), /32 bytes/);
});

test('with a key, files of an earlier damaged database are deleted even when the live one opens empty', () => {
  const { file } = tempDb();
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, `damaged-2026-01-01-abc-${path.basename(file)}`), 'SQLite format 3 plain rows');
  fs.writeFileSync(path.join(dir, `damaged-2026-01-01-abc-${path.basename(file)}-wal`), 'plain wal');
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'kept');
  const history = openHistoryDb(file, { key: crypto.randomBytes(32) });
  history.close();
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('damaged-')), []);
  assert.ok(fs.existsSync(path.join(dir, 'unrelated.txt')));
});

// The format before blocks: table `series`, one row per table row, plain JSON or `e1:` (encrypted one by one).
function oldFormatDb(file, rows, key) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE series (monitor TEXT NOT NULL, tag TEXT NOT NULL, idx INTEGER NOT NULL, row TEXT NOT NULL, PRIMARY KEY (monitor, tag, idx)) WITHOUT ROWID');
  const put = db.prepare('INSERT INTO series VALUES (?, ?, ?, ?)');
  rows.forEach(([monitor, tag, idx, value]) => {
    let row = JSON.stringify(value);
    if (key) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(row, 'utf8'), cipher.final()]);
      row = `e1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
    }
    put.run(monitor, tag, idx, row);
  });
  db.close();
}

for (const encrypted of [false, true]) {
  test(`rows of the older one-row format (${encrypted ? 'encrypted one by one' : 'plain'}) are moved into encrypted blocks, in order, with nothing readable left`, () => {
    const { file } = tempDb();
    const key = crypto.randomBytes(32);
    const rows = Array.from({ length: 150 }, (_, i) => ['m1', 'p', i, [1790000000000 + i, i, 'ACTIVE']]).concat([['m2', 'c', 0, [7, 8]]]);
    oldFormatDb(file, rows, encrypted ? key : null);
    const logs = [];
    const history = openHistoryDb(file, { key, log: (m) => logs.push(m) });
    assert.ok(logs.some((m) => /moved 151 row\(s\) into 4 block\(s\), encrypted/.test(m)), logs.join(' | '));
    assert.deepEqual(history.load('m1', 'p'), rows.slice(0, 150).map((r) => r[3]));
    assert.deepEqual(history.load('m2', 'c'), [[7, 8]]);
    assert.equal(history.isDamaged('m1', 'p'), false);
    history.close();
    const bytes = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f))).toString('latin1');
    assert.ok(!bytes.includes('1790000000042') && !bytes.includes('ACTIVE'), 'nothing readable left');
    const again = [];
    openHistoryDb(file, { key, log: (m) => again.push(m) }).close();
    assert.deepEqual(again, [], 'the move happens once');
  });
}

test('an old row that cannot be read is left out of the blocks and its series is marked for rewriting', () => {
  const { file } = tempDb();
  oldFormatDb(file, [['m1', 'p', 0, [1, 2]], ['m1', 'p', 1, [3, 4]]]);
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE series SET row = 'e1:garbage' WHERE idx = 1").run();
  raw.close();
  const history = openHistoryDb(file, { key: crypto.randomBytes(32) });
  assert.deepEqual(history.load('m1', 'p'), [[1, 2]]);
  assert.equal(history.isDamaged('m1', 'p'), true);
  history.close();
});

test('a save rewrites only the blocks it touches: earlier blocks keep their exact ciphertext', () => {
  const { file } = tempDb();
  const history = openHistoryDb(file, { key: crypto.randomBytes(32), chunkRows: 8 });
  history.transaction((db) => { for (let i = 0; i < 40; i += 1) db.upsert('m1', 'p', i, [i]); });
  const { DatabaseSync } = require('node:sqlite');
  const blocks = () => {
    const raw = new DatabaseSync(file);
    const all = raw.prepare("SELECT chunk, data FROM chunks WHERE monitor = 'm1' ORDER BY chunk").all();
    raw.close();
    return all.map((r) => r.data);
  };
  const before = blocks(); // five blocks of 8; every write has a fresh IV, so a rewritten block always changes
  history.transaction((db) => { db.upsert('m1', 'p', 39, ['changed']); db.upsert('m1', 'p', 40, [40]); });
  const after = blocks();
  assert.equal(after.length, 6);
  assert.deepEqual(after.slice(0, 4), before.slice(0, 4), 'blocks 0-3 untouched');
  assert.notEqual(after[4], before[4]);
  const rows = history.load('m1', 'p');
  assert.equal(rows.length, 41);
  assert.deepEqual(rows[39], ['changed']);
  history.close();
});

test('history files that no longer belong to the app settings are deleted, the live one and other files are kept', () => {
  const { file } = tempDb();
  const dir = path.dirname(file);
  const live = path.join(dir, 'sentinels-live.sqlite');
  ['sentinels-live.sqlite', 'sentinels-live.sqlite-wal', 'sentinels-old.sqlite', 'sentinels-old.sqlite-wal', 'sentinels-old.sqlite-shm', 'notes.txt']
    .forEach((name) => fs.writeFileSync(path.join(dir, name), 'x'));
  const logs = [];
  assert.equal(removeOtherHistoryFiles(live, 'sentinels-', (m) => logs.push(m)), 3);
  const left = fs.readdirSync(dir).filter((name) => name.startsWith('sentinels-') || name === 'notes.txt').sort();
  assert.deepEqual(left, ['notes.txt', 'sentinels-live.sqlite', 'sentinels-live.sqlite-wal']);
  assert.ok(logs.some((m) => /deleted 3 history file/.test(m)));
});
