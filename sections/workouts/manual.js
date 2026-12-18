// Manual workouts (the "Log workout" page): the sport picker and input validation.
// Each sport stores one of Garmin's activity type keys, and its category comes from the
// same mapping as Garmin activities (core/garmin.js), so both kinds are treated alike.

const { categoryFor } = require("../../core/garmin");
const { localDateTimeToInstant } = require("../../core/time");

// Order = order of the tiles on the Log workout page.
const SPORTS = [
  { id: "run", label: "Run", typeKey: "running", distance: true, elevation: true },
  { id: "ride", label: "Ride", typeKey: "cycling", distance: true, elevation: true },
  { id: "swim", label: "Swim", typeKey: "swimming", distance: true, elevation: false },
  { id: "walk", label: "Walk", typeKey: "walking", distance: true, elevation: false },
  { id: "hike", label: "Hike", typeKey: "hiking", distance: true, elevation: true },
  { id: "strength", label: "Strength", typeKey: "strength_training", distance: false, elevation: false },
  { id: "yoga", label: "Yoga / stretch", typeKey: "yoga", distance: false, elevation: false },
  { id: "hiit", label: "HIIT", typeKey: "hiit", distance: false, elevation: false },
  { id: "row", label: "Row", typeKey: "indoor_rowing", distance: true, elevation: false },
  { id: "ski", label: "Ski", typeKey: "resort_skiing", distance: true, elevation: true },
  { id: "other", label: "Other", typeKey: "other", distance: false, elevation: false }
];
const SPORT_BY_TYPE_KEY = new Map(SPORTS.map((sport) => [sport.typeKey, sport]));

const MAX_DURATION_SECONDS = 99 * 3600 + 59 * 60 + 59;
const MAX_DISTANCE_METERS = 1_000_000;
const MAX_ELEVATION_METERS = 20_000;

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function optionalNumber(value, { max, label, integer = false }) {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(number) || number < 0 || number > max || (integer && !Number.isInteger(number))) {
    throw inputError(`Enter a valid ${label}.`);
  }
  return Math.round(number * 100) / 100;
}

// Validates a create or edit request. Returns the row values for manual_workouts.
function parseManualWorkout(body, timeZone) {
  if (!body || typeof body !== "object") throw inputError("Send the workout details.");
  const sport = SPORT_BY_TYPE_KEY.get(body.typeKey);
  if (!sport) throw inputError("Choose a sport.");

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 120) throw inputError("Enter a title of 120 characters or fewer.");

  if (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
      typeof body.startTime !== "string" || !/^\d{2}:\d{2}$/.test(body.startTime)) {
    throw inputError("Enter a valid date and start time.");
  }
  let startTime;
  try {
    startTime = localDateTimeToInstant(timeZone, `${body.date}T${body.startTime}`);
  } catch {
    // Invalid dates, and times skipped by a daylight-saving change.
    throw inputError("Enter a valid date and start time.");
  }

  const duration = body.durationSeconds;
  if (!Number.isInteger(duration) || duration < 1 || duration > MAX_DURATION_SECONDS) {
    throw inputError("Enter a duration between 0:00:01 and 99:59:59.");
  }

  const distanceMeters = sport.distance
    ? optionalNumber(body.distanceMeters, { max: MAX_DISTANCE_METERS, label: "distance" })
    : null;
  const elevationGainMeters = sport.elevation
    ? optionalNumber(body.elevationGainMeters, { max: MAX_ELEVATION_METERS, label: "elevation gain" })
    : null;

  let effort = null;
  if (body.effort !== null && body.effort !== undefined) {
    if (!Number.isInteger(body.effort) || body.effort < 1 || body.effort > 10) {
      throw inputError("Effort must be a whole number from 1 to 10.");
    }
    effort = body.effort;
  }

  const notes = body.notes === undefined || body.notes === null ? "" : body.notes;
  if (typeof notes !== "string" || notes.length > 1000) {
    throw inputError("Notes must be 1,000 characters or fewer.");
  }

  return {
    typeKey: sport.typeKey,
    category: categoryFor(sport.typeKey),
    title,
    startTime: startTime.toISOString(),
    startTimeLocal: `${body.date} ${body.startTime}:00`,
    localDate: body.date,
    durationSeconds: duration,
    distanceMeters,
    elevationGainMeters,
    effort,
    notes: notes.trim()
  };
}

module.exports = {
  SPORTS,
  parseManualWorkout
};
