const { google } = require("googleapis");
const { addDays, startOfLocalDay } = require("./time");
const { createTokenCrypto } = require("./token-crypto");
const { ingestCourseNames } = require("./courses");

const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
// Meal plan: make secondary calendars and read and write events on those only (the app's own
// "Meals" calendar). Asked for only when the person has Meal plan on.
const MEALS_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
const PROVIDER = "google_calendar";
const DISCOVERY_CACHE_MS = 10 * 60 * 1000;

function serviceError(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

function statusFromGoogleError(error) {
  return error?.response?.status || error?.code || 0;
}

function safeCalendarError(error) {
  const status = statusFromGoogleError(error);
  if (status === 401) {
    return serviceError("Google Calendar authorization expired. Reconnect Google Calendar.", 401);
  }
  if (status === 403) {
    return serviceError("Google Calendar access was denied. Check the Calendar API and reconnect.", 403);
  }
  return serviceError("Google Calendar request failed. Please try again.");
}

function courseNamesFromEvents(events) {
  const names = new Set();
  for (const event of events) {
    const text = `${event?.summary || ""} ${event?.location || ""}`;
    const match = text.match(/(?:^|[^A-Z0-9])([A-Z]{2,6})[\s-]*(\d{3,4})(?!\d)/i);
    if (match) names.add(`${match[1].toUpperCase()} ${match[2]}`);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

function createGoogleCalendarService({
  database,
  clientId = process.env.GOOGLE_CLIENT_ID,
  clientSecret = process.env.GOOGLE_CLIENT_SECRET,
  redirectUri = process.env.GOOGLE_REDIRECT_URI,
  tokenEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY,
  googleApi = google,
  now = Date.now,
  courseReviewer = null,
  ingestCourses = (userId, names) => ingestCourseNames(database, userId, names, { reviewer: courseReviewer })
} = {}) {
  const configured = Boolean(clientId && clientSecret && redirectUri && tokenEncryptionKey);
  const courseDiscovery = new Map();
  let tokenCrypto;

  function getTokenCrypto() {
    if (!tokenCrypto) {
      try {
        tokenCrypto = createTokenCrypto(tokenEncryptionKey);
      } catch {
        throw serviceError("TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64-encoded.", 503);
      }
    }
    return tokenCrypto;
  }

  function createOAuthClient() {
    return new googleApi.auth.OAuth2(clientId, clientSecret, redirectUri);
  }

  async function getStoredConnection(userId) {
    if (!database) throw serviceError("Database is unavailable.", 503);
    const { rows } = await database.query(
      `SELECT access_token_encrypted, refresh_token_encrypted, expires_at, scopes
       FROM oauth_connections
       WHERE user_id = $1 AND provider = $2`,
      [userId, PROVIDER]
    );
    return rows[0] || null;
  }

  function expiryDate(tokens) {
    const expiry = Number(tokens.expiry_date);
    if (Number.isFinite(expiry) && expiry > 0) return new Date(expiry);
    const expiresIn = Number(tokens.expires_in);
    return new Date(now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000);
  }

  async function saveTokens(userId, tokens) {
    if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token) {
      throw serviceError("Google did not return an access token.");
    }
    const scopes = String(tokens.scope || GOOGLE_CALENDAR_SCOPE).split(/\s+/).filter(Boolean);
    if (!scopes.includes(GOOGLE_CALENDAR_SCOPE)) {
      throw serviceError("Google Calendar read-only access was not granted.", 403);
    }

    const cipher = getTokenCrypto();
    let refreshTokenEncrypted;
    if (typeof tokens.refresh_token === "string" && tokens.refresh_token) {
      refreshTokenEncrypted = cipher.encrypt(tokens.refresh_token);
    } else {
      const existing = await getStoredConnection(userId);
      refreshTokenEncrypted = existing?.refresh_token_encrypted;
      if (!refreshTokenEncrypted) {
        throw serviceError("Google did not issue a refresh token. Revoke this app in Google Account permissions, then connect again.", 400);
      }
    }

    await database.query(
      `INSERT INTO oauth_connections
         (user_id, provider, access_token_encrypted, refresh_token_encrypted, expires_at, scopes)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, provider) DO UPDATE SET
         access_token_encrypted = EXCLUDED.access_token_encrypted,
         refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
         expires_at = EXCLUDED.expires_at,
         scopes = EXCLUDED.scopes,
         updated_at = NOW()`,
      [
        userId,
        PROVIDER,
        cipher.encrypt(tokens.access_token),
        refreshTokenEncrypted,
        expiryDate(tokens),
        scopes
      ]
    );
  }

  function isConfigured() {
    return configured;
  }

  function authorizationUrl(state, { meals = false } = {}) {
    if (!configured) {
      throw serviceError("Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, and TOKEN_ENCRYPTION_KEY.", 503);
    }
    return createOAuthClient().generateAuthUrl({
      access_type: "offline",
      include_granted_scopes: true,
      prompt: "consent",
      scope: [GOOGLE_CALENDAR_SCOPE, ...(meals ? [MEALS_SCOPE] : [])],
      state
    });
  }

  async function connectUser(userId, code) {
    if (!configured) throw serviceError("Google Calendar OAuth is not configured.", 503);
    let tokens;
    try {
      ({ tokens } = await createOAuthClient().getToken(code));
    } catch (error) {
      if (error.status) throw error;
      throw serviceError("Google OAuth code exchange failed. Check the client credentials and redirect URI.");
    }
    await saveTokens(userId, tokens);
  }

  async function getStatus(userId) {
    if (!configured) return { configured: false, connected: false };
    const connection = await getStoredConnection(userId);
    return {
      configured: true,
      connected: Boolean(connection),
      canWriteMeals: Boolean(connection?.scopes?.includes(MEALS_SCOPE))
    };
  }

  async function disconnect(userId) {
    if (!database) throw serviceError("Database is unavailable.", 503);
    await database.query(
      "DELETE FROM oauth_connections WHERE user_id = $1 AND provider = $2",
      [userId, PROVIDER]
    );
    courseDiscovery.delete(String(userId));
  }

  async function authorizedClient(userId, forceRefresh = false) {
    if (!configured) throw serviceError("Google Calendar OAuth is not configured.", 503);
    const row = await getStoredConnection(userId);
    if (!row) throw serviceError("Connect Google Calendar to view your schedule.", 401);

    const cipher = getTokenCrypto();
    let credentials;
    try {
      credentials = {
        access_token: cipher.decrypt(row.access_token_encrypted),
        refresh_token: cipher.decrypt(row.refresh_token_encrypted),
        expiry_date: new Date(row.expires_at).getTime(),
        scope: (row.scopes || []).join(" ")
      };
    } catch {
      throw serviceError("Stored Google credentials cannot be decrypted. Reconnect Google Calendar.", 503);
    }
    const client = createOAuthClient();
    client.setCredentials(credentials);
    if (!forceRefresh && credentials.expiry_date > now() + 60_000) return client;

    try {
      const { credentials: refreshed } = await client.refreshAccessToken();
      if (!refreshed?.access_token) throw new Error("Missing refreshed access token.");
      const refreshToken = refreshed.refresh_token;
      await database.query(
        `UPDATE oauth_connections SET
           access_token_encrypted = $3,
           refresh_token_encrypted = COALESCE($4, refresh_token_encrypted),
           expires_at = $5,
           scopes = CASE WHEN cardinality($6::text[]) > 0 THEN $6 ELSE scopes END,
           updated_at = NOW()
         WHERE user_id = $1 AND provider = $2`,
        [
          userId,
          PROVIDER,
          cipher.encrypt(refreshed.access_token),
          refreshToken ? cipher.encrypt(refreshToken) : null,
          expiryDate(refreshed),
          String(refreshed.scope || "").split(/\s+/).filter(Boolean)
        ]
      );
      client.setCredentials({
        ...credentials,
        ...refreshed,
        refresh_token: refreshToken || credentials.refresh_token
      });
      return client;
    } catch (error) {
      if (error.status) throw error;
      const status = statusFromGoogleError(error);
      if (status === 400 || status === 401) {
        throw serviceError("Google Calendar authorization expired. Reconnect Google Calendar.", 401);
      }
      throw serviceError("Google Calendar token refresh failed. Please reconnect and try again.");
    }
  }

  async function listEvents(userId, { timeMin, timeMax, timeZone }) {
    if (!(timeMin instanceof Date) || !(timeMax instanceof Date) ||
      !Number.isFinite(timeMin.getTime()) || !Number.isFinite(timeMax.getTime()) ||
      timeMin >= timeMax) {
      throw new TypeError("Google Calendar event range is invalid.");
    }
    const events = [];
    let pageToken;
    for (let page = 0; page < 10; page += 1) {
      const params = {
        calendarId: "primary",
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        timeZone,
        singleEvents: true,
        orderBy: "startTime",
        maxResults: 2500,
        ...(pageToken && { pageToken })
      };
      let response;
      try {
        response = await googleApi.calendar({
          version: "v3",
          auth: await authorizedClient(userId)
        }).events.list(params);
      } catch (error) {
        if (statusFromGoogleError(error) === 401) {
          try {
            response = await googleApi.calendar({
              version: "v3",
              auth: await authorizedClient(userId, true)
            }).events.list(params);
          } catch (retryError) {
            throw safeCalendarError(retryError);
          }
        } else {
          throw safeCalendarError(error);
        }
      }
      events.push(...(response.data.items || []));
      pageToken = response.data.nextPageToken;
      if (!pageToken) return events;
    }
    throw serviceError("Google Calendar returned too many event pages. Narrow the date range and try again.");
  }

  async function discoverCourses(userId, timeZone, today) {
    if (!configured) return [];
    const cacheKey = String(userId);
    const cached = courseDiscovery.get(cacheKey);
    if (cached && cached.expiresAt > now()) return cached.names;
    const status = await getStatus(userId);
    if (!status.connected) return [];

    const events = await listEvents(userId, {
      timeMin: startOfLocalDay(timeZone, addDays(today, -14)),
      timeMax: startOfLocalDay(timeZone, addDays(today, 90)),
      timeZone
    });
    const names = courseNamesFromEvents(events);
    if (names.length) {
      // Same matching and Claude review as the Brightspace feed: known codes
      // become aliases, and archived, trashed or deleted courses stay that way.
      await ingestCourses(userId, names);
    }
    courseDiscovery.set(cacheKey, { names, expiresAt: now() + DISCOVERY_CACHE_MS });
    return names;
  }

  // Calendar v3 for this person (refreshing the token when needed). The Meals sync
  // (core/meal-sync.js) only ever passes its own calendar's ID to it.
  async function calendarFor(userId, { forceRefresh = false } = {}) {
    return googleApi.calendar({ version: "v3", auth: await authorizedClient(userId, forceRefresh) });
  }

  return {
    authorizationUrl,
    calendarFor,
    connectUser,
    discoverCourses,
    disconnect,
    getStatus,
    isConfigured,
    listEvents
  };
}

module.exports = {
  GOOGLE_CALENDAR_SCOPE,
  MEALS_SCOPE,
  courseNamesFromEvents,
  createGoogleCalendarService
};
