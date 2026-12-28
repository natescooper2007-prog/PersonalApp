// Manual workouts (manual_workouts): the "Log workout" page's API. Mounted by both the
// Workouts router (/api/workouts/manual…) and Plan Workouts (/api/plan-workouts/manual…), so
// the same rows show in both sections. Every query filters by req.user.id.

const time = require("../../core/time");
const { SPORTS, parseManualWorkout } = require("./manual");

function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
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

function manualValues(row) {
  return [
    row.typeKey, row.category, row.title, row.startTime, row.startTimeLocal, row.localDate,
    row.durationSeconds, row.distanceMeters, row.elevationGainMeters, row.effort, row.notes
  ];
}

// Adds GET /manual/new, GET/PATCH/DELETE /manual/:id and POST /manual to router.
function addManualRoutes(router, { database }) {
  const db = () => {
    if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
    return database;
  };

  // Defaults for a new manual workout: now, in the user's time zone.
  router.get("/manual/new", (req, res) => {
    const [date, clock] = time.localDateTime(req.user.time_zone, req.now()).split("T");
    res.json({ date, startTime: clock, sports: sportsForClient() });
  });

  router.get("/manual/:id", async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: "Workout not found." });
      const { rows } = await db().query(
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

  router.post("/manual", async (req, res, next) => {
    try {
      const row = parseManualWorkout(req.body, req.user.time_zone);
      const { rows } = await db().query(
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
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: "Workout not found." });
      const row = parseManualWorkout(req.body, req.user.time_zone);
      const { rowCount } = await db().query(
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
      const { rowCount } = await db().query(
        "DELETE FROM manual_workouts WHERE user_id = $1 AND id = $2",
        [req.user.id, id]
      );
      if (!rowCount) return res.status(404).json({ error: "Workout not found." });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { MANUAL_COLUMNS, addManualRoutes, manualEntry, manualValues, numberOrNull, sportsForClient };
