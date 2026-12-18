const express = require("express");
const { createGarminService } = require("../../core/garmin-sync");
const time = require("../../core/time");
const { SPORTS, parseManualWorkout } = require("./manual");

const WORKOUT_KINDS = new Set(["legs", "chest", "back", "shoulders", "stretch"]);
const STRENGTH_KINDS = new Set(["legs", "chest", "back", "shoulders"]);
const KIND_LABELS = {
  legs: "Legs",
  chest: "Chest",
  back: "Back",
  shoulders: "Shoulders",
  stretch: "Stretch"
};
// Days since tiles, in display order.
const DAYS_SINCE_KINDS = [
  "legs", "chest", "back", "shoulders", "strength", "stretch", "run", "ride", "swim"
];
// Walks and hikes (Garmin and manual) also count for the Runs tile. Their calendar
// category stays "other".
const RUN_TILE_TYPE_KEYS = ["walking", "casual_walking", "speed_walking", "hiking"];
// Calendar dot order.
const CATEGORY_ORDER = ["strength", "stretch", "run", "ride", "swim", "multisport", "other"];
// Garmin categories shown inside a quick log from the same day instead of as their own
// entry, so a day logged by hand is never counted twice.
const LINKED_KINDS = {
  strength: (kind) => STRENGTH_KINDS.has(kind),
  stretch: (kind) => kind === "stretch"
};

function routeError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function requireDatabase(database) {
  if (!database) throw routeError("Database is unavailable.", 503);
  return database;
}

function daysBetween(todayDate, pastDate) {
  if (!pastDate) return null;
  const [year, month, day] = todayDate.split("-").map(Number);
  const [pastYear, pastMonth, pastDay] = String(pastDate).slice(0, 10).split("-").map(Number);
  const today = Date.UTC(year, month - 1, day);
  const past = Date.UTC(pastYear, pastMonth - 1, pastDay);
  if (![today, past].every(Number.isFinite)) return null;
  return Math.max(0, Math.floor((today - past) / 86_400_000));
}

function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

function quickLogEntry(row) {
  return {
    id: `log-${row.id}`,
    source: "quick-log",
    kind: row.kind,
    category: STRENGTH_KINDS.has(row.kind) ? "strength" : "stretch",
    title: KIND_LABELS[row.kind],
    localDate: String(row.local_date).slice(0, 10),
    startDate: new Date(row.created_at).toISOString(),
    startTimeLocal: null,
    durationSeconds: null,
    distanceMeters: null,
    elevationGainMeters: null,
    note: row.note || "",
    linked: []
  };
}

function garminEntry(row) {
  return {
    id: `garmin-${row.garmin_activity_id}`,
    source: "garmin",
    category: row.category,
    typeKey: row.type_key,
    title: row.name,
    localDate: String(row.local_date).slice(0, 10),
    startDate: new Date(row.start_time).toISOString(),
    startTimeLocal: row.start_time_local,
    durationSeconds: Number(row.duration_seconds),
    distanceMeters: Number(row.distance_meters) > 0 ? Number(row.distance_meters) : null,
    elevationGainMeters: numberOrNull(row.elevation_gain_meters),
    note: "",
    linked: []
  };
}

function manualEntry(row) {
  return {
    id: `manual-${row.id}`,
    manualId: String(row.id),
    source: "manual",
    category: row.category,
    typeKey: row.type_key,
    title: row.title,
    localDate: String(row.local_date).slice(0, 10),
    startDate: new Date(row.start_time).toISOString(),
    startTimeLocal: row.start_time_local,
    durationSeconds: Number(row.duration_seconds),
    distanceMeters: numberOrNull(row.distance_meters),
    elevationGainMeters: numberOrNull(row.elevation_gain_meters),
    effort: row.effort === null || row.effort === undefined ? null : Number(row.effort),
    note: row.notes || "",
    linked: []
  };
}

// One month of workouts, grouped by day, plus the month's totals.
function buildCalendar({ month, logRows, garminRows, manualRows }) {
  const logs = logRows.map(quickLogEntry);
  const logsByDate = new Map();
  for (const entry of [...logs].sort((a, b) => a.startDate.localeCompare(b.startDate))) {
    if (!logsByDate.has(entry.localDate)) logsByDate.set(entry.localDate, []);
    logsByDate.get(entry.localDate).push(entry);
  }

  const entries = [...logs, ...manualRows.map(manualEntry)];
  for (const row of garminRows) {
    const entry = garminEntry(row);
    const matches = LINKED_KINDS[entry.category];
    const target = matches && (logsByDate.get(entry.localDate) || []).find((log) => matches(log.kind));
    if (target) target.linked.push(entry);
    else entries.push(entry);
  }

  const days = {};
  const summary = { workouts: 0, durationSeconds: 0, distanceMeters: 0 };
  for (const entry of entries) {
    summary.workouts += 1;
    for (const part of [entry, ...entry.linked]) {
      summary.durationSeconds += part.durationSeconds || 0;
      summary.distanceMeters += part.distanceMeters || 0;
    }
    days[entry.localDate] ||= { categories: [], entries: [] };
    days[entry.localDate].entries.push(entry);
  }
  for (const day of Object.values(days)) {
    day.entries.sort((a, b) => a.startDate.localeCompare(b.startDate));
    const present = new Set(day.entries.flatMap((entry) =>
      [entry.category, ...entry.linked.map((linked) => linked.category)]
    ));
    day.categories = CATEGORY_ORDER.filter((category) => present.has(category));
  }
  summary.distanceMeters = Math.round(summary.distanceMeters * 100) / 100;
  return { month, days, summary };
}

function monthRange(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const next = monthNumber === 12
    ? `${year + 1}-01-01`
    : `${year}-${String(monthNumber + 1).padStart(2, "0")}-01`;
  return { first: `${month}-01`, next };
}

function parseId(value) {
  return typeof value === "string" && /^[1-9]\d{0,17}$/.test(value) ? value : null;
}

function sportsForClient() {
  return SPORTS.map(({ id, label, typeKey, distance, elevation }) => ({
    id, label, typeKey, distance, elevation
  }));
}

const MANUAL_COLUMNS = `id, type_key, category, title, start_time,
  to_char(start_time_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS start_time_local,
  local_date::text AS local_date, duration_seconds, distance_meters,
  elevation_gain_meters, effort, notes`;

async function setStretchCheck(client, userId, localDate, checked) {
  if (checked) {
    await client.query(
      `INSERT INTO daily_items (user_id, title, linked_workout, position)
       SELECT $1, 'Stretch', 'stretch', 0
       WHERE NOT EXISTS (
         SELECT 1 FROM daily_items WHERE user_id = $1 AND active = TRUE
       )`,
      [userId]
    );
    await client.query(
      `INSERT INTO daily_checks (user_id, item_id, local_date)
       SELECT $1, id, $2
       FROM daily_items
       WHERE user_id = $1 AND linked_workout = 'stretch' AND active = TRUE
       ON CONFLICT (user_id, item_id, local_date) DO NOTHING`,
      [userId, localDate]
    );
  } else {
    await client.query(
      `DELETE FROM daily_checks
       WHERE user_id = $1 AND local_date = $2
         AND item_id IN (
           SELECT id FROM daily_items
           WHERE user_id = $1 AND linked_workout = 'stretch'
         )`,
      [userId, localDate]
    );
  }
}

function createRouter({
  database,
  garmin = createGarminService({ database })
} = {}) {
  const router = express.Router();

  router.get("/", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const todayDate = req.today().date;
      const userId = req.user.id;
      const [todayLogs, lastDates, garminStatus] = await Promise.all([
        db.query(
          `SELECT kind, note FROM workout_logs
           WHERE user_id = $1 AND local_date = $2
           ORDER BY created_at`,
          [userId, todayDate]
        ),
        db.query(
          `SELECT kind, MAX(local_date)::text AS last_date FROM (
             SELECT kind, local_date FROM workout_logs WHERE user_id = $1
             UNION ALL
             SELECT 'strength', local_date FROM workout_logs
             WHERE user_id = $1 AND kind = ANY($2::text[])
             UNION ALL
             SELECT CASE WHEN type_key = ANY($3::text[]) THEN 'run' ELSE category END, local_date
             FROM garmin_activities WHERE user_id = $1
             UNION ALL
             SELECT CASE WHEN type_key = ANY($3::text[]) THEN 'run' ELSE category END, local_date
             FROM manual_workouts WHERE user_id = $1
           ) AS sessions
           GROUP BY kind`,
          [userId, [...STRENGTH_KINDS], RUN_TILE_TYPE_KEYS]
        ),
        garmin.getStatus(userId)
      ]);

      const last = new Map(lastDates.rows.map((row) => [row.kind, String(row.last_date).slice(0, 10)]));
      res.json({
        date: todayDate,
        todayLogs: todayLogs.rows.map((row) => ({ kind: row.kind, note: row.note })),
        daysSince: Object.fromEntries(DAYS_SINCE_KINDS.map((kind) => [
          kind,
          { lastDate: last.get(kind) || null, days: daysBetween(todayDate, last.get(kind)) }
        ])),
        garmin: garminStatus
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/calendar", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const month = req.query.month === undefined ? req.today().date.slice(0, 7) : req.query.month;
      if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return res.status(400).json({ error: "Choose a month as YYYY-MM." });
      }
      const { first, next } = monthRange(month);
      const values = [req.user.id, first, next];
      const [logs, garminActivities, manual] = await Promise.all([
        db.query(
          `SELECT id, kind, note, local_date::text AS local_date, created_at
           FROM workout_logs
           WHERE user_id = $1 AND local_date >= $2 AND local_date < $3`,
          values
        ),
        db.query(
          `SELECT garmin_activity_id, type_key, category, name, start_time,
                  to_char(start_time_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS start_time_local,
                  local_date::text AS local_date, duration_seconds, distance_meters,
                  elevation_gain_meters
           FROM garmin_activities
           WHERE user_id = $1 AND local_date >= $2 AND local_date < $3`,
          values
        ),
        db.query(
          `SELECT ${MANUAL_COLUMNS} FROM manual_workouts
           WHERE user_id = $1 AND local_date >= $2 AND local_date < $3`,
          values
        )
      ]);
      res.json(buildCalendar({
        month,
        logRows: logs.rows,
        garminRows: garminActivities.rows,
        manualRows: manual.rows
      }));
    } catch (error) {
      next(error);
    }
  });

  router.put("/logs/:kind", async (req, res, next) => {
    const db = requireDatabase(database);
    const { kind } = req.params;
    if (!WORKOUT_KINDS.has(kind)) {
      return res.status(400).json({ error: "Choose a valid workout kind." });
    }
    if (typeof req.body?.logged !== "boolean") {
      return res.status(400).json({ error: "Logged must be true or false." });
    }
    const note = req.body.note === undefined ? "" : req.body.note;
    if (typeof note !== "string" || note.length > 500) {
      return res.status(400).json({ error: "Notes must be 500 characters or fewer." });
    }
    const localDate = req.today().date;

    try {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        if (req.body.logged) {
          await client.query(
            `INSERT INTO workout_logs (user_id, local_date, kind, note)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, local_date, kind) DO UPDATE SET
               note = EXCLUDED.note,
               updated_at = NOW()`,
            [req.user.id, localDate, kind, note.trim()]
          );
        } else {
          await client.query(
            `DELETE FROM workout_logs
             WHERE user_id = $1 AND local_date = $2 AND kind = $3`,
            [req.user.id, localDate, kind]
          );
        }
        if (kind === "stretch") {
          await setStretchCheck(client, req.user.id, localDate, req.body.logged);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      res.json({ kind, logged: req.body.logged, date: localDate, note: req.body.logged ? note.trim() : "" });
    } catch (error) {
      next(error);
    }
  });

  // Defaults for a new manual workout: now, in the user's time zone.
  router.get("/manual/new", (req, res) => {
    const [date, clock] = time.localDateTime(req.user.time_zone, req.now()).split("T");
    res.json({ date, startTime: clock, sports: sportsForClient() });
  });

  router.get("/manual/:id", async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: "Workout not found." });
      const { rows } = await requireDatabase(database).query(
        `SELECT ${MANUAL_COLUMNS} FROM manual_workouts WHERE user_id = $1 AND id = $2`,
        [req.user.id, id]
      );
      if (!rows[0]) return res.status(404).json({ error: "Workout not found." });
      const entry = manualEntry(rows[0]);
      res.json({
        workout: {
          id: entry.manualId,
          typeKey: entry.typeKey,
          title: entry.title,
          date: entry.localDate,
          startTime: entry.startTimeLocal.slice(11, 16),
          durationSeconds: entry.durationSeconds,
          distanceMeters: entry.distanceMeters,
          elevationGainMeters: entry.elevationGainMeters,
          effort: entry.effort,
          notes: entry.note
        },
        sports: sportsForClient()
      });
    } catch (error) {
      next(error);
    }
  });

  function manualValues(row) {
    return [
      row.typeKey, row.category, row.title, row.startTime, row.startTimeLocal, row.localDate,
      row.durationSeconds, row.distanceMeters, row.elevationGainMeters, row.effort, row.notes
    ];
  }

  router.post("/manual", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const row = parseManualWorkout(req.body, req.user.time_zone);
      const { rows } = await db.query(
        `INSERT INTO manual_workouts
           (user_id, type_key, category, title, start_time, start_time_local, local_date,
            duration_seconds, distance_meters, elevation_gain_meters, effort, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [req.user.id, ...manualValues(row)]
      );
      res.status(201).json({ id: String(rows[0].id), date: row.localDate });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/manual/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: "Workout not found." });
      const row = parseManualWorkout(req.body, req.user.time_zone);
      const { rowCount } = await db.query(
        `UPDATE manual_workouts SET
           type_key = $3, category = $4, title = $5, start_time = $6, start_time_local = $7,
           local_date = $8, duration_seconds = $9, distance_meters = $10,
           elevation_gain_meters = $11, effort = $12, notes = $13, updated_at = NOW()
         WHERE user_id = $1 AND id = $2`,
        [req.user.id, id, ...manualValues(row)]
      );
      if (!rowCount) return res.status(404).json({ error: "Workout not found." });
      res.json({ id, date: row.localDate });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/manual/:id", async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: "Workout not found." });
      const { rowCount } = await requireDatabase(database).query(
        "DELETE FROM manual_workouts WHERE user_id = $1 AND id = $2",
        [req.user.id, id]
      );
      if (!rowCount) return res.status(404).json({ error: "Workout not found." });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/garmin/status", async (req, res, next) => {
    try {
      res.json(await garmin.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  // "Sync now": fetches only activities newer than the last one stored.
  router.post("/garmin/sync", async (req, res, next) => {
    try {
      const result = await garmin.sync({ userId: req.user.id });
      res.json({ ...result, status: await garmin.getStatus(req.user.id) });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = {
  buildCalendar,
  createRouter,
  daysBetween,
  setStretchCheck
};
