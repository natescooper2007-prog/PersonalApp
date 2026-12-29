// A monthly cap on Claude calls per person (syllabus, course review, email,
// grocery categorizing, job posting extract, resume pick). The month is the
// calendar month in the person's own time zone. useClaude() counts a call before
// it is made and refuses once the cap is reached.
const { localDate } = require("./time");
const { featuresUsingClaude } = require("./features");
const { featureAccess } = require("./feature-access");

const FEATURES = {
  syllabus: "Syllabus reading",
  course_review: "Course name review",
  email: "Email deadlines",
  grocery: "Grocery categories",
  job_extract: "Job posting quick add",
  resume: "Resume picking",
  shopping: "Shopping notes",
  budget: "Budget suggestions"
};
const OWNER_DEFAULT_CAP = 1000;
const FALLBACK_DEFAULT_CAP = 100;

class ClaudeLimitError extends Error {
  constructor(cap) {
    super(`You've used all ${cap} Claude calls for this month. The count starts again on the 1st.`);
    this.name = "ClaudeLimitError";
    this.status = 429;
    this.code = "claude_limit";
  }
}

// The feature behind this counter is off for the person (course review: both
// Brightspace and Google Calendar are off). Nothing is counted or sent.
class FeatureOffError extends Error {
  constructor() {
    super("That feature isn't on for your account.");
    this.name = "FeatureOffError";
    this.status = 404;
    this.code = "feature_off";
  }
}

// Is a counter usable? Only while one of the features that uses it is on.
async function counterOn(database, user, feature) {
  const access = await featureAccess(database, user);
  return featuresUsingClaude(feature).some((id) => access.on.has(id));
}

const monthOf = (timeZone, now = new Date()) => `${localDate(timeZone, now).slice(0, 7)}-01`;

async function defaultCap(database) {
  const { rows } = await database.query("SELECT value FROM app_settings WHERE key = 'claude_default_cap'");
  const value = Number(rows[0]?.value);
  return Number.isInteger(value) && value >= 0 ? value : FALLBACK_DEFAULT_CAP;
}

// The cap for one user row ({ role, claude_monthly_cap }).
function capFor(user, fallback) {
  if (user.claude_monthly_cap !== null && user.claude_monthly_cap !== undefined) return Number(user.claude_monthly_cap);
  return user.role === "owner" ? OWNER_DEFAULT_CAP : fallback;
}

async function loadUser(database, userId) {
  const { rows } = await database.query("SELECT id, role, time_zone, claude_monthly_cap FROM users WHERE id = $1", [userId]);
  if (!rows[0]) throw Object.assign(new Error("Account not found."), { status: 404 });
  return rows[0];
}

// Counts one call for this user and feature, or throws ClaudeLimitError (429).
async function useClaude(database, userId, feature, { now = new Date() } = {}) {
  if (!FEATURES[feature]) throw new Error(`Unknown Claude feature: ${feature}`);
  const user = await loadUser(database, userId);
  if (!(await counterOn(database, user, feature))) throw new FeatureOffError();
  const cap = capFor(user, await defaultCap(database));
  const month = monthOf(user.time_zone, now);
  // One statement: the insert/update only happens while the month's total is under the cap.
  const { rows } = await database.query(
    `WITH used AS (
       SELECT COALESCE(SUM(calls), 0)::int AS total FROM claude_usage WHERE user_id = $1 AND month = $2
     )
     INSERT INTO claude_usage (user_id, month, feature, calls)
     SELECT $1, $2, $3, 1 FROM used WHERE used.total < $4
     ON CONFLICT (user_id, month, feature) DO UPDATE SET calls = claude_usage.calls + 1
     RETURNING calls`,
    [userId, month, feature, cap]
  );
  if (!rows.length) throw new ClaudeLimitError(cap);
  return { cap };
}

// { month, used, cap, left, byFeature: [{ feature, label, calls }] }: only the counters
// of features the person has on (plus any with calls this month).
async function usageFor(database, userId, { now = new Date() } = {}) {
  const user = await loadUser(database, userId);
  const cap = capFor(user, await defaultCap(database));
  const month = monthOf(user.time_zone, now);
  const { rows } = await database.query(
    "SELECT feature, calls FROM claude_usage WHERE user_id = $1 AND month = $2",
    [userId, month]
  );
  const calls = new Map(rows.map((row) => [row.feature, Number(row.calls)]));
  const used = [...calls.values()].reduce((sum, n) => sum + n, 0);
  const shown = [];
  for (const feature of Object.keys(FEATURES)) {
    if (calls.get(feature) || await counterOn(database, user, feature)) shown.push(feature);
  }
  return {
    month: month.slice(0, 7),
    used,
    cap,
    custom: user.claude_monthly_cap !== null && user.claude_monthly_cap !== undefined,
    left: Math.max(0, cap - used),
    byFeature: shown.map((feature) => ({ feature, label: FEATURES[feature], calls: calls.get(feature) || 0 }))
  };
}

module.exports = { ClaudeLimitError, FeatureOffError, counterOn, FALLBACK_DEFAULT_CAP, FEATURES, OWNER_DEFAULT_CAP, capFor, defaultCap, monthOf, usageFor, useClaude };
