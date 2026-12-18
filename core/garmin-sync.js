// Imports Garmin Connect activities into garmin_activities. Runs on startup and hourly
// (like the Brightspace sync), and on demand from the Workouts "Sync now" button.
//
// GARMIN_API_KEY belongs to one Garmin account, so, like BRIGHTSPACE_FEED_URL, it is tied
// to the hub's only user; the sync refuses to guess when there is more than one.

const { GarminError, createGarminClient, normalizeActivity, parentMap } = require("./garmin");
const { addDays, localDate } = require("./time");

const HOUR = 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const INITIAL_IMPORT_DAYS = 365;
// Re-read the last stored day too, so nothing is missed at a day boundary. Upserts make the
// overlap harmless and pick up names edited in Garmin since the last sync.
const OVERLAP_DAYS = 1;

function createGarminService({
  database,
  apiKey = process.env.GARMIN_API_KEY,
  client = createGarminClient({ apiKey }),
  now = Date.now
} = {}) {
  const configured = Boolean(client.configured);
  let inFlight = null;

  function requireDatabase() {
    if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
    return database;
  }

  async function resolveOwner() {
    const { rows } = await requireDatabase().query(
      "SELECT id, time_zone FROM users ORDER BY id LIMIT 2"
    );
    if (rows.length !== 1) {
      throw Object.assign(
        new Error(rows.length === 0
          ? "Create a user before syncing Garmin."
          : "Garmin sync requires exactly one user for the configured key."),
        { status: 409 }
      );
    }
    return rows[0];
  }

  async function recordOutcome(userId, errorCode) {
    await requireDatabase().query(
      `INSERT INTO garmin_sync_state (user_id, last_synced_at, last_attempt_at, last_error_code)
       VALUES ($1, CASE WHEN $2::text IS NULL THEN $3::timestamptz END, $3::timestamptz, $2::text)
       ON CONFLICT (user_id) DO UPDATE SET
         last_synced_at = CASE WHEN $2::text IS NULL THEN $3::timestamptz
                               ELSE garmin_sync_state.last_synced_at END,
         last_attempt_at = $3::timestamptz,
         last_error_code = $2::text,
         updated_at = NOW()`,
      [userId, errorCode, new Date(now()).toISOString()]
    );
  }

  async function fetchSince(startDate) {
    const parentOf = parentMap(await client.activityTypes());
    const byId = new Map();
    let fetched = 0;
    let skipped = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const activities = await client.searchActivities({
        start: page * PAGE_SIZE,
        limit: PAGE_SIZE,
        startDate
      });
      fetched += activities.length;
      for (const activity of activities) {
        const row = normalizeActivity(activity, parentOf);
        if (row) byId.set(row.garminActivityId, row);
        else skipped += 1;
      }
      if (activities.length < PAGE_SIZE) break;
    }
    return { rows: [...byId.values()], fetched, skipped };
  }

  async function saveActivities(userId, rows) {
    if (rows.length === 0) return { added: 0, updated: 0 };
    const column = (name) => rows.map((row) => row[name]);
    const { rows: results } = await requireDatabase().query(
      `INSERT INTO garmin_activities
         (user_id, garmin_activity_id, type_key, category, name, start_time, start_time_local,
          local_date, duration_seconds, elapsed_seconds, distance_meters, elevation_gain_meters)
       SELECT $1::bigint, * FROM unnest(
         $2::bigint[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::timestamp[],
         $8::date[], $9::integer[], $10::integer[], $11::numeric[], $12::numeric[]
       )
       ON CONFLICT (user_id, garmin_activity_id) DO UPDATE SET
         type_key = EXCLUDED.type_key,
         category = EXCLUDED.category,
         name = EXCLUDED.name,
         start_time = EXCLUDED.start_time,
         start_time_local = EXCLUDED.start_time_local,
         local_date = EXCLUDED.local_date,
         duration_seconds = EXCLUDED.duration_seconds,
         elapsed_seconds = EXCLUDED.elapsed_seconds,
         distance_meters = EXCLUDED.distance_meters,
         elevation_gain_meters = EXCLUDED.elevation_gain_meters,
         updated_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [
        userId,
        column("garminActivityId"), column("typeKey"), column("category"), column("name"),
        column("startTime"), column("startTimeLocal"), column("localDate"),
        column("durationSeconds"), column("elapsedSeconds"), column("distanceMeters"),
        column("elevationGainMeters")
      ]
    );
    const added = results.filter((row) => row.inserted).length;
    return { added, updated: results.length - added };
  }

  async function runSync(owner) {
    const { rows } = await requireDatabase().query(
      "SELECT MAX(local_date)::text AS last_date FROM garmin_activities WHERE user_id = $1",
      [owner.id]
    );
    const lastDate = rows[0]?.last_date ? String(rows[0].last_date).slice(0, 10) : null;
    const startDate = lastDate
      ? addDays(lastDate, -OVERLAP_DAYS)
      : addDays(localDate(owner.time_zone, new Date(now())), -INITIAL_IMPORT_DAYS);

    try {
      const { rows: activities, fetched, skipped } = await fetchSince(startDate);
      const saved = await saveActivities(owner.id, activities);
      await recordOutcome(owner.id, null);
      return { startDate, fetched, skipped, ...saved };
    } catch (error) {
      if (error instanceof GarminError && error.code !== "not_configured") {
        await recordOutcome(owner.id, error.code).catch(() => {});
      }
      throw error;
    }
  }

  // userId: when given (Sync now), it must be the key's owner.
  async function sync({ userId } = {}) {
    if (!configured) throw new GarminError("not_configured");
    const owner = await resolveOwner();
    if (userId !== undefined && String(userId) !== String(owner.id)) {
      throw Object.assign(new Error("The Garmin key is linked to another account."), { status: 403 });
    }
    // The hourly run and a Sync now tap share one in-flight sync.
    if (!inFlight) inFlight = runSync(owner).finally(() => { inFlight = null; });
    return inFlight;
  }

  async function getStatus(userId) {
    if (!configured) {
      return { configured: false, lastSyncedAt: null, lastAttemptAt: null, error: null, message: null };
    }
    const { rows } = await requireDatabase().query(
      `SELECT last_synced_at, last_attempt_at, last_error_code
       FROM garmin_sync_state WHERE user_id = $1`,
      [userId]
    );
    const state = rows[0];
    const error = state?.last_error_code || null;
    return {
      configured: true,
      lastSyncedAt: state?.last_synced_at || null,
      lastAttemptAt: state?.last_attempt_at || null,
      error,
      message: error ? new GarminError(error).message : null
    };
  }

  return { configured, getStatus, sync };
}

// Never logs the key: GarminError messages are fixed strings, and only codes are logged.
function describeFailure(error) {
  if (error instanceof GarminError) {
    return error.httpStatus ? `${error.code} (HTTP ${error.httpStatus})` : error.code;
  }
  return error?.message || String(error);
}

function startGarminScheduler({ service, intervalMs = HOUR, logger = console } = {}) {
  if (!service?.configured) return null;
  const run = async () => {
    try {
      const result = await service.sync();
      logger.info("Garmin sync completed.", result);
    } catch (error) {
      logger.error("Garmin sync failed:", describeFailure(error));
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

module.exports = {
  createGarminService,
  describeFailure,
  startGarminScheduler
};
