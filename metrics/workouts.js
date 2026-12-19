// Workouts recorded in the app (Start/Stop, or added afterwards).
// Strain uses the fitted formula in strain.js (469 of the user's Whoop workouts, mean error 1.2).

import { activityStrain, strainFrom } from "./strain.js?v=6527467";

// Activity types: the user's most common ones in the Whoop export (workouts.csv), plus Other.
export const ACTIVITY_TYPES = ["Weightlifting", "Powerlifting", "Soccer", "Running", "Walking", "Manual Labor", "Golf", "Other"];

// The shortest workout worth saving (a Stop tapped by mistake straight after Start).
export const MIN_WORKOUT_S = 60;

// workout: { start, end, type } (unix seconds); records: decoded strap records.
// Returns the workout plus { ok, strain, minutes, averageHr, maxHr } or { ok: false, why }.
export function summariseWorkout(workout, records, hr) {
  const minutes = Math.round((workout.end - workout.start) / 60);
  if (!hr) return { ...workout, minutes, ok: false, why: "import your Whoop export first (it gives your resting and max heart rate)" };
  const r = activityStrain(records, workout.start, workout.end, hr);
  if (!r.ok) {
    // The strap only hands over its data when you Sync, so a fresh workout usually just needs one.
    const lastT = records.length ? Math.max(...records.map((x) => x.t)) : 0;
    const why = lastT < workout.end ? "Sync to see strain" : r.why;
    return { ...workout, minutes, ok: false, why };
  }
  return { ...workout, ...r, minutes, ok: true };
}

// Live strain while a workout runs, from the live heart-rate readings seen so far.
// samples: [{ at (ms), bpm }]. Rough: the phone only gets live readings while the app is open.
export function liveStrain(samples, startMs, nowMs, hr) {
  const good = samples.filter((s) => s.bpm > 0 && s.at >= startMs);
  if (!hr || good.length < 10) return null;
  const average = good.reduce((sum, s) => sum + s.bpm, 0) / good.length;
  return { strain: strainFrom((nowMs - startMs) / 60000, average, hr), averageHr: Math.round(average) };
}

// "1:05:09" or "12:04"
export function formatElapsed(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + sec : m + ":" + sec;
}

// The longest workout the app accepts when times are typed in (catches a wrong day or AM/PM).
export const MAX_WORKOUT_S = 10 * 3600;

// Checks typed-in start and end times (unix seconds) before a workout is saved or edited.
// others: the other saved workouts (not the one being edited). Returns "" if fine, else what to fix.
export function checkWorkoutTimes(start, end, others, nowS) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "Enter both a start and an end time.";
  if (end <= start) return "The end time has to be after the start time.";
  if (end - start < MIN_WORKOUT_S) return "A workout has to be at least a minute long.";
  if (end - start > MAX_WORKOUT_S) return "That's over 10 hours. Check the day and AM/PM.";
  if (end > nowS + 60) return "That ends in the future. Check the times.";
  const clash = others.find((w) => start < w.end && end > w.start);
  if (clash) return "That overlaps another saved workout (" + clash.type + "). Change the times or edit that one.";
  return "";
}

// Unix seconds -> "2026-12-18T17:05" in local time, the format a datetime-local box uses.
export function toLocalInput(seconds) {
  const d = new Date(seconds * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// "2026-12-18T17:05" (local time) -> unix seconds, or NaN if blank.
export function fromLocalInput(text) {
  return text ? Math.floor(new Date(text).getTime() / 1000) : NaN;
}
