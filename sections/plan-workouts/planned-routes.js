// Planned workouts (plan-workouts.plan): /api/plan-workouts/planned… in the Plan Workouts
// router. Plans are saved here first, then sent to the person's "Workouts" calendar in
// Google by core/workout-plan-sync.js. Every query filters by req.user.id.
//
// Repeats: a series holds the pattern and every occurrence is its own row (and Google event).
// Editing or moving one occurrence detaches it (series_id NULL); "all future" edits change
// the series from that day on and leave done and detached rows alone.
// "Mark done" links an Oura workout that matches, or logs a manual workout from the plan.
const { parseManualWorkout } = require("../workouts/manual");
const { MANUAL_COLUMNS, manualValues, sportsForClient } = require("../workouts/manual-routes");
const { ouraEntry } = require("../workouts/routes");
const { MESSAGES } = require("../../core/workout-plan-sync");
const {
  hhmm, ouraMatch, parseDate, parsePlanFields, parseRepeat, planState, repeatDates
} = require("../../core/workout-plan");
const { addDays } = require("../../core/time");

const SYNC_DEBOUNCE_MS = 1500;
const PLAN_COLUMNS = "*, local_date::text AS local_date, to_char(start_time_local, 'HH24:MI') AS start_time_local";
const FIELD_COLUMNS = ["type_key", "category", "title", "start_time_local", "duration_seconds", "target_distance_meters", "intensity", "notes"];
const OURA_COLUMNS = `id, oura_id, activity, type_key, category, label, start_time,
  to_char(start_time_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS start_time_local,
  local_date::text AS local_date, duration_seconds, distance_meters, calories, intensity`;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseId(value) {
  return typeof value === "string" && /^[1-9]\d{0,17}$/.test(value) ? value : null;
}

function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

function sameMoment(a, b) {
  return Boolean(a && b) && new Date(a).getTime() === new Date(b).getTime();
}

function planJson(row, today) {
  return {
    id: String(row.id),
    seriesId: row.series_id === null ? null : String(row.series_id),
    repeats: row.series_id !== null,
    typeKey: row.type_key,
    category: row.category,
    title: row.title,
    date: String(row.local_date).slice(0, 10),
    startTime: hhmm(row.start_time_local),
    durationSeconds: Number(row.duration_seconds),
    targetDistanceMeters: numberOrNull(row.target_distance_meters),
    intensity: row.intensity || null,
    notes: row.notes || "",
    state: planState(row, today),
    doneManualId: row.done_manual_id === null ? null : String(row.done_manual_id),
    doneOuraId: row.done_oura_id === null ? null : String(row.done_oura_id),
    fromGoogle: sameMoment(row.from_google_at, row.app_updated_at),
    synced: Boolean(row.google_event_id) && sameMoment(row.synced_at, row.app_updated_at)
  };
}

function seriesJson(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    weekdays: row.weekdays.map(Number),
    startsOn: String(row.starts_on).slice(0, 10),
    until: String(row.until_on).slice(0, 10)
  };
}

function fieldValues(fields) {
  return FIELD_COLUMNS.map((column) => fields[column]);
}

async function transaction(database, work) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Deleted here at once; a plan already in Google waits (hidden) until its event is deleted.
async function removePlan(client, userId, row) {
  if (row.google_event_id) {
    await client.query("UPDATE planned_workouts SET deleted_at = NOW(), app_updated_at = NOW() WHERE user_id = $1 AND id = $2", [userId, row.id]);
  } else {
    await client.query("DELETE FROM planned_workouts WHERE user_id = $1 AND id = $2", [userId, row.id]);
  }
}

async function insertPlans(client, userId, seriesId, dates, fields) {
  for (const date of dates) {
    await client.query(
      `INSERT INTO planned_workouts (user_id, series_id, local_date, ${FIELD_COLUMNS.join(", ")})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [userId, seriesId, date, ...fieldValues(fields)]
    );
  }
}

async function insertSeries(client, userId, fields, { weekdays, from, until }) {
  const { rows } = await client.query(
    `INSERT INTO planned_workout_series (user_id, ${FIELD_COLUMNS.join(", ")}, weekdays, starts_on, until_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::smallint[], $11, $12) RETURNING id`,
    [userId, ...fieldValues(fields), weekdays, from, until]
  );
  return rows[0].id;
}

function addPlannedRoutes(router, { database, workoutSync, googleCalendar, ouraOn, autoSync = true, logger = console }) {
  const db = () => {
    if (!database) throw httpError(503, "Database is unavailable.");
    return database;
  };
  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  // After a change: one sync a moment later (several quick edits share it).
  const timers = new Map();
  function queueSync(userId) {
    if (!autoSync || !workoutSync) return;
    const key = String(userId);
    clearTimeout(timers.get(key));
    const timer = setTimeout(() => {
      timers.delete(key);
      workoutSync.sync(userId).catch((error) => logger.error(`Workout plan sync failed for user ${userId}:`, error.code || "error"));
    }, SYNC_DEBOUNCE_MS);
    timer.unref?.();
    timers.set(key, timer);
  }

  async function ownPlan(userId, id, client = db()) {
    const planId = parseId(id);
    if (!planId) throw httpError(404, "Planned workout not found.");
    const { rows } = await client.query(
      `SELECT ${PLAN_COLUMNS} FROM planned_workouts WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [userId, planId]
    );
    if (!rows[0]) throw httpError(404, "Planned workout not found.");
    return rows[0];
  }

  async function ownSeries(client, userId, seriesId) {
    if (!seriesId) return null;
    const { rows } = await client.query("SELECT *, starts_on::text AS starts_on, until_on::text AS until_on FROM planned_workout_series WHERE user_id = $1 AND id = $2", [userId, seriesId]);
    return rows[0] || null;
  }

  // A plan marked done whose workout was deleted is planned (or missed) again.
  async function release(userId) {
    const result = await db().query(
      `UPDATE planned_workouts SET status = 'planned', done_at = NULL, app_updated_at = NOW()
       WHERE user_id = $1 AND status = 'done' AND done_manual_id IS NULL AND done_oura_id IS NULL`,
      [userId]
    );
    if (result.rowCount) queueSync(userId);
  }

  async function googleStatus(userId) {
    let status = { configured: false, connected: false, canWriteMeals: false };
    try {
      if (googleCalendar) status = await googleCalendar.getStatus(userId);
    } catch {
      // Shown as not connected.
    }
    const state = workoutSync ? await workoutSync.state(userId) : null;
    const error = status.connected ? (status.canWriteMeals ? state?.lastErrorCode : "needs_scope") : null;
    return {
      configured: Boolean(status.configured),
      connected: Boolean(status.connected),
      canWrite: Boolean(status.canWriteMeals),
      lastSyncedAt: state?.lastSyncedAt || null,
      skippedAllDay: state?.skippedAllDay || 0,
      markDone: state ? state.markDone : true,
      error: error || null,
      message: error ? MESSAGES[error] : null
    };
  }

  // For the main page: this month's plans by day, and the Google status.
  async function monthPlans(userId, first, next, today) {
    await release(userId);
    const { rows } = await db().query(
      `SELECT ${PLAN_COLUMNS} FROM planned_workouts
       WHERE user_id = $1 AND deleted_at IS NULL AND local_date >= $2 AND local_date < $3
       ORDER BY planned_workouts.local_date, planned_workouts.start_time_local, id`,
      [userId, first, next]
    );
    return rows.map((row) => planJson(row, today));
  }

  // ---- Settings and Google ----

  router.get("/planned/settings", route(async (req, res) => {
    res.json({ google: await googleStatus(req.user.id) });
  }));

  router.put("/planned/settings", route(async (req, res) => {
    if (!workoutSync) throw httpError(503, "Google Calendar isn't set up on the server.");
    if (typeof req.body?.markDone !== "boolean") throw httpError(400, "Choose on or off.");
    const before = await workoutSync.state(req.user.id);
    await workoutSync.saveSettings(req.user.id, { markDone: req.body.markDone });
    if (before.markDone !== req.body.markDone) {
      // Done plans' titles change in Google.
      await db().query(
        "UPDATE planned_workouts SET app_updated_at = NOW() WHERE user_id = $1 AND status = 'done' AND deleted_at IS NULL",
        [req.user.id]
      );
      queueSync(req.user.id);
    }
    res.json({ google: await googleStatus(req.user.id) });
  }));

  router.post("/planned/sync", route(async (req, res) => {
    if (!workoutSync) throw httpError(503, "Google Calendar isn't set up on the server.");
    try {
      const result = await workoutSync.sync(req.user.id);
      res.json({ result, google: await googleStatus(req.user.id) });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, code: error.code, google: await googleStatus(req.user.id) });
    }
  }));

  router.post("/planned/google/recreate", route(async (req, res) => {
    if (!workoutSync) throw httpError(503, "Google Calendar isn't set up on the server.");
    await workoutSync.recreate(req.user.id);
    queueSync(req.user.id);
    res.status(204).end();
  }));

  // ---- Plans ----

  router.get("/planned/new", route(async (req, res) => {
    const today = req.today().date;
    const date = req.query.date === undefined ? today : parseDate(String(req.query.date), "a day");
    res.json({ date, today, startTime: "07:00", sports: sportsForClient() });
  }));

  router.get("/planned/:id", route(async (req, res) => {
    const row = await ownPlan(req.user.id, req.params.id);
    const series = await ownSeries(db(), req.user.id, row.series_id);
    res.json({ plan: planJson(row, req.today().date), series: seriesJson(series), today: req.today().date, sports: sportsForClient() });
  }));

  router.post("/planned", route(async (req, res) => {
    const fields = parsePlanFields(req.body);
    const date = parseDate(req.body?.date, "a day");
    const repeat = parseRepeat(req.body?.repeat, date);
    const created = await transaction(db(), async (client) => {
      if (!repeat) {
        await insertPlans(client, req.user.id, null, [date], fields);
        return 1;
      }
      const dates = repeatDates(date, repeat.until, repeat.weekdays);
      if (!dates.length) throw httpError(400, "None of the chosen days fall in that range.");
      const seriesId = await insertSeries(client, req.user.id, fields, { weekdays: repeat.weekdays, from: date, until: repeat.until });
      await insertPlans(client, req.user.id, seriesId, dates, fields);
      return dates.length;
    });
    queueSync(req.user.id);
    res.status(201).json({ created, date });
  }));

  // scope "one" (default): this plan only (it leaves its repeat). scope "future": this plan's
  // repeat from its day on, optionally with new days or end (repeat).
  router.patch("/planned/:id", route(async (req, res) => {
    const userId = req.user.id;
    const fields = parsePlanFields(req.body);
    const scope = req.body?.scope === "future" ? "future" : "one";
    const result = await transaction(db(), async (client) => {
      const row = await ownPlan(userId, req.params.id, client);
      if (scope === "one" || !row.series_id) {
        const date = req.body?.date === undefined ? String(row.local_date) : parseDate(req.body.date, "a day");
        await client.query(
          `UPDATE planned_workouts SET ${FIELD_COLUMNS.map((column, index) => `${column} = $${index + 4}`).join(", ")},
             local_date = $3, series_id = NULL, detached = (series_id IS NOT NULL OR detached), app_updated_at = NOW()
           WHERE user_id = $1 AND id = $2`,
          [userId, row.id, date, ...fieldValues(fields)]
        );
        return { date, changed: 1 };
      }
      const from = String(row.local_date);
      const series = await client.query("SELECT *, starts_on::text AS starts_on, until_on::text AS until_on FROM planned_workout_series WHERE user_id = $1 AND id = $2 FOR UPDATE", [userId, row.series_id]);
      const old = series.rows[0];
      const oldWeekdays = old.weekdays.map(Number);
      const oldUntil = String(old.until_on).slice(0, 10);
      const repeat = req.body?.repeat ? parseRepeat(req.body.repeat, from) : { weekdays: oldWeekdays, until: oldUntil };
      const patternChanged = repeat.until !== oldUntil || repeat.weekdays.join() !== [...oldWeekdays].sort().join();
      let seriesId = old.id;
      if (from > String(old.starts_on).slice(0, 10)) {
        await client.query("UPDATE planned_workout_series SET until_on = $3, updated_at = NOW() WHERE user_id = $1 AND id = $2", [userId, old.id, addDays(from, -1)]);
        seriesId = await insertSeries(client, userId, fields, { weekdays: repeat.weekdays, from, until: repeat.until });
      } else {
        await client.query(
          `UPDATE planned_workout_series SET ${FIELD_COLUMNS.map((column, index) => `${column} = $${index + 3}`).join(", ")},
             weekdays = $11::smallint[], until_on = $12, updated_at = NOW()
           WHERE user_id = $1 AND id = $2`,
          [userId, old.id, ...fieldValues(fields), repeat.weekdays, repeat.until]
        );
      }
      const { rows: future } = await client.query(
        `SELECT ${PLAN_COLUMNS} FROM planned_workouts
         WHERE user_id = $1 AND series_id = $2 AND deleted_at IS NULL AND local_date >= $3`,
        [userId, old.id, from]
      );
      const targets = new Set(repeatDates(from, repeat.until, repeat.weekdays));
      let changed = 0;
      for (const plan of future) {
        const date = String(plan.local_date);
        if (plan.status === "done") {
          // Already done: kept as it is, outside the repeat.
          await client.query("UPDATE planned_workouts SET series_id = NULL, detached = TRUE WHERE user_id = $1 AND id = $2", [userId, plan.id]);
          targets.delete(date);
        } else if (targets.has(date)) {
          await client.query(
            `UPDATE planned_workouts SET ${FIELD_COLUMNS.map((column, index) => `${column} = $${index + 4}`).join(", ")},
               series_id = $3, app_updated_at = NOW()
             WHERE user_id = $1 AND id = $2`,
            [userId, plan.id, seriesId, ...fieldValues(fields)]
          );
          targets.delete(date);
          changed += 1;
        } else {
          await removePlan(client, userId, plan);
          changed += 1;
        }
      }
      // New days only when the days or the end changed (a day deleted on its own stays gone).
      if (patternChanged) {
        await insertPlans(client, userId, seriesId, [...targets].sort(), fields);
        changed += targets.size;
      }
      return { date: from, changed };
    });
    queueSync(userId);
    res.json(result);
  }));

  router.post("/planned/:id/move", route(async (req, res) => {
    const row = await ownPlan(req.user.id, req.params.id);
    const date = parseDate(req.body?.date, "a day");
    await db().query(
      `UPDATE planned_workouts SET local_date = $3, series_id = NULL, detached = (series_id IS NOT NULL OR detached), app_updated_at = NOW()
       WHERE user_id = $1 AND id = $2`,
      [req.user.id, row.id, date]
    );
    queueSync(req.user.id);
    res.json({ date });
  }));

  // ?scope=future: this plan and the rest of its repeat (done plans stay).
  router.delete("/planned/:id", route(async (req, res) => {
    const userId = req.user.id;
    const scope = req.query.scope === "future" ? "future" : "one";
    const removed = await transaction(db(), async (client) => {
      const row = await ownPlan(userId, req.params.id, client);
      if (scope === "one" || !row.series_id) {
        await removePlan(client, userId, row);
        return 1;
      }
      const from = String(row.local_date);
      const { rows: future } = await client.query(
        `SELECT ${PLAN_COLUMNS} FROM planned_workouts
         WHERE user_id = $1 AND series_id = $2 AND deleted_at IS NULL AND local_date >= $3 AND status <> 'done'`,
        [userId, row.series_id, from]
      );
      for (const plan of future) await removePlan(client, userId, plan);
      const series = await ownSeries(client, userId, row.series_id);
      if (from <= String(series.starts_on).slice(0, 10)) {
        await client.query("DELETE FROM planned_workout_series WHERE user_id = $1 AND id = $2", [userId, series.id]);
      } else {
        await client.query("UPDATE planned_workout_series SET until_on = $3, updated_at = NOW() WHERE user_id = $1 AND id = $2", [userId, series.id, addDays(from, -1)]);
      }
      return future.length;
    });
    queueSync(userId);
    res.json({ removed });
  }));

  // ---- Mark done ----

  async function ouraCandidates(userId, plan) {
    const { rows } = await db().query(
      `SELECT ${OURA_COLUMNS} FROM oura_workouts o
       WHERE user_id = $1 AND local_date = $2 AND category = $3
         AND NOT EXISTS (SELECT 1 FROM planned_workouts p WHERE p.user_id = $1 AND p.done_oura_id = o.id)`,
      [userId, String(plan.local_date), plan.category]
    );
    return rows;
  }

  // The log form's prefill, and the Oura workout to suggest instead (if one matches).
  router.get("/planned/:id/done", route(async (req, res) => {
    const plan = await ownPlan(req.user.id, req.params.id);
    const match = (await ouraOn(req)) ? ouraMatch(plan, await ouraCandidates(req.user.id, plan), req.user.time_zone) : null;
    res.json({
      plan: planJson(plan, req.today().date),
      workout: {
        typeKey: plan.type_key,
        title: plan.title,
        date: String(plan.local_date),
        startTime: hhmm(plan.start_time_local),
        durationSeconds: Number(plan.duration_seconds),
        distanceMeters: numberOrNull(plan.target_distance_meters),
        elevationGainMeters: null,
        effort: null,
        notes: plan.notes || ""
      },
      // id: the oura_workouts row to pass to /link.
      match: match ? { ...ouraEntry(match), id: String(match.id) } : null,
      sports: sportsForClient()
    });
  }));

  // "Matches your Oura workout. Link it?": done, with nothing new logged.
  router.post("/planned/:id/link", route(async (req, res) => {
    if (!(await ouraOn(req))) throw httpError(404, "Oura isn't on for your account.");
    const plan = await ownPlan(req.user.id, req.params.id);
    if (planState(plan, req.today().date) === "done") throw httpError(409, "This workout is already done.");
    const ouraId = parseId(String(req.body?.ouraId ?? ""));
    const match = ouraMatch(plan, await ouraCandidates(req.user.id, plan), req.user.time_zone);
    if (!ouraId || !match || String(match.id) !== ouraId) throw httpError(409, "That Oura workout doesn't match this plan anymore.");
    await db().query(
      `UPDATE planned_workouts SET status = 'done', done_oura_id = $3, done_manual_id = NULL, done_at = NOW(), app_updated_at = NOW()
       WHERE user_id = $1 AND id = $2`,
      [req.user.id, plan.id, ouraId]
    );
    queueSync(req.user.id);
    res.json({ date: String(plan.local_date) });
  }));

  // Logs the (edited) workout from the plan and marks the plan done, together.
  router.post("/planned/:id/done", route(async (req, res) => {
    const userId = req.user.id;
    const workout = parseManualWorkout(req.body, req.user.time_zone);
    const result = await transaction(db(), async (client) => {
      const plan = await ownPlan(userId, req.params.id, client);
      if (planState(plan, req.today().date) === "done") throw httpError(409, "This workout is already done.");
      const { rows } = await client.query(
        `INSERT INTO manual_workouts
           (user_id, type_key, category, title, start_time, start_time_local, local_date,
            duration_seconds, distance_meters, elevation_gain_meters, effort, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [userId, ...manualValues(workout)]
      );
      await client.query(
        `UPDATE planned_workouts SET status = 'done', done_manual_id = $3, done_oura_id = NULL, done_at = NOW(), app_updated_at = NOW()
         WHERE user_id = $1 AND id = $2`,
        [userId, plan.id, rows[0].id]
      );
      return { id: String(rows[0].id), date: workout.localDate };
    });
    queueSync(userId);
    res.status(201).json(result);
  }));

  // Not done after all: the plan is planned (or missed) again; a logged workout stays logged.
  router.post("/planned/:id/undo", route(async (req, res) => {
    const plan = await ownPlan(req.user.id, req.params.id);
    await db().query(
      `UPDATE planned_workouts SET status = 'planned', done_manual_id = NULL, done_oura_id = NULL, done_at = NULL, app_updated_at = NOW()
       WHERE user_id = $1 AND id = $2`,
      [req.user.id, plan.id]
    );
    queueSync(req.user.id);
    res.json({ date: String(plan.local_date) });
  }));

  return { monthPlans, googleStatus, queueSync };
}

module.exports = { addPlannedRoutes, MANUAL_COLUMNS };
