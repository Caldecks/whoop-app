// Replies from the strap to our commands (packet type 0x24, on CMD_FROM_STRAP 0003).
//
// inner = [0x24][strap seq][cmd][our seq][status][body...]
// Sources: NOOP PROTOCOL_TRANSPORT "WHOOP 4 frame and response procedure" (command at
// frame 6, origin seq at 7, result at 8, body at 9 = inner 2/3/4/5); OpenStrap control.dart
// parseCommandResponse (same). Confirmed on the user's strap: the reply to our HR-on frame
// (seq 0x08) was aa0c00fc 24 00 0e 08 01 ... (cmd 0x0e, our seq 8, status 1).

export const RESPONSE_PACKET_TYPE = 0x24;

// Status byte meanings (NOOP + OpenStrap agree): 0 failed, 1 ok,
// 2 pending (a final reply follows), 3 command not supported.
export const STATUS_NAMES = { 0: "FAILED", 1: "OK", 2: "PENDING", 3: "NOT_SUPPORTED" };

// parsed = result of parseFrame(). Returns null if it isn't a command response.
export function parseCommandResponse(parsed) {
  if (!parsed.ok || parsed.type !== RESPONSE_PACKET_TYPE || parsed.inner.length < 5) return null;
  const inner = parsed.inner;
  return {
    cmd: inner[2],
    seq: inner[3],
    status: inner[4],
    statusName: STATUS_NAMES[inner[4]] || "UNKNOWN_" + inner[4],
    body: inner.subarray(5),
  };
}

// GET_CLOCK reply body: [unix seconds u32 LE][sub-seconds u32 LE].
// Sources: OpenStrap control.dart (seconds at inner[5..9]); NOOP PR #2976 test frame
// (clock at frame 9..13 = inner 5..9). Confirmed on the user's strap (export 6736fead):
// right after SET_CLOCK it reads within 1-2 s of the phone; after the battery ran flat it read
// about one year after 1970, i.e. the clock restarts from a default when power is lost.
export function parseClockReply(body) {
  if (body.length < 4) return null;
  const seconds = (body[0] | (body[1] << 8) | (body[2] << 16) | (body[3] << 24)) >>> 0;
  return { seconds, date: new Date(seconds * 1000) };
}

// Lets code "await" the strap's reply to a command it just sent.
export class ResponseWaiter {
  constructor() {
    this.waiting = []; // { cmd, seq, resolve, reject, timer }
  }

  // Resolves with the final response (skipping PENDING unless acceptPending), or rejects
  // after timeoutMs.
  // matchSeq false = match on the command only. Needed for HISTORY_ACK (0x17): on the user's
  // strap (2026-12-16) its reply was 24 11 17 00 01 000000, i.e. byte 3 was 00, not our seq 03.
  expect(cmd, seq, timeoutMs = 5000, { acceptPending = false, matchSeq = true } = {}) {
    return new Promise((resolve, reject) => {
      const entry = { cmd, seq, resolve, reject, acceptPending, matchSeq };
      entry.timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        reject(new Error("No reply from strap within " + timeoutMs / 1000 + " s"));
      }, timeoutMs);
      this.waiting.push(entry);
    });
  }

  // Feed every parsed frame from 0003 here. Returns the response if it matched a waiter.
  handleFrame(parsed) {
    const response = parseCommandResponse(parsed);
    if (!response) return null;
    const match = this.waiting.find((w) => w.cmd === response.cmd && (!w.matchSeq || w.seq === response.seq));
    if (response.status === 2 && !(match && match.acceptPending)) return response; // PENDING: wait for final
    if (match) {
      clearTimeout(match.timer);
      this.waiting = this.waiting.filter((w) => w !== match);
      match.resolve(response);
    }
    return response;
  }

  // On disconnect: fail everything still waiting.
  cancelAll(reason) {
    for (const w of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    this.waiting = [];
  }
}
