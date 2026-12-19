// Is the strap charging? Worked out from two kinds of evidence:
//
// 1. Strap events (packet type 0x30). Event numbers from OpenStrap protocol
//    lib/src/constants.dart [OS-P]: CHARGING_ON = 7, CHARGING_OFF = 8.
//    CONFIRMED on the user's strap (export 6736fead): on 2026-12-16 13:13:23 UTC it logged
//    event 21 (battery pack connected) + event 7, then 2 s later 22 (pack removed) + 8.
//    Event layout, seen on the user's strap: event number u16 LE at inner[2..4],
//    strap time (unix seconds) u32 LE at inner[4..8]. See PROTOCOL_NOTES.md.
//    So far these events have only arrived in the history download (61080005), never live,
//    so we also use:
// 2. The standard Battery Level reading (0x2A19, percent). If it goes up between two
//    readings, the strap is charging; if it goes down, it isn't. This is an observation,
//    not a protocol fact.

export const EVENT_CHARGING_ON = 7;
export const EVENT_CHARGING_OFF = 8;

// The first battery read after connecting says 100% before bonding (a placeholder, see
// PROTOCOL_NOTES.md), so jumps bigger than this are not treated as charging or draining.
const MAX_BELIEVABLE_STEP = 10;
// Two readings further apart than this don't count as a trend.
const MAX_GAP_MS = 2 * 60 * 60 * 1000;

const readU16 = (b, i) => b[i] | (b[i + 1] << 8);
const readU32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

// frame: a checked frame from parseFrame(). Returns { charging, atMs } or null.
export function chargingFromEvent(frame) {
  if (!frame || !frame.ok || frame.type !== 0x30 || frame.inner.length < 8) return null;
  const id = readU16(frame.inner, 2);
  if (id !== EVENT_CHARGING_ON && id !== EVENT_CHARGING_OFF) return null;
  return { charging: id === EVENT_CHARGING_ON, atMs: readU32(frame.inner, 4) * 1000 };
}

// prev / next: { percent, at } battery readings. Returns { charging, atMs } or null.
export function chargingFromReadings(prev, next) {
  if (!prev || !next || next.at <= prev.at || next.at - prev.at > MAX_GAP_MS) return null;
  const step = next.percent - prev.percent;
  if (step === 0 || Math.abs(step) > MAX_BELIEVABLE_STEP) return null;
  return { charging: step > 0, atMs: next.at };
}

// state: the current { charging, atMs } or null. Keeps whichever evidence is newest, so an
// old event replayed from the history download can't override a newer reading.
export function updateCharging(state, evidence) {
  if (!evidence) return state;
  if (state && state.atMs > evidence.atMs) return state;
  return evidence;
}
