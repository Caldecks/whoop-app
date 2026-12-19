// One past day on the Today tab: the night you woke from that day, plus that day's workouts.
// Uses the app's own night when there is one, otherwise the Whoop export row for that day.
// Pure functions (no storage), so they can be tested.

import { localDate } from "./trends.js?v=6527467";

const num = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? x : null;
};

// "2026-12-18" -> "2026-12-17" (days = -1). Works on the calendar date, so daylight saving can't skip a day.
export function shiftDate(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + days, 12).getTime() / 1000);
}

// The night you woke from on `date`: 6 PM the evening before to 6 PM that day (the same
// windows as nightWindowsBetween in trends.js).
export function nightWindowForDate(date) {
  const [y, m, d] = date.split("-").map(Number);
  return { date, start: Math.floor(new Date(y, m - 1, d - 1, 18).getTime() / 1000), end: Math.floor(new Date(y, m - 1, d, 18).getTime() / 1000) };
}

// The user's own sleep times for `date` from the sleep_edits rows, or null (none, or undone).
export function sleepTimesFor(date, edits) {
  const e = edits.find((x) => x.date === date);
  return e && !e.undone && Number.isFinite(e.start) && Number.isFinite(e.end) ? { start: e.start, end: e.end } : null;
}

// "13:05" -> "1:05 PM"
export function clock12(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return (h % 12 || 12) + ":" + String(m).padStart(2, "0") + (h < 12 ? " AM" : " PM");
}

// Unix seconds -> "1:05 PM" in the phone's local time.
const unixClock = (t) => {
  const d = new Date(t * 1000);
  return clock12(d.getHours() + ":" + d.getMinutes());
};

// The earliest day there is anything to show (Whoop export, app nights or workouts).
export function firstDay(exportRows, nights, workouts) {
  const dates = [];
  for (const r of exportRows) {
    if (r.file === "physiological_cycles.csv") dates.push((r.data["Wake onset"] || r.data["Cycle start time"] || "").slice(0, 10));
    if (r.file === "workouts.csv") dates.push((r.data["Workout start time"] || "").slice(0, 10));
  }
  for (const n of nights) dates.push(n.date);
  for (const w of workouts) dates.push(localDate(w.start));
  const good = dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  return good.length ? good[0] : null;
}

// date: "YYYY-MM-DD". Whoop export times are written in the strap's local time, so their
// date and clock are read straight from the text.
export function dayView(date, exportRows, nights, workouts) {
  let night = null;
  let dayStrain = null;
  const appNight = nights.find((n) => n.date === date);
  const cycle = exportRows.find(
    (r) => r.file === "physiological_cycles.csv" && (r.data["Wake onset"] || r.data["Cycle start time"] || "").slice(0, 10) === date,
  );
  if (cycle) dayStrain = num(cycle.data["Day Strain"]);
  if (appNight) {
    night = {
      source: "app",
      recovery: appNight.recovery ?? null,
      asleepMin: appNight.asleepMin ?? null,
      needMin: appNight.needMin ?? null,
      sleepPerformance: appNight.sleepPerformance ?? null,
      efficiency: appNight.efficiency ?? null,
      hrv: appNight.hrv ?? null,
      rhr: appNight.rhr ?? null,
      breathing: appNight.breathing ?? null,
      from: appNight.start ? unixClock(appNight.start) : null,
      to: appNight.end ? unixClock(appNight.end) : null,
      cutShort: !!appNight.cutShort,
      edited: !!appNight.edited,
    };
  } else if (cycle) {
    const d = cycle.data;
    const clock = (text) => (text && text.length >= 16 ? clock12(text.slice(11, 16)) : null);
    night = {
      source: "whoop",
      recovery: num(d["Recovery score %"]),
      asleepMin: num(d["Asleep duration (min)"]),
      needMin: num(d["Sleep need (min)"]),
      sleepPerformance: num(d["Sleep performance %"]),
      efficiency: num(d["Sleep efficiency %"]),
      hrv: num(d["Heart rate variability (ms)"]),
      rhr: num(d["Resting heart rate (bpm)"]),
      breathing: num(d["Respiratory rate (rpm)"]),
      from: clock(d["Sleep onset"]),
      to: clock(d["Wake onset"]),
      cutShort: false,
      edited: false,
    };
  }
  const whoopWorkouts = exportRows
    .filter((r) => r.file === "workouts.csv" && (r.data["Workout start time"] || "").slice(0, 10) === date)
    .sort((a, b) => (a.data["Workout start time"] < b.data["Workout start time"] ? -1 : 1))
    .map((r) => ({
      type: r.data["Activity name"] || "Workout",
      from: clock12(r.data["Workout start time"].slice(11, 16)),
      to: r.data["Workout end time"] ? clock12(r.data["Workout end time"].slice(11, 16)) : null,
      minutes: num(r.data["Duration (min)"]),
      strain: num(r.data["Activity Strain"]),
      averageHr: num(r.data["Average HR (bpm)"]),
      maxHr: num(r.data["Max HR (bpm)"]),
    }));
  const appWorkouts = workouts.filter((w) => localDate(w.start) === date).sort((a, b) => a.start - b.start);
  return { date, night, dayStrain, whoopWorkouts, appWorkouts };
}
