// Test page: connect, show live heart rate, save every raw packet, check frames, export.

import { Strap, CHAR_NAMES, describeError } from "./ble.js?v=5459268";
import { parseHeartRate } from "./heartrate.js?v=5459268";
import { makeCommand, ALLOWED_COMMANDS, bytesToHex } from "./protocol/commands.js?v=5459268";
import { ResponseWaiter, parseClockReply } from "./protocol/responses.js?v=5459268";
import { alarmAction, alarmEventFromFrame, bodyHasTime } from "./alarm.js?v=5459268";
import { Reassembler, parseFrame } from "./protocol/frames.js?v=5459268";
import { saveRawPacket, countRawPackets, getAllRawPackets, askToKeepData, saveHistoryBatch, historySummary, logSync, saveWhoopImport, whoopExportSummary, getRecordsSince, getRecordsBetween, getWhoopExportRows, getNights, saveNight, rawPacketsAfter, lastRawPacketId, getAllFrom, saveWorkout, deleteWorkout, getWorkouts, replaceWorkout, saveWristEvent, getWristEvents, saveSleepEdit, getSleepEdits } from "./storage.js?v=5459268";
import { wristEventFromFrame, offWristPeriods } from "./metrics/wrist.js?v=5459268";
import { ACTIVITY_TYPES, MIN_WORKOUT_S, summariseWorkout, liveStrain, formatElapsed, checkWorkoutTimes, toLocalInput, fromLocalInput } from "./metrics/workouts.js?v=5459268";
import { workoutProfile, findWorkouts } from "./metrics/detect.js?v=5459268";
import { runBackup, explainError, laptopUrl, backupWarning } from "./backup.js?v=5459268";
import { shouldAutoSync, RECONNECT_DELAYS_MS } from "./autosync.js?v=5459268";
import { HistorySync, syncProgress, syncSpeed } from "./sync.js?v=5459268";
import { wristEventsFromRaw, rebuildHistoryFromRaw } from "./rebuild.js?v=5459268";
import { readZip, prepareImport, EXPORT_FILES } from "./whoop_export.js?v=5459268";
import { hrvWindows } from "./metrics/hrv.js?v=5459268";
import { whoopBaseline } from "./metrics/baseline.js?v=5459268";
import { lastNightWindow, todaySummary, hoursMinutes, checkSleepTimes } from "./metrics/today.js?v=5459268";
import { dayView, shiftDate, firstDay, nightWindowForDate, sleepTimesFor } from "./metrics/day.js?v=5459268";
import { nightWindowsBetween, dailyHistory, localDate } from "./metrics/trends.js?v=5459268";
import { renderTrends } from "./charts.js?v=5459268";
import { renderReview } from "./review_ui.js?v=5459268";
import { personalHeartRates, dayStrain } from "./metrics/strain.js?v=5459268";
import { setupTabs, setTodayDate, setStatus, setDial, recoveryColor, renderBaseline, renderHrv, renderLastNight, applyTheme, currentTheme, renderThemePicker, setHeartbeat, setBattery, showSavedBattery, savedBattery, setCharging, savedCharging } from "./ui.js?v=5459268";
import { chargingFromEvent, chargingFromReadings, updateCharging } from "./charging.js?v=5459268";
import { makeThrottle } from "./throttle.js?v=5459268";

const APP_VERSION = "review-v1";
let viewingDate = null; // Today tab: null = today, else the past day shown ("YYYY-MM-DD")
const HR_UUID = "00002a37-0000-1000-8000-00805f9b34fb";
const BATTERY_UUID = "00002a19-0000-1000-8000-00805f9b34fb";

// Channels that carry 0xAA frames. 0007 (Memfault) and the standard ones don't.
const SUFFIX = "-8d6d-82b8-614a-1c8cb0f8dcc6";
const FRAMED_CHANNELS = ["61080003" + SUFFIX, "61080004" + SUFFIX, "61080005" + SUFFIX];
const reassemblers = {}; // one per channel, so pieces from different channels never mix
const frameStats = { ok: 0, bad: 0, skipped: 0 };
const CMD_FROM_STRAP = "61080003" + SUFFIX;
const responses = new ResponseWaiter(); // matches strap replies to the commands we sent
let nextSeq = 1; // sequence number for our commands (1..255)

const $ = (id) => document.getElementById(id);
const counts = {}; // packets seen this session, per characteristic
const recent = []; // last 30 packets for the screen

// The log is kept between visits (last 300 lines), so problems can be looked at afterwards.
// The lines live in memory; the screen is redrawn at most 4 times a second and the phone's
// storage written at most every 3 s (and when the app goes to the background), so a busy
// sync doesn't rewrite the whole log many times a second.
const LOG_LINES = 300;
const logLines = (localStorage.getItem("log") || "").trim()
  ? ["---- " + new Date().toLocaleString() + ": app opened ----", ...localStorage.getItem("log").split("\n")].slice(0, LOG_LINES)
  : [];
const logScreen = makeThrottle(() => ($("log").textContent = logLines.join("\n")), 250);
const logStore = makeThrottle(() => {
  try {
    localStorage.setItem("log", logLines.join("\n"));
  } catch {
    // storage full: keep the on-screen log only
  }
}, 3000);
function log(text) {
  logLines.unshift(new Date().toLocaleTimeString() + "  " + text);
  logLines.length = Math.min(logLines.length, LOG_LINES);
  logScreen.request();
  logStore.request();
}
$("log").textContent = logLines.join("\n");
// iOS may close a background app without warning: save the log when the app is hidden.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") logStore.flush();
});
window.addEventListener("pagehide", () => logStore.flush());

// The saved-packet count used to be recounted from the database after EVERY packet. With
// 200,000+ packets stored that full count ran ~40 times a second during a sync and made the
// phone hot (2026-12-21). Now: count once, add one per saved packet, recount after a sync.
let savedCount = 0;
async function refreshSavedCount() {
  savedCount = await countRawPackets();
  packetScreen.request();
}

// The packet screen (More tab) is redrawn at most twice a second instead of on every packet.
const PACKET_SCREEN_MS = 500;
const packetScreen = makeThrottle(() => {
  $("saved-count").textContent = savedCount.toLocaleString();
  $("counters").textContent = Object.entries(counts).map(([k, v]) => k + ": " + v).join("   ");
  $("frame-stats").textContent =
    "Frames checked: " + frameStats.ok + " good, " + frameStats.bad + " bad, " + frameStats.skipped + " stray bytes";
  $("packets").textContent = recent.join("\n");
}, PACKET_SCREEN_MS);

// Phone time spent handling packets (not waiting), to see if a sync works the phone hard.
let packetBusyMs = 0;

// Keep the newest charging evidence and show it next to the battery.
function noteCharging(evidence) {
  if (!evidence) return;
  const before = savedCharging();
  const after = updateCharging(before, evidence);
  if (after === before) return;
  setCharging(after);
  if (!before || before.charging !== after.charging) log(after.charging ? "Strap is charging" : "Strap is not charging");
}

async function handlePacket(uuid, bytes) {
  const hex = bytesToHex(bytes);
  const name = CHAR_NAMES[uuid] || uuid;

  // Save first, before any decoding, so nothing is ever lost.
  try {
    await saveRawPacket({ received_at: Date.now(), source: uuid, hex });
    savedCount++;
  } catch (err) {
    log("SAVE FAILED: " + err.message);
    historySync.noteProblem("a raw packet could not be saved"); // never ACK unsaved data
  }
  const busyFrom = performance.now();

  // Standard Bluetooth Battery Level (0x2A19): one byte, percent (Bluetooth SIG GATT spec).
  if (uuid === BATTERY_UUID && bytes.length >= 1 && bytes[0] <= 100) {
    const reading = { percent: bytes[0], at: Date.now() };
    noteCharging(chargingFromReadings(savedBattery(), reading));
    setBattery(reading.percent, reading.at);
  }

  counts[name] = (counts[name] || 0) + 1;

  // Whoop channels carry framed packets: join and check them (Phase 2).
  let checks = "";
  if (FRAMED_CHANNELS.includes(uuid)) {
    if (!reassemblers[uuid]) reassemblers[uuid] = new Reassembler();
    const { frames, skipped } = reassemblers[uuid].push(bytes);
    for (const frame of frames) {
      const r = parseFrame(frame);
      if (r.ok) frameStats.ok++;
      else frameStats.bad++;
      if (r.ok) historySync.handleFrame(r, uuid);
      if (r.ok) noteCharging(chargingFromEvent(r)); // charging on/off events (charging.js)
      if (r.ok) noteAlarmEvent(alarmEventFromFrame(r));
      if (r.ok) noteWristEvent(wristEventFromFrame(r));
      else historySync.noteProblem("damaged frame on " + name + ": " + r.problems.join(", "));
      checks += r.ok ? "  ✓ " + r.typeName : "  ✗ " + r.problems.join(", ");
      if (r.ok && uuid === CMD_FROM_STRAP) {
        const reply = responses.handleFrame(r);
        if (reply) checks += " (reply to cmd 0x" + reply.cmd.toString(16) + " seq " + reply.seq + ": " + reply.statusName + ")";
      }
    }
    if (skipped.length) {
      historySync.noteProblem("stray bytes on " + name);
      frameStats.skipped += skipped.reduce((n, s) => n + s.length, 0);
      checks += "  (skipped " + skipped.length + " stray piece(s))";
    }
    if (reassemblers[uuid].pending) checks += "  (waiting for rest of frame)";
  }

  recent.unshift(new Date().toLocaleTimeString() + " " + name + " (" + bytes.length + "B)" + checks + "\n  " + hex);
  recent.length = Math.min(recent.length, 30);
  packetScreen.request();

  if (uuid === HR_UUID) {
    const { bpm, rrMs } = parseHeartRate(bytes);
    $("bpm").textContent = bpm;
    setHeartbeat(bpm);
    noteLiveHeartRate(bpm);
    $("rr").textContent = rrMs.length ? "Beat-to-beat: " + rrMs.join(", ") + " ms" : "Live";
  }
  packetBusyMs += performance.now() - busyFrom;
}

// "ready" = connected AND setup finished (channels found and listening). Bluetooth reports
// "connected" as soon as the link opens, before setup; auto-sync must wait for "ready".
let ready = false;
// True while an automatic connect or reconnect is setting up, so only one runs at a time
// and nothing else talks to the strap meanwhile.
let connecting = false;

function setConnected(connected) {
  ready = connected;
  $("connect").disabled = connected;
  $("scan-all").disabled = connected;
  $("disconnect").disabled = !connected;
  $("hr-on").disabled = !connected;
  $("hr-off").disabled = !connected;
  $("read-clock").disabled = !connected;
  $("set-clock").disabled = !connected;
  $("alarm-test").disabled = !connected;
  $("alarm-read").disabled = !connected;
  $("sync").disabled = !connected;
  setStatus(connected ? "Connected" : "Not connected", connected);
  if (!connected) setHeartbeat(0);
}

const strap = new Strap({
  onPacket: handlePacket,
  onLog: log,
  onDisconnect: () => {
    log("Disconnected");
    for (const key of Object.keys(reassemblers)) delete reassemblers[key]; // drop half frames
    responses.cancelAll("Disconnected");
    setConnected(false);
    if (!strap.userDisconnected && autoSyncOn()) reconnectSoon();
  },
});

async function connect(showAll) {
  try {
    setStatus("Connecting...", false);
    log(showAll ? "Scanning for ALL devices" : "Scanning for WHOOP devices");
    const report = await strap.connect(showAll);
    $("survey").textContent = report.join("\n");
    // Keep the survey with the raw data so we can study it later.
    await saveRawPacket({ received_at: Date.now(), source: "gatt-survey", hex: "", text: report.join("\n") });
    setConnected(true);
    localStorage.setItem("strap-id", strap.device.id);
    await autoSetClock().catch((err) => log("Automatic clock check failed: " + describeError(err)));
    autoSync("connected");
  } catch (err) {
    log("Connect failed at step " + (strap.step || "?") + ": " + describeError(err));
    setConnected(false);
  }
}
$("connect").addEventListener("click", () => connect(false));
$("scan-all").addEventListener("click", () => connect(true));

$("copy-log").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(APP_VERSION + "\n" + navigator.userAgent + "\n" + logLines.join("\n"));
    $("copy-log").textContent = "Copied ✓";
  } catch {
    $("copy-log").textContent = "Couldn't copy: press and hold the log text instead";
  }
  setTimeout(() => ($("copy-log").textContent = "Copy log"), 3000);
});

$("disconnect").addEventListener("click", () => strap.disconnect());

// Send one allowlisted command and wait for the strap's reply.
// The waiter is set up BEFORE sending, because the reply can arrive very fast.
async function runCommand(name, args = {}, { timeoutMs = 5000, acceptPending = false, matchSeq = true } = {}) {
  const seq = nextSeq;
  nextSeq = (nextSeq % 255) + 1;
  const frame = makeCommand(name, seq, args);
  const replyPromise = responses.expect(ALLOWED_COMMANDS[name].cmd, seq, timeoutMs, { acceptPending, matchSeq });
  try {
    log(name + ": sending " + bytesToHex(frame));
    await strap.sendFrame(frame);
  } catch (err) {
    replyPromise.catch(() => {}); // we're giving up on this reply
    throw err;
  }
  const reply = await replyPromise;
  log(name + ": strap replied " + reply.statusName);
  return reply;
}

async function hrBroadcast(on) {
  try {
    await runCommand("HR_BROADCAST", { on });
  } catch (err) {
    log("HR broadcast failed: " + describeError(err));
  }
}
$("hr-on").addEventListener("click", () => hrBroadcast(true));
$("hr-off").addEventListener("click", () => hrBroadcast(false));

// Ask the strap for its clock and show how far off it is from the phone.
async function readClock() {
  const reply = await runCommand("GET_CLOCK");
  const clock = parseClockReply(reply.body);
  if (!clock) throw new Error("clock reply too short: " + bytesToHex(reply.body));
  const offBy = Math.round(clock.seconds - Date.now() / 1000);
  $("clock").textContent =
    "Strap clock: " + clock.date.toLocaleString() + "  (off by " + offBy + " s)" + "\nPhone clock: " + new Date().toLocaleString();
  log("Strap clock " + clock.date.toISOString() + ", off by " + offBy + " s (reply body " + bytesToHex(reply.body) + ")");
  return offBy;
}
$("read-clock").addEventListener("click", () => readClock().catch((err) => log("Read clock failed: " + describeError(err))));

// Set the strap clock, following the official app's order (NOOP #2869):
// GET_HELLO and wait for its reply, then SET_CLOCK, then read the clock back.
// If it didn't take, stop: we never try other forms without the user's OK.
async function setClock() {
  const preview = makeCommand("SET_CLOCK", nextSeq, { ms: Date.now() });
  const ok = window.confirm(
    "Set the strap's clock to this phone's time?\n\n" +
      "Command: SET_CLOCK (0x0A), 9-byte form copied from the official app.\n" +
      "Bytes (time = when you tap OK):\n" + bytesToHex(preview) + "\n\n" +
      "This only changes the strap's clock."
  );
  if (!ok) {
    log("Set clock cancelled");
    return;
  }
  try {
    $("clock").textContent = "Setting clock...";
    await runCommand("GET_HELLO");
    await runCommand("SET_CLOCK", { ms: Date.now() });
    await new Promise((r) => setTimeout(r, 1000)); // NOOP PR #2976 waits ~1 s before reading back
    const offBy = await readClock();
    if (Math.abs(offBy) <= 5) {
      log("CLOCK SET ✓ (strap is within " + Math.abs(offBy) + " s of the phone)");
    } else {
      log("Strap accepted SET_CLOCK but its clock did NOT change. Stopped; nothing else tried.");
    }
  } catch (err) {
    log("Set clock failed: " + describeError(err));
  }
}
$("set-clock").addEventListener("click", setClock);

// Runs on every connect (the user asked for the strap to always follow the phone's time).
// Uses only the allowlisted GET_CLOCK, GET_HELLO and SET_CLOCK, in the same order as setClock.
// How far off the strap was BEFORE the fix is saved with the raw packets, because records
// already stored on the strap carry the old (wrong) time and may need correcting later.
const CLOCK_TOLERANCE_S = 2;
async function autoSetClock() {
  const before = await readClock();
  if (Math.abs(before) <= CLOCK_TOLERANCE_S) return before;
  await saveRawPacket({
    received_at: Date.now(), source: "clock-correction", hex: "",
    text: JSON.stringify({ strap_off_by_s: before, phone_ms: Date.now() }),
  });
  log("Strap clock is off by " + before + " s; setting it to the phone's time");
  $("sync-result").textContent = "Setting the strap clock to your phone's time...";
  await runCommand("GET_HELLO");
  await runCommand("SET_CLOCK", { ms: Date.now() });
  await new Promise((r) => setTimeout(r, 1000)); // NOOP PR #2976 waits ~1 s before reading back
  const after = await readClock();
  if (Math.abs(after) > 5) {
    $("sync-result").textContent = "The strap didn't accept the new time. Sync is paused; tell Claude.";
    throw new Error("SET_CLOCK accepted but clock still off by " + after + " s");
  }
  $("sync-result").textContent = "Strap clock was off by " + formatOffset(before) + ". Fixed: it now matches your phone.";
  log("CLOCK SET ✓ automatically (was off by " + before + " s, now " + after + " s)");
  return after;
}

// "3 h 12 min", "45 s", etc.
function formatOffset(seconds) {
  const s = Math.abs(seconds);
  if (s < 60) return s + " s";
  if (s < 3600) return Math.round(s / 60) + " min";
  if (s < 172800) return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
  return Math.round(s / 86400) + " days";
}

// ---- History download (Phase 3b) ----
const historySync = new HistorySync({ runCommand, saveBatch: saveHistoryBatch, log, onProgress: showSyncProgress });

// "Synced up to 2:14 AM · 7,400 of about 31,000 readings (24%)"
function showSyncProgress(result) {
  const p = syncProgress(result, Math.floor(Date.now() / 1000));
  $("sync-result").textContent = p
    ? "Syncing... up to " + shortTime(p.upTo) + " · " + p.done.toLocaleString() + " of about " +
      p.total.toLocaleString() + " readings (" + p.percent + "%). Keep the app open."
    : "Syncing... " + result.packets.toLocaleString() + " packets so far (older strap logs first). Keep the app open.";
}

function fmtTime(t) {
  return t === null ? "-" : new Date(t * 1000).toLocaleString();
}

// "10:39 PM" for today, "Dec 15, 10:39 PM" otherwise.
function shortTime(t) {
  const d = new Date(t * 1000);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
}

async function showHistorySummary() {
  const s = await historySummary();
  $("history").textContent = s.hr
    ? "Strap data up to " + shortTime(s.last) + "  ·  " + s.hr.toLocaleString() + " readings saved"
    : "No strap data yet. Connect, then Sync.";
}

let syncing = false;
async function syncHistory() {
  if (syncing) return;
  syncing = true;
  $("sync").disabled = true;
  try {
    // The strap only keeps good history with a correct clock, and records carry its time.
    // Fix the clock first if it has drifted since connecting; stop if it can't be fixed.
    try {
      await autoSetClock();
    } catch (err) {
      log("Sync stopped: " + describeError(err));
      $("sync-result").textContent = "Sync stopped: the strap clock couldn't be set. Tell Claude.";
      return;
    }
    $("sync-result").textContent = "Syncing... keep the app open and the screen on.";
    const startedAt = Date.now();
    const busyBefore = packetBusyMs;
    const r = await historySync.run();
    // How hard the phone worked: ms spent handling packets, and as a share of the sync time.
    r.busyMs = Math.round(packetBusyMs - busyBefore);
    r.busyPercent = Math.round((100 * r.busyMs) / Math.max(1, Date.now() - startedAt));
    const finishedAt = Date.now();
    const speed = syncSpeed({ records: r.records, started_at: startedAt, finished_at: finishedAt });
    if (speed) r.perSecond = Math.round(speed.perSecond * 10) / 10;
    const summary =
      "Result: " + r.result + "\n" +
      (speed ? speed.text + "\n" : "") +
      r.batches + " batch(es), " + r.packets + " packets, " + r.records + " heart-rate records (" + r.added + " new, " + r.duplicates + " already stored)\n" +
      "Record versions: " + JSON.stringify(r.versions) + "\n" +
      "Covers " + fmtTime(r.firstT) + " to " + fmtTime(r.lastT) + "\n" +
      "Phone busy handling packets: " + r.busyPercent + "% of the time" +
      (r.saveMs != null ? " · saving batches " + Math.round(r.saveMs / 1000) + " s · waiting for strap ACKs " + Math.round(r.ackMs / 1000) + " s" : "");
    $("sync-result").textContent = summary;
    log("Sync finished: " + r.result + (speed ? " · " + speed.text : "") + " (phone busy " + r.busyPercent + "%)");
    await logSync({ started_at: startedAt, finished_at: finishedAt, ...r });
    if (r.result === "complete" || r.result === "ok") localStorage.setItem("last-sync", String(Date.now()));
    await refreshSavedCount();
    await showHistorySummary();
    await showMetrics();
    await syncAlarm().catch((err) => log("Alarm update failed: " + describeError(err)));
    await backUp({ quiet: true });
  } catch (err) {
    log("Sync failed: " + describeError(err));
    $("sync-result").textContent = "Sync failed: " + describeError(err);
  } finally {
    syncing = false;
    $("sync").disabled = !strap.device || !strap.device.gatt.connected;
  }
}
$("sync").addEventListener("click", syncHistory);

// ---- Auto-sync ----
// On by default. Syncs right after connecting, every 30 min while connected, and when the
// app comes back on screen; reconnects by itself if the strap drops (see autosync.js).
// It sends exactly what the Sync button sends: nothing new reaches the strap.
const autoSyncOn = () => localStorage.getItem("auto-sync") !== "off";
$("auto-sync").checked = autoSyncOn();
$("auto-sync").addEventListener("change", () => {
  localStorage.setItem("auto-sync", $("auto-sync").checked ? "on" : "off");
  if ($("auto-sync").checked) autoSync("visible");
});
const isConnected = () => ready && Boolean(strap.device && strap.device.gatt.connected);

function autoSync(reason) {
  const go = shouldAutoSync({
    enabled: autoSyncOn(), connected: isConnected() && !connecting, syncing,
    lastSyncAt: Number(localStorage.getItem("last-sync")) || 0, now: Date.now(), reason,
  });
  if (go) {
    log("Auto-sync (" + reason + ")");
    syncHistory();
  }
}
setInterval(() => autoSync("timer"), 60 * 1000);

let reconnecting = false;
async function reconnectSoon() {
  if (reconnecting || connecting || !strap.device) return;
  reconnecting = true;
  try {
    for (const wait of RECONNECT_DELAYS_MS) {
      await new Promise((r) => setTimeout(r, wait));
      if (isConnected() || connecting || strap.userDisconnected || !autoSyncOn()) return;
      connecting = true;
      try {
        setStatus("Reconnecting...", false);
        log("Reconnecting to the strap...");
        await strap.reconnect();
        setConnected(true);
        await autoSetClock().catch((err) => log("Automatic clock check failed: " + describeError(err)));
        connecting = false;
        autoSync("connected");
        return;
      } catch (err) {
        log("Reconnect failed at step " + (strap.step || "?") + ": " + describeError(err));
        setConnected(false);
      } finally {
        connecting = false;
      }
    }
    log("Gave up reconnecting for now; will try again when the app is back on screen.");
  } finally {
    reconnecting = false;
  }
}

// Auto-connect when the app opens (if the browser allows it; see Strap.autoConnect).
async function tryAutoConnect() {
  if (!autoSyncOn() || isConnected() || connecting || reconnecting || !navigator.bluetooth) return;
  connecting = true;
  try {
    setStatus("Connecting...", false);
    const r = await strap.autoConnect(localStorage.getItem("strap-id"));
    if (!r.ok) {
      log("Auto-connect not possible: " + r.why);
      setConnected(false);
      if (r.why.startsWith("strap not heard")) $("sync-result").textContent = "Strap not found nearby. Tap Connect when it's close.";
      return;
    }
    $("survey").textContent = r.report.join("\n");
    setConnected(true);
    log("Auto-connected ✓");
    await autoSetClock().catch((err) => log("Automatic clock check failed: " + describeError(err)));
    connecting = false;
    autoSync("connected");
  } catch (err) {
    log("Auto-connect failed at step " + (strap.step || "?") + ": " + describeError(err));
    setConnected(false);
    $("sync-result").textContent = "Couldn't reach the strap automatically. If it's close, tap Connect.";
  } finally {
    connecting = false;
  }
}
tryAutoConnect();

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || connecting) return;
  if (isConnected()) autoSync("visible");
  else if (strap.device && !strap.userDisconnected && autoSyncOn()) reconnectSoon();
  else if (!strap.device) tryAutoConnect();
});

// ---- Laptop backup (Phase 6) ----
// Settings live in this phone's localStorage only (the published app has no address or key).
$("backup-address").value = localStorage.getItem("backup-address") || "";
$("backup-key").value = localStorage.getItem("backup-key") || "";
for (const id of ["backup-address", "backup-key"]) {
  $(id).addEventListener("change", () => localStorage.setItem(id, $(id).value.trim()));
}
const backupCursor = {
  get: (name) => localStorage.getItem("backup-sent-" + name),
  set: (name, value) => localStorage.setItem("backup-sent-" + name, String(value)),
};
let backupRunning = false;

// quiet: after a Sync. Then a laptop that can't be reached (e.g. away from home) is normal,
// so it only gets a short note instead of an error.
async function backUp({ quiet = false } = {}) {
  const address = localStorage.getItem("backup-address");
  if (backupRunning || !address) {
    if (!quiet && !address) $("backup-result").textContent = "Type the laptop address and backup key first (shown in the laptop window).";
    return;
  }
  backupRunning = true;
  $("backup-now").disabled = true;
  const show = (text) => ($("backup-result").textContent = text);
  try {
    const r = await runBackup(address, localStorage.getItem("backup-key"), {
      fetchFn: (url, opts) => fetch(url, opts),
      cursor: backupCursor,
      rawAfter: rawPacketsAfter,
      lastRawId: lastRawPacketId,
      readAll: getAllFrom,
      progress: show,
    });
    localStorage.setItem("backup-last", String(Date.now()));
    show("Backed up ✓ " + r.added.toLocaleString() + " new item(s). The laptop now has " +
      r.laptopCounts.raw_packets.toLocaleString() + " packets." +
      (r.skipped.length ? " Not sent yet: " + r.skipped.join(", ").replace(/_/g, " ") + " (restart the laptop so its backup program updates)." : ""));
    log("Laptop backup: " + JSON.stringify(r.stores) + (r.skipped.length ? " skipped (laptop has older code): " + r.skipped.join(", ") : ""));
  } catch (err) {
    log("Laptop backup failed (" + laptopUrl(address) + "): " + describeError(err));
    show(quiet ? "Laptop backup skipped: laptop not reachable. That's fine away from home." : explainError(err));
  } finally {
    backupRunning = false;
    $("backup-now").disabled = false;
    showBackupWhen();
  }
}
$("backup-now").addEventListener("click", () => backUp());

function showBackupWhen() {
  const last = Number(localStorage.getItem("backup-last"));
  const warning = backupWarning(last);
  $("backup-when").textContent = warning || (last ? "Backed up to laptop: " + shortTime(last / 1000) : "");
  $("backup-when").classList.toggle("warn", Boolean(warning));
}
showBackupWhen();
setInterval(showBackupWhen, 60 * 60 * 1000); // re-check hourly while the app stays open
$("backup-when").addEventListener("click", () => {
  if ($("backup-when").classList.contains("warn")) document.querySelector('.tabbar [data-tab="more"]').click();
});

// ---- Metrics preview (Phase 4a) ----
async function showMetrics() {
  renderBaseline($("baseline"), whoopBaseline(await getWhoopExportRows()));
  const since = Math.floor(Date.now() / 1000) - 24 * 3600;
  renderHrv($("hrv"), hrvWindows(await getRecordsSince(since)));
    await showLastNight();
  await refreshNights();
  await showTrends();
  await renderWorkouts();
  if (viewingDate) await showPastDay();
}

// ---- Trends (Phase 5) ----
// Work out and save every night the strap data covers. Saved nights are skipped unless they
// are the newest two (still filling in) or were worked out by an older method.
const NIGHT_METHOD = "4b-v3"; // v2 added breathing rate; v3 leaves out off-wrist time
async function refreshNights() {
  const s = await historySummary();
  if (!s.first) return;
  const first = Math.max(s.first, s.last - 400 * 86400); // ignore anything from a reset clock
  const rows = await getWhoopExportRows();
  const saved = new Map((await getNights()).map((n) => [n.date, n]));
  const edits = await getSleepEdits();
  const windows = nightWindowsBetween(first, s.last);
  const newest = windows.slice(-2).map((w) => w.date);
  for (const w of windows) {
    const old = saved.get(w.date);
    // The user's sleep times for this night and the one before (it sets this night's need).
    const prevDate = shiftDate(w.date, -1);
    const times = sleepTimesFor(w.date, edits);
    const prevTimes = sleepTimesFor(prevDate, edits);
    const editStamp = JSON.stringify([w.date, prevDate].map((d) => edits.find((e) => e.date === d)?.saved_at ?? null));
    if (old && old.method === NIGHT_METHOD && (old.editStamp ?? editStamp) === editStamp && !newest.includes(w.date)) continue;
    const [recs, prev] = await Promise.all([getRecordsBetween(w.start, w.end), getRecordsBetween(w.start - 86400, w.start)]);
    const sum = todaySummary(recs, prev, rows, times, prevTimes);
    if (!sum.night) continue;
    const n = sum.night;
    await saveNight({
      date: w.date, method: NIGHT_METHOD, editStamp, edited: n.edited, start: n.start, end: n.end,
      asleepMin: n.asleepMin, inBedMin: n.inBedMin, efficiency: n.efficiency, cutShort: n.cutShort,
      rhr: n.rhr, hrv: n.hrv, hrvBlocks: n.hrvBlocks, breathing: n.breathing, needMin: sum.needMin ?? null,
      recovery: sum.recovery ? sum.recovery.percent : null,
      sleepPerformance: sum.recovery ? sum.recovery.sleepPerformance : null,
    });
  }
}

async function showTrends() {
  const [rows, nights, workouts] = await Promise.all([getWhoopExportRows(), getNights(), getWorkouts()]);
  renderReview($("review"), rows, nights, workouts, localDate(Math.floor(Date.now() / 1000)));
  renderTrends($("trends"), dailyHistory(rows, nights));
}

// ---- Sleep and Recovery (Phase 4b) ----
let lastNightShown = null; // { date, night } drawn on Today, for "Edit sleep times"
async function showLastNight() {
  const w = lastNightWindow(Math.floor(Date.now() / 1000));
  const date = localDate(w.end - 6 * 3600); // the day you woke (as in nightWindowsBetween)
  const [nightRecs, prevRecs, rows, edits] = await Promise.all([
    getRecordsBetween(w.start, w.end),
    getRecordsBetween(w.start - 24 * 3600, w.start),
    getWhoopExportRows(),
    getSleepEdits(),
  ]);
  const summary = todaySummary(nightRecs, prevRecs, rows, sleepTimesFor(date, edits), sleepTimesFor(shiftDate(date, -1), edits));
  lastNightShown = { date, night: summary.night };
  if (!viewingDate) {
    renderLastNight(summary);
    await showSleepEditButton("last-night-edit", date, nightRecs.length > 0);
  }
}

// ---- Activity strain (fitted to the user's Whoop workouts) ----
// The Strain dial shows the last activity worked out today (kept on this phone only).
// ---- Activity tab: workouts ----
// A running workout is kept in localStorage, so closing the app doesn't lose it.
const liveSamples = []; // live heart rate seen while a workout runs: { at, bpm }
let workoutHr = null; // { resting, max } from the Whoop export

function fillActivityTypes(select, chosen) {
  select.replaceChildren(...ACTIVITY_TYPES.map((t) => new Option(t, t, false, t === chosen)));
}
fillActivityTypes($("workout-type"), localStorage.getItem("workout-type") || ACTIVITY_TYPES[0]);
fillActivityTypes($("act-type"), localStorage.getItem("workout-type") || ACTIVITY_TYPES[0]);
$("workout-type").addEventListener("change", () => {
  localStorage.setItem("workout-type", $("workout-type").value);
  const live = runningWorkout();
  if (live) localStorage.setItem("workout-live", JSON.stringify({ ...live, type: $("workout-type").value }));
});

async function personalHr() {
  if (workoutHr) return workoutHr;
  const rows = await getWhoopExportRows();
  const baseline = whoopBaseline(rows);
  workoutHr = personalHeartRates(rows, baseline && baseline.rhr.median);
  return workoutHr;
}

const runningWorkout = () => JSON.parse(localStorage.getItem("workout-live") || "null");

function noteLiveHeartRate(bpm) {
  if (!runningWorkout() || !(bpm > 0)) return;
  liveSamples.push({ at: Date.now(), bpm });
}

async function startWorkout() {
  const live = { start: Math.floor(Date.now() / 1000), type: $("workout-type").value };
  localStorage.setItem("workout-live", JSON.stringify(live));
  liveSamples.length = 0;
  log("Workout started: " + live.type);
  // Live heart rate makes the "so far" numbers work (allowlisted HR_BROADCAST, already approved).
  if (isConnected()) hrBroadcast(true);
  drawLiveWorkout();
}

async function stopWorkout() {
  const live = runningWorkout();
  if (!live) return;
  localStorage.removeItem("workout-live");
  const end = Math.floor(Date.now() / 1000);
  if (end - live.start < MIN_WORKOUT_S) {
    $("workout-note").textContent = "Under a minute, so it wasn't saved.";
  } else {
    await saveWorkout({ start: live.start, end, type: live.type, source: "button", saved_at: Date.now() });
    $("workout-note").textContent = "Saved. Strain shows below after the next Sync.";
    log("Workout saved: " + live.type + ", " + Math.round((end - live.start) / 60) + " min");
  }
  drawLiveWorkout();
  if (isConnected()) syncHistory(); // fetch the workout's heart rate from the strap now
  else await renderWorkouts();
}

$("workout-go").addEventListener("click", () => (runningWorkout() ? stopWorkout() : startWorkout()));

async function drawLiveWorkout() {
  const live = runningWorkout();
  $("tab-activity").querySelector(".workout-live").classList.toggle("running", Boolean(live));
  $("workout-go").textContent = live ? "Stop" : "Start";
  $("workout-type").value = live ? live.type : $("workout-type").value;
  if (!live) {
    $("workout-clock").textContent = "0:00";
    $("workout-hr").textContent = "--";
    $("workout-strain").textContent = "--";
    return;
  }
  const now = Date.now();
  $("workout-clock").textContent = formatElapsed(now / 1000 - live.start);
  const last = liveSamples[liveSamples.length - 1];
  $("workout-hr").textContent = last && now - last.at < 10000 ? last.bpm : "--";
  const so = liveStrain(liveSamples, live.start * 1000, now, await personalHr());
  $("workout-strain").textContent = so ? so.strain.toFixed(1) : "--";
}
setInterval(() => { if (runningWorkout()) drawLiveWorkout(); }, 1000);
drawLiveWorkout();

// "Tue Dec 16, 6:05-6:52 PM"
function workoutWhen(w) {
  const a = new Date(w.start * 1000);
  const b = new Date(w.end * 1000);
  const time = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return a.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + ", " + time(a) + "-" + time(b);
}

// Every saved workout is kept on the phone (until you tap Remove). The list shows the newest
// WORKOUTS_PER_PAGE and a "Show more" button for older ones.
const WORKOUTS_PER_PAGE = 30;
let workoutsShown = WORKOUTS_PER_PAGE;

async function renderWorkouts() {
  const list = $("workout-list");
  const all = (await getWorkouts()).sort((a, b) => b.start - a.start);
  const workouts = all.slice(0, workoutsShown);
  if (!workouts.length) {
    list.replaceChildren(Object.assign(document.createElement("div"), { className: "muted", textContent: "No workouts yet. Tap Start when you begin." }));
    showStrainDial(null);
    await renderGuesses([]);
    return;
  }
  const hr = await personalHr();
  const firstT = (await historySummary()).first;
  const summaries = [];
  const rows = [];
  let todaysLatest = null;
  for (const w of workouts) {
    // Each workout reads only its own stretch of strap data.
    const s = await summariseSaved(w, hr, firstT);
    summaries.push(s);
    if (!todaysLatest && new Date(w.start * 1000).toDateString() === new Date().toDateString()) todaysLatest = s;
    rows.push(workoutRow(w, s, all));
  }
  const count = Object.assign(document.createElement("div"), {
    className: "muted small",
    textContent: all.length === 1 ? "1 workout saved" : all.length + " workouts saved" + (all.length > workouts.length ? ", newest " + workouts.length + " shown" : ""),
  });
  rows.unshift(count);
  if (all.length > workouts.length) {
    const more = Object.assign(document.createElement("button"), { className: "wide", textContent: "Show more" });
    more.addEventListener("click", async () => {
      workoutsShown += WORKOUTS_PER_PAGE;
      await renderWorkouts();
    });
    rows.push(more);
  }
  list.replaceChildren(...rows);
  showStrainDial(todaysLatest);
  await renderGuesses(summaries);
}

// Strain for a saved workout from its own stretch of strap data. A workout from before the
// strap's first stored reading can never get strain, so it says so instead of "Sync".
// firstT: unix seconds of the first stored strap reading (historySummary().first), or null.
async function summariseSaved(w, hr, firstT) {
  const records = await getRecordsBetween(w.start, w.end + 1);
  const s = summariseWorkout(w, records, hr);
  if (!s.ok && !records.length && (!firstT || w.end < firstT)) return { ...s, why: "no strap data from then" };
  return s;
}

function workoutRow(w, s, all) {
  const row = document.createElement("div");
  row.className = "workout-row";
  const cell = (cls, text) => Object.assign(document.createElement("div"), { className: cls, textContent: text });
  const how = w.source === "manual" ? " (added)" : w.source === "guess" ? " (found)" : "";
  row.append(
    cell("w-type", w.type + how + (w.edited_at ? " (edited)" : "")),
    cell("w-strain", s.ok ? s.strain.toFixed(1) : "--"),
    cell("w-when", workoutWhen(w)),
    cell("w-detail", s.ok ? s.minutes + " min · avg " + s.averageHr + " · max " + s.maxHr + " bpm" : s.minutes + " min · " + s.why),
  );
  const edit = Object.assign(document.createElement("button"), { textContent: "Edit" });
  edit.addEventListener("click", () => row.replaceWith(workoutEditor(w, all)));
  const remove = Object.assign(document.createElement("button"), { textContent: "Remove" });
  remove.addEventListener("click", async () => {
    if (!confirm("Remove this " + w.type + " workout (" + workoutWhen(w) + ")?")) return;
    await deleteWorkout(w.start);
    log("Workout removed: " + w.type + " " + workoutWhen(w));
    await refreshWorkoutViews();
  });
  const actions = document.createElement("div");
  actions.className = "w-actions";
  actions.append(edit, remove);
  row.append(actions);
  return row;
}

// Edit form in place of the row: activity, start and end time.
function workoutEditor(w, all) {
  const box = document.createElement("div");
  box.className = "workout-row workout-edit";
  const type = document.createElement("select");
  fillActivityTypes(type, w.type);
  const startBox = Object.assign(document.createElement("input"), { type: "datetime-local", value: toLocalInput(w.start) });
  const endBox = Object.assign(document.createElement("input"), { type: "datetime-local", value: toLocalInput(w.end) });
  const field = (label, input) => {
    const l = Object.assign(document.createElement("label"), { className: "field", textContent: label + " " });
    l.append(input);
    return l;
  };
  const note = Object.assign(document.createElement("div"), { className: "note" });
  const save = Object.assign(document.createElement("button"), { className: "primary", textContent: "Save" });
  const cancel = Object.assign(document.createElement("button"), { textContent: "Cancel" });
  cancel.addEventListener("click", () => refreshWorkoutViews());
  save.addEventListener("click", async () => {
    // Keep the original seconds if the minute shown wasn't changed.
    const pick = (box, old) => (box.value === toLocalInput(old) ? old : fromLocalInput(box.value));
    const start = pick(startBox, w.start);
    const end = pick(endBox, w.end);
    const others = w.isNew ? all : all.filter((o) => o.start !== w.start);
    const problem = checkWorkoutTimes(start, end, others, Date.now() / 1000);
    if (problem) {
      note.textContent = problem;
      return;
    }
    try {
      if (w.isNew) {
        const added = { start, end, type: type.value, source: "manual", saved_at: Date.now() };
        await saveWorkout(added);
        log("Past workout added: " + added.type + " " + workoutWhen(added));
      } else {
        const edited = { ...w, start, end, type: type.value, edited_at: Date.now() };
        if (!w.original) edited.original = { start: w.start, end: w.end, type: w.type }; // first version, kept for reference
        await replaceWorkout(w.start, edited);
        log("Workout edited: " + edited.type + " " + workoutWhen(edited) + " (was " + workoutWhen(w) + ")");
      }
      await refreshWorkoutViews();
    } catch (err) {
      note.textContent = "Failed: " + describeError(err);
    }
  });
  const actions = document.createElement("div");
  actions.className = "w-actions";
  actions.append(cancel, save);
  box.append(
    Object.assign(document.createElement("div"), { className: "w-type", textContent: w.isNew ? "Add workout" : "Edit workout" }),
    field("Activity", type),
    field("Started", startBox),
    field("Ended", endBox),
    note,
    actions,
  );
  return box;
}

// ---- Guessed workouts (metrics/detect.js) ----
// Scans the last 3 days. Dismissed guesses are remembered so they don't come back.
const GUESS_DAYS = 3;
const dismissedGuesses = () => JSON.parse(localStorage.getItem("dismissed-guesses") || "[]");

async function renderGuesses(summarised) {
  const card = $("guess-card");
  const hr = await personalHr();
  const profile = workoutProfile(await getWhoopExportRows(), summarised);
  const now = Math.floor(Date.now() / 1000);
  const from = now - GUESS_DAYS * 86400;
  const avoid = [
    ...(await getNights()).filter((n) => n.start && n.end).map((n) => ({ start: n.start, end: n.end })),
    ...(await getWorkouts()).map((w) => ({ start: w.start, end: w.end })),
    ...dismissedGuesses(),
  ];
  const running = runningWorkout();
  if (running) avoid.push({ start: running.start, end: now + 1 });
  const guesses = findWorkouts(await getRecordsBetween(from, now), hr, profile, avoid);
  card.hidden = guesses.length === 0;
  $("guess-note").hidden = guesses.length === 0;
  $("guess-note").textContent = guesses.length === 1 ? "1 possible workout found: check it in Activity ›" : guesses.length + " possible workouts found: check them in Activity ›";
  $("guess-list").replaceChildren(...guesses.reverse().map(guessRow));
}

function guessRow(g) {
  const row = document.createElement("div");
  row.className = "workout-row guess-row";
  const cell = (cls, text) => Object.assign(document.createElement("div"), { className: cls, textContent: text });
  const type = document.createElement("select");
  fillActivityTypes(type, g.type);
  const add = Object.assign(document.createElement("button"), { className: "add", textContent: "Add" });
  const no = Object.assign(document.createElement("button"), { textContent: "Not a workout" });
  add.addEventListener("click", async () => {
    await saveWorkout({ start: g.start, end: g.end, type: type.value, source: "guess", saved_at: Date.now() });
    log("Guessed workout added: " + type.value + " " + workoutWhen(g));
    await renderWorkouts();
  });
  no.addEventListener("click", async () => {
    localStorage.setItem("dismissed-guesses", JSON.stringify([...dismissedGuesses(), { start: g.start, end: g.end }].slice(-200)));
    log("Guess dismissed: " + workoutWhen(g));
    await renderWorkouts();
  });
  const actions = document.createElement("div");
  actions.className = "guess-actions";
  actions.append(type, add, no);
  row.append(
    cell("w-type", g.type === "Other" ? "Possible workout" : "Possible " + g.type.toLowerCase()),
    cell("w-strain", g.strain.toFixed(1)),
    cell("w-when", workoutWhen(g)),
    cell("w-detail", g.minutes + " min · avg " + g.averageHr + " · max " + g.maxHr + " bpm"),
    actions,
  );
  return row;
}
$("guess-note").addEventListener("click", () => document.querySelector('.tabbar [data-tab="activity"]').click());

// All-day strain (estimate, strain.js DAY_FIT) for start..end in unix seconds, from the strap's
// heart rate plus the saved workouts in that time. { ok, strain, ... } or { ok: false, why }.
async function appDayStrain(start, end) {
  const firstT = (await historySummary()).first;
  if (!firstT || end <= firstT) return { ok: false, why: "no strap data" };
  const hr = await personalHr();
  const summaries = [];
  for (const w of await getWorkouts()) {
    if (w.end > start && w.start < end) summaries.push(await summariseSaved(w, hr, firstT));
  }
  return dayStrain(await getRecordsBetween(start, end), start, end, summaries, hr);
}

const midnightOf = (date) => {
  const [y, m, d] = date.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
};

// Today's Strain dial: all-day strain so far, counted like Whoop's day from when you fell asleep
// last night (or midnight if no sleep was found). Falls back to the latest workout today.
async function showStrainDial(w) {
  if (viewingDate) return; // a past day is on screen; its own strain is shown
  try {
    const now = Math.floor(Date.now() / 1000);
    const night = lastNightShown && lastNightShown.night;
    const start = night && night.start ? night.start : midnightOf(todayDate());
    const d = await appDayStrain(start, now);
    if (viewingDate) return;
    if (d.ok) {
      const extra = w && w.ok ? " · " + w.type + " " + w.strain.toFixed(1) : "";
      setDial("dial-strain", { value: d.strain.toFixed(1), fraction: d.strain / 21, color: "var(--blue)", sub: "All day so far" + extra });
      return;
    }
  } catch (err) {
    log("Day strain failed: " + describeError(err));
  }
  if (w && w.ok) {
    setDial("dial-strain", { value: w.strain.toFixed(1), fraction: w.strain / 21, color: "var(--blue)", sub: w.type + ", " + w.minutes + " min" });
  } else if (w) {
    setDial("dial-strain", { value: "--", sub: w.type + ": sync to see" });
  } else {
    setDial("dial-strain", { value: "--", sub: "Start a workout" });
  }
}

function setDefaultActivityStart() {
  // Default: one hour ago, in local time, as the datetime-local input expects.
  const d = new Date(Date.now() - 3600 * 1000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  $("act-start").value = d.toISOString().slice(0, 16);
}

// "Add a past workout": for one you forgot to start.
async function addPastWorkout() {
  const out = $("act-result");
  try {
    const start = Math.floor(new Date($("act-start").value).getTime() / 1000);
    const minutes = parseFloat($("act-minutes").value);
    if (!Number.isFinite(start) || !(minutes > 0)) {
      out.textContent = "Enter a start time and the number of minutes.";
      return;
    }
    const end = start + Math.round(minutes * 60);
    if (end > Date.now() / 1000 + 60) {
      out.textContent = "That ends in the future. Check the start time.";
      return;
    }
    await saveWorkout({ start, end, type: $("act-type").value, source: "manual", saved_at: Date.now() });
    out.textContent = "Saved. It's in Your workouts above.";
    log("Past workout added: " + $("act-type").value + ", " + minutes + " min");
    await renderWorkouts();
  } catch (err) {
    out.textContent = "Failed: " + describeError(err);
  }
}
setDefaultActivityStart();
$("act-go").addEventListener("click", addPastWorkout);

// ---- Past days on the Today tab (Phase 9a, metrics/day.js) ----
// viewingDate: null for today, else "YYYY-MM-DD". Today keeps the live cards; a past day shows
// that night's sleep and that day's workouts, and the dials show that day.
const todayDate = () => localDate(Date.now() / 1000);

async function refreshWorkoutViews() {
  await renderWorkouts();
  if (viewingDate) await showPastDay();
}

async function goToDay(date) {
  const today = todayDate();
  viewingDate = !date || date >= today ? null : date;
  $("day-pick").max = today;
  $("day-pick").value = viewingDate || today;
  $("day-next").disabled = !viewingDate;
  $("day-today").hidden = !viewingDate;
  $("past-day").hidden = !viewingDate;
  $("today-live").hidden = Boolean(viewingDate);
  if (viewingDate) {
    const [y, m, d] = viewingDate.split("-").map(Number);
    $("today-date").textContent = new Date(y, m - 1, d).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    await showPastDay();
  } else {
    setTodayDate();
    await showLastNight();
    await renderWorkouts(); // puts today's strain back on the dial
  }
}

async function showPastDay() {
  const date = viewingDate;
  const [rows, nights, workouts] = await Promise.all([getWhoopExportRows(), getNights(), getWorkouts()]);
  const first = firstDay(rows, nights, workouts);
  if (first) $("day-pick").min = first;
  $("day-prev").disabled = Boolean(first) && date <= first;
  const v = dayView(date, rows, nights, workouts);
  drawPastNight(v.night);
  const win = nightWindowForDate(date);
  const h = await historySummary();
  await showSleepEditButton("past-night-edit", date, Boolean(h.first) && h.first < win.end && h.last > win.start);

  // Workouts: the app's (editable) and the Whoop export's (as Whoop recorded them).
  const hr = await personalHr();
  const firstT = v.appWorkouts.length ? (await historySummary()).first : null;
  const list = [];
  let topStrain = null;
  for (const w of v.appWorkouts) {
    const s = await summariseSaved(w, hr, firstT);
    if (s.ok && (topStrain === null || s.strain > topStrain.strain)) topStrain = s;
    list.push(workoutRow(w, s, workouts));
  }
  for (const w of v.whoopWorkouts) {
    const row = document.createElement("div");
    row.className = "workout-row";
    const cell = (cls, text) => Object.assign(document.createElement("div"), { className: cls, textContent: text });
    row.append(
      cell("w-type", w.type + " (Whoop)"),
      cell("w-strain", w.strain === null ? "--" : w.strain.toFixed(1)),
      cell("w-when", w.from + (w.to ? "-" + w.to : "")),
      cell("w-detail", (w.minutes ?? "--") + " min · avg " + (w.averageHr ?? "--") + " · max " + (w.maxHr ?? "--") + " bpm"),
    );
    list.push(row);
  }
  if (!list.length) list.push(Object.assign(document.createElement("div"), { className: "muted", textContent: "No workouts on this day." }));
  if (viewingDate !== date) return; // the user moved on to another day meanwhile
  $("past-workouts").replaceChildren(...list);

  // Strain dial: Whoop's day strain if the export has it, else the app's all-day estimate (from
  // falling asleep that night to falling asleep the next, or midnight), else the hardest workout.
  const thisNight = nights.find((n) => n.date === date);
  const nextNight = nights.find((n) => n.date === shiftDate(date, 1));
  const dayStart = thisNight && thisNight.start ? thisNight.start : midnightOf(date);
  const dayEnd = Math.min(Math.floor(Date.now() / 1000), nextNight && nextNight.start ? nextNight.start : midnightOf(shiftDate(date, 1)));
  const est = v.dayStrain === null ? await appDayStrain(dayStart, dayEnd) : { ok: false };
  if (viewingDate !== date) return;
  if (v.dayStrain !== null) {
    setDial("dial-strain", { value: v.dayStrain.toFixed(1), fraction: v.dayStrain / 21, color: "var(--blue)", sub: "Day strain (Whoop)" });
  } else if (est.ok) {
    setDial("dial-strain", { value: est.strain.toFixed(1), fraction: est.strain / 21, color: "var(--blue)", sub: "All day (estimate)" });
  } else if (topStrain) {
    setDial("dial-strain", { value: topStrain.strain.toFixed(1), fraction: topStrain.strain / 21, color: "var(--blue)", sub: topStrain.type + ", " + topStrain.minutes + " min" });
  } else {
    setDial("dial-strain", { value: "--", sub: v.appWorkouts.length ? "Sync to see" : "No workouts" });
  }
}

function drawPastNight(n) {
  const box = $("past-night");
  const note = $("past-night-note");
  if (!n) {
    setDial("dial-recovery", { value: "--", sub: "No data" });
    setDial("dial-sleep", { value: "--", sub: "No data" });
    box.replaceChildren(Object.assign(document.createElement("div"), { className: "muted", textContent: "No sleep recorded for the night before this day." }));
    note.textContent = "";
    return;
  }
  setDial("dial-recovery", n.recovery === null
    ? { value: "--", sub: "Not worked out" }
    : { value: Math.round(n.recovery) + "%", fraction: n.recovery / 100, color: recoveryColor(n.recovery), sub: n.source === "whoop" ? "Whoop" : "Estimate" });
  if (n.asleepMin === null) setDial("dial-sleep", { value: "--", sub: "No data" });
  else if (n.needMin) setDial("dial-sleep", { value: hoursMinutes(n.asleepMin), fraction: n.asleepMin / n.needMin, color: "var(--purple)", sub: "of " + hoursMinutes(n.needMin) + " needed" });
  else setDial("dial-sleep", { value: hoursMinutes(n.asleepMin), fraction: n.asleepMin / 480, color: "var(--purple)", sub: "asleep" });
  const tile = (label, value, unit, under) => {
    const t = document.createElement("div");
    t.className = "tile";
    const v = Object.assign(document.createElement("div"), { className: "tile-value", textContent: value });
    if (unit) v.append(Object.assign(document.createElement("span"), { className: "unit", textContent: unit }));
    t.append(Object.assign(document.createElement("div"), { className: "tile-label", textContent: label }), v);
    if (under) t.append(Object.assign(document.createElement("div"), { className: "tile-range", textContent: under }));
    return t;
  };
  const show = (x, digits = 0) => (x === null ? "--" : digits ? x.toFixed(digits) : String(Math.round(x)));
  box.replaceChildren(
    tile("Asleep", n.asleepMin === null ? "--" : hoursMinutes(n.asleepMin), "h", n.from && n.to ? n.from + " to " + n.to : ""),
    tile("Sleep performance", show(n.sleepPerformance), "%", n.needMin ? "need " + hoursMinutes(n.needMin) : ""),
    tile("Resting heart rate", show(n.rhr), "bpm", ""),
    tile("HRV", show(n.hrv), "ms", ""),
    tile("Breathing rate", show(n.breathing, 1), "/min", ""),
  );
  const from = n.source === "whoop" ? "From your Whoop export" : n.edited ? "Worked out by this app from the sleep times you set" : "Worked out by this app";
  note.textContent = from + (n.efficiency !== null ? ". Efficiency " + Math.round(n.efficiency) + "%." : ".") +
    (n.cutShort ? "\nThe recording stopped while you were still asleep, so Sleep and Recovery read lower than they should." : "");
}

$("day-prev").addEventListener("click", () => goToDay(shiftDate(viewingDate || todayDate(), -1)));
$("day-next").addEventListener("click", () => goToDay(viewingDate ? shiftDate(viewingDate, 1) : null));
$("day-today").addEventListener("click", () => goToDay(null));
$("day-pick").addEventListener("change", () => goToDay($("day-pick").value || null));
$("past-add").addEventListener("click", async () => {
  // A new workout on the shown day, starting at 5 PM (change it in the form).
  const [y, m, d] = viewingDate.split("-").map(Number);
  const start = Math.floor(new Date(y, m - 1, d, 17, 0).getTime() / 1000);
  const draft = { isNew: true, start, end: start + 45 * 60, type: localStorage.getItem("workout-type") || ACTIVITY_TYPES[0] };
  $("past-workouts").prepend(workoutEditor(draft, await getWorkouts()));
});
$("day-pick").value = todayDate();
$("day-pick").max = todayDate();
$("day-next").disabled = true;

// ---- Edit sleep times (Phase 9b) ----
// The user's bedtime and wake time replace the detected sleep for that night; the night's
// sleep, resting HR, HRV, breathing and Recovery are worked out again from them.
// Only offered where the strap has data for that night (Whoop-export nights can't be redone).
async function showSleepEditButton(buttonId, date, hasStrapData) {
  const button = $(buttonId);
  const edits = await getSleepEdits();
  const edited = Boolean(sleepTimesFor(date, edits));
  button.hidden = !hasStrapData;
  button.textContent = edited ? "Change sleep times" : "Edit sleep times";
  button.dataset.date = date;
  $(buttonId + "or").replaceChildren(); // close an open editor (ids: last-night-editor / past-night-editor)
}

async function openSleepEditor(buttonId) {
  const date = $(buttonId).dataset.date;
  const box = $(buttonId + "or");
  const win = nightWindowForDate(date);
  const edits = await getSleepEdits();
  const edit = edits.find((e) => e.date === date);
  const times = sleepTimesFor(date, edits);
  // What's shown now: the user's times, else the detected night, else 11 PM to 7 AM.
  const shownNight = date === lastNightShown?.date ? lastNightShown.night : (await getNights()).find((n) => n.date === date);
  const auto = times ? edit.auto ?? null : shownNight && shownNight.start ? { start: shownNight.start, end: shownNight.end } : null;
  const startNow = times ? times.start : auto ? auto.start : win.start + 5 * 3600;
  const endNow = times ? times.end : auto ? auto.end : win.start + 13 * 3600;

  const make = (tag, props) => Object.assign(document.createElement(tag), props);
  const field = (label, input) => {
    const l = make("label", { className: "field", textContent: label + " " });
    l.append(input);
    return l;
  };
  const bed = make("input", { type: "datetime-local", value: toLocalInput(startNow) });
  const wake = make("input", { type: "datetime-local", value: toLocalInput(endNow) });
  const note = make("div", { className: "note" });
  const save = make("button", { className: "primary", textContent: "Save" });
  const cancel = make("button", { textContent: "Cancel" });
  const actions = make("div", { className: "w-actions" });
  actions.append(cancel);
  if (times) {
    const undo = make("button", { textContent: "Use automatic times" });
    undo.addEventListener("click", async () => {
      await saveSleepEdit({ ...edit, undone: true, saved_at: Date.now() });
      log("Sleep times for " + date + " set back to automatic");
      await afterSleepEdit();
    });
    actions.append(undo);
  }
  actions.append(save);
  cancel.addEventListener("click", () => box.replaceChildren());
  save.addEventListener("click", async () => {
    const pick = (input, old) => (input.value === toLocalInput(old) ? old : fromLocalInput(input.value));
    const start = pick(bed, startNow);
    const end = pick(wake, endNow);
    const problem = checkSleepTimes(start, end, win, Date.now() / 1000);
    if (problem) {
      note.textContent = problem;
      return;
    }
    try {
      await saveSleepEdit({ date, start, end, saved_at: Date.now(), auto, undone: false });
      log("Sleep times for " + date + " set to " + workoutWhen({ start, end }));
      await afterSleepEdit();
    } catch (err) {
      note.textContent = "Failed: " + describeError(err);
    }
  });
  const help = make("div", {
    className: "muted small",
    textContent: "When you went to bed and got up. Asleep time still comes from the strap's stillness inside these times, so time lying awake and moving doesn't count.",
  });
  const card = make("div", { className: "workout-row workout-edit" });
  card.append(make("div", { className: "w-type", textContent: "Sleep times" }), field("Bedtime", bed), field("Woke up", wake), help, note, actions);
  box.replaceChildren(card);
}

async function afterSleepEdit() {
  await refreshNights();
  if (viewingDate) await showPastDay();
  else await showLastNight();
  await showTrends();
}
$("last-night-edit").addEventListener("click", () => openSleepEditor("last-night-edit"));
$("past-night-edit").addEventListener("click", () => openSleepEditor("past-night-edit"));

// ---- Official Whoop export import ----
async function showWhoopExportSummary() {
  const s = await whoopExportSummary();
  const parts = Object.entries(EXPORT_FILES).map(([file, spec]) => (s.counts[file] || 0) + " " + spec.label);
  $("whoop-export").textContent =
    "Stored on this phone: " + parts.join(", ") +
    (s.first ? "\nFrom " + s.first.slice(0, 10) + " to " + s.last.slice(0, 10) : "\nNothing imported yet.");
}

async function importWhoopExport(event) {
  const picked = Array.from(event.target.files || []);
  if (!picked.length) return;
  $("import-result").textContent = "Reading...";
  try {
    const files = [];
    for (const f of picked) {
      if (f.name.toLowerCase().endsWith(".zip")) files.push(...(await readZip(new Uint8Array(await f.arrayBuffer()))));
      else files.push({ name: f.name, text: await f.text() });
    }
    const { rows, counts, unknown } = prepareImport(files);
    if (!rows.length) throw new Error("No Whoop export files found in " + picked.map((f) => f.name).join(", "));
    const saved = await saveWhoopImport(files, rows);
    $("import-result").textContent =
      "Imported: " + Object.entries(counts).map(([f, n]) => n + " " + EXPORT_FILES[f].label).join(", ") +
      "\n" + saved.added + " new rows, " + saved.duplicates + " already stored" +
      (unknown.length ? "\nAlso kept (not read yet): " + unknown.join(", ") : "");
    log("Whoop export imported: " + saved.added + " new rows.");
    await showWhoopExportSummary();
    await showMetrics();
  } catch (err) {
    $("import-result").textContent = "Import failed: " + describeError(err);
    log("Import failed: " + describeError(err));
  } finally {
    event.target.value = ""; // allow picking the same file again
  }
}
$("import-file").addEventListener("change", importWhoopExport);

// Export: share sheet if available (save to Files, AirDrop, email), otherwise a download.
$("export").addEventListener("click", async () => {
  const packets = await getAllRawPackets();
  const body = JSON.stringify(
    { exported_at: new Date().toISOString(), app_version: APP_VERSION, user_agent: navigator.userAgent, packets },
    null,
    1
  );
  const name = "whoop-packets-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".json";
  const file = new File([body], name, { type: "application/json" });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      log("Exported " + packets.length + " packets");
      return;
    }
  } catch (err) {
    if (err.name === "AbortError") return; // user closed the share sheet
    log("Share failed, trying download: " + err.message);
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  log("Downloaded " + packets.length + " packets");
});

// Start-up
$("version").textContent = APP_VERSION;
applyTheme(currentTheme());
renderThemePicker($("theme-picker"));
showSavedBattery();
setupTabs();
setTodayDate();
renderLastNight({ night: null });
if (!navigator.bluetooth) {
  $("no-bluetooth").hidden = false;
  $("connect").disabled = true;
  $("scan-all").disabled = true;
}
askToKeepData().then((kept) => log("Storage kept safe: " + (kept ? "yes" : "not guaranteed")));
refreshSavedCount();
// One-time rebuild after the storage upgrade to v3 (records keyed by exact strap time).
// Re-decodes the saved raw packets, which are the source of truth.
(async () => {
  try {
    if (localStorage.getItem("history-rebuilt-v3") !== "yes") {
      $("history").textContent = "Rebuilding history from saved packets...";
      const r = await rebuildHistoryFromRaw();
      localStorage.setItem("history-rebuilt-v3", "yes");
      log("History rebuilt from " + r.packets + " saved packets: " + r.records + " heart-rate records (" + r.added + " stored).");
    }
    // One-time: pick up wrist on/off events already sitting in the saved raw packets.
    if (localStorage.getItem("wrist-backfill-v1") !== "yes") {
      const events = wristEventsFromRaw(await getAllRawPackets());
      for (const ev of events) await saveWristEvent(ev);
      localStorage.setItem("wrist-backfill-v1", "yes");
      log("Found " + events.length + " wrist on/off event(s) in saved packets.");
    }
    await showWrist();
    await showHistorySummary();
    await showWhoopExportSummary();
    await showMetrics();
  } catch (err) {
    log("Could not read history: " + describeError(err));
  }
})();

// ---------------- Vibrating alarm (alarm.js; commands approved by the user 2026-12-17) ----------------
// localStorage "alarm" = { on, time: "06:30" }; "alarm-strap" = unix s the strap was last set to.
function alarmSettings() {
  try { return JSON.parse(localStorage.getItem("alarm")) || { on: false, time: "06:30" }; } catch { return { on: false, time: "06:30" }; }
}
function strapAlarm() {
  const v = localStorage.getItem("alarm-strap");
  return v ? Number(v) : null;
}
function showAlarm(extra = "") {
  const s = alarmSettings();
  const has = strapAlarm();
  const fmt = (sec) => new Date(sec * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  let text;
  if (!s.on) text = has && has > Date.now() / 1000 ? "Off. The strap still has " + fmt(has) + " until it next connects." : "Alarm is off.";
  else if (has && has > Date.now() / 1000 && alarmAction(s, has).action === "none") text = "On: the strap will buzz " + fmt(has) + ".";
  else text = "On for " + s.time + ". It will be sent to the strap next time it connects.";
  const last = localStorage.getItem("alarm-last-event");
  if (last) text += "\nLast from the strap: " + last;
  $("alarm-status").textContent = text + (extra ? "\n" + extra : "");
}

// Sends SET_ALARM or DISABLE_ALARM if the strap doesn't already match the settings.
async function syncAlarm() {
  if (!isConnected()) return showAlarm();
  const step = alarmAction(alarmSettings(), strapAlarm());
  if (step.action === "set") {
    const reply = await runCommand("SET_ALARM", { seconds: step.seconds });
    if (reply.statusName !== "OK") throw new Error("strap said " + reply.statusName + " (body " + bytesToHex(reply.body) + ")");
    localStorage.setItem("alarm-strap", String(step.seconds));
    log("Alarm set on the strap for " + new Date(step.seconds * 1000).toString() + " (reply body " + bytesToHex(reply.body) + ")");
  } else if (step.action === "disable") {
    const reply = await runCommand("DISABLE_ALARM");
    if (reply.statusName !== "OK") throw new Error("strap said " + reply.statusName);
    localStorage.removeItem("alarm-strap");
    log("Alarm turned off on the strap");
  }
  showAlarm();
}

function alarmChanged() {
  localStorage.setItem("alarm", JSON.stringify({ on: $("alarm-on").checked, time: $("alarm-time").value || "06:30" }));
  syncAlarm().catch((err) => {
    log("Alarm update failed: " + describeError(err));
    showAlarm("Couldn't update the strap: " + describeError(err));
  });
}
$("alarm-on").addEventListener("change", alarmChanged);
$("alarm-time").addEventListener("change", alarmChanged);

$("alarm-test").addEventListener("click", async () => {
  try {
    const reply = await runCommand("RUN_ALARM");
    log("Test buzz reply body " + bytesToHex(reply.body));
    showAlarm(reply.statusName === "OK" ? "Test buzz sent. Did the strap vibrate?" : "The strap said " + reply.statusName + ".");
  } catch (err) {
    log("Test buzz failed: " + describeError(err));
    showAlarm("Test buzz failed: " + describeError(err));
  }
});

// GET_ALARM's reply layout isn't documented for this strap, so we only check whether the time we
// set appears in it, and log the raw bytes so we can learn the layout.
$("alarm-read").addEventListener("click", async () => {
  try {
    const reply = await runCommand("GET_ALARM");
    const has = strapAlarm();
    log("GET_ALARM reply " + reply.statusName + ", body " + bytesToHex(reply.body));
    showAlarm(has && bodyHasTime(reply.body, has) ? "✓ The strap confirms the alarm time." : "Strap replied (" + bytesToHex(reply.body) + "). Copy the log for Claude.");
  } catch (err) {
    log("Check alarm failed: " + describeError(err));
    showAlarm("Check failed: " + describeError(err));
  }
});

function noteAlarmEvent(ev) {
  if (!ev) return;
  const text = ev.what + " (" + new Date(ev.atMs).toLocaleString() + ")";
  localStorage.setItem("alarm-last-event", text);
  log("Alarm event " + ev.id + ": " + text);
  // Used up (one-shot): forget it so the next sync sets tomorrow's. Ignore older events from earlier alarms.
  const has = strapAlarm();
  if ((ev.id === 57 || ev.id === 59) && has && ev.atMs / 1000 >= has - 120) localStorage.removeItem("alarm-strap");
  showAlarm();
}

{
  const s = alarmSettings();
  $("alarm-on").checked = s.on;
  $("alarm-time").value = s.time;
  showAlarm();
}

// ---------------- Off wrist (metrics/wrist.js) ----------------
// Saves each WRIST_ON / WRIST_OFF event. Off-wrist time is left out of sleep, HRV, strain and
// workout guessing (storage.js drops those records), so a strap on a table isn't counted as sleep.
async function noteWristEvent(ev) {
  if (!ev) return;
  await saveWristEvent(ev).catch((err) => log("Could not save wrist event: " + describeError(err)));
  log("Strap " + (ev.on ? "on" : "off") + " wrist at " + new Date(ev.atMs).toLocaleString());
  showWrist();
}

async function showWrist() {
  const box = $("wrist-status");
  if (!box) return;
  const now = Date.now() / 1000;
  const events = (await getWristEvents()).filter((e) => e.atMs / 1000 <= now + 60);
  const recs = await getRecordsSince(now - 86400, { keepOffWrist: true });
  const periods = offWristPeriods(events, recs, now).filter((p) => p.end > now - 86400);
  const latest = events.sort((a, b) => a.atMs - b.atMs).pop();
  const t = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const mins = (s) => (s >= 3600 ? Math.floor(s / 3600) + " h " : "") + Math.round((s % 3600) / 60) + " min";
  const lines = [];
  if (latest) lines.push(latest.on ? "On your wrist (since " + new Date(latest.atMs).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) + ")." : "Off your wrist since " + new Date(latest.atMs).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) + ".");
  else lines.push("No on/off-wrist events from the strap yet.");
  if (periods.length) {
    lines.push("Off wrist in the last 24 hours (not counted in sleep, HRV or strain):");
    for (const p of periods) lines.push("  " + t(p.start) + " - " + (p.end >= now - 1 ? "now" : t(p.end)) + "  (" + mins(p.end - p.start) + ")");
  } else lines.push("No off-wrist time in the last 24 hours.");
  box.textContent = lines.join("\n");
}
