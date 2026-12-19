// The Trends tab: five small charts (Recovery, Sleep, HRV, Resting heart rate, Breathing rate), one measure
// each, sharing a range picker. Plain SVG drawn here, no chart library. Colours come from the
// theme's CSS variables. Touch or hover a chart to read a value; "Show the numbers" lists them.

import { rangeSeries, average, localDate, RANGES } from "./metrics/trends.js?v=6527467";
import { recoveryColor } from "./ui.js?v=6527467";
import { hoursMinutes } from "./metrics/today.js?v=6527467";

const SVG = "http://www.w3.org/2000/svg";
const HEIGHT = 150;
const PAD = { top: 8, right: 6, bottom: 20, left: 30 };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

const CHARTS = [
  {
    id: "recovery", title: "Recovery", field: "recovery", kind: "bar", min: 0, max: 100, ticks: [0, 50, 100],
    color: (p) => recoveryColor(p.recovery), format: (v) => Math.round(v) + "%",
  },
  {
    id: "sleep", title: "Sleep", field: "asleepMin", kind: "bar", min: 0, ref: "needMin", tickFormat: (v) => Math.round(v / 60) + "h",
    color: () => "var(--purple)", format: (v) => hoursMinutes(v), refLabel: "need",
  },
  { id: "hrv", title: "HRV", field: "hrv", kind: "line", unit: " ms", color: () => "var(--accent)", format: (v) => Math.round(v) + " ms" },
  { id: "rhr", title: "Resting heart rate", field: "rhr", kind: "line", unit: " bpm", color: () => "var(--blue)", format: (v) => Math.round(v) + " bpm" },
  { id: "breathing", title: "Breathing rate (asleep)", field: "breathing", kind: "line", unit: "/min", color: () => "var(--purple)", format: (v) => v.toFixed(1) + " /min" },
];

let currentRange = localStorage.getItem("trend-range") || "2w";

// daily: from dailyHistory(). Draws the whole tab into `container`.
export function renderTrends(container, daily) {
  container.replaceChildren();
  if (!daily.length) {
    container.append(el("div", "card muted", "Nothing yet. Import your Whoop history (More tab) or wear the strap overnight and Sync."));
    return;
  }
  // Range picker: one row of buttons above the charts.
  const picker = el("div", "range-picker");
  for (const [key, r] of Object.entries(RANGES)) {
    const b = el("button", key === currentRange ? "active" : "", r.label);
    b.addEventListener("click", () => {
      currentRange = key;
      localStorage.setItem("trend-range", key);
      renderTrends(container, daily);
    });
    picker.append(b);
  }
  container.append(picker);

  const today = localDate(Date.now() / 1000);
  const points = rangeSeries(daily, currentRange, today);
  const group = RANGES[currentRange].group;
  const firstApp = daily.find((d) => d.source === "app");
  const note = el("div", "note small");
  note.textContent =
    (group === "day" ? "One point per night." : group === "week" ? "Weekly averages." : "Monthly averages.") +
    (firstApp ? " Before " + new Date(firstApp.date + "T12:00").toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) + ": Whoop's own numbers. From then on: this app's (marked with a dotted line)." : " These are Whoop's own numbers from your export.");
  container.append(note);

  if (!points.length) {
    container.append(el("div", "card muted", "No data in this range. Your Whoop history ends " + daily[daily.length - 1].date + "; try a longer range."));
  }
  for (const chart of CHARTS) container.append(drawChart(chart, points, firstApp ? firstApp.date : null));
  container.append(numbersTable(points));
}

function drawChart(c, points, appStart) {
  const card = el("section", "card trend");
  const head = el("div", "trend-head");
  head.append(el("div", "card-title", c.title));
  const avg = average(points, c.field);
  head.append(el("div", "trend-avg", avg === null ? "" : "avg " + c.format(avg)));
  card.append(head);
  const readout = el("div", "trend-readout");
  card.append(readout);

  const have = points.filter((p) => p[c.field] !== null);
  if (!have.length) {
    readout.textContent = "No data in this range.";
    return card;
  }

  const width = 340; // drawn at this width, scaled to the card by CSS
  const innerW = width - PAD.left - PAD.right;
  const innerH = HEIGHT - PAD.top - PAD.bottom;
  // Y scale. Bars start at zero; lines zoom to their data with a little room.
  let min = c.min;
  let max = c.max;
  const values = have.map((p) => p[c.field]).concat(c.ref ? have.map((p) => p[c.ref]).filter((v) => v !== null) : []);
  if (max === undefined) max = Math.max(...values) * (c.kind === "bar" ? 1.08 : 1.04);
  if (min === undefined) min = Math.min(...values) * 0.96;
  if (max - min < 1) max = min + 1;
  const ticks = c.ticks || niceTicks(min, max);
  const x = (i) => PAD.left + (points.length === 1 ? innerW / 2 : (i + 0.5) * (innerW / points.length));
  const y = (v) => PAD.top + innerH - ((v - min) / (max - min)) * innerH;
  const slot = innerW / points.length;

  const svg = svgEl("svg", { viewBox: "0 0 " + width + " " + HEIGHT, class: "trend-svg", role: "img", "aria-label": c.title + " chart" });
  // Recessive grid and y labels.
  for (const t of ticks) {
    if (t < min || t > max) continue;
    svg.append(svgEl("line", { x1: PAD.left, x2: width - PAD.right, y1: y(t), y2: y(t), class: "grid" }));
    const label = svgEl("text", { x: PAD.left - 4, y: y(t) + 3, class: "axis", "text-anchor": "end" });
    label.textContent = c.tickFormat ? c.tickFormat(t) : String(Math.round(t));
    svg.append(label);
  }
  // First and last date under the plot.
  const dateLabel = (i, anchor) => {
    const t = svgEl("text", { x: x(i), y: HEIGHT - 5, class: "axis", "text-anchor": anchor });
    t.textContent = shortDate(points[i].date);
    svg.append(t);
  };
  dateLabel(0, points.length === 1 ? "middle" : "start");
  if (points.length > 1) dateLabel(points.length - 1, "end");
  // Where this app's own nights begin.
  const appIndex = appStart ? points.findIndex((p) => p.source === "app" || p.source === "mixed") : -1;
  if (appIndex > 0) svg.append(svgEl("line", { x1: x(appIndex) - slot / 2, x2: x(appIndex) - slot / 2, y1: PAD.top, y2: PAD.top + innerH, class: "app-start" }));

  if (c.kind === "bar") {
    const barW = Math.max(1, Math.min(18, slot - 2)); // 2px gap between bars
    points.forEach((p, i) => {
      const v = p[c.field];
      if (v === null) return;
      const top = y(Math.min(max, v));
      const h = Math.max(1, y(min) - top);
      const r = Math.min(4, barW / 2, h); // rounded data end, flat on the baseline
      svg.append(svgEl("path", { d: barPath(x(i) - barW / 2, top, barW, h, r), style: "fill:" + c.color(p), class: p.cutShort ? "bar cut" : "bar" }));
      if (c.ref && p[c.ref] !== null) {
        svg.append(svgEl("line", { x1: x(i) - barW / 2 - 1, x2: x(i) + barW / 2 + 1, y1: y(p[c.ref]), y2: y(p[c.ref]), class: "ref" }));
      }
    });
  } else {
    // 2px line, broken where a day is missing; dots when there are few points.
    let d = "";
    let pen = false;
    points.forEach((p, i) => {
      const v = p[c.field];
      if (v === null) {
        pen = false;
        return;
      }
      d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
      pen = true;
    });
    svg.append(svgEl("path", { d, class: "line", style: "stroke:" + c.color() }));
    if (points.length <= 31) {
      points.forEach((p, i) => {
        if (p[c.field] !== null) svg.append(svgEl("circle", { cx: x(i), cy: y(p[c.field]), r: 3.5, class: "dot", style: "fill:" + c.color() }));
      });
    }
  }

  // Touch / hover: a vertical guide and the value of the nearest point.
  const guide = svgEl("line", { y1: PAD.top, y2: PAD.top + innerH, class: "guide", visibility: "hidden" });
  svg.append(guide);
  const show = (i) => {
    const p = points[i];
    const v = p[c.field];
    let text = p.label + "  ·  " + (v === null ? "no data" : c.format(v));
    if (c.ref && p[c.ref] !== null && v !== null) text += " of " + c.format(p[c.ref]) + " " + c.refLabel;
    text += sourceNote(p);
    readout.textContent = text;
    guide.setAttribute("x1", x(i));
    guide.setAttribute("x2", x(i));
    guide.setAttribute("visibility", "visible");
  };
  const nearest = (event) => {
    const box = svg.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * width;
    return Math.max(0, Math.min(points.length - 1, Math.floor((px - PAD.left) / slot)));
  };
  svg.addEventListener("pointermove", (e) => show(nearest(e)));
  svg.addEventListener("pointerdown", (e) => show(nearest(e)));
  card.append(svg);
  // Start by showing the newest point that has data.
  const lastWithData = points.map((p) => p[c.field] !== null).lastIndexOf(true);
  show(lastWithData);
  guide.setAttribute("visibility", "hidden");
  if (c.ref) card.append(el("div", "trend-key", "Bars: asleep. Line across each bar: sleep need."));
  return card;
}

function sourceNote(p) {
  const days = p.days > 1 ? " (" + p.days + " nights)" : "";
  if (p.source === "none") return "";
  const src = p.source === "app" ? "this app" : p.source === "whoop" ? "Whoop" : "Whoop + this app";
  return days + "  ·  " + src + (p.cutShort ? ", recording cut short" : "");
}

function shortDate(date) {
  const d = new Date(date + "T12:00:00");
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + (d.getFullYear() !== new Date().getFullYear() ? " '" + String(d.getFullYear()).slice(2) : "");
}

// A bar with rounded top corners only.
function barPath(x0, top, w, h, r) {
  return "M" + x0 + " " + (top + h) + "V" + (top + r) + "Q" + x0 + " " + top + " " + (x0 + r) + " " + top +
    "H" + (x0 + w - r) + "Q" + (x0 + w) + " " + top + " " + (x0 + w) + " " + (top + r) + "V" + (top + h) + "Z";
}

// About four round-numbered grid lines between min and max.
function niceTicks(min, max) {
  const raw = (max - min) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) out.push(t);
  return out;
}

// The same numbers as a list, newest first (for reading exact values, and for screen readers).
function numbersTable(points) {
  const box = el("details", "card numbers");
  box.append(el("summary", "card-title", "Show the numbers"));
  const table = el("table", "num-table");
  const head = el("tr");
  for (const h of ["", "Recovery", "Asleep", "HRV", "RHR", "Breathing"]) head.append(el("th", "", h));
  table.append(head);
  for (const p of [...points].reverse()) {
    if (p.source === "none") continue;
    const row = el("tr");
    row.append(
      el("td", "", shortDate(p.date) + (p.source === "app" ? " •" : "")),
      el("td", "", p.recovery === null ? "-" : Math.round(p.recovery) + "%"),
      el("td", "", p.asleepMin === null ? "-" : hoursMinutes(p.asleepMin)),
      el("td", "", p.hrv === null ? "-" : String(Math.round(p.hrv))),
      el("td", "", p.rhr === null ? "-" : String(Math.round(p.rhr))),
      el("td", "", p.breathing === null || p.breathing === undefined ? "-" : p.breathing.toFixed(1)),
    );
    table.append(row);
  }
  box.append(table, el("div", "note small", "• = worked out by this app. Others are Whoop's numbers."));
  return box;
}
