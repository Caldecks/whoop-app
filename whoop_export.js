// Read the official Whoop data export (the zip, or its CSV files) so the full history can be
// kept on the phone. Everything happens locally: nothing is sent anywhere.

// ---- ZIP reading ----
// Source: PKWARE APPNOTE.TXT (the ZIP file format specification), sections 4.3.7 (local file
// header), 4.3.12 (central directory header) and 4.3.16 (end of central directory record).
// The Whoop zip sets general-purpose flag bit 3 (sizes only in the data descriptor), so we read
// sizes from the central directory, as the spec allows. Methods: 0 = stored, 8 = deflate.
const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function u16(b, at) {
  return b[at] | (b[at + 1] << 8);
}
function u32(b, at) {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

// Inflate raw deflate data using the browser's built-in DecompressionStream.
async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser can't unzip files. Import the CSV files instead.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Returns [{ name, text }] for every file in the zip.
export async function readZip(bytes) {
  // Find the end-of-central-directory record (it is in the last 65,557 bytes).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (u32(bytes, i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file");
  const count = u16(bytes, eocd + 10);
  let at = u32(bytes, eocd + 16); // start of central directory
  const files = [];
  for (let n = 0; n < count; n++) {
    if (u32(bytes, at) !== CENTRAL_SIG) throw new Error("Damaged zip (central directory)");
    const method = u16(bytes, at + 10);
    const compressedSize = u32(bytes, at + 20);
    const nameLength = u16(bytes, at + 28);
    const extraLength = u16(bytes, at + 30);
    const commentLength = u16(bytes, at + 32);
    const localOffset = u32(bytes, at + 42);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;

    if (u32(bytes, localOffset) !== LOCAL_SIG) throw new Error("Damaged zip (local header)");
    const dataStart = localOffset + 30 + u16(bytes, localOffset + 26) + u16(bytes, localOffset + 28);
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    if (name.endsWith("/")) continue; // folder entry
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = await inflateRaw(data);
    else throw new Error("Unsupported zip compression method " + method + " in " + name);
    files.push({ name, text: new TextDecoder().decode(content) });
  }
  return files;
}

// ---- CSV reading ----
// RFC 4180: fields separated by commas, rows by CRLF or LF; a field in double quotes may hold
// commas, newlines and "" (an escaped quote). Returns an array of row arrays.
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // byte-order mark
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// CSV text -> array of objects keyed by the header row. Every value is kept as text, exactly
// as Whoop wrote it, so nothing is lost or reinterpreted.
export function csvToObjects(text) {
  const [header, ...rows] = parseCsv(text);
  return rows
    .filter((r) => r.length > 1 || r[0] !== "")
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

// ---- Which file is which ----
// Unique key per file, checked on the user's 2026-12-06 export (all keys unique, none empty).
export const EXPORT_FILES = {
  "physiological_cycles.csv": { label: "days", key: (r) => r["Cycle start time"] },
  "sleeps.csv": { label: "sleeps", key: (r) => r["Sleep onset"] },
  "workouts.csv": { label: "workouts", key: (r) => r["Workout start time"] },
  "journal_entries.csv": { label: "journal answers", key: (r) => r["Cycle start time"] + " | " + r["Question text"] },
};

function baseName(name) {
  return name.split("/").pop();
}

// files: [{ name, text }] -> rows ready to store, plus files we don't recognise (still kept).
export function prepareImport(files) {
  const rows = [];
  const counts = {};
  const unknown = [];
  for (const f of files) {
    const file = baseName(f.name);
    const spec = EXPORT_FILES[file];
    if (!spec) {
      unknown.push(file);
      continue;
    }
    for (const data of csvToObjects(f.text)) {
      const key = spec.key(data);
      if (!key) continue;
      rows.push({ file, key, data });
    }
    counts[file] = rows.filter((r) => r.file === file).length;
  }
  return { rows, counts, unknown };
}
