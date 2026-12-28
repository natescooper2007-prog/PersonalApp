const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const {
  GOOGLE_CALENDAR_SCOPE,
  courseNamesFromEvents,
  createGoogleCalendarService
} = require("../core/google-calendar");
const { createTokenCrypto } = require("../core/token-crypto");
const { createRouter } = require("../sections/school/routes");
const { addGoogleRoutes } = require("../sections/school/google-routes");
const { today } = require("../core/time");

const NOW = Date.parse("2026-12-18T04:30:00.000Z");
const TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function fakeGoogleApi({
  tokens = {
    access_token: "access-token-secret",
    refresh_token: "refresh-token-secret",
    expiry_date: NOW + 30_000,
    scope: GOOGLE_CALENDAR_SCOPE
  },
  events = []
} = {}) {
  const state = {
    authOptions: null,
    tokenCode: null,
    credentials: [],
    refreshCalls: 0,
    eventCalls: []
  };
  class OAuth2 {
    generateAuthUrl(options) {
      state.authOptions = options;
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${options.state}`;
    }

    async getToken(code) {
      state.tokenCode = code;
      return { tokens };
    }

    setCredentials(credentials) {
      state.credentials.push({ ...credentials });
    }

    async refreshAccessToken() {
      state.refreshCalls += 1;
      return {
        credentials: {
          access_token: "refreshed-access-token",
          expiry_date: NOW + 60 * 60 * 1000
        }
      };
    }
  }
  const googleApi = {
    auth: { OAuth2 },
    calendar() {
      return {
        events: {
          async list(params) {
            state.eventCalls.push({ params, credentials: state.credentials.at(-1) });
            return { data: { items: events } };
          }
        }
      };
    }
  };
  return { googleApi, state };
}

function memoryDatabase() {
  const state = { connection: null, queries: [], discoveredCourses: [] };
  const database = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      state.queries.push({ sql: normalized, values });
      if (normalized.includes("FROM oauth_connections")) {
        return { rows: state.connection ? [{ ...state.connection }] : [] };
      }
      if (normalized.startsWith("INSERT INTO oauth_connections")) {
        state.connection = {
          access_token_encrypted: values[2],
          refresh_token_encrypted: values[3],
          expires_at: values[4],
          scopes: values[5]
        };
        return { rows: [] };
      }
      if (normalized.startsWith("UPDATE oauth_connections")) {
        state.connection.access_token_encrypted = values[2];
        state.connection.refresh_token_encrypted ??= values[3];
        state.connection.expires_at = values[4];
        if (values[5].length) state.connection.scopes = values[5];
        return { rows: [] };
      }
      if (normalized.startsWith("DELETE FROM oauth_connections")) {
        state.connection = null;
        return { rows: [] };
      }
      if (normalized.startsWith("INSERT INTO courses")) {
        state.discoveredCourses.push(...values[1]);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  return { database, state };
}

async function startSchoolServer(t, { database, googleCalendar }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.now = () => new Date(NOW);
    req.today = () => today(req.user.time_zone, req.now());
    next();
  });
  app.use("/api/school", createRouter({
    database,
    googleCalendar,
    secureCookies: false
  }));
  app.use((error, _req, res, _next) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/school`;
}

test("calendar class discovery extracts distinct course codes from titles and locations", () => {
  assert.deepEqual(courseNamesFromEvents([
    { summary: "ECSE-200-001 Lecture" },
    { summary: "Lecture, ECSE 200", location: "ENG 102" },
    { summary: "Study session", location: "MATH-262" },
    { summary: "Work meeting" }
  ]), ["ECSE 200", "MATH 262"]);
});

test("005_google_calendar migration stores user-scoped encrypted OAuth credentials", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "005_google_calendar.sql"),
    "utf8"
  );
  assert.match(sql, /user_id BIGINT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /access_token_encrypted TEXT NOT NULL/);
  assert.match(sql, /refresh_token_encrypted TEXT NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(user_id, provider\)/);
});

test("Google OAuth requests offline Calendar read-only access and encrypts refreshed credentials", async () => {
  const { database, state: dbState } = memoryDatabase();
  const { googleApi, state } = fakeGoogleApi({
    events: [
      { id: "lecture", summary: "COMP 202 Lecture" },
      { id: "lab", summary: "Lab section", location: "MATH-262" }
    ]
  });
  const service = createGoogleCalendarService({
    database,
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    redirectUri: "http://localhost:3000/api/school/google/callback",
    tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    googleApi,
    now: () => NOW,
    ingestCourses: async (userId, names) => { dbState.discoveredCourses.push(...names); }
  });

  const authUrl = service.authorizationUrl("random-state");
  assert.match(authUrl, /state=random-state/);
  assert.equal(state.authOptions.access_type, "offline");
  assert.equal(state.authOptions.prompt, "consent");
  assert.deepEqual(state.authOptions.scope, [GOOGLE_CALENDAR_SCOPE]);

  await service.connectUser(7, "one-time-code");
  assert.equal(state.tokenCode, "one-time-code");
  assert.notEqual(dbState.connection.access_token_encrypted, "access-token-secret");
  assert.notEqual(dbState.connection.refresh_token_encrypted, "refresh-token-secret");
  assert.equal(dbState.connection.scopes[0], GOOGLE_CALENDAR_SCOPE);
  assert.deepEqual(await service.getStatus(7), { configured: true, connected: true, canWriteMeals: false });

  const classNames = await service.discoverCourses(7, "America/Toronto", "2026-12-17");
  assert.deepEqual(classNames, ["COMP 202", "MATH 262"]);
  assert.deepEqual(dbState.discoveredCourses, ["COMP 202", "MATH 262"]);
  assert.equal(state.refreshCalls, 1);
  assert.equal(state.eventCalls[0].credentials.access_token, "refreshed-access-token");
  assert.match(state.eventCalls[0].params.timeMin, /^2026-12-03T05:00:00/);
  assert.match(state.eventCalls[0].params.timeMax, /^2027-03-17T04:00:00/);
  assert.equal(state.eventCalls[0].params.timeZone, "America/Toronto");

  const cipher = createTokenCrypto(TOKEN_ENCRYPTION_KEY);
  assert.equal(cipher.decrypt(dbState.connection.access_token_encrypted), "refreshed-access-token");
  assert.equal(cipher.decrypt(dbState.connection.refresh_token_encrypted), "refresh-token-secret");
  assert.equal(dbState.connection.scopes[0], GOOGLE_CALENDAR_SCOPE);
  await service.discoverCourses(7, "America/Toronto", "2026-12-17");
  assert.equal(state.eventCalls.length, 1);
});

test("calendar class endpoint discovers courses but preserves existing course metadata", async (t) => {
  let discoveryInput;
  const googleCalendar = {
    isConfigured: () => true,
    authorizationUrl: () => "https://accounts.google.test/auth",
    async connectUser() {},
    async getStatus() { return { configured: true, connected: true }; },
    async disconnect() {},
    async discoverCourses(...args) { discoveryInput = args; return ["COMP 202"]; },
    async listEvents() { return []; }
  };
  const database = {
    async query(sql) {
      if (sql.includes("FROM courses c")) {
        return {
          rows: [{
            id: "13",
            canonical_name: "COMP 202",
            nickname: "comp",
            status: "archived",
            status_reason: "Term ended (Fall 2025)",
            deadline_count: 2,
            aliases: ["computing"]
          }]
        };
      }
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, { database, googleCalendar });
  const response = await fetch(`${base}/calendar/classes`);
  assert.equal(response.status, 200);
  const result = await response.json();

  assert.deepEqual(discoveryInput, [7, "America/Toronto", "2026-12-17"]);
  assert.deepEqual(result.courses, [{
    id: "13",
    canonicalName: "COMP 202",
    nickname: "comp",
    status: "archived",
    active: false,
    statusReason: "Term ended (Fall 2025)",
    deadlineCount: 2,
    code: "COMP 202",
    aliases: ["computing"]
  }]);
});

test("Google callback requires the state cookie and returns to School after connecting", async (t) => {
  const calls = [];
  const googleCalendar = {
    isConfigured: () => true,
    authorizationUrl: (state) => `https://accounts.google.test/auth?state=${state}`,
    async connectUser(userId, code) { calls.push({ userId, code }); },
    async getStatus() { return { configured: true, connected: true }; },
    async disconnect() {},
    async discoverCourses() { return []; },
    async listEvents() { return []; }
  };
  const scopes = [];
  googleCalendar.authorizationUrl = (state, { meals } = {}) => { scopes.push(meals); return `https://accounts.google.test/auth?state=${state}`; };
  // The sign-in routes server.js mounts for every feature that uses Google.
  const app = express();
  let on = new Set(["school", "school.calendar"]);
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.features = async () => ({ on });
    next();
  });
  app.use("/api/school/google", addGoogleRoutes(express.Router(), { googleCalendar, secureCookies: false, logger: { error() {} } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/school`;

  const connect = await fetch(`${base}/google/connect`, { redirect: "manual" });
  assert.equal(connect.status, 302);
  const state = new URL(connect.headers.get("location")).searchParams.get("state");
  const cookie = connect.headers.get("set-cookie").split(";")[0];
  assert.match(connect.headers.get("set-cookie"), /HttpOnly/);
  assert.match(connect.headers.get("set-cookie"), /SameSite=Lax/);
  assert.match(connect.headers.get("set-cookie"), /Path=\/api\/school\/google/);

  const rejected = await fetch(`${base}/google/callback?state=wrong&code=code`, {
    headers: { Cookie: cookie },
    redirect: "manual"
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(calls, []);

  const callback = await fetch(
    `${base}/google/callback?state=${encodeURIComponent(state)}&code=one-time-code`,
    { headers: { Cookie: cookie }, redirect: "manual" }
  );
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/school?calendar=connected");
  assert.deepEqual(calls, [{ userId: 7, code: "one-time-code" }]);

  // Meal plan on: Google is asked for the Meals calendar too, and it comes back where it started.
  on = new Set(["cooking", "cooking.mealplan"]);
  const fromCooking = await fetch(`${base}/google/connect?return=cooking`, { redirect: "manual" });
  assert.equal(fromCooking.status, 302);
  assert.deepEqual(scopes, [false, true]);
  const cookingState = new URL(fromCooking.headers.get("location")).searchParams.get("state");
  const back = await fetch(`${base}/google/callback?state=${encodeURIComponent(cookingState)}&code=two`, {
    headers: { Cookie: fromCooking.headers.get("set-cookie").split(";")[0] }, redirect: "manual"
  });
  assert.equal(back.status, 303);
  assert.match(back.headers.get("location"), /^\/cooking/);
});

test("Google schedule uses local today and Monday-based week boundaries", async (t) => {
  let range;
  const googleCalendar = {
    isConfigured: () => true,
    authorizationUrl: () => "https://accounts.google.test/auth",
    async connectUser() {},
    async getStatus() { return { configured: true, connected: true }; },
    async disconnect() {},
    async discoverCourses() { return []; },
    async listEvents(_userId, query) {
      range = query;
      return [
        {
          id: "today",
          summary: "Lecture",
          start: { dateTime: "2026-12-17T19:00:00-05:00" },
          end: { dateTime: "2026-12-17T19:50:00-05:00" }
        },
        {
          id: "tomorrow",
          summary: "Train",
          start: { dateTime: "2026-12-18T10:00:00-05:00" },
          end: { dateTime: "2026-12-18T12:00:00-05:00" }
        },
        {
          id: "sunday",
          summary: "All-day event",
          start: { date: "2026-12-20" },
          end: { date: "2026-12-21" }
        }
      ];
    }
  };
  const base = await startSchoolServer(t, {
    database: { async query() { return { rows: [] }; } },
    googleCalendar
  });
  const response = await fetch(`${base}/schedule`);
  assert.equal(response.status, 200);
  const schedule = await response.json();

  assert.equal(schedule.today, "2026-12-17");
  assert.equal(schedule.weekStart, "2026-12-14");
  assert.equal(schedule.weekEnd, "2026-12-20");
  assert.deepEqual(schedule.todayEvents.map((event) => event.id), ["today"]);
  assert.deepEqual(schedule.weekEvents.map((event) => event.id), ["tomorrow", "sunday"]);
  assert.equal(schedule.weekEvents[1].allDay, true);
  assert.equal(range.timeMin.toISOString(), "2026-12-14T05:00:00.000Z");
  assert.equal(range.timeMax.toISOString(), "2026-12-21T05:00:00.000Z");
  assert.equal(range.timeZone, "America/Toronto");
});

