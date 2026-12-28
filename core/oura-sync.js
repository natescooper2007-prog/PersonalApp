// Brings each person's Oura workouts into oura_workouts: on startup, hourly (one person at a
// time, like Garmin) and from Plan Workouts' "Sync now". Only for people who connected Oura
// and have the plan-workouts.oura feature on. Never sends anything to Claude.

const { forEachUser } = require("./connections");
const { filterUsersWith } = require("./feature-access");
const { OuraError, PROVIDER, createOuraClient, createOuraTokens, normalizeWorkout } = require("./oura");
const { addDays, localDate } = require("./time");

const HOUR = 60 * 60 * 1000;
const FIRST_SYNC_DAYS = 365;
// Later syncs re-read the last few days, so edits and deletions made in Oura come through.
const OVERLAP_DAYS = 3;
const MAX_PAGES = 50;
const FEATURE = "plan-workouts.oura";

function createOuraService({
  database,
  client = createOuraClient(),
  tokens = createOuraTokens({ database, client }),
  now = Date.now
} = {}) {
  const inFlight = new Map();

  function db() {
    if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
    return database;
  }

  async function state(userId) {
    const { rows } = await db().query(
      `SELECT last_synced_at, last_attempt_at, last_error_code, unmapped_activities
       FROM oura_sync_state WHERE user_id = $1`,
      [userId]
    );
    return rows[0] || null;
  }

  async function record(userId, { errorCode = null, unmapped = null } = {}) {
    await db().query(
      `INSERT INTO oura_sync_state (user_id, last_synced_at, last_attempt_at, last_error_code, unmapped_activities)
       VALUES ($1, CASE WHEN $2::text IS NULL THEN $3::timestamptz END, $3::timestamptz, $2::text, COALESCE($4::text[], ARRAY[]::text[]))
       ON CONFLICT (user_id) DO UPDATE SET
         last_synced_at = CASE WHEN $2::text IS NULL THEN $3::timestamptz ELSE oura_sync_state.last_synced_at END,
         last_attempt_at = $3::timestamptz,
         last_error_code = $2::text,
         unmapped_activities = COALESCE($4::text[], oura_sync_state.unmapped_activities),
         updated_at = NOW()`,
      [userId, errorCode, new Date(now()).toISOString(), unmapped]
    );
  }

  // Every page of one window. A 401 refreshes the token once and retries that page.
  async function fetchWindow(userId, startDate, endDate) {
    let accessToken = await tokens.accessToken(userId);
    let refreshed = false;
    const items = [];
    let nextToken = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let result;
      try {
        result = await client.workouts(accessToken, { startDate, endDate, nextToken });
      } catch (error) {
        if (!error.expired || refreshed) throw error;
        refreshed = true;
        accessToken = await tokens.accessToken(userId, { force: true });
        result = await client.workouts(accessToken, { startDate, endDate, nextToken });
      }
      items.push(...result.data);
      nextToken = result.nextToken;
      if (!nextToken) return { items, complete: true };
    }
    return { items, complete: false };
  }

  async function save(userId, rows, { startDate, today, complete }) {
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      let added = 0;
      for (const row of rows) {
        const { rows: result } = await client.query(
          `INSERT INTO oura_workouts
             (user_id, oura_id, activity, type_key, category, label, start_time, end_time,
              start_time_local, local_date, duration_seconds, distance_meters, calories, intensity, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (user_id, oura_id) DO UPDATE SET
             activity = EXCLUDED.activity, type_key = EXCLUDED.type_key, category = EXCLUDED.category,
             label = EXCLUDED.label, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
             start_time_local = EXCLUDED.start_time_local, local_date = EXCLUDED.local_date,
             duration_seconds = EXCLUDED.duration_seconds, distance_meters = EXCLUDED.distance_meters,
             calories = EXCLUDED.calories, intensity = EXCLUDED.intensity, source = EXCLUDED.source,
             updated_at = NOW()
           RETURNING (xmax = 0) AS inserted`,
          [
            userId, row.ouraId, row.activity, row.typeKey, row.category, row.label, row.startTime, row.endTime,
            row.startTimeLocal, row.localDate, row.durationSeconds, row.distanceMeters, row.calories,
            row.intensity, row.source
          ]
        );
        if (result[0]?.inserted) added += 1;
      }
      // A workout Oura no longer returns inside the window it just sent in full was deleted
      // in Oura. The window's first day is left alone in case Oura's start_date is exclusive.
      let removed = 0;
      if (complete) {
        const result = await client.query(
          `DELETE FROM oura_workouts
           WHERE user_id = $1 AND local_date > $2 AND local_date <= $3 AND NOT (oura_id = ANY($4::text[]))`,
          [userId, startDate, today, rows.map((row) => row.ouraId)]
        );
        removed = result.rowCount;
      }
      await client.query("COMMIT");
      return { added, updated: rows.length - added, removed };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function runSync(user) {
    const today = localDate(user.time_zone, new Date(now()));
    const previous = await state(user.id);
    const startDate = previous?.last_synced_at
      ? addDays(localDate(user.time_zone, new Date(previous.last_synced_at)), -OVERLAP_DAYS)
      : addDays(today, -FIRST_SYNC_DAYS);
    try {
      const { items, complete } = await fetchWindow(user.id, startDate, addDays(today, 1));
      const byId = new Map();
      let skipped = 0;
      const unmapped = new Set();
      for (const item of items) {
        const row = normalizeWorkout(item);
        if (!row) { skipped += 1; continue; }
        if (!row.matched) unmapped.add(row.activity);
        byId.set(row.ouraId, row);
      }
      const saved = await save(user.id, [...byId.values()], { startDate, today, complete });
      // Keep names from earlier syncs that still have workouts stored.
      const { rows: stillOther } = await db().query(
        `SELECT DISTINCT activity FROM oura_workouts
         WHERE user_id = $1 AND type_key = 'other' AND activity <> ALL($2::text[]) ORDER BY activity`,
        [user.id, ["other", "Other"]]
      );
      const names = [...new Set([...unmapped, ...stillOther.map((row) => row.activity)])].sort().slice(0, 20);
      await record(user.id, { unmapped: names });
      return { startDate, fetched: items.length, skipped, ...saved };
    } catch (error) {
      if (error instanceof OuraError && error.code !== "not_connected" && error.code !== "not_configured") {
        const code = ["reconnect", "membership", "rate_limited"].includes(error.code) ? error.code : "unavailable";
        await record(user.id, { errorCode: code }).catch(() => {});
      }
      throw error;
    }
  }

  async function findUser(userId) {
    const { rows } = await db().query(
      "SELECT id::text AS id, time_zone FROM users WHERE id = $1 AND disabled_at IS NULL",
      [userId]
    );
    if (!rows[0]) throw Object.assign(new Error("That account doesn't exist or is disabled."), { status: 404 });
    return rows[0];
  }

  async function sync({ userId }) {
    if (userId === undefined || userId === null) throw new Error("Oura sync needs a user.");
    if (!client.configured) throw new OuraError("not_configured");
    const user = await findUser(userId);
    const key = String(user.id);
    if (!inFlight.has(key)) inFlight.set(key, runSync(user).finally(() => inFlight.delete(key)));
    return inFlight.get(key);
  }

  async function usersWithOura() {
    const { rows } = await db().query(
      `SELECT u.id::text AS id, u.username, u.time_zone, u.role
       FROM oauth_connections c JOIN users u ON u.id = c.user_id
       WHERE c.provider = $1 AND u.disabled_at IS NULL ORDER BY u.id`,
      [PROVIDER]
    );
    return filterUsersWith(db(), rows, [FEATURE]);
  }

  async function syncAll({ pauseMs } = {}) {
    if (!client.configured) return [];
    return forEachUser(await usersWithOura(), (user) => sync({ userId: user.id }), { pauseMs });
  }

  async function getStatus(userId) {
    if (!client.configured) return { configured: false, connected: false };
    const [connected, current] = await Promise.all([tokens.connected(userId), state(userId)]);
    const error = connected ? current?.last_error_code || null : null;
    return {
      configured: true,
      connected,
      lastSyncedAt: current?.last_synced_at || null,
      lastAttemptAt: current?.last_attempt_at || null,
      error,
      reconnect: error === "reconnect",
      message: error ? new OuraError(error).message : null,
      unmapped: connected ? current?.unmapped_activities || [] : []
    };
  }

  // A fresh connection clears an old "Reconnect Oura".
  async function connect(userId, code, codeVerifier) {
    const fresh = await client.exchangeCode(code, codeVerifier);
    await tokens.save(userId, fresh);
    await db().query(
      "UPDATE oura_sync_state SET last_error_code = NULL, updated_at = NOW() WHERE user_id = $1",
      [userId]
    );
  }

  // Workouts already brought in stay; only the tokens go.
  async function disconnect(userId) {
    await tokens.remove(userId);
  }

  return { client, connect, disconnect, getStatus, sync, syncAll, usersWithOura };
}

function startOuraScheduler({ service, intervalMs = HOUR, logger = console, pauseMs } = {}) {
  if (!service?.syncAll || !service.client?.configured) return null;
  const run = async () => {
    try {
      for (const { user, result, error } of await service.syncAll({ pauseMs })) {
        // Only codes and counts are logged: never tokens or workout details.
        if (error) logger.error(`Oura sync failed for user ${user.id}:`, error.code || error.message);
        else logger.info(`Oura sync completed for user ${user.id}.`, { added: result.added, updated: result.updated, removed: result.removed });
      }
    } catch (error) {
      logger.error("Oura sync failed:", error.code || error.message);
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

module.exports = { FEATURE, createOuraService, startOuraScheduler };
