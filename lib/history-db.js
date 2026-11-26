'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

// The history (periods and cycles of every monitor) in a SQLite file. The store sees rows: `load(monitor, tag)` gives
// a series in order, and a transaction upserts, clears or drops rows by index. On disk the rows of a series are kept in
// blocks of CHUNK_ROWS (64), each block one table row, so reading the whole history decodes a few hundred blocks
// instead of tens of thousands of rows, and a save rewrites only the block at the end of a series.
//
// With a key (the app always passes one) every block is encrypted with AES-256-GCM. Homey serves /userdata over plain
// HTTP on the local network without authentication, and it is the only folder an app can keep files in, so a
// downloaded file must say nothing about when devices ran or doors opened. What stays readable is the shape: monitor
// ids, series tags (p, c) and how many blocks each has. A block is `e2:` + base64(iv 12 bytes, auth tag 16, ciphertext
// of the JSON object { offset: row }).

const CHUNK_ROWS = 64;

// Error codes (SQLite's base ones) that say the file itself cannot be used as a database.
// node:sqlite may report an extended code, so only the low byte is compared.
// Anything else (e.g. 14, CANTOPEN for a missing directory) says nothing about the file itself.
const UNUSABLE = new Set([
  10, // IOERR
  11, // CORRUPT
  26 // NOTADB
]);

function isUnusableFile(err) {
  return Number.isInteger(err && err.errcode) && UNUSABLE.has(err.errcode & 0xff);
}

const oneLine = (err) => String((err && err.message) || err).split('\n')[0];

const ENCRYPTED = 'e2:';
const ENCRYPTED_ROW = 'e1:'; // one encrypted row per table row: the format of the first encrypted test build

function gcmEncrypt(key, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function gcmDecrypt(key, base64) {
  const raw = Buffer.from(base64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

// How a block's object { offset: row } is written: encrypted with a key, plain JSON without one (tests).
function blockCodec(key) {
  if (!key) return { encode: (block) => JSON.stringify(block), decode: (data) => JSON.parse(data), current: (data) => !data.startsWith(ENCRYPTED) };
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('history database key must be 32 bytes');
  return {
    encode: (block) => ENCRYPTED + gcmEncrypt(key, JSON.stringify(block)),
    // Throws on a block that is not encrypted, or not with this key: the caller counts it as unreadable.
    decode(data) {
      if (!data.startsWith(ENCRYPTED)) throw new Error('block is not encrypted');
      return JSON.parse(gcmDecrypt(key, data.slice(ENCRYPTED.length)));
    },
    current: (data) => data.startsWith(ENCRYPTED)
  };
}

// A row of the older one-row-per-table-row format: plain JSON, or `e1:` encrypted with the same key.
function decodeOldRow(key, row) {
  if (row.startsWith(ENCRYPTED_ROW)) {
    if (!key) throw new Error('row is encrypted');
    return JSON.parse(gcmDecrypt(key, row.slice(ENCRYPTED_ROW.length)));
  }
  return JSON.parse(row);
}

const isRow = (value) => value !== null && typeof value === 'object'; // a row is a tuple or an object

// Rewrites the whole file (VACUUM) and empties the write-ahead log, so no page keeps what was there before.
function compact(db, location) {
  if (location === ':memory:') return;
  db.exec('VACUUM');
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
}

function inTransaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // The original error matters more than a failed rollback (which also means no transaction is open).
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw err;
  }
}

// Moves the rows of the older format (table `series`, one row each) into blocks. Returns the series that had rows it
// could not read, so the store rewrites them.
function migrateOldRows(db, codec, key, location, log) {
  const old = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'series'").get();
  if (!old) return new Set();
  const rows = db.prepare('SELECT monitor, tag, idx, row FROM series ORDER BY monitor, tag, idx').all();
  const damaged = new Set();
  const blocks = new Map(); // `${monitor}\0${tag}\0${chunk}` -> { monitor, tag, chunk, block }
  let moved = 0;
  for (const r of rows) {
    let value;
    try { value = decodeOldRow(key, r.row); } catch { damaged.add(`${r.monitor}:${r.tag}`); continue; }
    if (!isRow(value)) { damaged.add(`${r.monitor}:${r.tag}`); continue; }
    const chunk = Math.floor(r.idx / CHUNK_ROWS);
    const id = `${r.monitor}\0${r.tag}\0${chunk}`;
    if (!blocks.has(id)) blocks.set(id, { monitor: r.monitor, tag: r.tag, chunk, block: {} });
    blocks.get(id).block[r.idx % CHUNK_ROWS] = value;
    moved += 1;
  }
  const put = db.prepare('INSERT OR REPLACE INTO chunks (monitor, tag, chunk, data) VALUES (?, ?, ?, ?)');
  inTransaction(db, () => {
    for (const b of blocks.values()) put.run(b.monitor, b.tag, b.chunk, codec.encode(b.block));
    db.exec('DROP TABLE series');
  });
  compact(db, location);
  if (rows.length) log(`history database: moved ${moved} row(s) into ${blocks.size} block(s)${key ? ', encrypted' : ''}${damaged.size ? `; ${rows.length - moved} unreadable left for the store to rewrite` : ''}`);
  return damaged;
}

// Blocks written without a key (or before encryption): encrypted in place, then the file is compacted.
function encryptPlainBlocks(db, codec, location, log) {
  const plain = db.prepare('SELECT monitor, tag, chunk, data FROM chunks').all().filter((r) => !codec.current(r.data));
  if (!plain.length) return;
  const update = db.prepare('UPDATE chunks SET data = ? WHERE monitor = ? AND tag = ? AND chunk = ?');
  let skipped = 0;
  inTransaction(db, () => {
    for (const r of plain) {
      let block;
      try { block = JSON.parse(r.data); } catch { skipped += 1; continue; } // left as is: load() skips it and the store rewrites it
      update.run(codec.encode(block), r.monitor, r.tag, r.chunk);
    }
  });
  compact(db, location);
  log(`history database: encrypted ${plain.length - skipped} block(s) written before encryption${skipped ? ` (${skipped} unreadable left for the store to rewrite)` : ''}`);
}

// Files a damaged database was moved to (`damaged-...`, see quarantine) sit next to the live one in /userdata and may
// be plain text from before encryption: they are deleted whenever the database opens with a key, also when it opens
// empty because the old one was just moved aside.
function removeQuarantined(location, log) {
  if (location === ':memory:') return;
  const dir = path.dirname(location); const base = path.basename(location);
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('damaged-') || !name.includes(base)) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed += 1; } catch { /* gone already */ }
  }
  if (removed) log(`history database: deleted ${removed} file(s) of an earlier damaged database`);
}

// Other history files next to this one (`<prefix>...sqlite` and their -wal/-shm): left behind when the app settings that
// held the file's name and key were lost, so they can never be read again. Deleted at start.
function removeOtherHistoryFiles(location, prefix, log = () => {}) {
  if (location === ':memory:') return 0;
  const dir = path.dirname(location); const base = path.basename(location);
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !/\.sqlite(-wal|-shm)?$/.test(name)) continue;
    if (name === base || name === `${base}-wal` || name === `${base}-shm`) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed += 1; } catch { /* gone already */ }
  }
  if (removed) log(`history database: deleted ${removed} history file(s) that no longer belong to this app's settings`);
  return removed;
}

// Opens the file, applies the settings and prepares the statements.
// Throws on any failure, after releasing the handle.
function setUp(DatabaseSync, location, log) {
  const db = new DatabaseSync(location);
  try {
    const memory = location === ':memory:';
    db.exec('PRAGMA cache_size = -2048'); // negative means KiB: keep the page cache near 2 MB
    db.exec('PRAGMA secure_delete = ON'); // a replaced or deleted block is overwritten with zeros, not left in a free page
    if (!memory) {
      // The pragma answers with the mode actually granted instead of throwing.
      const granted = db.prepare('PRAGMA journal_mode = WAL').get();
      const wal = String((granted && granted.journal_mode) || '').toLowerCase() === 'wal';
      // NORMAL is only crash-safe on flash with WAL, so fall back to FULL without it.
      db.exec(`PRAGMA synchronous = ${wal ? 'NORMAL' : 'FULL'}`);
      if (!wal) log('history database: write-ahead logging was not granted, using full synchronous mode');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS chunks (
      monitor TEXT NOT NULL,
      tag TEXT NOT NULL,
      chunk INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (monitor, tag, chunk)
    ) WITHOUT ROWID`);
    return {
      db,
      statements: {
        load: db.prepare('SELECT data FROM chunks WHERE monitor = ? AND tag = ? ORDER BY chunk'),
        one: db.prepare('SELECT data FROM chunks WHERE monitor = ? AND tag = ? AND chunk = ?'),
        monitors: db.prepare('SELECT DISTINCT monitor FROM chunks'),
        put: db.prepare('INSERT OR REPLACE INTO chunks (monitor, tag, chunk, data) VALUES (?, ?, ?, ?)'),
        remove: db.prepare('DELETE FROM chunks WHERE monitor = ? AND tag = ? AND chunk = ?'),
        clear: db.prepare('DELETE FROM chunks WHERE monitor = ? AND tag = ?'),
        dropMonitor: db.prepare('DELETE FROM chunks WHERE monitor = ?')
      }
    };
  } catch (err) {
    try { db.close(); } catch { /* already unusable */ }
    throw err;
  }
}

// Moves the file and its sidecars to a name no later quarantine can reuse. Returns the new main name.
function quarantine(location) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  // Prefix, not suffix: the name must not look like a sidecar of the live file.
  const target = path.join(path.dirname(location), `damaged-${stamp}-${path.basename(location)}`);
  fs.renameSync(location, target);
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.renameSync(location + suffix, target + suffix);
    } catch (err) {
      // A stray sidecar left behind would be replayed against the new database.
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return target;
}

// `key` (32 bytes) encrypts every block; the app always passes one. Without it blocks are plain JSON (tests).
// `chunkRows` is for tests only.
function openHistoryDb(location, { log = () => {}, key = null, chunkRows = CHUNK_ROWS } = {}) {
  const codec = blockCodec(key);
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    log(`history database unavailable: node:sqlite cannot be loaded (${oneLine(err)})`);
    return null;
  }

  let opened;
  try {
    opened = setUp(DatabaseSync, location, log);
  } catch (err) {
    if (!isUnusableFile(err)) {
      log(`history database cannot be opened at ${location}: ${oneLine(err)}`);
      return null;
    }
    try {
      const kept = quarantine(location);
      opened = setUp(DatabaseSync, location, log);
      log(`history database at ${location} was unusable (${oneLine(err)}); kept as ${kept}, started a new one`);
    } catch (err2) {
      log(`history database at ${location} was unusable (${oneLine(err)}) and could not be replaced: ${oneLine(err2)}`);
      return null;
    }
  }

  const { db, statements } = opened;
  let damaged;
  try {
    damaged = migrateOldRows(db, codec, key, location, log);
    if (key) {
      encryptPlainBlocks(db, codec, location, log);
      removeQuarantined(location, log);
    }
  } catch (err) {
    log(`history database: could not bring the file to the current format: ${oneLine(err)}`);
    try { db.close(); } catch { /* already unusable */ }
    return null;
  }

  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('history database is closed');
  };

  // The rows of one block, as written; throws when the block cannot be read.
  const readBlock = (monitor, tag, chunk) => {
    const found = statements.one.get(monitor, tag, chunk);
    return found ? codec.decode(found.data) : {};
  };

  return {
    location,

    // A block that no longer reads, or a row in it that is not a row, is skipped and the series marked damaged, so
    // the store rewrites it on its next save; one bad block must not stop the app from starting.
    load(monitor, tag) {
      assertOpen();
      const rows = [];
      let bad = 0;
      for (const r of statements.load.all(monitor, tag)) {
        let block;
        try { block = codec.decode(r.data); } catch { bad += 1; continue; }
        if (!block || typeof block !== 'object') { bad += 1; continue; }
        const offsets = Object.keys(block).map(Number).sort((a, b) => a - b);
        for (const offset of offsets) {
          if (isRow(block[offset])) rows.push(block[offset]);
          else bad += 1;
        }
      }
      if (bad) {
        damaged.add(`${monitor}:${tag}`);
        log(`history database: skipped ${bad} unreadable block(s) or row(s) of ${monitor} (${tag}); that series is rewritten at the next save`);
      }
      return rows;
    },

    isDamaged(monitor, tag) { return damaged.has(`${monitor}:${tag}`); },

    monitors() {
      assertOpen();
      return statements.monitors.all().map((r) => r.monitor);
    },

    // `work` gets upsert / clear / dropMonitor by row; the blocks it touched are written once, at the end.
    transaction(work) {
      assertOpen();
      const pending = new Map(); // `${monitor}\0${tag}\0${chunk}` -> { monitor, tag, chunk, block }
      const series = (monitor, tag) => `${monitor}\0${tag}\0`;
      const api = {
        upsert(monitor, tag, idx, value) {
          const chunk = Math.floor(idx / chunkRows);
          const id = series(monitor, tag) + chunk;
          if (!pending.has(id)) {
            let block;
            try { block = readBlock(monitor, tag, chunk); } catch { block = {}; } // an unreadable block is replaced
            pending.set(id, { monitor, tag, chunk, block });
          }
          pending.get(id).block[idx % chunkRows] = value;
        },
        clear(monitor, tag) {
          statements.clear.run(monitor, tag);
          for (const id of [...pending.keys()]) if (id.startsWith(series(monitor, tag))) pending.delete(id);
        },
        dropMonitor(monitor) {
          statements.dropMonitor.run(monitor);
          for (const id of [...pending.keys()]) if (id.startsWith(`${monitor}\0`)) pending.delete(id);
        }
      };
      return inTransaction(db, () => {
        const result = work(api);
        for (const b of pending.values()) {
          if (Object.keys(b.block).length) statements.put.run(b.monitor, b.tag, b.chunk, codec.encode(b.block));
          else statements.remove.run(b.monitor, b.tag, b.chunk);
        }
        return result;
      });
    },

    sizeBytes() {
      let total = 0;
      for (const file of [location, `${location}-wal`]) {
        try { total += fs.statSync(file).size; } catch { /* missing counts as 0 */ }
      }
      return total;
    },

    checkpoint() {
      if (closed) return false;
      try {
        // busy = 1 means the checkpoint could not complete.
        const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        return !result || result.busy === 0;
      } catch {
        return false;
      }
    },

    close() {
      if (closed) return;
      closed = true;
      try { db.close(); } catch { /* closing twice or on a broken file is harmless */ }
    }
  };
}

module.exports = { openHistoryDb, removeOtherHistoryFiles, CHUNK_ROWS };
