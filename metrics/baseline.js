// Your "normal" resting heart rate and HRV, from the official Whoop export rows stored on the
// phone. These are Whoop's own numbers (its methods are not public), so they are labelled
// "from Whoop" everywhere and are only a starting point until our own nights replace them.
// Plain statistics only: median and the middle 80% (10th to 90th percentile) of recent nights.

export const BASELINE_NIGHTS = 30;

function percentile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarise(values) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const round = (v) => Math.round(v * 10) / 10;
  return { n: s.length, median: round(percentile(s, 0.5)), low: round(percentile(s, 0.1)), high: round(percentile(s, 0.9)) };
}

// rows: stored whoop_export rows ({ file, key, data }). Uses the most recent nights that have
// both values. Returns { from, to, nights, rhr, hrv } or null if there is nothing usable.
export function whoopBaseline(rows, nights = BASELINE_NIGHTS) {
  const usable = rows
    .filter((r) => r.file === "physiological_cycles.csv")
    .map((r) => ({
      date: r.key.slice(0, 10),
      rhr: parseFloat(r.data["Resting heart rate (bpm)"]),
      hrv: parseFloat(r.data["Heart rate variability (ms)"]),
      breathing: parseFloat(r.data["Respiratory rate (rpm)"]),
    }))
    .filter((r) => Number.isFinite(r.rhr) && Number.isFinite(r.hrv))
    .sort((a, b) => (a.date < b.date ? 1 : -1)) // newest first
    .slice(0, nights);
  if (!usable.length) return null;
  return {
    from: usable[usable.length - 1].date,
    to: usable[0].date,
    nights: usable.length,
    rhr: summarise(usable.map((r) => r.rhr)),
    hrv: summarise(usable.map((r) => r.hrv)),
    breathing: summarise(usable.map((r) => r.breathing)),
  };
}
