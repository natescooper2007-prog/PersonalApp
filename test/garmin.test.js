const test = require("node:test");
const assert = require("node:assert/strict");
const {
  GarminError,
  categoryFor,
  createGarminClient,
  normalizeActivity,
  parentMap
} = require("../core/garmin");
const { createGarminService, startGarminScheduler } = require("../core/garmin-sync");

// Sanitized real responses from the Personal API (names, IDs, owner and GPS fields replaced).
const ACTIVITIES = require("./fixtures/garmin-activities.json");
const ACTIVITY_TYPES = require("./fixtures/garmin-activity-types.json");

const API_KEY = "test-garmin-personal-api-key-that-must-never-leak";
// 2026-12-17 23:30 in Toronto = 2026-12-18 04:30 UTC.
const FIXED_NOW = Date.parse("2026-12-18T04:30:00Z");

function fixture(typeKey) {
  return ACTIVITIES.find((activity) => activity.activityType.typeKey === typeKey);
}

function jwt(expiresAtMs) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part({ exp: Math.floor(expiresAtMs / 1000) })}.signature`;
}

// A fake Garmin server. handlers.token / handlers.data may override a response.
function fakeGarmin({ now = () => FIXED_NOW, handlers = {} } = {}) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    const call = { path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), init };
    calls.push(call);
    if (parsed.pathname.endsWith("/personal-api-key/token")) {
      if (handlers.token) return handlers.token(call);
      return new Response(jwt(now() + 24 * 60 * 60 * 1000), {
        status: 200,
        headers: { "Content-Type": "text/plain" }
      });
    }
    if (handlers.data) {
      const response = await handlers.data(call);
      if (response) return response;
    }
    if (parsed.pathname === "/activity-service/activity/activityTypes/simple") {
      return Response.json(ACTIVITY_TYPES);
    }
    if (parsed.pathname === "/activitylist-service/activities/search/activities") {
      return Response.json(ACTIVITIES);
    }
    return new Response("", { status: 404 });
  }
  return { fetchImpl, calls };
}

function leaks(value) {
  return JSON.stringify(value ?? null).includes(API_KEY) || String(value?.stack || "").includes(API_KEY) ||
    String(value?.message || "").includes(API_KEY);
}

// ---- Client ----

test("exchanges the API key for a bearer token once and reuses it for data calls", async () => {
  const garmin = fakeGarmin();
  const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl, now: () => FIXED_NOW });

  await client.searchActivities({ start: 0, limit: 10, startDate: "2026-12-01" });
  await client.activityTypes();

  const tokenCalls = garmin.calls.filter((call) => call.path.endsWith("/token"));
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].init.method, "POST");
  assert.equal(tokenCalls[0].init.headers.Authorization, `ApiKey ${API_KEY}`);

  const dataCalls = garmin.calls.filter((call) => !call.path.endsWith("/token"));
  assert.equal(dataCalls.length, 2);
  for (const call of dataCalls) {
    assert.match(call.init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(call.init.headers.Accept, "application/json");
  }
  assert.deepEqual(dataCalls[0].query, { start: "0", limit: "10", startDate: "2026-12-01" });
});

test("gets a new token once less than an hour of its lifetime is left", async () => {
  let clock = FIXED_NOW;
  const garmin = fakeGarmin({ now: () => clock });
  const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl, now: () => clock });

  await client.searchActivities();
  clock += 22 * 60 * 60 * 1000; // 2 hours left: reuse
  await client.searchActivities();
  clock += 90 * 60 * 1000; // 30 minutes left: refresh
  await client.searchActivities();

  assert.equal(garmin.calls.filter((call) => call.path.endsWith("/token")).length, 2);
});

test("a revoked token is replaced and the request retried once", async () => {
  let rejected = 0;
  const garmin = fakeGarmin({
    handlers: {
      data: () => (rejected++ === 0 ? new Response("", { status: 401 }) : null)
    }
  });
  const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl, now: () => FIXED_NOW });

  const activities = await client.searchActivities();
  assert.equal(activities.length, ACTIVITIES.length);
  assert.equal(garmin.calls.filter((call) => call.path.endsWith("/token")).length, 2);
});

test("a rejected key is reported as invalid or expired without exposing it", async () => {
  for (const status of [400, 401, 403]) {
    const garmin = fakeGarmin({
      handlers: { token: () => Response.json({ error: `bad key ${API_KEY}` }, { status }) }
    });
    const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl });
    const error = await client.searchActivities().catch((caught) => caught);
    assert.ok(error instanceof GarminError);
    assert.equal(error.code, "key_invalid");
    assert.equal(error.message, "Garmin key invalid or expired.");
    assert.equal(error.httpStatus, status);
    assert.equal(leaks(error), false);
  }

  const failing = fakeGarmin({ handlers: { token: () => new Response("", { status: 503 }) } });
  const unavailable = await createGarminClient({ apiKey: API_KEY, fetchImpl: failing.fetchImpl })
    .searchActivities().catch((caught) => caught);
  assert.equal(unavailable.code, "unavailable");
});

test("data calls still refused after a fresh token mean the key is invalid", async () => {
  const garmin = fakeGarmin({ handlers: { data: () => new Response("", { status: 401 }) } });
  const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl, now: () => FIXED_NOW });
  const error = await client.searchActivities().catch((caught) => caught);
  assert.equal(error.code, "key_invalid");
  assert.equal(garmin.calls.filter((call) => call.path.endsWith("/token")).length, 2);
});

test("network failures and odd responses never surface the key or Garmin's text", async () => {
  const client = createGarminClient({
    apiKey: API_KEY,
    fetchImpl: async () => { throw new Error(`connect failed with ${API_KEY}`); }
  });
  const error = await client.searchActivities().catch((caught) => caught);
  assert.equal(error.code, "unavailable");
  assert.equal(leaks(error), false);
  assert.equal(error.cause, undefined);

  const notJwt = fakeGarmin({ handlers: { token: () => new Response("not-a-jwt", { status: 200 }) } });
  const badToken = await createGarminClient({ apiKey: API_KEY, fetchImpl: notJwt.fetchImpl })
    .searchActivities().catch((caught) => caught);
  assert.equal(badToken.code, "unavailable");
});

test("a missing key is reported as not configured", async () => {
  const client = createGarminClient({ apiKey: "", fetchImpl: async () => { throw new Error("no call"); } });
  assert.equal(client.configured, false);
  const error = await client.searchActivities().catch((caught) => caught);
  assert.equal(error.code, "not_configured");
  assert.equal(error.status, 503);
});

// ---- Normalization ----

test("activity summaries keep Garmin's units and the local date of the activity", () => {
  const parentOf = parentMap(ACTIVITY_TYPES);

  const run = normalizeActivity(fixture("running"), parentOf);
  assert.deepEqual(run, {
    garminActivityId: "1000000001",
    typeKey: "running",
    category: "run",
    name: "Morning Run",
    startTime: "2026-12-10T22:17:47.000Z",
    startTimeLocal: "2026-12-10 17:17:47",
    localDate: "2026-12-10",
    durationSeconds: 2011,
    elapsedSeconds: 2627,
    distanceMeters: 5352.09,
    elevationGainMeters: 30
  });

  // Starts on Dec 11 where it was ridden, Dec 12 in UTC: it counts on Dec 11.
  const ride = normalizeActivity(fixture("virtual_ride"), parentOf);
  assert.equal(ride.category, "ride");
  assert.equal(ride.localDate, "2026-12-11");
  assert.equal(ride.startTime, "2026-12-12T00:24:52.000Z");
  assert.equal(ride.distanceMeters, 17138.07);
  assert.equal(ride.elevationGainMeters, 136);

  const swim = normalizeActivity(fixture("lap_swimming"), parentOf);
  assert.equal(swim.category, "swim");
  assert.equal(swim.distanceMeters, 3300);
  assert.equal(swim.elevationGainMeters, null);

  const strength = normalizeActivity(fixture("strength_training"), parentOf);
  assert.equal(strength.category, "strength");
  assert.equal(strength.distanceMeters, 0);
  assert.equal(strength.durationSeconds, 368);
  assert.equal(strength.elevationGainMeters, null);

  assert.equal(normalizeActivity(fixture("multi_sport"), parentOf).category, "multisport");
});

test("activity types map to the agreed categories", () => {
  const parentOf = parentMap(ACTIVITY_TYPES);
  const expected = {
    running: "run",
    treadmill_running: "run",
    trail_running: "run",
    cycling: "ride",
    indoor_cycling: "ride",
    road_biking: "ride",
    swimming: "swim",
    open_water_swimming: "swim",
    strength_training: "strength",
    yoga: "stretch",
    mobility: "stretch",
    pilates: "stretch",
    hiit: "other",
    breathwork: "other",
    resort_skiing: "other",
    multi_sport: "multisport",
    some_future_type: "other"
  };
  for (const [typeKey, category] of Object.entries(expected)) {
    assert.equal(categoryFor(typeKey, parentOf), category, typeKey);
  }
});

test("unusable activity summaries are skipped", () => {
  const run = fixture("running");
  assert.equal(normalizeActivity({ ...run, activityId: "12" }), null);
  assert.equal(normalizeActivity({ ...run, activityId: -1 }), null);
  assert.equal(normalizeActivity({ ...run, startTimeGMT: undefined }), null);
  assert.equal(normalizeActivity({ ...run, startTimeLocal: "2026-02-30 10:00:00" }), null);
  assert.equal(normalizeActivity({ ...run, activityType: null }), null);
  const unnamed = normalizeActivity({ ...run, activityName: "  " });
  assert.equal(unnamed.name, "Running");
});

// ---- Sync service ----

function memoryDatabase({ lastDate = null, existingIds = [], users = [{ id: 7, time_zone: "America/Toronto" }] } = {}) {
  const state = { lastDate, existing: new Set(existingIds), inserts: [], syncState: null, queries: [] };
  const database = {
    async query(sql, values = []) {
      const text = sql.replace(/\s+/g, " ").trim();
      state.queries.push({ sql: text, values });
      if (text.startsWith("SELECT id, time_zone FROM users")) return { rows: users };
      if (text.startsWith("SELECT MAX(local_date)")) return { rows: [{ last_date: state.lastDate }] };
      if (text.startsWith("INSERT INTO garmin_activities")) {
        state.inserts.push(values);
        const rows = values[1].map((id) => {
          const inserted = !state.existing.has(id);
          state.existing.add(id);
          return { inserted };
        });
        return { rows };
      }
      if (text.startsWith("INSERT INTO garmin_sync_state")) {
        const [, errorCode, at] = values;
        state.syncState = {
          last_synced_at: errorCode ? state.syncState?.last_synced_at || null : at,
          last_attempt_at: at,
          last_error_code: errorCode
        };
        return { rows: [] };
      }
      if (text.startsWith("SELECT last_synced_at")) return { rows: state.syncState ? [state.syncState] : [] };
      throw new Error(`Unexpected query: ${text}`);
    }
  };
  return { database, state };
}

function fakeClient(pages) {
  const searches = [];
  let typeCalls = 0;
  return {
    searches,
    get typeCalls() { return typeCalls; },
    configured: true,
    async activityTypes() { typeCalls += 1; return ACTIVITY_TYPES; },
    async searchActivities(params) {
      searches.push(params);
      return pages[searches.length - 1] || [];
    }
  };
}

function manyActivities(count, firstId) {
  const run = fixture("running");
  return Array.from({ length: count }, (_, index) => ({ ...run, activityId: firstId + index }));
}

test("the first sync imports the last 12 months, page by page", async () => {
  const { database, state } = memoryDatabase();
  const client = fakeClient([manyActivities(100, 5000), ACTIVITIES]);
  const service = createGarminService({ database, client, now: () => FIXED_NOW });

  const result = await service.sync();

  // Today in Toronto is 2026-12-17.
  assert.deepEqual(client.searches, [
    { start: 0, limit: 100, startDate: "2025-12-17" },
    { start: 100, limit: 100, startDate: "2025-12-17" }
  ]);
  assert.deepEqual(result, {
    startDate: "2025-12-17",
    fetched: 105,
    skipped: 0,
    added: 105,
    updated: 0
  });
  const values = state.inserts[0];
  assert.equal(values[0], 7);
  const index = values[1].indexOf("1000000004");
  assert.equal(values[3][index], "ride");
  assert.equal(values[7][index], "2026-12-11");
  assert.equal(values[10][index], 17138.07);
  assert.equal(state.syncState.last_error_code, null);
  assert.equal(state.syncState.last_synced_at, new Date(FIXED_NOW).toISOString());
});

test("later syncs only fetch from the newest stored day and count repeats as updates", async () => {
  const { database, state } = memoryDatabase({
    lastDate: "2026-12-10",
    existingIds: ["1000000001"]
  });
  const client = fakeClient([[fixture("running"), fixture("virtual_ride")]]);
  const service = createGarminService({ database, client, now: () => FIXED_NOW });

  const result = await service.sync({ userId: 7 });

  assert.deepEqual(client.searches, [{ start: 0, limit: 100, startDate: "2026-12-09" }]);
  assert.equal(result.added, 1);
  assert.equal(result.updated, 1);
  assert.ok(state.inserts[0].every((column) => column !== undefined));
});

test("a duplicate activity in one response is saved once", async () => {
  const { database, state } = memoryDatabase();
  const run = fixture("running");
  const client = fakeClient([[run, { ...run, activityName: "Renamed" }]]);
  const service = createGarminService({ database, client, now: () => FIXED_NOW });

  const result = await service.sync();
  assert.equal(result.added, 1);
  assert.deepEqual(state.inserts[0][1], ["1000000001"]);
  assert.deepEqual(state.inserts[0][4], ["Renamed"]);
});

test("an invalid key is remembered for Settings and cleared by the next good sync", async () => {
  const { database, state } = memoryDatabase();
  let fail = true;
  const client = {
    configured: true,
    async activityTypes() {
      if (fail) throw new GarminError("key_invalid", { httpStatus: 401 });
      return ACTIVITY_TYPES;
    },
    async searchActivities() { return []; }
  };
  const service = createGarminService({ database, client, now: () => FIXED_NOW });

  const error = await service.sync().catch((caught) => caught);
  assert.equal(error.code, "key_invalid");
  assert.deepEqual(await service.getStatus(7), {
    configured: true,
    lastSyncedAt: null,
    lastAttemptAt: new Date(FIXED_NOW).toISOString(),
    error: "key_invalid",
    message: "Garmin key invalid or expired."
  });

  fail = false;
  await service.sync();
  const status = await service.getStatus(7);
  assert.equal(status.error, null);
  assert.equal(status.message, null);
  assert.equal(state.syncState.last_synced_at, new Date(FIXED_NOW).toISOString());
});

test("overlapping sync requests share one run", async () => {
  const { database } = memoryDatabase();
  const client = fakeClient([ACTIVITIES]);
  const service = createGarminService({ database, client, now: () => FIXED_NOW });

  const [first, second] = await Promise.all([service.sync(), service.sync({ userId: 7 })]);
  assert.equal(first, second);
  assert.equal(client.searches.length, 1);
  assert.equal(client.typeCalls, 1);
});

test("the key is tied to the only user and must be configured", async () => {
  const { database } = memoryDatabase();
  const service = createGarminService({ database, client: fakeClient([]), now: () => FIXED_NOW });
  const wrongUser = await service.sync({ userId: 8 }).catch((caught) => caught);
  assert.equal(wrongUser.status, 403);

  const twoUsers = memoryDatabase({ users: [{ id: 7 }, { id: 8 }] });
  const ambiguous = await createGarminService({ database: twoUsers.database, client: fakeClient([]) })
    .sync().catch((caught) => caught);
  assert.equal(ambiguous.status, 409);

  const unconfigured = createGarminService({ database, client: { configured: false } });
  const notConfigured = await unconfigured.sync().catch((caught) => caught);
  assert.equal(notConfigured.code, "not_configured");
  assert.deepEqual(await unconfigured.getStatus(7), {
    configured: false, lastSyncedAt: null, lastAttemptAt: null, error: null, message: null
  });
});

test("the scheduler runs at startup and logs failures without the key", async () => {
  const { database, state } = memoryDatabase();
  const garmin = fakeGarmin({
    handlers: { token: () => new Response(`denied ${API_KEY}`, { status: 401 }) }
  });
  const client = createGarminClient({ apiKey: API_KEY, fetchImpl: garmin.fetchImpl });
  const service = createGarminService({ database, client, now: () => FIXED_NOW });
  const lines = [];
  const logger = {
    info: (...args) => lines.push(args),
    error: (...args) => lines.push(args)
  };

  const scheduler = startGarminScheduler({ service, intervalMs: 60 * 60 * 1000, logger });
  await new Promise((resolve) => setTimeout(resolve, 20));
  scheduler.stop();

  assert.deepEqual(lines, [["Garmin sync failed:", "key_invalid (HTTP 401)"]]);
  assert.equal(JSON.stringify(lines).includes(API_KEY), false);
  assert.equal(state.syncState.last_error_code, "key_invalid");
  assert.equal(startGarminScheduler({ service: { configured: false } }), null);
});
