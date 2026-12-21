// Vibrating alarm on the strap. Pure logic only; app.js sends the commands.
// The strap keeps the alarm itself, so it goes off even if the phone is off or Bluefy is closed.
// Facts (PROTOCOL_NOTES.md "Alarm and vibrate"): the time is real unix time (the strap clock is UTC);
// an alarm goes off once and then switches itself off; the buzz lasts about 24 s and a double tap
// stops it. Events (OpenStrap constants.dart EventId) arrive through history, not live.

export const ALARM_EVENTS = {
  56: "alarm saved on the strap",
  57: "alarm went off",
  58: "test buzz ran",
  59: "alarm switched itself off after going off",
  60: "strap vibrated",
  100: "vibration ended",
};

const readU16 = (b, i) => b[i] | (b[i + 1] << 8);
const readU32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

// "06:30" + now -> unix seconds of the next time the phone's clock shows 06:30.
export function nextAlarmTime(hhmm, nowMs = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || "");
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error("Alarm time should look like 06:30");
  const d = new Date(nowMs);
  d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
  return Math.floor(d.getTime() / 1000);
}

// What should we send now? settings = { on, time }; strapHas = unix s the strap was last set to, or null.
// Returns { action: "set", seconds } | { action: "disable" } | { action: "none" }.
export function alarmAction(settings, strapHas, nowMs = Date.now()) {
  const nowS = nowMs / 1000;
  const strapPending = strapHas !== null && strapHas !== undefined && strapHas > nowS;
  if (!settings || !settings.on) return strapPending ? { action: "disable" } : { action: "none" };
  const seconds = nextAlarmTime(settings.time, nowMs);
  return strapPending && strapHas === seconds ? { action: "none" } : { action: "set", seconds };
}

// An alarm-related event frame (type 0x30) -> { id, what, atMs }, or null.
export function alarmEventFromFrame(frame) {
  if (!frame || !frame.ok || frame.type !== 0x30 || frame.inner.length < 8) return null;
  const id = readU16(frame.inner, 2);
  if (!ALARM_EVENTS[id]) return null;
  return { id, what: ALARM_EVENTS[id], atMs: readU32(frame.inner, 4) * 1000 };
}

// Does a reply body contain these unix seconds (u32 LE) anywhere? Used to check GET_ALARM's
// reply without guessing its exact layout, which no source documents for gen4.
export function bodyHasTime(body, seconds) {
  for (let i = 0; i + 4 <= body.length; i++) if (readU32(body, i) === seconds) return true;
  return false;
}
