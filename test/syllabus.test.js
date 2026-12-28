const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const {
  ANTHROPIC_API_VERSION,
  extractPdfText,
  extractSyllabusDeadlines,
  readAnthropicErrorDetails,
  validateClaudeCandidates
} = require("../core/syllabus");
const { createRouter } = require("../sections/school/routes");
const { today } = require("../core/time");
const { checkClaude } = require("../scripts/check-claude");

const NOW = new Date("2026-12-18T04:30:00.000Z");

function makePdf(text) {
  const escaped = text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const stream = `BT /F1 14 Tf 50 750 Td (${escaped}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ];
  const chunks = ["%PDF-1.4\n"];
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(chunks.join("")));
    chunks.push(`${index + 1} 0 obj\n${objects[index]}\nendobj\n`);
  }
  const xrefOffset = Buffer.byteLength(chunks.join(""));
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) {
    chunks.push(`${String(offset).padStart(10, "0")} 00000 n \n`);
  }
  chunks.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );
  return Buffer.from(chunks.join(""), "ascii");
}

function candidate(overrides = {}) {
  return {
    id: "c0",
    courseName: "ECSE 200",
    courseId: "13",
    courseNeedsReview: false,
    title: "Assignment 1",
    type: "assignment",
    customType: null,
    dateText: "January 20",
    dueLocal: "2027-01-20T23:59",
    dateNeedsReview: false,
    yearNeedsReview: false,
    timeNeedsReview: false,
    recurrenceText: "",
    recurring: false,
    weight: null,
    notes: null,
    include: true,
    ...overrides
  };
}

function startSchoolServer(t, database, dependencies = {}) {
  // The monthly Claude cap (core/claude-usage.js): user 7 is under it.
  const inner = database;
  database = inner && {
    ...inner,
    async query(sql, values) {
      if (sql.includes("claude_monthly_cap FROM users")) {
        return { rows: [{ id: "7", role: "owner", time_zone: "America/Toronto", claude_monthly_cap: null }] };
      }
      if (sql.includes("FROM app_settings")) return { rows: [] };
      if (sql.includes("INSERT INTO claude_usage")) return { rows: [{ calls: 1 }] };
      return inner.query(sql, values);
    }
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7, time_zone: "America/Toronto" };
    req.now = () => new Date(NOW);
    req.today = () => today(req.user.time_zone, req.now());
    next();
  });
  app.use("/api/school", createRouter({ database, ...dependencies }));
  app.use((error, _req, res, _next) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => {
    server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}/api/school`));
  });
}

function saveDatabase({
  savedCandidate = candidate(),
  feedMatches = [],
  courseRows = [{
    id: "13",
    canonical_name: "ECSE-200-001",
    nickname: "circuits",
    status: "active",
    aliases: ["ECSE 200"]
  }]
} = {}) {
  const statements = [];
  const upload = { id: "91", status: "review", candidates: [savedCandidate] };
  const state = { statements, upload, releaseCount: 0 };
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push({ sql: normalized, values });
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [] };
      }
      if (normalized.includes("SELECT id, status, candidates FROM syllabus_uploads")) {
        return { rows: [{ ...upload }] };
      }
      if (normalized.includes("FROM courses c")) return { rows: courseRows };
      if (normalized.includes("SELECT d.id, d.title, d.due_at")) return { rows: feedMatches };
      if (normalized.startsWith("INSERT INTO courses")) return { rows: [{ id: "55" }] };
      if (normalized.startsWith("INSERT INTO deadlines")) return { rows: [{ id: "102" }] };
      if (normalized.startsWith("UPDATE syllabus_uploads")) {
        upload.status = "saved";
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {
      state.releaseCount += 1;
    }
  };
  state.database = { async connect() { return client; } };
  return state;
}

test("PDF.js extracts selectable text without storing or needing a canvas", async () => {
  const text = await extractPdfText(makePdf("Syllabus deadline: Assignment 1"));
  assert.match(text, /Syllabus deadline: Assignment 1/);
  await assert.rejects(extractPdfText(Buffer.from("not a PDF")), /not a valid PDF/);
  await assert.rejects(extractPdfText(makePdf("")), /No selectable text/);
});

test("004_syllabus migration stores only user-scoped review candidates", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "004_syllabus.sql"), "utf8");
  assert.match(sql, /user_id BIGINT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /candidates JSONB NOT NULL/);
  assert.match(sql, /CHECK \(jsonb_typeof\(candidates\) = 'array'\)/);
  assert.match(sql, /CHECK \(status IN \('review', 'saved'\)\)/);
  assert.doesNotMatch(sql, /pdf_bytes|extracted_text/i);
});

test("Claude candidate validation preserves vague, recurring, and explicit date details", () => {
  const candidates = validateClaudeCandidates({
    deadlines: [
      {
        course: "ECSE 200", title: "Midterm", type: "midterm", customType: null,
        dateText: "January 20", dueDate: "2027-01-20", dueTime: "",
        dateStatus: "exact", yearInferred: false, timeMissing: true, recurrenceText: "",
        weight: null, notes: null
      },
      {
        course: "ECSE-200", title: "Weekly lab", type: "lab", customType: null,
        dateText: "Every Friday", dueDate: "", dueTime: "", dateStatus: "recurring",
        yearInferred: false, timeMissing: false, recurrenceText: "Every Friday",
        weight: null, notes: null
      }
    ]
  });
  assert.equal(candidates[0].yearInferred, true);
  assert.equal(candidates[0].timeMissing, true);
  assert.equal(candidates[1].dueDate, "");
  assert.equal(candidates[1].recurrenceText, "Every Friday");
  assert.throws(() => validateClaudeCandidates({
    deadlines: [{
      course: "ECSE 200", title: "Exam period", type: "midterm", customType: null,
      dateText: "Exam period", dueDate: "2027-01-20", dueTime: "",
      dateStatus: "range", yearInferred: false, timeMissing: false, recurrenceText: "",
      weight: null, notes: null
    }]
  }), /guessed date/);
});

test("Claude request uses structured JSON output without forcing a tool", async () => {
  let sent;
  const result = await extractSyllabusDeadlines({
    text: "Assignment 1 due January 20",
    currentDate: "2026-12-18",
    timeZone: "America/Toronto",
    apiKey: "test-key-not-a-secret",
    model: "test-model",
    fetchImpl: async (url, options) => {
      sent = { url, options };
      return {
        ok: true,
        async json() {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                deadlines: [{
                  course: "ECSE 200", title: "Assignment 1", type: "assignment",
                  customType: null, dateText: "January 20", dueDate: "2027-01-20",
                  dueTime: "", dateStatus: "exact", yearInferred: true, timeMissing: true,
                  recurrenceText: "", weight: null, notes: null
                }]
              })
            }]
          };
        }
      };
    }
  });
  assert.equal(result.length, 1);
  assert.equal(sent.url, "https://api.anthropic.com/v1/messages");
  assert.equal(sent.options.headers["x-api-key"], "test-key-not-a-secret");
  assert.equal(sent.options.headers["anthropic-version"], ANTHROPIC_API_VERSION);
  const body = JSON.parse(sent.options.body);
  assert.equal(body.model, "test-model");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.ok(body.output_config.format.schema.properties.deadlines);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.tools, undefined);
  assert.match(body.messages[0].content, /America\/Toronto/);
});

test("Claude extraction rejects invalid JSON and still validates parsed candidates", async () => {
  const extractWithText = (text) => extractSyllabusDeadlines({
    text: "Syllabus text",
    currentDate: "2026-12-18",
    timeZone: "America/Toronto",
    apiKey: "test-key",
    model: "test-model",
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { content: [{ type: "text", text }] };
      }
    })
  });

  await assert.rejects(
    extractWithText("not JSON"),
    /returned invalid JSON for deadline extraction/
  );
  await assert.rejects(
    extractWithText(JSON.stringify({ deadlines: [{}] })),
    /invalid course at row 1/
  );
});

test("syllabus upload is PDF-only and matches course codes despite punctuation", async (t) => {
  let storedValues;
  let extractorInput;
  const database = {
    async query(sql, values = []) {
      if (sql.includes("FROM courses c")) {
        return {
          rows: [{
            id: "13", canonical_name: "ECSE-200-001", nickname: "circuits",
            status: "active", aliases: []
          }]
        };
      }
      if (sql.includes("INSERT INTO syllabus_uploads")) {
        storedValues = values;
        return {
          rows: [{
            id: "91", filename: values[1], status: "review",
            candidates: JSON.parse(values[2]), created_at: NOW
          }]
        };
      }
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, database, {
    pdfTextExtractor: async (buffer) => {
      extractorInput = buffer.toString();
      return "extracted syllabus text";
    },
    syllabusExtractor: async ({ text, currentDate, timeZone }) => {
      assert.equal(text, "extracted syllabus text");
      assert.equal(currentDate, "2026-12-17");
      assert.equal(timeZone, "America/Toronto");
      return [{
        course: "ECSE 200", title: "Assignment 1", type: "assignment",
        customType: null, dateText: "Jan 20", dueDate: "2027-01-20", dueTime: "",
        dateStatus: "exact", yearInferred: true, timeMissing: true,
        recurrenceText: "", weight: null, notes: null
      }];
    }
  });
  const response = await fetch(`${base}/syllabus-uploads`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "X-File-Name": encodeURIComponent("/private/Syllabus.pdf")
    },
    body: Buffer.from("%PDF-test")
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(extractorInput, "%PDF-test");
  assert.equal(storedValues[0], 7);
  assert.equal(result.upload.filename, "Syllabus.pdf");
  assert.equal(result.upload.candidates[0].courseId, "13");
  assert.equal(result.upload.candidates[0].dueLocal, "2027-01-20T23:59");
  assert.equal(result.upload.candidates[0].yearNeedsReview, true);
  assert.equal(result.upload.candidates[0].timeNeedsReview, true);
  assert.equal(result.courses[0].nickname, "circuits");
  assert.doesNotMatch(JSON.stringify(storedValues[2]), /extracted syllabus text|%PDF-test/);
});

test("Claude configuration and upstream failures are explicit", async () => {
  await assert.rejects(
    extractSyllabusDeadlines({
      text: "syllabus",
      currentDate: "2026-12-18",
      timeZone: "America/Toronto",
      apiKey: "",
      model: "test-model"
    }),
    (error) => error.status === 503 && /ANTHROPIC_API_KEY/.test(error.message)
  );
  const upstreamError = await extractSyllabusDeadlines({
    text: "syllabus",
    currentDate: "2026-12-18",
    timeZone: "America/Toronto",
    apiKey: "test-key-not-a-secret",
    model: "test-model",
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async json() {
        return {
          error: {
            type: "authentication_error",
            message: "Invalid API key."
          }
        };
      }
    })
  }).then(() => null, (error) => error);
  assert.equal(upstreamError.status, 502);
  assert.match(upstreamError.message, /HTTP 401\): authentication_error: Invalid API key/);
});

test("Anthropic error details are surfaced without logging the key or syllabus", async (t) => {
  const apiKey = "test-api-key-never-log";
  const sourceText = "private syllabus text never log";
  const response = {
    status: 400,
    async json() {
      return {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `credit balance is too low ${apiKey} ${sourceText}`
        }
      };
    }
  };
  const details = await readAnthropicErrorDetails(response, { apiKey, sourceText });
  assert.equal(details.type, "invalid_request_error");
  assert.match(details.message, /credit balance is too low/);
  assert.doesNotMatch(JSON.stringify(details), /test-api-key-never-log|private syllabus text never log/);

  const log = [];
  const serverError = Object.assign(
    new Error(`Claude API request failed (HTTP 400): ${details.type}: ${details.message}`),
    {
      status: 502,
      anthropicError: details
    }
  );
  const database = {
    async query() {
      return { rows: [] };
    }
  };
  const base = await startSchoolServer(t, database, {
    pdfTextExtractor: async () => sourceText,
    syllabusExtractor: async () => { throw serverError; },
    logger: { error: (...args) => log.push(args) }
  });
  const uploadResponse = await fetch(`${base}/syllabus-uploads`, {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "X-File-Name": "syllabus.pdf" },
    body: Buffer.from("%PDF-test")
  });
  const body = await uploadResponse.json();
  assert.equal(uploadResponse.status, 502);
  assert.match(body.error, /invalid_request_error: credit balance is too low/);
  assert.match(JSON.stringify(log), /invalid_request_error/);
  assert.doesNotMatch(JSON.stringify(log), /test-api-key-never-log|private syllabus text never log/);
});

test("check:claude sends only a short prompt with the configured model and reports API errors", async () => {
  let request;
  const messages = [];
  const succeeded = await checkClaude({
    apiKey: "test-api-key-never-log",
    model: "claude-sonnet-5-5",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: false,
        status: 400,
        async json() {
          return {
            error: {
              type: "invalid_request_error",
              message: "credit balance is too low"
            }
          };
        }
      };
    },
    logger: {
      error: (message) => messages.push(message),
      info: (message) => messages.push(message)
    }
  });
  assert.equal(succeeded, false);
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.options.headers["x-api-key"], "test-api-key-never-log");
  assert.equal(request.options.headers["anthropic-version"], ANTHROPIC_API_VERSION);
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(body.messages[0].content, "Reply with exactly the word OK.");
  assert.match(messages[0], /invalid_request_error: credit balance is too low/);
  assert.doesNotMatch(messages.join(" "), /test-api-key-never-log/);
});

test("saving syllabus dates requires confirmation of inferred year and default time", async (t) => {
  const state = saveDatabase({
    savedCandidate: candidate({
      dueLocal: "2027-01-20T23:59",
      yearNeedsReview: true,
      timeNeedsReview: true
    })
  });
  const base = await startSchoolServer(t, state.database);
  const send = (body) => fetch(`${base}/syllabus-uploads/91/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const item = {
    id: "c0", include: true, courseId: "13", courseName: "ECSE 200",
    createCourse: false, title: "Assignment 1", type: "assignment", customType: "",
    dueLocal: "2027-01-20T23:59", yearConfirmed: false, timeConfirmed: false,
    weight: null, notes: "", occurrences: []
  };
  const rejected = await send({ items: [item] });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /inferred year/);

  const saved = await send({
    items: [{ ...item, yearConfirmed: true, timeConfirmed: true }]
  });
  assert.equal(saved.status, 200);
  const insert = state.statements.find((entry) => entry.sql.startsWith("INSERT INTO deadlines"));
  assert.equal(insert.values[5].toISOString(), "2027-01-21T04:59:00.000Z");
  assert.equal(state.upload.status, "saved");
});

test("saving resolved and skipped syllabus candidates commits and releases the client", async (t) => {
  const state = saveDatabase();
  state.upload.candidates = [
    candidate(),
    candidate({ id: "c1", title: "Skipped item" })
  ];
  const base = await startSchoolServer(t, state.database);
  const response = await fetch(`${base}/syllabus-uploads/91/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{
        id: "c0", include: true, courseId: "13", courseName: "ECSE 200",
        createCourse: false, title: "Assignment 1", type: "assignment", customType: "",
        dueLocal: "2027-01-20T23:59", weight: null, notes: "", occurrences: []
      }, {
        id: "c1", include: false
      }]
    })
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { saved: true, count: 1 });
  assert.equal(state.upload.status, "saved");
  assert.ok(state.statements.some((entry) => entry.sql === "COMMIT"));
  assert.equal(state.releaseCount, 1);
});

test("syllabus save database errors return 500 and roll back and release the client", async (t) => {
  const state = saveDatabase();
  const connect = state.database.connect;
  state.database.connect = async () => {
    const client = await connect();
    const query = client.query.bind(client);
    client.query = async (sql, values) => {
      if (sql.includes("FROM deadlines d")) {
        throw Object.assign(new Error("simulated deadline lookup failure"), { code: "XX000" });
      }
      return query(sql, values);
    };
    return client;
  };
  const base = await startSchoolServer(t, state.database);
  const response = await fetch(`${base}/syllabus-uploads/91/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(1000),
    body: JSON.stringify({
      items: [{
        id: "c0", include: true, courseId: "13", courseName: "ECSE 200",
        createCourse: false, title: "Assignment 1", type: "assignment", customType: "",
        dueLocal: "2027-01-20T23:59", weight: null, notes: "", occurrences: []
      }]
    })
  });
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, /simulated deadline lookup failure/);
  assert.ok(state.statements.some((entry) => entry.sql === "ROLLBACK"));
  assert.equal(state.statements.some((entry) => entry.sql === "COMMIT"), false);
  assert.equal(state.releaseCount, 1);
});

test("recurring syllabus items require manual dates and can create a confirmed course", async (t) => {
  const state = saveDatabase({
    savedCandidate: candidate({
      courseName: "CHEM 101",
      courseId: null,
      courseNeedsReview: true,
      recurring: true,
      recurrenceText: "Every Friday",
      dueLocal: "",
      dateNeedsReview: true
    }),
    courseRows: []
  });
  const base = await startSchoolServer(t, state.database);
  const send = (occurrences) => fetch(`${base}/syllabus-uploads/91/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{
        id: "c0", include: true, courseId: "", courseName: "CHEM 101",
        createCourse: true, title: "Assignment 1", type: "assignment", customType: "",
        dueLocal: "", yearConfirmed: false, timeConfirmed: false, weight: null, notes: "",
        occurrences
      }]
    })
  });
  const missingDates = await send([]);
  assert.equal(missingDates.status, 400);
  assert.match((await missingDates.json()).error, /Add at least one date/);

  const repeatedDate = await send([
    { id: "o0", dueLocal: "2027-02-05T10:00" },
    { id: "o1", dueLocal: "2027-02-05T10:00" }
  ]);
  assert.equal(repeatedDate.status, 400);
  assert.match((await repeatedDate.json()).error, /repeated occurrence date/);

  const saved = await send([{ id: "o0", dueLocal: "2027-02-05T10:00" }]);
  assert.equal(saved.status, 200);
  const courseInsert = state.statements.find((entry) => entry.sql.startsWith("INSERT INTO courses"));
  const deadlineInsert = state.statements.find((entry) => entry.sql.startsWith("INSERT INTO deadlines"));
  assert.equal(courseInsert.values[1], "CHEM 101");
  assert.equal(deadlineInsert.values[1], "55");
  assert.equal(deadlineInsert.values[5].toISOString(), "2027-02-05T15:00:00.000Z");
});

test("Brightspace duplicate warning offers a merge that links without overwriting", async (t) => {
  const state = saveDatabase({
    savedCandidate: candidate({ title: "Assignment 1" }),
    feedMatches: [{
      id: "88",
      title: "Assignment 1",
      due_at: new Date("2026-12-20T17:00:00.000Z"),
      canonical_name: "ECSE-200-001",
      nickname: "circuits"
    }]
  });
  const base = await startSchoolServer(t, state.database);
  const send = (duplicateActions = {}) => fetch(`${base}/syllabus-uploads/91/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{
        id: "c0", include: true, courseId: "13", courseName: "ECSE 200",
        createCourse: false, title: "Assignment 1", type: "assignment", customType: "",
        dueLocal: "2026-12-20T12:00", weight: null, notes: "", occurrences: []
      }],
      duplicateActions
    })
  });
  const warningResponse = await send();
  assert.equal(warningResponse.status, 409);
  const warning = (await warningResponse.json()).warnings[0];
  assert.equal(warning.key, "c0");
  assert.equal(warning.match.id, "88");
  assert.equal(state.statements.some((entry) => entry.sql.startsWith("INSERT INTO deadlines")), false);

  const saved = await send({ c0: "merge" });
  assert.equal(saved.status, 200);
  assert.equal(state.statements.some((entry) => entry.sql.startsWith("INSERT INTO deadlines")), false);
  const sourceInsert = state.statements.find((entry) => entry.sql.startsWith("INSERT INTO deadline_sources"));
  assert.equal(sourceInsert.values[1], "88");
  assert.equal(state.upload.status, "saved");
});
