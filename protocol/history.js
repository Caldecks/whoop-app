// Decode history packets: METADATA (type 0x31, batch markers) and
// HISTORICAL_DATA records (type 0x2F). All offsets are into "inner" (frame offset - 4).
// Input is always the result of parseFrame() from frames.js.

export const METADATA_TYPE = 0x31;
export const HISTORY_RECORD_TYPE = 0x2f;

// Metadata sub-type at inner[2]. Sources: OpenStrap protocol README ("1 historyStart,
// 2 historyEnd (ACK with 0x17), 3 historyComplete (stop, do not ACK)"); [WU] sync trailer
// aa1c00ab31 18 02 ... has 02 here and is the frame the host answers with 0x17.
export const META = { START: 1, END: 2, COMPLETE: 3 };

function u32(b, at) {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}
function u16(b, at) {
  return b[at] | (b[at + 1] << 8);
}
function i16(b, at) {
  const v = u16(b, at);
  return v & 0x8000 ? v - 0x10000 : v;
}
function f32(b, at) {
  return new DataView(b.buffer, b.byteOffset + at, 4).getFloat32(0, true);
}

// HISTORY_END layout. Sources agree:
//  - OpenStrap control.dart parseMetadata: inner[3..7] strap unix time, [7..9] sub-seconds,
//    [9..13] expected packet count, token = inner[13..21] (trim page u32 + wrap count u32).
//  - NOOP PROTOCOL_WHOOP4.md "HISTORY_END payload layout": 8-byte ack block at frame 17..25
//    (= inner 13..21). "Retain verbatim. Do not regenerate."
//  - [WU] trailer: inner 13..21 = 2e470100 04000000 ("batch N" = 2e470100).
export function parseMetadata(parsed) {
  if (!parsed.ok || parsed.type !== METADATA_TYPE || parsed.inner.length < 3) return null;
  const inner = parsed.inner;
  const meta = { subType: inner[2] };
  if (meta.subType === META.END && inner.length >= 21) {
    meta.strapTime = u32(inner, 3);
    meta.expectedCount = u32(inner, 9); // NOT confirmed on the user's strap yet
    meta.token = inner.slice(13, 21); // 8 bytes, echoed back unchanged in the ACK
  }
  return meta;
}

// Record layouts we trust. Source: OpenStrap records.dart, which says versions 12 and 24
// share a hardware-validated map. [WU]'s v12 samples match it (time at 7, HR at 17, RR
// count at 18, RR from 19). NOOP: v24 is the default on firmware 41.17.6.0.
export const DECODED_VERSIONS = [12, 24];

// Versions we recognise but that carry NO heart-rate field. Source: NOOP PROTOCOL_SENSORS.md
// ("Type 47 v25": 84-byte frame, unix seconds at frame 11, sensor block from 23; "No per-second
// HR field is mapped; do not infer HR from the waveform") and PROTOCOL_WHOOP4.md (41.17.6.0
// "can also produce the distinct 84-byte v25 layout"). Confirmed on the user's strap
// 2026-12-16: 12 records, 84-byte frames (76 inner), time at inner[7] one second apart.
// We keep them as raw packets only; nothing is decoded from the waveform.
export const KNOWN_NO_HR = { 25: 76 }; // version: inner length

// Returns a decoded record, or { version, decoded: false } for versions we don't decode yet
// (the raw packet is kept regardless, so it can be decoded later).
export function decodeRecord(parsed) {
  if (!parsed.ok || parsed.type !== HISTORY_RECORD_TYPE || parsed.inner.length < 2) return null;
  const inner = parsed.inner;
  const version = inner[1];
  if (KNOWN_NO_HR[version] === inner.length) {
    return { version, decoded: false, known: true, t: u32(inner, 7) };
  }
  if (!DECODED_VERSIONS.includes(version) || inner.length < 27) {
    return { version, decoded: false, length: inner.length };
  }
  const record = {
    version,
    decoded: true,
    counter: u32(inner, 3),
    t: u32(inner, 7), // unix seconds (strap clock)
    subsec: u16(inner, 11), // 1/32768 s
    bpm: inner[17], // 0 = not on wrist
    rr: [],
    accel: null,
  };
  // RR: count at 18 (OpenStrap calls it untrusted; >4 means none), then up to 4 x i16 LE
  // in ms at 19, 21, 23, 25. Keep 200..2500 ms only (OpenStrap's plausibility range).
  const rrCount = inner[18];
  if (rrCount <= 4) {
    for (let i = 0; i < rrCount; i++) {
      const ms = i16(inner, 19 + i * 2);
      if (ms >= 200 && ms <= 2500) record.rr.push(ms);
    }
  }
  // Accelerometer: 3 x float32 LE at 36, 40, 44 (OpenStrap: relative gravity vector,
  // magnitude ~4.6% high). Used later for sleep/motion.
  if (inner.length >= 48) {
    record.accel = [f32(inner, 36), f32(inner, 40), f32(inner, 44)].map((v) => Math.round(v * 10000) / 10000);
  }
  return record;
}
