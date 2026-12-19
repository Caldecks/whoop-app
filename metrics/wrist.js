// When the strap was off the wrist.
// Sources: OpenStrap constants.dart EventId WRIST_ON = 9, WRIST_OFF = 10. Confirmed in the user's
// captures (2026-12-17): 8 WRIST_ON and 5 WRIST_OFF event frames (type 0x30, event id u16 LE at
// inner[2:4], strap time u32 LE at inner[4:8]), e.g. 300a0900b787226b707c0000 = WRIST_ON at
// 2026-12-16 12:44:39Z, while getting up. History records with heart rate 0 also mean "off wrist"
// ([WU] + OpenStrap, PROTOCOL_NOTES record layout).
// Our choices: an off period runs from WRIST_OFF to the next WRIST_ON; if no WRIST_ON follows, it
// ends at the first reading with a heart rate again. A run of heart-rate-0 readings of 2 minutes
// or more also counts as off wrist (shorter runs are just missed beats).

export const WRIST_ON = 9;
export const WRIST_OFF = 10;
export const ZERO_RUN_S = 120;

const readU16 = (b, i) => b[i] | (b[i + 1] << 8);
const readU32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

// Parsed frame -> { on: true|false, atMs } or null.
export function wristEventFromFrame(frame) {
  if (!frame || !frame.ok || frame.type !== 0x30 || frame.inner.length < 8) return null;
  const id = readU16(frame.inner, 2);
  if (id !== WRIST_ON && id !== WRIST_OFF) return null;
  return { on: id === WRIST_ON, atMs: readU32(frame.inner, 4) * 1000 };
}

// events: [{ on, atMs }]; records: [{ t, bpm }] (any order). Returns merged [{ start, end }] in
// unix seconds, oldest first. An off period still open at the end runs to nowS.
export function offWristPeriods(events, records, nowS = Date.now() / 1000) {
  const recs = [...records].sort((a, b) => a.t - b.t);
  const periods = [];
  // 1. From the strap's own events.
  const evs = [...events].sort((a, b) => a.atMs - b.atMs);
  for (let i = 0; i < evs.length; i++) {
    if (evs[i].on) continue;
    const start = evs[i].atMs / 1000;
    const nextOn = evs.slice(i + 1).find((e) => e.on);
    let end = nextOn ? nextOn.atMs / 1000 : null;
    if (end === null) {
      const back = recs.find((r) => r.t > start && r.bpm > 0);
      end = back ? back.t : nowS;
    }
    if (end > start) periods.push({ start, end });
  }
  // 2. Long runs of heart rate 0.
  let zeroStart = null;
  let last = null;
  const closeZero = () => {
    if (zeroStart !== null && last - zeroStart >= ZERO_RUN_S) periods.push({ start: zeroStart, end: last + 1 });
    zeroStart = null;
  };
  for (const r of recs) {
    if (r.bpm === 0) {
      if (zeroStart === null) zeroStart = r.t;
      last = r.t;
    } else closeZero();
  }
  closeZero();
  // Merge overlaps.
  periods.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const p of periods) {
    const prev = merged[merged.length - 1];
    if (prev && p.start <= prev.end) prev.end = Math.max(prev.end, p.end);
    else merged.push({ ...p });
  }
  return merged;
}

// Records outside the off-wrist periods.
export function onWristOnly(records, periods) {
  if (!periods.length) return records;
  return records.filter((r) => !periods.some((p) => r.t >= p.start && r.t < p.end));
}

// Seconds of off-wrist time between from and to.
export function offWristSeconds(periods, from, to) {
  return periods.reduce((s, p) => s + Math.max(0, Math.min(p.end, to) - Math.max(p.start, from)), 0);
}
