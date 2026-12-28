// Meal plan <-> the person's "Meals" calendar in Google, both ways, through the shared engine
// in core/app-calendar-sync.js (pull with syncToken, then push; the more recent edit wins).
// The calendar's ID and sync token live in meal_settings. Events are "free" (transparent).
// Nothing here calls Claude.
const { forEachUser } = require("./connections");
const { filterUsersWith } = require("./feature-access");
const { busyBlocks, createAppCalendarSync, startCalendarSyncScheduler } = require("./app-calendar-sync");
const { eventBody, fromEvent, slotSettings } = require("./meals");

const FEATURE = "cooking.mealplan";

class MealSyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = code === "needs_scope" ? 403 : code === "calendar_gone" ? 409 : 502;
  }
}

const MESSAGES = {
  needs_scope: "Reconnect Google to allow meal planning.",
  calendar_gone: "Your Meals calendar was removed in Google. Create it again to keep syncing.",
  unavailable: "Google Calendar didn't answer. Your meals are saved; they'll sync next time."
};

async function loadSettings(db, userId) {
  await db.query("INSERT INTO meal_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
  const { rows } = await db.query("SELECT * FROM meal_settings WHERE user_id = $1", [userId]);
  const row = rows[0];
  return { calendarId: row.google_calendar_id, syncToken: row.sync_token, lastErrorCode: row.last_error_code, row };
}

async function saveSettings(db, userId, changes) {
  const sets = [];
  const values = [userId];
  const set = (column, value, cast = "") => { values.push(value); sets.push(`${column} = $${values.length}${cast}`); };
  if ("calendarId" in changes) set("google_calendar_id", changes.calendarId);
  if ("syncToken" in changes) set("sync_token", changes.syncToken);
  if ("errorCode" in changes) set("last_error_code", changes.errorCode, "::text");
  if (changes.syncedAt) set("last_synced_at", changes.syncedAt, "::timestamptz");
  if (!sets.length) return;
  await db.query(`UPDATE meal_settings SET ${sets.join(", ")}, updated_at = NOW() WHERE user_id = $1`, values);
}

function mealAdapter(recipeUrlFor) {
  return {
    table: "meals",
    select: "*, local_date::text AS local_date",
    idProperty: "hubMealId",
    summary: "Meals",
    description: "Meal plan from Personal Hub.",
    state: { load: loadSettings, save: saveSettings },
    async context(_db, userId, { timeZone, state }) {
      return { slots: slotSettings(state.row.slots), timeZone, recipeUrl: await recipeUrlFor(userId) };
    },
    fromEvent: (event, ctx) => fromEvent(event, { slots: ctx.slots, timeZone: ctx.timeZone }),
    eventBody: (meal, ctx) => eventBody(meal, {
      slots: ctx.slots,
      timeZone: ctx.timeZone,
      recipeUrl: meal.kind === "recipe" && meal.recipe_id ? ctx.recipeUrl(meal.recipe_id) : null
    }),
    // Typed into the Meals calendar in Google: a free-text meal.
    async insertFromEvent(db, userId, parsed, google, at) {
      await db.query(
        `INSERT INTO meals (user_id, local_date, slot, kind, title, note, time_override,
           google_event_id, google_etag, google_updated, app_updated_at, synced_at, from_google_at, position)
         VALUES ($1, $2, $3, 'text', $4, $5, $6, $7, $8, $9, $10, $10, $10,
           (SELECT COALESCE(MAX(position) + 1, 0) FROM meals WHERE user_id = $1 AND local_date = $2 AND slot = $3))
         ON CONFLICT DO NOTHING`,
        [userId, parsed.date, parsed.slot, parsed.title, parsed.note, parsed.timeOverride, google.eventId, google.etag, google.updated, at]
      );
    },
    updateFromEvent(meal, parsed) {
      const time = (value) => (value ? String(value).slice(0, 5) : null);
      const moved = String(meal.local_date).slice(0, 10) !== parsed.date || meal.slot !== parsed.slot || time(meal.time_override) !== parsed.timeOverride;
      const renamed = meal.title !== parsed.title;
      return {
        set: { local_date: parsed.date, slot: parsed.slot, time_override: parsed.timeOverride, title: parsed.title },
        changed: moved || renamed
      };
    }
  };
}

function createMealSync({
  database,
  googleCalendar,
  calendarApiFor = (userId, options) => googleCalendar.calendarFor(userId, options),
  recipeUrlFor = async () => () => null,
  now = Date.now
}) {
  const engine = createAppCalendarSync({
    database, googleCalendar, calendarApiFor, now,
    adapter: mealAdapter(recipeUrlFor),
    messages: MESSAGES,
    ErrorClass: MealSyncError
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
    busy: (userId, monday, timeZone) => busyBlocks(googleCalendar, userId, monday, timeZone),
    recreate: engine.recreate,
    sync: engine.sync,
    syncAll: async ({ pauseMs } = {}) => forEachUser(await usersToSync(), (user) => engine.sync(user.id), { pauseMs }),
    usersToSync
  };
}

function startMealSyncScheduler(options = {}) {
  return startCalendarSyncScheduler({ ...options, label: "Meal plan" });
}

module.exports = { MESSAGES, MealSyncError, createMealSync, startMealSyncScheduler };
