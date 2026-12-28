const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeSheets } = require("./helpers/fake-sheets");
const { today } = require("../core/time");
const { startApplicationsSheetScheduler } = require("../core/work-applications-sync");
const { addDays } = require("../core/time");
const FIVE_DAYS_AGO = addDays(today("America/Toronto").date, -5);

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const sheets = fakeSheets();
  const router = createRouter({ database, sheets, extractor: null });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: user.id, time_zone: user.time_zone };
    req.now = () => new Date();
    req.today = () => today(user.time_zone, new Date());
    next();
  });
  app.use("/api/work", router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/work`;
  async function call(method, url, body) {
    const response = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  // Creates the (empty) tab, then gives helpers to type into it like a person would.
  await call("POST", "/applications/sync");
  const tab = sheets.tabs.get("Applications");
  const header = tab.grid[0];
  const col = (name) => header.indexOf(name);
  const type = (row, values) => {
    while (tab.grid.length < row) tab.grid.push(Array(header.length).fill(""));
    for (const [name, value] of Object.entries(values)) tab.grid[row - 1][col(name)] = value;
  };
  const read = (row, name) => tab.grid[row - 1][col(name)];
  const rowOf = (company) => tab.grid.findIndex((r) => r[col("Company")] === company) + 1;
  const sync = () => call("POST", "/applications/sync");
  return { database, user, sheets, tab, call, type, read, rowOf, sync, idle: () => router.idle() };
}

test("rows typed in the sheet come into the app, get an App ID, and nothing typed is lost", async (t) => {
  const { call, type, read, sync, database } = await setup(t);
  await call("POST", "/contacts", { name: "Ann Lee", company: "Maple Robotics" });
  type(2, {
    Company: "Maple Robotics", Role: "Junior Developer", Status: "Applied", "Date applied": FIVE_DAYS_AGO, Location: "Toronto, ON",
    "Work mode": "On-site", Salary: "$70,000–$80,000/yr", Notes: "Applied through the careers page.", "Job description": "Build robot tools.",
    Contacts: "Ann Lee, Bob Stone", "Last activity": "Recruiter emailed Dec 12"
  });
  type(3, { Company: "Lakeside Data", Role: "Analyst Intern", Status: "Rejected" });
  type(4, { Company: "Only a company" });
  type(5, { Company: "Ghost Co", Role: "Old", Status: "Deleted in app" });
  const result = await sync();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const apps = result.body.applications;
  assert.deepEqual(apps.map((a) => a.company).sort(), ["Lakeside Data", "Maple Robotics"]);
  const maple = apps.find((a) => a.company === "Maple Robotics");
  assert.deepEqual([maple.status, maple.appliedOn, maple.workMode, maple.salary, maple.location], ["applied", FIVE_DAYS_AGO, "onsite", "$70,000–$80,000/yr", "Toronto, ON"]);
  assert.deepEqual(maple.contacts.map((c) => c.name), ["Ann Lee"]);
  assert.equal(maple.notes, "Applied through the careers page.\nContacts (from the sheet): Bob Stone\nLast activity (from the sheet): Recruiter emailed Dec 12");
  assert.equal(maple.lastActivityDate, FIVE_DAYS_AGO, "history starts on the date applied");
  const lakeside = apps.find((a) => a.company === "Lakeside Data");
  assert.equal(lakeside.appliedOn, today("America/Toronto").date, "a status past Saved without a date counts from today");
  // The sheet now holds App IDs and the app's columns.
  assert.match(read(2, "App ID"), /^[0-9a-f-]{36}$/);
  assert.match(read(3, "App ID"), /^[0-9a-f-]{36}$/);
  assert.equal(read(2, "Contacts"), "Ann Lee (contact)");
  assert.match(read(2, "Notes"), /Bob Stone/);
  assert.equal(read(4, "App ID"), "");
  assert.deepEqual(result.body.mirror.notes, ["Row 4 needs both a Company and a Role to be added."]);
  const detail = await call("GET", `/applications/${maple.id}`);
  assert.equal(detail.body.activity[0].note, "Added in the sheet");
  // A second sync adds nothing new.
  const again = await sync();
  assert.equal(again.body.applications.length, 2);
  const { rows } = await database.query("SELECT COUNT(*)::int AS n FROM work_applications");
  assert.equal(rows[0].n, 2);
});

test("edits: a cell changed in the sheet wins; otherwise the app's value is written; bad values are put back", async (t) => {
  const { call, type, read, rowOf, sync, idle } = await setup(t);
  const id = (await call("POST", "/applications", { company: "Maple Robotics", role: "Developer", status: "applied", location: "Toronto" })).body.application.id;
  await idle();
  const row = rowOf("Maple Robotics");
  // Sheet edits.
  type(row, { Status: "Interview", Location: "Toronto, ON", "Date applied": "soon" });
  const synced = await sync();
  const app = synced.body.applications.find((a) => a.id === id);
  assert.deepEqual([app.status, app.location], ["interview", "Toronto, ON"]);
  assert.match(synced.body.mirror.notes.join(" "), /Date applied “soon” isn't a date, so the app's value was put back/);
  assert.equal(read(row, "Date applied"), today("America/Toronto").date);
  const detail = await call("GET", `/applications/${id}`);
  assert.deepEqual([detail.body.activity[0].from, detail.body.activity[0].to, detail.body.activity[0].note], ["applied", "interview", "Changed in the sheet"]);
  // App edits reach the sheet.
  await call("PATCH", `/applications/${id}`, { salary: "$80k", status: "offer" });
  await idle();
  assert.deepEqual([read(row, "Salary"), read(row, "Status")], ["$80k", "Offer"]);
  // Both changed: the sheet, edited since the last sync, wins for that cell.
  type(row, { Notes: "Typed in the sheet" });
  await call("PATCH", `/applications/${id}`, { role: "Senior Developer" });
  await idle();
  const both = (await call("GET", `/applications/${id}`)).body.application;
  assert.deepEqual([both.notes, both.role], ["Typed in the sheet", "Senior Developer"]);
  assert.equal(read(row, "Role"), "Senior Developer");
  // Typing into an app-owned column moves the text to Notes.
  type(row, { "Next date": "Call back Friday" });
  await sync();
  assert.match((await call("GET", `/applications/${id}`)).body.application.notes, /Next date \(from the sheet\): Call back Friday/);
  assert.equal(read(row, "Next date"), "");
});

test("deleting: a row deleted in the sheet stays in the app until Put back; deleted in the app keeps its row", async (t) => {
  const { call, tab, type, read, rowOf, sync, idle } = await setup(t);
  const keep = (await call("POST", "/applications", { company: "Keep Co", role: "Role A" })).body.application.id;
  const gone = (await call("POST", "/applications", { company: "Gone Co", role: "Role B" })).body.application.id;
  await idle();
  // Delete Keep Co's row in the sheet (rows below move up).
  tab.grid.splice(rowOf("Keep Co") - 1, 1);
  tab.grid.push(Array(tab.grid[0].length).fill(""));
  const after = await sync();
  const kept = after.body.applications.find((a) => a.id === keep);
  assert.equal(kept.inSheet, false);
  assert.equal(rowOf("Keep Co"), 0, "not added back");
  await sync();
  assert.equal(rowOf("Keep Co"), 0, "still not added back");
  const back = await call("POST", `/applications/${keep}/put-back`);
  assert.equal(back.body.application.inSheet, true);
  assert.ok(rowOf("Keep Co") > 0, "added back");
  // Deleted in the app: the row stays, marked.
  await call("DELETE", `/applications/${gone}`);
  await idle();
  assert.equal(read(rowOf("Gone Co"), "Status"), "Deleted in app");
  // A copied row with the same App ID is skipped, not doubled.
  const keepRow = rowOf("Keep Co");
  type(tab.grid.length + 1, { Company: "Keep Co copy", Role: "Role A", "App ID": read(keepRow, "App ID") });
  const dup = await sync();
  assert.match(dup.body.mirror.notes.join(" "), /same App ID as an earlier row/);
  assert.equal(dup.body.applications.length, 1);
});

test("a failed sheet write changes nothing in the app, and the next sync adds each row once", async (t) => {
  const { sheets, type, sync, call, read } = await setup(t);
  type(2, { Company: "Maple Robotics", Role: "Developer", Status: "Applied" });
  sheets.failWrites = true;
  const failed = await sync();
  assert.equal(failed.status, 502);
  assert.deepEqual((await call("GET", "/applications")).body.applications, []);
  sheets.failWrites = false;
  const ok = await sync();
  assert.equal(ok.body.applications.length, 1);
  assert.match(read(2, "App ID"), /^[0-9a-f-]{36}$/);
  assert.equal((await sync()).body.applications.length, 1);
});

test("the 10-minute timer reads the sheet for each user", async (t) => {
  const { database, sheets, type, call, user } = await setup(t);
  type(2, { Company: "Timer Co", Role: "Developer" });
  const logs = [];
  const scheduler = startApplicationsSheetScheduler({ database, sheets, logger: { info: (m) => logs.push(m), error: (m, e) => logs.push(`${m} ${e}`) } });
  t.after(() => scheduler.stop());
  await scheduler.run();
  assert.deepEqual((await call("GET", "/applications")).body.applications.map((a) => a.company), ["Timer Co"]);
  assert.deepEqual(logs, [`Applications sheet sync: 1 added from the sheet for user ${user.id}.`]);
  assert.equal(startApplicationsSheetScheduler({ database, sheets: { configured: false } }), null);
});
