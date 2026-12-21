// Guess workouts the user forgot to Start/Stop, from the strap's heart rate.
//
// Whoop's own auto-detection isn't published, so this is OUR method, tuned to the user's data:
//   1. Average the heart rate per minute (a minute needs 30+ readings).
//   2. "Active" minute = average at or above the user's typical workout heart rate: the 10th
//      percentile of average HR over their past workouts (Whoop export + workouts recorded in the
//      app). For the user's 469 Whoop workouts that is 95 bpm.
//   3. Join active minutes with breaks of up to 5 min (rests between sets; our choice). A data
//      gap longer than 2 min ends the stretch.
//   4. Keep stretches at least as long as the user's 10th-percentile workout (16 min, min 10)
//      whose strain (strain.js formula) reaches their 10th-percentile workout strain (4.6).
//   5. Drop anything overlapping sleep, a saved workout, or a suggestion already dismissed.
// Activity type: the most common type among the 10 most similar past workouts (length, average
// HR, time of day). Leave-one-out on the user's 469 workouts: right 47% of the time (always
// guessing Weightlifting: 27%), so the user can change it before adding.

import { activityStrain } from "./strain.js?v=5459268";
import { ACTIVITY_TYPES } from "./workouts.js?v=5459268";

export const READINGS_PER_MINUTE_MIN = 30;
export const BREAK_MAX_MIN = 5;
export const DATA_GAP_MAX_MIN = 2;
export const MIN_WORKOUT_MIN = 10;
export const TYPE_NEIGHBOURS = 10;

const percentile = (values, p) => {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(p * (a.length - 1))] : null;
};

// Export times are the user's local clock, with the offset in "Cycle timezone" ("UTC-06:00").
function exportTime(text, zone) {
  const m = /UTC([+-]\d{2}):?(\d{2})/.exec(zone || "");
  if (!text || !m) return null;
  const ms = Date.parse(text.replace(" ", "T") + m[1] + ":" + m[2]);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

// Hour of day (0-24, local) for a unix time.
const localHour = (t) => {
  const d = new Date(t * 1000);
  return d.getHours() + d.getMinutes() / 60;
};

// exportRows: stored Whoop export rows; appWorkouts: summarised app workouts (ok ones count).
export function workoutProfile(exportRows, appWorkouts = []) {
  const examples = [];
  for (const r of exportRows) {
    if (r.file !== "workouts.csv") continue;
    const d = r.data;
    const start = exportTime(d["Workout start time"], d["Cycle timezone"]);
    const ex = {
      minutes: parseFloat(d["Duration (min)"]),
      averageHr: parseFloat(d["Average HR (bpm)"]),
      strain: parseFloat(d["Activity Strain"]),
      hour: start === null ? null : parseInt(d["Workout start time"].slice(11, 13), 10) + parseInt(d["Workout start time"].slice(14, 16), 10) / 60,
      type: d["Activity name"],
    };
    if (Number.isFinite(ex.minutes) && Number.isFinite(ex.averageHr)) examples.push(ex);
  }
  for (const w of appWorkouts) {
    if (w.ok) examples.push({ minutes: w.minutes, averageHr: w.averageHr, strain: w.strain, hour: localHour(w.start), type: w.type });
  }
  if (examples.length < 10) return null; // not enough history to know what a workout looks like
  return {
    examples,
    minAverageHr: percentile(examples.map((e) => e.averageHr), 0.1),
    minMinutes: Math.max(MIN_WORKOUT_MIN, percentile(examples.map((e) => e.minutes), 0.1)),
    minStrain: percentile(examples.map((e) => e.strain), 0.1),
  };
}

// Most common type among the most similar past workouts. Whoop's generic "Activity" -> "Other".
export function guessType(examples, { minutes, averageHr, hour }) {
  const distance = (e) => {
    let dh = e.hour === null ? 6 : Math.abs(e.hour - hour);
    dh = Math.min(dh, 24 - dh);
    return Math.hypot((e.minutes - minutes) / 30, (e.averageHr - averageHr) / 10, dh / 3);
  };
  const nearest = [...examples].sort((a, b) => distance(a) - distance(b)).slice(0, TYPE_NEIGHBOURS);
  const votes = {};
  for (const e of nearest) {
    const type = ACTIVITY_TYPES.includes(e.type) ? e.type : "Other";
    votes[type] = (votes[type] || 0) + 1;
  }
  return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || "Other";
}

// Per-minute average heart rate: Map(minute index -> average bpm), minutes with enough readings.
export function minuteAverages(records) {
  const sums = new Map();
  for (const r of records) {
    if (!(r.bpm > 0)) continue;
    const m = Math.floor(r.t / 60);
    const s = sums.get(m) || { total: 0, n: 0 };
    s.total += r.bpm;
    s.n++;
    sums.set(m, s);
  }
  const out = new Map();
  for (const [m, s] of sums) if (s.n >= READINGS_PER_MINUTE_MIN) out.set(m, s.total / s.n);
  return out;
}

// Stretches of active minutes: [{ start, end }] in unix seconds.
export function activeStretches(minutes, threshold) {
  const keys = [...minutes.keys()].sort((a, b) => a - b);
  const stretches = [];
  let current = null;
  let lastActive = null;
  let lastData = null;
  for (const m of keys) {
    if (current && (m - lastData > DATA_GAP_MAX_MIN + 1 || m - lastActive > BREAK_MAX_MIN + 1)) {
      stretches.push(current);
      current = null;
    }
    if (minutes.get(m) >= threshold) {
      if (!current) current = { start: m * 60, end: m * 60 + 60 };
      current.end = m * 60 + 60;
      lastActive = m;
    }
    lastData = m;
  }
  if (current) stretches.push(current);
  return stretches;
}

const overlapShare = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start)) / (a.end - a.start);

// records: decoded strap records; hr: { resting, max }; profile: from workoutProfile();
// avoid: [{ start, end }] for sleep, saved workouts and dismissed suggestions.
export function findWorkouts(records, hr, profile, avoid = []) {
  if (!hr || !profile) return [];
  const found = [];
  for (const s of activeStretches(minuteAverages(records), profile.minAverageHr)) {
    if ((s.end - s.start) / 60 < profile.minMinutes) continue;
    if (avoid.some((a) => overlapShare(s, a) > 0.25)) continue;
    const r = activityStrain(records, s.start, s.end, hr);
    if (!r.ok || r.averageHr < profile.minAverageHr || r.strain < profile.minStrain) continue;
    found.push({ ...s, ...r, type: guessType(profile.examples, { minutes: r.minutes, averageHr: r.averageHr, hour: localHour(s.start) }) });
  }
  return found;
}
