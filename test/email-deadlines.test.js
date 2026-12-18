const test = require("node:test");
const assert = require("node:assert/strict");
const { ANTHROPIC_API_VERSION } = require("../core/syllabus");
const {
  extractEmailDeadlines,
  validateEmailDeadlines
} = require("../core/email-deadlines");

function candidate(overrides = {}) {
  return {
    course: "ECSE 200",
    title: "Assignment 2",
    type: "assignment",
    customType: null,
    dateText: "January 20",
    dueDate: "2027-01-20",
    dueTime: "",
    dateStatus: "exact",
    yearInferred: true,
    timeMissing: true,
    changeType: "changed",
    previousDateText: "January 15",
    recurrenceText: "",
    weight: null,
    notes: null,
    evidence: "The Assignment 2 deadline has moved to January 20.",
    ...overrides
  };
}

test("email deadline validation retains changes and requires review for incomplete dates", () => {
  const [result] = validateEmailDeadlines({ deadlines: [candidate()] });
  assert.equal(result.changeType, "changed");
  assert.equal(result.previousDateText, "January 15");
  assert.equal(result.timeMissing, true);

  assert.throws(() => validateEmailDeadlines({
    deadlines: [candidate({
      dateStatus: "vague",
      dueDate: "2027-01-20"
    })]
  }), /guessed a date/);
});

test("email extraction uses the configured model and structured output, not tool forcing", async () => {
  let request;
  const results = await extractEmailDeadlines({
    text: "The Assignment 2 deadline has moved to January 20.",
    sender: "professor@example.edu",
    subject: "Assignment 2 date changed",
    receivedAt: "2026-12-17T15:00:00.000Z",
    currentDate: "2026-12-17",
    timeZone: "America/Toronto",
    apiKey: "test-api-key",
    model: "claude-sonnet-5-5",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return { content: [{ type: "text", text: JSON.stringify({ deadlines: [candidate()] }) }] };
        }
      };
    }
  });

  assert.equal(results[0].title, "Assignment 2");
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.options.headers["anthropic-version"], ANTHROPIC_API_VERSION);
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.equal(Object.hasOwn(body, "tool_choice"), false);
  assert.match(body.system, /untrusted data/);
});

test("email extraction errors are explicit and redact the API key and email text", async () => {
  await assert.rejects(
    extractEmailDeadlines({
      text: "private email body",
      currentDate: "2026-12-17",
      timeZone: "America/Toronto",
      apiKey: "",
      model: "claude-sonnet-5-5"
    }),
    { status: 503 }
  );
  await assert.rejects(
    extractEmailDeadlines({
      text: "private email body",
      currentDate: "2026-12-17",
      timeZone: "America/Toronto",
      apiKey: "private-api-key",
      model: "claude-sonnet-5-5",
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        async json() {
          return {
            error: {
              type: "invalid_request_error",
              message: "private-api-key private email body"
            }
          };
        }
      })
    }),
    (error) => {
      assert.equal(error.status, 502);
      assert.match(error.message, /invalid_request_error/);
      assert.doesNotMatch(error.message, /private-api-key|private email body/);
      return true;
    }
  );
});
