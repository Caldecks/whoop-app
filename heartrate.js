// Decode the standard Bluetooth "Heart Rate Measurement" characteristic (0x2A37).
// Source: Bluetooth SIG, Heart Rate Service spec v1.0, section 3.1 (public standard).
//   byte 0 = flags
//     bit 0: 0 = HR is 1 byte, 1 = HR is 2 bytes (little-endian)
//     bit 3: energy expended field present (2 bytes)
//     bit 4: RR intervals present (2 bytes each, units of 1/1024 second)

export function parseHeartRate(bytes) {
  const flags = bytes[0];
  let i = 1;
  let bpm;
  if (flags & 0x01) {
    bpm = bytes[i] | (bytes[i + 1] << 8);
    i += 2;
  } else {
    bpm = bytes[i];
    i += 1;
  }
  if (flags & 0x08) i += 2; // skip energy expended

  const rrMs = [];
  if (flags & 0x10) {
    while (i + 1 < bytes.length) {
      const raw = bytes[i] | (bytes[i + 1] << 8);
      rrMs.push(Math.round((raw * 1000) / 1024));
      i += 2;
    }
  }
  return { bpm, rrMs };
}
