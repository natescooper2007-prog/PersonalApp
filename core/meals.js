// Meal plan rules: slots and their default times, Monday-to-Sunday weeks, and how a meal
// becomes a Google Calendar event on the "Meals" calendar (and an event becomes a meal).
// All dates and times are wall-clock times in the person's users.time_zone.
const { addDays, localDateTime, localDateTimeToInstant } = require("./time");

const SLOTS = ["breakfast", "lunch", "dinner", "snack"];
const SLOT_LABELS = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snack: "Snack" };
const DEFAULT_SLOTS = {
  breakfast: { on: true, time: "08:00", minutes: 30 },
  lunch: { on: true, time: "12:30", minutes: 45 },
  dinner: { on: true, time: "18:30", minutes: 60 },
  snack: { on: false, time: "15:30", minutes: 15 }
};
const MAX_NOTE = 1000;

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// Saved settings over the defaults, so a missing slot or field is never undefined.
function slotSettings(saved = {}) {
  return Object.fromEntries(SLOTS.map((slot) => [slot, { ...DEFAULT_SLOTS[slot], ...(saved?.[slot] || {}) }]));
}

function cleanSlots(input) {
  if (!input || typeof input !== "object") throw inputError("Choose the meal slots.");
  const out = {};
  for (const slot of SLOTS) {
    const value = input[slot] || {};
    const time = value.time ?? DEFAULT_SLOTS[slot].time;
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw inputError(`Enter a time for ${SLOT_LABELS[slot]}.`);
    const minutes = Number(value.minutes ?? DEFAULT_SLOTS[slot].minutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) throw inputError(`${SLOT_LABELS[slot]} lasts 5 to 240 minutes.`);
    out[slot] = { on: value.on !== false, time, minutes };
  }
  if (!SLOTS.some((slot) => out[slot].on)) throw inputError("Keep at least one meal slot.");
  return out;
}

function weekday(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 = Sunday
}

// The Monday of the week dateString is in.
function mondayOf(dateString) {
  return addDays(dateString, -((weekday(dateString) + 6) % 7));
}

function weekDates(monday) {
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

// "18:30" or "18:30:00" -> "18:30".
function hhmm(value) {
  return typeof value === "string" ? value.slice(0, 5) : null;
}

function mealTime(meal, slots) {
  return hhmm(meal.time_override) || slotSettings(slots)[meal.slot].time;
}

// ---- To Google ----

function formatServings(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isInteger(number) ? String(number) : String(Math.round(number * 100) / 100);
}

// The event for a meal. The meal's ID rides along in extendedProperties.private, so an event
// is always matched back to its meal (even after a sync token expires).
function eventBody(meal, { slots, timeZone, recipeUrl = null }) {
  const settings = slotSettings(slots)[meal.slot];
  const start = `${String(meal.local_date).slice(0, 10)}T${mealTime(meal, slots)}`;
  const startInstant = localDateTimeToInstant(timeZone, start);
  const end = localDateTime(timeZone, new Date(startInstant.getTime() + settings.minutes * 60_000));
  const servings = formatServings(meal.servings);
  const lines = [
    servings ? `${servings} serving${servings === "1" ? "" : "s"}` : null,
    meal.note ? meal.note : null,
    recipeUrl ? `Recipe: ${recipeUrl}` : null,
    "Planned in Personal Hub."
  ].filter(Boolean);
  return {
    summary: `${SLOT_LABELS[meal.slot]}: ${meal.title}`,
    description: lines.join("\n"),
    start: { dateTime: `${start}:00`, timeZone },
    end: { dateTime: `${end}:00`, timeZone },
    transparency: "transparent",
    extendedProperties: { private: { hubMealId: String(meal.id) } }
  };
}

// ---- From Google ----

function stripHtml(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .trim();
}

function minutesOf(time) {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

// An event on the Meals calendar -> { date, slot, timeOverride, title, note }, or { skip }.
// "Dinner: Butter chicken" picks the slot by its prefix; otherwise the slot whose default time
// is nearest (turned-on slots first).
function fromEvent(event, { slots, timeZone }) {
  if (event.recurrence || event.recurringEventId) return { skip: "recurring" };
  if (typeof event.start?.date === "string" || typeof event.start?.dateTime !== "string") return { skip: "all_day" };
  const start = new Date(event.start.dateTime);
  if (!Number.isFinite(start.getTime())) return { skip: "invalid" };
  const local = localDateTime(timeZone, start);
  const date = local.slice(0, 10);
  const time = local.slice(11, 16);
  const settings = slotSettings(slots);
  const summary = String(event.summary || "").trim();
  const prefix = /^(breakfast|lunch|dinner|snack)\s*[:\-–]\s*(.+)$/i.exec(summary);
  let slot;
  let title;
  if (prefix) {
    slot = prefix[1].toLowerCase();
    title = prefix[2].trim();
  } else {
    const candidates = SLOTS.filter((name) => settings[name].on);
    const pool = candidates.length ? candidates : SLOTS;
    slot = pool.reduce((best, name) =>
      Math.abs(minutesOf(settings[name].time) - minutesOf(time)) < Math.abs(minutesOf(settings[best].time) - minutesOf(time)) ? name : best, pool[0]);
    title = summary;
  }
  title = (title || "Meal").slice(0, 200);
  return {
    date,
    slot,
    timeOverride: time === settings[slot].time ? null : time,
    title,
    note: stripHtml(event.description).replace(/\n?Planned in Personal Hub\.\s*$/, "").slice(0, MAX_NOTE)
  };
}

module.exports = {
  DEFAULT_SLOTS,
  SLOTS,
  SLOT_LABELS,
  cleanSlots,
  eventBody,
  formatServings,
  fromEvent,
  hhmm,
  mealTime,
  mondayOf,
  slotSettings,
  weekDates
};
