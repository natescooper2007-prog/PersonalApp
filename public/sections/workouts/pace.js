// Speed for runs, rides and swims: min/km for a run, km/h for a ride, min/100 m
// for a swim. Distance + speed gives the time, distance + time gives the speed,
// and speed + time gives the distance. No imports, so tests can load it too.

// A sport type key (Garmin's or a manual workout's) -> "run" | "ride" | "swim" | null.
// Walks, hikes, rows and skis have no speed.
export function speedKind(typeKey) {
  const key = String(typeKey || "");
  if (/swim/.test(key)) return "swim";
  if (/running/.test(key)) return "run";
  if (/cycling|biking|ride/.test(key)) return "ride";
  return null;
}

export const SPEED_UNITS = { run: "min/km", ride: "km/h", swim: "/100 m" };
export const SPEED_PLACEHOLDERS = { run: "5:30", ride: "28.5", swim: "1:55" };

// "5:30" or "5" (minutes) -> seconds; NaN when it isn't a time.
function parseMinutes(text) {
  const match = /^(\d{1,3})(?::(\d{1,2}))?$/.exec(text);
  if (!match || (match[2] !== undefined && Number(match[2]) > 59)) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2] || 0);
}

// Seconds -> "5:07"
function minutesText(seconds) {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// What was typed -> meters per second; null when empty, NaN when not valid.
export function parseSpeed(kind, text) {
  const value = String(text ?? "").trim().replace(",", ".");
  if (!value) return null;
  if (kind === "ride") {
    if (!/^\d+(\.\d+)?$/.test(value)) return Number.NaN;
    const kmh = Number(value);
    return kmh > 0 ? kmh / 3.6 : Number.NaN;
  }
  const seconds = parseMinutes(value);
  if (!(seconds > 0)) return Number.NaN;
  return (kind === "swim" ? 100 : 1000) / seconds;
}

// Meters per second -> the text for the speed field ("5:30", "28.5", "1:55").
export function speedText(kind, metersPerSecond) {
  if (!(metersPerSecond > 0) || !Number.isFinite(metersPerSecond)) return "";
  if (kind === "ride") return String(Math.round(metersPerSecond * 3.6 * 10) / 10);
  return minutesText((kind === "swim" ? 100 : 1000) / metersPerSecond);
}

// "5:30 /km", "28.5 km/h", "1:55 /100 m" for a finished workout, or null.
export function speedLabel(typeKey, distanceMeters, durationSeconds) {
  const kind = speedKind(typeKey);
  const meters = Number(distanceMeters);
  const seconds = Number(durationSeconds);
  if (!kind || !(meters > 0) || !(seconds > 0)) return null;
  const text = speedText(kind, meters / seconds);
  return kind === "ride" ? `${text} km/h` : `${text} /${kind === "swim" ? "100 m" : "km"}`;
}

const FIELDS = ["meters", "seconds", "speed"];

// Works out the third field after you type in `edited` ("meters" | "seconds" | "speed").
// values: numbers (speed in m/s), null when empty. A distance you have is always kept:
//   time or speed typed, with a distance -> the other one follows;
//   time or speed typed, no distance     -> the distance, from the two;
//   distance typed -> time follows, unless you typed the time more recently than the
//   speed (`previous`), then the speed follows.
// -> { field, value } or null when there isn't enough to work with.
export function solve(values, edited, previous = null) {
  const has = (field) => values[field] > 0;
  if (!FIELDS.includes(edited) || !has(edited)) return null;
  let keep;
  if (edited === "meters") keep = previous === "seconds" && has("seconds") ? "seconds" : has("speed") ? "speed" : has("seconds") ? "seconds" : null;
  else keep = has("meters") ? "meters" : [edited === "seconds" ? "speed" : "seconds"].find(has);
  if (!keep) return null;
  const target = FIELDS.find((field) => field !== edited && field !== keep);
  const { meters, seconds, speed } = values;
  if (target === "seconds") return { field: "seconds", value: Math.round(meters / speed) };
  if (target === "speed") return { field: "speed", value: meters / seconds };
  return { field: "meters", value: Math.round(speed * seconds * 100) / 100 };
}
