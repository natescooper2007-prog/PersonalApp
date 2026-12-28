const { fetchBrightspaceCalendar } = require("./brightspace");
const { archiveEndedCourses, ingestCourseNames } = require("./courses");
const { createCourseReviewer } = require("./course-review");
const { createConnections, forEachUser } = require("./connections");

const BRIGHTSPACE_LOCK_ID = 751904212;
const HOUR = 60 * 60 * 1000;

async function findProtectedDuplicate(client, user, deadline, courseId, excludeId) {
  const title = deadline.title.toLocaleLowerCase("en-US").replace(/\s+/g, " ").trim();
  const { rows } = await client.query(
    `SELECT d.id
     FROM deadlines d
     WHERE d.user_id = $1
       AND d.course_id IS NOT DISTINCT FROM $2
       AND LOWER(REGEXP_REPLACE(BTRIM(d.title), '[[:space:]]+', ' ', 'g')) = $3
       AND DATE(d.due_at AT TIME ZONE $4) = DATE($5::timestamptz AT TIME ZONE $4)
       AND (d.source <> 'feed' OR d.user_edited = TRUE)
       AND ($6::bigint IS NULL OR d.id <> $6)
     ORDER BY CASE
       WHEN d.source = 'manual' THEN 0
       WHEN d.source = 'syllabus' THEN 1
       ELSE 2
     END, d.id
     LIMIT 1`,
    [user.id, courseId, title, user.time_zone, deadline.dueAt, excludeId || null]
  );
  return rows[0] || null;
}

async function addFeedSource(client, userId, deadlineId, externalId) {
  await client.query(
    `INSERT INTO deadline_sources (user_id, deadline_id, source, external_id)
     VALUES ($1, $2, 'feed', $3)`,
    [userId, deadlineId, externalId]
  );
}

async function removeOrphanFeedDeadline(client, userId, deadlineId) {
  return client.query(
    `DELETE FROM deadlines d
     WHERE d.user_id = $1 AND d.id = $2
       AND d.source = 'feed' AND d.user_edited = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM deadline_sources s
         WHERE s.user_id = d.user_id AND s.deadline_id = d.id
       )`,
    [userId, deadlineId]
  );
}

// Syncs one person's feed (their own Brightspace calendar URL) into their deadlines.
async function syncBrightspaceFeed({
  database,
  userId,
  feedUrl,
  fetchImpl = globalThis.fetch,
  courseReviewer = createCourseReviewer(),
  logger = console,
  now = () => new Date()
} = {}) {
  if (!database || typeof database.connect !== "function") {
    throw new Error("A database connection is required for Brightspace sync.");
  }

  if (userId === undefined || userId === null) throw new Error("Brightspace sync needs the user whose feed it is.");
  if (!feedUrl) throw new Error("This account has no Brightspace feed saved.");
  const feed = await fetchBrightspaceCalendar(feedUrl, fetchImpl);
  const { rows: owners } = await database.query("SELECT id, time_zone FROM users WHERE id = $1 AND disabled_at IS NULL", [userId]);
  if (owners.length === 0) return { skipped: "the account is gone or disabled" };
  // Matching, aliases and the Claude review of new names happen before the
  // deadline transaction, so a slow review never holds the sync lock.
  const ingested = await ingestCourseNames(database, owners[0].id, feed.courses, {
    reviewer: courseReviewer,
    logger
  });

  const client = await database.connect();
  let stats;
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    const { rows: lockRows } = await client.query(
      "SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS locked",
      [BRIGHTSPACE_LOCK_ID, Number(owners[0].id)]
    );
    if (!lockRows[0]?.locked) {
      await client.query("COMMIT");
      inTransaction = false;
      return { skipped: "another sync is running" };
    }

    const user = owners[0];
    stats = {
      coursesAdded: ingested.stats.added,
      coursesMerged: ingested.stats.merged,
      coursesTrashed: ingested.stats.trashed,
      coursesArchived: 0,
      deadlinesAdded: 0,
      deadlinesUpdated: 0,
      deadlinesSkipped: 0,
      protectedDeadlinesLinked: 0,
      deadlinesRemoved: 0
    };

    const { rows: sourceRows } = await client.query(
      `SELECT s.external_id, s.deadline_id, d.source, d.user_edited
       FROM deadline_sources s
       JOIN deadlines d ON d.id = s.deadline_id AND d.user_id = s.user_id
       WHERE s.user_id = $1 AND s.source = 'feed'`,
      [user.id]
    );
    const sourcesById = new Map(sourceRows.map((row) => [row.external_id, row]));

    for (const deadline of feed.deadlines) {
      const courseKey = deadline.courseName?.trim().replace(/\s+/g, " ").toLowerCase();
      // null means the course was deleted forever: its deadlines stay out.
      if (courseKey && ingested.courses.get(courseKey) === null) {
        stats.deadlinesSkipped += 1;
        continue;
      }
      const courseId = courseKey ? ingested.courses.get(courseKey) || null : null;
      const existing = sourcesById.get(deadline.externalId);
      if (existing && (existing.source !== "feed" || existing.user_edited)) continue;

      const duplicate = await findProtectedDuplicate(
        client,
        user,
        deadline,
        courseId,
        existing?.deadline_id
      );
      if (duplicate) {
        if (existing) {
          await client.query(
            `UPDATE deadline_sources SET deadline_id = $1
             WHERE user_id = $2 AND source = 'feed' AND external_id = $3`,
            [duplicate.id, user.id, deadline.externalId]
          );
          await removeOrphanFeedDeadline(client, user.id, existing.deadline_id);
        } else {
          await addFeedSource(client, user.id, duplicate.id, deadline.externalId);
        }
        sourcesById.set(deadline.externalId, {
          external_id: deadline.externalId,
          deadline_id: duplicate.id,
          source: "manual",
          user_edited: true
        });
        stats.protectedDeadlinesLinked += 1;
        continue;
      }

      if (existing) {
        await client.query(
          `UPDATE deadlines
           SET course_id = COALESCE($3, course_id), title = $4, type = $5,
               custom_type = NULL, due_at = $6, notes = $7, external_id = $8,
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2
             AND source = 'feed' AND user_edited = FALSE`,
          [
            existing.deadline_id, user.id, courseId, deadline.title,
            deadline.type, deadline.dueAt, deadline.notes, deadline.externalId
          ]
        );
        stats.deadlinesUpdated += 1;
      } else {
        const { rows } = await client.query(
          `INSERT INTO deadlines
             (user_id, course_id, title, type, due_at, source, status, notes, external_id)
           VALUES ($1, $2, $3, $4, $5, 'feed', 'approved', $6, $7)
           RETURNING id`,
          [
            user.id, courseId, deadline.title, deadline.type,
            deadline.dueAt, deadline.notes, deadline.externalId
          ]
        );
        if (!rows[0]) throw new Error("Brightspace deadline insert returned no row.");
        await addFeedSource(client, user.id, rows[0].id, deadline.externalId);
        stats.deadlinesAdded += 1;
      }
    }

    const externalIds = feed.deadlines.map((deadline) => deadline.externalId);
    await client.query(
      `DELETE FROM deadline_sources
       WHERE user_id = $1 AND source = 'feed'
         AND NOT (external_id = ANY($2::text[]))`,
      [user.id, externalIds]
    );
    const { rowCount: removed } = await client.query(
      `DELETE FROM deadlines d
       WHERE d.user_id = $1 AND d.source = 'feed' AND d.user_edited = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM deadline_sources s
           WHERE s.user_id = d.user_id AND s.deadline_id = d.id
         )`,
      [user.id]
    );
    stats.deadlinesRemoved = removed;

    await client.query("COMMIT");
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
    }
    throw error;
  } finally {
    client.release();
  }
  if (!stats) return { skipped: "another sync is running" };
  stats.coursesArchived = (await archiveEndedCourses(database, owners[0], now())).length;
  return stats;
}

function safeErrorMessage(error, feedUrl) {
  const message = error instanceof Error ? error.message : String(error);
  return feedUrl ? message.split(feedUrl).join("[redacted Brightspace feed URL]") : message;
}

// One person's sync with their saved feed; the outcome is recorded on their connection.
async function syncUserFeed({ database, connections, userId, ...options }) {
  const connection = await connections.get(userId, "brightspace");
  if (!connection?.secret) throw Object.assign(new Error("Save your Brightspace calendar feed first."), { status: 409 });
  try {
    const result = await syncBrightspaceFeed({ database, userId, feedUrl: connection.secret, ...options });
    await connections.record(userId, "brightspace", null);
    return result;
  } catch (error) {
    const message = safeErrorMessage(error, connection.secret);
    await connections.record(userId, "brightspace", new Error(message)).catch(() => {});
    throw Object.assign(new Error(message), { status: error.status || 502 });
  }
}

// Hourly: everyone with a saved feed, one after another, each failure on its own.
function startBrightspaceScheduler({
  database,
  connections = createConnections({ database }),
  intervalMs = HOUR,
  logger = console,
  pauseMs
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const users = await connections.usersWith("brightspace");
      const results = await forEachUser(users, (user) => syncUserFeed({ database, connections, userId: user.id }), { pauseMs });
      for (const { user, result, error } of results) {
        if (error) logger.error(`Brightspace sync failed for user ${user.id}:`, error.message);
        else logger.info(`Brightspace sync completed for user ${user.id}.`, result);
      }
    } catch (error) {
      logger.error("Brightspace sync failed:", error.message);
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), run };
}

module.exports = {
  safeErrorMessage,
  startBrightspaceScheduler,
  syncBrightspaceFeed,
  syncUserFeed
};
