// Two-way sync between a table of the person's rows (meals, planned workouts) and one calendar
// the app created in their Google account. Used by core/meal-sync.js ("Meals") and
// core/workout-plan-sync.js ("Workouts"); each passes an adapter for its own rows.
//
// - The calendar is made on first use (calendars.insert, scope calendar.app.created) and its
//   ID kept by the adapter's state store. Every event write passes that ID and nothing else,
//   so no other calendar can be written.
// - Pull first: events.list with the stored syncToken (incremental), or a full listing when
//   there is none or Google answers 410 (token expired). Changes made in Google (moved,
//   renamed, deleted, new events) come into the app; a full listing that no longer has an
//   event treats it as deleted in Google.
// - Then push: rows changed in the app since their last sync (app_updated_at > synced_at) are
//   inserted, patched or deleted (deleted_at = deleted in the app, kept until the event goes).
// - Both sides changed the same row: the more recent edit wins (the row's app_updated_at vs
//   the event's updated). A row changed from Google shows "updated from Google"
//   (from_google_at = app_updated_at).
// Rows are matched on app_updated_at to the millisecond (a JS Date's precision), so an edit
// made while a sync runs is never marked as synced. One sync at a time per person (a queue
// shared by the routes, open pages and the hourly job). Nothing here calls Claude.
//
// The table needs: id, user_id, google_event_id, google_etag, google_updated, app_updated_at,
// synced_at, from_google_at, deleted_at.
//
// adapter = {
//   table, select,             // e.g. "meals", "*, local_date::text AS local_date"
//   idProperty,                // extendedProperties.private key holding the row's ID
//   summary, description,      // the calendar's name and description
//   state: { load(db, userId) -> { calendarId, syncToken, lastErrorCode, ... },
//            save(db, userId, changes) }  // changes: calendarId, syncToken, errorCode,
//                                          // syncedAt, skippedAllDay (each optional)
//   context(db, userId, { timeZone, state }) -> ctx    // passed to the functions below
//   fromEvent(event, ctx) -> parsed | { skip: "all_day" | "recurring" | … }
//   eventBody(row, ctx) -> requestBody
//   insertFromEvent(db, userId, parsed, google, at)    // google: { eventId, etag, updated }
//   updateFromEvent(row, parsed) -> { set: { column: value }, changed }
//   beforeSync(db, userId)?    // optional housekeeping (e.g. marking rows dirty)
// }
const { addDays, localDateTime, startOfLocalDay } = require("./time");

const HOUR = 60 * 60 * 1000;
const MAX_PAGES = 40;

function statusOf(error) {
  return Number(error?.response?.status || error?.status || error?.code) || 0;
}

class AppCalendarError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = code === "needs_scope" ? 403 : code === "calendar_gone" ? 409 : 502;
  }
}

function createAppCalendarSync({
  database,
  googleCalendar,
  calendarApiFor = (userId, options) => googleCalendar.calendarFor(userId, options),
  now = Date.now,
  adapter,
  messages,
  ErrorClass = AppCalendarError
}) {
  const queues = new Map();
  const { table, select } = adapter;
  const db = () => {
    if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
    return database;
  };
  const stamp = () => new Date(now()).toISOString();
  const dirty = (row) => !row.synced_at || new Date(row.app_updated_at) > new Date(row.synced_at);

  async function listEvents(api, calendarId, syncToken) {
    const items = [];
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { data } = await api.events.list({
        calendarId,
        maxResults: 250,
        showDeleted: true,
        ...(syncToken ? { syncToken } : {}),
        ...(pageToken ? { pageToken } : {})
      });
      items.push(...(data.items || []));
      pageToken = data.nextPageToken;
      if (!pageToken) return { items, nextSyncToken: data.nextSyncToken || null };
    }
    throw new ErrorClass("unavailable", messages.unavailable);
  }

  // ---- Pull ----

  async function pull(userId, api, state, ctx) {
    let full = !state.syncToken;
    let listing;
    try {
      listing = await listEvents(api, state.calendarId, state.syncToken);
    } catch (error) {
      if (statusOf(error) !== 410) throw error;
      full = true; // The sync token expired: list everything again and match by event and row ID.
      listing = await listEvents(api, state.calendarId, null);
    }
    const { rows } = await db().query(`SELECT ${select} FROM ${table} WHERE user_id = $1`, [userId]);
    const byEvent = new Map(rows.filter((row) => row.google_event_id).map((row) => [row.google_event_id, row]));
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    const counts = { added: 0, updated: 0, removed: 0, skipped: 0 };
    let allDay = 0;
    const seen = new Set();

    for (const event of listing.items) {
      seen.add(event.id);
      const hubId = event.extendedProperties?.private?.[adapter.idProperty];
      const row = byEvent.get(event.id) || (hubId ? byId.get(String(hubId)) : null) || null;
      if (event.status === "cancelled") await gone(userId, row, event.updated, counts);
      else {
        const result = await changed(userId, row, event, ctx, counts);
        if (result === "all_day") allDay += 1;
      }
    }
    if (full) {
      for (const row of rows) {
        if (row.google_event_id && !seen.has(row.google_event_id)) await gone(userId, row, null, counts);
      }
    }
    await adapter.state.save(db(), userId, {
      syncToken: listing.nextSyncToken,
      // An incremental listing only sees changed events, so the count is kept from the last full one.
      ...(full ? { skippedAllDay: allDay } : allDay ? { skippedAllDayAtLeast: allDay } : {})
    });
    return counts;
  }

  // Deleted in Google. Removed here too, unless the row was edited in the app after that.
  async function gone(userId, row, deletedAt, counts) {
    if (!row) return;
    if (row.deleted_at) {
      await db().query(`DELETE FROM ${table} WHERE user_id = $1 AND id = $2`, [userId, row.id]);
      return;
    }
    const appNewer = dirty(row) && (!deletedAt || new Date(row.app_updated_at) > new Date(deletedAt));
    if (appNewer) {
      // Comes back as a new event on the next push.
      await db().query(
        `UPDATE ${table} SET google_event_id = NULL, google_etag = NULL, google_updated = NULL WHERE user_id = $1 AND id = $2`,
        [userId, row.id]
      );
      return;
    }
    await db().query(
      `DELETE FROM ${table} WHERE user_id = $1 AND id = $2 AND date_trunc('milliseconds', app_updated_at) = $3`,
      [userId, row.id, row.app_updated_at]
    );
    counts.removed += 1;
  }

  async function changed(userId, row, event, ctx, counts) {
    const parsed = adapter.fromEvent(event, ctx);
    if (parsed.skip) { counts.skipped += 1; return parsed.skip; }
    const at = stamp();
    const google = { eventId: event.id, etag: event.etag || null, updated: event.updated || at };
    if (!row) {
      // Typed into the calendar in Google: a new row.
      await adapter.insertFromEvent(db(), userId, parsed, google, at);
      counts.added += 1;
      return null;
    }
    if (row.deleted_at && !(event.updated && new Date(event.updated) > new Date(row.deleted_at))) return null; // the delete wins
    const unchanged = row.google_event_id === event.id && row.google_updated && event.updated &&
      new Date(row.google_updated).getTime() === new Date(event.updated).getTime();
    if (unchanged && !row.deleted_at) return null;
    if (dirty(row) && !row.deleted_at && event.updated && new Date(row.app_updated_at) >= new Date(event.updated)) {
      // Both changed; the app's edit is newer. Link the event if needed; the push overwrites it.
      if (row.google_event_id !== event.id) {
        await db().query(`UPDATE ${table} SET google_event_id = $3 WHERE user_id = $1 AND id = $2`, [userId, row.id, event.id]);
      }
      return null;
    }
    const { set, changed: differs } = adapter.updateFromEvent(row, parsed);
    const values = [userId, row.id, google.eventId, google.etag, google.updated, differs || Boolean(row.deleted_at), at, row.app_updated_at];
    const columns = Object.entries(set).map(([column, value]) => {
      values.push(value);
      return `${column} = $${values.length}`;
    });
    const result = await db().query(
      `UPDATE ${table} SET ${[...columns, ""].join(", ")}deleted_at = NULL,
         google_event_id = $3, google_etag = $4, google_updated = $5,
         from_google_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE from_google_at END,
         app_updated_at = $7::timestamptz, synced_at = $7::timestamptz
       WHERE user_id = $1 AND id = $2 AND date_trunc('milliseconds', app_updated_at) = $8`,
      values
    );
    if (result.rowCount && differs) counts.updated += 1;
    return null;
  }

  // ---- Push ----

  async function push(userId, api, state, ctx) {
    const calendarId = state.calendarId;
    const { rows } = await db().query(
      `SELECT ${select} FROM ${table} WHERE user_id = $1
         AND (deleted_at IS NOT NULL OR google_event_id IS NULL OR synced_at IS NULL OR app_updated_at > synced_at)
       ORDER BY id`,
      [userId]
    );
    const counts = { created: 0, changed: 0, deleted: 0 };
    for (const row of rows) {
      if (row.deleted_at) {
        if (row.google_event_id) {
          try {
            await api.events.delete({ calendarId, eventId: row.google_event_id });
          } catch (error) {
            if (![404, 410].includes(statusOf(error))) throw error;
          }
          counts.deleted += 1;
        }
        await db().query(`DELETE FROM ${table} WHERE user_id = $1 AND id = $2 AND deleted_at IS NOT NULL`, [userId, row.id]);
        continue;
      }
      const requestBody = adapter.eventBody(row, ctx);
      let data;
      if (row.google_event_id) {
        try {
          ({ data } = await api.events.patch({ calendarId, eventId: row.google_event_id, requestBody }));
          counts.changed += 1;
        } catch (error) {
          if (![404, 410].includes(statusOf(error))) throw error;
        }
      }
      if (!data) {
        ({ data } = await api.events.insert({ calendarId, requestBody }));
        counts.created += 1;
      }
      await db().query(
        `UPDATE ${table} SET google_event_id = $3, google_etag = $4, google_updated = $5, synced_at = app_updated_at
         WHERE user_id = $1 AND id = $2 AND date_trunc('milliseconds', app_updated_at) = $6`,
        [userId, row.id, data.id, data.etag || null, data.updated || stamp(), row.app_updated_at]
      );
    }
    return counts;
  }

  // ---- One person ----

  async function runSync(userId) {
    const { rows: users } = await db().query("SELECT time_zone FROM users WHERE id = $1 AND disabled_at IS NULL", [userId]);
    if (!users[0]) return { skipped: "no_user" };
    const timeZone = users[0].time_zone;
    const status = await googleCalendar.getStatus(userId);
    if (!status.configured || !status.connected) return { skipped: "not_connected" };
    let state = await adapter.state.load(db(), userId);
    if (!status.canWriteMeals) {
      await adapter.state.save(db(), userId, { errorCode: "needs_scope" });
      return { skipped: "needs_scope" };
    }
    if (state.lastErrorCode === "calendar_gone") return { skipped: "calendar_gone" };
    try {
      if (adapter.beforeSync) await adapter.beforeSync(db(), userId);
      const api = await calendarApiFor(userId);
      if (!state.calendarId) {
        const { data } = await api.calendars.insert({ requestBody: { summary: adapter.summary, description: adapter.description, timeZone } });
        await adapter.state.save(db(), userId, { calendarId: data.id, syncToken: null });
        state = await adapter.state.load(db(), userId);
      }
      const ctx = await adapter.context(db(), userId, { timeZone, state });
      const pulled = await pull(userId, api, state, ctx);
      const pushed = await push(userId, api, state, ctx);
      await adapter.state.save(db(), userId, { errorCode: null, syncedAt: stamp() });
      return { pulled, pushed };
    } catch (error) {
      const code = error instanceof ErrorClass ? error.code
        : statusOf(error) === 404 ? "calendar_gone"
          : statusOf(error) === 403 ? "needs_scope"
            : "unavailable";
      await adapter.state.save(db(), userId, { errorCode: code }).catch(() => {});
      throw error instanceof ErrorClass ? error : new ErrorClass(code, messages[code]);
    }
  }

  function sync(userId) {
    const key = String(userId);
    const previous = queues.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(() => runSync(userId));
    queues.set(key, run.finally(() => { if (queues.get(key) === run) queues.delete(key); }).catch(() => {}));
    return run;
  }

  // "Create it again": a new calendar; every row is sent to it on the next sync.
  async function recreate(userId) {
    await adapter.state.load(db(), userId);
    await adapter.state.save(db(), userId, { calendarId: null, syncToken: null, errorCode: null });
    await db().query(
      `UPDATE ${table} SET google_event_id = NULL, google_etag = NULL, google_updated = NULL, synced_at = NULL WHERE user_id = $1`,
      [userId]
    );
    await db().query(`DELETE FROM ${table} WHERE user_id = $1 AND deleted_at IS NOT NULL`, [userId]);
  }

  return { recreate, sync };
}

// The week's other events from the primary calendar, as times only (read only).
async function busyBlocks(googleCalendar, userId, monday, timeZone, days = 7) {
  const events = await googleCalendar.listEvents(userId, {
    timeMin: startOfLocalDay(timeZone, monday),
    timeMax: startOfLocalDay(timeZone, addDays(monday, days)),
    timeZone
  });
  return events
    .filter((event) => event.status !== "cancelled" && event.transparency !== "transparent" && typeof event.start?.dateTime === "string")
    .map((event) => {
      const start = localDateTime(timeZone, new Date(event.start.dateTime));
      const end = localDateTime(timeZone, new Date(event.end?.dateTime || event.start.dateTime));
      return { date: start.slice(0, 10), start: start.slice(11, 16), end: end.slice(0, 10) === start.slice(0, 10) ? end.slice(11, 16) : "23:59" };
    });
}

function startCalendarSyncScheduler({ service, intervalMs = HOUR, logger = console, pauseMs, label = "Calendar" } = {}) {
  if (!service?.syncAll) return null;
  const run = async () => {
    try {
      for (const { user, error } of await service.syncAll({ pauseMs })) {
        if (error) logger.error(`${label} sync failed for user ${user.id}:`, error.code || "error");
      }
    } catch (error) {
      logger.error(`${label} sync failed:`, error.code || error.message);
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  setTimeout(run, 30_000).unref();
  return { stop: () => clearInterval(timer) };
}

module.exports = { AppCalendarError, busyBlocks, createAppCalendarSync, startCalendarSyncScheduler, statusOf };
