// Web Bluetooth connection to the Whoop 4.0 strap.
// UUIDs: see PROTOCOL_NOTES.md (sources [WU] and the project brief). Phase 1 checks them on the real strap.

import { checkFrameIsAllowed, bytesToHex } from "./protocol/commands.js?v=6527467";

const SUFFIX = "-8d6d-82b8-614a-1c8cb0f8dcc6";
// Custom service ID: 61080001. Source: NOOP docs/PROTOCOL_WHOOP4.md, and CONFIRMED on
// the user's strap (WHOOP 4A0907345) by nRF Connect's advertised services, 2026-12-16.
// (The project brief's 61080000 was wrong.)
const WHOOP_SERVICE = "61080001" + SUFFIX;
const SERVICE_CANDIDATES = [WHOOP_SERVICE];
export const CMD_TO_STRAP = "61080002" + SUFFIX;

// Friendly names for the log.
export const CHAR_NAMES = {
  ["61080001" + SUFFIX]: "WHOOP_SERVICE",
  ["61080002" + SUFFIX]: "CMD_TO_STRAP",
  ["61080003" + SUFFIX]: "CMD_FROM_STRAP",
  ["61080004" + SUFFIX]: "EVENTS_FROM_STRAP",
  ["61080005" + SUFFIX]: "DATA_FROM_STRAP",
  ["61080007" + SUFFIX]: "MEMFAULT",
  "00002a37-0000-1000-8000-00805f9b34fb": "HEART_RATE",
  "00002a19-0000-1000-8000-00805f9b34fb": "BATTERY_LEVEL",
};

// Bluefy gives UUIDs in capitals and short form ("2A37", "61080002-8D6D-..."), while
// Chrome gives full lowercase. Convert every UUID to full lowercase before comparing.
// Short 16-bit IDs expand on the Bluetooth base UUID (Bluetooth Core Spec, Vol 3, Part B, 2.5.1).
export function normalizeUuid(uuid) {
  const u = String(uuid).toLowerCase();
  if (/^[0-9a-f]{4}$/.test(u)) return "0000" + u + "-0000-1000-8000-00805f9b34fb";
  if (/^[0-9a-f]{8}$/.test(u)) return u + "-0000-1000-8000-00805f9b34fb";
  return u;
}

// Web Bluetooth only lets us open services we list here.
const OPTIONAL_SERVICES = [...SERVICE_CANDIDATES, "heart_rate", "battery_service", "device_information"];

// Turn any error into readable text. Bluefy sometimes rejects with a plain string
// or object instead of a normal Error, which showed up as "undefined: undefined".
export function describeError(err) {
  if (err === undefined || err === null) return "(no error details: " + String(err) + ")";
  if (typeof err !== "object") return typeof err + ": " + String(err);
  const parts = [];
  if (err.name) parts.push("name=" + err.name);
  if (err.message) parts.push("message=" + err.message);
  if (err.code !== undefined) parts.push("code=" + err.code);
  let json = "";
  try {
    json = JSON.stringify(err);
  } catch (e) {
    json = "(not JSON)";
  }
  if (json && json !== "{}") parts.push("json=" + json);
  parts.push("text=" + String(err));
  return parts.join(" | ");
}

const CONNECT_ATTEMPTS = 3;
const STEP_TIMEOUT_MS = 15000; // no single Bluetooth step may hang longer than this

// Rejects if `promise` takes longer than ms, naming the step, so nothing can hang forever.
export function withTimeout(promise, ms, stepName) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("no answer after " + ms / 1000 + " s at: " + stepName), { name: "StepTimeout" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class Strap {
  constructor({ onPacket, onLog, onDisconnect }) {
    this.onPacket = onPacket; // (uuid, bytes) for every notification
    this.onLog = onLog; // (text) for the on-screen log
    this.onDisconnect = onDisconnect;
    this.device = null;
    this.cmdChar = null;
    this.listening = new WeakSet(); // characteristics we already listen to (no double saves)
    this.userDisconnected = false; // true after the Disconnect button, so we don't reconnect
  }

  // Must be called from a button tap (browser rule).
  // showAll = true lists every nearby Bluetooth device, for when the strap's
  // name or advertised service doesn't match our filter.
  async connect(showAll = false) {
    const options = showAll
      ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
      : {
          filters: [{ namePrefix: "WHOOP" }, ...SERVICE_CANDIDATES.map((uuid) => ({ services: [uuid] }))],
          optionalServices: OPTIONAL_SERVICES,
        };
    this.step = "1 (pick device)";
    this.onLog("Step 1: waiting for you to pick a device...");
    this.adopt(await navigator.bluetooth.requestDevice(options));
    this.onLog("Step 1 ok: picked " + (this.device.name || "(no name)") + ", id " + this.device.id);

    this.step = "2 (open connection)";
    const server = await this.openConnection();

    this.step = "3 (list services)";
    this.onLog("Step 3: listing services...");
    const report = await this.survey(server);
    this.step = "done";
    return report;
  }

  // Use a device object (from the picker, or from getDevices() for auto-connect).
  adopt(device) {
    this.device = device;
    this.userDisconnected = false;
    if (!device.__whoopListening) {
      device.__whoopListening = true; // only one disconnect listener per device
      device.addEventListener("gattserverdisconnected", () => this.onDisconnect());
    }
  }

  // Auto-connect when the app opens, without a tap. Uses getDevices() (strap picked before
  // on this site) and, if available, watchAdvertisements() to wait until the strap is in range.
  // Web Bluetooth spec: https://webbluetoothcg.github.io/web-bluetooth/#dom-bluetooth-getdevices
  // Bluefy support is UNVERIFIED: everything is feature-checked, and the result is logged.
  // Returns a short reason when it can't; returns the survey report when connected.
  async autoConnect(savedId, waitMs = 20000) {
    if (!navigator.bluetooth || typeof navigator.bluetooth.getDevices !== "function") {
      return { ok: false, why: "this browser has no getDevices()" };
    }
    this.step = "0 (getDevices)";
    const devices = await withTimeout(navigator.bluetooth.getDevices(), 5000, "getDevices");
    this.onLog("Auto-connect: browser remembers " + devices.length + " device(s)");
    const device = devices.find((d) => d.id === savedId) || devices.find((d) => (d.name || "").startsWith("WHOOP"));
    if (!device) return { ok: false, why: "no remembered strap (" + devices.length + " device(s) allowed)" };
    this.adopt(device);
    if (typeof device.watchAdvertisements === "function") {
      this.onLog("Auto-connect: waiting for the strap to be in range...");
      const heard = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), waitMs);
        device.addEventListener("advertisementreceived", () => { clearTimeout(timer); resolve(true); }, { once: true });
        device.watchAdvertisements().catch(() => { clearTimeout(timer); resolve("unsupported"); });
      });
      try { device.unwatchAdvertisements?.(); } catch { /* not supported */ }
      // A strap only advertises while nothing is connected to it. After a page reload the iPhone can
      // still hold the old link, so silence doesn't mean "away": try connecting directly anyway
      // (every step has a timeout, so a strap that really is away just fails after ~15 s).
      if (heard === false) this.onLog("Auto-connect: strap not heard in " + waitMs / 1000 + " s (may still be linked to the phone); trying to connect anyway...");
      else this.onLog("Auto-connect: strap " + (heard === true ? "heard" : "(watching not supported)") + ", connecting...");
    }
    try {
      const report = await this.reconnect();
      return { ok: true, report };
    } catch (err) {
      // Leave a clean state so the Connect button can start fresh.
      try { if (this.device.gatt.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
      throw err;
    }
  }

  // Connect again to the strap picked earlier, without the picker (no tap needed).
  // Only works while the page stays open: reloading forgets the strap.
  async reconnect() {
    if (!this.device) throw new Error("No strap picked yet");
    this.userDisconnected = false;
    this.step = "2 (reopen connection)";
    const server = await this.openConnection();
    this.step = "3 (list services)";
    const report = await this.survey(server);
    this.step = "done";
    return report;
  }

  // Bluetooth connections often fail on the first try, so try a few times.
  async openConnection() {
    for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt++) {
      try {
        this.onLog("Step 2: opening connection (try " + attempt + " of " + CONNECT_ATTEMPTS + ")...");
        const server = await withTimeout(this.device.gatt.connect(), STEP_TIMEOUT_MS, "open connection");
        this.onLog("Step 2 ok: connected = " + server.connected);
        return server;
      } catch (err) {
        this.onLog("Step 2 try " + attempt + " failed: " + describeError(err));
        if (attempt === CONNECT_ATTEMPTS) throw err;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  // Find the services we're allowed to open. If listing them all at once fails,
  // try each one by itself so one missing service doesn't stop the rest.
  async findServices(server, report) {
    try {
      this.step = "3 (list services)";
      const all = await withTimeout(server.getPrimaryServices(), STEP_TIMEOUT_MS, "list services");
      if (all.length) return all;
      report.push("(list of all services came back empty)");
    } catch (err) {
      report.push("(listing all services failed: " + err.name + ": " + err.message + ")");
    }
    const found = [];
    for (const uuid of OPTIONAL_SERVICES) {
      try {
        found.push(await withTimeout(server.getPrimaryService(uuid), STEP_TIMEOUT_MS, "open service " + uuid));
      } catch (err) {
        report.push("not on strap: " + uuid + " (" + err.name + ")");
      }
    }
    return found;
  }

  // List every service + characteristic, and subscribe to everything that notifies.
  async survey(server) {
    const report = [];
    const services = await this.findServices(server, report);
    if (!services.length) report.push("NO services could be opened.");
    for (const service of services) {
      report.push("SERVICE " + normalizeUuid(service.uuid));
      let chars = [];
      try {
        this.step = "3 (characteristics of " + normalizeUuid(service.uuid) + ")";
        chars = await withTimeout(service.getCharacteristics(), STEP_TIMEOUT_MS, "list characteristics of " + normalizeUuid(service.uuid));
      } catch (err) {
        report.push("  (could not list characteristics: " + err.message + ")");
      }
      for (const ch of chars) {
        const p = ch.properties;
        const uuid = normalizeUuid(ch.uuid);
        const props = ["read", "write", "writeWithoutResponse", "notify", "indicate"].filter((k) => p[k]);
        report.push("  CHAR " + uuid + " " + (CHAR_NAMES[uuid] || "") + " [" + props.join(",") + "]");
        if (uuid === CMD_TO_STRAP) this.cmdChar = ch;
        if (p.notify || p.indicate) await this.subscribe(ch, uuid);
        if (p.read && uuid === "00002a19-0000-1000-8000-00805f9b34fb") {
          try {
            const v = await withTimeout(ch.readValue(), STEP_TIMEOUT_MS, "read battery");
            report.push("    battery = " + v.getUint8(0) + "%");
            this.onPacket(uuid, new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength))); // saved and shown like a notification
          } catch (err) {
            report.push("    (battery read failed: " + err.name + ")");
          }
        }
      }
    }
    return report;
  }

  // uuid = the characteristic's normalized UUID (see normalizeUuid).
  async subscribe(ch, uuid) {
    // After a reconnect the browser may hand back the same characteristic object; adding a
    // second listener would save every packet twice.
    if (!this.listening.has(ch)) {
      this.listening.add(ch);
      ch.addEventListener("characteristicvaluechanged", (event) => {
        const v = event.target.value;
        const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        this.onPacket(uuid, new Uint8Array(bytes)); // copy: the buffer can be reused
      });
    }
    try {
      this.step = "3 (listen " + (CHAR_NAMES[uuid] || uuid) + ")";
      await withTimeout(ch.startNotifications(), STEP_TIMEOUT_MS, "listen to " + (CHAR_NAMES[uuid] || uuid));
      this.onLog("Listening: " + (CHAR_NAMES[uuid] || uuid));
    } catch (err) {
      this.onLog("Could not listen to " + uuid + ": " + describeError(err));
    }
  }

  // Sends one command frame (bytes from makeCommand). The allowlist check runs again here,
  // as the last gate, so nothing unapproved can reach Bluetooth.
  async sendFrame(bytes) {
    checkFrameIsAllowed(bytes);
    if (!this.cmdChar) throw new Error("CMD_TO_STRAP not found on this strap");
    // Confirmed write (with response). [NOOP] docs/PROTOCOL_WHOOP4.md: a WHOOP 4 link is
    // only usable for commands after a confirmed write is acknowledged without error.
    // It also tells us if the strap rejects the write. ([WU] used unconfirmed writes.)
    this.onLog("Sending " + bytesToHex(bytes) + " (confirmed write)...");
    if (this.cmdChar.writeValueWithResponse) {
      await this.cmdChar.writeValueWithResponse(bytes);
    } else {
      await this.cmdChar.writeValue(bytes);
    }
    this.onLog("Sent OK: the strap acknowledged it");
  }

  disconnect() {
    this.userDisconnected = true;
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
  }
}
