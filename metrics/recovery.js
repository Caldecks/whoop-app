// Recovery and sleep need, FITTED to the user's own Whoop history (not Whoop's secret formula).
//
// Fitted 2026-12-17 on 1072 nights of the user's export (physiological_cycles.csv), using only
// what our strap can measure. Each night is compared with the 30 nights before it.
//   Recovery % = 100 / (1 + e^-(a + b·zHRV + c·zRHR + d·sleep))
//     zHRV  = (ln HRV − mean ln HRV of the 30 nights) / their standard deviation
//     zRHR  = (RHR − mean RHR of the 30 nights) / their standard deviation
//     sleep = sleep performance, asleep ÷ need, at most 1
//   On 214 held-back nights: mean error 7.4 points, 71% within 10. Guessing the average: 19.2.
//   (Whoop also uses breathing rate, which we can't measure yet.)
//   Sleep need (min) = 288.9 + 0.364 × median need of the 30 nights + 0.345 × last night's
//     shortfall (need − asleep, if positive). Held-back mean error 25 min; a fixed guess: 37.
// Our resting HR and HRV are measured our own way (sleep.js), not Whoop's, so until we have our
// own nights to compare with, the score is an early estimate and the app says so.

export const RECOVERY_FIT = { intercept: -1.6696, hrv: 0.9069, rhr: -0.0452, sleep: 2.7933 };
export const NEED_FIT = { intercept: 288.9, medianNeed: 0.364, shortfall: 0.345 };
export const BASELINE_NIGHTS = 30;

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); // population SD, as in the fit
};

// rows: stored whoop_export rows ({ file, key, data }). Newest BASELINE_NIGHTS usable nights.
export function recoveryBaseline(rows, nights = BASELINE_NIGHTS) {
  const usable = rows
    .filter((r) => r.file === "physiological_cycles.csv")
    .map((r) => ({
      date: r.key.slice(0, 10),
      hrv: parseFloat(r.data["Heart rate variability (ms)"]),
      rhr: parseFloat(r.data["Resting heart rate (bpm)"]),
      need: parseFloat(r.data["Sleep need (min)"]),
      asleep: parseFloat(r.data["Asleep duration (min)"]),
      breathing: parseFloat(r.data["Respiratory rate (rpm)"]),
    }))
    .filter((r) => r.hrv > 0 && r.rhr > 0)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, nights);
  if (usable.length < 7) return null; // DESIGN.md: at least 7 nights before recovery means much
  const lnHrv = usable.map((r) => Math.log(r.hrv));
  const rhr = usable.map((r) => r.rhr);
  const needs = usable.map((r) => r.need).filter((n) => n > 0).sort((a, b) => a - b);
  // Typical shortfall, used when we don't have the previous night.
  const shortfalls = usable.filter((r) => r.need > 0 && r.asleep >= 0).map((r) => Math.max(0, r.need - r.asleep)).sort((a, b) => a - b);
  return {
    nights: usable.length,
    from: usable[usable.length - 1].date,
    to: usable[0].date,
    lnHrvMean: mean(lnHrv),
    lnHrvSd: sd(lnHrv),
    rhrMean: mean(rhr),
    rhrSd: sd(rhr),
    needMedian: needs.length ? needs[Math.floor(needs.length / 2)] : null,
    shortfallMedian: shortfalls.length ? shortfalls[Math.floor(shortfalls.length / 2)] : 0,
    breathingMedian: (() => {
      const b = usable.map((r) => r.breathing).filter((v) => v > 0).sort((x, y) => x - y);
      return b.length ? b[Math.floor(b.length / 2)] : null;
    })(),
  };
}

export function sleepNeed(needMedian, lastShortfallMin = 0) {
  return Math.round(NEED_FIT.intercept + NEED_FIT.medianNeed * needMedian + NEED_FIT.shortfall * Math.max(0, lastShortfallMin));
}

// night: { hrv, rhr, asleepMin } from sleep.js; base from recoveryBaseline; needMin from sleepNeed.
export function recoveryScore(night, base, needMin) {
  if (!night || !base || !(night.hrv > 0) || !(night.rhr > 0) || !(needMin > 0)) return null;
  const zHrv = (Math.log(night.hrv) - base.lnHrvMean) / base.lnHrvSd;
  const zRhr = (night.rhr - base.rhrMean) / base.rhrSd;
  const sleep = Math.min(1, night.asleepMin / needMin);
  const f = RECOVERY_FIT;
  const x = f.intercept + f.hrv * zHrv + f.rhr * zRhr + f.sleep * sleep;
  return { percent: Math.round(100 / (1 + Math.exp(-x))), sleepPerformance: Math.round(sleep * 100), zHrv, zRhr };
}
