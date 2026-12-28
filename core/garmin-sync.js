// Imports Garmin Connect activities into garmin_activities. Runs on startup and hourly
// (like the Brightspace sync), and on demand from the Workouts "Sync now" button.
//
// Each person saves their own Garmin key in Settings → Connections (user_connections,
// encrypted). Every sync is for one person, with their own key.

const { GarminError, createGarminClient, normalizeActivity, parentMap } = require("./garmin");
const { createConnections, forEachUser } = require("./connections");
const { addDays, localDate } = require("./time");

const HOUR = 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const INITIAL_IMPORT_DAYS = 365;
// Re-read the last stored day too, so nothing is missed at a day boundary. Upserts make the
// overlap harmless and pick up names edited in Garmin since the last sync.
const OVERLAP_DAYS = 1;

// client (tests): one client for every user instead of each person's saved key.
function createGarminService({
  database,
  connections = database ? createConnections({ database }) : null,
  client = null,
  clientFor = (apiKey) => createGarminClient({ apiKey }),
  now = Date.now
} = {}) {
  const inFlight = new Map();
  const clientIsFixed = Boolean(client);
  const savedClient = connections ? connections.perUser("garmin", (connection) => clientFor(connection.secret)) : async () => null;

  function requireDatabase() {
    if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
    return database;
  }

  // This person's Garmin client, or null when they haven't saved a key.
  async function clientOf(userId) {
    if (client) return client.configured ? client : null;
    return savedClient(userId);
  }

  async function findUser(userId) {
    const { rows } = await requireDatabase().query(
      "SELECT id, time_zone FROM users WHERE id = $1 AND disabled_at IS NULL",
      [userId]
    );
    if (!rows[0]) throw Object.assign(new Error("That account doesn't exist or is disabled."), { status: 404 });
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

  async function fetchSince(client, startDate) {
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

  async function runSync(client, owner) {
    const { rows } = await requireDatabase().query(
      "SELECT MAX(local_date)::text AS last_date FROM garmin_activities WHERE user_id = $1",
      [owner.id]
    );
    const lastDate = rows[0]?.last_date ? String(rows[0].last_date).slice(0, 10) : null;
    const startDate = lastDate
      ? addDays(lastDate, -OVERLAP_DAYS)
      : addDays(localDate(owner.time_zone, new Date(now())), -INITIAL_IMPORT_DAYS);

    try {
      const { rows: activities, fetched, skipped } = await fetchSince(client, startDate);
      const saved = await saveActivities(owner.id, activities);
      await recordOutcome(owner.id, null);
      if (connections && !clientIsFixed) await connections.record(owner.id, "garmin", null).catch(() => {});
      return { startDate, fetched, skipped, ...saved };
    } catch (error) {
      if (error instanceof GarminError && error.code !== "not_configured") {
        await recordOutcome(owner.id, error.code).catch(() => {});
        if (connections && !clientIsFixed) await connections.record(owner.id, "garmin", new Error(error.message)).catch(() => {});
      }
      throw error;
    }
  }
  // One person's sync with their own key (Sync now, or the hourly run).
  async function sync({ userId } = {}) {
    if (userId === undefined || userId === null) throw new Error("Garmin sync needs a user.");
    const userClient = await clientOf(userId);
    if (!userClient) throw new GarminError("not_configured");
    const owner = await findUser(userId);
    const key = String(owner.id);
    // The hourly run and a Sync now tap share one in-flight sync per person.
    if (!inFlight.has(key)) inFlight.set(key, runSync(userClient, owner).finally(() => inFlight.delete(key)));
    return inFlight.get(key);
  }

  // Everyone with a saved key, one after another; one failure doesn't stop the rest.
  async function syncAll({ pauseMs } = {}) {
    const users = clientIsFixed
      ? (await requireDatabase().query("SELECT id, time_zone FROM users WHERE disabled_at IS NULL ORDER BY id")).rows
      : await connections.usersWith("garmin");
    return forEachUser(users, (user) => sync({ userId: user.id }), { pauseMs });
  }

  async function getStatus(userId) {
    if (!(await clientOf(userId))) {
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

  return { getStatus, sync, syncAll };
}

// Never logs the key: GarminError messages are fixed strings, and only codes are logged.
function describeFailure(error) {
  if (error instanceof GarminError) {
    return error.httpStatus ? `${error.code} (HTTP ${error.httpStatus})` : error.code;
  }
  return error?.message || String(error);
}

function startGarminScheduler({ service, intervalMs = HOUR, logger = console, pauseMs } = {}) {
  if (!service?.syncAll) return null;
  const run = async () => {
    try {
      for (const { user, result, error } of await service.syncAll({ pauseMs })) {
        if (error) logger.error(`Garmin sync failed for user ${user.id}:`, describeFailure(error));
        else logger.info(`Garmin sync completed for user ${user.id}.`, result);
      }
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
