// Month grid for the Workouts history. Weeks start on Sunday. Every date is a
// "YYYY-MM-DD" string from the server, so the browser's clock and zone never matter.
import { el } from "../../js/ui.js";
import { CATEGORY_LABELS } from "./format.js";

const WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MAX_DOTS = 4;

function pad(number) {
  return String(number).padStart(2, "0");
}

function dayLabel(date, categories, isToday, planned = []) {
  const [year, month, day] = date.split("-").map(Number);
  const formatted = new Intl.DateTimeFormat(undefined, {
    weekday: "long", month: "long", day: "numeric", timeZone: "UTC"
  }).format(new Date(Date.UTC(year, month - 1, day)));
  const what = categories.length
    ? categories.map((category) => CATEGORY_LABELS[category]).join(", ")
    : "no workouts";
  const plans = planned.filter((plan) => plan.state !== "done");
  const planText = plans.length
    ? `; planned: ${plans.map((plan) => `${CATEGORY_LABELS[plan.category]}${plan.state === "missed" ? " (missed)" : ""}`).join(", ")}`
    : "";
  return `${formatted}${isToday ? ", today" : ""}: ${what}${planText}`;
}

// Filled dots: workouts done. Outlined: planned (muted when missed). Done plans show as their
// workout's filled dot.
function dots(categories, planned = []) {
  const marks = [
    ...categories.map((category) => `wk-dot cat-${category}`),
    ...planned.filter((plan) => plan.state !== "done")
      .map((plan) => `wk-dot wk-dot-planned cat-${plan.category}${plan.state === "missed" ? " is-missed" : ""}`)
  ];
  if (!marks.length) return el("span", { class: "wk-cal-dots", "aria-hidden": "true" });
  const shown = marks.length > MAX_DOTS ? marks.slice(0, MAX_DOTS - 1) : marks;
  return el("span", { class: "wk-cal-dots", "aria-hidden": "true" },
    shown.map((className) => el("span", { class: className })),
    marks.length > MAX_DOTS ? el("span", { class: "wk-dot-more" }, "+") : null
  );
}

// days: { "YYYY-MM-DD": { categories: [...] } } for this month (may be empty while loading).
export function calendarGrid({ month, todayDate, selectedDate, days = {}, onSelect }) {
  const [year, monthNumber] = month.split("-").map(Number);
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();

  const cells = [];
  for (let blank = 0; blank < firstWeekday; blank += 1) {
    cells.push(el("span", { class: "wk-cal-blank", "aria-hidden": "true" }));
  }
  for (let day = 1; day <= dayCount; day += 1) {
    const date = `${month}-${pad(day)}`;
    const categories = days[date]?.categories || [];
    const planned = days[date]?.planned || [];
    const isToday = date === todayDate;
    const isSelected = date === selectedDate;
    cells.push(el("button", {
      type: "button",
      class: `wk-cal-day${isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}`,
      "aria-pressed": String(isSelected),
      "aria-label": dayLabel(date, categories, isToday, planned),
      "data-date": date,
      onclick: () => onSelect(date)
    },
      el("span", { class: "wk-cal-number" }, String(day)),
      dots(categories, planned)
    ));
  }

  return el("div", { class: "wk-cal-grid", role: "group", "aria-label": "Days" },
    WEEKDAYS.map((letter, index) =>
      el("span", { class: "wk-cal-weekday", "aria-hidden": "true", title: WEEKDAY_NAMES[index] }, letter)
    ),
    cells
  );
}

export function categoryLegend({ planned = false } = {}) {
  return el("ul", { class: "wk-cal-legend", "aria-label": "Colors" },
    Object.entries(CATEGORY_LABELS).map(([category, label]) =>
      el("li", {}, el("span", { class: `wk-dot cat-${category}`, "aria-hidden": "true" }), label)
    ),
    planned ? el("li", { class: "wk-legend-planned" }, el("span", { class: "wk-dot wk-dot-planned", "aria-hidden": "true" }), "Planned") : null
  );
}

// Calls onSwipe(+1) for a left swipe (next month) and onSwipe(-1) for a right swipe.
export function addSwipe(element, onSwipe) {
  let start = null;
  element.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse") return;
    start = { x: event.clientX, y: event.clientY };
  });
  element.addEventListener("pointercancel", () => { start = null; });
  element.addEventListener("pointerup", (event) => {
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    start = null;
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) onSwipe(dx < 0 ? 1 : -1);
  });
}
