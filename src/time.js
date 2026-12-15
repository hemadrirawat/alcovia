export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Real time plus an offset kept in the DB, so fast-forwarding survives a restart. */
export class Clock {
  constructor(db, real = Date.now) {
    this.db = db;
    this.real = real;
    this.offset = db.getKv('clock_offset') ?? 0;
  }
  now() { return this.real() + this.offset; }
  set(ts) {
    this.offset = ts - this.real();
    this.db.setKv('clock_offset', this.offset);
  }
}

const formatters = new Map();
/** Wall-clock fields of an instant in a named timezone, independent of the server's own timezone. */
export function localParts(ts, tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  const p = Object.fromEntries(formatters.get(tz).formatToParts(ts).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

export function dayKey(ts, tz) {
  const p = localParts(ts, tz);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** The instant of "HH:MM" local time, `addDays` after the local date of `ts`. */
export function atLocalTime(ts, hhmm, tz, addDays = 0) {
  const { y, mo, d } = localParts(ts, tz);
  const [h, mi] = hhmm.split(':').map(Number);
  const wanted = Date.UTC(y, mo - 1, d + addDays, h, mi);
  let guess = wanted;
  for (let i = 0; i < 2; i++) { // the second pass settles DST edges; IST has none
    const p = localParts(guess, tz);
    guess += wanted - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  }
  return guess;
}

export function nextLocalTime(ts, hhmm, tz) {
  const today = atLocalTime(ts, hhmm, tz);
  return today > ts ? today : atLocalTime(ts, hhmm, tz, 1);
}

/** Sending is allowed in [start, end): 8:00 PM sharp is already quiet. */
export function nextAllowed(ts, { timezone, sendWindow }) {
  const open = atLocalTime(ts, sendWindow.start, timezone);
  const close = atLocalTime(ts, sendWindow.end, timezone);
  if (ts < open) return open;
  if (ts < close) return ts;
  return atLocalTime(ts, sendWindow.start, timezone, 1);
}

export function formatLocal(ts, tz) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(ts);
}
