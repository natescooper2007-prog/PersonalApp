const test = require("node:test");
const assert = require("node:assert/strict");
const {
  courseNameFromLocation,
  parseBrightspaceCalendar
} = require("../core/brightspace");
const { syncBrightspaceFeed } = require("../core/brightspace-sync");
const { createTestDatabase, createUser } = require("./helpers/pglite");

function event({
  uid,
  summary,
  location = "Fall 2026 - ECSE-200-001/002",
  start = "20261222T045959Z",
  sequence = 1
}) {
  return `BEGIN:VEVENT
UID:${uid}
SEQUENCE:${sequence}
SUMMARY:${summary}
LOCATION:${location}
DESCRIPTION:Course event description
DTSTART:${start}
DTEND:${start}
END:VEVENT`;
}

function calendar(...events) {
  return `BEGIN:VCALENDAR
VERSION:2.0
${events.join("\n")}
END:VCALENDAR`;
}

test("Brightspace parser imports due events and derives courses from event locations", () => {
  const parsed = parseBrightspaceCalendar(calendar(
    event({
      uid: "content-available@example.test",
      summary: "For Use in Class - Available",
      location: "myCourses – McGill University"
    }),
    event({
      uid: "lab-quiz@example.test",
      summary: "Lab safety exit quiz - Due",
      start: "20261222T045959Z"
    })
  ));

  assert.deepEqual(parsed.courses, ["ECSE-200-001/002"]);
  assert.equal(parsed.deadlines.length, 1);
  assert.deepEqual(parsed.deadlines[0], {
    externalId: "lab-quiz@example.test",
    courseName: "ECSE-200-001/002",
    title: "Lab safety exit quiz",
    type: "lab",
    dueAt: new Date("2026-12-22T04:59:59.000Z"),
    notes: "Course event description"
  });
  assert.equal(courseNameFromLocation("Fall 2026 - ECSE-200-001/002"), "ECSE-200-001/002");
  assert.equal(courseNameFromLocation("myCourses – McGill University"), null);
});

test("Brightspace parser rejects invalid calendars and deadline events without UIDs", () => {
  assert.throws(() => parseBrightspaceCalendar("not an iCalendar feed"), /valid iCalendar/);
  assert.throws(
    () => parseBrightspaceCalendar(calendar(event({
      uid: "",
      summary: "Assignment 1 - Due"
    }))),
    /missing its UID/
  );
});

function feedFetch(text) {
  return async () => ({ ok: true, headers: { get: () => null }, text: async () => text });
}

const FEED_URL = "https://brightspace.example.test/calendar.ics";

test("Brightspace sync updates only its own rows and preserves matching manual rows", async (t) => {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const { rows: [course] } = await database.query(
    "INSERT INTO courses (user_id, canonical_name) VALUES ($1, 'ECSE-200-001/002') RETURNING id",
    [user.id]
  );
  const due = "2026-12-22T04:59:59Z";
  async function deadline(title, source, externalId, { userEdited = false } = {}) {
    const { rows } = await database.query(
      `INSERT INTO deadlines (user_id, course_id, title, type, due_at, source, user_edited)
       VALUES ($1, $2, $3, 'assignment', $4, $5, $6) RETURNING id`,
      [user.id, course.id, title, due, source, userEdited]
    );
    if (externalId) {
      await database.query(
        "INSERT INTO deadline_sources (user_id, deadline_id, source, external_id) VALUES ($1, $2, 'feed', $3)",
        [user.id, rows[0].id, externalId]
      );
    }
    return rows[0].id;
  }
  const existing = await deadline("Old title", "feed", "existing-feed@example.test");
  const manual = await deadline("Manual assignment by hand", "manual", "manual-feed@example.test");
  const edited = await deadline("Edited by me", "feed", "edited-feed@example.test", { userEdited: true });
  const stale = await deadline("Stale assignment", "feed", "stale-feed@example.test");
  const protectedRow = await deadline("Protected assignment", "manual", null);

  const result = await syncBrightspaceFeed({
    database,
    userId: user.id,
    feedUrl: FEED_URL,
    courseReviewer: null,
    now: () => new Date("2026-12-18T12:00:00Z"),
    fetchImpl: feedFetch(calendar(
      event({ uid: "existing-feed@example.test", summary: "Existing assignment - Due" }),
      event({ uid: "manual-feed@example.test", summary: "Manual assignment - Due" }),
      event({ uid: "edited-feed@example.test", summary: "Edited assignment - Due" }),
      event({ uid: "protected-assignment@example.test", summary: "Protected assignment - Due" }),
      event({ uid: "new-assignment@example.test", summary: "New assignment - Due" })
    ))
  });

  assert.deepEqual(result, {
    coursesAdded: 0,
    coursesMerged: 0,
    coursesTrashed: 0,
    coursesArchived: 0,
    deadlinesAdded: 1,
    deadlinesUpdated: 1,
    deadlinesSkipped: 0,
    protectedDeadlinesLinked: 1,
    deadlinesRemoved: 1
  });
  const titles = new Map((await database.query("SELECT id, title FROM deadlines")).rows
    .map((row) => [row.id, row.title]));
  assert.equal(titles.get(existing), "Existing assignment");
  assert.equal(titles.get(manual), "Manual assignment by hand");
  assert.equal(titles.get(edited), "Edited by me");
  assert.equal(titles.has(stale), false);
  assert.ok([...titles.values()].includes("New assignment"));
  const { rows: links } = await database.query(
    "SELECT deadline_id FROM deadline_sources WHERE external_id = 'protected-assignment@example.test'"
  );
  assert.deepEqual(links, [{ deadline_id: protectedRow }]);
});

test("Brightspace sync adds discovered courses for the existing class dropdown", async (t) => {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const sync = () => syncBrightspaceFeed({
    database,
    userId: user.id,
    feedUrl: FEED_URL,
    courseReviewer: null,
    fetchImpl: feedFetch(calendar(event({
      uid: "class-event@example.test",
      summary: "For Use in Class - Available"
    })))
  });

  const result = await sync();
  assert.equal(result.coursesAdded, 1);
  assert.equal(result.deadlinesAdded, 0);
  const { rows } = await database.query(
    `SELECT c.user_id, c.canonical_name, c.status, c.needs_review, a.alias
     FROM courses c JOIN course_aliases a ON a.course_id = c.id`
  );
  // Clean name, with the feed's spelling kept as an alias. Claude is off in
  // this test, so the course waits for a review at the next sync.
  assert.deepEqual(rows, [{
    user_id: user.id, canonical_name: "ECSE 200", status: "active",
    needs_review: true, alias: "ECSE-200-001/002"
  }]);
  assert.equal((await sync()).coursesAdded, 0);
});

test("a failed Brightspace fetch never connects or reconciles stored deadlines", async () => {
  const database = {
    async connect() {
      assert.fail("database must not be touched when the feed fetch fails");
    }
  };
  await assert.rejects(
    syncBrightspaceFeed({
      database,
      userId: "1",
      feedUrl: "https://brightspace.example.test/calendar.ics",
      fetchImpl: async () => ({ ok: false, status: 503 })
    }),
    /HTTP 503/
  );
});
