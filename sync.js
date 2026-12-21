// History download ("sync").
//
// Flow (sources: OpenStrap protocol README + control.dart, NOOP PROTOCOL_WHOOP4.md, [WU]):
//   1. Send SEND_HISTORICAL_DATA (0x16). The strap streams HISTORICAL_DATA records (0x2F).
//   2. A METADATA HISTORY_END (0x31, sub 2) closes each batch and carries an 8-byte token.
//   3. We SAVE the batch, and only after the save completes, send HISTORY_ACK (0x17, 01 + token).
//   4. Repeat until METADATA HISTORY_COMPLETE (0x31, sub 3). Don't ACK that one.
//
// Safety rules (CLAUDE.md): never ACK a batch unless it is saved, complete and clean.
// If anything looks wrong we STOP WITHOUT ACK: the strap keeps the data, so nothing is lost
// and the next sync gets it again. Raw packets are always saved by app.js before decoding.

import { parseMetadata, decodeRecord, META, METADATA_TYPE, HISTORY_RECORD_TYPE } from "./protocol/history.js?v=5459268";

// History comes on DATA_FROM_STRAP. Confirmed on the user's strap 2026-12-16: METADATA and the
// replayed batch frames all arrived on 61080005, while live events arrive on 61080004.
export const HISTORY_CHANNEL = "61080005-8d6d-82b8-614a-1c8cb0f8dcc6";

// The strap stores one reading about every 0.961 s (median spacing measured on the user's
// strap, PROTOCOL_NOTES.md "Full sync check"). Used only to ESTIMATE how many are left.
export const RECORD_SPACING_S = 0.961;

// Progress estimate during a sync. The strap never says how much is left in total, but each
// reading carries its time, so: readings so far + (time still to cover / spacing).
// Off-wrist or flat-battery gaps hold no readings, so the real total can be lower: "about".
// Returns null until the first reading arrives.
export function syncProgress({ records, firstT, lastT }, nowSec) {
  if (!records || firstT === null || lastT === null) return null;
  const left = Math.max(0, Math.round((nowSec - lastT) / RECORD_SPACING_S));
  const total = records + left;
  return { done: records, total, percent: total ? Math.min(100, Math.floor((100 * records) / total)) : 100, upTo: lastT };
}

// How long a sync took and how fast it went, so syncs can be compared (user asked 2026-12-21).
// Speed is readings per second, which is fair between a short and a long sync. The first
// measured baseline was ~28 readings/s (17 syncs, 2026-12-18, PROGRESS.md "Faster sync").
// Returns null if nothing was downloaded.
export function syncSpeed({ records, started_at, finished_at }) {
  const seconds = (finished_at - started_at) / 1000;
  if (!records || !(seconds > 0)) return null;
  const perSecond = records / seconds;
  return { seconds, perSecond, text: "Took " + formatDuration(seconds) + " · " + Math.round(perSecond) + " readings a second" };
}

// 45 -> "45 s", 720 -> "12 min", 3900 -> "1 h 5 min"
export function formatDuration(seconds) {
  const s = Math.round(seconds);
  if (s < 60) return s + " s";
  const minutes = Math.round(s / 60);
  if (minutes < 60) return minutes + " min";
  return Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}

const STALL_MS = 15000; // no history frames for this long = stalled
const MAX_ATTEMPTS = 2; // [WU]: "the first sync request often fails"; retry once if nothing came

export class HistorySync {
  // runCommand(name, args, options) -> reply; saveBatch(records) -> {added, duplicates}
  constructor({ runCommand, saveBatch, log, onProgress = () => {}, stallMs = STALL_MS }) {
    this.stallMs = stallMs;
    this.onProgress = onProgress; // (result so far) after each saved batch
    this.runCommand = runCommand;
    this.saveBatch = saveBatch;
    this.log = log;
    this.active = false;
  }

  // Called by app.js for every checked frame from the Whoop channels while syncing.
  // A batch is EVERY frame on the history channel between markers, not just 0x2F records.
  // Confirmed on the user's strap 2026-12-16: a HISTORY_END said 57, and exactly 57 frames
  // came before it (4 EVENT + 53 CONSOLE_LOGS, replayed from the strap's memory).
  // Non-record frames need no decoding: app.js has already saved them as raw packets.
  handleFrame(parsed, channel) {
    if (!this.active || this.stopped) return;
    if (channel !== HISTORY_CHANNEL) return;
    this.resetStallTimer();
    this.framesThisAttempt++;

    if (parsed.type !== METADATA_TYPE) {
      this.framesInBatch++;
      if (parsed.type === HISTORY_RECORD_TYPE) {
        const record = decodeRecord(parsed);
        if (record) this.batch.push(record);
      }
      return;
    }
    const meta = parseMetadata(parsed);
    if (!meta) return;
    if (meta.subType === META.START) return; // nothing to do
    if (meta.subType === META.END) {
      // The strap repeats the same HISTORY_END every ~5 s until it gets an ACK (seen on the
      // user's strap). A repeat carries the same token: ignore it, it is not a new batch.
      const tokenHex = meta.token ? Array.from(meta.token).join(",") : null;
      if (tokenHex && tokenHex === this.lastEndToken) return;
      this.lastEndToken = tokenHex;
      const records = this.batch;
      const frameCount = this.framesInBatch;
      const problems = this.problems;
      this.batch = [];
      this.framesInBatch = 0;
      this.problems = 0;
      // Handle batches one after another, in order.
      this.queue = this.queue
        .then(() => this.finishBatch(records, frameCount, problems, meta))
        .catch((err) => this.stop("error: " + err.message));
      return;
    }
    if (meta.subType === META.COMPLETE) {
      this.queue = this.queue.then(() => this.done("complete"));
    }
  }

  // Called by app.js when a Whoop channel had a damaged frame or stray bytes.
  noteProblem(text) {
    if (!this.active) return;
    this.problems++;
    this.log("Sync: problem in data stream: " + text);
  }

  async finishBatch(records, frameCount, problems, meta) {
    if (!this.active || this.stopped) return; // after a stop, never ACK anything else
    const versions = {};
    for (const r of records) versions[r.version] = (versions[r.version] || 0) + 1;
    const undecoded = records.filter((r) => !r.decoded && !r.known);

    // Each check below means "don't ACK; keep the data on the strap".
    if (!meta.token) return this.stop("batch end had no token");
    if (problems > 0) return this.stop(problems + " damaged frame(s) in this batch");
    if (undecoded.length > 0) {
      return this.stop("record version(s) we don't decode yet: " + JSON.stringify(versions) + " (raw packets are saved)");
    }
    if (meta.expectedCount !== frameCount) {
      return this.stop("strap said " + meta.expectedCount + " packets, we got " + frameCount);
    }

    const t0 = Date.now();
    const saved = await this.saveBatch(records); // resolves only when safely stored
    const saveMs = Date.now() - t0;
    this.result.batches++;
    this.result.packets += frameCount;
    this.result.records += records.filter((r) => r.decoded).length;
    this.result.added += saved.added;
    this.result.duplicates += saved.duplicates;
    for (const [v, n] of Object.entries(versions)) this.result.versions[v] = (this.result.versions[v] || 0) + n;
    for (const r of records) {
      if (!r.decoded) continue;
      if (this.result.firstT === null || r.t < this.result.firstT) this.result.firstT = r.t;
      if (this.result.lastT === null || r.t > this.result.lastT) this.result.lastT = r.t;
    }
    this.onProgress(this.result);
    this.log("Sync: batch of " + frameCount + " packets saved (" + records.filter((r) => r.decoded).length + " heart-rate records, " + saved.duplicates + " already had). Acknowledging...");

    // The strap's reply to HISTORY_ACK does not carry our sequence number, so match it on the
    // command alone. The accepted ACK on the user's strap was answered 24 11 17 00 01 000000
    // (byte 4 = 01), and the strap then moved on to the next batch. Anything else: stop.
    const reply = await this.runCommand("HISTORY_ACK", { token: Array.from(meta.token) }, { matchSeq: false });
    if (reply.status !== 1) return this.stop("strap answered the ACK with " + reply.statusName);
    // Timing, to see where sync time goes on the phone (user asked for a faster sync, 2026-12-18).
    const ackMs = Date.now() - t0 - saveMs;
    this.result.saveMs = (this.result.saveMs || 0) + saveMs;
    this.result.ackMs = (this.result.ackMs || 0) + ackMs;
    this.log("Sync: batch saved in " + saveMs + " ms, strap answered the ACK in " + ackMs + " ms");
  }

  resetStallTimer() {
    clearTimeout(this.stallTimer);
    this.stallTimer = setTimeout(() => this.onStall(), this.stallMs);
  }

  onStall() {
    if (!this.active) return;
    this.queue = this.queue.then(() => this.done("stalled"));
  }

  stop(reason) {
    this.log("Sync stopped WITHOUT acknowledging: " + reason + ". The strap keeps this data.");
    return this.done("stopped: " + reason);
  }

  done(how) {
    this.stopped = true;
    if (!this.finish) return;
    clearTimeout(this.stallTimer);
    const finish = this.finish;
    this.finish = null;
    finish(how);
  }

  // Runs one sync. Resolves with a summary; never ACKs anything unsafe.
  async run() {
    if (this.active) throw new Error("a sync is already running");
    this.active = true;
    this.result = { batches: 0, packets: 0, records: 0, added: 0, duplicates: 0, versions: {}, firstT: null, lastT: null, result: "" };
    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        this.batch = [];
        this.framesInBatch = 0;
        this.lastEndToken = null;
        this.problems = 0;
        this.framesThisAttempt = 0;
        this.stopped = false;
        this.queue = Promise.resolve();
        const finished = new Promise((resolve) => (this.finish = resolve));
        this.log("Sync attempt " + attempt + ": asking the strap for its history...");
        this.resetStallTimer();
        // The strap may answer PENDING and then just start streaming (NOOP #2869 log:
        // "SEND_HISTORICAL_DATA(22) -> PENDING(2)"), so a PENDING reply is fine here.
        const reply = await this.runCommand("SEND_HISTORICAL_DATA", {}, { acceptPending: true });
        if (reply.status === 0 || reply.status === 3) {
          this.done("strap refused the request (" + reply.statusName + ")");
        }
        const how = await finished;
        await this.queue.catch(() => {});
        this.result.result = how;
        // Retry once only if nothing at all arrived.
        if (how === "stalled" && this.framesThisAttempt === 0 && attempt < MAX_ATTEMPTS) {
          this.log("Sync: nothing arrived, trying once more (a known first-try quirk)");
          continue;
        }
        break;
      }
    } catch (err) {
      this.result.result = "error: " + err.message;
    } finally {
      clearTimeout(this.stallTimer);
      this.active = false;
      this.finish = null;
    }
    return this.result;
  }
}
