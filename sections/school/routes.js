// Manual course and deadline APIs. Future integrations add their source-specific routes here.
const express = require("express");
const {
  addDays,
  localDateTime,
  localDateTimeToInstant,
  startOfLocalDay
} = require("../../core/time");

const DEADLINE_TYPES = new Set(["midterm", "lab", "assignment", "other"]);
const DEADLINE_STATUSES = new Set(["pending", "approved", "done"]);

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function notFound(message) {
  return Object.assign(new Error(message), { status: 404 });
}

function requireDatabase(database) {
  if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
  return database;
}

function parseId(value, label = "ID") {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw badRequest(`${label} is invalid.`);
  }
  return value;
}

function requiredText(value, label, maxLength = 200) {
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${label} is required.`);
  const text = value.trim();
  if (text.length > maxLength) throw badRequest(`${label} must be ${maxLength} characters or fewer.`);
  return text;
}

function optionalText(value, label, maxLength = 200) {
  if (value == null || value === "") return null;
  return requiredText(value, label, maxLength);
}

function normalizeAliases({ nickname, aliases }) {
  if (aliases !== undefined && (!Array.isArray(aliases) || aliases.some((alias) => typeof alias !== "string"))) {
    throw badRequest("Aliases must be a list of text values.");
  }
  const candidates = [...(aliases || []), ...(nickname ? [nickname] : [])]
    .map((alias) => alias.trim())
    .filter(Boolean);
  if (candidates.some((alias) => alias.length > 120)) {
    throw badRequest("Course aliases must be 120 characters or fewer.");
  }
  return [...new Map(candidates.map((alias) => [alias.toLowerCase(), alias])).values()];
}

function courseValues(row, aliases = []) {
  return {
    id: row.id,
    canonicalName: row.canonical_name,
    nickname: row.nickname,
    active: row.active,
    aliases
  };
}

function deadlineValues(row, timeZone) {
  return {
    id: row.id,
    courseId: row.course_id,
    courseName: row.canonical_name,
    courseNickname: row.nickname,
    courseLabel: row.course_id == null
      ? "Unassigned"
      : (row.nickname || row.canonical_name),
    title: row.title,
    type: row.type,
    customType: row.custom_type,
    dueAt: new Date(row.due_at).toISOString(),
    dueLocal: localDateTime(timeZone, new Date(row.due_at)),
    weight: row.weight == null ? null : Number(row.weight),
    source: row.source,
    status: row.status,
    notes: row.notes,
    userEdited: row.user_edited
  };
}

function validateDeadlineInput(input, timeZone) {
  const courseId = parseId(String(input?.courseId ?? ""), "Course");
  const title = requiredText(input?.title, "Title", 200);
  const type = input?.type;
  if (!DEADLINE_TYPES.has(type)) throw badRequest("Choose a valid deadline type.");
  const customType = type === "other" ? requiredText(input?.customType, "Other type", 80) : null;
  let dueAt;
  try {
    dueAt = localDateTimeToInstant(timeZone, input?.dueLocal);
  } catch (error) {
    throw badRequest(error.message);
  }
  let weight = null;
  if (input?.weight !== undefined && input.weight !== null && input.weight !== "") {
    weight = Number(input.weight);
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      throw badRequest("Weight must be a number from 0 to 100.");
    }
  }
  const notes = optionalText(input?.notes, "Notes", 4000);
  return { courseId, title, type, customType, dueAt, weight, notes };
}

async function transaction(database, callback) {
  if (typeof database.connect !== "function") return callback(database);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function replaceAliases(client, userId, courseId, aliases) {
  await client.query(
    "DELETE FROM course_aliases WHERE user_id = $1 AND course_id = $2",
    [userId, courseId]
  );
  if (aliases.length > 0) {
    await client.query(
      `INSERT INTO course_aliases (user_id, course_id, alias, normalized_alias)
       SELECT $1, $2, aliases.alias, LOWER(aliases.alias)
       FROM UNNEST($3::text[]) AS aliases(alias)`,
      [userId, courseId, aliases]
    );
  }
}

function createRouter({ database } = {}) {
  const router = express.Router();

  router.get("/courses", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const { rows } = await db.query(
        `SELECT c.id, c.canonical_name, c.nickname, c.active,
                COALESCE(
                  ARRAY_AGG(a.alias ORDER BY a.alias) FILTER (WHERE a.alias IS NOT NULL),
                  ARRAY[]::text[]
                ) AS aliases
         FROM courses c
         LEFT JOIN course_aliases a
           ON a.course_id = c.id AND a.user_id = c.user_id
         WHERE c.user_id = $1 AND ($2::boolean OR c.active = TRUE)
         GROUP BY c.id
         ORDER BY LOWER(c.canonical_name), c.id`,
        [req.user.id, req.query.all === "true"]
      );
      res.json({ courses: rows.map((row) => courseValues(row, row.aliases || [])) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/courses", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const canonicalName = requiredText(req.body?.canonicalName, "Course name", 120);
      const nickname = optionalText(req.body?.nickname, "Nickname", 80);
      const aliases = normalizeAliases({ nickname, aliases: req.body?.aliases });
      const course = await transaction(db, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO courses (user_id, canonical_name, nickname)
           VALUES ($1, $2, $3)
           RETURNING id, canonical_name, nickname, active`,
          [req.user.id, canonicalName, nickname]
        );
        await replaceAliases(client, req.user.id, rows[0].id, aliases);
        return rows[0];
      });
      res.status(201).json(courseValues(course, aliases));
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "That course name or alias is already in use." });
      next(error);
    }
  });

  router.patch("/courses/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Course");
      const fields = [];
      const values = [];
      if (Object.hasOwn(req.body || {}, "canonicalName")) {
        fields.push("canonical_name");
        values.push(requiredText(req.body.canonicalName, "Course name", 120));
      }
      if (Object.hasOwn(req.body || {}, "nickname")) {
        fields.push("nickname");
        values.push(optionalText(req.body.nickname, "Nickname", 80));
      }
      if (Object.hasOwn(req.body || {}, "active")) {
        if (typeof req.body.active !== "boolean") throw badRequest("Active must be true or false.");
        fields.push("active");
        values.push(req.body.active);
      }
      const aliasesChanged = Object.hasOwn(req.body || {}, "aliases") ||
        Object.hasOwn(req.body || {}, "nickname");
      if (fields.length === 0 && !aliasesChanged) throw badRequest("No course changes supplied.");
      const course = await transaction(db, async (client) => {
        let row;
        if (fields.length > 0) {
          const set = fields.map((field, index) => `${field} = $${index + 3}`).join(", ");
          const result = await client.query(
            `UPDATE courses SET ${set}, updated_at = NOW()
             WHERE id = $1 AND user_id = $2
             RETURNING id, canonical_name, nickname, active`,
            [id, req.user.id, ...values]
          );
          row = result.rows[0];
        } else {
          const result = await client.query(
            "SELECT id, canonical_name, nickname, active FROM courses WHERE id = $1 AND user_id = $2",
            [id, req.user.id]
          );
          row = result.rows[0];
        }
        if (!row) throw notFound("Course not found.");
        if (aliasesChanged) {
          const nickname = Object.hasOwn(req.body || {}, "nickname")
            ? optionalText(req.body.nickname, "Nickname", 80)
            : row.nickname;
          const aliases = normalizeAliases({
            nickname,
            aliases: req.body?.aliases
          });
          await replaceAliases(client, req.user.id, id, aliases);
          row = { ...row, nickname };
          return courseValues(row, aliases);
        }
        const { rows: aliasRows } = await client.query(
          "SELECT alias FROM course_aliases WHERE user_id = $1 AND course_id = $2 ORDER BY alias",
          [req.user.id, id]
        );
        return courseValues(row, aliasRows.map((aliasRow) => aliasRow.alias));
      });
      res.json(course);
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "That course name or alias is already in use." });
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.get("/deadlines", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const courseId = req.query.courseId ? parseId(req.query.courseId, "Course") : null;
      const history = req.query.history === "true";
      const now = req.now();
      const { rows } = await db.query(
        `SELECT d.id, d.course_id, c.canonical_name, c.nickname, d.title, d.type,
                d.custom_type, d.due_at, d.weight, d.source, d.status, d.notes, d.user_edited
         FROM deadlines d
         LEFT JOIN courses c ON c.id = d.course_id AND c.user_id = d.user_id
         WHERE d.user_id = $1
           AND d.status IN ('approved', 'done')
           AND ($2::bigint IS NULL OR d.course_id = $2)
           AND (($3::boolean AND d.due_at < $4) OR (NOT $3::boolean AND d.due_at >= $4))
         ORDER BY d.due_at ASC, d.id ASC`,
        [req.user.id, courseId, history, now]
      );
      res.json({
        deadlines: rows.map((row) => deadlineValues(row, req.user.time_zone)),
        today: req.today().date
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.get("/home-upcoming", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const now = req.now();
      const windowEnd = startOfLocalDay(
        req.user.time_zone,
        addDays(req.today().date, 14)
      );
      const urgentEnd = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
      const { rows } = await db.query(
        `SELECT d.id, d.course_id, c.canonical_name, c.nickname, d.title, d.type,
                d.custom_type, d.due_at, d.weight, d.source, d.status, d.notes, d.user_edited
         FROM deadlines d
         LEFT JOIN courses c ON c.id = d.course_id AND c.user_id = d.user_id
         WHERE d.user_id = $1 AND d.status IN ('approved', 'done')
           AND d.due_at >= $2 AND d.due_at < $3
         ORDER BY d.due_at ASC, d.id ASC`,
        [req.user.id, now, windowEnd]
      );
      const deadlines = rows.map((row) => {
        const dueAt = new Date(row.due_at);
        return {
          ...deadlineValues(row, req.user.time_zone),
          urgent: row.status !== "done" && dueAt <= urgentEnd
        };
      }).sort((left, right) => {
        if (left.status === "done" && right.status !== "done") return 1;
        if (right.status === "done" && left.status !== "done") return -1;
        if (left.urgent !== right.urgent) return left.urgent ? -1 : 1;
        return new Date(left.dueAt) - new Date(right.dueAt);
      });
      res.json({ deadlines, today: req.today().date });
    } catch (error) {
      next(error);
    }
  });

  router.get("/deadlines/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Deadline");
      const { rows } = await db.query(
        `SELECT d.id, d.course_id, c.canonical_name, c.nickname, d.title, d.type,
                d.custom_type, d.due_at, d.weight, d.source, d.status, d.notes, d.user_edited
         FROM deadlines d
         LEFT JOIN courses c ON c.id = d.course_id AND c.user_id = d.user_id
         WHERE d.id = $1 AND d.user_id = $2`,
        [id, req.user.id]
      );
      if (!rows[0]) throw notFound("Deadline not found.");
      res.json({ deadline: deadlineValues(rows[0], req.user.time_zone) });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.post("/deadlines", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const deadline = validateDeadlineInput(req.body, req.user.time_zone);
      const course = await db.query(
        "SELECT id FROM courses WHERE id = $1 AND user_id = $2 AND active = TRUE",
        [deadline.courseId, req.user.id]
      );
      if (!course.rows[0]) throw badRequest("Choose one of your active courses.");
      const { rows } = await db.query(
        `INSERT INTO deadlines
           (user_id, course_id, title, type, custom_type, due_at, weight, source, status, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual', 'approved', $8)
         RETURNING id, course_id, title, type, custom_type, due_at, weight, source,
                   status, notes, user_edited`,
        [
          req.user.id, deadline.courseId, deadline.title, deadline.type, deadline.customType,
          deadline.dueAt, deadline.weight, deadline.notes
        ]
      );
      const courseRow = await db.query(
        "SELECT canonical_name, nickname FROM courses WHERE id = $1 AND user_id = $2",
        [deadline.courseId, req.user.id]
      );
      res.status(201).json({
        deadline: deadlineValues({ ...rows[0], ...courseRow.rows[0] }, req.user.time_zone)
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.patch("/deadlines/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Deadline");
      const { rows: existingRows } = await db.query(
        "SELECT id, course_id, title, type, custom_type, due_at, weight, source, status, notes FROM deadlines WHERE id = $1 AND user_id = $2",
        [id, req.user.id]
      );
      const existing = existingRows[0];
      if (!existing) throw notFound("Deadline not found.");
      const status = Object.hasOwn(req.body || {}, "status") ? req.body.status : existing.status;
      if (!DEADLINE_STATUSES.has(status)) throw badRequest("Choose a valid deadline status.");
      const currentCourse = existing.course_id == null ? "" : String(existing.course_id);
      const combined = {
        courseId: Object.hasOwn(req.body || {}, "courseId") ? req.body.courseId : currentCourse,
        title: Object.hasOwn(req.body || {}, "title") ? req.body.title : existing.title,
        type: Object.hasOwn(req.body || {}, "type") ? req.body.type : existing.type,
        customType: Object.hasOwn(req.body || {}, "customType")
          ? req.body.customType
          : existing.custom_type,
        dueLocal: Object.hasOwn(req.body || {}, "dueLocal")
          ? req.body.dueLocal
          : localDateTime(req.user.time_zone, new Date(existing.due_at)),
        weight: Object.hasOwn(req.body || {}, "weight") ? req.body.weight : existing.weight,
        notes: Object.hasOwn(req.body || {}, "notes") ? req.body.notes : existing.notes
      };
      const deadline = validateDeadlineInput(combined, req.user.time_zone);
      const course = await db.query(
        "SELECT id, active FROM courses WHERE id = $1 AND user_id = $2",
        [deadline.courseId, req.user.id]
      );
      const changingCourse = String(deadline.courseId) !== currentCourse;
      if (!course.rows[0] || (changingCourse && !course.rows[0].active)) {
        throw badRequest("Choose one of your active courses.");
      }
      const { rows } = await db.query(
        `UPDATE deadlines
         SET course_id = $3, title = $4, type = $5, custom_type = $6, due_at = $7,
             weight = $8, notes = $9, status = $10, user_edited = TRUE, updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, course_id, title, type, custom_type, due_at, weight, source,
                   status, notes, user_edited`,
        [
          id, req.user.id, deadline.courseId, deadline.title, deadline.type,
          deadline.customType, deadline.dueAt, deadline.weight, deadline.notes, status
        ]
      );
      const courseRow = await db.query(
        "SELECT canonical_name, nickname FROM courses WHERE id = $1 AND user_id = $2",
        [deadline.courseId, req.user.id]
      );
      res.json({
        deadline: deadlineValues({ ...rows[0], ...courseRow.rows[0] }, req.user.time_zone)
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.delete("/deadlines/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Deadline");
      const { rowCount } = await db.query(
        "DELETE FROM deadlines WHERE id = $1 AND user_id = $2 AND source = 'manual'",
        [id, req.user.id]
      );
      if (rowCount === 0) throw notFound("Manual deadline not found.");
      res.status(204).end();
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.get("/pending", (_req, res) => res.json({ deadlines: [] }));
  router.get("/schedule", (_req, res) => res.json({ events: [] }));

  return router;
}

module.exports = { createRouter };
