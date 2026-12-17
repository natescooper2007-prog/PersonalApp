// Server-side calendar math in the user's own time zone (users.time_zone).
// Every "today", "this week" or "resets at midnight" in the app must come from here,
// never from the browser's clock or the server's local zone.

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.length === 0) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

function zonedParts(timeZone, instant) {
  const parts = {};
  for (const { type, value } of formatterFor(timeZone).formatToParts(instant)) {
    if (type !== "literal") parts[type] = Number(value);
  }
  return parts;
}

// Milliseconds the zone is ahead of UTC at that instant (e.g. -5h for Toronto in winter).
function offsetMs(timeZone, instant) {
  const p = zonedParts(timeZone, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

function pad(number) {
  return String(number).padStart(2, "0");
}

// "YYYY-MM-DD" for the calendar day it is in timeZone at that instant.
function localDate(timeZone, instant = new Date()) {
  const p = zonedParts(timeZone, instant);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function validDateParts(dateString) {
  const [year, month, day] = parseDate(dateString);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid date: ${dateString}`);
  }
  return [year, month, day];
}

function parseDate(dateString) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateString);
  if (!match) throw new Error(`Invalid date: ${dateString}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function localDateTimeToInstant(timeZone, localDateTime) {
  if (typeof localDateTime !== "string") throw new Error("A local date and time are required.");
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(localDateTime);
  if (!match) throw new Error("Use a valid local date and time.");
  const [, dateString, hourString, minuteString] = match;
  const [year, month, day] = validDateParts(dateString);
  const hour = Number(hourString);
  const minute = Number(minuteString);
  if (hour > 23 || minute > 59) throw new Error("Use a valid local date and time.");
  const wallClock = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set();
  for (let delta = -36; delta <= 36; delta += 6) {
    offsets.add(offsetMs(timeZone, new Date(wallClock + delta * 60 * 60 * 1000)));
  }
  const matches = [...offsets]
    .map((offset) => new Date(wallClock - offset))
    .filter((instant) => {
      const parts = zonedParts(timeZone, instant);
      return parts.year === year && parts.month === month && parts.day === day &&
        parts.hour === hour && parts.minute === minute;
    })
    .sort((left, right) => left - right);
  if (matches.length === 0) {
    throw new Error("That local time does not exist because the clock changes for daylight saving time.");
  }
  return matches[0];
}

function localDateTime(timeZone, instant) {
  const parts = zonedParts(timeZone, instant);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

function addDays(dateString, days) {
  const [year, month, day] = parseDate(dateString);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

// The UTC instant when dateString begins (local midnight) in timeZone. DST-safe.
function startOfLocalDay(timeZone, dateString) {
  const [year, month, day] = parseDate(dateString);
  const wallClock = Date.UTC(year, month - 1, day);
  const firstGuess = wallClock - offsetMs(timeZone, new Date(wallClock));
  return new Date(wallClock - offsetMs(timeZone, new Date(firstGuess)));
}

// Today in the user's zone, plus the UTC instants where it starts and ends.
function today(timeZone, instant = new Date()) {
  const date = localDate(timeZone, instant);
  return {
    date,
    start: startOfLocalDay(timeZone, date),
    end: startOfLocalDay(timeZone, addDays(date, 1))
  };
}

module.exports = {
  isValidTimeZone,
  localDate,
  localDateTime,
  localDateTimeToInstant,
  addDays,
  startOfLocalDay,
  today
};
