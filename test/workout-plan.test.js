// Planned workouts (plan-workouts.plan): plans and weekly repeats, this one / all future
// edits, Move, Missed, Mark done (logged or linked to a matching Oura workout), and the
// two-way sync with a "Workouts" calendar (a fake Calendar API here).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/plan-workouts/routes");
const { createWorkoutPlanSync } = require("../core/workout-plan-sync");
const {
  eventBody, fromEvent, ouraMatch, parseRepeat, planState, repeatDates
} = require("../core/workout-plan");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeCalendar } = require("./helpers/fake-calendar");

// Friday, Dec 18, 2026, noon in Toronto.
const NOW = new Date("2026-12-18T17:00:00.000Z");
const ZONE = "America/Toronto";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RUN = { typeKey: "running", title: "Tempo run", startTime: "07:00", durationSeconds: 2700, targetDistanceMeters: 8000, intensity: "moderate", notes: "Hills" };

async function setup(t, { canWrite = true, oura = true } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database, { timeZone: ZONE });
  const other = await createUser(database, { username: "someone", timeZone: ZONE });
  const fake = fakeCalendar();
  const google = { canWrite };
  const googleCalendar = {
    async getStatus() { return { configured: true, connected: true, canWriteMeals: google.canWrite }; },
    async listEvents() { return []; }
  };
  const workoutSync = createWorkoutPlanSync({ database, googleCalendar, calendarApiFor: async () => fake.api });
  const ouraService = { async getStatus() { return { configured: false, connected: false }; }, client: {} };
  const app = express();
  app.use(express.json());
  let current = user;
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: ZONE };
    req.now = () => NOW;
    req.today = () => today(ZONE, NOW);
    req.features = async () => ({ on: new Set(["plan-workouts", "plan-workouts.log", "plan-workouts.plan", ...(oura ? ["plan-workouts.oura"] : [])]) });
    next();
  });
  app.use("/api/plan-workouts", createRouter({ database, oura: ouraService, googleCalendar, workoutSync, autoSyncPlans: false, logger: { error() {} } }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error.message) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/plan-workouts`;
  async function call(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }
  const as = (who) => { current = who === "other" ? other : user; };
  const plans = async (month = "2026-12") => Object.values((await call("GET", `/calendar?month=${month}`)).body.days)
    .flatMap((day) => day.planned || [])
    .sort((a, b) => `${a.date} ${a.startTime} ${a.id.padStart(8, "0")}`.localeCompare(`${b.date} ${b.startTime} ${b.id.padStart(8, "0")}`));
  const calendarId = async () => (await database.query("SELECT google_calendar_id FROM app_calendars WHERE user_id = $1", [user.id])).rows[0]?.google_calendar_id;
  return { database, user, fake, google, call, as, plans, calendarId };
}

async function addOura(database, userId, { category = "run", typeKey = "running", start, minutes = 40, ouraId = "o1" }) {
  const startDate = new Date(start);
  const { rows } = await database.query(
    `INSERT INTO oura_workouts (user_id, oura_id, activity, type_key, category, start_time, end_time, start_time_local, local_date, duration_seconds, distance_meters)
     VALUES ($1, $2, 'running', $3, $4, $5, $6, $7, $8, $9, 7900) RETURNING id::text AS id`,
    [userId, ouraId, typeKey, category, startDate.toISOString(), new Date(startDate.getTime() + minutes * 60000).toISOString(),
      "2026-12-18 07:10:00", "2026-12-18", minutes * 60]
  );
  return rows[0].id;
}

test("repeat dates, Missed, the Oura match window, and events to and from Google", () => {
  assert.deepEqual(parseRepeat({ weekdays: [4, 2], weeks: 2 }, "2026-12-14"), { weekdays: [2, 4], until: "2026-12-27" });
  assert.deepEqual(repeatDates("2026-12-14", "2026-12-27", [2, 4]), ["2026-12-15", "2026-12-17", "2026-12-22", "2026-12-24"]);
  assert.throws(() => parseRepeat({ weekdays: [], weeks: 2 }, "2026-12-14"), /days it repeats/);
  assert.throws(() => parseRepeat({ weekdays: [1], weeks: 53 }, "2026-12-14"), /1 to 52/);
  assert.throws(() => parseRepeat({ weekdays: [1], until: "2028-01-01" }, "2026-12-14"), /up to a year/);
  assert.throws(() => parseRepeat({ weekdays: [1], until: "2026-12-01" }, "2026-12-14"), /on or after/);

  assert.equal(planState({ status: "planned", local_date: "2026-12-17" }, "2026-12-18"), "missed");
  assert.equal(planState({ status: "planned", local_date: "2026-12-18" }, "2026-12-18"), "planned");
  assert.equal(planState({ status: "done", done_manual_id: "4", local_date: "2026-12-17" }, "2026-12-18"), "done");
  assert.equal(planState({ status: "done", done_manual_id: null, done_oura_id: null, local_date: "2026-12-17" }, "2026-12-18"), "missed",
    "done only while a workout is linked");

  const plan = { local_date: "2026-12-18", start_time_local: "07:00", category: "run" };
  const oura = (id, start, category = "run") => ({ id, category, local_date: "2026-12-18", start_time: start });
  assert.equal(ouraMatch(plan, [oura("far", "2026-12-18T15:30:00Z"), oura("near", "2026-12-18T12:20:00Z"), oura("ride", "2026-12-18T12:00:00Z", "ride")], ZONE).id, "near");
  assert.equal(ouraMatch(plan, [oura("far", "2026-12-18T14:01:00Z")], ZONE), null, "more than 2 hours away");

  const row = { id: 9, type_key: "running", title: "Tempo run", local_date: "2026-12-18", start_time_local: "07:00", duration_seconds: 2700,
    target_distance_meters: "8000", intensity: "moderate", notes: "Hills", status: "planned" };
  const body = eventBody(row, { timeZone: ZONE, markDone: true });
  assert.equal(body.summary, "Run: Tempo run");
  assert.equal(body.transparency, "opaque", "planned workouts are busy");
  assert.deepEqual(body.start, { dateTime: "2026-12-18T07:00:00", timeZone: ZONE });
  assert.deepEqual(body.end, { dateTime: "2026-12-18T07:45:00", timeZone: ZONE });
  assert.equal(body.extendedProperties.private.hubPlanId, "9");
  assert.equal(body.description, "Intensity: Moderate\nTarget: 8 km\nHills\nPlanned in Personal Hub.");
  assert.equal(eventBody({ ...row, status: "done" }, { timeZone: ZONE, markDone: true }).summary, "✓ Run: Tempo run");
  assert.equal(eventBody({ ...row, status: "done" }, { timeZone: ZONE, markDone: false }).summary, "Run: Tempo run");

  const back = fromEvent({ ...body, summary: "✓ Run: Tempo run", start: { dateTime: "2026-12-18T07:00:00-05:00" }, end: { dateTime: "2026-12-18T07:45:00-05:00" } }, { timeZone: ZONE });
  assert.deepEqual(back, {
    date: "2026-12-18", startTime: "07:00",
    fields: { type_key: "running", category: "run", title: "Tempo run", duration_seconds: 2700, target_distance_meters: 8000, intensity: "moderate", notes: "Hills" }
  });
  const typed = fromEvent({ summary: "Bike: Long ride", start: { dateTime: "2026-12-19T09:00:00-05:00" }, end: { dateTime: "2026-12-19T11:30:00-05:00" } }, { timeZone: ZONE });
  assert.deepEqual([typed.fields.type_key, typed.fields.title, typed.fields.duration_seconds], ["cycling", "Long ride", 9000]);
  const plain = fromEvent({ summary: "Climbing with Sam", start: { dateTime: "2026-12-19T18:00:00-05:00" } }, { timeZone: ZONE });
  assert.deepEqual([plain.fields.type_key, plain.fields.title, plain.fields.duration_seconds], ["other", "Climbing with Sam", 3600]);
  assert.equal(fromEvent({ summary: "Race day", start: { date: "2026-12-20" } }, { timeZone: ZONE }).skip, "all_day");
});

test("plans and weekly repeats show on the calendar; Missed is shown, never deleted; kept to their owner", async (t) => {
  const { call, plans, as } = await setup(t);
  const single = await call("POST", "/planned", { ...RUN, date: "2026-12-16" });
  assert.equal(single.status, 201, JSON.stringify(single.body));
  const repeat = await call("POST", "/planned", { ...RUN, title: "Easy run", intensity: "easy", date: "2026-12-14", repeat: { weekdays: [2, 4], weeks: 3 } });
  assert.equal(repeat.status, 201);
  assert.equal(repeat.body.created, 6);
  assert.equal((await call("POST", "/planned", { ...RUN, date: "2026-12-14", repeat: { weekdays: [6], until: "2026-12-14" } })).status, 400);
  assert.equal((await call("POST", "/planned", { ...RUN, typeKey: "climbing", date: "2026-12-14" })).status, 400);
  assert.equal((await call("POST", "/planned", { ...RUN, durationSeconds: 30, date: "2026-12-14" })).status, 400);

  const december = await plans();
  assert.deepEqual(december.map((p) => [p.date, p.title, p.state]), [
    ["2026-12-15", "Easy run", "missed"], ["2026-12-16", "Tempo run", "missed"], ["2026-12-17", "Easy run", "missed"],
    ["2026-12-22", "Easy run", "planned"], ["2026-12-24", "Easy run", "planned"], ["2026-12-29", "Easy run", "planned"],
    ["2026-12-31", "Easy run", "planned"]
  ]);
  assert.ok(december.filter((p) => p.title === "Easy run").every((p) => p.repeats));
  const calendar = (await call("GET", "/calendar?month=2026-12")).body;
  assert.equal(calendar.summary.workouts, 0, "plans aren't counted in the monthly totals");
  const overview = (await call("GET", "/")).body;
  assert.equal(overview.daysSince.run.lastDate, null, "plans don't count as done for Days since");
  assert.equal(overview.google.connected, true);

  const id = december[3].id;
  assert.equal((await call("GET", `/planned/${id}`)).body.series.weekdays.join(), "2,4");
  as("other");
  assert.deepEqual(await plans(), []);
  assert.equal((await call("GET", `/planned/${id}`)).status, 404);
  assert.equal((await call("PATCH", `/planned/${id}`, { ...RUN, scope: "future" })).status, 404);
  assert.equal((await call("POST", `/planned/${id}/move`, { date: "2026-12-26" })).status, 404);
  assert.equal((await call("DELETE", `/planned/${id}?scope=future`)).status, 404);
  assert.equal((await call("GET", `/planned/${id}/done`)).status, 404);
  as("me");
  assert.equal((await plans()).length, 7);
});

test("editing one leaves its repeat; editing all future ones changes the rest and keeps done ones", async (t) => {
  const { call, plans, database } = await setup(t);
  await call("POST", "/planned", { ...RUN, title: "Easy run", date: "2026-12-14", repeat: { weekdays: [2, 4], weeks: 3 } });
  let all = await plans();
  const byDate = (date) => all.find((p) => p.date === date);

  // This one only: Dec 22 becomes a tempo run and leaves the repeat.
  const one = await call("PATCH", `/planned/${byDate("2026-12-22").id}`, { ...RUN, title: "Tempo instead", scope: "one" });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  // Dec 29 done (logged from the plan).
  const done = await call("POST", `/planned/${byDate("2026-12-29").id}/done`, { typeKey: "running", title: "Easy run", date: "2026-12-29", startTime: "07:00", durationSeconds: 2400 });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  all = await plans();
  assert.equal(byDate("2026-12-22").repeats, false);
  assert.equal(byDate("2026-12-29").state, "done");

  // All future from Dec 24: new title and Mon + Thu until Jan 7.
  const future = await call("PATCH", `/planned/${byDate("2026-12-24").id}`, {
    ...RUN, title: "Steady run", startTime: "06:30", scope: "future", repeat: { weekdays: [1, 4], until: "2027-01-07" }
  });
  assert.equal(future.status, 200, JSON.stringify(future.body));
  const after = [...await plans(), ...await plans("2027-01")];
  assert.deepEqual(after.map((p) => [p.date, p.title, p.startTime]), [
    ["2026-12-15", "Easy run", "07:00"], ["2026-12-17", "Easy run", "07:00"], ["2026-12-22", "Tempo instead", "07:00"],
    ["2026-12-24", "Steady run", "06:30"], ["2026-12-28", "Steady run", "06:30"], ["2026-12-29", "Easy run", "07:00"],
    ["2026-12-31", "Steady run", "06:30"], ["2027-01-04", "Steady run", "06:30"], ["2027-01-07", "Steady run", "06:30"]
  ]);
  assert.equal(after.find((p) => p.date === "2026-12-29").state, "done", "done ones are left alone");
  const { rows: series } = await database.query("SELECT starts_on::text, until_on::text FROM planned_workout_series ORDER BY id");
  assert.deepEqual(series.map((s) => [s.starts_on, s.until_on]), [["2026-12-14", "2026-12-23"], ["2026-12-24", "2027-01-07"]]);

  // Same pattern, new time: existing days change, a day deleted on its own doesn't come back.
  await call("DELETE", `/planned/${after.find((p) => p.date === "2026-12-28").id}`);
  await call("PATCH", `/planned/${after.find((p) => p.date === "2026-12-31").id}`, { ...RUN, title: "Steady run", startTime: "08:00", scope: "future" });
  const later = [...await plans(), ...await plans("2027-01")].filter((p) => p.date >= "2026-12-24");
  assert.deepEqual(later.map((p) => [p.date, p.startTime]), [["2026-12-24", "06:30"], ["2026-12-29", "07:00"], ["2026-12-31", "08:00"], ["2027-01-04", "08:00"], ["2027-01-07", "08:00"]]);

  // Move one to another day; delete this and future.
  const moved = await call("POST", `/planned/${later.find((p) => p.date === "2027-01-04").id}/move`, { date: "2027-01-05" });
  assert.equal(moved.status, 200);
  const removed = await call("DELETE", `/planned/${later.find((p) => p.date === "2026-12-31").id}?scope=future`);
  assert.equal(removed.body.removed, 2, "Dec 31 and Jan 7; the moved one left the repeat");
  const left = [...await plans(), ...await plans("2027-01")].filter((p) => p.date >= "2026-12-24");
  assert.deepEqual(left.map((p) => [p.date, p.repeats]), [["2026-12-24", true], ["2026-12-29", false], ["2027-01-05", false]]);
});

test("Mark done logs the workout from the plan, or links a matching Oura workout instead of a duplicate", async (t) => {
  const { call, plans, database, user } = await setup(t);
  await call("POST", "/planned", { ...RUN, date: "2026-12-18" });
  await call("POST", "/planned", { ...RUN, title: "Evening swim", typeKey: "swimming", startTime: "19:00", date: "2026-12-18" });
  let [run, swim] = await plans();

  // An Oura run at 7:10 the same morning: suggested.
  const ouraId = await addOura(database, user.id, { start: "2026-12-18T12:10:00Z" });
  const offer = await call("GET", `/planned/${run.id}/done`);
  assert.equal(offer.status, 200);
  assert.equal(offer.body.match.id, ouraId);
  assert.equal(offer.body.workout.title, "Tempo run");
  assert.equal(offer.body.workout.distanceMeters, 8000);
  assert.equal((await call("GET", `/planned/${swim.id}/done`)).body.match, null, "a swim doesn't match a run");

  assert.equal((await call("POST", `/planned/${swim.id}/link`, { ouraId })).status, 409);
  const linked = await call("POST", `/planned/${run.id}/link`, { ouraId });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  [run, swim] = await plans();
  assert.equal(run.state, "done");
  assert.equal(run.doneOuraId, ouraId);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM manual_workouts")).rows[0].n, 0, "no duplicate logged");
  assert.equal((await call("POST", `/planned/${run.id}/done`, { typeKey: "running", title: "x", date: "2026-12-18", startTime: "07:00", durationSeconds: 60 })).status, 409);

  // The swim: logged from the plan, edited before saving.
  const logged = await call("POST", `/planned/${swim.id}/done`, { typeKey: "swimming", title: "Evening swim", date: "2026-12-18", startTime: "19:15", durationSeconds: 1800, distanceMeters: 1500 });
  assert.equal(logged.status, 201, JSON.stringify(logged.body));
  const calendar = (await call("GET", "/calendar?month=2026-12")).body;
  assert.equal(calendar.summary.workouts, 2, "the Oura run and the logged swim");
  assert.equal(calendar.days["2026-12-18"].planned.every((p) => p.state === "done"), true);

  // Deleting the logged workout puts the plan back; Undo works for the Oura link.
  assert.equal((await call("DELETE", `/manual/${logged.body.id}`)).status, 204);
  assert.equal((await plans())[1].state, "planned");
  assert.equal((await call("POST", `/planned/${run.id}/undo`)).status, 200);
  assert.equal((await plans())[0].state, "planned");
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM oura_workouts")).rows[0].n, 1, "the Oura workout stays");
});

test("without the Oura part, Mark done never suggests or links Oura", async (t) => {
  const { call, plans, database, user } = await setup(t, { oura: false });
  await call("POST", "/planned", { ...RUN, date: "2026-12-18" });
  const [run] = await plans();
  const ouraId = await addOura(database, user.id, { start: "2026-12-18T12:10:00Z" });
  assert.equal((await call("GET", `/planned/${run.id}/done`)).body.match, null);
  assert.equal((await call("POST", `/planned/${run.id}/link`, { ouraId })).status, 404);
});

test("plans sync to a busy Workouts calendar only; done gets ✓ (a setting); edits in Google come back", async (t) => {
  const { call, plans, fake, calendarId, database } = await setup(t);
  await call("POST", "/planned", { ...RUN, date: "2026-12-18" });
  await call("POST", "/planned", { ...RUN, title: "Easy run", date: "2026-12-21", repeat: { weekdays: [1, 3], weeks: 1 } });
  const first = await call("POST", "/planned/sync");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.result.pushed, { created: 3, changed: 0, deleted: 0 });
  const id = await calendarId();
  assert.equal(fake.calendars.get(id).summary, "Workouts");
  let events = fake.google.events(id);
  assert.ok(events.every((e) => e.transparency === "opaque" && e.extendedProperties.private.hubPlanId));
  assert.equal(events.length, 3, "each repeat is its own event, with no recurrence rule");
  assert.ok(events.every((e) => !e.recurrence));

  // Done: the title gets ✓; turning the setting off takes it away; Missed is left alone.
  const [today] = await plans();
  await call("POST", `/planned/${today.id}/done`, { typeKey: "running", title: "Tempo run", date: "2026-12-18", startTime: "07:00", durationSeconds: 2700 });
  await call("POST", "/planned/sync");
  const titleOf = (planId) => fake.google.events(id).find((e) => e.extendedProperties?.private?.hubPlanId === planId).summary;
  assert.equal(titleOf(today.id), "✓ Run: Tempo run");
  assert.equal((await call("PUT", "/planned/settings", { markDone: false })).body.google.markDone, false);
  await call("POST", "/planned/sync");
  assert.equal(titleOf(today.id), "Run: Tempo run");

  // In Google: one moved and renamed with a new sport, one deleted, one typed, one all-day.
  const [, monday, wednesday] = await plans();
  // By the event ID the plan is linked to (events typed in Google have no plan ID).
  const eventIds = async () => new Map((await database.query("SELECT id::text AS id, google_event_id FROM planned_workouts")).rows.map((r) => [r.id, r.google_event_id]));
  let links = await eventIds();
  const eventOf = (planId) => fake.google.events(id).find((e) => e.id === links.get(planId));
  fake.google.edit(id, eventOf(monday.id).id, {
    summary: "Ride: Spin class", start: { dateTime: "2026-12-22T18:00:00-05:00" }, end: { dateTime: "2026-12-22T19:00:00-05:00" }
  });
  fake.google.remove(id, eventOf(wednesday.id).id);
  fake.google.add(id, { summary: "Swim: Masters", start: { dateTime: "2026-12-26T08:00:00-05:00" }, end: { dateTime: "2026-12-26T09:00:00-05:00" } });
  fake.google.add(id, { summary: "Race weekend", start: { date: "2026-12-27" }, end: { date: "2026-12-28" } });
  const pulled = await call("POST", "/planned/sync");
  assert.deepEqual(pulled.body.result.pulled, { added: 1, updated: 1, removed: 1, skipped: 1 });
  assert.equal(pulled.body.google.skippedAllDay, 1);
  const all = await plans();
  const spin = all.find((p) => p.id === monday.id);
  assert.deepEqual([spin.date, spin.startTime, spin.typeKey, spin.title, spin.durationSeconds, spin.fromGoogle, spin.repeats],
    ["2026-12-22", "18:00", "cycling", "Spin class", 3600, true, false]);
  assert.equal(all.some((p) => p.id === wednesday.id), false);
  const masters = all.find((p) => p.title === "Masters");
  assert.deepEqual([masters.typeKey, masters.date, masters.startTime], ["swimming", "2026-12-26", "08:00"]);

  // Most recent edit wins: the app edits after Google's change.
  links = await eventIds();
  fake.google.edit(id, eventOf(masters.id).id, { summary: "Swim: Masters (Google)" });
  await sleep(15);
  await call("PATCH", `/planned/${masters.id}`, { ...RUN, typeKey: "swimming", title: "Masters (app)", startTime: "08:00", durationSeconds: 3600, targetDistanceMeters: null, intensity: null, notes: "", scope: "one" });
  await call("POST", "/planned/sync");
  assert.equal(eventOf(masters.id).summary, "Swim: Masters (app)");

  // A full re-list on 410 keeps every plan.
  const before = (await plans()).length;
  fake.google.expireTokens();
  assert.equal((await call("POST", "/planned/sync")).status, 200);
  assert.equal((await plans()).length, before);

  // Only the Workouts calendar was written.
  assert.deepEqual([...new Set(fake.writes.map(([, calendar]) => calendar))], [id]);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM meal_settings")).rows[0].n, 0, "the Meals calendar isn't touched");
});

test("without the app-calendar permission the sync row asks to reconnect; nothing is written", async (t) => {
  const { call, fake, google } = await setup(t, { canWrite: false });
  await call("POST", "/planned", { ...RUN, date: "2026-12-18" });
  const blocked = await call("POST", "/planned/sync");
  assert.equal(blocked.body.result.skipped, "needs_scope");
  assert.equal(blocked.body.google.error, "needs_scope");
  assert.match(blocked.body.google.message, /Reconnect Google/);
  assert.equal((await call("GET", "/")).body.google.canWrite, false);
  assert.equal(fake.writes.length, 0);
  google.canWrite = true;
  assert.equal((await call("POST", "/planned/sync")).body.result.pushed.created, 1);
});
