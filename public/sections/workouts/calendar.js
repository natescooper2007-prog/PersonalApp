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

function dayLabel(date, categories, isToday) {
  const [year, month, day] = date.split("-").map(Number);
  const formatted = new Intl.DateTimeFormat(undefined, {
    weekday: "long", month: "long", day: "numeric", timeZone: "UTC"
  }).format(new Date(Date.UTC(year, month - 1, day)));
  const what = categories.length
    ? categories.map((category) => CATEGORY_LABELS[category]).join(", ")
    : "no workouts";
  return `${formatted}${isToday ? ", today" : ""}: ${what}`;
}

function dots(categories) {
  if (!categories.length) return el("span", { class: "wk-cal-dots", "aria-hidden": "true" });
  const shown = categories.length > MAX_DOTS ? categories.slice(0, MAX_DOTS - 1) : categories;
  return el("span", { class: "wk-cal-dots", "aria-hidden": "true" },
    shown.map((category) => el("span", { class: `wk-dot cat-${category}` })),
    categories.length > MAX_DOTS ? el("span", { class: "wk-dot-more" }, "+") : null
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
    const isToday = date === todayDate;
    const isSelected = date === selectedDate;
    cells.push(el("button", {
      type: "button",
      class: `wk-cal-day${isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}`,
      "aria-pressed": String(isSelected),
      "aria-label": dayLabel(date, categories, isToday),
      "data-date": date,
      onclick: () => onSelect(date)
    },
      el("span", { class: "wk-cal-number" }, String(day)),
      dots(categories)
    ));
  }

  return el("div", { class: "wk-cal-grid", role: "group", "aria-label": "Days" },
    WEEKDAYS.map((letter, index) =>
      el("span", { class: "wk-cal-weekday", "aria-hidden": "true", title: WEEKDAY_NAMES[index] }, letter)
    ),
    cells
  );
}

export function categoryLegend() {
  return el("ul", { class: "wk-cal-legend", "aria-label": "Colors" },
    Object.entries(CATEGORY_LABELS).map(([category, label]) =>
      el("li", {}, el("span", { class: `wk-dot cat-${category}`, "aria-hidden": "true" }), label)
    )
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
