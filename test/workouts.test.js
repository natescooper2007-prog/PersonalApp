const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { buildCalendar, createRouter, daysBetween } = require("../sections/workouts/routes");
const { parseManualWorkout, SPORTS } = require("../sections/workouts/manual");
const { GarminError } = require("../core/garmin");

const NO_GARMIN = {
  async getStatus() { return { configured: false, lastSyncedAt: null, lastAttemptAt: null, error: null, message: null }; }
};

function createMemoryDatabase() {
  const state = {
    logs: new Map(),
    checks: new Set(),
    queries: [],
    released: 0
  };
  const database = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      state.queries.push({ sql: normalized, values });
      if (normalized.startsWith("SELECT id, kind, note, local_date::text AS local_date, created_at")) {
        return {
          rows: [...state.logs.values()].map((row, index) => ({
            id: index + 1,
            kind: row.kind,
            note: row.note,
            local_date: row.localDate,
            created_at: new Date("2026-12-17T17:00:00Z")
          }))
        };
      }
      if (normalized.startsWith("SELECT kind, MAX(local_date)")) {
        return {
          rows: [...state.logs.values()].map((row) => ({
            kind: row.kind,
            last_date: row.localDate
          }))
        };
      }
      if (normalized.startsWith("SELECT garmin_activity_id")) return { rows: [] };
      if (normalized.startsWith("SELECT category, MAX(local_date)")) return { rows: [] };
      return { rows: [], rowCount: 1 };
    },
    async connect() {
      return {
        async query(sql, values = []) {
          const normalized = sql.replace(/\s+/g, " ").trim();
          state.queries.push({ sql: normalized, values });
          if (normalized.startsWith("INSERT INTO workout_logs")) {
            const [userId, localDate, kind, note] = values;
            state.logs.set(`${userId}:${localDate}:${kind}`, { userId, localDate, kind, note });
          } else if (normalized.startsWith("DELETE FROM workout_logs")) {
            const [userId, localDate, kind] = values;
            state.logs.delete(`${userId}:${localDate}:${kind}`);
          } else if (normalized.startsWith("INSERT INTO daily_checks")) {
            const [userId, localDate] = values;
            state.checks.add(`${userId}:11:${localDate}`);
          } else if (normalized.startsWith("DELETE FROM daily_checks")) {
            const [userId, localDate] = values;
            state.checks.delete(`${userId}:11:${localDate}`);
          }
          return { rows: [], rowCount: 1 };
        },
        release() { state.released += 1; }
      };
    }
  };
  return { database, state };
}

async function startServer(t, { database, garmin = NO_GARMIN } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.today = () => ({ date: "2026-12-17" });
    // 2026-12-17 18:40 in Toronto.
    req.now = () => new Date("2026-12-17T23:40:00Z");
    next();
  });
  app.use("/api/workouts", createRouter({ database, garmin }));
  app.use((error, _req, res, _next) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("quick logs toggle transactionally and Stretch checks the Home daily item", async (t) => {
  const { database, state } = createMemoryDatabase();
  const base = await startServer(t, { database });

  const logged = await fetch(`${base}/api/workouts/logs/stretch`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ logged: true, note: "Mobility work" })
  });
  assert.equal(logged.status, 200);
  assert.deepEqual(await logged.json(), {
    kind: "stretch",
    logged: true,
    date: "2026-12-17",
    note: "Mobility work"
  });
  assert.equal(state.logs.get("7:2026-12-17:stretch").note, "Mobility work");
  assert.equal(state.checks.has("7:11:2026-12-17"), true);

  const undo = await fetch(`${base}/api/workouts/logs/stretch`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ logged: false })
  });
  assert.equal(undo.status, 200);
  assert.equal(state.logs.has("7:2026-12-17:stretch"), false);
  assert.equal(state.checks.has("7:11:2026-12-17"), false);
  assert.equal(state.released, 2);
  assert.ok(state.queries.every(({ values }) => values.every((value) => value !== undefined)));
});

test("quick-log database failures roll back and always release the pooled client", async (t) => {
  let released = 0;
  const statements = [];
  const database = {
    async query() { return { rows: [] }; },
    async connect() {
      return {
        async query(sql) {
          statements.push(sql.trim());
          if (sql.includes("INSERT INTO workout_logs")) throw new Error("database write failed");
          return { rows: [], rowCount: 1 };
        },
        release() { released += 1; }
      };
    }
  };
  const base = await startServer(t, { database });
  const response = await fetch(`${base}/api/workouts/logs/legs`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ logged: true })
  });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "database write failed" });
  assert.equal(statements.includes("ROLLBACK"), true);
  assert.equal(released, 1);
});

function garminRow(overrides) {
  return {
    garmin_activity_id: "99",
    type_key: "running",
    category: "run",
    name: "Trail",
    start_time: new Date("2026-12-16T17:00:00Z"),
    start_time_local: "2026-12-16T12:00:00",
    local_date: "2026-12-16",
    duration_seconds: 1800,
    distance_meters: "5100.00",
    elevation_gain_meters: "42.00",
    ...overrides
  };
}

function manualRow(overrides) {
  return {
    id: "5",
    type_key: "running",
    category: "run",
    title: "Evening Run",
    start_time: new Date("2026-12-16T23:10:00Z"),
    start_time_local: "2026-12-16T18:10:00",
    local_date: "2026-12-16",
    duration_seconds: 1680,
    distance_meters: "5000.00",
    elevation_gain_meters: null,
    effort: 7,
    notes: "Felt good",
    ...overrides
  };
}

function logRow(id, kind, localDate, hour = 17) {
  return {
    id,
    kind,
    note: "",
    local_date: localDate,
    created_at: new Date(`${localDate}T${String(hour).padStart(2, "0")}:00:00Z`)
  };
}

test("the overview returns today's logs and nine days-since tiles from every source", async (t) => {
  const { database, state } = createMemoryDatabase();
  database.query = async (sql, values = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    state.queries.push({ sql: normalized, values });
    if (normalized.startsWith("SELECT kind, note FROM workout_logs")) {
      assert.deepEqual(values, [7, "2026-12-17"]);
      return { rows: [{ kind: "legs", note: "Squats" }] };
    }
    if (normalized.startsWith("SELECT kind, MAX(local_date)::text AS last_date FROM (")) {
      assert.match(normalized, /FROM garmin_activities/);
      assert.match(normalized, /FROM manual_workouts/);
      assert.deepEqual(values, [7, ["legs", "chest", "back", "shoulders"], ["walking", "casual_walking", "speed_walking", "hiking"]]);
      return { rows: [
        { kind: "legs", last_date: "2026-12-17" },
        { kind: "strength", last_date: "2026-12-17" },
        { kind: "stretch", last_date: "2026-12-12" },
        { kind: "run", last_date: "2026-12-16" },
        { kind: "other", last_date: "2026-12-01" }
      ] };
    }
    throw new Error(`Unexpected query: ${normalized}`);
  };
  const garmin = {
    async getStatus() { return { configured: true, lastSyncedAt: null, lastAttemptAt: null, error: null, message: null }; }
  };
  const base = await startServer(t, { database, garmin });
  const body = await (await fetch(`${base}/api/workouts`)).json();

  assert.equal(body.date, "2026-12-17");
  assert.deepEqual(body.todayLogs, [{ kind: "legs", note: "Squats" }]);
  assert.deepEqual(Object.keys(body.daysSince), [
    "legs", "chest", "back", "shoulders", "strength", "stretch", "run", "ride", "swim"
  ]);
  assert.deepEqual(body.daysSince.legs, { lastDate: "2026-12-17", days: 0 });
  assert.equal(body.daysSince.strength.days, 0);
  assert.equal(body.daysSince.stretch.days, 5);
  assert.equal(body.daysSince.run.days, 1);
  assert.deepEqual(body.daysSince.swim, { lastDate: null, days: null });
  assert.equal(body.history, undefined);
  assert.equal(body.garmin.configured, true);
});

test("the calendar nests same-day Garmin strength and stretch in quick logs and counts each session once", () => {
  const calendar = buildCalendar({
    month: "2026-12",
    logRows: [
      logRow("1", "legs", "2026-12-15", 17),
      logRow("2", "back", "2026-12-15", 18),
      logRow("3", "stretch", "2026-12-14")
    ],
    garminRows: [
      garminRow({ garmin_activity_id: "1", type_key: "strength_training", category: "strength", name: "Strength",
        local_date: "2026-12-15", start_time: new Date("2026-12-15T15:00:00Z"), duration_seconds: 600, distance_meters: "0", elevation_gain_meters: null }),
      garminRow({ garmin_activity_id: "2", type_key: "yoga", category: "stretch", name: "Yoga", local_date: "2026-12-14", duration_seconds: 900 }),
      garminRow({ garmin_activity_id: "3", type_key: "strength_training", category: "strength", name: "Gym", local_date: "2026-12-13", duration_seconds: 1200, distance_meters: "0" }),
      garminRow({ garmin_activity_id: "4", type_key: "pilates", category: "stretch", name: "Pilates", local_date: "2026-12-15", duration_seconds: 300, distance_meters: "0" }),
      garminRow({ garmin_activity_id: "5", local_date: "2026-12-15" })
    ],
    manualRows: [manualRow()]
  });

  const dec15 = calendar.days["2026-12-15"];
  // Chronological within the day; Garmin "Strength" is nested in Legs, not listed.
  assert.deepEqual(dec15.entries.map((entry) => entry.id), ["log-1", "log-2", "garmin-4", "garmin-5"]);
  const legs = dec15.entries.find((entry) => entry.id === "log-1");
  assert.equal(legs.category, "strength");
  assert.deepEqual(legs.linked.map((entry) => entry.id), ["garmin-1"]);
  assert.deepEqual(dec15.entries.find((entry) => entry.id === "log-2").linked, []);
  assert.deepEqual(dec15.categories, ["strength", "stretch", "run"]);

  assert.deepEqual(calendar.days["2026-12-14"].entries.map((entry) => entry.id), ["log-3"]);
  assert.deepEqual(calendar.days["2026-12-14"].entries[0].linked.map((entry) => entry.title), ["Yoga"]);
  assert.deepEqual(calendar.days["2026-12-13"].entries.map((entry) => entry.id), ["garmin-3"]);

  const manual = calendar.days["2026-12-16"].entries[0];
  assert.deepEqual(manual, {
    id: "manual-5",
    manualId: "5",
    source: "manual",
    category: "run",
    typeKey: "running",
    title: "Evening Run",
    localDate: "2026-12-16",
    startDate: "2026-12-16T23:10:00.000Z",
    startTimeLocal: "2026-12-16T18:10:00",
    durationSeconds: 1680,
    distanceMeters: 5000,
    elevationGainMeters: null,
    effort: 7,
    note: "Felt good",
    linked: []
  });

  // 3 quick logs + 3 Garmin entries of their own + 1 manual; nested Garmin sessions add
  // their time but are not extra workouts.
  assert.deepEqual(calendar.summary, {
    workouts: 7,
    durationSeconds: 600 + 900 + 1200 + 300 + 1800 + 1680,
    distanceMeters: 5100 + 5100 + 5000
  });
});

test("the calendar endpoint reads one month for the user and rejects bad months", async (t) => {
  const { database, state } = createMemoryDatabase();
  const seen = [];
  database.query = async (sql, values = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    state.queries.push({ sql: normalized, values });
    seen.push(values);
    if (normalized.includes("FROM workout_logs")) return { rows: [logRow("1", "chest", "2026-11-03")] };
    if (normalized.includes("FROM garmin_activities")) return { rows: [] };
    if (normalized.includes("FROM manual_workouts")) {
      return { rows: [manualRow({ type_key: "walking", category: "other", local_date: "2026-11-30",
        start_time_local: "2026-11-30T07:00:00", distance_meters: null })] };
    }
    throw new Error(`Unexpected query: ${normalized}`);
  };
  const base = await startServer(t, { database });

  const body = await (await fetch(`${base}/api/workouts/calendar?month=2026-11`)).json();
  assert.deepEqual(seen, [[7, "2026-11-01", "2026-12-01"], [7, "2026-11-01", "2026-12-01"], [7, "2026-11-01", "2026-12-01"]]);
  assert.equal(body.month, "2026-11");
  assert.deepEqual(Object.keys(body.days).sort(), ["2026-11-03", "2026-11-30"]);
  assert.deepEqual(body.days["2026-11-30"].categories, ["other"]);
  assert.deepEqual(body.summary, { workouts: 2, durationSeconds: 1680, distanceMeters: 0 });

  seen.length = 0;
  await fetch(`${base}/api/workouts/calendar?month=2026-12`);
  assert.deepEqual(seen[0], [7, "2026-12-01", "2027-01-01"]);

  for (const month of ["2026-13", "26-11", "2026-1", "x"]) {
    const response = await fetch(`${base}/api/workouts/calendar?month=${month}`);
    assert.equal(response.status, 400, month);
  }
  const defaulted = await (await fetch(`${base}/api/workouts/calendar`)).json();
  assert.equal(defaulted.month, "2026-12");
});

test("manual workouts are validated and mapped to Garmin categories", () => {
  const base = {
    typeKey: "running",
    title: "  Evening Run ",
    date: "2026-12-16",
    startTime: "18:10",
    durationSeconds: 1680,
    distanceMeters: 5000,
    elevationGainMeters: 35,
    effort: 7,
    notes: " Felt good "
  };
  assert.deepEqual(parseManualWorkout(base, "America/Toronto"), {
    typeKey: "running",
    category: "run",
    title: "Evening Run",
    startTime: "2026-12-16T23:10:00.000Z",
    startTimeLocal: "2026-12-16 18:10:00",
    localDate: "2026-12-16",
    durationSeconds: 1680,
    distanceMeters: 5000,
    elevationGainMeters: 35,
    effort: 7,
    notes: "Felt good"
  });

  const categories = Object.fromEntries(SPORTS.map((sport) => [
    sport.id,
    parseManualWorkout({ ...base, typeKey: sport.typeKey }, "America/Toronto").category
  ]));
  assert.deepEqual(categories, {
    run: "run", ride: "ride", swim: "swim", walk: "other", hike: "other", strength: "strength",
    yoga: "stretch", hiit: "other", row: "other", ski: "other", other: "other"
  });

  // Distance and elevation are dropped for sports where they don't apply.
  const strength = parseManualWorkout({ ...base, typeKey: "strength_training" }, "America/Toronto");
  assert.equal(strength.distanceMeters, null);
  assert.equal(strength.elevationGainMeters, null);
  const swim = parseManualWorkout({ ...base, typeKey: "swimming" }, "America/Toronto");
  assert.equal(swim.distanceMeters, 5000);
  assert.equal(swim.elevationGainMeters, null);
  assert.equal(parseManualWorkout({ ...base, effort: null, distanceMeters: null }, "America/Toronto").effort, null);

  const invalid = [
    { typeKey: "sailing_v2" },
    { title: "" },
    { title: "x".repeat(121) },
    { date: "2026-02-30" },
    { startTime: "25:00" },
    { startTime: "6:10" },
    // Skipped by the daylight-saving change in Toronto.
    { date: "2026-03-08", startTime: "02:30" },
    { durationSeconds: 0 },
    { durationSeconds: 12.5 },
    { durationSeconds: 360000 },
    { distanceMeters: -1 },
    { distanceMeters: "5000" },
    { elevationGainMeters: 30000 },
    { effort: 0 },
    { effort: 11 },
    { effort: 6.5 },
    { notes: "x".repeat(1001) }
  ];
  for (const change of invalid) {
    assert.throws(() => parseManualWorkout({ ...base, ...change }, "America/Toronto"),
      (error) => error.status === 400, JSON.stringify(change));
  }
});

test("manual workout routes create, read, edit and delete only the user's own rows", async (t) => {
  const { database, state } = createMemoryDatabase();
  const rows = new Map();
  let nextId = 40;
  database.query = async (sql, values = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    state.queries.push({ sql: normalized, values });
    if (normalized.startsWith("INSERT INTO manual_workouts")) {
      const id = String(nextId++);
      rows.set(id, { userId: values[0], values: values.slice(1) });
      return { rows: [{ id }] };
    }
    if (normalized.startsWith("SELECT id, type_key")) {
      const row = rows.get(values[1]);
      if (!row || row.userId !== values[0]) return { rows: [] };
      const [typeKey, category, title, startTime, startTimeLocal, localDate, duration, distance, elevation, effort, notes] = row.values;
      return { rows: [{
        id: values[1], type_key: typeKey, category, title, start_time: new Date(startTime),
        start_time_local: startTimeLocal.replace(" ", "T"), local_date: localDate,
        duration_seconds: duration, distance_meters: distance === null ? null : String(distance),
        elevation_gain_meters: elevation, effort, notes
      }] };
    }
    if (normalized.startsWith("UPDATE manual_workouts")) {
      const row = rows.get(values[1]);
      if (!row || row.userId !== values[0]) return { rowCount: 0 };
      row.values = values.slice(2);
      return { rowCount: 1 };
    }
    if (normalized.startsWith("DELETE FROM manual_workouts")) {
      const row = rows.get(values[1]);
      if (!row || row.userId !== values[0]) return { rowCount: 0 };
      rows.delete(values[1]);
      return { rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${normalized}`);
  };
  const base = await startServer(t, { database });
  const send = (method, path, body) => fetch(`${base}/api/workouts${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  const defaults = await (await send("GET", "/manual/new")).json();
  assert.equal(defaults.date, "2026-12-17");
  assert.equal(defaults.startTime, "18:40");
  assert.equal(defaults.sports.length, 11);
  assert.deepEqual(defaults.sports[0], { id: "run", label: "Run", typeKey: "running", distance: true, elevation: true });

  const created = await send("POST", "/manual", {
    typeKey: "cycling", title: "Evening Ride", date: "2026-12-16", startTime: "18:10",
    durationSeconds: 3725, distanceMeters: 30250.5, elevationGainMeters: 210, effort: null, notes: ""
  });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { id: "40", date: "2026-12-16" });
  assert.equal(rows.get("40").userId, 7);
  assert.equal(rows.get("40").values[1], "ride");

  const read = await (await send("GET", "/manual/40")).json();
  assert.deepEqual(read.workout, {
    id: "40", typeKey: "cycling", title: "Evening Ride", date: "2026-12-16", startTime: "18:10",
    durationSeconds: 3725, distanceMeters: 30250.5, elevationGainMeters: 210, effort: null, notes: ""
  });

  const edited = await send("PATCH", "/manual/40", {
    typeKey: "yoga", title: "Yoga", date: "2026-12-15", startTime: "07:00",
    durationSeconds: 1800, distanceMeters: 999, effort: 3, notes: "Slow"
  });
  assert.deepEqual(await edited.json(), { id: "40", date: "2026-12-15" });
  assert.equal(rows.get("40").values[1], "stretch");
  assert.equal(rows.get("40").values[7], null);

  const badInput = await send("POST", "/manual", { typeKey: "running" });
  assert.equal(badInput.status, 400);

  rows.set("77", { userId: 8, values: rows.get("40").values });
  assert.equal((await send("GET", "/manual/77")).status, 404);
  assert.equal((await send("PATCH", "/manual/77", { typeKey: "yoga", title: "x", date: "2026-12-15", startTime: "07:00", durationSeconds: 60 })).status, 404);
  assert.equal((await send("DELETE", "/manual/77")).status, 404);
  assert.equal((await send("GET", "/manual/abc")).status, 404);

  assert.equal((await send("DELETE", "/manual/40")).status, 204);
  assert.equal(rows.has("40"), false);
  assert.equal(rows.has("77"), true);
});

test("Sync now syncs for the logged-in user and returns the new status", async (t) => {
  const { database } = createMemoryDatabase();
  const requests = [];
  const garmin = {
    async sync(options) {
      requests.push(options);
      return { startDate: "2026-12-09", fetched: 3, skipped: 0, added: 2, updated: 1 };
    },
    async getStatus() {
      return { configured: true, lastSyncedAt: "2026-12-18T04:30:00.000Z", lastAttemptAt: "2026-12-18T04:30:00.000Z", error: null, message: null };
    }
  };
  const base = await startServer(t, { database, garmin });
  const response = await fetch(`${base}/api/workouts/garmin/sync`, { method: "POST" });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(requests, [{ userId: 7 }]);
  assert.equal(body.added, 2);
  assert.equal(body.status.lastSyncedAt, "2026-12-18T04:30:00.000Z");
});

test("Sync now reports a rejected Garmin key clearly", async (t) => {
  const { database } = createMemoryDatabase();
  const garmin = {
    async sync() { throw new GarminError("key_invalid", { httpStatus: 401 }); },
    async getStatus() {
      return { configured: true, lastSyncedAt: null, lastAttemptAt: null, error: "key_invalid", message: "Garmin key invalid or expired." };
    }
  };
  const base = await startServer(t, { database, garmin });

  const sync = await fetch(`${base}/api/workouts/garmin/sync`, { method: "POST" });
  assert.equal(sync.status, 502);
  assert.deepEqual(await sync.json(), { error: "Garmin key invalid or expired." });

  const status = await fetch(`${base}/api/workouts/garmin/status`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).message, "Garmin key invalid or expired.");
});

test("days-since calculations are date-only and clamp future entries to today", () => {
  assert.equal(daysBetween("2026-12-17", "2026-12-16"), 1);
  assert.equal(daysBetween("2026-12-17", "2026-12-17"), 0);
  assert.equal(daysBetween("2026-12-17", "2026-12-18"), 0);
  assert.equal(daysBetween("2026-12-17", null), null);
});

test("speed: run min/km, ride km/h, swim /100 m; any two of distance, time and speed give the third", async () => {
  const { parseSpeed, solve, speedKind, speedLabel, speedText } = await import("../public/sections/workouts/pace.js");
  assert.deepEqual(["running", "treadmill_running", "cycling", "indoor_cycling", "swimming", "lap_swimming", "walking", "hiking", "indoor_rowing", "resort_skiing"].map(speedKind),
    ["run", "run", "ride", "ride", "swim", "swim", null, null, null, null]);
  assert.equal(speedText("run", parseSpeed("run", "5:30")), "5:30");
  assert.equal(speedText("ride", parseSpeed("ride", "28,5")), "28.5");
  assert.equal(speedText("swim", parseSpeed("swim", "1:55")), "1:55");
  for (const bad of ["5:75", "abc", "0", "0:00"]) assert.ok(Number.isNaN(parseSpeed("run", bad)), bad);
  assert.equal(parseSpeed("run", "  "), null);

  // 10 km at 5:30 /km -> 55:00; 10 km in 50:00 -> 5:00 /km; 5:00 /km for 30 min -> 6 km.
  assert.deepEqual(solve({ meters: 10000, seconds: null, speed: parseSpeed("run", "5:30") }, "speed"), { field: "seconds", value: 3300 });
  const paced = solve({ meters: 10000, seconds: 3000, speed: null }, "seconds");
  assert.equal(speedText("run", paced.value), "5:00");
  assert.deepEqual(solve({ meters: null, seconds: 1800, speed: parseSpeed("run", "5:00") }, "seconds"), { field: "meters", value: 6000 });
  // Ride: 40 km at 25 km/h -> 1:36:00. Swim: 1500 m at 2:00 /100 m -> 30:00.
  assert.deepEqual(solve({ meters: 40000, seconds: null, speed: parseSpeed("ride", "25") }, "speed"), { field: "seconds", value: 5760 });
  assert.deepEqual(solve({ meters: 1500, seconds: null, speed: parseSpeed("swim", "2:00") }, "meters"), { field: "seconds", value: 1800 });

  // All three set: the distance is kept; changing it moves the time unless you typed the time last.
  const all = { meters: 12000, seconds: 3000, speed: 10000 / 3000 };
  assert.equal(solve(all, "seconds", "speed").field, "speed", "time changed after a speed: speed follows, distance kept");
  assert.equal(solve(all, "speed", "seconds").field, "seconds", "speed changed: time follows, distance kept");
  assert.equal(solve(all, "meters", "seconds").field, "speed", "time typed before: speed follows");
  assert.equal(solve(all, "meters", "speed").field, "seconds", "speed typed before: time follows");
  assert.equal(solve({ meters: null, seconds: 1800, speed: null }, "seconds"), null, "one field: nothing to work out");

  assert.equal(speedLabel("running", 10000, 3300), "5:30 /km");
  assert.equal(speedLabel("cycling", 40000, 5760), "25 km/h");
  assert.equal(speedLabel("swimming", 1500, 1725), "1:55 /100 m");
  assert.equal(speedLabel("walking", 5000, 3000), null);
  assert.equal(speedLabel("running", null, 3000), null);
});
