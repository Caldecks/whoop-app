// Sleep detection from the strap's motion, plus the night's resting heart rate and HRV.
//
// Method (stillness), based on van Hees et al. 2015 (PLoS ONE e0142533, PMC4646630):
//   - Work in 5-second epochs. Per epoch, average the accelerometer and take the arm angle
//     atan(a / sqrt(b² + c²)) in degrees.
//   - An epoch "moved" if the angle changed by more than 5° from the previous epoch.
//   - "Sustained inactivity" = no movement for at least 5 minutes. Those stretches count as asleep.
// Our adaptations (NOT from the paper), because the Whoop axis that points out of the skin is
// unconfirmed: we compute the angle for all three axes and call an epoch moved if ANY of them
// changed by more than 5°. On the user's first night all three agreed (PROGRESS.md).
// The paper took the sleep window from a sleep diary; we have none, so (our choice) still
// stretches less than JOIN_GAP_S apart are joined, and the longest joined stretch of at least
// MIN_SLEEP_S is the night's sleep. Not a medical measurement; sleep stages are not estimated.

import { hrvWindows } from "./hrv.js?v=5459268";
import { nightBreathing } from "./breathing.js?v=5459268";

export const EPOCH_S = 5; // van Hees 2015
export const ANGLE_CHANGE_DEG = 5; // van Hees 2015
export const MIN_STILL_S = 5 * 60; // van Hees 2015
export const JOIN_GAP_S = 20 * 60; // our choice: short wake-ups don't split the night
export const MIN_SLEEP_S = 60 * 60; // our choice: shorter still spells are not a night's sleep
export const MISSING_S = 120; // our choice: a hole in the data longer than this breaks a stretch

// records: [{ t, subsec, bpm, rr, accel: [x, y, z] }]. Returns 5-s epochs with a moved flag.
export function epochs(records) {
  const groups = new Map();
  for (const r of records) {
    if (!r.accel) continue;
    const e = Math.floor(r.t / EPOCH_S) * EPOCH_S;
    const g = groups.get(e) || { t: e, sum: [0, 0, 0], n: 0 };
    for (let i = 0; i < 3; i++) g.sum[i] += r.accel[i];
    g.n++;
    groups.set(e, g);
  }
  const list = [...groups.values()].sort((a, b) => a.t - b.t);
  let prev = null;
  for (const g of list) {
    const a = g.sum.map((v) => v / g.n);
    g.angles = [0, 1, 2].map((i) => {
      const others = a.filter((_, j) => j !== i);
      return (Math.atan(a[i] / Math.hypot(others[0], others[1])) * 180) / Math.PI;
    });
    // The first epoch after a hole in the data counts as moved: we don't know what happened.
    g.moved = !prev || g.t - prev.t > MISSING_S || g.angles.some((x, i) => Math.abs(x - prev.angles[i]) > ANGLE_CHANGE_DEG);
    prev = g;
  }
  return list;
}

// Runs of still epochs lasting at least MIN_STILL_S: [{ start, end }] in unix seconds.
export function stillBouts(eps) {
  const bouts = [];
  let start = null;
  let last = null;
  const close = () => {
    if (start !== null && last + EPOCH_S - start >= MIN_STILL_S) bouts.push({ start, end: last + EPOCH_S });
    start = null;
  };
  for (const e of eps) {
    if (e.moved) close();
    else {
      if (start === null) start = e.t;
      last = e.t;
    }
  }
  close();
  return bouts;
}

// The longest group of still bouts (joined across short gaps), or null.
export function sleepPeriod(bouts) {
  let best = null;
  let cur = null;
  for (const b of bouts) {
    if (cur && b.start - cur.end <= JOIN_GAP_S) {
      cur.end = b.end;
      cur.bouts.push(b);
    } else {
      cur = { start: b.start, end: b.end, bouts: [b] };
    }
    if (cur.end - cur.start >= MIN_SLEEP_S && (!best || cur.end - cur.start > best.end - best.start)) best = { ...cur, bouts: [...cur.bouts] };
  }
  return best;
}

// Resting HR: lowest 5-minute average HR inside the sleep period (DESIGN.md plan; the
// "nocturnal RHR" citation is unconfirmed). Blocks need >= 80% of their readings (our choice).
export function restingHeartRate(records, start, end) {
  const blocks = new Map();
  for (const r of records) {
    if (r.t < start || r.t >= end || !(r.bpm > 0)) continue;
    const b = Math.floor((r.t - start) / 300);
    const x = blocks.get(b) || { sum: 0, n: 0 };
    x.sum += r.bpm;
    x.n++;
    blocks.set(b, x);
  }
  const full = 300 / 0.961; // records arrive about every 0.961 s (PROTOCOL_NOTES)
  const avgs = [...blocks.values()].filter((x) => x.n >= 0.8 * full).map((x) => x.sum / x.n);
  return avgs.length ? Math.round(Math.min(...avgs)) : null;
}

// The still bouts inside times the user typed in ({ start, end }), cut to fit.
export function periodFromTimes(bouts, times) {
  const inside = bouts
    .map((b) => ({ start: Math.max(b.start, times.start), end: Math.min(b.end, times.end) }))
    .filter((b) => b.end > b.start);
  return { start: times.start, end: times.end, bouts: inside };
}

// One night: when, how long asleep, resting HR and HRV. records must cover the night.
// times: optional { start, end } the user set (Phase 9b); it replaces the detected sleep period.
// Inside it, asleep time is still the strap's still spells, so lying awake doesn't count.
export function analyseNight(records, times = null) {
  const recs = [...records].sort((a, b) => a.t - b.t || a.subsec - b.subsec);
  if (!recs.length) return null;
  const bouts = stillBouts(epochs(recs));
  const period = times ? periodFromTimes(bouts, times) : sleepPeriod(bouts);
  if (!period) return null;
  const asleepS = period.bouts.reduce((s, b) => s + (b.end - b.start), 0);
  const inBedS = period.end - period.start;
  const inside = recs.filter((r) => r.t >= period.start && r.t < period.end);
  const windows = hrvWindows(inside).filter((w) => w.ok);
  const rmssds = windows.map((w) => w.rmssd).sort((a, b) => a - b);
  return {
    start: period.start,
    end: period.end,
    asleepMin: Math.round(asleepS / 60),
    inBedMin: Math.round(inBedS / 60),
    efficiency: Math.round((asleepS / inBedS) * 100),
    // The recording stopped while still asleep (flat battery, or synced before waking).
    cutShort: recs[recs.length - 1].t - period.end < 10 * 60,
    edited: Boolean(times),
    rhr: restingHeartRate(inside, period.start, period.end),
    // Night HRV: median RMSSD of the clean 5-minute blocks while asleep (our choice of summary).
    hrv: rmssds.length ? Math.round(rmssds[Math.floor(rmssds.length / 2)]) : null,
    hrvBlocks: rmssds.length,
    // Breathing rate (breaths/min) from heartbeat timing while asleep, see breathing.js.
    breathing: nightBreathing(inside, period)?.rate ?? null,
  };
}
