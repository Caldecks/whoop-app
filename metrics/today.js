// Puts last night's sleep and this morning's recovery together for the Today screen.
// Pure functions (no storage), so they can be tested with captured data.

import { analyseNight } from "./sleep.js?v=6527467";
import { recoveryBaseline, sleepNeed, recoveryScore } from "./recovery.js?v=6527467";

// The 24 hours to search for "last night": from the most recent 6 PM that is at least
// 12 hours ago (our choice). 7 PM -> since 6 PM yesterday; 8 AM -> since 6 PM yesterday.
export function lastNightWindow(nowSec) {
  const d = new Date((nowSec - 12 * 3600) * 1000);
  const sixPm = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18, 0, 0);
  if (sixPm > d) sixPm.setDate(sixPm.getDate() - 1);
  const start = Math.floor(sixPm.getTime() / 1000);
  return { start, end: start + 24 * 3600 };
}

// nightRecords: records in lastNightWindow; previousRecords: the 24 hours before it;
// exportRows: stored Whoop export rows. Returns what the dials and the Last night card show.
// times / previousTimes: the user's own sleep times for those nights, if they set any (Phase 9b).
export function todaySummary(nightRecords, previousRecords, exportRows, times = null, previousTimes = null) {
  const night = analyseNight(nightRecords, times);
  if (!night) return { night: null };
  const base = recoveryBaseline(exportRows);
  if (!base || !base.needMedian) return { night, base: null };
  // Last night's shortfall feeds tonight's need. Without the previous night, use the usual one.
  const prev = analyseNight(previousRecords, previousTimes);
  const usualNeed = sleepNeed(base.needMedian, base.shortfallMedian);
  const shortfall = prev ? Math.max(0, usualNeed - prev.asleepMin) : base.shortfallMedian;
  const needMin = sleepNeed(base.needMedian, shortfall);
  return { night, base, needMin, usedPreviousNight: !!prev, recovery: recoveryScore(night, base, needMin) };
}

// 369 -> "6:09"
export function hoursMinutes(min) {
  return Math.floor(min / 60) + ":" + String(Math.round(min % 60)).padStart(2, "0");
}

// Checks sleep times the user typed in for the night you woke from on `date` (Phase 9b).
// window: that night's 6 PM-to-6 PM window (nightWindowsBetween / lastNightWindow).
// Returns "" if fine, else what to fix.
export const MIN_EDIT_SLEEP_S = 30 * 60;
export const MAX_EDIT_SLEEP_S = 16 * 3600;
export function checkSleepTimes(start, end, window, nowS) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "Enter both a bedtime and a wake time.";
  if (end <= start) return "The wake time has to be after the bedtime.";
  if (end - start < MIN_EDIT_SLEEP_S) return "That's under 30 minutes.";
  if (end - start > MAX_EDIT_SLEEP_S) return "That's over 16 hours. Check the day and AM/PM.";
  if (end > nowS + 60) return "That wake time is in the future.";
  if (start < window.start || end > window.end) return "This night has to fall between 6 PM the evening before and 6 PM on this day.";
  return "";
}
