'use strict';

// Date formatters, one per time zone and kind, made once. Building an Intl.DateTimeFormat costs ICU a fraction of a
// millisecond and native memory the JS heap does not see, and toLocaleDateString(..., { timeZone }) builds one on every
// call: consolidating 9000 periods built ~36 000 of them, took 8 s on a Homey Pro and grew its memory past Homey's
// limit, which stopped the app. The set of zones is tiny (the Homey's own), so the cache is only emptied as a safeguard.
const formatters = new Map();
function formatter(kind, timeZone, make) {
  const key = `${kind}|${timeZone}`;
  let found = formatters.get(key);
  if (!found) {
    if (formatters.size >= 32) formatters.clear();
    found = make(); // throws a RangeError for an unknown zone, before anything is cached
    formatters.set(key, found);
  }
  return found;
}

const partsOf = (format, date) => format.formatToParts(date).reduce((acc, part) => { acc[part.type] = part.value; return acc; }, {});

// Computes the UTC instant corresponding to local midnight in an IANA timezone, without
// pulling in a date library. Works by reading the wall-clock date in that zone, then
// correcting a UTC-midnight guess by the zone's offset at that instant.
function timezoneOffsetMinutes(timeZone, date) {
  const parts = partsOf(formatter('offset', timeZone, () => new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  })), date);
  const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  return (asUTC - date.getTime()) / 60000;
}

function startOfLocalDay(date, timeZone) {
  const dayKey = localDateKey(date, timeZone);
  const utcGuess = new Date(`${dayKey}T00:00:00Z`);
  const offsetMinutes = timezoneOffsetMinutes(timeZone, utcGuess);
  return new Date(utcGuess.getTime() - offsetMinutes * 60000);
}

// 'YYYY-MM-DD' for the given instant in a timezone — used to group raw samples into the
// calendar day they belong to for history consolidation.
function localDateKey(date, timeZone) {
  const parts = partsOf(formatter('day', timeZone, () => new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })), date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// The key of the first local day that starts at or after `time`: that day itself when `time` is its
// exact midnight, otherwise the next one (36h past a midnight is always inside the next day, DST or not).
function firstLocalDayKeyFrom(time, timeZone) {
  const midnight = startOfLocalDay(new Date(time), timeZone).getTime();
  return localDateKey(new Date(midnight === time ? time : midnight + 36 * 60 * 60 * 1000), timeZone);
}

// The local-midnight instants of the last `days` calendar days, oldest first (the last one is
// today's). Steps back from one midnight to the previous by 12h into the middle of the prior day
// instead of subtracting 24h — a day is 23h/25h long across a DST change, so `midnight - N * 24h`
// lands on the wrong calendar day (or the wrong side of midnight) after one.
function recentLocalDayStarts(date, days, timeZone) {
  const starts = [];
  let start = startOfLocalDay(date, timeZone).getTime();
  for (let i = 0; i < days; i += 1) {
    starts.unshift(start);
    start = startOfLocalDay(new Date(start - 12 * 60 * 60 * 1000), timeZone).getTime();
  }
  return starts;
}

// "2026-09-23 10:14:14" in the given time zone: readable, unambiguous (year first) and sortable. The
// `timestamp` Flow tokens are ISO strings in UTC ("...T13:14:14.591Z"), fine for a script but wrong to
// drop into a timeline entry; this is the one to show a person.
function localTimeText(time, timeZone) {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return '';
  return formatter('text', timeZone, () => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' })).format(date);
}

function isValidTimeZone(timeZone) {
  try { new Intl.DateTimeFormat('en-US', { timeZone }); return true; }
  catch { return false; }
}

// How long history is kept at all: the engines cut periods and voltage events older than this, and the daily
// summaries are dropped past it (lib/store/retention.js). One place, so the three cannot drift apart.
const HISTORY_RETENTION_DAYS = 90;
const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

module.exports = { HISTORY_RETENTION_DAYS, HISTORY_RETENTION_MS, localTimeText, startOfLocalDay, recentLocalDayStarts, timezoneOffsetMinutes, localDateKey, firstLocalDayKeyFrom, isValidTimeZone };
