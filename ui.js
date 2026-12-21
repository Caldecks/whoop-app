// Small display helpers for the dashboard: tabs, dials, tiles and rows.
// Values are put on screen with textContent (never as HTML), so data can't inject markup.

const DIAL_LENGTH = 2 * Math.PI * 50; // circumference of the r=50 circle in the SVG

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

import { hoursMinutes } from "./metrics/today.js?v=5459268";

export function setupTabs() {
  const titles = { today: "Today", trends: "Trends", activity: "Activity", strap: "Strap", more: "More" };
  for (const button of document.querySelectorAll(".tabbar button")) {
    button.addEventListener("click", () => {
      const tab = button.dataset.tab;
      for (const b of document.querySelectorAll(".tabbar button")) b.classList.toggle("active", b === button);
      for (const section of document.querySelectorAll("main > .tab")) section.hidden = section.id !== "tab-" + tab;
      document.getElementById("page-title").textContent = titles[tab];
      window.scrollTo(0, 0);
    });
  }
}

export function setTodayDate() {
  document.getElementById("today-date").textContent = new Date().toLocaleDateString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

export function setStatus(text, connected) {
  const pill = document.getElementById("status");
  pill.textContent = text;
  pill.classList.toggle("on", !!connected);
}

// fraction 0..1 fills the ring; color is a CSS colour; value and sub are text.
export function setDial(id, { value, fraction = 0, color = "var(--muted)", sub = "" }) {
  const dial = document.getElementById(id);
  const bar = dial.querySelector(".bar");
  bar.style.color = color; // the ring is drawn (and glows) in currentColor
  bar.style.strokeOpacity = fraction > 0 ? "1" : "0"; // an empty ring shows no stray dot
  bar.style.strokeDashoffset = String(DIAL_LENGTH * (1 - Math.max(0, Math.min(1, fraction))));
  dial.querySelector(".dial-value").textContent = value;
  dial.querySelector(".dial-sub").textContent = sub;
}

// Recovery colour bands: 67-100 green, 34-66 yellow, 0-33 red.
export function recoveryColor(percent) {
  return percent >= 67 ? "var(--green)" : percent >= 34 ? "var(--yellow)" : "var(--red)";
}

// "Your normal" tiles. b = whoopBaseline() result, or null.
export function renderBaseline(container, b) {
  container.replaceChildren();
  if (!b) {
    container.append(el("div", "muted", "Import your Whoop history (More tab) to see your normal."));
    return;
  }
  // decimals: 1 for breathing rate (it only moves a few tenths night to night).
  const tile = (label, value, unit, low, high, decimals = 0) => {
    const f = (x) => x.toFixed(decimals);
    const t = el("div", "tile");
    t.append(el("div", "tile-label", label));
    const v = el("div", "tile-value", f(value));
    v.append(el("span", "unit", unit));
    t.append(v, el("div", "tile-range", "usually " + f(low) + "-" + f(high)));
    return t;
  };
  container.append(
    tile("Resting heart rate", b.rhr.median, "bpm", b.rhr.low, b.rhr.high),
    tile("HRV", b.hrv.median, "ms", b.hrv.low, b.hrv.high),
    ...(b.breathing ? [tile("Breathing rate", b.breathing.median, "/min", b.breathing.low, b.breathing.high, 1)] : []),
    el("div", "tiles-note", "From your Whoop history, " + b.nights + " nights (" + b.from + " to " + b.to + ")."),
  );
}

// HRV rows. windows = hrvWindows() result.
export function renderHrv(container, windows) {
  container.replaceChildren();
  const good = windows.filter((w) => w.ok);
  if (!windows.length) {
    container.append(el("div", "summary", "No synced data in the last 24 hours. Tap Sync."));
    return;
  }
  container.append(el("div", "summary", good.length + " of " + windows.length + " five-minute blocks were clean enough."));
  const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  for (const w of windows.slice(-8).reverse()) {
    const row = el("div", "row");
    row.append(el("span", "", time(w.start) + "   " + Math.round(w.bpm) + " bpm"));
    row.append(w.ok ? el("span", "good", w.rmssd + " ms") : el("span", "why", w.why));
    container.append(row);
  }
  if (!good.length) container.append(el("div", "summary", "That's normal while awake and moving. Sleep gives the best readings."));
}

// ---- Themes ----
// Each theme is a block of CSS variables in style.css ([data-theme="..."]).
export const THEMES = [
  { id: "neon", name: "Neon", desc: "Cyan glow on a dark grid", swatch: ["#05060a", "#00e5ff", "#ff3b6b", "#39ff9f"] },
  { id: "aurora", name: "Aurora", desc: "Frosted glass, northern-lights colours", swatch: ["#070b18", "#7cf5e0", "#c4a8ff", "#ff7a9a"] },
  { id: "terminal", name: "Terminal", desc: "Green phosphor HUD", swatch: ["#000604", "#00ff66", "#3dffd8", "#e6ff3d"] },
  { id: "solar", name: "Solar", desc: "Warm amber instrument panel", swatch: ["#0d0907", "#ff9f40", "#ffcc33", "#b6f05a"] },
  { id: "midnight", name: "Midnight", desc: "Calm and plain", swatch: ["#0b0d10", "#2fd27a", "#4aa3ff", "#a08cff"] },
];
export const DEFAULT_THEME = "neon";

export function currentTheme() {
  const saved = localStorage.getItem("theme");
  return THEMES.some((t) => t.id === saved) ? saved : DEFAULT_THEME;
}

export function applyTheme(id) {
  document.documentElement.dataset.theme = id;
  localStorage.setItem("theme", id);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEMES.find((t) => t.id === id).swatch[0];
}

// Draws the picker buttons into `container`; onChange runs after a theme is applied.
export function renderThemePicker(container, onChange) {
  container.replaceChildren();
  for (const theme of THEMES) {
    const button = el("button", "theme-choice" + (theme.id === currentTheme() ? " active" : ""));
    const swatch = el("div", "theme-swatch");
    for (const colour of theme.swatch) {
      const dot = el("span");
      dot.style.background = colour;
      swatch.append(dot);
    }
    button.append(swatch, el("span", "theme-name", theme.name), el("span", "theme-desc", theme.desc));
    button.addEventListener("click", () => {
      applyTheme(theme.id);
      renderThemePicker(container, onChange);
      if (onChange) onChange(theme.id);
    });
    container.append(button);
  }
}

// Live heartbeat dot: pulses once per beat at the measured rate.
export function setHeartbeat(bpm) {
  const dot = document.getElementById("beat-dot");
  if (!dot) return;
  if (bpm > 0) {
    dot.style.setProperty("--beat", (60 / bpm).toFixed(2) + "s");
    dot.classList.add("live");
  } else {
    dot.classList.remove("live");
  }
}

// ---- Strap battery ----
// Shows the latest level under the status pill and remembers it, so it still shows
// (with the time it was read) when the strap isn't connected.
export function setBattery(percent, atMs) {
  localStorage.setItem("battery", JSON.stringify({ percent, at: atMs }));
  drawBattery(percent, atMs);
}

// The last saved reading { percent, at }, or null.
export function savedBattery() {
  try {
    const saved = JSON.parse(localStorage.getItem("battery"));
    return saved && typeof saved.percent === "number" ? saved : null;
  } catch {
    return null;
  }
}

// state: { charging, atMs } from charging.js, or null.
export function setCharging(state) {
  localStorage.setItem("charging", JSON.stringify(state));
  showSavedBattery();
}

export function savedCharging() {
  try {
    return JSON.parse(localStorage.getItem("charging"));
  } catch {
    return null;
  }
}

export function showSavedBattery() {
  const saved = savedBattery();
  if (saved) drawBattery(saved.percent, saved.at);
}

function drawBattery(percent, atMs) {
  const box = document.getElementById("battery");
  const charging = Boolean(savedCharging()?.charging);
  box.hidden = false;
  box.classList.toggle("charging", charging);
  box.classList.toggle("low", percent < 20 && !charging);
  document.getElementById("battery-fill").style.width = percent + "%";
  const minutesAgo = (Date.now() - atMs) / 60000;
  let when = "";
  if (minutesAgo >= 5) {
    const d = new Date(atMs);
    when = d.toDateString() === new Date().toDateString()
      ? " at " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : " on " + d.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  let extra = "";
  if (charging) extra = " · ⚡ charging";
  else if (percent < 20) extra = " · charge me";
  document.getElementById("battery-text").textContent = percent + "%" + when + extra;
}

// ---- Last night: Sleep and Recovery dials plus the Last night card ----
// summary comes from todaySummary() in metrics/today.js.
export function renderLastNight(summary) {
  const box = document.getElementById("last-night");
  const note = document.getElementById("last-night-note");
  box.replaceChildren();
  note.textContent = "";
  const { night, base, needMin, recovery } = summary;
  if (!night) {
    setDial("dial-recovery", { value: "--", sub: "Wear overnight, then Sync" });
    setDial("dial-sleep", { value: "--", sub: "Wear overnight, then Sync" });
    box.append(el("div", "muted", "No sleep found in the last day yet. Wear the strap overnight, then Sync in the morning."));
    return;
  }
  const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const tile = (label, value, unit, under) => {
    const t = el("div", "tile");
    t.append(el("div", "tile-label", label));
    const v = el("div", "tile-value", value);
    if (unit) v.append(el("span", "unit", unit));
    t.append(v);
    if (under) t.append(el("div", "tile-range", under));
    return t;
  };
  const cut = night.cutShort ? " · cut short" : "";
  if (needMin) {
    setDial("dial-sleep", {
      value: hoursMinutes(night.asleepMin),
      fraction: night.asleepMin / needMin,
      color: "var(--purple)",
      sub: "of " + hoursMinutes(needMin) + " needed" + cut,
    });
  } else {
    setDial("dial-sleep", { value: hoursMinutes(night.asleepMin), fraction: night.asleepMin / 480, color: "var(--purple)", sub: "asleep" + cut });
  }
  if (recovery) {
    setDial("dial-recovery", {
      value: recovery.percent + "%",
      fraction: recovery.percent / 100,
      color: recoveryColor(recovery.percent),
      sub: "Early estimate" + cut,
    });
  } else {
    setDial("dial-recovery", { value: "--", sub: base ? "Not enough clean HRV" : "Import Whoop history" });
  }
  box.append(
    tile("Asleep", hoursMinutes(night.asleepMin), "h", time(night.start) + " to " + time(night.end)),
    tile("Sleep performance", recovery ? String(recovery.sleepPerformance) : "--", "%", needMin ? "need " + hoursMinutes(needMin) : ""),
    tile("Resting heart rate", night.rhr ? String(night.rhr) : "--", "bpm", base ? "usually ~" + Math.round(base.rhrMean) : ""),
    tile("HRV", night.hrv ? String(night.hrv) : "--", "ms", base ? "usually ~" + Math.round(Math.exp(base.lnHrvMean)) : ""),
    tile("Breathing rate", night.breathing ? night.breathing.toFixed(1) : "--", "/min", base && base.breathingMedian ? "usually ~" + base.breathingMedian.toFixed(1) : ""),
  );
  const notes = [];
  if (night.edited) notes.push("Worked out from the sleep times you set.");
  if (night.cutShort) notes.push("The recording stopped while you were still asleep (flat battery, or synced before waking), so Sleep and Recovery read lower than they should.");
  notes.push("Efficiency " + night.efficiency + "% (" + hoursMinutes(night.inBedMin) + " from falling asleep to waking). HRV from " + night.hrvBlocks + " clean 5-minute blocks.");
  note.textContent = notes.join("\n");
}
