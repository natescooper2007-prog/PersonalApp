// School course and deadline APIs, including manual entry and syllabus review.
const crypto = require("node:crypto");
const express = require("express");
const {
  addDays,
  localDate,
  localDateTime,
  localDateTimeToInstant,
  startOfLocalDay
} = require("../../core/time");
const {
  extractPdfText,
  extractSyllabusDeadlines
} = require("../../core/syllabus");
const { createGoogleCalendarService } = require("../../core/google-calendar");
const {
  applyCleanupActions,
  archiveEndedCourses,
  buildCleanupActions,
  deleteCourseForever,
  loadCourses,
  lockCourses,
  matchCourses,
  mergeCourse,
  normalizeCourseName,
  parseCourseName,
  resolveConfirmedCourse,
  reviewEntry,
  ruleMerges,
  setCourseStatus,
  sortCourses,
  summarizeActions,
  withTransaction
} = require("../../core/courses");
const { useClaude } = require("../../core/claude-usage");
const { createCourseReviewer } = require("../../core/course-review");

const DEADLINE_TYPES = new Set(["midterm", "lab", "assignment", "other"]);
const DEADLINE_STATUSES = new Set(["pending", "approved", "done"]);
const GOOGLE_STATE_COOKIE = "hub_google_oauth_state";
const GOOGLE_STATE_TTL_SECONDS = 10 * 60;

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

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

function stateMatches(queryState, cookieState) {
  if (typeof queryState !== "string" || typeof cookieState !== "string") return false;
  const query = Buffer.from(queryState);
  const cookie = Buffer.from(cookieState);
  return query.length === cookie.length && crypto.timingSafeEqual(query, cookie);
}

function googleStateCookie(state, secureCookies, maxAge) {
  return [
    `${GOOGLE_STATE_COOKIE}=${encodeURIComponent(state)}`,
    "Path=/api/school/google",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secureCookies ? ["Secure"] : [])
  ].join("; ");
}

function calendarEventValue(event, timeZone) {
  if (!event || event.status === "cancelled") return null;
  const allDay = typeof event.start?.date === "string";
  const startAt = typeof event.start?.dateTime === "string"
    ? new Date(event.start.dateTime)
    : null;
  const endAt = typeof event.end?.dateTime === "string"
    ? new Date(event.end.dateTime)
    : null;
  const startDate = allDay
    ? event.start.date
    : startAt && Number.isFinite(startAt.getTime())
      ? localDate(timeZone, startAt)
      : null;
  if (!startDate) return null;
  return {
    id: typeof event.id === "string" ? event.id : `${startDate}:${event.summary || ""}`,
    summary: typeof event.summary === "string" && event.summary.trim()
      ? event.summary.trim()
      : "(No title)",
    location: typeof event.location === "string" && event.location.trim()
      ? event.location.trim()
      : null,
    allDay,
    startDate,
    endDate: allDay ? event.end?.date || startDate : null,
    startAt: startAt && Number.isFinite(startAt.getTime()) ? startAt.toISOString() : null,
    endAt: endAt && Number.isFinite(endAt.getTime()) ? endAt.toISOString() : null
  };
}

function eventOverlapsWindow(event, timeZone, start, end) {
  const eventStart = event.allDay
    ? startOfLocalDay(timeZone, event.startDate)
    : new Date(event.startAt);
  const eventEnd = event.allDay
    ? startOfLocalDay(timeZone, event.endDate)
    : new Date(event.endAt || event.startAt);
  return eventStart < end && eventEnd > start;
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

function courseValues(row, aliases = row.aliases || []) {
  const status = row.status || (row.active === false ? "archived" : "active");
  return {
    id: row.id,
    canonicalName: row.canonical_name,
    nickname: row.nickname,
    status,
    active: status === "active",
    statusReason: row.status_reason || null,
    deadlineCount: row.deadline_count ?? 0,
    code: parseCourseName(row.canonical_name).displayCode,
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

const loadCourseRows = loadCourses;
const findCourseMatches = matchCourses;
const COURSE_STATUSES = new Set(["active", "archived", "trashed"]);
const CLEANUP_PLAN_TTL_MS = 60 * 60 * 1000;

function draftCandidate(candidate, index, courseRows) {
  const matches = findCourseMatches(candidate.course, courseRows);
  const unresolvedDate = ["vague", "range", "tba", "recurring", "unknown"]
    .includes(candidate.dateStatus);
  const dueLocal = !unresolvedDate && candidate.dueDate
    ? `${candidate.dueDate}T${candidate.dueTime || "23:59"}`
    : "";
  return {
    id: `c${index}`,
    courseName: candidate.course,
    courseId: matches.length === 1 ? String(matches[0].id) : null,
    courseNeedsReview: matches.length !== 1,
    title: candidate.title,
    type: candidate.type,
    customType: candidate.customType,
    dateText: candidate.dateText,
    dueLocal,
    dateNeedsReview: unresolvedDate || !candidate.dueDate,
    yearNeedsReview: Boolean(candidate.dueDate && candidate.yearInferred),
    timeNeedsReview: Boolean(candidate.dueDate && (candidate.timeMissing || !candidate.dueTime)),
    recurrenceText: candidate.recurrenceText,
    recurring: candidate.dateStatus === "recurring",
    weight: candidate.weight,
    notes: candidate.notes,
    include: true
  };
}

function normalizedTitleTokens(value) {
  const ignored = new Set(["a", "an", "and", "for", "of", "the", "to", "due", "assignment"]);
  return new Set(value.normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => (token.length > 1 || /^\d+$/.test(token)) && !ignored.has(token)));
}

function titleSimilarity(left, right) {
  const first = normalizedTitleTokens(left);
  const second = normalizedTitleTokens(right);
  if (!first.size || !second.size) return 0;
  const shared = [...first].filter((token) => second.has(token)).length;
  return shared / (first.size + second.size - shared);
}

function emailDraftCandidate(candidate, courseRows, deadlines, timeZone) {
  const courseMatches = findCourseMatches(candidate.course, courseRows);
  const unresolvedDate = ["vague", "range", "tba", "unknown", "recurring"]
    .includes(candidate.dateStatus);
  const dueLocal = !unresolvedDate && candidate.dueDate
    ? `${candidate.dueDate}T${candidate.dueTime || "23:59"}`
    : "";
  const courseId = courseMatches.length === 1 ? String(courseMatches[0].id) : null;
  const possibleMatches = courseId
    ? deadlines
      .filter((deadline) =>
        String(deadline.course_id) === courseId &&
        titleSimilarity(candidate.title, deadline.title) >= 0.3 &&
        deadline.status !== "done"
      )
      .map((deadline) => ({
        id: String(deadline.id),
        title: deadline.title,
        source: deadline.source,
        dueLocal: localDateTime(timeZone, new Date(deadline.due_at)),
        similarity: titleSimilarity(candidate.title, deadline.title)
      }))
      .sort((left, right) => right.similarity - left.similarity)
      .slice(0, 5)
    : [];
  return {
    ...candidate,
    courseName: candidate.course,
    courseId,
    courseNeedsReview: courseMatches.length !== 1,
    dueLocal,
    dateNeedsReview: unresolvedDate || !candidate.dueDate,
    yearNeedsReview: Boolean(candidate.dueDate && candidate.yearInferred),
    timeNeedsReview: Boolean(candidate.dueDate && (candidate.timeMissing || !candidate.dueTime)),
    include: true,
    action: candidate.changeType === "changed" && possibleMatches.length ? "" : "create",
    possibleMatches
  };
}

function validateEmailReviewItem(original, submitted, timeZone) {
  if (!submitted || submitted.id !== original.id) {
    throw badRequest("The email review contains an invalid candidate.");
  }
  if (!["skip", "create", "update"].includes(submitted.action)) {
    throw badRequest("Choose whether to update a matching deadline, save separately, or skip.");
  }
  if (submitted.action === "skip") return { id: original.id, action: "skip" };

  const title = requiredText(submitted.title, "Deadline title", 200);
  if (!DEADLINE_TYPES.has(submitted.type)) throw badRequest("Choose a valid deadline type.");
  const customType = submitted.type === "other"
    ? requiredText(submitted.customType, "Other type", 80)
    : null;
  const courseName = requiredText(submitted.courseName, "Course name", 120);
  const courseId = submitted.courseId ? parseId(String(submitted.courseId), "Course") : null;
  const createCourse = submitted.createCourse === true;
  const dueLocal = requiredText(submitted.dueLocal, "Resolve the deadline date and time", 16);
  let dueAt;
  try {
    dueAt = localDateTimeToInstant(timeZone, dueLocal);
  } catch (error) {
    throw badRequest(error.message);
  }
  const [submittedDate, submittedTime] = dueLocal.split("T");
  if (
    original.yearInferred &&
    original.dueDate &&
    submittedDate === original.dueDate &&
    submitted.yearConfirmed !== true
  ) {
    throw badRequest(`Confirm or correct the inferred year for “${title}”.`);
  }
  if (
    original.timeMissing &&
    submittedTime === "23:59" &&
    submitted.timeConfirmed !== true
  ) {
    throw badRequest(`Confirm or change the default 11:59 PM time for “${title}”.`);
  }
  let weight = null;
  if (submitted.weight !== undefined && submitted.weight !== null && submitted.weight !== "") {
    weight = Number(submitted.weight);
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      throw badRequest("Weight must be a number from 0 to 100.");
    }
  }
  return {
    id: original.id,
    action: submitted.action,
    deadlineId: submitted.action === "update"
      ? parseId(String(submitted.deadlineId || ""), "Existing deadline")
      : null,
    courseId,
    courseName,
    createCourse,
    title,
    type: submitted.type,
    customType,
    dueAt,
    weight,
    notes: optionalText(submitted.notes, "Notes", 4000)
  };
}

function validateSyllabusItem(original, submitted, timeZone) {
  if (!submitted || submitted.id !== original.id || typeof submitted.include !== "boolean") {
    throw badRequest("The syllabus review contains an invalid candidate.");
  }
  if (!submitted.include) return null;

  const title = requiredText(submitted.title, "Deadline title", 200);
  if (!DEADLINE_TYPES.has(submitted.type)) throw badRequest("Choose a valid deadline type.");
  const customType = submitted.type === "other"
    ? requiredText(submitted.customType, "Other type", 80)
    : null;
  let weight = null;
  if (submitted.weight !== undefined && submitted.weight !== null && submitted.weight !== "") {
    weight = Number(submitted.weight);
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      throw badRequest("Weight must be a number from 0 to 100.");
    }
  }
  const notes = optionalText(submitted.notes, "Notes", 4000);
  let dueLocal = "";
  let dueAt = null;
  if (!original.recurring) {
    dueLocal = requiredText(submitted.dueLocal, "Resolve the deadline date and time", 16);
    try {
      dueAt = localDateTimeToInstant(timeZone, dueLocal);
    } catch (error) {
      throw badRequest(error.message);
    }

    const [submittedDate, submittedTime] = dueLocal.split("T");
    if (
      original.yearNeedsReview &&
      submittedDate === original.dueLocal.slice(0, 10) &&
      submitted.yearConfirmed !== true
    ) {
      throw badRequest(`Confirm or correct the inferred year for “${title}”.`);
    }
    if (
      original.timeNeedsReview &&
      submittedTime === "23:59" &&
      submitted.timeConfirmed !== true
    ) {
      throw badRequest(`Confirm or change the default 11:59 PM time for “${title}”.`);
    }
  }

  const occurrences = original.recurring
    ? (() => {
        if (!Array.isArray(submitted.occurrences) || submitted.occurrences.length === 0) {
          throw badRequest(`Add at least one date for recurring item “${title}”, or leave it unchecked.`);
        }
        if (submitted.occurrences.length > 100) {
          throw badRequest(`Recurring item “${title}” can have at most 100 dates.`);
        }
        const occurrenceIds = new Set();
        const occurrenceInstants = new Set();
        return submitted.occurrences.map((occurrence) => {
          if (!occurrence || typeof occurrence.id !== "string" ||
            !/^[A-Za-z0-9_-]{1,32}$/.test(occurrence.id) ||
            occurrenceIds.has(occurrence.id)) {
            throw badRequest(`The dates for “${title}” are invalid.`);
          }
          occurrenceIds.add(occurrence.id);
          const dueLocal = requiredText(occurrence.dueLocal, "Occurrence date and time", 16);
          let occurrenceAt;
          try {
            occurrenceAt = localDateTimeToInstant(timeZone, dueLocal);
          } catch (error) {
            throw badRequest(error.message);
          }
          if (occurrenceInstants.has(occurrenceAt.toISOString())) {
            throw badRequest(`Remove the repeated occurrence date for “${title}”.`);
          }
          occurrenceInstants.add(occurrenceAt.toISOString());
          return {
            id: occurrence.id,
            dueLocal,
            dueAt: occurrenceAt
          };
        });
      })()
    : [{ id: "one", dueLocal, dueAt }];

  return {
    id: original.id,
    courseName: requiredText(submitted.courseName, "Course name", 120),
    courseId: submitted.courseId ? parseId(String(submitted.courseId), "Course") : null,
    createCourse: submitted.createCourse === true,
    title,
    type: submitted.type,
    customType,
    weight,
    notes,
    occurrences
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

function createRouter({
  database,
  pdfTextExtractor = extractPdfText,
  syllabusExtractor = extractSyllabusDeadlines,
  logger = console,
  courseReviewer = createCourseReviewer(),
  googleCalendar = createGoogleCalendarService({ database, courseReviewer }),
  secureCookies = process.env.NODE_ENV === "production"
} = {}) {
  const router = express.Router();

  router.get("/google/connect", (req, res, next) => {
    try {
      const state = crypto.randomBytes(32).toString("base64url");
      const url = googleCalendar.authorizationUrl(state);
      res.setHeader("Set-Cookie", googleStateCookie(state, secureCookies, GOOGLE_STATE_TTL_SECONDS));
      return res.redirect(302, url);
    } catch (error) {
      if (error.status) return res.status(error.status).type("text").send(error.message);
      return next(error);
    }
  });

  router.get("/google/callback", async (req, res, next) => {
    const clearStateCookie = () => {
      res.setHeader("Set-Cookie", googleStateCookie("", secureCookies, 0));
    };
    const stateCookie = parseCookies(req.headers.cookie).get(GOOGLE_STATE_COOKIE);
    if (!stateMatches(req.query.state, stateCookie)) {
      clearStateCookie();
      return res.status(400).type("text").send("Google authorization state check failed. Restart the connection.");
    }
    if (req.query.error) {
      clearStateCookie();
      return res.redirect(303, "/school?calendar=denied");
    }
    if (typeof req.query.code !== "string" || !req.query.code) {
      clearStateCookie();
      return res.status(400).type("text").send("Google did not return an authorization code.");
    }

    try {
      await googleCalendar.connectUser(req.user.id, req.query.code);
      clearStateCookie();
      return res.redirect(303, "/school?calendar=connected");
    } catch (error) {
      clearStateCookie();
      logger.error("Google Calendar authorization failed.", error.status || error.code || "unknown");
      if (error.status === 503 || error.status === 400) {
        return res.redirect(303, "/school?calendar=configuration-error");
      }
      return res.redirect(303, "/school?calendar=error");
    }
  });

  router.get("/google/status", async (req, res, next) => {
    try {
      res.json(await googleCalendar.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.delete("/google", async (req, res, next) => {
    try {
      await googleCalendar.disconnect(req.user.id);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/calendar/classes", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      let calendarWarning;
      // The course list is School's own; Google classes are added only with Google Calendar on.
      const calendarOn = !req.features || (await req.features()).on.has("school.calendar");
      if (calendarOn && googleCalendar.isConfigured()) {
        try {
          await googleCalendar.discoverCourses(
            req.user.id,
            req.user.time_zone,
            req.today().date
          );
        } catch (error) {
          calendarWarning = "Google Calendar classes could not be refreshed. Existing courses are still available.";
          logger.error("Google Calendar class discovery failed.", error.status || error.code || "unknown");
        }
      }
      await archiveEndedCourses(db, req.user, req.now());
      const courseRows = sortCourses(await loadCourseRows(db, req.user.id));
      res.json({
        courses: courseRows.map((row) => courseValues(row)),
        ...(calendarWarning && { calendarWarning })
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/syllabus-uploads",
    express.raw({ type: "application/pdf", limit: "10mb" }),
    async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        if (!req.is("application/pdf") || !Buffer.isBuffer(req.body)) {
          throw badRequest("Upload a PDF file.");
        }
        const rawFilename = req.get("x-file-name") || "syllabus.pdf";
        let filename;
        try {
          filename = decodeURIComponent(rawFilename).split(/[\\/]/).pop();
        } catch {
          throw badRequest("The uploaded filename is invalid.");
        }
        filename = requiredText(filename, "Filename", 180);

        const courseRows = (await loadCourseRows(db, req.user.id)).filter((row) => row.active);
        const text = await pdfTextExtractor(req.body);
        await useClaude(db, req.user.id, "syllabus");
        const extracted = await syllabusExtractor({
          text,
          currentDate: req.today().date,
          timeZone: req.user.time_zone
        });
        const candidates = extracted.map((candidate, index) =>
          draftCandidate(candidate, index, courseRows)
        );
        const { rows } = await db.query(
          `INSERT INTO syllabus_uploads (user_id, filename, candidates)
           VALUES ($1, $2, $3::jsonb)
           RETURNING id, filename, status, candidates, created_at`,
          [req.user.id, filename, JSON.stringify(candidates)]
        );
        res.status(201).json({
          upload: {
            id: String(rows[0].id),
            filename: rows[0].filename,
            status: rows[0].status,
            candidates: rows[0].candidates,
            createdAt: rows[0].created_at
          },
          courses: courseRows.map((row) => courseValues(row, row.aliases || []))
        });
      } catch (error) {
        if (error.anthropicError) {
          logger.error("Claude API request failed.", {
            status: error.anthropicError.status,
            type: error.anthropicError.type,
            message: error.anthropicError.message
          });
        }
        if (error.status) return res.status(error.status).json({ error: error.message });
        next(error);
      }
    }
  );

  router.get("/syllabus-uploads", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const { rows } = await db.query(
        `SELECT id, filename, created_at
         FROM syllabus_uploads
         WHERE user_id = $1 AND status = 'review'
         ORDER BY created_at DESC LIMIT 10`,
        [req.user.id]
      );
      res.json({
        uploads: rows.map((row) => ({
          id: String(row.id),
          filename: row.filename,
          createdAt: row.created_at
        }))
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.get("/syllabus-uploads/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Syllabus upload");
      const { rows } = await db.query(
        `SELECT id, filename, status, candidates, created_at
         FROM syllabus_uploads WHERE id = $1 AND user_id = $2`,
        [id, req.user.id]
      );
      if (!rows[0]) throw notFound("Syllabus review not found.");
      const courses = await loadCourseRows(db, req.user.id);
      res.json({
        upload: {
          id: String(rows[0].id),
          filename: rows[0].filename,
          status: rows[0].status,
          candidates: rows[0].candidates,
          createdAt: rows[0].created_at
        },
        courses: courses.map((row) => courseValues(row, row.aliases || []))
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.delete("/syllabus-uploads/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Syllabus upload");
      const { rowCount } = await db.query(
        "DELETE FROM syllabus_uploads WHERE id = $1 AND user_id = $2 AND status = 'review'",
        [id, req.user.id]
      );
      if (rowCount === 0) throw notFound("Syllabus review not found.");
      res.status(204).end();
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.post("/syllabus-uploads/:id/save", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Syllabus upload");
      const duplicateActions = req.body?.duplicateActions || {};
      if (
        !duplicateActions ||
        typeof duplicateActions !== "object" ||
        Array.isArray(duplicateActions)
      ) {
        throw badRequest("Duplicate decisions must be an object.");
      }

      const result = await transaction(db, async (client) => {
        const { rows: uploadRows } = await client.query(
          `SELECT id, status, candidates FROM syllabus_uploads
           WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [id, req.user.id]
        );
        const upload = uploadRows[0];
        if (!upload) throw notFound("Syllabus review not found.");
        if (upload.status === "saved") return { saved: true, alreadySaved: true };
        if (!Array.isArray(req.body?.items)) throw badRequest("Review the syllabus items before saving.");

        const originals = upload.candidates;
        const originalById = new Map(originals.map((candidate) => [candidate.id, candidate]));
        const submittedIds = new Set();
        const validated = req.body.items.map((item) => {
          const original = originalById.get(item?.id);
          if (!original || submittedIds.has(item.id)) {
            throw badRequest("The syllabus review contains an unknown or repeated candidate.");
          }
          submittedIds.add(item.id);
          return validateSyllabusItem(original, item, req.user.time_zone);
        }).filter(Boolean);
        if (submittedIds.size !== originals.length) {
          throw badRequest("Include every syllabus candidate in the review.");
        }

        const courseRows = await loadCourseRows(client, req.user.id);
        const courseById = new Map(courseRows.map((row) => [String(row.id), row]));
        for (const item of validated) {
          if (item.courseId && !courseById.has(item.courseId)) {
            throw badRequest("Choose one of your courses.");
          }
          if (!item.courseId) {
            if (!item.createCourse) throw badRequest(`Choose or confirm a course for “${item.title}”.`);
            const matches = findCourseMatches(item.courseName, courseRows);
            const active = matches.filter((match) => match.active);
            if (active.length > 1) {
              throw badRequest(`Choose the matching course for “${item.title}”.`);
            }
            const match = active[0] || matches.find((row) => row.status === "archived") || matches[0];
            if (match) item.courseId = String(match.id);
          }
        }

        const rowsToSave = [];
        for (const item of validated) {
          for (const occurrence of item.occurrences) {
            rowsToSave.push({
              key: item.id + (item.occurrences.length > 1 || item.id !== occurrence.id &&
                item.occurrences[0].id !== "one" ? `:${occurrence.id}` : ""),
              courseId: item.courseId,
              courseName: item.courseName,
              createCourse: item.createCourse,
              title: item.title,
              type: item.type,
              customType: item.customType,
              dueAt: occurrence.dueAt,
              weight: item.weight,
              notes: item.notes
            });
          }
        }

        const warnings = [];
        for (const item of rowsToSave) {
          if (!item.courseId) continue;
          const { rows: matches } = await client.query(
            `SELECT d.id, d.title, d.due_at, c.canonical_name, c.nickname
             FROM deadlines d
             LEFT JOIN courses c ON c.id = d.course_id AND c.user_id = d.user_id
             WHERE d.user_id = $1 AND d.course_id = $2 AND d.source = 'feed'
               AND d.due_at BETWEEN $3::timestamptz - INTERVAL '7 days'
                                AND $3::timestamptz + INTERVAL '7 days'
             ORDER BY d.due_at`,
            [req.user.id, item.courseId, item.dueAt]
          );
          const best = matches
            .map((match) => ({
              match,
              similarity: titleSimilarity(item.title, match.title),
              distance: Math.abs(new Date(match.due_at).getTime() - item.dueAt.getTime())
            }))
            .filter(({ similarity }) => similarity >= 0.5)
            .sort((left, right) =>
              right.similarity - left.similarity || left.distance - right.distance
            )[0];
          if (!best) continue;

          const action = duplicateActions[item.key];
          if (!["merge", "separate", "skip"].includes(action)) {
            warnings.push({
              key: item.key,
              title: item.title,
              match: {
                id: String(best.match.id),
                title: best.match.title,
                courseLabel: best.match.nickname || best.match.canonical_name || "Course",
                dueLocal: localDateTime(req.user.time_zone, new Date(best.match.due_at))
              }
            });
          } else {
            item.duplicateAction = action;
            item.matchId = String(best.match.id);
          }
        }
        if (warnings.length) return { warnings };

        const createdCourses = new Map();
        let savedCount = 0;
        for (const item of rowsToSave) {
          const action = item.duplicateAction;
          if (action === "skip") continue;
          if (item.createCourse) {
            // Confirmed by the user: match (restoring from Archive or Trash) or create.
            const normalized = normalizeCourseName(item.courseName);
            if (!createdCourses.has(normalized)) {
              createdCourses.set(normalized, await resolveConfirmedCourse(client, req.user.id, item.courseName));
            }
            item.courseId = createdCourses.get(normalized);
          }
          const externalId = `syllabus:${id}:${item.key}`;
          let deadlineId = item.matchId;
          if (action !== "merge") {
            const { rows: inserted } = await client.query(
              `INSERT INTO deadlines
                 (user_id, course_id, title, type, custom_type, due_at, weight, source,
                  status, notes, external_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'syllabus', 'approved', $8, $9)
               RETURNING id`,
              [
                req.user.id, item.courseId, item.title, item.type, item.customType,
                item.dueAt, item.weight, item.notes, externalId
              ]
            );
            deadlineId = String(inserted[0].id);
          }
          await client.query(
            `INSERT INTO deadline_sources (user_id, deadline_id, source, external_id)
             VALUES ($1, $2, 'syllabus', $3)
             ON CONFLICT DO NOTHING`,
            [req.user.id, deadlineId, externalId]
          );
          savedCount += 1;
        }
        await client.query(
          `UPDATE syllabus_uploads SET status = 'saved', updated_at = NOW()
           WHERE id = $1 AND user_id = $2`,
          [id, req.user.id]
        );
        return { saved: true, count: savedCount };
      });

      if (result.warnings) return res.status(409).json({ warnings: result.warnings });
      res.json(result);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === "23505") {
        return res.status(409).json({ error: "A course with that name already exists. Choose it from the course list." });
      }
      next(error);
    }
  });

  function sendError(res, next, error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === "23505") return res.status(409).json({ error: "That course name or alias is already in use." });
    return next(error);
  }

  async function courseById(client, userId, id) {
    const row = (await loadCourseRows(client, userId)).find((course) => String(course.id) === String(id));
    if (!row) throw notFound("Course not found.");
    return row;
  }

  router.get("/courses", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const rows = sortCourses(await loadCourseRows(db, req.user.id))
        .filter((row) => req.query.all === "true" || row.status === "active");
      res.json({ courses: rows.map((row) => courseValues(row)) });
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
      const course = await withTransaction(db, async (client) => {
        await lockCourses(client, req.user.id);
        const existing = findCourseMatches(canonicalName, await loadCourseRows(client, req.user.id))[0];
        if (existing) {
          const where = existing.status === "active" ? "already in your courses"
            : existing.status === "archived" ? "in Archive" : "in Trash";
          throw Object.assign(new Error(
            `That course is ${where} as “${existing.canonical_name}”.${existing.status === "active" ? "" : " Restore it instead."}`
          ), { status: 409 });
        }
        const { rows } = await client.query(
          `INSERT INTO courses (user_id, canonical_name, nickname, name_edited)
           VALUES ($1, $2, $3, TRUE)
           RETURNING id`,
          [req.user.id, canonicalName, nickname]
        );
        await replaceAliases(client, req.user.id, rows[0].id, aliases);
        return courseById(client, req.user.id, rows[0].id);
      });
      res.status(201).json(courseValues(course));
    } catch (error) {
      sendError(res, next, error);
    }
  });

  router.patch("/courses/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Course");
      const body = req.body || {};
      const fields = [];
      const values = [];
      if (Object.hasOwn(body, "canonicalName")) {
        fields.push("canonical_name", "name_edited");
        values.push(requiredText(body.canonicalName, "Course name", 120), true);
      }
      if (Object.hasOwn(body, "nickname")) {
        fields.push("nickname");
        values.push(optionalText(body.nickname, "Nickname", 80));
      }
      let status;
      if (Object.hasOwn(body, "status")) {
        if (!COURSE_STATUSES.has(body.status)) throw badRequest("Choose a valid course status.");
        status = body.status;
      } else if (Object.hasOwn(body, "active")) {
        if (typeof body.active !== "boolean") throw badRequest("Active must be true or false.");
        status = body.active ? "active" : "archived";
      }
      const aliasesChanged = Object.hasOwn(body, "aliases") || Object.hasOwn(body, "nickname");
      if (fields.length === 0 && !aliasesChanged && !status) throw badRequest("No course changes supplied.");
      const course = await withTransaction(db, async (client) => {
        const current = await courseById(client, req.user.id, id);
        if (fields.length > 0) {
          const set = fields.map((field, index) => `${field} = $${index + 3}`).join(", ");
          await client.query(
            `UPDATE courses SET ${set}, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
            [id, req.user.id, ...values]
          );
        }
        if (status && status !== current.status) {
          await setCourseStatus(client, req.user.id, id, status, {
            restoredByUser: current.status === "archived" && status === "active"
          });
        }
        if (aliasesChanged) {
          const nickname = Object.hasOwn(body, "nickname")
            ? optionalText(body.nickname, "Nickname", 80)
            : current.nickname;
          const aliases = Object.hasOwn(body, "aliases")
            ? normalizeAliases({ nickname, aliases: body.aliases })
            : normalizeAliases({ nickname, aliases: current.aliases.filter((alias) =>
              alias.toLowerCase() !== (current.nickname || "").toLowerCase()) });
          await replaceAliases(client, req.user.id, id, aliases);
        }
        return courseById(client, req.user.id, id);
      });
      res.json(courseValues(course));
    } catch (error) {
      sendError(res, next, error);
    }
  });

  router.post("/courses/:id/merge", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Course");
      const targetId = parseId(String(req.body?.targetId ?? ""), "Target course");
      const result = await withTransaction(db, async (client) => {
        await lockCourses(client, req.user.id);
        const { deadlinesMoved, into } = await mergeCourse(client, req.user.id, id, targetId);
        return { deadlinesMoved, course: courseValues(await courseById(client, req.user.id, into.id)) };
      });
      res.json(result);
    } catch (error) {
      sendError(res, next, error);
    }
  });

  router.post("/courses/:id/delete-forever", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Course");
      const deadlines = req.body?.deadlines;
      if (deadlines !== undefined && !["move", "delete"].includes(deadlines)) {
        throw badRequest("Choose whether to move or delete the deadlines.");
      }
      const targetId = deadlines === "move"
        ? parseId(String(req.body?.targetId ?? ""), "Target course")
        : null;
      const result = await withTransaction(db, async (client) => {
        await lockCourses(client, req.user.id);
        return deleteCourseForever(client, req.user.id, id, { deadlines, targetId });
      });
      res.json(result);
    } catch (error) {
      sendError(res, next, error);
    }
  });

  // Preview: nothing changes until Apply. Claude sees only course names,
  // statuses and deadline counts.
  router.post("/courses/cleanup", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const courses = await loadCourseRows(db, req.user.id);
      const merges = ruleMerges(courses);
      const mergedAway = new Set(merges.map((merge) => String(merge.from.id)));
      const mergedNames = new Map();
      for (const merge of merges) {
        const names = mergedNames.get(String(merge.to.id)) || [];
        names.push(merge.from.canonical_name, ...merge.from.aliases);
        mergedNames.set(String(merge.to.id), names);
      }
      const reviewable = courses
        .filter((course) => course.status !== "trashed" && !mergedAway.has(String(course.id)))
        .map((course) => {
          const entry = reviewEntry(course);
          entry.otherNames.push(...(mergedNames.get(String(course.id)) || []));
          return entry;
        });

      let decisions = new Map();
      let reviewWarning = null;
      if (!courseReviewer) {
        reviewWarning = "Claude review is off (ANTHROPIC_API_KEY or ANTHROPIC_MODEL is unset), so only same-code duplicates, ended terms and clean names are listed.";
      } else if (reviewable.length) {
        try {
          decisions = await courseReviewer({ review: reviewable });
        } catch (error) {
          logger.error("Course cleanup review failed.", error.anthropicError?.status || error.message);
          reviewWarning = "Claude could not review the list right now, so only same-code duplicates, ended terms and clean names are listed.";
        }
      }
      const actions = buildCleanupActions({
        courses,
        merges,
        decisions,
        today: req.today().date,
        timeZone: req.user.time_zone
      });
      await db.query(
        "DELETE FROM course_cleanup_plans WHERE user_id = $1 AND applied_at IS NULL",
        [req.user.id]
      );
      const { rows } = await db.query(
        `INSERT INTO course_cleanup_plans (user_id, actions)
         VALUES ($1, $2::jsonb)
         RETURNING id`,
        [req.user.id, JSON.stringify(actions)]
      );
      res.json({
        planId: String(rows[0].id),
        summary: summarizeActions(actions),
        actions,
        reviewWarning
      });
    } catch (error) {
      sendError(res, next, error);
    }
  });

  router.post("/courses/cleanup/:planId/apply", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const planId = parseId(req.params.planId, "Cleanup");
      const ids = req.body?.actionIds;
      if (!Array.isArray(ids) || ids.length > 1000 || ids.some((value) => typeof value !== "string")) {
        throw badRequest("Choose the changes to apply.");
      }
      const chosen = new Set(ids);
      const result = await withTransaction(db, async (client) => {
        await lockCourses(client, req.user.id);
        const { rows } = await client.query(
          `SELECT actions, created_at, applied_at FROM course_cleanup_plans
           WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [planId, req.user.id]
        );
        const plan = rows[0];
        if (!plan) throw notFound("Cleanup preview not found. Run Clean up courses again.");
        if (plan.applied_at) throw Object.assign(new Error("This cleanup was already applied."), { status: 409 });
        if (req.now() - new Date(plan.created_at) > CLEANUP_PLAN_TTL_MS) {
          throw Object.assign(new Error("This preview expired. Run Clean up courses again."), { status: 410 });
        }
        const applied = await applyCleanupActions(
          client,
          req.user.id,
          plan.actions.filter((action) => chosen.has(action.id))
        );
        await client.query(
          "UPDATE course_cleanup_plans SET applied_at = NOW() WHERE id = $1 AND user_id = $2",
          [planId, req.user.id]
        );
        return applied;
      });
      res.json(result);
    } catch (error) {
      sendError(res, next, error);
    }
  });

  router.get("/deadlines", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const courseId = req.query.courseId ? parseId(req.query.courseId, "Course") : null;
      const history = req.query.history === "true";
      const now = req.now();
      const urgentEnd = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
      const deadlineOrder = history
        ? "d.due_at DESC, d.id DESC"
        : "d.due_at ASC, d.id ASC";
      const { rows } = await db.query(
        `SELECT d.id, d.course_id, c.canonical_name, c.nickname, d.title, d.type,
                d.custom_type, d.due_at, d.weight, d.source, d.status, d.notes, d.user_edited
         FROM deadlines d
         LEFT JOIN courses c ON c.id = d.course_id AND c.user_id = d.user_id
         WHERE d.user_id = $1
           AND d.status IN ('approved', 'done')
           AND (c.id IS NULL OR c.status = 'active' OR ($3::boolean AND c.status = 'archived'))
           AND ($2::bigint IS NULL OR d.course_id = $2)
           AND (($3::boolean AND d.due_at < $4) OR (NOT $3::boolean AND d.due_at >= $4))
         ORDER BY ${deadlineOrder}`,
        [req.user.id, courseId, history, now]
      );
      res.json({
        deadlines: rows.map((row) => ({
          ...deadlineValues(row, req.user.time_zone),
          urgent: row.status !== "done" && new Date(row.due_at) <= urgentEnd
        })),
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
           AND (c.id IS NULL OR c.status = 'active')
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
        "SELECT id FROM courses WHERE id = $1 AND user_id = $2 AND status = 'active'",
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
        "SELECT id, status = 'active' AS active FROM courses WHERE id = $1 AND user_id = $2",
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

  router.get("/pending", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const { rows } = await db.query(
        `SELECT id, gmail_message_id, sender, subject, received_at, text_truncated, candidates
         FROM email_messages
         WHERE user_id = $1 AND status = 'review'
         ORDER BY received_at DESC, id DESC
         LIMIT 50`,
        [req.user.id]
      );
      const courseRows = await loadCourseRows(db, req.user.id);
      const { rows: deadlines } = await db.query(
        `SELECT d.id, d.course_id, d.title, d.due_at, d.source, d.status
         FROM deadlines d
         WHERE d.user_id = $1 AND d.status != 'done'
         ORDER BY d.due_at DESC, d.id DESC
         LIMIT 1000`,
        [req.user.id]
      );
      res.json({
        messages: rows.map((row) => ({
          id: String(row.id),
          sender: row.sender,
          subject: row.subject,
          receivedAt: row.received_at,
          textTruncated: row.text_truncated,
          candidates: row.candidates.map((candidate) =>
            emailDraftCandidate(candidate, courseRows.filter((course) => course.active), deadlines, req.user.time_zone)
          )
        }))
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.post("/email-messages/:id/review", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = parseId(req.params.id, "Email review");
      const result = await transaction(db, async (client) => {
        const { rows: messageRows } = await client.query(
          `SELECT id, gmail_message_id, status, candidates
           FROM email_messages
           WHERE id = $1 AND user_id = $2
           FOR UPDATE`,
          [id, req.user.id]
        );
        const message = messageRows[0];
        if (!message) throw notFound("Email review not found.");
        if (message.status !== "review") throw badRequest("This email review is no longer pending.");
        if (!Array.isArray(req.body?.items)) {
          throw badRequest("Review the email deadlines before saving.");
        }

        const originals = new Map(message.candidates.map((candidate) => [candidate.id, candidate]));
        const submittedIds = new Set();
        const validated = req.body.items.map((item) => {
          const original = originals.get(item?.id);
          if (!original || submittedIds.has(item.id)) {
            throw badRequest("The email review contains an unknown or repeated candidate.");
          }
          submittedIds.add(item.id);
          return {
            original,
            item: validateEmailReviewItem(original, item, req.user.time_zone)
          };
        });
        if (submittedIds.size !== originals.size) {
          throw badRequest("Include every email candidate in the review.");
        }

        const courseRows = await loadCourseRows(client, req.user.id);
        const activeCourses = courseRows.filter((course) => course.active);
        let savedCount = 0;
        for (const { original, item } of validated) {
          if (item.action === "skip") continue;
          if (item.createCourse) {
            // Confirmed by the user: match (restoring from Archive or Trash) or create.
            item.courseId = await resolveConfirmedCourse(client, req.user.id, item.courseName);
            if (!activeCourses.some((course) => String(course.id) === item.courseId)) {
              activeCourses.push({ id: item.courseId, active: true });
            }
          } else if (!item.courseId || !activeCourses.some((course) => String(course.id) === item.courseId)) {
            throw badRequest("Choose one of your active courses or confirm a new course.");
          }

          const externalId = `${message.gmail_message_id}:${item.id}`;
          let deadlineId;
          if (item.action === "update") {
            const { rows: existingRows } = await client.query(
              `SELECT id, course_id, title, status
               FROM deadlines
               WHERE id = $1 AND user_id = $2
               FOR UPDATE`,
              [item.deadlineId, req.user.id]
            );
            const existing = existingRows[0];
            const isSuggestedMatch = existing &&
              String(existing.course_id) === item.courseId &&
              existing.status !== "done" &&
              titleSimilarity(original.title, existing.title) >= 0.3;
            if (!isSuggestedMatch) {
              throw badRequest("Choose a suggested matching deadline or save this as a separate item.");
            }
            const { rows: updatedRows } = await client.query(
              `UPDATE deadlines SET
                 title = $3, type = $4, custom_type = $5, due_at = $6,
                 weight = COALESCE($7, weight), notes = COALESCE($8, notes),
                 user_edited = TRUE, updated_at = NOW()
               WHERE id = $1 AND user_id = $2
               RETURNING id`,
              [
                item.deadlineId, req.user.id, item.title, item.type, item.customType,
                item.dueAt, item.weight, item.notes
              ]
            );
            deadlineId = updatedRows[0].id;
          } else {
            const { rows: createdRows } = await client.query(
              `INSERT INTO deadlines
                 (user_id, course_id, title, type, custom_type, due_at, weight, source,
                  status, notes, external_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'email', 'approved', $8, $9)
               RETURNING id`,
              [
                req.user.id, item.courseId, item.title, item.type, item.customType,
                item.dueAt, item.weight, item.notes, externalId
              ]
            );
            deadlineId = createdRows[0].id;
          }
          await client.query(
            `INSERT INTO deadline_sources (user_id, deadline_id, source, external_id)
             VALUES ($1, $2, 'email', $3)
             ON CONFLICT (user_id, source, external_id)
               WHERE external_id IS NOT NULL
             DO NOTHING`,
            [req.user.id, deadlineId, externalId]
          );
          savedCount += 1;
        }
        await client.query(
          `UPDATE email_messages SET status = 'reviewed', updated_at = NOW()
           WHERE id = $1 AND user_id = $2`,
          [id, req.user.id]
        );
        return { count: savedCount };
      });
      res.json({ saved: true, count: result.count });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  router.get("/schedule", async (req, res, next) => {
    try {
      const status = await googleCalendar.getStatus(req.user.id);
      const today = req.today().date;
      const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
      const weekStart = addDays(today, -((weekday + 6) % 7));
      const nextWeekStart = addDays(weekStart, 7);
      const todayStart = req.today().start;
      const todayEnd = req.today().end;
      const weekStartAt = startOfLocalDay(req.user.time_zone, weekStart);
      const nextWeekStartAt = startOfLocalDay(req.user.time_zone, nextWeekStart);
      if (!status.connected) {
        return res.json({
          ...status,
          today,
          weekStart,
          weekEnd: addDays(nextWeekStart, -1),
          todayEvents: [],
          weekEvents: []
        });
      }

      const rawEvents = await googleCalendar.listEvents(req.user.id, {
        timeMin: weekStartAt,
        timeMax: nextWeekStartAt,
        timeZone: req.user.time_zone
      });
      const events = rawEvents
        .map((event) => calendarEventValue(event, req.user.time_zone))
        .filter(Boolean);
      const todayEvents = events.filter((event) =>
        eventOverlapsWindow(event, req.user.time_zone, todayStart, todayEnd)
      );
      const todayIds = new Set(todayEvents.map((event) => event.id));
      const weekEvents = events.filter((event) =>
        !todayIds.has(event.id) &&
        eventOverlapsWindow(event, req.user.time_zone, weekStartAt, nextWeekStartAt)
      );
      return res.json({
        ...status,
        today,
        weekStart,
        weekEnd: addDays(nextWeekStart, -1),
        timeZone: req.user.time_zone,
        todayEvents,
        weekEvents
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
