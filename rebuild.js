// Rebuild the decoded history tables from the saved raw packets.
// Raw packets are the source of truth (kept forever), so this can always be re-run safely:
// records already stored are skipped as duplicates.

import { getAllRawPackets, saveHistoryBatch } from "./storage.js?v=5459268";
import { normalizeUuid } from "./ble.js?v=5459268";
import { Reassembler, parseFrame } from "./protocol/frames.js?v=5459268";
import { decodeRecord, HISTORY_RECORD_TYPE } from "./protocol/history.js?v=5459268";
import { hexToBytes } from "./protocol/commands.js?v=5459268";
import { wristEventFromFrame } from "./metrics/wrist.js?v=5459268";

const HISTORY_CHANNEL_PREFIX = "61080005"; // DATA_FROM_STRAP, see sync.js

// Pure part (tested): raw packet rows in saved order -> decoded heart-rate records.
export function decodeRawPackets(rows) {
  const reassembler = new Reassembler();
  const records = [];
  let packets = 0;
  for (const row of rows) {
    if (!row.hex || !row.source) continue;
    if (!normalizeUuid(row.source).startsWith(HISTORY_CHANNEL_PREFIX)) continue;
    packets++;
    for (const frame of reassembler.push(hexToBytes(row.hex)).frames) {
      const parsed = parseFrame(frame);
      if (!parsed.ok || parsed.type !== HISTORY_RECORD_TYPE) continue;
      const record = decodeRecord(parsed);
      if (record && record.decoded) records.push(record);
    }
  }
  return { packets, records };
}

// Wrist on/off events from every channel (live ones come on 0004, replayed ones on 0005).
export function wristEventsFromRaw(rows) {
  const reassemblers = {};
  const events = [];
  for (const row of rows) {
    if (!row.hex || !row.source) continue;
    const ra = (reassemblers[row.source] ||= new Reassembler());
    for (const frame of ra.push(hexToBytes(row.hex)).frames) {
      const ev = wristEventFromFrame(parseFrame(frame));
      if (ev) events.push(ev);
    }
  }
  return events;
}

export async function rebuildHistoryFromRaw() {
  const rows = await getAllRawPackets(); // in saved (id) order
  const { packets, records } = decodeRawPackets(rows);
  let added = 0;
  for (let i = 0; i < records.length; i += 500) {
    const saved = await saveHistoryBatch(records.slice(i, i + 500));
    added += saved.added;
  }
  return { packets, records: records.length, added };
}
