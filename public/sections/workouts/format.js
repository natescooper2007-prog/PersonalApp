// Formatting and icon helpers shared by the Workouts page, calendar and Log workout page.
import { speedLabel } from "./pace.js";

export const CATEGORY_LABELS = {
  strength: "Strength",
  stretch: "Stretch",
  run: "Run",
  ride: "Ride",
  swim: "Swim",
  multisport: "Multisport",
  other: "Other"
};

export const SOURCE_LABELS = {
  garmin: "Garmin",
  "quick-log": "Quick log",
  manual: "Manual",
  oura: "Oura"
};

const TYPE_ICONS = [
  [/^(walking|casual_walking|speed_walking)$/, "walk"],
  [/^hiking$/, "hike"],
  [/^hiit$/, "hiit"],
  [/rowing/, "row"],
  [/ski/, "ski"],
  [/^yoga$/, "yoga"],
  [/^(mobility|pilates)$/, "stretch"]
];
const CATEGORY_ICONS = {
  strength: "strength",
  stretch: "stretch",
  run: "run",
  ride: "ride",
  swim: "swim",
  multisport: "multisport",
  other: "other"
};

// Icon for a calendar entry: the quick-log kind, then the sport, then the category.
export function entryIcon(entry) {
  if (entry.source === "quick-log") return entry.kind;
  const typeKey = entry.typeKey || "";
  for (const [pattern, name] of TYPE_ICONS) if (pattern.test(typeKey)) return name;
  return CATEGORY_ICONS[entry.category] || "other";
}

export function durationLabel(seconds) {
  const total = Math.round(Number(seconds) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes} min`;
  return `${total} s`;
}

export function distanceLabel(meters) {
  const kilometers = Number(meters || 0) / 1000;
  if (kilometers <= 0) return null;
  return `${kilometers >= 100 ? kilometers.toFixed(0) : kilometers.toFixed(1)} km`;
}

export function elevationLabel(meters) {
  return meters === null || meters === undefined ? null : `${Math.round(meters)} m gain`;
}

// "2026-12-10T17:17:47" (a wall-clock time from the server) → "5:17 PM".
// Formatted as UTC so the browser's own zone can't shift it.
export function clockLabel(localDateTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(localDateTime || "");
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, month - 1, day, hour, minute)));
}

// time · distance · duration · speed · elevation, skipping what an entry doesn't have.
// Speed only for runs, rides and swims with a distance and a duration.
export function entryStats(entry) {
  return [
    clockLabel(entry.startTimeLocal),
    distanceLabel(entry.distanceMeters),
    entry.durationSeconds ? durationLabel(entry.durationSeconds) : null,
    speedLabel(entry.typeKey, entry.distanceMeters, entry.durationSeconds),
    elevationLabel(entry.elevationGainMeters)
  ].filter(Boolean);
}

// "2026-12" → "December 2026".
export function monthLabel(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, monthNumber - 1, 1)));
}

export function shiftMonth(month, delta) {
  const [year, monthNumber] = month.split("-").map(Number);
  const date = new Date(Date.UTC(year, monthNumber - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function isDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
