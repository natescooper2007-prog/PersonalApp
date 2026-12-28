// Planned workouts (Plan Workouts → Plan workout): input rules, weekly repeats, Missed, the
// Oura match for "Mark done", and how a plan becomes a "Workouts" calendar event (and back).
// Dates and times are wall-clock values in the person's users.time_zone.
const { SPORTS } = require("../sections/workouts/manual");
const { categoryFor } = require("./garmin");
const { addDays, localDateTime, localDateTimeToInstant } = require("./time");

const INTENSITIES = ["easy", "moderate", "hard"];
const INTENSITY_LABELS = { easy: "Easy", moderate: "Moderate", hard: "Hard" };
const MAX_DURATION_SECONDS = 24 * 3600;
const MAX_DISTANCE_METERS = 1_000_000;
const MAX_REPEAT_DAYS = 366;
const MAX_WEEKS = 52;
// "Mark done" suggests an Oura workout of the same category this close to the planned start.
const MATCH_WINDOW_MS = 2 * 60 * 60 * 1000;
const DONE_MARK = "✓ ";
const DEFAULT_EVENT_MINUTES = 60;

const SPORT_BY_TYPE_KEY = new Map(SPORTS.map((sport) => [sport.typeKey, sport]));
// The word before ":" in an event title. Ours are written with the first column.
const EVENT_WORDS = {
  run: "Run", ride: "Ride", swim: "Swim", walk: "Walk", hike: "Hike", strength: "Strength",
  yoga: "Yoga", hiit: "HIIT", row: "Row", ski: "Ski", other: "Workout"
};
const WORD_TO_SPORT = {
  run: "run", running: "run", jog: "run", ride: "ride", bike: "ride", cycle: "ride", cycling: "ride",
  swim: "swim", swimming: "swim", walk: "walk", hike: "hike", strength: "strength", lift: "strength",
  gym: "strength", weights: "strength", yoga: "yoga", stretch: "yoga", mobility: "yoga", hiit: "hiit",
  row: "row", rowing: "row", ski: "ski", workout: "other", other: "other"
};

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// ISO weekday, 1 = Monday … 7 = Sunday.
function isoWeekday(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
}

function daysBetween(from, to) {
  const ms = (date) => Date.UTC(...date.split("-").map((part, index) => Number(part) - (index === 1 ? 1 : 0)));
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

function sportOf(typeKey) {
  return SPORT_BY_TYPE_KEY.get(typeKey) || SPORT_BY_TYPE_KEY.get("other");
}

// The workout fields of a plan (create, or edit with every field). Returns column values.
function parsePlanFields(body) {
  if (!body || typeof body !== "object") throw inputError("Send the workout details.");
  const sport = SPORT_BY_TYPE_KEY.get(body.typeKey);
  if (!sport) throw inputError("Choose a sport.");
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 120) throw inputError("Enter a title of 120 characters or fewer.");
  if (typeof body.startTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.startTime)) {
    throw inputError("Enter a start time.");
  }
  const duration = body.durationSeconds;
  if (!Number.isInteger(duration) || duration < 60 || duration > MAX_DURATION_SECONDS) {
    throw inputError("Enter a planned duration between 1 minute and 24 hours.");
  }
  let distance = null;
  if (body.targetDistanceMeters !== null && body.targetDistanceMeters !== undefined && body.targetDistanceMeters !== "") {
    const number = body.targetDistanceMeters;
    if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || number > MAX_DISTANCE_METERS) {
      throw inputError("Enter a valid target distance.");
    }
    distance = Math.round(number * 100) / 100;
  }
  if (!sport.distance) distance = null;
  const intensity = body.intensity === null || body.intensity === undefined || body.intensity === "" ? null : body.intensity;
  if (intensity !== null && !INTENSITIES.includes(intensity)) throw inputError("Intensity is easy, moderate or hard.");
  const notes = body.notes === undefined || body.notes === null ? "" : body.notes;
  if (typeof notes !== "string" || notes.length > 1000) throw inputError("Notes must be 1,000 characters or fewer.");
  return {
    type_key: sport.typeKey,
    category: categoryFor(sport.typeKey),
    title,
    start_time_local: body.startTime,
    duration_seconds: duration,
    target_distance_meters: distance,
    intensity,
    notes: notes.trim()
  };
}

function parseDate(value, label = "a date") {
  if (!validDate(value)) throw inputError(`Choose ${label}.`);
  return value;
}

// { weekdays: [2, 4], until: "YYYY-MM-DD" } or { weekdays, weeks: N } -> { weekdays, until }.
function parseRepeat(repeat, startDate) {
  if (repeat === null || repeat === undefined || repeat === false) return null;
  if (typeof repeat !== "object") throw inputError("Choose how it repeats.");
  const weekdays = Array.isArray(repeat.weekdays) ? [...new Set(repeat.weekdays)].sort() : [];
  if (!weekdays.length || weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw inputError("Pick the days it repeats on.");
  }
  let until;
  if (repeat.weeks !== undefined && repeat.weeks !== null) {
    if (!Number.isInteger(repeat.weeks) || repeat.weeks < 1 || repeat.weeks > MAX_WEEKS) {
      throw inputError(`Repeat for 1 to ${MAX_WEEKS} weeks.`);
    }
    until = addDays(startDate, repeat.weeks * 7 - 1);
  } else {
    until = parseDate(repeat.until, "when it stops repeating");
  }
  if (until < startDate) throw inputError("It has to stop repeating on or after the first day.");
  if (daysBetween(startDate, until) > MAX_REPEAT_DAYS) throw inputError("Repeats can run for up to a year.");
  return { weekdays, until };
}

// Every date from start to until (inclusive) on one of the weekdays.
function repeatDates(start, until, weekdays) {
  const days = new Set(weekdays.map(Number));
  const out = [];
  for (let date = start; date <= until; date = addDays(date, 1)) {
    if (days.has(isoWeekday(date))) out.push(date);
  }
  return out;
}

// Done only while a workout is linked (deleting that workout makes it planned again).
function planState(row, today) {
  const done = row.status === "done" && Boolean(row.done_manual_id || row.done_oura_id);
  if (done) return "done";
  return String(row.local_date).slice(0, 10) < today ? "missed" : "planned";
}

function hhmm(value) {
  return typeof value === "string" ? value.slice(0, 5) : null;
}

// The Oura workout "Mark done" offers to link: same category, same day, starting within two
// hours of the planned time, and not linked to another plan. Closest first.
function ouraMatch(plan, ouraRows, timeZone) {
  const planned = localDateTimeToInstant(timeZone, `${String(plan.local_date).slice(0, 10)}T${hhmm(plan.start_time_local)}`).getTime();
  const candidates = ouraRows
    .filter((row) => row.category === plan.category && String(row.local_date).slice(0, 10) === String(plan.local_date).slice(0, 10))
    .map((row) => ({ row, gap: Math.abs(new Date(row.start_time).getTime() - planned) }))
    .filter(({ gap }) => gap <= MATCH_WINDOW_MS)
    .sort((a, b) => a.gap - b.gap);
  return candidates[0]?.row || null;
}

// ---- To Google ----

function distanceText(meters) {
  const km = Math.round((Number(meters) / 1000) * 100) / 100;
  return `${km} km`;
}

// Busy (opaque); the plan's ID rides along in extendedProperties.private.
function eventBody(plan, { timeZone, markDone = true, today = null }) {
  const sport = sportOf(plan.type_key);
  const date = String(plan.local_date).slice(0, 10);
  const start = `${date}T${hhmm(plan.start_time_local)}`;
  const end = localDateTime(timeZone, new Date(localDateTimeToInstant(timeZone, start).getTime() + Number(plan.duration_seconds) * 1000));
  const done = today ? planState(plan, today) === "done" : plan.status === "done";
  const lines = [
    plan.intensity ? `Intensity: ${INTENSITY_LABELS[plan.intensity]}` : null,
    plan.target_distance_meters !== null && plan.target_distance_meters !== undefined ? `Target: ${distanceText(plan.target_distance_meters)}` : null,
    plan.notes ? plan.notes : null,
    "Planned in Personal Hub."
  ].filter(Boolean);
  return {
    summary: `${done && markDone ? DONE_MARK : ""}${EVENT_WORDS[sport.id]}: ${plan.title}`,
    description: lines.join("\n"),
    start: { dateTime: `${start}:00`, timeZone },
    end: { dateTime: `${end.slice(0, 16)}:00`, timeZone },
    transparency: "opaque",
    extendedProperties: { private: { hubPlanId: String(plan.id) } }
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

// The description we write, read back: intensity and target lines, the rest is notes.
function readDescription(description) {
  let intensity = null;
  let target = null;
  const notes = [];
  for (const line of stripHtml(description).split("\n")) {
    const trimmed = line.trim();
    const intensityLine = /^intensity:\s*(easy|moderate|hard)\s*$/i.exec(trimmed);
    const targetLine = /^target:\s*(\d+(?:\.\d+)?)\s*km\s*$/i.exec(trimmed);
    if (intensityLine) intensity = intensityLine[1].toLowerCase();
    else if (targetLine) target = Math.round(Number(targetLine[1]) * 1000 * 100) / 100;
    else if (trimmed !== "Planned in Personal Hub.") notes.push(line);
  }
  return { intensity, target, notes: notes.join("\n").trim().slice(0, 1000) };
}

// A Workouts-calendar event -> plan fields, or { skip }. "Run: Tempo 5k" picks the sport by
// its first word (else Other); a leading "✓ " (our done mark) is ignored.
function fromEvent(event, { timeZone }) {
  if (event.recurrence || event.recurringEventId) return { skip: "recurring" };
  if (typeof event.start?.date === "string" || typeof event.start?.dateTime !== "string") return { skip: "all_day" };
  const start = new Date(event.start.dateTime);
  if (!Number.isFinite(start.getTime())) return { skip: "invalid" };
  const endTime = new Date(event.end?.dateTime || NaN).getTime();
  const minutes = Number.isFinite(endTime) && endTime > start.getTime()
    ? Math.min(Math.round((endTime - start.getTime()) / 60000), MAX_DURATION_SECONDS / 60)
    : DEFAULT_EVENT_MINUTES;
  const local = localDateTime(timeZone, start);
  let summary = String(event.summary || "").trim();
  if (summary.startsWith(DONE_MARK.trim())) summary = summary.slice(DONE_MARK.trim().length).trim();
  const prefix = /^([A-Za-z]+)(?:\s*\/\s*[A-Za-z]+)?\s*[:\-–]\s*(.+)$/.exec(summary);
  const word = prefix ? WORD_TO_SPORT[prefix[1].toLowerCase()] : null;
  const alone = WORD_TO_SPORT[summary.toLowerCase()];
  const sportId = word || alone || "other";
  const sport = SPORTS.find((entry) => entry.id === sportId);
  const title = (word ? prefix[2].trim() : summary) || EVENT_WORDS[sportId];
  const description = readDescription(event.description);
  return {
    date: local.slice(0, 10),
    startTime: local.slice(11, 16),
    fields: {
      type_key: sport.typeKey,
      category: categoryFor(sport.typeKey),
      title: title.slice(0, 120),
      duration_seconds: Math.max(60, minutes * 60),
      target_distance_meters: sport.distance ? description.target : null,
      intensity: description.intensity,
      notes: description.notes
    }
  };
}

module.exports = {
  DONE_MARK,
  EVENT_WORDS,
  INTENSITIES,
  INTENSITY_LABELS,
  eventBody,
  fromEvent,
  hhmm,
  isoWeekday,
  ouraMatch,
  parseDate,
  parsePlanFields,
  parseRepeat,
  planState,
  repeatDates,
  validDate
};
