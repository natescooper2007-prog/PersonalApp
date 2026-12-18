const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/school/routes");
const { today } = require("../core/time");

const NOW = new Date("2026-12-18T04:30:00.000Z");
const candidate = {
  id: "c0",
  course: "ECSE 200",
  title: "Assignment 2",
  type: "assignment",
  customType: null,
  dateText: "January 20",
  dueDate: "2027-01-20",
  dueTime: "",
  dateStatus: "exact",
  yearInferred: false,
  timeMissing: true,
  changeType: "changed",
  previousDateText: "January 15",
  recurrenceText: "",
  weight: null,
  notes: null,
  evidence: "The Assignment 2 date has moved to January 20."
};

function pendingMessage(overrides = {}) {
  return {
    id: "91",
    gmail_message_id: "gmail-message-1",
    status: "review",
    candidates: [candidate],
    sender: "professor@example.edu",
    subject: "Assignment 2 date changed",
    received_at: new Date("2026-12-17T15:00:00.000Z"),
    text_truncated: false,
    ...overrides
  };
}

function courseRows() {
  return [{
    id: "13",
    canonical_name: "ECSE-200-001",
    nickname: "circuits",
    status: "active",
    aliases: ["ECSE 200"]
  }];
}

test("006_email_messages migration stores user-scoped metadata and candidates, not email bodies", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "006_email_messages.sql"),
    "utf8"
  );
  assert.match(sql, /user_id BIGINT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /UNIQUE \(user_id, gmail_message_id\)/);
  assert.match(sql, /candidates JSONB/);
  assert.doesNotMatch(sql, /body_text|email_body/i);
});

function startServer(t, database) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.now = () => NOW;
    req.today = () => today(req.user.time_zone, NOW);
    next();
  });
  app.use("/api/school", createRouter({
    database,
    courseReviewer: null,
    googleCalendar: {
      isConfigured: () => false,
      getStatus: async () => ({ configured: false, connected: false })
    }
  }));
  app.use((error, _req, res, _next) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => {
    server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}/api/school`));
  });
}

test("pending email candidates include inferred course and likely existing matches", async (t) => {
  const database = {
    async query(sql) {
      if (sql.includes("FROM email_messages")) return { rows: [pendingMessage()] };
      if (sql.includes("FROM courses c")) return { rows: courseRows() };
      if (sql.includes("FROM deadlines d")) {
        return {
          rows: [{
            id: "66",
            course_id: "13",
            title: "Assignment 2",
            due_at: new Date("2027-01-15T23:59:00Z"),
            source: "email",
            status: "approved"
          }]
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };
  const base = await startServer(t, database);
  const response = await fetch(`${base}/pending`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.messages[0].candidates[0].courseId, "13");
  assert.equal(result.messages[0].candidates[0].action, "");
  assert.equal(result.messages[0].candidates[0].dueLocal, "2027-01-20T23:59");
  assert.equal(result.messages[0].candidates[0].possibleMatches[0].id, "66");
});

test("review can explicitly update a matched deadline and records the email source", async (t) => {
  const statements = [];
  let releaseCount = 0;
  const client = {
    async query(sql, values = []) {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push({ statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rows: [] };
      if (statement.includes("SELECT id, gmail_message_id, status, candidates")) {
        return { rows: [pendingMessage()] };
      }
      if (statement.includes("FROM courses c")) return { rows: courseRows() };
      if (statement.includes("SELECT id, course_id, title, status")) {
        return {
          rows: [{ id: "66", course_id: "13", title: "Assignment 2", status: "approved" }]
        };
      }
      if (statement.startsWith("UPDATE deadlines SET")) return { rows: [{ id: "66" }] };
      if (statement.startsWith("INSERT INTO deadline_sources")) return { rows: [] };
      if (statement.includes("UPDATE email_messages SET status = 'reviewed'")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${statement}`);
    },
    release() { releaseCount += 1; }
  };
  const database = { connect: async () => client };
  const base = await startServer(t, database);
  const response = await fetch(`${base}/email-messages/91/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{
        id: "c0",
        action: "update",
        deadlineId: "66",
        courseId: "13",
        courseName: "ECSE-200-001",
        title: "Assignment 2",
        type: "assignment",
        customType: "",
        dueLocal: "2027-01-20T18:00",
        weight: null,
        notes: ""
      }]
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { saved: true, count: 1 });
  assert.ok(statements.some(({ statement }) => statement.includes("user_edited = TRUE")));
  assert.ok(statements.some(({ statement, values }) =>
    statement.startsWith("INSERT INTO deadline_sources") &&
    values[2] === "gmail-message-1:c0"
  ));
  assert.ok(statements.some(({ statement }) => statement.includes("status = 'reviewed'")));
  assert.equal(releaseCount, 1);
});

test("review saves resolved email candidates and skips excluded items atomically", async (t) => {
  const statements = [];
  const secondCandidate = {
    ...candidate,
    id: "c1",
    title: "Lab 1",
    changeType: "new",
    previousDateText: "",
    timeMissing: false,
    dueTime: "14:00",
    evidence: "Lab 1 is due January 22 at 2 PM."
  };
  const client = {
    async query(sql, values = []) {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push({ statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rows: [] };
      if (statement.includes("SELECT id, gmail_message_id, status, candidates")) {
        return { rows: [pendingMessage({ candidates: [candidate, secondCandidate] })] };
      }
      if (statement.includes("FROM courses c")) return { rows: courseRows() };
      if (statement.startsWith("INSERT INTO deadlines")) return { rows: [{ id: "102" }] };
      if (statement.startsWith("INSERT INTO deadline_sources")) return { rows: [] };
      if (statement.includes("UPDATE email_messages SET status = 'reviewed'")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${statement}`);
    },
    release() {}
  };
  const base = await startServer(t, { connect: async () => client });
  const response = await fetch(`${base}/email-messages/91/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [
        {
          id: "c0",
          action: "create",
          courseId: "13",
          courseName: "ECSE-200-001",
          title: "Assignment 2",
          type: "assignment",
          customType: "",
          dueLocal: "2027-01-20T18:00",
          weight: null,
          notes: ""
        },
        { id: "c1", action: "skip" }
      ]
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { saved: true, count: 1 });
  assert.equal(statements.filter(({ statement }) => statement.startsWith("INSERT INTO deadlines")).length, 1);
  assert.equal(statements.filter(({ statement }) => statement.startsWith("INSERT INTO deadline_sources")).length, 1);
});
