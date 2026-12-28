// Courses: name normalization, matching, merge, archive/trash, delete forever,
// sync ingestion (with the Claude review) and the term-based auto-archive.
// Every query is scoped to one user_id.
const { localDate } = require("./time");
const { FeatureOffError, useClaude } = require("./claude-usage");

const COURSE_LOCK_ID = 751904213;
const STATUS_RANK = { active: 0, archived: 1, trashed: 2 };
const SEASONS = { winter: 0, spring: 1, summer: 2, fall: 3 };
const SEASON_LABELS = { winter: "Winter", spring: "Spring", summer: "Summer", fall: "Fall" };
const SEASON_ENDS = { winter: "04-30", spring: "08-31", summer: "08-31", fall: "12-31" };
const NOT_SUBJECTS = new Set(["FALL", "AUTUMN", "WINTER", "SPRING", "SUMMER", "TERM", "WEEK", "ROOM", "YEAR"]);
const MAX_NAME_LENGTH = 120;

// ---------- Pure name helpers ----------

function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function normalizeCourseName(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseTerm(text) {
  const match = cleanText(text).match(/\b(fall|autumn|winter|spring|summer)\s*[-/]?\s*(20\d{2})\b/i);
  if (!match) return null;
  const season = match[1].toLowerCase() === "autumn" ? "fall" : match[1].toLowerCase();
  const year = Number(match[2]);
  return { season, year, key: `${year}-${season}`, label: `${SEASON_LABELS[season]} ${year}` };
}

function termForDate(dateString) {
  const year = Number(dateString.slice(0, 4));
  const month = Number(dateString.slice(5, 7));
  const season = month <= 4 ? "winter" : month <= 8 ? "summer" : "fall";
  return { season, year, key: `${year}-${season}`, label: `${SEASON_LABELS[season]} ${year}` };
}

function termEndDate(term) {
  return `${term.year}-${SEASON_ENDS[term.season]}`;
}

function compareTerms(left, right) {
  return left.year - right.year || SEASONS[left.season] - SEASONS[right.season];
}

// "Fall 2026 - ECSE-200-001/002", "ECSE 200", "Zoom Online Meeting (Winter 2026 -
// PHYS-142-001 - Electromagnetism & Optics)" and "LEA 132 (Fall 2025 - FACC-100-001
// - Intro…)" all yield a code; a code right after a term or with a section number
// wins over a room code such as LEA 132.
function parseCourseName(value) {
  const text = cleanText(value);
  const term = parseTerm(text);
  const pattern = /(?<![A-Za-z0-9])([A-Za-z]{2,6})[\s-]?(\d{3,4})(?![0-9])((?:-\d{3}[A-Z]?(?:\/\d{3}[A-Z]?)*)?)/g;
  let best = null;
  for (const match of text.matchAll(pattern)) {
    const subject = match[1].toUpperCase();
    if (NOT_SUBJECTS.has(subject)) continue;
    const before = text.slice(0, match.index);
    let score = 0;
    if (/\b(?:fall|autumn|winter|spring|summer)\s*\d{4}\s*[-–—:]\s*$/i.test(before)) score += 4;
    if (match[3]) score += 2;
    if (match[1] === match[1].toUpperCase()) score += 1;
    if (!best || score > best.score) {
      best = { score, subject, number: match[2], end: match.index + match[0].length };
    }
  }
  if (!best) return { code: null, displayCode: null, title: null, term, strongCode: false };

  const rest = text.slice(best.end);
  const titleMatch = rest.match(/^\s*[-–—:]\s*([^()]+?)\s*(?:\)|$)/);
  let title = titleMatch ? cleanText(titleMatch[1]) : null;
  if (title && (!/[a-z]/i.test(title) || parseTerm(title) || /mycourses/i.test(title))) title = null;
  return {
    code: `${best.subject}${best.number}`,
    displayCode: `${best.subject} ${best.number}`,
    title,
    term,
    // Right after a term ("Fall 2025 - ECON-208") or with a section number:
    // certainly a real course, never trashed on Claude's word alone.
    strongCode: best.score >= 2
  };
}

function hasStrongCode(course) {
  return courseNames(course).some((name) => parseCourseName(name).strongCode);
}

function courseNames(course) {
  return [course.canonical_name, course.nickname, ...(course.aliases || [])].filter(Boolean);
}

function codesOf(course) {
  return new Set(courseNames(course).map((name) => parseCourseName(name).code).filter(Boolean));
}

// The tidy name for a course: "ECSE 222 – Digital Logic", from the fullest
// title any of its names carries. Null when no name has a course code.
function cleanNameFor(names) {
  const parsed = names.map(parseCourseName).filter((item) => item.code);
  if (!parsed.length) return null;
  const code = parsed[0].code;
  const sameCode = parsed.filter((item) => item.code === code);
  const title = sameCode.map((item) => item.title).filter(Boolean)
    .sort((left, right) => right.length - left.length)[0];
  const name = title ? `${sameCode[0].displayCode} – ${title}` : sameCode[0].displayCode;
  return name.slice(0, MAX_NAME_LENGTH);
}

// Exact name (any spelling of canonical, nickname or alias), then course code.
function matchCourses(name, courses) {
  const normalized = normalizeCourseName(name);
  if (!normalized) return [];
  const exact = courses.filter((course) =>
    courseNames(course).some((candidate) => normalizeCourseName(candidate) === normalized)
  );
  if (exact.length) return exact;
  const { code } = parseCourseName(name);
  if (!code) return [];
  return courses.filter((course) => codesOf(course).has(code));
}

function preferredCourse(courses) {
  return [...courses].sort((left, right) =>
    STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
    Number(left.id) - Number(right.id)
  )[0] || null;
}

function tombstoneKeys(name) {
  const { code } = parseCourseName(name);
  return [`name:${normalizeCourseName(name)}`, ...(code ? [`code:${code}`] : [])];
}

function sortCourses(courses) {
  const sortKey = (course) => {
    const parsed = parseCourseName(course.canonical_name);
    return parsed.code ? `0${parsed.displayCode}` : `1${course.canonical_name.toLowerCase()}`;
  };
  return [...courses].sort((left, right) =>
    STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
    sortKey(left).localeCompare(sortKey(right), "en", { numeric: true }) ||
    Number(left.id) - Number(right.id)
  );
}

// The term a course belongs to: the latest term named in any of its names,
// otherwise the term of its last deadline. Null when neither is known.
function courseTerm(course, extraNames, timeZone) {
  const named = [...courseNames(course), ...extraNames].map(parseTerm).filter(Boolean)
    .sort(compareTerms);
  if (named.length) return named[named.length - 1];
  if (course.last_due_at) return termForDate(localDate(timeZone, new Date(course.last_due_at)));
  return null;
}

function archiveReason(course, extraNames, today, timeZone) {
  if (course.status !== "active" || course.auto_archive === false) return null;
  if (course.last_due_at && localDate(timeZone, new Date(course.last_due_at)) >= today) return null;
  const term = courseTerm(course, extraNames, timeZone);
  if (!term || termEndDate(term) >= today) return null;
  return `Term ended (${term.label})`;
}

// ---------- Database helpers (take a client inside a transaction) ----------

async function loadCourses(client, userId) {
  const { rows } = await client.query(
    `SELECT c.id, c.canonical_name, c.nickname, c.status, c.status_reason,
            c.status_changed_at, c.name_edited, c.needs_review, c.auto_archive,
            COALESCE((
              SELECT ARRAY_AGG(a.alias ORDER BY a.alias)
              FROM course_aliases a
              WHERE a.user_id = c.user_id AND a.course_id = c.id
            ), ARRAY[]::text[]) AS aliases,
            (SELECT COUNT(*)::int FROM deadlines d
             WHERE d.user_id = c.user_id AND d.course_id = c.id) AS deadline_count,
            (SELECT MAX(d.due_at) FROM deadlines d
             WHERE d.user_id = c.user_id AND d.course_id = c.id) AS last_due_at
     FROM courses c
     WHERE c.user_id = $1
     ORDER BY c.id`,
    [userId]
  );
  return rows.map((row) => ({ ...row, active: row.status === "active" }));
}

async function lockCourses(client, userId) {
  await client.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [COURSE_LOCK_ID, Number(userId)]);
}

async function withTransaction(database, callback) {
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

// Adds names as aliases unless the course already answers to that spelling.
async function addAliases(client, userId, course, names) {
  const known = new Set(courseNames(course).map(normalizeCourseName));
  const fresh = [];
  for (const name of names.map(cleanText).filter(Boolean)) {
    const normalized = normalizeCourseName(name);
    if (!normalized || known.has(normalized) || name.length > MAX_NAME_LENGTH) continue;
    known.add(normalized);
    fresh.push(name);
  }
  if (!fresh.length) return 0;
  const { rowCount } = await client.query(
    `INSERT INTO course_aliases (user_id, course_id, alias, normalized_alias)
     SELECT $1, $2, alias, LOWER(alias) FROM UNNEST($3::text[]) AS fresh(alias)
     ON CONFLICT (user_id, normalized_alias) DO NOTHING`,
    [userId, course.id, fresh]
  );
  course.aliases = [...(course.aliases || []), ...fresh];
  return rowCount;
}

async function selectCourse(client, userId, id) {
  const { rows } = await client.query(
    `SELECT id, canonical_name, nickname, status FROM courses
     WHERE user_id = $1 AND id = $2 FOR UPDATE`,
    [userId, id]
  );
  return rows[0] || null;
}

function courseError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

// Moves deadlines (their sources follow) and aliases to the target; the
// duplicate's name and nickname become aliases there, then it is removed.
async function mergeCourse(client, userId, fromId, toId) {
  if (String(fromId) === String(toId)) throw courseError("Choose a different course to merge into.");
  const from = await selectCourse(client, userId, fromId);
  const to = await selectCourse(client, userId, toId);
  if (!from || !to) throw courseError("Course not found.", 404);
  if (to.status === "trashed") throw courseError("Restore that course before merging into it.");

  const { rowCount: deadlinesMoved } = await client.query(
    `UPDATE deadlines SET course_id = $3, updated_at = NOW()
     WHERE user_id = $1 AND course_id = $2`,
    [userId, from.id, to.id]
  );
  await client.query(
    "UPDATE course_aliases SET course_id = $3 WHERE user_id = $1 AND course_id = $2",
    [userId, from.id, to.id]
  );
  await client.query("DELETE FROM courses WHERE user_id = $1 AND id = $2", [userId, from.id]);
  const names = [from.canonical_name, from.nickname].filter(Boolean)
    .filter((name) => name.toLowerCase() !== to.canonical_name.toLowerCase());
  if (names.length) {
    await client.query(
      `INSERT INTO course_aliases (user_id, course_id, alias, normalized_alias)
       SELECT $1, $2, alias, LOWER(alias) FROM UNNEST($3::text[]) AS moved(alias)
       ON CONFLICT (user_id, normalized_alias) DO NOTHING`,
      [userId, to.id, names]
    );
  }
  await client.query(
    "DELETE FROM course_aliases WHERE user_id = $1 AND course_id = $2 AND normalized_alias = LOWER($3)",
    [userId, to.id, to.canonical_name]
  );
  return { deadlinesMoved, into: to };
}

async function setCourseStatus(client, userId, id, status, { reason = null, restoredByUser = false } = {}) {
  if (!Object.hasOwn(STATUS_RANK, status)) throw courseError("Choose a valid course status.");
  const { rows } = await client.query(
    `UPDATE courses
     SET status = $3, status_reason = $4, status_changed_at = NOW(), updated_at = NOW(),
         auto_archive = CASE WHEN $5::boolean THEN FALSE ELSE auto_archive END
     WHERE user_id = $1 AND id = $2
     RETURNING id, status`,
    [userId, id, status, reason ? String(reason).slice(0, 500) : null, restoredByUser]
  );
  if (!rows[0]) throw courseError("Course not found.", 404);
  return rows[0];
}

// Gives a course a new name, keeping the old one as an alias. Returns false
// when another course already uses that name.
async function renameCourse(client, userId, id, newName) {
  const course = await selectCourse(client, userId, id);
  if (!course) return false;
  if (course.canonical_name === newName) return false;
  const { rows: taken } = await client.query(
    "SELECT 1 FROM courses WHERE user_id = $1 AND id <> $2 AND LOWER(canonical_name) = LOWER($3)",
    [userId, id, newName]
  );
  if (taken.length) return false;
  await client.query(
    "UPDATE courses SET canonical_name = $3, updated_at = NOW() WHERE user_id = $1 AND id = $2",
    [userId, id, newName]
  );
  await client.query(
    "DELETE FROM course_aliases WHERE user_id = $1 AND normalized_alias = LOWER($2) AND course_id = $3",
    [userId, newName, id]
  );
  await client.query(
    `INSERT INTO course_aliases (user_id, course_id, alias, normalized_alias)
     VALUES ($1, $2, $3, LOWER($3))
     ON CONFLICT (user_id, normalized_alias) DO NOTHING`,
    [userId, id, course.canonical_name]
  );
  return true;
}

// Only from Trash. "move" merges the course into another one; "delete" removes
// its deadlines too and leaves tombstones so feeds never bring it back.
async function deleteCourseForever(client, userId, id, { deadlines, targetId } = {}) {
  const courses = await loadCourses(client, userId);
  const course = courses.find((item) => String(item.id) === String(id));
  if (!course) throw courseError("Course not found.", 404);
  if (course.status !== "trashed") throw courseError("Move the course to Trash before deleting it forever.");
  if (course.deadline_count > 0 && !["move", "delete"].includes(deadlines)) {
    throw courseError("Choose whether to move or delete this course's deadlines.");
  }
  if (course.deadline_count > 0 && deadlines === "move") {
    if (!targetId) throw courseError("Choose the course to move the deadlines to.");
    const { deadlinesMoved, into } = await mergeCourse(client, userId, course.id, targetId);
    return { deadlinesMoved, deadlinesDeleted: 0, movedTo: into.canonical_name };
  }

  // Code keys are skipped when another course shares the code, so deleting a
  // trashed duplicate never blocks the real course.
  const otherCodes = new Set(courses.filter((item) => item.id !== course.id)
    .flatMap((item) => [...codesOf(item)]));
  const keys = new Set();
  for (const name of courseNames(course)) {
    for (const key of tombstoneKeys(name)) {
      if (key.startsWith("code:") && otherCodes.has(key.slice(5))) continue;
      keys.add(key);
    }
  }
  await client.query(
    `INSERT INTO course_tombstones (user_id, match_key, label)
     SELECT $1, key, $3 FROM UNNEST($2::text[]) AS keys(key)
     ON CONFLICT (user_id, match_key) DO NOTHING`,
    [userId, [...keys], course.canonical_name]
  );
  const { rowCount: deadlinesDeleted } = await client.query(
    "DELETE FROM deadlines WHERE user_id = $1 AND course_id = $2",
    [userId, course.id]
  );
  await client.query("DELETE FROM courses WHERE user_id = $1 AND id = $2", [userId, course.id]);
  return { deadlinesMoved: 0, deadlinesDeleted };
}

async function loadTombstones(client, userId) {
  const { rows } = await client.query(
    "SELECT match_key FROM course_tombstones WHERE user_id = $1",
    [userId]
  );
  return new Set(rows.map((row) => row.match_key));
}

function isTombstoned(name, tombstones) {
  return tombstoneKeys(name).some((key) => tombstones.has(key));
}

async function insertCourse(client, userId, { name, aliases = [], status = "active", reason = null, needsReview = false }) {
  const { rows } = await client.query(
    `INSERT INTO courses (user_id, canonical_name, status, status_reason, status_changed_at, needs_review)
     VALUES ($1, $2, $3, $4, CASE WHEN $3 = 'active' THEN NULL ELSE NOW() END, $5)
     ON CONFLICT DO NOTHING
     RETURNING id, canonical_name, nickname, status`,
    [userId, name, status, reason, needsReview]
  );
  let course = rows[0];
  if (!course) {
    const existing = await client.query(
      `SELECT id, canonical_name, nickname, status FROM courses
       WHERE user_id = $1 AND LOWER(canonical_name) = LOWER($2)`,
      [userId, name]
    );
    course = existing.rows[0];
  }
  course.aliases = [];
  await addAliases(client, userId, course, aliases);
  return course;
}

// A course the user confirmed by hand in a syllabus or email review. A match in
// Archive or Trash is restored, and a tombstone is lifted, because they chose it.
async function resolveConfirmedCourse(client, userId, name) {
  await lockCourses(client, userId);
  const courses = await loadCourses(client, userId);
  const matches = matchCourses(name, courses);
  const active = matches.filter((course) => course.status === "active");
  if (active.length > 1) {
    throw courseError(`More than one course matches “${name}”. Choose the course instead.`);
  }
  const match = active[0] || preferredCourse(matches);
  if (match) {
    if (match.status !== "active") {
      await setCourseStatus(client, userId, match.id, "active", { restoredByUser: true });
    }
    await addAliases(client, userId, match, [name]);
    return String(match.id);
  }
  await client.query(
    "DELETE FROM course_tombstones WHERE user_id = $1 AND match_key = ANY($2::text[])",
    [userId, tombstoneKeys(name)]
  );
  const clean = cleanNameFor([name]);
  const course = await insertCourse(client, userId, {
    name: clean || cleanText(name).slice(0, MAX_NAME_LENGTH),
    aliases: clean ? [name] : []
  });
  return String(course.id);
}

function reviewEntry(course) {
  return {
    key: `c${course.id}`,
    name: course.canonical_name,
    otherNames: [course.nickname, ...(course.aliases || [])].filter(Boolean),
    status: course.status,
    deadlineCount: course.deadline_count || 0
  };
}

// Course names found by a sync (Brightspace feed or Google Calendar). Returns a
// Map from each name (lower case) to a course ID, or null when the name belongs
// to a course that was deleted forever. Matching names become aliases;
// archived and trashed matches keep their status. New names are reviewed by
// Claude in one batch before they are added.
async function ingestCourseNames(database, userId, names, { reviewer = null, logger = console } = {}) {
  const unique = [...new Map(names.map(cleanText).filter(Boolean)
    .map((name) => [name.toLowerCase(), name])).values()];
  const stats = { added: 0, aliased: 0, merged: 0, trashed: 0, skipped: 0, reviewPending: 0 };

  // Look first without a transaction, so the Claude call never holds a lock.
  const snapshot = await loadCourses(database, userId);
  const tombstoneSnapshot = await loadTombstones(database, userId);
  const groups = new Map();
  for (const name of unique) {
    if (matchCourses(name, snapshot).length || isTombstoned(name, tombstoneSnapshot)) continue;
    const key = parseCourseName(name).code || `name:${normalizeCourseName(name)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(name);
  }
  const pendingReview = snapshot.filter((course) => course.needs_review);

  let decisions = null;
  const newEntries = [...groups.values()].map((group, index) => ({
    key: `n${index}`,
    name: cleanNameFor(group) || group[0],
    otherNames: group,
    status: "new",
    deadlineCount: 0
  }));
  if ((newEntries.length || pendingReview.length) && reviewer) {
    try {
      // Counts toward the monthly Claude cap; over the cap, the review waits like any failure.
      await useClaude(database, userId, "course_review");
      decisions = await reviewer({
        review: [...newEntries, ...pendingReview.map(reviewEntry)],
        context: snapshot.filter((course) => !course.needs_review).map(reviewEntry)
      });
    } catch (error) {
      // Brightspace and Google Calendar both off: no review, by design.
      if (!(error instanceof FeatureOffError)) {
        logger.error("Course review failed; new courses stay active until the next sync.", error.status || error.message);
      }
    }
  }

  return withTransaction(database, async (client) => {
    await lockCourses(client, userId);
    const courses = await loadCourses(client, userId);
    const tombstones = await loadTombstones(client, userId);
    const byKey = new Map(courses.map((course) => [`c${course.id}`, course]));
    const result = new Map();

    // Earlier courses that could not be reviewed.
    for (const course of pendingReview) {
      const decision = decisions?.get(`c${course.id}`);
      const live = byKey.get(`c${course.id}`);
      if (!decision || !live) continue;
      const target = decision.mergeIntoKey && byKey.get(decision.mergeIntoKey);
      if (decision.action === "merge" && target && target.status !== "trashed") {
        await mergeCourse(client, userId, live.id, target.id);
        byKey.delete(`c${course.id}`);
        stats.merged += 1;
        continue;
      }
      if (decision.action === "trash" && !hasStrongCode(live)) {
        await setCourseStatus(client, userId, live.id, "trashed", { reason: decision.reason });
        stats.trashed += 1;
      }
      await client.query("UPDATE courses SET needs_review = FALSE WHERE user_id = $1 AND id = $2", [userId, live.id]);
    }

    const current = [...byKey.values()];
    const created = new Map();
    // Names Claude merges into another new name go last, after their target exists.
    const isMerge = (name) => {
      const entry = newEntries.find((item) => item.otherNames.includes(name));
      return entry && decisions?.get(entry.key)?.action === "merge" ? 1 : 0;
    };
    for (const name of [...unique].sort((left, right) => isMerge(left) - isMerge(right))) {
      const matches = matchCourses(name, current);
      if (matches.length) {
        const course = preferredCourse(matches);
        stats.aliased += await addAliases(client, userId, course, [name]) ? 1 : 0;
        result.set(name.toLowerCase(), String(course.id));
        continue;
      }
      if (isTombstoned(name, tombstones)) {
        result.set(name.toLowerCase(), null);
        stats.skipped += 1;
        continue;
      }
      const groupKey = parseCourseName(name).code || `name:${normalizeCourseName(name)}`;
      if (created.has(groupKey)) {
        const course = created.get(groupKey);
        await addAliases(client, userId, course, [name]);
        result.set(name.toLowerCase(), String(course.id));
        continue;
      }
      const entry = newEntries.find((item) => item.otherNames.includes(name));
      let decision = entry && decisions?.get(entry.key);
      if (decision?.action === "trash" && entry.otherNames.some((other) => parseCourseName(other).strongCode)) {
        decision = { action: "keep", mergeIntoKey: null, reason: "" };
      }
      const target = decision?.action === "merge"
        ? byKey.get(decision.mergeIntoKey) ||
          created.get(newEntries.find((item) => item.key === decision.mergeIntoKey)?.groupKey)
        : null;
      if (target && target.status !== "trashed") {
        await addAliases(client, userId, target, entry.otherNames);
        result.set(name.toLowerCase(), String(target.id));
        created.set(groupKey, target);
        stats.merged += 1;
        continue;
      }
      const clean = cleanNameFor(entry?.otherNames || [name]);
      const course = await insertCourse(client, userId, {
        name: clean || name.slice(0, MAX_NAME_LENGTH),
        aliases: entry?.otherNames || [name],
        status: decision?.action === "trash" ? "trashed" : "active",
        reason: decision?.action === "trash" ? decision.reason : null,
        needsReview: !decisions
      });
      if (entry) entry.groupKey = groupKey;
      created.set(groupKey, course);
      current.push({ ...course, aliases: entry?.otherNames || [name] });
      result.set(name.toLowerCase(), String(course.id));
      stats.added += 1;
      if (decision?.action === "trash") stats.trashed += 1;
      if (!decisions) stats.reviewPending += 1;
    }
    return { courses: result, stats };
  });
}

// Moves active courses whose term has ended to Archive. Courses the user
// restored from Archive are left alone.
async function archiveEndedCourses(database, user, now = new Date()) {
  const today = localDate(user.time_zone, now);
  const courses = await loadCourses(database, user.id);
  const archived = [];
  for (const course of courses) {
    const reason = archiveReason(course, [], today, user.time_zone);
    if (!reason) continue;
    const { rowCount } = await database.query(
      `UPDATE courses SET status = 'archived', status_reason = $3,
              status_changed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND id = $2 AND status = 'active' AND auto_archive = TRUE`,
      [user.id, course.id, reason]
    );
    if (rowCount) archived.push(course.id);
  }
  return archived;
}

// ---------- "Clean up courses" ----------

// Courses with the same code are merged into the best one: active first, then
// renamed by the user, then the most deadlines, then the oldest.
function ruleMerges(courses) {
  const live = courses.filter((course) => course.status !== "trashed");
  const byCode = new Map();
  for (const course of live) {
    const code = parseCourseName(course.canonical_name).code || [...codesOf(course)][0];
    if (!code) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(course);
  }
  const merges = [];
  for (const group of byCode.values()) {
    if (group.length < 2) continue;
    const [keeper, ...rest] = [...group].sort((left, right) =>
      STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
      Number(right.name_edited) - Number(left.name_edited) ||
      right.deadline_count - left.deadline_count ||
      left.canonical_name.length - right.canonical_name.length ||
      Number(left.id) - Number(right.id)
    );
    const { displayCode } = parseCourseName(cleanNameFor(courseNames(keeper)) || keeper.canonical_name);
    for (const course of rest) {
      merges.push({ from: course, to: keeper, reason: `Same course code (${displayCode}).` });
    }
  }
  return merges;
}

// Builds the previewed actions: rule merges, Claude's merges and trash,
// term archives and clean names. Each action can be unticked on its own.
function buildCleanupActions({ courses, merges, decisions, today, timeZone }) {
  const byKey = new Map(courses.map((course) => [`c${course.id}`, course]));
  const actions = [];
  const mergedAway = new Set(merges.map((merge) => String(merge.from.id)));
  const extraNames = new Map();
  const addExtra = (target, source) => {
    const list = extraNames.get(String(target.id)) || [];
    list.push(...courseNames(source));
    extraNames.set(String(target.id), list);
  };

  for (const merge of merges) {
    actions.push({ type: "merge", courseId: String(merge.from.id), courseName: merge.from.canonical_name,
      targetId: String(merge.to.id), targetName: merge.to.canonical_name, reason: merge.reason, by: "rule" });
    addExtra(merge.to, merge.from);
  }
  const trashed = new Set();
  for (const [key, decision] of decisions || []) {
    const course = byKey.get(key);
    if (!course || mergedAway.has(String(course.id))) continue;
    if (decision.action === "merge") {
      const target = byKey.get(decision.mergeIntoKey);
      if (!target || mergedAway.has(String(target.id))) continue;
      actions.push({ type: "merge", courseId: String(course.id), courseName: course.canonical_name,
        targetId: String(target.id), targetName: target.canonical_name, reason: decision.reason, by: "claude" });
      mergedAway.add(String(course.id));
      addExtra(target, course);
    } else if (decision.action === "trash" && course.status !== "trashed" && !hasStrongCode(course) &&
        !(extraNames.get(String(course.id)) || []).some((name) => parseCourseName(name).strongCode)) {
      actions.push({ type: "trash", courseId: String(course.id), courseName: course.canonical_name,
        reason: decision.reason, by: "claude" });
      trashed.add(String(course.id));
    }
  }

  const survivors = courses.filter((course) =>
    !mergedAway.has(String(course.id)) && course.status !== "trashed" && !trashed.has(String(course.id))
  );
  for (const course of survivors) {
    const extra = extraNames.get(String(course.id)) || [];
    const reason = archiveReason(course, extra, today, timeZone);
    if (reason) {
      actions.push({ type: "archive", courseId: String(course.id), courseName: course.canonical_name, reason, by: "rule" });
    }
  }
  const takenNames = new Set(survivors.map((course) => course.canonical_name.toLowerCase()));
  for (const course of survivors) {
    if (course.name_edited) continue;
    const clean = cleanNameFor([course.canonical_name, ...(extraNames.get(String(course.id)) || []), ...courseNames(course)]);
    if (!clean || clean === course.canonical_name || takenNames.has(clean.toLowerCase())) continue;
    takenNames.add(clean.toLowerCase());
    actions.push({ type: "rename", courseId: String(course.id), courseName: course.canonical_name,
      newName: clean, reason: "Clean name; the old name is kept as an alias.", by: "rule" });
  }
  return actions.map((action, index) => ({ id: `a${index + 1}`, ...action }));
}

function summarizeActions(actions) {
  const summary = { merge: 0, trash: 0, archive: 0, rename: 0 };
  for (const action of actions) summary[action.type] += 1;
  return summary;
}

// Applies the chosen actions in a safe order: merges, trash, archive, rename.
// Anything that no longer applies (a course deleted meanwhile) is skipped.
async function applyCleanupActions(client, userId, actions) {
  const order = { merge: 0, trash: 1, archive: 2, rename: 3 };
  const done = { merge: 0, trash: 0, archive: 0, rename: 0, skipped: 0 };
  const gone = new Set();
  for (const action of [...actions].sort((left, right) => order[left.type] - order[right.type])) {
    if (gone.has(action.courseId) || (action.targetId && gone.has(action.targetId))) {
      done.skipped += 1;
      continue;
    }
    try {
      if (action.type === "merge") {
        await mergeCourse(client, userId, action.courseId, action.targetId);
        gone.add(action.courseId);
      } else if (action.type === "trash" || action.type === "archive") {
        await setCourseStatus(client, userId, action.courseId, action.type === "trash" ? "trashed" : "archived", { reason: action.reason });
      } else if (action.type === "rename") {
        if (!await renameCourse(client, userId, action.courseId, action.newName)) {
          done.skipped += 1;
          continue;
        }
      }
      done[action.type] += 1;
    } catch (error) {
      if (error.status !== 404 && error.status !== 400) throw error;
      done.skipped += 1;
    }
  }
  return done;
}

module.exports = {
  COURSE_LOCK_ID,
  addAliases,
  applyCleanupActions,
  archiveEndedCourses,
  archiveReason,
  buildCleanupActions,
  cleanNameFor,
  courseNames,
  deleteCourseForever,
  ingestCourseNames,
  loadCourses,
  lockCourses,
  matchCourses,
  mergeCourse,
  normalizeCourseName,
  parseCourseName,
  parseTerm,
  renameCourse,
  resolveConfirmedCourse,
  reviewEntry,
  ruleMerges,
  setCourseStatus,
  sortCourses,
  summarizeActions,
  termEndDate,
  termForDate,
  withTransaction
};
