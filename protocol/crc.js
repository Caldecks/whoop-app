// Checksums used in WHOOP 4.0 frames. See PROTOCOL_NOTES.md "Frame format".
// Both were tested against every known frame (tools/crc_check.py) and against
// packets captured from the user's strap (tests/fixtures/).

// CRC-8, polynomial 0x07, start value 0, no reflection.
// Covers only the 2 length bytes of the frame header.
// Source: OpenStrap protocol (framing.dart / crc.dart), facts only.
export function crc8(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

// Standard CRC-32 (the same one zip files use): reflected polynomial 0xEDB88320,
// start value 0xFFFFFFFF, final XOR 0xFFFFFFFF.
// Covers the "inner" bytes of a frame (everything between header and checksum).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
