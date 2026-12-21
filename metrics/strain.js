// Activity strain, approximating Whoop's 0-21 "Activity Strain".
//
// NOT a published formula. Fitted on 2026-12-16 to the user's own Whoop export: 469 workouts
// (duration, average HR, Whoop's Activity Strain), 4/5 used to fit, 1/5 held back to test.
// Shape: Banister-style exponential weighting of heart-rate reserve, with all constants fitted.
//   x      = (average HR - resting HR) / (max HR - resting HR), floored at 0
//   load   = minutes * x * e^(4.0 * x)
//   strain = -4.05 + 2.74 * ln(1 + load), kept within 0..21
// Result on the 94 held-back workouts: mean error 1.18 points, 90% within 2.09.
// Known bias: soccer reads ~1.7 low (stop-start effort), running ~0.8 high.
// Built for single activities: applied to whole days it reads ~2 points high (see DESIGN.md).

export const FIT = { c: 4.0, a: -4.05, b: 2.74, workouts: 469, meanError: 1.18, within90: 2.09 };
export const MIN_COVERAGE = 0.8; // our choice: need heart rate for 80% of the activity

// Personal numbers from the stored Whoop export rows: resting HR = median of the newest 30
// nights (same as the baseline card); max HR = the highest "Max HR" Whoop ever recorded.
export function personalHeartRates(rows, restingMedian) {
  let maxHr = null;
  for (const r of rows) {
    const v = parseFloat(r.data && r.data["Max HR (bpm)"]);
    if (Number.isFinite(v) && (maxHr === null || v > maxHr)) maxHr = v;
  }
  if (maxHr === null || !Number.isFinite(restingMedian)) return null;
  return { resting: restingMedian, max: maxHr };
}

export function strainFrom(minutes, averageHr, hr) {
  const x = Math.max(0, (averageHr - hr.resting) / (hr.max - hr.resting));
  const load = minutes * x * Math.exp(FIT.c * x);
  const strain = FIT.a + FIT.b * Math.log(1 + load);
  return Math.round(Math.min(21, Math.max(0, strain)) * 10) / 10;
}

// records: decoded records ({ t, subsec, bpm }); start/end in unix seconds.
// Returns { strain, minutes, averageHr, maxHr, coverage, ok, why }.
export function activityStrain(records, start, end, hr) {
  const inside = records.filter((r) => r.t >= start && r.t < end && r.bpm > 0);
  const minutes = (end - start) / 60;
  // Readings come every ~0.96 s, so coverage = readings x 0.961 s / length.
  const coverage = Math.min(1, (inside.length * 0.961) / (end - start));
  if (!inside.length || coverage < MIN_COVERAGE) {
    return { ok: false, why: "heart rate for only " + Math.round(coverage * 100) + "% of that time", coverage, minutes };
  }
  const averageHr = inside.reduce((s, r) => s + r.bpm, 0) / inside.length;
  const maxHr = Math.max(...inside.map((r) => r.bpm));
  return {
    ok: true,
    strain: strainFrom(minutes, averageHr, hr),
    minutes: Math.round(minutes),
    averageHr: Math.round(averageHr),
    maxHr,
    coverage: Math.round(coverage * 100) / 100,
  };
}

// ---- All-day strain (estimate) ----
// NOT Whoop's formula. Fitted 2026-12-19 by tools/fit_day_strain.py to the user's Whoop export:
// 1,151 days (Whoop's Day Strain, day average HR, that day's workouts), the newest 231 held back.
//   day load   = workout loads (as in strainFrom) + K * rest minutes * x * e^(C x)
//                x from the average HR outside workouts
//   day strain = a + 2.74 * ln(1 + day load), kept within 0..21 (same log scale as workouts)
// Held back: mean error 1.99 points (guessing the usual day: 3.96), 56% within 2, 90% within 3.41.
// A "day" is like Whoop's: from falling asleep the night before until falling asleep again (or now).
export const DAY_FIT = { a: -1.75, k: 0.1, c: 8.0, days: 1151, meanError: 1.99, within90: 3.41 };
export const DAY_MIN_COVERAGE = 0.5; // our choice: need heart rate for half the time outside workouts

// The load our workout formula gives before the log scale.
export function workoutLoad(minutes, averageHr, hr) {
  const x = Math.max(0, (averageHr - hr.resting) / (hr.max - hr.resting));
  return minutes * x * Math.exp(FIT.c * x);
}

export function dayStrainFrom(workoutLoads, restMinutes, restAverageHr, hr) {
  const x = Math.max(0, (restAverageHr - hr.resting) / (hr.max - hr.resting));
  const load = workoutLoads + DAY_FIT.k * restMinutes * x * Math.exp(DAY_FIT.c * x);
  const strain = DAY_FIT.a + FIT.b * Math.log(1 + load);
  return Math.round(Math.min(21, Math.max(0, strain)) * 10) / 10;
}

// records: decoded records; start/end: unix seconds of the day; workouts: summarised workouts
// ({ start, end, ok, minutes, averageHr }). Returns { ok, strain, restAverageHr, coverage, workouts } or { ok: false, why }.
export function dayStrain(records, start, end, workouts, hr) {
  if (!hr) return { ok: false, why: "needs your Whoop history" };
  // Workouts with their own strain count as workout load; the rest of the day is "rest".
  // A workout without strain yet (not synced) is simply part of the rest.
  const counted = workouts.filter((w) => w.ok && w.end > start && w.start < end);
  const clip = (w) => ({ start: Math.max(w.start, start), end: Math.min(w.end, end), averageHr: w.averageHr });
  const parts = counted.map(clip);
  const loads = parts.reduce((n, w) => n + workoutLoad((w.end - w.start) / 60, w.averageHr, hr), 0);
  const restSeconds = end - start - parts.reduce((n, w) => n + (w.end - w.start), 0);
  const rest = records.filter((r) => r.t >= start && r.t < end && r.bpm > 0 && !parts.some((w) => r.t >= w.start && r.t < w.end));
  const coverage = restSeconds > 0 ? Math.min(1, (rest.length * 0.961) / restSeconds) : 1;
  if (restSeconds > 0 && coverage < DAY_MIN_COVERAGE) {
    return { ok: false, why: "heart rate for only " + Math.round(coverage * 100) + "% of the day" };
  }
  const restAverageHr = rest.length ? rest.reduce((n, r) => n + r.bpm, 0) / rest.length : hr.resting;
  return {
    ok: true,
    strain: dayStrainFrom(loads, restSeconds / 60, restAverageHr, hr),
    restAverageHr: Math.round(restAverageHr),
    coverage: Math.round(coverage * 100) / 100,
    workouts: counted.length,
  };
}
