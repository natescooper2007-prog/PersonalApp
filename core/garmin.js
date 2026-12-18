// Garmin Connect Personal API client: one person's own account, read-only.
//
// Based on Garmin's Personal API FAQ and its official client
// (github.com/garmin/connect-personal-api-python):
// - POST {BASE}/personalapitoken-service/personal-api/personal-api-key/token with
//   "Authorization: ApiKey <key>" returns a bearer token as plain text (a JWT, valid 24 hours,
//   no refresh tokens). Data calls send "Authorization: Bearer <token>".
// - Activity summaries: GET /activitylist-service/activities/search/activities
//   ?start&limit&startDate=YYYY-MM-DD (inclusive, newest first). Units: meters and seconds.
//
// The API key never leaves this module: it is not logged, not put in error messages and not
// sent to the browser. Error messages are written here, never copied from Garmin's responses.

const BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const SEARCH_PATH = "/activitylist-service/activities/search/activities";
const TYPES_PATH = "/activity-service/activity/activityTypes/simple";
const REQUEST_TIMEOUT_MS = 20_000;
// Like Garmin's own client: get a new token once less than an hour of its 24 hours is left.
const TOKEN_REFRESH_WINDOW_MS = 60 * 60 * 1000;
const TYPES_TTL_MS = 48 * 60 * 60 * 1000;

const MESSAGES = {
  key_invalid: "Garmin key invalid or expired.",
  unavailable: "Garmin is unavailable right now. Try again later.",
  not_configured: "Garmin is not set up. Add GARMIN_API_KEY to the server environment."
};

class GarminError extends Error {
  constructor(code, { status, httpStatus } = {}) {
    super(MESSAGES[code] || MESSAGES.unavailable);
    this.name = "GarminError";
    this.code = code;
    // HTTP status for this app's API response.
    this.status = status || (code === "not_configured" ? 503 : 502);
    // Status Garmin answered with, if any (safe to log).
    if (httpStatus) this.httpStatus = httpStatus;
  }
}

// ---- Activity normalization ----

const DIRECT_CATEGORIES = new Map([
  ["strength_training", "strength"],
  ["yoga", "stretch"],
  ["mobility", "stretch"],
  ["pilates", "stretch"],
  ["multi_sport", "multisport"]
]);
const PARENT_CATEGORIES = new Map([
  ["running", "run"],
  ["cycling", "ride"],
  ["swimming", "swim"]
]);

// parentOf: Map of type key -> parent type key, from activityTypes/simple.
function categoryFor(typeKey, parentOf = new Map()) {
  if (DIRECT_CATEGORIES.has(typeKey)) return DIRECT_CATEGORIES.get(typeKey);
  if (PARENT_CATEGORIES.has(typeKey)) return PARENT_CATEGORIES.get(typeKey);
  const parent = parentOf.get(typeKey);
  if (parent && PARENT_CATEGORIES.has(parent)) return PARENT_CATEGORIES.get(parent);
  return "other";
}

function parentMap(activityTypes) {
  const parentOf = new Map();
  if (!Array.isArray(activityTypes)) return parentOf;
  for (const type of activityTypes) {
    if (type && typeof type.key === "string" && typeof type.parent === "string") {
      parentOf.set(type.key, type.parent);
    }
  }
  return parentOf;
}

// Garmin writes times as "YYYY-MM-DD HH:MM:SS" (optionally with fractional seconds).
function parseGarminDateTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return { date, wallClock: `${date} ${match[4]}:${match[5]}:${match[6]}`, utcMs: utc };
}

function nonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function typeLabel(typeKey) {
  const words = typeKey.replace(/_v\d+$/, "").replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Garmin activity";
}

// Returns a row for garmin_activities, or null when the summary is unusable.
function normalizeActivity(activity, parentOf) {
  const id = activity?.activityId;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const typeKey = activity.activityType?.typeKey;
  if (typeof typeKey !== "string" || !typeKey || typeKey.length > 100) return null;
  const gmt = parseGarminDateTime(activity.startTimeGMT);
  const local = parseGarminDateTime(activity.startTimeLocal);
  if (!gmt || !local) return null;

  const name = typeof activity.activityName === "string" && activity.activityName.trim()
    ? activity.activityName.trim().slice(0, 250)
    : typeLabel(typeKey);
  const elevation = nonNegative(activity.elevationGain);

  return {
    garminActivityId: String(id),
    typeKey,
    category: categoryFor(typeKey, parentOf),
    name,
    startTime: new Date(gmt.utcMs).toISOString(),
    startTimeLocal: local.wallClock,
    localDate: local.date,
    durationSeconds: Math.round(nonNegative(activity.duration) ?? 0),
    elapsedSeconds: Math.round(nonNegative(activity.elapsedDuration) ?? 0),
    distanceMeters: Math.round((nonNegative(activity.distance) ?? 0) * 100) / 100,
    elevationGainMeters: elevation === null ? null : Math.round(elevation * 100) / 100
  };
}

// ---- HTTP client ----

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const exp = Number(payload.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function createGarminClient({
  apiKey = process.env.GARMIN_API_KEY,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  baseUrl = BASE_URL
} = {}) {
  let cachedToken = null;
  let tokenRequest = null;
  let cachedTypes = null;

  async function send(path, init) {
    try {
      return await fetchImpl(baseUrl + path, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      // Network failure or timeout. The underlying error is dropped on purpose.
      throw new GarminError("unavailable");
    }
  }

  async function requestToken() {
    if (!apiKey) throw new GarminError("not_configured");
    const response = await send(TOKEN_PATH, {
      method: "POST",
      headers: { Accept: "*/*", Authorization: `ApiKey ${apiKey}` }
    });
    if (!response.ok) {
      // Garmin answers 401 for an unknown, deleted or expired key, and 400 when the key is
      // malformed; both mean the key needs replacing.
      const code = [400, 401, 403].includes(response.status) ? "key_invalid" : "unavailable";
      throw new GarminError(code, { httpStatus: response.status });
    }
    const token = (await response.text()).trim();
    const expiresAt = jwtExpiryMs(token);
    if (!expiresAt) throw new GarminError("unavailable");
    return { token, expiresAt };
  }

  async function bearerToken({ force = false } = {}) {
    if (!force && cachedToken && cachedToken.expiresAt - now() > TOKEN_REFRESH_WINDOW_MS) {
      return cachedToken.token;
    }
    if (!tokenRequest) {
      tokenRequest = requestToken()
        .then((result) => { cachedToken = result; return result; })
        .finally(() => { tokenRequest = null; });
    }
    return (await tokenRequest).token;
  }

  async function getJson(path, query = {}) {
    const search = new URLSearchParams(
      Object.entries(query).filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => [key, String(value)])
    ).toString();
    const fullPath = search ? `${path}?${search}` : path;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await bearerToken({ force: attempt > 0 });
      const response = await send(fullPath, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
      });
      // A token can be revoked before it expires: get a new one and retry once.
      if (response.status === 401 && attempt === 0) {
        cachedToken = null;
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        cachedToken = null;
        throw new GarminError("key_invalid", { httpStatus: response.status });
      }
      if (!response.ok) throw new GarminError("unavailable", { httpStatus: response.status });
      try {
        return await response.json();
      } catch {
        throw new GarminError("unavailable");
      }
    }
    throw new GarminError("unavailable");
  }

  async function activityTypes() {
    if (cachedTypes && cachedTypes.expiresAt > now()) return cachedTypes.value;
    const value = await getJson(TYPES_PATH);
    if (!Array.isArray(value)) throw new GarminError("unavailable");
    cachedTypes = { value, expiresAt: now() + TYPES_TTL_MS };
    return value;
  }

  async function searchActivities({ start = 0, limit = 100, startDate } = {}) {
    const value = await getJson(SEARCH_PATH, { start, limit, startDate });
    if (!Array.isArray(value)) throw new GarminError("unavailable");
    return value;
  }

  return {
    configured: Boolean(apiKey),
    activityTypes,
    searchActivities
  };
}

module.exports = {
  GarminError,
  MESSAGES,
  categoryFor,
  createGarminClient,
  normalizeActivity,
  parentMap,
  parseGarminDateTime
};
