// Quarterly and yearly reviews (Phase 10, asked for 2026-12-21).
// Averages per quarter or year from the Whoop export (Whoop's own numbers) and the nights and
// workouts this app worked out. Where both have the same date, the app's night wins (as in
// trends.js). Pure functions, so they can be tested. A wellness summary, not medical advice.

const num = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? x : null;
};

// A period needs this many days with data before its averages are shown.
export const MIN_DAYS = { quarter: 14, year: 45 };

// What each line of the review is, and which way is "better" (+1 higher, -1 lower, 0 neither).
// "change" = the smallest difference worth pointing out.
export const METRICS = [
  { key: "recovery", name: "Recovery", better: 1, change: 5 },
  { key: "hrv", name: "HRV", better: 1, change: 3 },
  { key: "rhr", name: "Resting heart rate", better: -1, change: 2 },
  { key: "asleepMin", name: "Sleep", better: 1, change: 20 },
  { key: "sleepPerf", name: "Sleep performance", better: 1, change: 5 },
  { key: "bedtimeSpread", name: "Bedtime spread", better: -1, change: 15 },
  { key: "strain", name: "Day strain", better: 0, change: 1 },
  { key: "workoutsPerWeek", name: "Workouts a week", better: 0, change: 1 },
];

// ---- Periods ----
// Keys: "2026-Q4" for a quarter, "2026" for a year.

export function periodOf(date, kind) {
  const year = date.slice(0, 4);
  if (kind === "year") return year;
  return year + "-Q" + (Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1);
}

export function kindOf(key) {
  return key.includes("-Q") ? "quarter" : "year";
}

// First and last date ("YYYY-MM-DD") of a period.
export function periodRange(key) {
  const year = Number(key.slice(0, 4));
  if (kindOf(key) === "year") return { from: year + "-01-01", to: year + "-12-31" };
  const q = Number(key.slice(-1));
  const firstMonth = (q - 1) * 3 + 1;
  const lastMonth = firstMonth + 2;
  const lastDay = new Date(Date.UTC(year, lastMonth, 0)).getUTCDate();
  const pad = (n) => String(n).padStart(2, "0");
  return { from: year + "-" + pad(firstMonth) + "-01", to: year + "-" + pad(lastMonth) + "-" + pad(lastDay) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "Oct–Dec 2026" or "2026"
export function periodLabel(key) {
  if (kindOf(key) === "year") return key;
  const q = Number(key.slice(-1));
  return MONTHS[(q - 1) * 3] + "–" + MONTHS[(q - 1) * 3 + 2] + " " + key.slice(0, 4);
}

// "Q2 2024" or "2024", for "since ..." sentences.
export function periodShort(key) {
  return kindOf(key) === "year" ? key : key.slice(5) + " " + key.slice(0, 4);
}

export function shiftPeriod(key, steps) {
  if (kindOf(key) === "year") return String(Number(key) + steps);
  const index = Number(key.slice(0, 4)) * 4 + Number(key.slice(-1)) - 1 + steps;
  return Math.floor(index / 4) + "-Q" + ((index % 4) + 1);
}

// ---- Daily rows ----

// Bedtime as minutes after noon, so 11 PM (660) and 1 AM (780) sit close together.
export function bedtimeMinutes(hours, minutes) {
  return (((hours * 60 + minutes - 720) % 1440) + 1440) % 1440;
}

// Local text "2026-11-20 23:14:00" -> unix seconds (read as the phone's local time).
function localTextToSec(text) {
  const t = new Date(String(text).replace(" ", "T")).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function localDateOf(sec) {
  const d = new Date(sec * 1000);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// exportRows: stored whoop_export rows; appNights: the nights store.
// Returns one row per date: { date, source, recovery, hrv, rhr, asleepMin, sleepPerf, strain, bedtime }.
export function reviewDays(exportRows, appNights) {
  const byDate = new Map();
  for (const r of exportRows) {
    if (r.file !== "physiological_cycles.csv") continue;
    const d = r.data;
    const date = (d["Wake onset"] || d["Cycle start time"] || "").slice(0, 10); // the day you woke
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const onset = String(d["Sleep onset"] || "");
    const bedtime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(onset) ? bedtimeMinutes(Number(onset.slice(11, 13)), Number(onset.slice(14, 16))) : null;
    byDate.set(date, {
      date,
      source: "whoop",
      recovery: num(d["Recovery score %"]),
      hrv: num(d["Heart rate variability (ms)"]),
      rhr: num(d["Resting heart rate (bpm)"]),
      asleepMin: num(d["Asleep duration (min)"]),
      sleepPerf: num(d["Sleep performance %"]),
      strain: num(d["Day Strain"]),
      bedtime,
    });
  }
  for (const n of appNights) {
    const start = Number.isFinite(n.start) ? new Date(n.start * 1000) : null;
    byDate.set(n.date, {
      date: n.date,
      source: "app",
      recovery: n.recovery ?? null,
      hrv: n.hrv ?? null,
      rhr: n.rhr ?? null,
      asleepMin: n.asleepMin ?? null,
      sleepPerf: n.sleepPerformance ?? null,
      strain: null, // the app's all-day strain needs a full day of heart rate; not kept per day yet
      bedtime: start ? bedtimeMinutes(start.getHours(), start.getMinutes()) : null,
    });
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// Whoop workouts and the app's saved workouts as { date, minutes, type }.
// An app workout that overlaps a Whoop one is the same session: it is counted once.
export function reviewWorkouts(exportRows, appWorkouts) {
  const out = [];
  const whoopSpans = [];
  for (const r of exportRows) {
    if (r.file !== "workouts.csv") continue;
    const d = r.data;
    const startText = String(d["Workout start time"] || "");
    if (!/^\d{4}-\d{2}-\d{2}/.test(startText)) continue;
    const minutes = num(d["Duration (min)"]) ?? 0;
    const start = localTextToSec(startText);
    if (start !== null) whoopSpans.push([start, start + minutes * 60]);
    out.push({ date: startText.slice(0, 10), minutes, type: d["Activity name"] || "Activity" });
  }
  for (const w of appWorkouts) {
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end)) continue;
    if (whoopSpans.some(([s, e]) => w.start < e && w.end > s)) continue;
    out.push({ date: localDateOf(w.start), minutes: (w.end - w.start) / 60, type: w.type || "Activity" });
  }
  return out;
}

// ---- One period ----

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

function spread(values) {
  if (values.length < 2) return null;
  const m = mean(values);
  return Math.sqrt(values.reduce((a, v) => a + (v - m) ** 2, 0) / (values.length - 1));
}

const dayCount = (from, to) => Math.round((Date.parse(to + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / 86400000) + 1;

// today: "YYYY-MM-DD". A period that hasn't ended yet is summed up to today ("so far").
export function summarisePeriod(key, days, workouts, today) {
  const { from, to } = periodRange(key);
  const until = today < to ? today : to;
  const inDays = days.filter((d) => d.date >= from && d.date <= until);
  const inWorkouts = workouts.filter((w) => w.date >= from && w.date <= until);
  const vals = (field) => inDays.map((d) => d[field]).filter((v) => v !== null && v !== undefined);
  const recovery = vals("recovery");
  const weeks = until >= from ? dayCount(from, until) / 7 : 0;
  const types = new Map();
  for (const w of inWorkouts) types.set(w.type, (types.get(w.type) || 0) + 1);
  const dataDays = inDays.filter((d) => d.recovery !== null || d.asleepMin !== null).length;
  return {
    key,
    label: periodLabel(key),
    kind: kindOf(key),
    soFar: today < to,
    started: today >= from,
    days: dataDays,
    enough: dataDays >= MIN_DAYS[kindOf(key)],
    sources: [...new Set(inDays.map((d) => d.source))],
    recovery: mean(recovery),
    zones: {
      green: recovery.filter((v) => v >= 67).length, // same bands as the Recovery dial (ui.js)
      yellow: recovery.filter((v) => v >= 34 && v < 67).length,
      red: recovery.filter((v) => v < 34).length,
    },
    hrv: mean(vals("hrv")),
    rhr: mean(vals("rhr")),
    asleepMin: mean(vals("asleepMin")),
    sleepPerf: mean(vals("sleepPerf")),
    bedtimeSpread: spread(vals("bedtime")),
    strain: mean(vals("strain")),
    strainDays: vals("strain").length,
    workouts: inWorkouts.length,
    workoutHours: inWorkouts.reduce((a, w) => a + w.minutes, 0) / 60,
    workoutsPerWeek: weeks > 0 ? inWorkouts.length / weeks : null,
    topTypes: [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([type, count]) => ({ type, count })),
  };
}

// Every quarter (or year) from the first data to today, oldest first.
export function allPeriods(kind, days, workouts, today) {
  const dates = [...days.map((d) => d.date), ...workouts.map((w) => w.date)].filter((d) => d <= today).sort();
  if (!dates.length) return [];
  const out = [];
  for (let key = periodOf(dates[0], kind), guard = 0; key <= periodOf(today, kind) && guard < 200; key = shiftPeriod(key, 1), guard++) {
    out.push(summarisePeriod(key, days, workouts, today));
  }
  return out;
}

// Differences from another period: { metricKey: number } for metrics both have.
export function compare(a, b) {
  const out = {};
  if (!a || !b || !a.enough || !b.enough) return out;
  for (const m of METRICS) {
    if (a[m.key] !== null && b[m.key] !== null) out[m.key] = a[m.key] - b[m.key];
  }
  return out;
}

// ---- Highlights ----

// Up to 3 plain sentences about `current`, by simple rules:
// 1. best or worst of every earlier period, or the best/worst since a period at least 3 back,
// 2. otherwise a clear change from the period before.
export function highlights(current, periods) {
  if (!current || !current.enough) return [];
  const kindWord = current.kind;
  const earlier = periods.filter((p) => p.key < current.key && p.enough);
  const previous = periods.find((p) => p.key === shiftPeriod(current.key, -1));
  const found = [];
  for (const m of METRICS) {
    const v = current[m.key];
    if (m.better === 0 || v === null || earlier.length < 3) continue;
    const withValue = earlier.filter((p) => p[m.key] !== null);
    if (withValue.length < 3) continue;
    for (const goodWay of [true, false]) {
      const beats = (p) => (goodWay ? m.better * (v - p[m.key]) > 0 : m.better * (v - p[m.key]) < 0);
      const notBeaten = withValue.filter((p) => !beats(p)); // as good (or as bad) or more so
      const word = wordFor(m, goodWay);
      if (notBeaten.length === 0) {
        found.push({ metric: m.key, rank: goodWay ? 0 : 1, text: word + " of any " + kindWord + " since you started (" + periodShort(withValue[0].key) + ")" });
        break;
      }
      const lastBetter = notBeaten[notBeaten.length - 1];
      const gap = periods.filter((p) => p.key > lastBetter.key && p.key < current.key && p.enough).length;
      if (gap >= 3) {
        found.push({ metric: m.key, rank: goodWay ? 2 : 3, text: word + " since " + periodShort(lastBetter.key) });
        break;
      }
    }
  }
  const diff = compare(current, previous);
  for (const m of METRICS) {
    const d = diff[m.key];
    if (d === undefined || Math.abs(d) < m.change) continue;
    if (found.some((f) => f.metric === m.key)) continue;
    found.push({ rank: 4, text: m.name + " " + (d > 0 ? "up " : "down ") + formatChange(m.key, Math.abs(d)) + " from last " + kindWord });
  }
  found.sort((a, b) => a.rank - b.rank);
  const out = found.slice(0, 3).map((f) => f.text);
  if (!out.length && previous && previous.enough) out.push("A steady " + kindWord + ": no big changes from the one before.");
  return out;
}

function wordFor(m, goodWay) {
  const words = {
    recovery: ["Best average recovery", "Lowest average recovery"],
    hrv: ["Highest average HRV", "Lowest average HRV"],
    rhr: ["Lowest resting heart rate", "Highest resting heart rate"],
    asleepMin: ["Most sleep", "Least sleep"],
    sleepPerf: ["Best sleep performance", "Lowest sleep performance"],
    bedtimeSpread: ["Steadiest bedtimes", "Least regular bedtimes"],
  };
  return words[m.key][goodWay ? 0 : 1];
}

// ---- Formatting ----

export function formatValue(key, v) {
  if (v === null || v === undefined) return "--";
  if (key === "recovery" || key === "sleepPerf") return Math.round(v) + "%";
  if (key === "hrv") return Math.round(v) + " ms";
  if (key === "rhr") return Math.round(v) + " bpm";
  if (key === "asleepMin") return Math.floor(v / 60) + "h " + String(Math.round(v % 60)).padStart(2, "0") + "m";
  if (key === "bedtimeSpread") return "± " + Math.round(v) + " min";
  if (key === "strain") return v.toFixed(1);
  if (key === "workoutsPerWeek") return v.toFixed(1);
  return String(v);
}

export function formatChange(key, d) {
  const a = Math.abs(d);
  if (key === "recovery" || key === "sleepPerf") return Math.round(a) + " pts";
  if (key === "hrv") return Math.round(a) + " ms";
  if (key === "rhr") return Math.round(a) + " bpm";
  if (key === "asleepMin" || key === "bedtimeSpread") return Math.round(a) + " min";
  return a.toFixed(1);
}

// "▲ 4 ms" / "▼ 2 bpm" / "same"; good: true/false/null (null = neither way is better).
export function describeChange(key, d) {
  const m = METRICS.find((x) => x.key === key);
  if (d === undefined || d === null) return null;
  const small = Math.abs(d) < m.change / 2;
  if (small) return { text: "same", good: null };
  return { text: (d > 0 ? "▲ " : "▼ ") + formatChange(key, d), good: m.better === 0 ? null : m.better * d > 0 };
}
