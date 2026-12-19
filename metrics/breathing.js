// Breathing rate during sleep, from heartbeat timing (respiratory sinus arrhythmia: the heart
// speeds up slightly on each breath in and slows on each breath out).
//
// Method: Schäfer & Kratky 2008, "Estimation of breathing rate from respiratory sinus arrhythmia:
// comparison of various methods", Ann Biomed Eng 36:476-485. Parameters as given in the paper
// (via the MIT-licensed reference implementation github.com/arturomoncadatorres/breathing-rate-rsa,
// read for facts only; this is our own code):
//   - beat-to-beat (NN) intervals placed at the midpoint between beats, cubic-spline resampled at 5 Hz
//   - breathing band 0.1-0.5 Hz (6-30 breaths/min)
//   - "Count-adv": band-pass, find peaks and troughs, drop pairs whose rise/fall is under
//     0.1 x the 3rd quartile of all rises/falls (repeat until none), rate = 1 / mean peak-to-peak time
//   - spectral peak: strongest frequency in the band, valid if above mean + 1 SD of the spectrum
// Our choices: 5-minute blocks with the same cleanliness rules as HRV (95% of beats present,
// at most 5% bad beats, bad beats replaced by the local median); the band-pass is done in the
// frequency domain (zero-phase) instead of the paper's 6th-order Butterworth; the night's value
// is the median of the blocks during sleep.

import { WINDOW_S, MIN_COVERAGE, MAX_ARTEFACT_SHARE, flagArtefacts } from "./hrv.js?v=6527467";

export const RESAMPLE_HZ = 5;
export const BAND_HZ = [0.1, 0.5];
export const COUNT_ADV_FRACTION = 0.1;
export const MIN_BLOCKS = 6; // our choice: at least 30 minutes of clean sleep

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};
const quantile = (a, q) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return null;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo);
};

// Natural cubic spline through (xs, ys), evaluated at each value of at.
export function cubicSpline(xs, ys, at) {
  const n = xs.length;
  const h = [], alpha = [0];
  for (let i = 0; i < n - 1; i++) h.push(xs[i + 1] - xs[i]);
  for (let i = 1; i < n - 1; i++) alpha.push((3 / h[i]) * (ys[i + 1] - ys[i]) - (3 / h[i - 1]) * (ys[i] - ys[i - 1]));
  const l = [1], mu = [0], z = [0];
  for (let i = 1; i < n - 1; i++) {
    l.push(2 * (xs[i + 1] - xs[i - 1]) - h[i - 1] * mu[i - 1]);
    mu.push(h[i] / l[i]);
    z.push((alpha[i] - h[i - 1] * z[i - 1]) / l[i]);
  }
  const c = new Array(n).fill(0), b = new Array(n - 1), d = new Array(n - 1);
  for (let j = n - 2; j >= 0; j--) {
    c[j] = (j === 0 ? 0 : z[j]) - (j === 0 ? 0 : mu[j]) * c[j + 1];
    b[j] = (ys[j + 1] - ys[j]) / h[j] - (h[j] * (c[j + 1] + 2 * c[j])) / 3;
    d[j] = (c[j + 1] - c[j]) / (3 * h[j]);
  }
  let k = 0;
  return at.map((x) => {
    while (k < n - 2 && x > xs[k + 1]) k++;
    const dx = x - xs[k];
    return ys[k] + b[k] * dx + c[k] * dx * dx + d[k] * dx * dx * dx;
  });
}

// In-place radix-2 FFT (re/im arrays, length a power of 2). inverse = true for the inverse.
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < len / 2; j++) {
        const wr = Math.cos(ang * j), wi = Math.sin(ang * j);
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
        const vi = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// Mean-removed signal -> { filtered (band-passed, same length), freqs, magnitude } at rate fs.
function spectrum(signal, fs) {
  let n = 1;
  while (n < signal.length) n <<= 1;
  const mean = signal.reduce((a, b) => a + b, 0) / signal.length;
  const re = new Array(n).fill(0), im = new Array(n).fill(0);
  signal.forEach((v, i) => (re[i] = v - mean));
  fft(re, im);
  const freqs = [], magnitude = [];
  for (let k = 1; k < n / 2; k++) {
    freqs.push((k * fs) / n);
    magnitude.push(Math.hypot(re[k], im[k]));
  }
  // Zero-phase band-pass: keep only bins inside the breathing band (both halves), invert.
  for (let k = 0; k < n; k++) {
    const f = (Math.min(k, n - k) * fs) / n;
    if (f < BAND_HZ[0] || f > BAND_HZ[1]) { re[k] = 0; im[k] = 0; }
  }
  fft(re, im, true);
  return { filtered: re.slice(0, signal.length), freqs, magnitude };
}

// Count-adv on a band-passed signal. Returns breaths per minute or null.
export function countAdv(filtered, fs) {
  let ext = [];
  for (let i = 1; i < filtered.length - 1; i++) {
    if (filtered[i] > filtered[i - 1] && filtered[i] >= filtered[i + 1]) ext.push({ i, v: filtered[i], max: true });
    else if (filtered[i] < filtered[i - 1] && filtered[i] <= filtered[i + 1]) ext.push({ i, v: filtered[i], max: false });
  }
  if (ext.length < 4) return null;
  const diffs = () => ext.slice(1).map((e, k) => Math.abs(e.v - ext[k].v));
  const threshold = COUNT_ADV_FRACTION * quantile(diffs(), 0.75);
  // Remove the smallest rise/fall (both of its extrema) until all are above the threshold.
  for (;;) {
    const d = diffs();
    if (!d.length) break;
    let k = 0;
    for (let j = 1; j < d.length; j++) if (d[j] < d[k]) k = j;
    if (d[k] >= threshold) break;
    ext.splice(k, 2);
  }
  const peaks = ext.filter((e) => e.max).map((e) => e.i);
  if (peaks.length < 3) return null;
  const meanGap = (peaks[peaks.length - 1] - peaks[0]) / (peaks.length - 1) / fs;
  return 60 / meanGap;
}

// Strongest frequency in the breathing band; null if it doesn't stand out (mean + 1 SD).
export function spectralPeak(freqs, magnitude) {
  const mean = magnitude.reduce((a, b) => a + b, 0) / magnitude.length;
  const sd = Math.sqrt(magnitude.reduce((a, b) => a + (b - mean) ** 2, 0) / magnitude.length);
  let best = -1;
  freqs.forEach((f, k) => {
    if (f >= BAND_HZ[0] && f <= BAND_HZ[1] && (best < 0 || magnitude[k] > magnitude[best])) best = k;
  });
  if (best < 0 || magnitude[best] <= mean + sd) return null;
  return freqs[best] * 60;
}

// One block of beat-to-beat intervals (ms, consecutive) -> { countAdv, spectral } breaths/min.
export function blockBreathing(rr) {
  const bad = flagArtefacts(rr);
  const clean = rr.map((v, i) => (bad[i] ? median(rr.slice(Math.max(0, i - 5), i + 6)) : v));
  const times = [];
  let t = 0;
  for (const v of clean) { times.push(t + v / 2000); t += v / 1000; } // midpoint of each interval, s
  const grid = [];
  for (let g = times[0]; g <= times[times.length - 1]; g += 1 / RESAMPLE_HZ) grid.push(g);
  if (grid.length < 64) return { countAdv: null, spectral: null };
  const { filtered, freqs, magnitude } = spectrum(cubicSpline(times, clean, grid), RESAMPLE_HZ);
  return { countAdv: countAdv(filtered, RESAMPLE_HZ), spectral: spectralPeak(freqs, magnitude) };
}

// records: decoded strap records; sleep: { start, end } (unix s). Uses clean 5-min blocks inside sleep.
// Returns { rate, method, blocks, spread } or null when there isn't enough clean sleep.
export function nightBreathing(records, sleep, method = "countAdv") {
  const recs = records.filter((r) => r.bpm > 0 && r.t >= sleep.start && r.t < sleep.end).sort((a, b) => a.t - b.t || a.subsec - b.subsec);
  const values = [];
  let i = 0;
  while (i < recs.length) {
    const end = recs[i].t + WINDOW_S;
    const rr = [];
    while (i < recs.length && recs[i].t < end) rr.push(...recs[i++].rr);
    const coverage = rr.reduce((a, b) => a + b, 0) / 1000 / WINDOW_S;
    const badShare = rr.length ? flagArtefacts(rr).filter(Boolean).length / rr.length : 1;
    if (coverage < MIN_COVERAGE || badShare > MAX_ARTEFACT_SHARE) continue;
    const v = blockBreathing(rr)[method];
    if (v !== null && Number.isFinite(v)) values.push(v);
  }
  if (values.length < MIN_BLOCKS) return null;
  return {
    rate: Math.round(median(values) * 10) / 10,
    method,
    blocks: values.length,
    spread: Math.round((quantile(values, 0.75) - quantile(values, 0.25)) * 10) / 10, // middle-half range
  };
}
