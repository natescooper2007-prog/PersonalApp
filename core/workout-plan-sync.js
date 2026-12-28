// Planned workouts <-> the person's "Workouts" calendar in Google, both ways, through the
// shared engine in core/app-calendar-sync.js. The calendar's ID and sync token live in
// app_calendars (purpose 'workouts'). Events are busy (opaque); a done plan's title gets
// "✓ " when the person's mark_done setting is on. Missed plans are left as they are.
// Oura data never goes to Claude, and nothing here calls Claude.
const { forEachUser } = require("./connections");
const { filterUsersWith } = require("./feature-access");
const { createAppCalendarSync, startCalendarSyncScheduler } = require("./app-calendar-sync");
const { eventBody, fromEvent, hhmm } = require("./workout-plan");

const FEATURE = "plan-workouts.plan";
const PURPOSE = "workouts";

class WorkoutSyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = code === "needs_scope" ? 403 : code === "calendar_gone" ? 409 : 502;
  }
}

const MESSAGES = {
  needs_scope: "Reconnect Google to put planned workouts in your calendar.",
  calendar_gone: "Your Workouts calendar was removed in Google. Create it again to keep syncing.",
  unavailable: "Google Calendar didn't answer. Your plans are saved; they'll sync next time."
};

async function loadState(db, userId) {
  await db.query("INSERT INTO app_calendars (user_id, purpose) VALUES ($1, $2) ON CONFLICT DO NOTHING", [userId, PURPOSE]);
  const { rows } = await db.query("SELECT * FROM app_calendars WHERE user_id = $1 AND purpose = $2", [userId, PURPOSE]);
  const row = rows[0];
  return {
    calendarId: row.google_calendar_id,
    syncToken: row.sync_token,
    lastErrorCode: row.last_error_code,
    lastSyncedAt: row.last_synced_at,
    skippedAllDay: row.skipped_all_day,
    markDone: row.mark_done,
    row
  };
}

async function saveState(db, userId, changes) {
  const sets = [];
  const values = [userId, PURPOSE];
  const set = (sql, value) => { values.push(value); sets.push(sql.replace("?", `$${values.length}`)); };
  if ("calendarId" in changes) set("google_calendar_id = ?", changes.calendarId);
  if ("syncToken" in changes) set("sync_token = ?", changes.syncToken);
  if ("errorCode" in changes) set("last_error_code = ?::text", changes.errorCode);
  if (changes.syncedAt) set("last_synced_at = ?::timestamptz", changes.syncedAt);
  if ("skippedAllDay" in changes) set("skipped_all_day = ?::int", changes.skippedAllDay);
  if (changes.skippedAllDayAtLeast) set("skipped_all_day = GREATEST(skipped_all_day, ?::int)", changes.skippedAllDayAtLeast);
  if ("markDone" in changes) set("mark_done = ?::boolean", changes.markDone);
  if (!sets.length) return;
  await db.query(`UPDATE app_calendars SET ${sets.join(", ")}, updated_at = NOW() WHERE user_id = $1 AND purpose = $2`, values);
}

// A plan marked done whose workout was deleted since: planned again (and its ✓ comes off).
async function releaseUnlinked(db, userId) {
  await db.query(
    `UPDATE planned_workouts SET status = 'planned', done_at = NULL, app_updated_at = NOW()
     WHERE user_id = $1 AND status = 'done' AND done_manual_id IS NULL AND done_oura_id IS NULL`,
    [userId]
  );
}

const SELECT = "*, local_date::text AS local_date, to_char(start_time_local, 'HH24:MI') AS start_time_local";

const adapter = {
  table: "planned_workouts",
  select: SELECT,
  idProperty: "hubPlanId",
  summary: "Workouts",
  description: "Planned workouts from Personal Hub.",
  state: { load: loadState, save: saveState },
  beforeSync: releaseUnlinked,
  async context(_db, _userId, { timeZone, state }) {
    return { timeZone, markDone: state.markDone };
  },
  fromEvent: (event, ctx) => fromEvent(event, ctx),
  eventBody: (plan, ctx) => eventBody(plan, ctx),
  // Typed into the Workouts calendar in Google: a new planned workout.
  async insertFromEvent(db, userId, parsed, google, at) {
    const f = parsed.fields;
    await db.query(
      `INSERT INTO planned_workouts (user_id, type_key, category, title, local_date, start_time_local,
         duration_seconds, target_distance_meters, intensity, notes,
         google_event_id, google_etag, google_updated, app_updated_at, synced_at, from_google_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $14)
       ON CONFLICT DO NOTHING`,
      [userId, f.type_key, f.category, f.title, parsed.date, parsed.startTime, f.duration_seconds,
        f.target_distance_meters, f.intensity, f.notes, google.eventId, google.etag, google.updated, at]
    );
  },
  updateFromEvent(plan, parsed) {
    const f = parsed.fields;
    const number = (value) => (value === null || value === undefined ? null : Number(value));
    const differs = String(plan.local_date).slice(0, 10) !== parsed.date ||
      hhmm(plan.start_time_local) !== parsed.startTime ||
      plan.type_key !== f.type_key || plan.title !== f.title ||
      Number(plan.duration_seconds) !== f.duration_seconds ||
      number(plan.target_distance_meters) !== f.target_distance_meters ||
      (plan.intensity || null) !== f.intensity || (plan.notes || "") !== f.notes;
    return {
      set: {
        local_date: parsed.date,
        start_time_local: parsed.startTime,
        ...f,
        // Changed in Google: it no longer follows its repeat.
        ...(differs && plan.series_id ? { series_id: null, detached: true } : {})
      },
      changed: differs
    };
  }
};

function createWorkoutPlanSync({
  database,
  googleCalendar,
  calendarApiFor = (userId, options) => googleCalendar.calendarFor(userId, options),
  now = Date.now
}) {
  const engine = createAppCalendarSync({
    database, googleCalendar, calendarApiFor, now, adapter, messages: MESSAGES, ErrorClass: WorkoutSyncError
  });

  async function usersToSync() {
    const { rows } = await database.query(
      `SELECT u.id::text AS id, u.username, u.time_zone, u.role
       FROM oauth_connections c JOIN users u ON u.id = c.user_id
       WHERE c.provider = 'google_calendar' AND u.disabled_at IS NULL ORDER BY u.id`
    );
    return filterUsersWith(database, rows, [FEATURE]);
  }

  return {
    state: (userId) => loadState(database, userId),
    saveSettings: (userId, changes) => saveState(database, userId, changes),
    releaseUnlinked: (userId) => releaseUnlinked(database, userId),
    recreate: engine.recreate,
    sync: engine.sync,
    syncAll: async ({ pauseMs } = {}) => forEachUser(await usersToSync(), (user) => engine.sync(user.id), { pauseMs }),
    usersToSync
  };
}

function startWorkoutPlanSyncScheduler(options = {}) {
  return startCalendarSyncScheduler({ ...options, label: "Workout plan" });
}

module.exports = { MESSAGES, WorkoutSyncError, createWorkoutPlanSync, startWorkoutPlanSyncScheduler };
