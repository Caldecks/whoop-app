// Heart-rate variability (RMSSD) from the strap's beat-to-beat (RR) intervals.
//
// Sources:
// - RMSSD = "root mean square of successive RR interval differences"; the conventional
//   minimum recording is 5 min. Shaffer & Ginsberg 2017, Front Public Health 5:258
//   (PMC5624990), citing the Task Force of the ESC/NASPE 1996, Circulation 93:1043.
// - Artefact rule: an RR interval is an artefact if it differs from a median-filtered local
//   average by more than a threshold; Kubios levels are 0.45 / 0.35 / 0.25 / 0.15 / 0.05 s.
//   Kubios "Preprocessing of HRV data" (kubios.com/blog/preprocessing-of-hrv-data/) and
//   Alcantara et al. 2020, J Clin Med 9(2):325. The Kubios guide recommends fewer than 5%
//   corrected beats. Artefacts may be "corrected or excluded" (Task Force 1996, quoted in the
//   Kubios HRV user's guide 3.3); we EXCLUDE them (no interpolation).
//
// Our own choices (not from a source, labelled as such on screen):
// - Median window = the beat plus 5 on each side (Kubios doesn't publish its window length).
// - Fixed 0.25 s ("medium") threshold; Kubios scales by heart rate but doesn't publish how.
// - Coverage check: the strap sometimes misses beats (on the user's strap, some minutes had
//   only ~half their beats: RR sum 25 s in a 61 s minute). A 5-min block is only used if its
//   RR intervals add up to at least 95% of the block's length, i.e. almost no beats missing.

export const WINDOW_S = 300; // 5 minutes
export const ARTEFACT_THRESHOLD_MS = 250; // Kubios "medium"
export const MEDIAN_HALF_WIDTH = 5; // our choice
export const MIN_COVERAGE = 0.95; // our choice
export const MAX_ARTEFACT_SHARE = 0.05; // Kubios guide: fewer than 5% corrected beats

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// rr: RR intervals in ms, in order. Returns an array of booleans: true = artefact.
export function flagArtefacts(rr, thresholdMs = ARTEFACT_THRESHOLD_MS) {
  return rr.map((value, i) => {
    const from = Math.max(0, i - MEDIAN_HALF_WIDTH);
    const local = median(rr.slice(from, i + MEDIAN_HALF_WIDTH + 1));
    return Math.abs(value - local) > thresholdMs;
  });
}

// RMSSD over successive pairs where neither beat is an artefact.
export function rmssd(rr, artefact = rr.map(() => false)) {
  let sum = 0;
  let pairs = 0;
  for (let i = 1; i < rr.length; i++) {
    if (artefact[i] || artefact[i - 1]) continue;
    const d = rr[i] - rr[i - 1];
    sum += d * d;
    pairs++;
  }
  return pairs ? Math.sqrt(sum / pairs) : null;
}

// records: decoded history records ({ t, subsec, bpm, rr }), any order.
// Returns one entry per 5-min block: { start, end, bpm, rmssd, beats, coverage, artefactShare, ok, why }.
export function hrvWindows(records) {
  const recs = records.filter((r) => r.bpm > 0).sort((a, b) => a.t - b.t || a.subsec - b.subsec);
  const out = [];
  let i = 0;
  while (i < recs.length) {
    const start = recs[i].t;
    const end = start + WINDOW_S;
    const rr = [];
    let bpmSum = 0;
    let n = 0;
    while (i < recs.length && recs[i].t < end) {
      rr.push(...recs[i].rr);
      bpmSum += recs[i].bpm;
      n++;
      i++;
    }
    const coverage = rr.reduce((a, b) => a + b, 0) / 1000 / WINDOW_S;
    const artefact = flagArtefacts(rr);
    const artefactShare = rr.length ? artefact.filter(Boolean).length / rr.length : 1;
    let why = "";
    if (coverage < MIN_COVERAGE) why = "missing beats (" + Math.round(coverage * 100) + "% covered)";
    else if (artefactShare > MAX_ARTEFACT_SHARE) why = "too many bad beats (" + Math.round(artefactShare * 100) + "%)";
    const value = why ? null : rmssd(rr, artefact);
    out.push({
      start,
      end,
      bpm: Math.round((bpmSum / n) * 10) / 10,
      rmssd: value === null ? null : Math.round(value * 10) / 10,
      beats: rr.length,
      coverage: Math.round(coverage * 1000) / 1000,
      artefactShare: Math.round(artefactShare * 1000) / 1000,
      ok: !why,
      why,
    });
  }
  return out;
}
