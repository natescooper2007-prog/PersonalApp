const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/school/routes");
const { today } = require("../core/time");

const NOW = new Date("2026-12-18T04:30:00.000Z");

async function startSchoolServer(t, database) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.now = () => new Date(NOW);
    req.today = () => today(req.user.time_zone, req.now());
    next();
  });
  app.use("/api/school", createRouter({ database }));
  app.use((error, _req, res, _next) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/school`;
}

test("003_school migration creates user-scoped courses, aliases and deadlines", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "003_school.sql"), "utf8");
  assert.match(sql, /CREATE TABLE courses/);
  assert.match(sql, /CREATE TABLE course_aliases/);
  assert.match(sql, /UNIQUE \(user_id, normalized_alias\)/);
  assert.match(sql, /CREATE TABLE deadlines/);
  assert.match(sql, /CHECK \(status IN \('pending', 'approved', 'done'\)\)/);
  assert.match(sql, /CREATE TABLE deadline_sources/);
  assert.match(sql, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /FOREIGN KEY \(user_id, course_id\)/);
});

test("Home deadline query uses local 14-day bounds and sorts urgent and completed items", async (t) => {
  let observed;
  const database = {
    async query(sql, values) {
      observed = { sql: sql.replace(/\s+/g, " "), values };
      return {
        rows: [
          {
            id: "1", course_id: "11", canonical_name: "MATH 262", nickname: "calc",
            title: "Later assignment", type: "assignment", custom_type: null,
            due_at: new Date("2026-12-20T05:00:00Z"), weight: null, source: "manual",
            status: "approved", notes: null, user_edited: false
          },
          {
            id: "2", course_id: "11", canonical_name: "MATH 262", nickname: "calc",
            title: "Due soon", type: "midterm", custom_type: null,
            due_at: new Date("2026-12-19T04:30:00Z"), weight: "25.00", source: "manual",
            status: "approved", notes: "Bring calculator", user_edited: false
          },
          {
            id: "3", course_id: "12", canonical_name: "BIOL 200", nickname: null,
            title: "Done already", type: "lab", custom_type: null,
            due_at: new Date("2026-12-18T23:00:00Z"), weight: null, source: "manual",
            status: "done", notes: null, user_edited: true
          }
        ]
      };
    }
  };
  const base = await startSchoolServer(t, database);
  const response = await fetch(`${base}/home-upcoming`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.deadlines.map((deadline) => deadline.title), [
    "Due soon", "Later assignment", "Done already"
  ]);
  assert.equal(result.deadlines[0].urgent, true);
  assert.equal(result.deadlines[0].courseLabel, "calc");
  assert.equal(result.deadlines[0].dueLocal, "2026-12-18T23:30");
  assert.equal(result.deadlines[2].status, "done");
  assert.ok(observed.sql.includes("d.user_id = $1"));
  assert.ok(observed.sql.includes("d.due_at >= $2 AND d.due_at < $3"));
  assert.equal(observed.values[0], 7);
  assert.equal(observed.values[1].toISOString(), NOW.toISOString());
  assert.equal(observed.values[2].toISOString(), "2026-12-31T05:00:00.000Z");
});

test("manual deadline creation validates the user's course and stores local time as an instant", async (t) => {
  const calls = [];
  const database = {
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " "), values });
      if (sql.includes("SELECT id FROM courses")) return { rows: [{ id: "13" }] };
      if (sql.includes("INSERT INTO deadlines")) {
        return {
          rows: [{
            id: "81", course_id: "13", title: "Midterm", type: "other",
            custom_type: "Quiz", due_at: values[5], weight: values[6],
            source: "manual", status: "approved", notes: values[7], user_edited: false
          }]
        };
      }
      if (sql.includes("SELECT canonical_name, nickname")) {
        return { rows: [{ canonical_name: "COMP 202", nickname: "comp" }] };
      }
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, database);
  const response = await fetch(`${base}/deadlines`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      courseId: "13",
      title: "Midterm",
      type: "other",
      customType: "Quiz",
      dueLocal: "2026-12-19T12:00",
      weight: "35",
      notes: "Room 204"
    })
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.deadline.dueAt, "2026-12-19T17:00:00.000Z");
  assert.equal(result.deadline.dueLocal, "2026-12-19T12:00");
  assert.equal(result.deadline.courseLabel, "comp");
  assert.equal(calls[0].values[1], 7);
  assert.equal(calls[1].values[0], 7);
  assert.equal(calls[1].values[5].toISOString(), "2026-12-19T17:00:00.000Z");
});

test("manual deadline creation rejects missing other type and unowned courses", async (t) => {
  let courseLookupCount = 0;
  const database = {
    async query(sql) {
      if (sql.includes("SELECT id FROM courses")) {
        courseLookupCount += 1;
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, database);
  const send = (body) => fetch(`${base}/deadlines`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const common = {
    courseId: "13", title: "Quiz", type: "other",
    dueLocal: "2026-12-19T12:00"
  };
  const missingType = await send(common);
  assert.equal(missingType.status, 400);
  const unowned = await send({ ...common, customType: "Quiz" });
  assert.equal(unowned.status, 400);
  assert.equal(courseLookupCount, 1);
});

test("School APIs report database configuration errors as an explicit response", async (t) => {
  const base = await startSchoolServer(t, null);
  const response = await fetch(`${base}/courses`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Database is unavailable." });
});

test("course creation scopes aliases to the signed-in user and commits atomically", async (t) => {
  const statements = [];
  const client = {
    async query(sql, values) {
      statements.push({ sql: sql.trim(), values });
      if (sql.includes("INSERT INTO courses")) {
        return { rows: [{ id: "19", canonical_name: "MATH 262", nickname: "calc", active: true }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const database = { async connect() { return client; } };
  const base = await startSchoolServer(t, database);
  const response = await fetch(`${base}/courses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      canonicalName: "MATH 262",
      nickname: "calc",
      aliases: ["Calculus", "math262"]
    })
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.deepEqual(result.aliases, ["Calculus", "math262", "calc"]);
  assert.equal(statements[0].sql, "BEGIN");
  assert.equal(statements.at(-1).sql, "COMMIT");
  const aliasInsert = statements.find((entry) => entry.sql.includes("INSERT INTO course_aliases"));
  assert.equal(aliasInsert.values[0], 7);
  assert.deepEqual(aliasInsert.values[2], ["Calculus", "math262", "calc"]);
});

test("updating a deadline marks it user-edited and limits updates to its owner", async (t) => {
  const statements = [];
  const database = {
    async query(sql, values) {
      statements.push({ sql: sql.replace(/\s+/g, " "), values });
      if (sql.includes("SELECT id, course_id, title, type")) {
        return {
          rows: [{
            id: "81", course_id: "13", title: "Quiz", type: "assignment",
            custom_type: null, due_at: new Date("2026-12-19T17:00:00Z"),
            weight: null, source: "manual", status: "approved", notes: null
          }]
        };
      }
      if (sql.includes("SELECT id, active FROM courses")) return { rows: [{ id: "13", active: false }] };
      if (sql.includes("UPDATE deadlines")) {
        return {
          rows: [{
            id: "81", course_id: "13", title: "Quiz edited", type: "assignment",
            custom_type: null, due_at: values[6], weight: null, source: "manual",
            status: "approved", notes: null, user_edited: true
          }]
        };
      }
      if (sql.includes("SELECT canonical_name, nickname")) {
        return { rows: [{ canonical_name: "COMP 202", nickname: "comp" }] };
      }
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, database);
  const response = await fetch(`${base}/deadlines/81`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Quiz edited" })
  });
  assert.equal(response.status, 200);
  const { deadline } = await response.json();
  assert.equal(deadline.userEdited, true);
  const update = statements.find((entry) => entry.sql.includes("UPDATE deadlines"));
  assert.ok(update.sql.includes("user_id = $2"));
  assert.equal(update.values[1], 7);
});
