// The "Review" card on the Trends tab: one quarter or year at a time, with arrows to go back,
// compared with the period before and (for a quarter) the same quarter a year earlier.
// The numbers come from metrics/review.js.

import {
  reviewDays, reviewWorkouts, allPeriods, highlights, compare, describeChange, formatValue,
  shiftPeriod, periodShort, METRICS,
} from "./metrics/review.js?v=5459268";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let kind = localStorage.getItem("review-kind") || "quarter";
let shownKey = null; // null = the newest period

// exportRows, appNights, appWorkouts: straight from storage. today: "YYYY-MM-DD".
export function renderReview(container, exportRows, appNights, appWorkouts, today) {
  const days = reviewDays(exportRows, appNights);
  const workouts = reviewWorkouts(exportRows, appWorkouts);
  draw(container, days, workouts, today);
}

function draw(container, days, workouts, today) {
  container.replaceChildren();
  const card = el("section", "card review");
  container.append(card);
  card.append(el("div", "card-title", "Review"));

  const periods = allPeriods(kind, days, workouts, today);
  if (!periods.length) {
    card.append(el("div", "muted", "Nothing yet. Import your Whoop history (More tab) or wear the strap and Sync."));
    return;
  }
  const keys = periods.map((p) => p.key);
  if (!keys.includes(shownKey) || kindOfKey(shownKey) !== kind) shownKey = keys[keys.length - 1];
  const redraw = () => draw(container, days, workouts, today);

  // Quarter | Year
  const picker = el("div", "range-picker two");
  for (const [k, label] of [["quarter", "Quarter"], ["year", "Year"]]) {
    const b = el("button", k === kind ? "active" : "", label);
    b.addEventListener("click", () => {
      kind = k;
      localStorage.setItem("review-kind", k);
      shownKey = null;
      redraw();
    });
    picker.append(b);
  }
  card.append(picker);

  // ‹ Oct–Dec 2026 (so far) ›
  const index = keys.indexOf(shownKey);
  const p = periods[index];
  const nav = el("div", "review-nav");
  const back = el("button", "", "‹");
  back.setAttribute("aria-label", "Earlier " + kind);
  back.disabled = index === 0;
  back.addEventListener("click", () => ((shownKey = keys[index - 1]), redraw()));
  const next = el("button", "", "›");
  next.setAttribute("aria-label", "Later " + kind);
  next.disabled = index === keys.length - 1;
  next.addEventListener("click", () => ((shownKey = keys[index + 1]), redraw()));
  nav.append(back, el("div", "review-period", p.label + (p.soFar ? " (so far)" : "")), next);
  card.append(nav);

  const from = p.sources.length === 2 ? "your Whoop export and this app" : p.sources[0] === "app" ? "this app" : "your Whoop export";
  card.append(el("div", "muted small", p.days + " days with data" + (p.days ? ", from " + from : "")));

  if (!p.enough) {
    card.append(el("p", "muted", "Not enough data for this " + kind + " to say much (" + p.days + " days)."));
    return;
  }

  // Highlights
  const notes = highlights(p, periods);
  if (notes.length) {
    const list = el("ul", "review-highlights");
    for (const n of notes) list.append(el("li", "", n));
    card.append(list);
  }

  // Table: this period, vs the one before, vs a year earlier (quarters only)
  const before = periods.find((x) => x.key === shiftPeriod(p.key, -1));
  const yearAgo = kind === "quarter" ? periods.find((x) => x.key === shiftPeriod(p.key, -4)) : null;
  const vsBefore = compare(p, before);
  const vsYear = compare(p, yearAgo);
  const table = el("table", "review-table");
  const head = el("tr");
  head.append(el("th", "", ""), el("th", "", "Average"), el("th", "", "vs " + (before ? periodShort(before.key) : "before")));
  if (kind === "quarter") head.append(el("th", "", "vs " + periodShort(shiftPeriod(p.key, -4))));
  table.append(head);
  for (const m of METRICS) {
    const row = el("tr");
    row.append(el("td", "", m.name), el("td", "num", formatValue(m.key, p[m.key])));
    row.append(changeCell(m.key, vsBefore[m.key]));
    if (kind === "quarter") row.append(changeCell(m.key, vsYear[m.key]));
    table.append(row);
  }
  card.append(table);

  // Recovery days and workouts
  const z = p.zones;
  card.append(el("div", "small review-line", "Recovery days: " + z.green + " green · " + z.yellow + " yellow · " + z.red + " red"));
  const top = p.topTypes.map((t) => t.type + " " + t.count).join(", ");
  card.append(el("div", "small review-line",
    "Workouts: " + p.workouts + " (" + Math.round(p.workoutHours) + " h)" + (top ? " · " + top : "")));

  const notesBelow = el("details", "small muted");
  notesBelow.append(el("summary", "", "How this is worked out"));
  notesBelow.append(el("p", "", "Averages over the days that have each number. Before mid-December 2026 they are Whoop's own numbers from your export; after that, this app's. Bedtime spread is how much your bedtime usually moves from its average (smaller = steadier)."));
  if (p.strainDays < p.days) {
    notesBelow.append(el("p", "", "Day strain is from " + p.strainDays + " of " + p.days + " days: the app doesn't keep its all-day strain per day yet."));
  }
  notesBelow.append(el("p", "", "Highlights are simple rules: the best or worst " + kind + " since you started or in a while, or a clear change from the one before. A wellness summary, not medical advice."));
  card.append(notesBelow);
}

function changeCell(key, d) {
  const c = describeChange(key, d);
  const cell = el("td", "num " + (!c || c.good === null ? "muted" : c.good ? "good" : "bad"), c ? c.text : "--");
  return cell;
}

function kindOfKey(key) {
  return key && key.includes("-Q") ? "quarter" : "year";
}


