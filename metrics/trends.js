// Day-by-day history for the Trends tab: the official Whoop export (Whoop's own numbers) joined
// with the nights this app worked out itself. Where both have the same date, the app's wins.
// Pure functions, so they can be tested.

import { lastNightWindow } from "./today.js?v=5459268";

// "YYYY-MM-DD" in the phone's local time.
export function localDate(unixSec) {
  const d = new Date(unixSec * 1000);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// The night windows (6 PM to 6 PM, see lastNightWindow) that the stored strap data touches,
// as { date (the day you woke), start, end }. firstT/lastT: unix seconds of the stored data.
export function nightWindowsBetween(firstT, lastT) {
  const out = [];
  // lastNightWindow(x) starts at the latest 6 PM at least 12 h before x, so this is the
  // window that contains firstT.
  const sixPm = new Date(lastNightWindow(firstT + 12 * 3600).start * 1000);
  while (sixPm.getTime() / 1000 <= lastT && out.length < 4000) {
    const start = Math.floor(sixPm.getTime() / 1000);
    sixPm.setDate(sixPm.getDate() + 1); // next 6 PM, safe across daylight-saving changes
    const end = Math.floor(sixPm.getTime() / 1000);
    out.push({ date: localDate(end - 6 * 3600), start, end });
  }
  return out;
}

const num = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? x : null;
};

// exportRows: stored whoop_export rows; appNights: rows from the nights store.
// Returns [{ date, source: "whoop" | "app", recovery, asleepMin, needMin, hrv, rhr }] oldest first.
export function dailyHistory(exportRows, appNights) {
  const byDate = new Map();
  for (const r of exportRows) {
    if (r.file !== "physiological_cycles.csv") continue;
    const d = r.data;
    // The day you woke up, to match the app's nights. Fall back to the cycle start date.
    const date = (d["Wake onset"] || d["Cycle start time"] || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    byDate.set(date, {
      date,
      source: "whoop",
      recovery: num(d["Recovery score %"]),
      asleepMin: num(d["Asleep duration (min)"]),
      needMin: num(d["Sleep need (min)"]),
      hrv: num(d["Heart rate variability (ms)"]),
      rhr: num(d["Resting heart rate (bpm)"]),
      breathing: num(d["Respiratory rate (rpm)"]),
    });
  }
  for (const n of appNights) {
    byDate.set(n.date, {
      date: n.date,
      source: "app",
      recovery: n.recovery ?? null,
      asleepMin: n.asleepMin ?? null,
      needMin: n.needMin ?? null,
      hrv: n.hrv ?? null,
      rhr: n.rhr ?? null,
      breathing: n.breathing ?? null,
      cutShort: !!n.cutShort,
    });
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

export const RANGES = {
  "2w": { label: "2 weeks", days: 14, group: "day" },
  "3m": { label: "3 months", days: 91, group: "week" },
  "1y": { label: "1 year", days: 365, group: "week" },
  all: { label: "All", days: Infinity, group: "month" },
};

const FIELDS = ["recovery", "asleepMin", "needMin", "hrv", "rhr", "breathing"];

// Days inside the range ending at `today` (YYYY-MM-DD), grouped into days, weeks (starting
// Monday) or months, each field averaged over the days that have it. Each point:
// { date (first day of the group), label, days, source ("whoop" | "app" | "mixed"), ...fields }.
export function rangeSeries(daily, rangeKey, today) {
  const range = RANGES[rangeKey];
  const end = new Date(today + "T12:00:00");
  const startDate = Number.isFinite(range.days) ? new Date(end.getTime() - (range.days - 1) * 86400000) : null;
  const from = startDate ? localDate(startDate.getTime() / 1000) : "0000-00-00";
  const groups = new Map();
  for (const day of daily) {
    if (day.date < from || day.date > today) continue;
    const key = groupKey(day.date, range.group);
    const g = groups.get(key) || { date: key, days: [], sources: new Set() };
    g.days.push(day);
    g.sources.add(day.source);
    groups.set(key, g);
  }
  // Empty slots for days/weeks/months with no data, so gaps in the record stay visible.
  if (groups.size) {
    const first = startDate ? groupKey(from, range.group) : [...groups.keys()].sort()[0];
    const last = groupKey(today, range.group);
    for (let key = first, guard = 0; key <= last && guard < 2000; key = nextGroup(key, range.group), guard++) {
      if (!groups.has(key)) groups.set(key, { date: key, days: [], sources: new Set() });
    }
  }
  return [...groups.values()]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((g) => {
      const point = { date: g.date, label: groupLabel(g.date, range.group), days: g.days.length, source: g.sources.size > 1 ? "mixed" : g.sources.size ? [...g.sources][0] : "none" };
      for (const f of FIELDS) {
        const vals = g.days.map((d) => d[f]).filter((v) => v !== null && v !== undefined);
        point[f] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      }
      if (range.group === "day") point.cutShort = !!(g.days[0] && g.days[0].cutShort);
      return point;
    });
}

function groupKey(date, group) {
  if (group === "day") return date;
  if (group === "month") return date.slice(0, 7) + "-01";
  const d = new Date(date + "T12:00:00");
  const back = (d.getDay() + 6) % 7; // days since Monday
  return localDate((d.getTime() - back * 86400000) / 1000);
}

function nextGroup(key, group) {
  const d = new Date(key + "T12:00:00");
  if (group === "day") d.setDate(d.getDate() + 1);
  else if (group === "week") d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  return localDate(d.getTime() / 1000);
}

function groupLabel(date, group) {
  const d = new Date(date + "T12:00:00");
  if (group === "day") return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  if (group === "week") return "Week of " + d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  return d.toLocaleDateString([], { month: "long", year: "numeric" });
}

// Average of a field over the points that have it (for the chart headers).
export function average(points, field) {
  const vals = points.map((p) => p[field]).filter((v) => v !== null && v !== undefined);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}
