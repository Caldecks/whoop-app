// Laptop backup (Phase 6): copies the phone's data to server/backup_server.py on the laptop.
//
// What is sent: raw packets (the source of everything), the imported Whoop export and its
// original files, the sync log and the per-night results. Decoded heart rate / RR / motion
// are not sent: they can always be rebuilt from the raw packets.
// The laptop skips anything it already has, so backing up twice is safe.
// Only new raw packets are sent each time (we remember the last one the laptop confirmed).

export const DEFAULT_PORT = 8765;
const RAW_CHUNK = 2000; // packets per request
const ROW_CHUNK = 500; // other rows per request
const TIMEOUT_MS = 8000;

// Stores sent in full, but only when their row count changed since the last backup.
// "nights" and "workouts" are always sent: their rows can change (the laptop keeps the newest).
export const OTHER_STORES = [
  { name: "whoop_export", chunk: ROW_CHUNK, onlyWhenCountChanges: true },
  { name: "imported_files", chunk: 1, onlyWhenCountChanges: true },
  { name: "sync_log", chunk: ROW_CHUNK, onlyWhenCountChanges: true },
  { name: "nights", chunk: ROW_CHUNK, onlyWhenCountChanges: false },
  { name: "workouts", chunk: ROW_CHUNK, onlyWhenCountChanges: false },
  { name: "sleep_edits", chunk: ROW_CHUNK, onlyWhenCountChanges: false }, // Phase 9b: the user's own sleep times
];

// "192.168.1.50" -> "https://192.168.1.50:8765"
export function laptopUrl(address) {
  let a = String(address || "").trim().replace(/\/+$/, "");
  if (!a) return "";
  if (!/^https?:\/\//i.test(a)) a = "https://" + a;
  const u = new URL(a);
  if (!u.port) u.port = String(DEFAULT_PORT);
  return u.origin;
}

// Turn a failure into a plain-English message.
export function explainError(err) {
  if (err && err.status === 401) return "The laptop said the backup key is wrong. Check it against the laptop window.";
  if (err && err.name === "AbortError") return "The laptop didn't answer in time. Is the backup window open on the laptop, and are you on home Wi-Fi?";
  if (err && err.status) return "The laptop refused the backup (" + err.status + (err.detail ? ": " + err.detail : "") + ").";
  // Safari reports every network or certificate problem as the same vague "Load failed".
  return "Couldn't reach the laptop. Check: on home Wi-Fi, the backup window is open on the laptop, and the home certificate is installed and trusted on this phone.";
}

// deps (passed in so tests can use fakes):
//   fetchFn, cursor: { get(name), set(name, value) },
//   rawAfter(afterId, limit) -> rows with id > afterId, oldest first, lastRawId() -> number,
//   readAll(store) -> rows, progress(text)
export async function runBackup(address, key, deps) {
  const base = laptopUrl(address);
  if (!base) throw new Error("No laptop address set.");
  const { fetchFn, cursor, progress = () => {} } = deps;

  async function call(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetchFn(base + path, {
        method,
        headers: { "Content-Type": "application/json", "X-Backup-Key": String(key || "").trim() },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error("HTTP " + res.status), { status: res.status, detail: data.error });
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  progress("Checking the laptop...");
  const first = await call("GET", "/status");
  // The laptop lists the stores it knows. One running older code (not restarted since an update)
  // would refuse a new store, so that store is skipped this time instead of failing the backup.
  const known = first && first.counts ? new Set(Object.keys(first.counts)) : null;

  const result = { sent: 0, added: 0, stores: {}, skipped: [] };
  const note = (store, r, n) => {
    result.sent += n;
    result.added += r.added;
    result.stores[store] = (result.stores[store] || 0) + r.added;
  };

  // Raw packets: only the new ones. If the phone's database was ever reset, ids start
  // again from 1, so start over (the laptop skips what it already has).
  let after = Number(cursor.get("raw_packets") || 0);
  if ((await deps.lastRawId()) < after) after = 0;
  for (;;) {
    const rows = await deps.rawAfter(after, RAW_CHUNK);
    if (!rows.length) break;
    progress("Sending packets... " + rows[rows.length - 1].id.toLocaleString());
    note("raw_packets", await call("POST", "/backup/raw_packets", { rows }), rows.length);
    after = rows[rows.length - 1].id;
    cursor.set("raw_packets", after); // only after the laptop confirmed it saved them
  }

  for (const store of OTHER_STORES) {
    if (known && !known.has(store.name)) {
      result.skipped.push(store.name);
      continue;
    }
    const rows = await deps.readAll(store.name);
    if (store.onlyWhenCountChanges && Number(cursor.get(store.name)) === rows.length) continue;
    for (let i = 0; i < rows.length; i += store.chunk) {
      progress("Sending " + store.name.replace("_", " ") + "...");
      const part = rows.slice(i, i + store.chunk);
      note(store.name, await call("POST", "/backup/" + store.name, { rows: part }), part.length);
    }
    cursor.set(store.name, rows.length);
  }

  const status = await call("GET", "/status");
  result.laptopCounts = status.counts;
  return result;
}

// The user asked to be told if the laptop hasn't had a backup in a while (2026-12-18).
export const BACKUP_WARN_DAYS = 30;

// lastMs: time of the last good backup (or 0/null if none yet). Returns a warning sentence or null.
// No warning before the first backup: that's shown by the setup itself.
export function backupWarning(lastMs, nowMs = Date.now(), warnDays = BACKUP_WARN_DAYS) {
  if (!lastMs) return null;
  const days = Math.floor((nowMs - lastMs) / 86400000);
  if (days < warnDays) return null;
  return "⚠ No laptop backup for " + days + " days. Check the laptop is on and on home Wi-Fi, then sync.";
}
