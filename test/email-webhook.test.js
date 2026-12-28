const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createEmailWebhookRouter, hasSecret } = require("../sections/school/email-webhook");
const WEBHOOK_SECRET = "test-webhook-secret-".repeat(4);

function message(overrides = {}) {
  return {
    messageId: "gmail-message-1",
    threadId: "gmail-thread-1",
    sender: "professor@example.edu",
    subject: "Assignment deadline changed",
    receivedAt: "2026-12-17T15:00:00.000Z",
    text: "The Assignment 2 deadline has moved to January 20.",
    textTruncated: false,
    ...overrides
  };
}

// Each person's script sends their own token; this one belongs to user 7.
function fakeConnections(token = WEBHOOK_SECRET) {
  return {
    async intakeUser(supplied) {
      return supplied === token ? { id: 7, time_zone: "America/Toronto", role: "owner" } : null;
    },
    async record() {}
  };
}

async function startServer(t, { database, emailExtractor, connections = fakeConnections() }) {
  const app = express();
  app.use(express.json());
  app.use("/api/school/email", createEmailWebhookRouter({
    database,
    emailExtractor,
    connections,
    now: () => Date.parse("2026-12-17T20:00:00Z"),
    logger: { error() {} }
  }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/school/email/webhook`;
}

test("email webhook compares the bearer secret and rejects unauthenticated requests", async (t) => {
  let extractionCalls = 0;
  const database = {
    async query() {
      return { rows: [{ id: 7, time_zone: "America/Toronto" }] };
    }
  };
  const url = await startServer(t, {
    database,
    emailExtractor: async () => { extractionCalls += 1; return []; }
  });
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message())
  });
  assert.equal(response.status, 401);
  assert.equal(extractionCalls, 0);
  assert.equal(hasSecret({ get: () => "Bearer wrong" }, "right"), false);
});

test("email webhook deduplicates messages and stores candidates without storing the body", async (t) => {
  const queries = [];
  let claimed = false;
  let extractionCalls = 0;
  let extractionInput;
  const database = {
    async query(sql, values = []) {
      const statement = sql.replace(/\s+/g, " ").trim();
      queries.push({ statement, values });
      // The monthly Claude cap: user 7 is under it.
      if (statement.startsWith("SELECT id, role, time_zone, claude_monthly_cap FROM users")) {
        return { rows: [{ id: 7, role: "owner", time_zone: "America/Toronto", claude_monthly_cap: null }] };
      }
      if (statement.includes("FROM app_settings")) return { rows: [] };
      // Features: no rows, so this owner has email intake on.
      if (statement.includes("FROM user_features") || statement.includes("FROM user_nav")) return { rows: [] };
      if (statement.startsWith("WITH used AS")) return { rows: [{ calls: 1 }] };
      if (statement.startsWith("INSERT INTO email_messages")) {
        if (claimed) return { rows: [] };
        claimed = true;
        return { rows: [{ id: "91" }] };
      }
      if (statement.startsWith("UPDATE email_messages SET")) return { rows: [] };
      if (statement.startsWith("SELECT id, status FROM email_messages")) {
        return { rows: [{ id: "91", status: "review" }] };
      }
      throw new Error(`Unexpected SQL: ${statement}`);
    }
  };
  const url = await startServer(t, {
    database,
    emailExtractor: async (input) => {
      extractionCalls += 1;
      extractionInput = input;
      return [{
        course: "ECSE 200",
        title: "Assignment 2",
        dateText: "January 20",
        evidence: "Moved to January 20."
      }];
    }
  });
  const send = () => fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${WEBHOOK_SECRET}`
    },
    body: JSON.stringify(message())
  });

  const first = await send();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { accepted: true, status: "review", duplicate: false });
  assert.equal(extractionInput.currentDate, "2026-12-17");
  assert.equal(extractionInput.timeZone, "America/Toronto");
  assert.equal(queries.some(({ values }) => values.includes(message().text)), false);
  assert.equal(extractionCalls, 1);

  const second = await send();
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { accepted: true, status: "review", duplicate: true });
  assert.equal(queries.filter(({ statement }) => statement.startsWith("INSERT INTO email_messages")).length, 2);
  assert.equal(extractionCalls, 1);
});

test("Gmail Apps Script keeps secrets in Script Properties and installs a five-minute trigger", () => {
  const script = fs.readFileSync(
    path.join(__dirname, "..", "scripts", "gmail-deadlines.gs"),
    "utf8"
  );
  assert.match(script, /getScriptProperties\(\)/);
  assert.match(script, /label:\$\{DEADLINE_LABEL\} -label:\$\{PROCESSED_LABEL\}/);
  assert.match(script, /thread\.addLabel\(processedLabel\)/);
  assert.match(script, /LockService\.getScriptLock\(\)/);
  assert.match(script, /everyMinutes\(5\)/);
});
