// Oura API v2: OAuth2 (server-side flow), tokens and workouts. Checked against Oura's
// authentication docs and OpenAPI spec 1.44:
// - authorize https://cloud.ouraring.com/oauth/authorize (response_type=code, client_id,
//   redirect_uri, scope, state, code_challenge + code_challenge_method=S256)
// - token https://api.ouraring.com/oauth/token (form-encoded; client id and secret by HTTP
//   Basic); answers token_type, access_token, expires_in, refresh_token
// - refresh tokens are single use: each refresh returns a new pair, and the old refresh
//   token stops working. So refreshing locks the person's row (SELECT … FOR UPDATE) and
//   saves the new pair before anyone else can refresh.
// - every request needs a User-Agent; 401 = token expired or revoked; 403 = the person's
//   Oura membership has lapsed; 429 = rate limited (5000 requests per 5 minutes).
// - GET /v2/usercollection/workout?start_date&end_date&next_token -> { data, next_token }
//
// Oura's developer agreement restricts AI processing of its data: nothing here (or in
// oura-sync.js) may import or call Claude. test/plan-workouts.test.js checks that.

const crypto = require("node:crypto");
const { categoryFor } = require("./garmin");
const { createTokenCrypto } = require("./token-crypto");

const AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
const TOKEN_URL = "https://api.ouraring.com/oauth/token";
const API_ORIGIN = "https://api.ouraring.com";
const SCOPE = "workout";
const PROVIDER = "oura";
const USER_AGENT = "PersonalHub/1.0 (+server)";
const TIMEOUT_MS = 20000;
const REFRESH_EARLY_MS = 60_000;

const MESSAGES = {
  not_configured: "Oura isn't set up on the server (OURA_CLIENT_ID, OURA_CLIENT_SECRET, OURA_REDIRECT_URI).",
  not_connected: "Connect Oura in Settings → Connections.",
  reconnect: "Oura sign-in has expired. Reconnect Oura.",
  membership: "Oura Membership required: Oura only shares your data while your membership is active.",
  rate_limited: "Oura is limiting requests right now. Try again in a few minutes.",
  unavailable: "Oura is unavailable right now. Try again in a moment.",
  denied: "Oura access wasn't allowed. Connect again and allow access to workouts."
};

class OuraError extends Error {
  constructor(code, { httpStatus } = {}) {
    super(MESSAGES[code] || MESSAGES.unavailable);
    this.code = code;
    this.httpStatus = httpStatus || null;
    this.status = {
      not_configured: 503, not_connected: 409, reconnect: 401, membership: 403,
      rate_limited: 429, denied: 400
    }[code] || 502;
  }
}

// ---- OAuth (PKCE) ----

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function createOuraClient({
  clientId = process.env.OURA_CLIENT_ID,
  clientSecret = process.env.OURA_CLIENT_SECRET,
  redirectUri = process.env.OURA_REDIRECT_URI,
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS
} = {}) {
  const configured = Boolean(clientId && clientSecret && redirectUri);

  function authorizationUrl({ state, codeChallenge }) {
    if (!configured) throw new OuraError("not_configured");
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPE,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256"
    }).toString();
    return url.toString();
  }

  async function tokenRequest(fields) {
    if (!configured) throw new OuraError("not_configured");
    let response;
    try {
      response = await fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": USER_AGENT
        },
        body: new URLSearchParams(fields).toString(),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new OuraError("unavailable");
    }
    const data = await response.json().catch(() => null);
    if (response.ok && typeof data?.access_token === "string" && data.access_token) return data;
    // invalid_grant (a used, revoked or expired code or refresh token) and bad client
    // credentials both mean the person has to connect again.
    if (response.status === 400 || response.status === 401) throw new OuraError("reconnect", { httpStatus: response.status });
    if (response.status === 429) throw new OuraError("rate_limited", { httpStatus: 429 });
    throw new OuraError("unavailable", { httpStatus: response.status });
  }

  return {
    configured,
    authorizationUrl,
    exchangeCode: (code, codeVerifier) => tokenRequest({
      grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: codeVerifier
    }),
    refresh: (refreshToken) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }),

    // One page of workouts. Throws OuraError("expired") on 401 so the caller can refresh once.
    async workouts(accessToken, { startDate, endDate, nextToken }) {
      const url = new URL("/v2/usercollection/workout", API_ORIGIN);
      url.searchParams.set("start_date", startDate);
      url.searchParams.set("end_date", endDate);
      if (nextToken) url.searchParams.set("next_token", nextToken);
      let response;
      try {
        response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch {
        throw new OuraError("unavailable");
      }
      if (response.status === 401) throw Object.assign(new OuraError("reconnect", { httpStatus: 401 }), { expired: true });
      if (response.status === 403) throw new OuraError("membership", { httpStatus: 403 });
      if (response.status === 429) throw new OuraError("rate_limited", { httpStatus: 429 });
      if (!response.ok) throw new OuraError("unavailable", { httpStatus: response.status });
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.data)) throw new OuraError("unavailable", { httpStatus: response.status });
      return { data: data.data, nextToken: typeof data.next_token === "string" && data.next_token ? data.next_token : null };
    }
  };
}

// ---- Tokens (oauth_connections, provider 'oura', encrypted) ----

function expiresAt(tokens, now) {
  const seconds = Number(tokens.expires_in);
  return new Date(now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000);
}

function createOuraTokens({
  database,
  client,
  tokenEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY,
  now = Date.now
}) {
  let cipher = null;
  const getCipher = () => {
    if (!cipher) {
      try {
        cipher = createTokenCrypto(tokenEncryptionKey);
      } catch {
        throw Object.assign(new Error("TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64-encoded."), { status: 503 });
      }
    }
    return cipher;
  };

  async function save(userId, tokens, db = database) {
    if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token) throw new OuraError("unavailable");
    const c = getCipher();
    await db.query(
      `INSERT INTO oauth_connections
         (user_id, provider, access_token_encrypted, refresh_token_encrypted, expires_at, scopes)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, provider) DO UPDATE SET
         access_token_encrypted = EXCLUDED.access_token_encrypted,
         refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
         expires_at = EXCLUDED.expires_at,
         scopes = EXCLUDED.scopes,
         updated_at = NOW()`,
      [userId, PROVIDER, c.encrypt(tokens.access_token), c.encrypt(tokens.refresh_token), expiresAt(tokens, now), [SCOPE]]
    );
  }

  async function connected(userId) {
    const { rows } = await database.query(
      "SELECT 1 FROM oauth_connections WHERE user_id = $1 AND provider = $2",
      [userId, PROVIDER]
    );
    return rows.length > 0;
  }

  async function remove(userId) {
    await database.query("DELETE FROM oauth_connections WHERE user_id = $1 AND provider = $2", [userId, PROVIDER]);
  }

  // A valid access token. Refreshes (once, under a row lock) when it's about to expire or
  // when force is set (Oura answered 401). The new pair is saved in the same transaction.
  async function accessToken(userId, { force = false } = {}) {
    const db = await database.connect();
    try {
      await db.query("BEGIN");
      const { rows } = await db.query(
        `SELECT access_token_encrypted, refresh_token_encrypted, expires_at, updated_at
         FROM oauth_connections WHERE user_id = $1 AND provider = $2 FOR UPDATE`,
        [userId, PROVIDER]
      );
      const row = rows[0];
      if (!row) throw new OuraError("not_connected");
      const c = getCipher();
      let stored;
      try {
        stored = { access: c.decrypt(row.access_token_encrypted), refresh: c.decrypt(row.refresh_token_encrypted) };
      } catch {
        throw new OuraError("reconnect");
      }
      if (!force && new Date(row.expires_at).getTime() > now() + REFRESH_EARLY_MS) {
        await db.query("COMMIT");
        return stored.access;
      }
      const fresh = await client.refresh(stored.refresh);
      await save(userId, { ...fresh, refresh_token: fresh.refresh_token || stored.refresh }, db);
      await db.query("COMMIT");
      return fresh.access_token;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }

  return { accessToken, connected, remove, save };
}

// ---- Workouts ----

// Oura's activity is free text. These rules give it the Garmin type key that means the
// same sport, so categories, icons, speed and the walk/hike -> Runs tile rule match Garmin.
// No match = "other" (and the name is listed in the sync status so a rule can be added).
const TYPE_RULES = [
  [/(^|_)(run|running|jog|jogging|treadmill_running|trail_running)(_|$)/, "running"],
  [/(^|_)(walk|walking)(_|$)/, "walking"],
  [/(^|_)(hike|hiking)(_|$)/, "hiking"],
  [/cycl|(^|_)(bike|biking|mountain_biking|spinning|spin)(_|$)/, "cycling"],
  [/swim/, "swimming"],
  [/strength|weight|(^|_)(lifting|crossfit|bodyweight|functional_training)(_|$)/, "strength_training"],
  [/(^|_)yoga(_|$)/, "yoga"],
  [/(^|_)pilates(_|$)/, "pilates"],
  [/(^|_)(stretch|stretching|mobility)(_|$)/, "mobility"],
  [/(^|_)hiit(_|$)/, "hiit"],
  [/(^|_)(row|rowing|indoor_rowing)(_|$)/, "rowing"],
  [/(^|_)(ski|skiing|cross_country_skiing|downhill_skiing)(_|$)/, "skiing"],
  [/(^|_)(triathlon|multisport|multi_sport)(_|$)/, "multi_sport"]
];

function activityKey(activity) {
  return String(activity || "")
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function typeKeyFor(activity) {
  const key = activityKey(activity);
  for (const [pattern, typeKey] of TYPE_RULES) if (pattern.test(key)) return { typeKey, matched: true };
  return { typeKey: "other", matched: false };
}

// "2026-12-10T07:15:00.000-05:00" -> { instant, local: "2026-12-10T07:15:00" }.
function parseLocalized(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return null;
  return { instant, local: `${match[1]}T${match[2]}` };
}

const INTENSITIES = new Set(["easy", "moderate", "hard"]);
const SOURCES = new Set([
  "manual", "autodetected", "confirmed", "workout_heart_rate", "live_third_party_heart_rate", "live_oura_heart_rate"
]);

function optionalNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
}

// One Oura workout -> a row, or null when a required field is missing or malformed.
function normalizeWorkout(item) {
  if (!item || typeof item.id !== "string" || !item.id || item.id.length > 200) return null;
  if (typeof item.activity !== "string" || !item.activity.trim()) return null;
  const start = parseLocalized(item.start_datetime);
  const end = parseLocalized(item.end_datetime);
  if (!start || !end || end.instant < start.instant) return null;
  if (typeof item.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.day)) return null;
  const activity = item.activity.trim().slice(0, 200);
  const { typeKey, matched } = typeKeyFor(activity);
  return {
    ouraId: item.id,
    activity,
    typeKey,
    matched,
    category: categoryFor(typeKey),
    label: typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 200) : null,
    startTime: start.instant.toISOString(),
    endTime: end.instant.toISOString(),
    startTimeLocal: start.local,
    localDate: item.day,
    durationSeconds: Math.round((end.instant - start.instant) / 1000),
    distanceMeters: optionalNumber(item.distance),
    calories: optionalNumber(item.calories),
    intensity: INTENSITIES.has(item.intensity) ? item.intensity : null,
    source: SOURCES.has(item.source) ? item.source : null
  };
}

// "strength_training" / "cycling" -> "Strength training" / "Cycling".
function activityTitle(activity) {
  const words = activityKey(activity).replace(/_/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Workout";
}

module.exports = {
  MESSAGES,
  OuraError,
  PROVIDER,
  SCOPE,
  activityTitle,
  createOuraClient,
  createOuraTokens,
  normalizeWorkout,
  pkcePair,
  typeKeyFor
};
