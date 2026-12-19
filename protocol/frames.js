// Build, check and reassemble WHOOP 4.0 frames. See PROTOCOL_NOTES.md "Frame format".
//
//   [0xAA] [len lo] [len hi] [crc8] | [type] [seq] [cmd/data ...] | [crc32 x4, little-endian]
//    0       1        2        3       4 ...   "inner" bytes          last 4 bytes
//
//   len   = total frame length - 4          (tested on 21 known frames + user's strap)
//   crc8  = crc8(len lo, len hi)             (tested)
//   crc32 = crc32(inner)                     (tested)
//   inner is padded with zero bytes to a multiple of 4 (OpenStrap framing.dart; every
//   known frame fits this).

import { crc8, crc32 } from "./crc.js?v=6527467";

export const START_BYTE = 0xaa;
const HEADER_SIZE = 4;
const CRC_SIZE = 4;
const MAX_FRAME_SIZE = 2048; // sanity limit; the largest frame we know of is 96 bytes

// Packet types (byte 4). Source: OpenStrap protocol constants.dart, matched against
// [WU] captures and the user's strap (events = 0x30).
export const PACKET_TYPES = {
  0x23: "COMMAND",
  0x24: "COMMAND_RESPONSE",
  0x28: "REALTIME_DATA",
  0x2b: "REALTIME_RAW_DATA",
  0x2f: "HISTORICAL_DATA",
  0x30: "EVENT",
  0x31: "METADATA",
  0x32: "CONSOLE_LOGS",
  0x33: "REALTIME_IMU",
  0x34: "HISTORICAL_IMU",
};

// Build a full frame. body is an array of bytes after the cmd byte.
export function buildFrame({ type, seq, cmd, body = [] }) {
  const inner = [type, seq & 0xff, cmd, ...body];
  while (inner.length % 4 !== 0) inner.push(0); // pad to a multiple of 4
  const size = inner.length + CRC_SIZE;
  const frame = new Uint8Array(HEADER_SIZE + size);
  frame[0] = START_BYTE;
  frame[1] = size & 0xff;
  frame[2] = (size >> 8) & 0xff;
  frame[3] = crc8([frame[1], frame[2]]);
  frame.set(inner, HEADER_SIZE);
  const check = crc32(inner);
  const end = frame.length - CRC_SIZE;
  frame[end] = check & 0xff;
  frame[end + 1] = (check >>> 8) & 0xff;
  frame[end + 2] = (check >>> 16) & 0xff;
  frame[end + 3] = (check >>> 24) & 0xff;
  return frame;
}

function readU32LE(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

// Check one complete frame. Never throws: returns ok=false with a list of problems.
export function parseFrame(bytes) {
  const problems = [];
  const result = { ok: false, problems, length: bytes.length };
  if (bytes.length < HEADER_SIZE + CRC_SIZE + 1) {
    problems.push("too short (" + bytes.length + " bytes)");
    return result;
  }
  if (bytes[0] !== START_BYTE) problems.push("does not start with 0xAA");

  const lengthField = bytes[1] | (bytes[2] << 8);
  if (lengthField !== bytes.length - HEADER_SIZE) {
    problems.push("length field " + lengthField + " but frame has " + (bytes.length - HEADER_SIZE));
  }
  if (crc8([bytes[1], bytes[2]]) !== bytes[3]) problems.push("header CRC-8 wrong");

  const inner = bytes.subarray(HEADER_SIZE, bytes.length - CRC_SIZE);
  const crcOk = crc32(inner) === readU32LE(bytes, bytes.length - CRC_SIZE);
  if (!crcOk) problems.push("CRC-32 wrong");

  result.inner = inner;
  result.type = inner[0];
  result.typeName = PACKET_TYPES[inner[0]] || "UNKNOWN_0x" + inner[0].toString(16);
  result.seq = inner[1];
  result.ok = problems.length === 0;
  return result;
}

// Joins Bluetooth notifications into whole frames. A frame can be split across
// notifications, and one notification can hold several frames. If bytes are lost,
// it skips forward to the next 0xAA whose header CRC-8 checks out (resync).
export class Reassembler {
  constructor() {
    this.buffer = new Uint8Array(0);
  }

  // Add one notification. Returns { frames: [Uint8Array], skipped: [Uint8Array] }.
  // "skipped" holds bytes that weren't part of any frame (kept so nothing is hidden).
  push(chunk) {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    let data = joined;
    const frames = [];
    const skipped = [];

    while (data.length > 0) {
      const start = data.indexOf(START_BYTE);
      if (start === -1) {
        skipped.push(data);
        data = new Uint8Array(0);
        break;
      }
      if (start > 0) {
        skipped.push(data.subarray(0, start));
        data = data.subarray(start);
      }
      if (data.length < HEADER_SIZE) break; // wait for more bytes

      const size = data[1] | (data[2] << 8);
      const headerOk = crc8([data[1], data[2]]) === data[3];
      if (!headerOk || size < CRC_SIZE + 1 || size + HEADER_SIZE > MAX_FRAME_SIZE) {
        skipped.push(data.subarray(0, 1)); // not a real start byte: step past it
        data = data.subarray(1);
        continue;
      }
      const total = size + HEADER_SIZE;
      if (data.length < total) break; // frame not complete yet
      frames.push(data.slice(0, total));
      data = data.subarray(total);
    }

    this.buffer = data.slice();
    return { frames, skipped };
  }

  // Bytes waiting for the rest of a frame.
  get pending() {
    return this.buffer.length;
  }
}
