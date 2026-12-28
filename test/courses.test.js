const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/school/routes");
const { syncBrightspaceFeed } = require("../core/brightspace-sync");
const {
  archiveEndedCourses,
  cleanNameFor,
  ingestCourseNames,
  matchCourses,
  parseCourseName,
  parseTerm,
  termEndDate
} = require("../core/courses");
const { createCourseReviewer, settleDecisions } = require("../core/course-review");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");

const NOW = new Date("2026-12-18T17:00:00.000Z");

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  return { database, user };
}

async function addCourse(database, user, name, { status = "active", aliases = [], nameEdited = false } = {}) {
  const { rows } = await database.query(
    `INSERT INTO courses (user_id, canonical_name, status, name_edited)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [user.id, name, status, nameEdited]
  );
  for (const alias of aliases) {
    await database.query(
      "INSERT INTO course_aliases (user_id, course_id, alias, normalized_alias) VALUES ($1, $2, $3, LOWER($3))",
      [user.id, rows[0].id, alias]
    );
  }
  return rows[0].id;
}

async function addDeadline(database, user, courseId, title, dueAt = "2026-12-22T04:59:59Z", externalId = null) {
  const { rows } = await database.query(
    `INSERT INTO deadlines (user_id, course_id, title, type, due_at, source)
     VALUES ($1, $2, $3, 'assignment', $4, $5) RETURNING id`,
    [user.id, courseId, title, dueAt, externalId ? "feed" : "manual"]
  );
  if (externalId) {
    await database.query(
      "INSERT INTO deadline_sources (user_id, deadline_id, source, external_id) VALUES ($1, $2, 'feed', $3)",
      [user.id, rows[0].id, externalId]
    );
  }
  return rows[0].id;
}

async function courseRows(database, user) {
  const { rows } = await database.query(
    `SELECT c.id, c.canonical_name, c.status, c.status_reason,
            COALESCE(ARRAY_AGG(a.alias ORDER BY a.alias) FILTER (WHERE a.alias IS NOT NULL), ARRAY[]::text[]) AS aliases
     FROM courses c LEFT JOIN course_aliases a ON a.course_id = c.id
     WHERE c.user_id = $1 GROUP BY c.id ORDER BY c.id`,
    [user.id]
  );
  return rows;
}

async function startServer(t, database, user, { courseReviewer = null } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: user.id, time_zone: user.time_zone };
    req.now = () => new Date(NOW);
    req.today = () => today(user.time_zone, req.now());
    next();
  });
  app.use("/api/school", createRouter({
    database,
    courseReviewer,
    googleCalendar: { isConfigured: () => false, getStatus: async () => ({ connected: false }) },
    logger: { error() {}, info() {} }
  }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/school`;
  const call = async (method, url, body) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return call;
}

function feedFetch(...events) {
  const ics = `BEGIN:VCALENDAR\nVERSION:2.0\n${events.map(({ uid, summary, location, start = "20261222T045959Z" }) =>
    `BEGIN:VEVENT\nUID:${uid}\nSUMMARY:${summary}\nLOCATION:${location}\nDTSTART:${start}\nDTEND:${start}\nEND:VEVENT`
  ).join("\n")}\nEND:VCALENDAR`;
  return async () => ({ ok: true, headers: { get: () => null }, text: async () => ics });
}

function stubReviewer(decide) {
  const calls = [];
  const reviewer = async (input) => {
    calls.push(input);
    const decisions = new Map();
    for (const entry of input.review) {
      const decision = decide(entry, input);
      if (decision) decisions.set(entry.key, decision);
    }
    return decisions;
  };
  reviewer.calls = calls;
  return reviewer;
}

// ---------- Normalization ----------

test("010 migration replaces active with status and adds tombstones and cleanup plans", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "010_course_cleanup.sql"), "utf8");
  assert.match(sql, /CHECK \(status IN \('active', 'archived', 'trashed'\)\)/);
  assert.match(sql, /SET status = 'archived'[\s\S]*WHERE active = FALSE/);
  assert.match(sql, /DROP COLUMN active/);
  assert.match(sql, /CREATE TABLE course_tombstones[\s\S]*REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /CREATE TABLE course_cleanup_plans[\s\S]*REFERENCES users\(id\) ON DELETE CASCADE/);
});

test("course names from every source normalize to subject and number", () => {
  for (const name of ["ECSE-200-001/002", "ECSE 200", "Fall 2026 - ECSE-200", "ecse200", "ECSE-200-001 - Electric Circuits 1"]) {
    assert.equal(parseCourseName(name).code, "ECSE200", name);
  }
  // A room code loses to the course code that follows a term.
  const facc = parseCourseName("LEA 132 (Fall 2025 - FACC-100-001 - Intro to the Eng. Profession)");
  assert.equal(facc.code, "FACC100");
  assert.equal(facc.title, "Intro to the Eng. Profession");
  assert.deepEqual(parseTerm("Zoom Online Meeting (Winter 2026 - MATH-141-001/002/003)"),
    { season: "winter", year: 2026, key: "2026-winter", label: "Winter 2026" });
  assert.equal(parseCourseName("Fall 2026").code, null);
  assert.equal(parseCourseName("myCourses Sandbox").code, null);
  assert.equal(cleanNameFor(["ECSE-222-001 - Digital Logic"]), "ECSE 222 – Digital Logic");
  assert.equal(cleanNameFor(["ECSE-200-001/002", "ECSE 200"]), "ECSE 200");
  assert.equal(
    cleanNameFor(["Zoom Online Meeting (Winter 2026 - PHYS-142-001 - Electromagnetism & Optics)"]),
    "PHYS 142 – Electromagnetism & Optics"
  );
  assert.equal(termEndDate({ season: "fall", year: 2026 }), "2026-12-31");
  assert.equal(termEndDate({ season: "winter", year: 2026 }), "2026-04-30");
  assert.equal(termEndDate({ season: "summer", year: 2026 }), "2026-08-31");

  const courses = [
    { id: "1", canonical_name: "ECSE 200", nickname: "circuits", aliases: [], status: "active" },
    { id: "2", canonical_name: "MATH 263", nickname: null, aliases: ["ODEs"], status: "active" }
  ];
  assert.deepEqual(matchCourses("Fall 2026 - ECSE-200-001", courses).map((c) => c.id), ["1"]);
  assert.deepEqual(matchCourses("Circuits", courses).map((c) => c.id), ["1"]);
  assert.deepEqual(matchCourses("odes", courses).map((c) => c.id), ["2"]);
  assert.deepEqual(matchCourses("MATH 262", courses), []);
});

// ---------- Sync ingestion and the "never re-create" rule ----------

test("feed variants become aliases of the existing course instead of new courses", async (t) => {
  const { database, user } = await setup(t);
  const ecse = await addCourse(database, user, "ECSE 200");
  const result = await ingestCourseNames(database, user.id, ["ECSE-200-001/002", "Fall 2026 - ECSE-200"], { reviewer: null });
  assert.equal(result.courses.get("ecse-200-001/002"), ecse);
  assert.equal(result.courses.get("fall 2026 - ecse-200"), ecse);
  const rows = await courseRows(database, user);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].aliases, ["ECSE-200-001/002", "Fall 2026 - ECSE-200"]);
});

test("re-sync never re-creates archived, trashed, merged or deleted courses", async (t) => {
  const { database, user } = await setup(t);
  const call = await startServer(t, database, user);
  const archived = await addCourse(database, user, "COMP 202", { status: "archived" });
  const trashed = await addCourse(database, user, "Sandbox 999", { status: "trashed" });
  const keeper = await addCourse(database, user, "MATH 263");
  const duplicate = await addCourse(database, user, "Zoom Online Meeting (Fall 2026 - MATH-263-001/002)");
  assert.equal((await call("POST", `/courses/${duplicate}/merge`, { targetId: keeper })).status, 200);
  const gone = await addCourse(database, user, "WCOM 206", { status: "trashed" });
  await addDeadline(database, user, gone, "Old essay");
  const deleted = await call("POST", `/courses/${gone}/delete-forever`, { deadlines: "delete" });
  assert.deepEqual(deleted.body, { deadlinesMoved: 0, deadlinesDeleted: 1 });

  const sync = () => syncBrightspaceFeed({
    database,
    userId: user.id,
    feedUrl: "https://brightspace.example.test/feed.ics",
    courseReviewer: stubReviewer(() => assert.fail("nothing new should reach the review")),
    now: () => NOW,
    fetchImpl: feedFetch(
      { uid: "a@x", summary: "Lab 4 - Due", location: "Fall 2026 - COMP-202-001" },
      { uid: "b@x", summary: "Quiz - Due", location: "Fall 2026 - SANDBOX-999" },
      { uid: "c@x", summary: "Problem set 9 - Due", location: "Zoom Online Meeting (Fall 2026 - MATH-263-001/002)" },
      { uid: "d@x", summary: "Essay 2 - Due", location: "Fall 2026 - WCOM-206-714" }
    )
  });
  const first = await sync();
  assert.equal(first.coursesAdded, 0);
  assert.equal(first.deadlinesAdded, 3);
  assert.equal(first.deadlinesSkipped, 1);
  await sync();

  const rows = await courseRows(database, user);
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [
    [archived, "archived"], [trashed, "trashed"], [keeper, "active"]
  ]);
  const { rows: deadlines } = await database.query(
    "SELECT title, course_id FROM deadlines WHERE source = 'feed' ORDER BY title"
  );
  assert.deepEqual(deadlines, [
    { title: "Lab 4", course_id: archived },
    { title: "Problem set 9", course_id: keeper },
    { title: "Quiz", course_id: trashed }
  ]);

  // Trashed deadlines are hidden everywhere; archived ones only in History.
  const upcoming = await call("GET", "/deadlines");
  assert.deepEqual(upcoming.body.deadlines.map((d) => d.title), ["Problem set 9"]);
  const home = await call("GET", "/home-upcoming");
  assert.deepEqual(home.body.deadlines.map((d) => d.title), ["Problem set 9"]);
});

test("new names go to Claude in one batch; duplicates merge and non-courses go to Trash", async (t) => {
  const { database, user } = await setup(t);
  const ecse = await addCourse(database, user, "ECSE 250");
  const reviewer = stubReviewer((entry, input) => {
    if (entry.name === "ESCE 250") {
      const target = input.context.find((course) => course.name === "ECSE 250");
      return { action: "merge", mergeIntoKey: target.key, reason: "Typo of ECSE 250." };
    }
    if (entry.name === "LEA 132") return { action: "trash", mergeIntoKey: null, reason: "A room, not a course." };
    return { action: "keep", mergeIntoKey: null, reason: "Real course." };
  });
  const result = await ingestCourseNames(database, user.id, ["ESCE 250", "LEA 132", "MATH 262"], { reviewer });
  assert.equal(reviewer.calls.length, 1);
  assert.deepEqual(reviewer.calls[0].review.map((entry) => entry.name), ["ESCE 250", "LEA 132", "MATH 262"]);
  assert.deepEqual(result.stats, { added: 2, aliased: 0, merged: 1, trashed: 1, skipped: 0, reviewPending: 0 });
  assert.equal(result.courses.get("esce 250"), ecse);

  const rows = await courseRows(database, user);
  assert.deepEqual(rows.map((row) => [row.canonical_name, row.status, row.status_reason, row.aliases]), [
    ["ECSE 250", "active", null, ["ESCE 250"]],
    ["LEA 132", "trashed", "A room, not a course.", []],
    ["MATH 262", "active", null, []]
  ]);
});

test("when Claude is unavailable new courses stay active and are reviewed at the next sync", async (t) => {
  const { database, user } = await setup(t);
  const failing = async () => { throw Object.assign(new Error("down"), { status: 502 }); };
  await ingestCourseNames(database, user.id, ["Orientation 101"], { reviewer: failing, logger: { error() {} } });
  let rows = await database.query("SELECT status, needs_review FROM courses");
  assert.deepEqual(rows.rows, [{ status: "active", needs_review: true }]);

  const reviewer = stubReviewer(() => ({ action: "trash", mergeIntoKey: null, reason: "Orientation module." }));
  await ingestCourseNames(database, user.id, [], { reviewer });
  rows = await database.query("SELECT status, status_reason, needs_review FROM courses");
  assert.deepEqual(rows.rows, [{ status: "trashed", status_reason: "Orientation module.", needs_review: false }]);
});

// ---------- Merge, archive, trash, delete forever ----------

test("merge moves deadlines, sources and aliases, and keeps the old name as an alias", async (t) => {
  const { database, user } = await setup(t);
  const other = await createUser(database, { username: "other" });
  const otherCourse = await addCourse(database, other, "ECSE 200");
  const call = await startServer(t, database, user);
  const keeper = await addCourse(database, user, "ECSE 200");
  const duplicate = await addCourse(database, user, "ECSE-200-001/002", { aliases: ["circuits"] });
  const deadline = await addDeadline(database, user, duplicate, "Lab 1", undefined, "lab1@x");

  assert.equal((await call("POST", `/courses/${duplicate}/merge`, { targetId: otherCourse })).status, 404);
  assert.equal((await call("POST", `/courses/${duplicate}/merge`, { targetId: duplicate })).status, 400);
  const merged = await call("POST", `/courses/${duplicate}/merge`, { targetId: keeper });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.deadlinesMoved, 1);
  assert.deepEqual([...merged.body.course.aliases].sort(), ["ECSE-200-001/002", "circuits"]);
  assert.equal(merged.body.course.deadlineCount, 1);

  const { rows } = await database.query(
    "SELECT d.course_id, s.external_id FROM deadlines d JOIN deadline_sources s ON s.deadline_id = d.id WHERE d.id = $1",
    [deadline]
  );
  assert.deepEqual(rows, [{ course_id: keeper, external_id: "lab1@x" }]);
  assert.equal((await courseRows(database, user)).length, 1);
  assert.equal((await courseRows(database, other)).length, 1);
});

test("archive, trash and restore change status; restoring stops the term rule re-archiving", async (t) => {
  const { database, user } = await setup(t);
  const call = await startServer(t, database, user);
  const old = await addCourse(database, user, "Zoom Online Meeting (Fall 2025 - ECON-208-002)");
  const current = await addCourse(database, user, "ECSE 200");
  await addDeadline(database, user, current, "Final project", "2026-12-20T04:59:59Z");
  const undated = await addCourse(database, user, "MATH 262");

  const archived = await archiveEndedCourses(database, user, NOW);
  assert.deepEqual(archived, [old]);
  let list = (await call("GET", "/calendar/classes")).body.courses;
  assert.deepEqual(list.map((c) => [c.canonicalName, c.status]), [
    ["ECSE 200", "active"], ["MATH 262", "active"],
    ["Zoom Online Meeting (Fall 2025 - ECON-208-002)", "archived"]
  ]);
  assert.equal(list[2].statusReason, "Term ended (Fall 2025)");

  assert.equal((await call("PATCH", `/courses/${old}`, { status: "active" })).status, 200);
  assert.deepEqual(await archiveEndedCourses(database, user, NOW), []);
  assert.equal((await call("PATCH", `/courses/${undated}`, { status: "trashed" })).body.status, "trashed");
  assert.equal((await call("GET", "/courses")).body.courses.some((c) => c.id === undated), false);
  assert.equal((await call("PATCH", `/courses/${undated}`, { status: "bogus" })).status, 400);

  // A Fall 2026 course is still current on Dec 18; it archives after Dec 31.
  assert.deepEqual(await archiveEndedCourses(database, user, new Date("2027-01-01T12:00:00Z")), [current]);
});

test("delete forever needs Trash, says what it affects, and can move or delete deadlines", async (t) => {
  const { database, user } = await setup(t);
  const call = await startServer(t, database, user);
  const keeper = await addCourse(database, user, "ECSE 200");
  const moving = await addCourse(database, user, "ESCE 200", { status: "trashed" });
  await addDeadline(database, user, moving, "Lab 2");
  const doomed = await addCourse(database, user, "Sandbox 101", { aliases: ["Practice site"] });
  await addDeadline(database, user, doomed, "Test quiz 1");
  await addDeadline(database, user, doomed, "Test quiz 2");

  assert.equal((await call("POST", `/courses/${doomed}/delete-forever`, { deadlines: "delete" })).status, 400);
  await call("PATCH", `/courses/${doomed}`, { status: "trashed" });
  const trash = (await call("GET", "/calendar/classes")).body.courses.find((c) => c.id === doomed);
  assert.equal(trash.deadlineCount, 2);
  const unchosen = await call("POST", `/courses/${doomed}/delete-forever`, {});
  assert.equal(unchosen.status, 400);
  assert.match(unchosen.body.error, /move or delete/);

  const moved = await call("POST", `/courses/${moving}/delete-forever`, { deadlines: "move", targetId: keeper });
  assert.deepEqual(moved.body, { deadlinesMoved: 1, deadlinesDeleted: 0, movedTo: "ECSE 200" });
  const deleted = await call("POST", `/courses/${doomed}/delete-forever`, { deadlines: "delete" });
  assert.deepEqual(deleted.body, { deadlinesMoved: 0, deadlinesDeleted: 2 });

  const rows = await courseRows(database, user);
  assert.deepEqual(rows.map((row) => [row.canonical_name, row.aliases]), [["ECSE 200", ["ESCE 200"]]]);
  const { rows: left } = await database.query("SELECT title, course_id FROM deadlines");
  assert.deepEqual(left, [{ title: "Lab 2", course_id: keeper }]);

  // Neither the name nor an alias brings the deleted course back.
  const again = await ingestCourseNames(database, user.id, ["Sandbox 101", "practice site", "ESCE-200"], { reviewer: null });
  assert.equal(again.courses.get("sandbox 101"), null);
  assert.equal(again.courses.get("practice site"), null);
  assert.equal(again.courses.get("esce-200"), keeper);
  assert.equal((await courseRows(database, user)).length, 1);
});

test("a course confirmed in a syllabus or email review restores a trashed match instead of duplicating", async (t) => {
  const { database, user } = await setup(t);
  const { resolveConfirmedCourse, withTransaction } = require("../core/courses");
  const trashed = await addCourse(database, user, "PHYS 142", { status: "trashed" });
  const id = await withTransaction(database, (client) => resolveConfirmedCourse(client, user.id, "PHYS-142-001"));
  assert.equal(id, trashed);
  const fresh = await withTransaction(database, (client) => resolveConfirmedCourse(client, user.id, "Winter 2027 - CHEM-110-001 - General Chemistry"));
  const rows = await courseRows(database, user);
  assert.deepEqual(rows.map((row) => [row.canonical_name, row.status]), [
    ["PHYS 142", "active"], ["CHEM 110 – General Chemistry", "active"]
  ]);
  assert.equal(rows[1].id, fresh);
});

// ---------- "Clean up courses" ----------

test("clean up previews merges, trash, archive and clean names, then applies only the ticked ones", async (t) => {
  const { database, user } = await setup(t);
  const reviewer = stubReviewer((entry, input) => {
    if (entry.name === "ESCE 250") {
      return { action: "merge", mergeIntoKey: input.review.find((e) => e.name.startsWith("ECSE-250")).key, reason: "Typo." };
    }
    if (entry.name === "Lab Safety Module") return { action: "trash", mergeIntoKey: null, reason: "Safety module." };
    return { action: "keep", mergeIntoKey: null, reason: "" };
  });
  const call = await startServer(t, database, user, { courseReviewer: reviewer });
  const ecse200 = await addCourse(database, user, "ECSE-200-001/002");
  await addDeadline(database, user, ecse200, "Lab 1");
  const ecse200b = await addCourse(database, user, "ECSE 200");
  const ecse250 = await addCourse(database, user, "ECSE-250-001 - Fundls of Software Development");
  const esce250 = await addCourse(database, user, "ESCE 250");
  const safety = await addCourse(database, user, "Lab Safety Module");
  const econ = await addCourse(database, user, "Zoom Online Meeting (Fall 2025 - ECON-208-002 - Microeconomic Analysis&Applic)");
  const mine = await addCourse(database, user, "MATH-263-001", { nameEdited: true });

  const preview = await call("POST", "/courses/cleanup");
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.summary, { merge: 2, trash: 1, archive: 1, rename: 3 });
  assert.equal(preview.body.reviewWarning, null);
  // Nothing changes before Apply.
  assert.equal((await courseRows(database, user)).length, 7);
  // Claude sees no deadline text, only names, statuses and counts.
  assert.doesNotMatch(JSON.stringify(reviewer.calls), /Lab 1/);

  const actions = preview.body.actions;
  const find = (type, courseId) => actions.find((a) => a.type === type && a.courseId === courseId);
  assert.equal(find("merge", ecse200b).targetId, ecse200);
  assert.equal(find("merge", ecse200b).by, "rule");
  assert.equal(find("merge", esce250).by, "claude");
  assert.equal(find("trash", safety).reason, "Safety module.");
  assert.equal(find("archive", econ).reason, "Term ended (Fall 2025)");
  assert.equal(find("rename", ecse200).newName, "ECSE 200");
  assert.equal(find("rename", ecse250).newName, "ECSE 250 – Fundls of Software Development");
  assert.equal(find("rename", mine), undefined);

  // Untick the Claude merge and the safety-module trash.
  const ticked = actions.filter((a) => a !== find("merge", esce250) && a !== find("trash", safety)).map((a) => a.id);
  const applied = await call("POST", `/courses/cleanup/${preview.body.planId}/apply`, { actionIds: ticked });
  assert.deepEqual(applied.body, { merge: 1, trash: 0, archive: 1, rename: 3, skipped: 0 });

  const rows = await courseRows(database, user);
  assert.deepEqual(rows.map((row) => [row.canonical_name, row.status, row.aliases]), [
    ["ECSE 200", "active", ["ECSE-200-001/002"]],
    ["ECSE 250 – Fundls of Software Development", "active", ["ECSE-250-001 - Fundls of Software Development"]],
    ["ESCE 250", "active", []],
    ["Lab Safety Module", "active", []],
    ["ECON 208 – Microeconomic Analysis&Applic", "archived", ["Zoom Online Meeting (Fall 2025 - ECON-208-002 - Microeconomic Analysis&Applic)"]],
    ["MATH-263-001", "active", []]
  ]);
  assert.equal((await call("POST", `/courses/cleanup/${preview.body.planId}/apply`, { actionIds: ticked })).status, 409);
});

test("clean up without Claude still lists rule-based changes and says why", async (t) => {
  const { database, user } = await setup(t);
  const call = await startServer(t, database, user, { courseReviewer: null });
  await addCourse(database, user, "ECSE 222");
  await addCourse(database, user, "ECSE-222-001 - Digital Logic");
  const preview = await call("POST", "/courses/cleanup");
  assert.deepEqual(preview.body.summary, { merge: 1, trash: 0, archive: 0, rename: 1 });
  assert.match(preview.body.reviewWarning, /Claude review is off/);
  const other = await createUser(database, { username: "other" });
  const otherCall = await startServer(t, database, other);
  assert.equal((await otherCall("POST", `/courses/cleanup/${preview.body.planId}/apply`, { actionIds: [] })).status, 404);
});

// ---------- Claude request and validation ----------

test("the Claude course review sends names only, uses structured output and validates decisions", async () => {
  let request;
  const reviewer = createCourseReviewer({
    apiKey: "test-key",
    model: "claude-test",
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        json: async () => ({
          content: [{
            type: "text",
            text: JSON.stringify({
              decisions: [
                { id: "c2", action: "merge", mergeIntoId: "c1", reason: "Typo of ECSE 200." },
                { id: "c3", action: "trash", mergeIntoId: null, reason: "Sandbox." },
                { id: "c1", action: "merge", mergeIntoId: "c9", reason: "Unknown target." },
                { id: "zz", action: "trash", mergeIntoId: null, reason: "Not in the list." }
              ]
            })
          }]
        })
      };
    }
  });
  const decisions = await reviewer({
    review: [
      { key: "c1", name: "ECSE 200", otherNames: [], status: "active", deadlineCount: 4 },
      { key: "c2", name: "ESCE 200", otherNames: [], status: "active", deadlineCount: 0 },
      { key: "c3", name: "myCourses Sandbox", otherNames: [], status: "active", deadlineCount: 0 }
    ]
  });
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.options.headers["x-api-key"], "test-key");
  assert.equal(request.body.model, "claude-test");
  assert.equal(request.body.output_config.format.type, "json_schema");
  assert.match(request.body.system, /untrusted data/);
  assert.deepEqual([...decisions.entries()], [
    ["c2", { action: "merge", mergeIntoKey: "c1", reason: "Typo of ECSE 200." }],
    ["c3", { action: "trash", mergeIntoKey: null, reason: "Sandbox." }]
  ]);

  // A merge into something that is itself going away becomes a keep.
  const settled = settleDecisions([
    { id: "a", action: "merge", mergeIntoId: "b", reason: "dup" },
    { id: "b", action: "trash", mergeIntoId: null, reason: "junk" }
  ], new Set(["a", "b"]), new Set(["a", "b"]));
  assert.equal(settled.get("a").action, "keep");

  assert.equal(createCourseReviewer({ apiKey: "", model: "x" }), null);
  const failing = createCourseReviewer({
    apiKey: "test-key",
    model: "claude-test",
    fetchImpl: async () => ({ ok: false, status: 529, json: async () => ({ error: { type: "overloaded_error", message: "busy" } }) })
  });
  await assert.rejects(failing({ review: [{ key: "c1", name: "X 100" }] }), /HTTP 529/);
});

test("Claude can never trash an entry that carries a clear course code", async (t) => {
  const { database, user } = await setup(t);
  // What a real review once proposed: Zoom-wrapped course names marked "not a course".
  const reviewer = stubReviewer(() => ({ action: "trash", mergeIntoKey: null, reason: "Generic Zoom meeting entry." }));
  const call = await startServer(t, database, user, { courseReviewer: reviewer });
  const econ = await addCourse(database, user, "Zoom Online Meeting (Fall 2025 - ECON-208-002 - Microeconomic Analysis&Applic)");
  const math = await addCourse(database, user, "MATH 263");
  await addCourse(database, user, "Zoom Online Meeting (Fall 2026 - MATH-263-001/002)");
  const sandbox = await addCourse(database, user, "myCourses Sandbox");

  const preview = await call("POST", "/courses/cleanup");
  const trashIds = preview.body.actions.filter((a) => a.type === "trash").map((a) => a.courseId);
  assert.deepEqual(trashIds, [sandbox]);
  assert.equal(preview.body.actions.find((a) => a.type === "archive").courseId, econ);
  // The plain "MATH 263" is kept and the wrapped spelling merges into it.
  assert.equal(preview.body.actions.find((a) => a.type === "merge").targetId, math);

  const ingested = await ingestCourseNames(database, user.id, ["Fall 2026 - PHYS-142-001"], { reviewer });
  const { rows } = await database.query("SELECT status FROM courses WHERE id = $1", [ingested.courses.get("fall 2026 - phys-142-001")]);
  assert.deepEqual(rows, [{ status: "active" }]);
});
