// Phone storage (IndexedDB, built into the browser).
// Raw packets are kept forever: there is no delete function anywhere in this file.
// Decoded history uses the record's time as its key, so saving the same record twice
// is detected and skipped: re-running a sync never creates duplicates.

import { offWristPeriods, onWristOnly } from "./metrics/wrist.js?v=6527467";

const DB_NAME = "whoop";
// v1: raw_packets. v2: hr_samples, rr_intervals, motion, sync_log.
// v3: decoded stores keyed by the exact strap time [t, subsec]. Records are ~0.96 s apart, so
// two can share a whole second (seen 47 times on the user's strap); keying by second alone
// wrongly dropped the second one as a duplicate. Decoded stores are rebuilt from raw packets.
// v4: whoop_export (rows of the official Whoop export, key [file, row key]) and imported_files
// (the original CSV text of every imported file, kept forever).
// v5: nights (one row per night: sleep, resting HR, HRV, need, recovery). Worked out from the
// decoded records, so it is a cache that can always be recomputed; rows are overwritten freely.
// v6: workouts (Start/Stop or added by hand), key = start time (unix seconds). The user can
// remove a workout they entered by mistake; raw packets are still never deleted.
// v7: wrist_events (strap WRIST_ON / WRIST_OFF events), key = event time in ms. Also kept in raw packets.
const DB_VERSION = 8;

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      // v2 -> v3: drop the decoded stores (raw_packets is never touched) and recreate them.
      if (event.oldVersion === 2) {
        for (const name of ["hr_samples", "rr_intervals", "motion"]) {
          if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
        }
      }
      if (!db.objectStoreNames.contains("raw_packets")) {
        const store = db.createObjectStore("raw_packets", { keyPath: "id", autoIncrement: true });
        store.createIndex("received_at", "received_at");
      }
      // One heart-rate sample per record. Key: exact strap time [unix seconds, 1/32768 s].
      if (!db.objectStoreNames.contains("hr_samples")) db.createObjectStore("hr_samples", { keyPath: ["t", "subsec"] });
      // RR intervals: key = [time, sub-second, index within the record].
      if (!db.objectStoreNames.contains("rr_intervals")) db.createObjectStore("rr_intervals", { keyPath: ["t", "subsec", "i"] });
      // Accelerometer vector per record (record versions that have it).
      if (!db.objectStoreNames.contains("motion")) db.createObjectStore("motion", { keyPath: ["t", "subsec"] });
      // Official Whoop export: every row exactly as Whoop wrote it (all values as text).
      if (!db.objectStoreNames.contains("whoop_export")) db.createObjectStore("whoop_export", { keyPath: ["file", "key"] });
      // The original files, so the export can always be re-read later.
      if (!db.objectStoreNames.contains("imported_files")) db.createObjectStore("imported_files", { keyPath: "id", autoIncrement: true });
      // Results per night, key = the date you woke up (YYYY-MM-DD, phone's local time).
      if (!db.objectStoreNames.contains("nights")) db.createObjectStore("nights", { keyPath: "date" });
      // Workouts, key = start time (unix seconds).
      if (!db.objectStoreNames.contains("workouts")) db.createObjectStore("workouts", { keyPath: "start" });
      // Wrist on/off events from the strap: { atMs, on }.
      if (!db.objectStoreNames.contains("wrist_events")) db.createObjectStore("wrist_events", { keyPath: "atMs" });
      // v8: the user's own sleep times (Phase 9b), key = the date you woke up. Undoing an edit
      // keeps the row with undone: true, so the laptop backup gets the change too.
      if (!db.objectStoreNames.contains("sleep_edits")) db.createObjectStore("sleep_edits", { keyPath: "date" });
      // One row per sync attempt.
      if (!db.objectStoreNames.contains("sync_log")) db.createObjectStore("sync_log", { keyPath: "id", autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// Ask the browser not to clear our data when the phone is low on space.
export async function askToKeepData() {
  if (navigator.storage && navigator.storage.persist) return navigator.storage.persist();
  return false;
}

// record: { received_at (ms), source (characteristic UUID or "gatt-survey"), hex }
// Raw packets arrive ~40 a second during a sync. Saving each in its own transaction made them
// queue up, so packets that arrive together are written in ONE transaction instead. Each caller's
// promise still resolves only once its packet is safely stored, and the order is kept (one group
// at a time), so "save before ACK" is unchanged.
let rawQueue = [];
let rawChain = Promise.resolve();
let rawFlushPlanned = false;

function flushRawPackets() {
  rawFlushPlanned = false;
  const group = rawQueue;
  rawQueue = [];
  rawChain = rawChain.then(async () => {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction("raw_packets", "readwrite");
      const store = tx.objectStore("raw_packets");
      for (const item of group) store.add(item.record);
      tx.oncomplete = () => { group.forEach((item) => item.resolve()); resolve(); };
      const fail = () => { const err = tx.error || new Error("save aborted"); group.forEach((item) => item.reject(err)); resolve(); };
      tx.onerror = fail;
      tx.onabort = fail;
    });
  });
}

export function saveRawPacket(record) {
  return new Promise((resolve, reject) => {
    rawQueue.push({ record, resolve, reject });
    if (!rawFlushPlanned) {
      rawFlushPlanned = true;
      setTimeout(flushRawPackets, 0); // collect everything that arrives in the same moment
    }
  });
}

// Add a row; if the key already exists, count it as a duplicate instead of failing.
function addOrSkip(store, row, counts) {
  const req = store.add(row);
  req.onsuccess = () => counts.added++;
  req.onerror = (event) => {
    if (req.error && req.error.name === "ConstraintError") {
      counts.duplicates++;
      event.preventDefault(); // keep the transaction going
      event.stopPropagation();
    }
  };
}

// Save one batch of decoded records in ONE transaction. Resolves only after the browser
// says the transaction is complete, so the caller can safely ACK the strap afterwards.
// Returns { added, duplicates } for heart-rate samples.
export async function saveHistoryBatch(records) {
  const db = await openDb();
  const hrCounts = { added: 0, duplicates: 0 };
  const other = { added: 0, duplicates: 0 };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["hr_samples", "rr_intervals", "motion"], "readwrite");
    const hr = tx.objectStore("hr_samples");
    const rr = tx.objectStore("rr_intervals");
    const motion = tx.objectStore("motion");
    for (const r of records) {
      if (!r.decoded) continue;
      addOrSkip(hr, { t: r.t, bpm: r.bpm, version: r.version, counter: r.counter, subsec: r.subsec }, hrCounts);
      r.rr.forEach((ms, i) => addOrSkip(rr, { t: r.t, subsec: r.subsec, i, ms }, other));
      if (r.accel) addOrSkip(motion, { t: r.t, subsec: r.subsec, x: r.accel[0], y: r.accel[1], z: r.accel[2] }, other);
    }
    tx.oncomplete = () => resolve(hrCounts);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("save aborted"));
  });
}

// Save an imported Whoop export in ONE transaction: the original files, then every row.
// Rows already stored (same file + key) are skipped, so importing again is safe.
export async function saveWhoopImport(files, rows) {
  const db = await openDb();
  const counts = { added: 0, duplicates: 0 };
  // Keep each original file once: skip a file identical to one already stored.
  const stored = await new Promise((resolve, reject) => {
    const req = db.transaction("imported_files").objectStore("imported_files").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const isStored = (f) => stored.some((s) => s.name === f.name && s.text === f.text);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["imported_files", "whoop_export"], "readwrite");
    const importedAt = Date.now();
    for (const f of files.filter((f) => !isStored(f))) tx.objectStore("imported_files").add({ name: f.name, imported_at: importedAt, text: f.text });
    const store = tx.objectStore("whoop_export");
    for (const row of rows) addOrSkip(store, row, counts);
    tx.oncomplete = () => resolve(counts);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("import aborted"));
  });
}

// Count of stored Whoop export rows per file, and the date span of the daily cycles.
export async function whoopExportSummary() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("whoop_export").objectStore("whoop_export").getAll();
    req.onsuccess = () => {
      const counts = {};
      let first = null;
      let last = null;
      for (const row of req.result) {
        counts[row.file] = (counts[row.file] || 0) + 1;
        if (row.file === "physiological_cycles.csv") {
          if (first === null || row.key < first) first = row.key;
          if (last === null || row.key > last) last = row.key;
        }
      }
      resolve({ counts, first, last });
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveWristEvent(ev) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("wrist_events", "readwrite");
    tx.objectStore("wrist_events").put({ atMs: ev.atMs, on: ev.on });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getWristEvents() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("wrist_events").objectStore("wrist_events").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Off-wrist time is left out of every record list the metrics use (wrist.js).
async function dropOffWrist(records) {
  return onWristOnly(records, offWristPeriods(await getWristEvents(), records));
}

// Decoded records from unix second `since` onwards, rebuilt as { t, subsec, bpm, rr: [ms] }.
// keepOffWrist: true returns every record (used to show off-wrist times).
export async function getRecordsSince(since, { keepOffWrist = false } = {}) {
  const db = await openDb();
  const range = IDBKeyRange.lowerBound([since, 0]);
  const read = (name) =>
    new Promise((resolve, reject) => {
      const req = db.transaction(name).objectStore(name).getAll(range);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const [hr, rr] = await Promise.all([read("hr_samples"), read("rr_intervals")]);
  const byKey = new Map(hr.map((h) => [h.t + ":" + h.subsec, { t: h.t, subsec: h.subsec, bpm: h.bpm, rr: [] }]));
  for (const r of rr.sort((a, b) => a.i - b.i)) {
    const rec = byKey.get(r.t + ":" + r.subsec);
    if (rec) rec.rr.push(r.ms);
  }
  return keepOffWrist ? [...byKey.values()] : dropOffWrist([...byKey.values()]);
}

// Records between two times (unix seconds), with motion, for sleep detection.
export async function getRecordsBetween(start, end) {
  const db = await openDb();
  const range = IDBKeyRange.bound([start, 0], [end, Infinity]);
  const read = (name) =>
    new Promise((resolve, reject) => {
      const req = db.transaction(name).objectStore(name).getAll(range);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const [hr, rr, motion] = await Promise.all([read("hr_samples"), read("rr_intervals"), read("motion")]);
  const byKey = new Map(hr.map((h) => [h.t + ":" + h.subsec, { t: h.t, subsec: h.subsec, bpm: h.bpm, rr: [], accel: null }]));
  for (const r of rr.sort((a, b) => a.i - b.i)) {
    const rec = byKey.get(r.t + ":" + r.subsec);
    if (rec) rec.rr.push(r.ms);
  }
  for (const m of motion) {
    const rec = byKey.get(m.t + ":" + m.subsec);
    if (rec) rec.accel = [m.x, m.y, m.z];
  }
  return dropOffWrist([...byKey.values()]);
}

// Saved night results (see metrics/today.js), oldest first.
export async function getNights() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("nights").objectStore("nights").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveNight(row) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("nights", "readwrite");
    tx.objectStore("nights").put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// All stored rows of the official Whoop export.
export async function getWhoopExportRows() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("whoop_export").objectStore("whoop_export").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function logSync(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("sync_log", "readwrite");
    tx.objectStore("sync_log").add(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function countStore(name) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const req = db.transaction(name).objectStore(name).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      })
  );
}

export const countRawPackets = () => countStore("raw_packets");

// First and last key of a store (null when empty).
function firstAndLastKey(name) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const store = db.transaction(name).objectStore(name);
        const result = { first: null, last: null };
        const a = store.openCursor(null, "next");
        a.onsuccess = () => {
          result.first = a.result ? a.result.key : null;
          const b = store.openCursor(null, "prev");
          b.onsuccess = () => {
            result.last = b.result ? b.result.key : null;
            resolve(result);
          };
          b.onerror = () => reject(b.error);
        };
        a.onerror = () => reject(a.error);
      })
  );
}

// Summary for the page: how much history is stored and what time span it covers.
export async function historySummary() {
  const [hr, rr, motion, span] = await Promise.all([
    countStore("hr_samples"),
    countStore("rr_intervals"),
    countStore("motion"),
    firstAndLastKey("hr_samples"),
  ]);
  // Keys are [seconds, sub-seconds]; report the seconds.
  return { hr, rr, motion, first: span.first ? span.first[0] : null, last: span.last ? span.last[0] : null };
}

export async function getAllRawPackets() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("raw_packets").objectStore("raw_packets").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---- For the laptop backup (backup.js) ----

// Raw packets with id > afterId, oldest first, at most `limit`.
export async function rawPacketsAfter(afterId, limit) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("raw_packets").objectStore("raw_packets").getAll(IDBKeyRange.lowerBound(afterId, true), limit);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function lastRawPacketId() {
  const { last } = await firstAndLastKey("raw_packets");
  return last || 0;
}

export async function getAllFrom(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName).objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---- Workouts ----
function workoutsTx(mode, work) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction("workouts", mode);
        const result = work(tx.objectStore("workouts"));
        tx.oncomplete = () => resolve(result.result !== undefined ? result.result : undefined);
        tx.onerror = () => reject(tx.error);
      })
  );
}
export const saveWorkout = (w) => workoutsTx("readwrite", (store) => store.put(w));
export const deleteWorkout = (start) => workoutsTx("readwrite", (store) => store.delete(start));
export const getWorkouts = () => workoutsTx("readonly", (store) => store.getAll());
// Edit a workout. The key is the start time, so a new start means remove + add; both happen in
// one transaction, so the workout can't be lost halfway.
export const replaceWorkout = (oldStart, w) =>
  workoutsTx("readwrite", (store) => {
    if (oldStart != null && oldStart !== w.start) store.delete(oldStart);
    return store.put(w);
  });

// ---- Sleep edits (Phase 9b) ----
// { date, start, end, saved_at, auto: { start, end } | null, undone }
export async function saveSleepEdit(row) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("sleep_edits", "readwrite");
    tx.objectStore("sleep_edits").put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
export const getSleepEdits = () => getAllFrom("sleep_edits");
