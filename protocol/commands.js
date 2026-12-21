// Commands we are allowed to send to the strap.
// RULE: only commands listed in ALLOWED_COMMANDS can be built or sent. Adding one needs
// a cited source AND the user's OK (CLAUDE.md). Blocked command codes are refused even
// if someone adds them to the list by mistake.
//
// Command frames are type 0x23: inner = [0x23][seq][cmd][body...] (see frames.js).

import { buildFrame, parseFrame } from "./frames.js?v=5459268";

export const COMMAND_PACKET_TYPE = 0x23;

// Must never be sent. Sources: [WU] erase (0x19 fefefe...) and reboot (0x1d) captures;
// OpenStrap protocol commands.dart dangerousCmds (forceTrim 0x19, setReadPointer 0x21).
export const BLOCKED_COMMANDS = {
  0x19: "forceTrim / erase data",
  0x21: "setReadPointer (can lose data)",
  0x1d: "reboot",
};

function u32le(n) {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}
function u16le(n) {
  return [n & 0xff, (n >>> 8) & 0xff];
}

// Clock body, the official WHOOP app's 9-byte form:
//   [unix seconds u32 LE][sub-seconds u16 LE, 1/32768 s][00 00][00]
// Sources:
//  - Official app capture (harvard 41.16.3.0) quoted in NOOP issue #2869:
//    aa10005723010a2c95f16a3904000000bd1b4689. Passes our CRC checks. 0x0439 = 1081 = 33 ms.
//  - OpenStrap commands.dart cmdSetClock: same first 8 bytes and sub-second formula
//    ((ms % 1000) * 32768 / 1000). It warns that body length is firmware-specific (8 vs 9),
//    and that a wrong length is ACKed but NOT latched, so always read the clock back.
//  - NOOP PR #2976: on 41.17.4.0 "only the 9-byte legacy SET_CLOCK latches".
export function setClockBody(ms) {
  const seconds = Math.floor(ms / 1000);
  const subseconds = Math.floor(((ms % 1000) * 32768) / 1000);
  return [...u32le(seconds), ...u16le(subseconds), 0x00, 0x00, 0x00];
}

// name -> { cmd, body(args), source, sendsChanges }
export const ALLOWED_COMMANDS = {
  // [WU] "Heart rate" section captures aa0800a823080e01... / 070e00...
  HR_BROADCAST: {
    cmd: 0x0e,
    body: ({ on }) => [on ? 0x01 : 0x00],
    source: "[WU] captures; works on the user's strap (confirmed write)",
    sendsChanges: false,
  },
  // Read-only. Body 00. OpenStrap cmdGetHello; NOOP PROTOCOL_COMMANDS row 35. The official
  // app sends it and waits for the reply before SET_CLOCK (NOOP #2869).
  GET_HELLO: {
    cmd: 0x23,
    body: () => [0x00],
    source: "OpenStrap commands.dart cmdGetHello; NOOP PROTOCOL_COMMANDS 35",
    sendsChanges: false,
  },
  // Read-only. "empty or 00" (NOOP PROTOCOL_COMMANDS row 11). Our frame builder pads the
  // inner part to 4 bytes with a zero, so both forms are the same bytes on the wire.
  GET_CLOCK: {
    cmd: 0x0b,
    body: () => [],
    source: "OpenStrap cmdGetClock; NOOP PROTOCOL_COMMANDS 11",
    sendsChanges: false,
  },
  // Writes the strap's clock. Nothing else.
  SET_CLOCK: {
    cmd: 0x0a,
    body: ({ ms }) => setClockBody(ms),
    source: "Official app capture via NOOP #2869; OpenStrap cmdSetClock",
    sendsChanges: true,
  },
  // Starts the history download. Body 00. Exact frame captured in [WU]
  // (aa0800a8230e16001147c585, "seems to retrieve data"); OpenStrap cmdSendHistorical;
  // NOOP: observed working on 41.17.6.0. Read-only: it only asks the strap to send.
  SEND_HISTORICAL_DATA: {
    cmd: 0x16,
    body: () => [0x00],
    source: "[WU] capture; OpenStrap cmdSendHistorical; NOOP PROTOCOL_COMMANDS 22",
    sendsChanges: false,
  },
  // Acknowledges ONE saved batch: body 01 + the exact 8-byte token from that batch's
  // HISTORY_END. Sources: OpenStrap buildHistoryResultOk ([0x23][seq][0x17][0x01][token]);
  // NOOP PROTOCOL_COMMANDS 23 ("01 || acknowledgement_block[8]", "never reconstruct").
  // Lets the strap move on to the next batch. Only sync.js sends it, after the save.
  HISTORY_ACK: {
    cmd: 0x17,
    body: ({ token }) => {
      if (!Array.isArray(token) || token.length !== 8) throw new Error("HISTORY_ACK needs the 8-byte token");
      return [0x01, ...token];
    },
    source: "OpenStrap buildHistoryResultOk; NOOP PROTOCOL_COMMANDS 23",
    sendsChanges: true,
  },
  // ---- Vibrating alarm. All four approved by the user 2026-12-17. See PROTOCOL_NOTES.md. ----
  // Sets the strap's own alarm. 9-byte "rev-1" body: [01][unix s u32 LE][sub-s u16 LE][haptic mode u16 LE],
  // haptic mode 0 = stock wake buzz. Sources: [WU] official-app captures ("7:00":
  // aa100057236d4201d036656600000000f62deb81, rebuilt byte for byte in tests/commands.test.js);
  // OpenStrap constants.dart SET_ALARM_TIME 0x42 ("verified to fire on fw 41.17.4"; the 20-byte
  // rich form is stored but never fires there, so we don't use it). One-shot: the strap disables it
  // after it goes off (OpenStrap event 59).
  SET_ALARM: {
    cmd: 0x42,
    body: ({ seconds }) => {
      if (!Number.isInteger(seconds) || seconds < 1_700_000_000) throw new Error("SET_ALARM needs a unix time in seconds");
      return [0x01, ...u32le(seconds), 0x00, 0x00, 0x00, 0x00];
    },
    source: "[WU] captures; OpenStrap SET_ALARM_TIME 0x42 rev-1",
    sendsChanges: true,
  },
  // Read-only: asks which alarm the strap has saved. Body 01 (gen4). OpenStrap GET_ALARM_TIME 0x43.
  GET_ALARM: {
    cmd: 0x43,
    body: () => [0x01],
    source: "OpenStrap GET_ALARM_TIME 0x43",
    sendsChanges: false,
  },
  // Buzzes the alarm right now (test). Body 01 (gen4 rev-1). OpenStrap RUN_ALARM 0x44.
  RUN_ALARM: {
    cmd: 0x44,
    body: () => [0x01],
    source: "OpenStrap RUN_ALARM 0x44",
    sendsChanges: false,
  },
  // Turns off all alarms. Body 01. [WU] "Alarm off" capture aa0800a823914501dd861b95;
  // OpenStrap DISABLE_ALARM 0x45 rev-1.
  DISABLE_ALARM: {
    cmd: 0x45,
    body: () => [0x01],
    source: "[WU] capture; OpenStrap DISABLE_ALARM 0x45",
    sendsChanges: true,
  },
};

const ALLOWED_CODES = new Set(Object.values(ALLOWED_COMMANDS).map((c) => c.cmd));

// Build the frame for an allowed command. Throws for anything else.
export function makeCommand(name, seq, args = {}) {
  const entry = ALLOWED_COMMANDS[name];
  if (!entry) throw new Error("Refused: " + name + " is not on the allowlist");
  if (BLOCKED_COMMANDS[entry.cmd]) throw new Error("Refused: blocked command " + name);
  return buildFrame({ type: COMMAND_PACKET_TYPE, seq, cmd: entry.cmd, body: entry.body(args) });
}

// Final gate before any bytes go to the strap. Throws unless the frame is a valid
// command frame for an allowed, non-blocked command.
export function checkFrameIsAllowed(bytes) {
  const r = parseFrame(bytes);
  if (!r.ok) throw new Error("Refused: not a valid frame (" + r.problems.join(", ") + ")");
  if (r.type !== COMMAND_PACKET_TYPE) throw new Error("Refused: not a command frame");
  const cmd = r.inner[2];
  if (BLOCKED_COMMANDS[cmd]) throw new Error("Refused: blocked command 0x" + cmd.toString(16) + " (" + BLOCKED_COMMANDS[cmd] + ")");
  if (!ALLOWED_CODES.has(cmd)) throw new Error("Refused: command 0x" + cmd.toString(16) + " is not on the allowlist");
  return true;
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
