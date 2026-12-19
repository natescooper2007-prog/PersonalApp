const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/home/routes");
const { addMonths, isValidDate, nextOccurrence } = require("../core/reminders");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");

test("repeat dates: weekly from the anchor, month ends clamp without drifting, leap years", () => {
  assert.equal(nextOccurrence("2026-12-18", "daily", "2026-12-18"), "2026-12-19");
  assert.equal(nextOccurrence("2026-12-18", "daily", "2026-12-25"), "2026-12-26");
  assert.equal(nextOccurrence("2026-12-14", "weekly", "2026-12-16"), "2026-12-21");
  assert.equal(nextOccurrence("2026-12-14", "weekly", "2026-12-21"), "2026-12-28");
  assert.equal(nextOccurrence("2026-01-31", "monthly", "2026-01-31"), "2026-02-28");
  assert.equal(nextOccurrence("2026-01-31", "monthly", "2026-02-28"), "2026-03-31");
  assert.equal(nextOccurrence("2024-02-29", "yearly", "2024-02-29"), "2025-02-28");
  assert.equal(nextOccurrence("2024-02-29", "yearly", "2027-03-01"), "2028-02-29");
  assert.equal(nextOccurrence("2026-12-20", "weekly", "2026-12-18"), "2026-12-20", "not before the anchor");
  assert.equal(addMonths("2026-12-31", 2), "2027-02-28");
  assert.equal(isValidDate("2026-02-29"), false);
  assert.equal(isValidDate("2028-02-29"), true);
});

async function setup(t, { now = new Date("2026-12-18T17:00:00Z") } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const clock = { now, user };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: clock.user.id, time_zone: clock.user.time_zone };
    req.today = () => today(clock.user.time_zone, clock.now);
    next();
  });
  app.use("/api/home", createRouter({ database }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/home`;
  async function call(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  return { database, call, clock, user };
}

const titles = (list) => list.map((reminder) => reminder.title);

test("reminders stay hidden until their day, then show (overdue in red) until ticked", async (t) => {
  const { call, clock } = await setup(t);
  const first = await call("POST", "/reminders", { title: "Renew bike registration", remindOn: "2026-12-20", remindTime: "09:30" });
  assert.equal(first.status, 201);
  assert.deepEqual([first.body.today, first.body.tomorrow], ["2026-12-18", "2026-12-19"]);
  assert.deepEqual(first.body.due, []);
  assert.deepEqual(first.body.upcoming[0], {
    id: first.body.upcoming[0].id, title: "Renew bike registration", remindOn: "2026-12-20", remindTime: "09:30", repeat: "none", overdueDays: 0
  });
  await call("POST", "/reminders", { title: "Call grandma", remindOn: "2026-12-18" });

  // 11 pm Dec 19 in Toronto is already Dec 20 in UTC: still not due.
  clock.now = new Date("2026-12-20T04:00:00Z");
  assert.deepEqual(titles((await call("GET", "/reminders")).body.due), ["Call grandma"]);
  clock.now = new Date("2026-12-22T15:00:00Z");
  const later = (await call("GET", "/reminders")).body;
  assert.deepEqual(later.due.map((r) => [r.title, r.overdueDays]), [["Call grandma", 4], ["Renew bike registration", 2]]);
});

test("input checks: title, real dates, not in the past, time and repeat values", async (t) => {
  const { call } = await setup(t);
  assert.equal((await call("POST", "/reminders", { title: " ", remindOn: "2026-12-20" })).status, 400);
  assert.equal((await call("POST", "/reminders", { title: "x", remindOn: "2026-02-30" })).status, 400);
  assert.equal((await call("POST", "/reminders", { title: "x", remindOn: "2026-12-17" })).body.error, "Pick today or a later date.");
  assert.equal((await call("POST", "/reminders", { title: "x", remindOn: "2026-12-20", remindTime: "25:00" })).status, 400);
  assert.equal((await call("POST", "/reminders", { title: "x", remindOn: "2026-12-20", repeat: "hourly" })).status, 400);
  assert.equal((await call("POST", "/reminders", { title: "x", remindOn: "2026-12-18", remindTime: "" })).status, 201);
});

test("ticking: a one-off is done (with undo); a repeating one moves to its next date", async (t) => {
  const { call, clock } = await setup(t);
  await call("POST", "/reminders", { title: "Dentist", remindOn: "2026-12-18" });
  await call("POST", "/reminders", { title: "Water plants", remindOn: "2026-12-18", repeat: "weekly" });
  await call("POST", "/reminders", { title: "Pay rent", remindOn: "2026-12-31", repeat: "monthly" });
  let state = (await call("GET", "/reminders")).body;
  const dentist = state.due.find((r) => r.title === "Dentist");
  const plants = state.due.find((r) => r.title === "Water plants");

  const done = await call("POST", `/reminders/${dentist.id}/done`);
  assert.equal(done.body.nextDate, null);
  assert.equal(done.body.previousDate, "2026-12-18");
  assert.deepEqual(titles(done.body.due), ["Water plants"]);
  const undone = await call("POST", `/reminders/${dentist.id}/undo`, { previousDate: "2026-12-18" });
  assert.deepEqual(titles(undone.body.due).sort(), ["Dentist", "Water plants"]);

  const moved = await call("POST", `/reminders/${plants.id}/done`);
  assert.equal(moved.body.nextDate, "2026-12-25");
  assert.equal(moved.body.upcoming.find((r) => r.title === "Water plants").repeat, "weekly");

  // Missed for two weeks: ticking skips the dates that already passed.
  clock.now = new Date("2027-01-10T17:00:00Z");
  state = (await call("GET", "/reminders")).body;
  assert.equal(state.due.find((r) => r.title === "Water plants").overdueDays, 16);
  assert.equal((await call("POST", `/reminders/${plants.id}/done`)).body.nextDate, "2027-01-15");
  const rent = state.due.find((r) => r.title === "Pay rent");
  assert.equal((await call("POST", `/reminders/${rent.id}/done`)).body.nextDate, "2027-01-31");
  clock.now = new Date("2027-01-31T17:00:00Z");
  assert.equal((await call("POST", `/reminders/${rent.id}/done`)).body.nextDate, "2027-02-28");
  clock.now = new Date("2027-02-28T17:00:00Z");
  assert.equal((await call("POST", `/reminders/${rent.id}/done`)).body.nextDate, "2027-03-31", "back to the 31st");
});

test("edit, delete, and other users' reminders", async (t) => {
  const { call, database, clock, user } = await setup(t);
  const { body } = await call("POST", "/reminders", { title: "Wax skis", remindOn: "2026-12-20", repeat: "yearly" });
  const id = body.upcoming[0].id;
  const edited = await call("PATCH", `/reminders/${id}`, { title: "Wax skis and poles", remindOn: "2026-12-18", remindTime: "18:00" });
  assert.deepEqual(edited.body.due.map((r) => [r.title, r.remindTime, r.repeat]), [["Wax skis and poles", "18:00", "yearly"]]);
  // The new date is the new anchor for repeats.
  assert.equal((await call("POST", `/reminders/${id}/done`)).body.nextDate, "2027-12-18");
  assert.equal((await call("PATCH", `/reminders/${id}`, {})).status, 400);

  const other = await createUser(database, { username: "other" });
  clock.user = other;
  assert.deepEqual((await call("GET", "/reminders")).body.upcoming, []);
  assert.equal((await call("PATCH", `/reminders/${id}`, { title: "Mine" })).status, 404);
  assert.equal((await call("DELETE", `/reminders/${id}`)).status, 404);
  assert.equal((await call("POST", `/reminders/${id}/undo`, { previousDate: "2026-12-18" })).status, 404);
  clock.user = user;
  assert.equal((await call("DELETE", `/reminders/${id}`)).status, 200);
  assert.deepEqual((await call("GET", "/reminders")).body.upcoming, []);
});
