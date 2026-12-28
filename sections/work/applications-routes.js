// Work part 2: job applications, added to the Work router (/api/work/applications…).
// Changes are saved here, then mirrored to the sheet's Applications tab in the
// background (one mirror at a time per user). "No response" is applied when the
// list or Home is loaded, in the user's time zone.
const crypto = require("node:crypto");
const { withTransaction } = require("../../core/courses");
const { localDate, addDays } = require("../../core/time");
const {
  CONTACT_ROLE_KEYS, DATE_KIND_KEYS, NO_RESPONSE_CHOICES, STATUSES, STATUS_KEYS, WORK_MODES, daysSince, dueForNoResponse, statusLabel
} = require("../../core/work-applications");
const { isValidDate } = require("../../core/work-contacts");
const { PostingError, fetchPosting } = require("../../core/job-posting");
const { ExtractError, createJobExtractor } = require("../../core/job-extract");
const { ClaudeLimitError, useClaude } = require("../../core/claude-usage");
const { recordMirrorFailure } = require("../../core/work-applications-sheet");
const { pendingSyncs, queueApplicationsSync } = require("../../core/work-applications-sync");

const READ_AFTER_MS = 2 * 60 * 1000;

const MAX_APPLICATIONS = 2000;
const HOME_DAYS = 14;
const URGENT_DAYS = 2;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function idParam(value, label = "Application") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

function text(value, label, max, { multiline = false, required = false } = {}) {
  if (value === undefined && !required) return undefined;
  if (value === null || value === undefined) {
    if (required) throw httpError(400, `${label} is required.`);
    return null;
  }
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const cleaned = multiline ? value.replace(/\r\n/g, "\n").trim() : value.replace(/\s+/g, " ").trim();
  if (cleaned.length > max) throw httpError(400, `${label} can be up to ${max} characters.`);
  if (required && !cleaned) throw httpError(400, `${label} is required.`);
  return cleaned || null;
}

function date(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !isValidDate(value)) throw httpError(400, `${label} must be a date.`);
  return value;
}

function url(value) {
  const cleaned = text(value, "Posting link", 2000);
  if (!cleaned) return cleaned;
  const full = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(full);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname.includes(".")) throw new Error("bad");
  } catch {
    throw httpError(400, "Posting link must be a web address.");
  }
  return full;
}

function applicationFields(body, { create = false } = {}) {
  const fields = {
    company: text(body.company, "Company", 200, { required: create }),
    role: text(body.role, "Role", 200, { required: create }),
    posting_url: url(body.postingUrl),
    location: text(body.location, "Location", 200),
    salary: text(body.salary, "Salary", 200),
    description: text(body.description, "Job description", 50000, { multiline: true }),
    notes: text(body.notes, "Notes", 10000, { multiline: true }),
    applied_on: date(body.appliedOn, "Date applied")
  };
  if (!create && (body.company !== undefined && !fields.company)) throw httpError(400, "Company is required.");
  if (!create && (body.role !== undefined && !fields.role)) throw httpError(400, "Role is required.");
  if (body.workMode !== undefined) {
    if (body.workMode !== null && body.workMode !== "" && !WORK_MODES.includes(body.workMode)) throw httpError(400, "Work mode is invalid.");
    fields.work_mode = body.workMode || null;
  }
  if (body.status !== undefined) {
    if (!STATUS_KEYS.includes(body.status)) throw httpError(400, "Status is invalid.");
    fields.status = body.status;
  }
  for (const key of Object.keys(fields)) if (fields[key] === undefined) delete fields[key];
  return fields;
}

const APP_COLUMNS = `a.id::text AS id, a.company, a.role, a.posting_url, a.location, a.work_mode, a.status,
  to_char(a.applied_on, 'YYYY-MM-DD') AS applied_on, a.salary, a.notes, a.last_activity_at, a.status_changed_at, a.created_at, a.in_sheet`;

function registerApplicationRoutes(router, {
  database, route, extractor = createJobExtractor(), postingFetcher = fetchPosting
}) {
  // Two-way sync with the sheet's Applications tab, one at a time per user (shared with the timer).
  const running = new Set();
  function queueMirror(req) {
    if (!req.sheets.configured) return Promise.resolve(null);
    const job = queueApplicationsSync(
      { database, sheets: req.sheets, userId: String(req.user.id), timeZone: req.user.time_zone, today: req.today().date },
      recordMirrorFailure
    );
    running.add(job);
    job.finally(() => running.delete(job));
    return job;
  }
  const previousIdle = router.idle;
  router.idle = () => Promise.all([previousIdle?.(), ...running, ...pendingSyncs(database)]);

  async function settings(db, userId) {
    const { rows } = await db.query("SELECT no_response_days FROM work_settings WHERE user_id = $1", [userId]);
    return { noResponseDays: rows[0]?.no_response_days ?? 30 };
  }

  // Applied / Online assessment with no update for N days -> No response.
  async function applyNoResponse(db, req) {
    const { noResponseDays } = await settings(db, req.user.id);
    if (!noResponseDays) return 0;
    const today = req.today().date;
    const { rows } = await db.query(
      `SELECT a.id::text AS id, a.status, a.last_activity_at,
              EXISTS (SELECT 1 FROM work_application_dates d WHERE d.application_id = a.id AND NOT d.done AND d.due_on >= $3) AS open_ahead
       FROM work_applications a WHERE a.user_id = $1 AND a.status = ANY($2)`,
      [req.user.id, ["applied", "assessment"], today]
    );
    const due = dueForNoResponse(rows.map((row) => ({ ...row, openDateAhead: row.open_ahead })), { days: noResponseDays, today, timeZone: req.user.time_zone });
    if (!due.length) return 0;
    await withTransaction(db, async (client) => {
      for (const app of due) {
        const updated = await client.query(
          `UPDATE work_applications SET status = 'no_response', status_changed_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND user_id = $2 AND status = $3 RETURNING id`,
          [app.id, req.user.id, app.status]
        );
        if (updated.rows.length) {
          await client.query(
            `INSERT INTO work_application_activity (user_id, application_id, kind, from_status, to_status, note)
             VALUES ($1, $2, 'auto_no_response', $3, 'no_response', $4)`,
            [req.user.id, app.id, app.status, `No update for ${noResponseDays} days`]
          );
        }
      }
    });
    queueMirror(req);
    return due.length;
  }

  function nextDateText(row) {
    return row ? { kind: row.kind, date: row.due_on, time: row.due_time } : null;
  }

  async function listPayload(db, req) {
    const today = req.today().date;
    const context = { today, timeZone: req.user.time_zone };
    const [apps, next, people, prefs, sync] = await Promise.all([
      db.query(`SELECT ${APP_COLUMNS} FROM work_applications a WHERE a.user_id = $1 ORDER BY a.last_activity_at DESC, a.id DESC`, [req.user.id]),
      db.query(
        `SELECT DISTINCT ON (application_id) application_id::text AS id, kind, to_char(due_on, 'YYYY-MM-DD') AS due_on, to_char(due_time, 'HH24:MI') AS due_time
         FROM work_application_dates WHERE user_id = $1 AND NOT done AND due_on >= $2
         ORDER BY application_id, due_on, due_time NULLS FIRST, id`,
        [req.user.id, today]
      ),
      db.query(
        `SELECT ac.application_id::text AS id, c.id::text AS contact_id, c.name, ac.role FROM work_application_contacts ac
         JOIN work_contacts c ON c.id = ac.contact_id AND c.user_id = ac.user_id WHERE ac.user_id = $1 ORDER BY ac.created_at`,
        [req.user.id]
      ),
      settings(db, req.user.id),
      db.query("SELECT apps_last_sync_at, apps_last_error, apps_last_read_at, apps_notes FROM work_sheet_state WHERE user_id = $1", [req.user.id])
    ]);
    const nextBy = new Map(next.rows.map((row) => [row.id, row]));
    const peopleBy = new Map();
    for (const row of people.rows) {
      if (!peopleBy.has(row.id)) peopleBy.set(row.id, []);
      peopleBy.get(row.id).push({ id: row.contact_id, name: row.name, role: row.role });
    }
    const list = apps.rows.map((row) => ({
      ...applicationJson(row, context),
      nextDate: nextDateText(nextBy.get(row.id)),
      contacts: peopleBy.get(row.id) || []
    }));
    return {
      today,
      statuses: STATUSES.map((status) => ({ ...status, count: list.filter((app) => app.status === status.key).length })),
      applications: list,
      companies: [...new Set(list.map((app) => app.company))].sort((a, b) => a.localeCompare(b)),
      settings: prefs,
      mirror: {
        configured: req.sheets.configured,
        lastSyncAt: sync.rows[0]?.apps_last_sync_at || null,
        lastError: sync.rows[0]?.apps_last_error || null,
        notes: sync.rows[0]?.apps_notes || [],
        // Read the sheet again when the page opens if the last read is over 2 minutes old.
        stale: req.sheets.configured && (!sync.rows[0]?.apps_last_read_at || Date.now() - new Date(sync.rows[0].apps_last_read_at).getTime() > READ_AFTER_MS)
      },
      quickAdd: { claude: Boolean(extractor) }
    };
  }

  function applicationJson(row, context) {
    return {
      id: row.id,
      company: row.company,
      role: row.role,
      postingUrl: row.posting_url,
      location: row.location,
      workMode: row.work_mode,
      status: row.status,
      appliedOn: row.applied_on,
      salary: row.salary,
      notes: row.notes,
      lastActivityAt: row.last_activity_at,
      inSheet: row.in_sheet,
      daysSinceActivity: daysSince(row.last_activity_at, context),
      lastActivityDate: localDate(context.timeZone, new Date(row.last_activity_at))
    };
  }

  async function findApplication(db, req, rawId = req.params.id) {
    const id = idParam(rawId);
    const { rows } = await db.query(`SELECT ${APP_COLUMNS}, a.description FROM work_applications a WHERE a.id = $1 AND a.user_id = $2`, [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That application isn't here anymore.");
    return rows[0];
  }

  async function detailPayload(db, req, id) {
    const context = { today: req.today().date, timeZone: req.user.time_zone };
    const app = await findApplication(db, req, id);
    const [dates, activity, people, prefs] = await Promise.all([
      db.query(
        `SELECT id::text AS id, kind, to_char(due_on, 'YYYY-MM-DD') AS due_on, to_char(due_time, 'HH24:MI') AS due_time, note, done
         FROM work_application_dates WHERE user_id = $1 AND application_id = $2 ORDER BY due_on, due_time NULLS FIRST, id`,
        [req.user.id, app.id]
      ),
      db.query(
        `SELECT id::text AS id, at, kind, from_status, to_status, note FROM work_application_activity
         WHERE user_id = $1 AND application_id = $2 ORDER BY at DESC, id DESC LIMIT 200`,
        [req.user.id, app.id]
      ),
      db.query(
        `SELECT c.id::text AS id, c.name, c.company, c.role AS job, ac.role FROM work_application_contacts ac
         JOIN work_contacts c ON c.id = ac.contact_id AND c.user_id = ac.user_id
         WHERE ac.user_id = $1 AND ac.application_id = $2 ORDER BY ac.created_at`,
        [req.user.id, app.id]
      ),
      settings(db, req.user.id)
    ]);
    return {
      today: context.today,
      application: { ...applicationJson(app, context), description: app.description },
      dates: dates.rows.map((row) => ({ id: row.id, kind: row.kind, date: row.due_on, time: row.due_time, note: row.note, done: row.done })),
      activity: activity.rows.map((row) => ({
        id: row.id,
        date: localDate(context.timeZone, new Date(row.at)),
        kind: row.kind,
        from: row.from_status,
        to: row.to_status,
        note: row.note
      })),
      contacts: people.rows.map((row) => ({ id: row.id, name: row.name, company: row.company, job: row.job, role: row.role })),
      settings: prefs
    };
  }

  async function touch(client, req, id, extra = "") {
    await client.query(`UPDATE work_applications SET last_activity_at = NOW(), updated_at = NOW()${extra} WHERE id = $1 AND user_id = $2`, [id, req.user.id]);
  }

  // ---- List, settings, quick add ----

  router.get("/applications", route(async (req, res, db) => {
    await applyNoResponse(db, req);
    res.json(await listPayload(db, req));
  }));

  router.put("/applications-settings", route(async (req, res, db) => {
    const days = req.body?.noResponseDays;
    if (!NO_RESPONSE_CHOICES.includes(days)) throw httpError(400, `Pick one of: ${NO_RESPONSE_CHOICES.join(", ")} days.`);
    await db.query(
      `INSERT INTO work_settings (user_id, no_response_days) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET no_response_days = $2, updated_at = NOW()`,
      [req.user.id, days]
    );
    await applyNoResponse(db, req);
    res.json(await listPayload(db, req));
  }));

  router.post("/applications/sync", route(async (req, res, db) => {
    if (!req.sheets.configured) throw httpError(503, "Your Google Sheet isn't connected. Save its link in Settings → Connections.");
    await queueMirror(req);
    const payload = await listPayload(db, req);
    if (payload.mirror.lastError) return res.status(502).json({ error: payload.mirror.lastError });
    res.json(payload);
  }));

  // { url } or { text } -> a draft to review. Nothing is saved.
  router.post("/applications/extract", route(async (req, res, db) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    const pasted = typeof req.body?.text === "string" ? req.body.text.replace(/\r\n/g, "\n").trim().slice(0, 50000) : "";
    if (!rawUrl && !pasted) throw httpError(400, "Paste a posting link or the job description.");
    const draft = { company: "", role: "", location: "", workMode: "", salary: "", closesOn: "", description: pasted, postingUrl: "" };
    const filledBy = {};
    const notes = [];
    let pageText = pasted;
    let pageTitle = "";
    if (rawUrl) {
      try {
        const page = await postingFetcher(rawUrl);
        draft.postingUrl = page.url;
        pageTitle = page.title;
        pageText = pasted || page.text;
        if (page.posting) {
          for (const [key, value] of Object.entries(page.posting)) {
            if (value && key in draft && (!draft[key] || key === "description")) {
              draft[key] = value;
              filledBy[key] = "page";
            }
          }
        }
        if (!draft.description) draft.description = page.text.slice(0, 50000);
      } catch (error) {
        if (!(error instanceof PostingError)) throw error;
        if (!pasted) return res.status(error.status).json({ error: error.message });
        notes.push(error.message);
        draft.postingUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : "";
      }
    }
    const missing = ["company", "role", "location", "workMode", "salary", "closesOn"].filter((key) => !draft[key]);
    if (missing.length && pageText) {
      if (!extractor) notes.push("Claude isn't set up on the server, so only what the page itself lists was filled in.");
      else {
        try {
          await useClaude(db, req.user.id, "job_extract");
          const found = await extractor({ text: pageText, pageTitle });
          for (const key of missing) {
            if (found[key]) { draft[key] = found[key]; filledBy[key] = "claude"; }
          }
        } catch (error) {
          if (!(error instanceof ExtractError) && !(error instanceof ClaudeLimitError)) throw error;
          notes.push(error instanceof ClaudeLimitError ? `${error.message} Only what the page itself lists was filled in.` : error.message);
        }
      }
    }
    res.json({ draft, filledBy, notes });
  }));

  // ---- One application ----

  router.post("/applications", route(async (req, res, db) => {
    const fields = applicationFields(req.body || {}, { create: true });
    fields.status ||= "saved";
    if (fields.status !== "saved" && !fields.applied_on) fields.applied_on = req.today().date;
    const closesOn = date(req.body?.closesOn, "Closing date");
    const id = await withTransaction(db, async (client) => {
      const count = await client.query("SELECT COUNT(*)::int AS n FROM work_applications WHERE user_id = $1", [req.user.id]);
      if (count.rows[0].n >= MAX_APPLICATIONS) throw httpError(400, `Up to ${MAX_APPLICATIONS} applications.`);
      const columns = Object.keys(fields);
      const { rows } = await client.query(
        `INSERT INTO work_applications (user_id, sheet_key${columns.map((c) => `, ${c}`).join("")})
         VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join("")}) RETURNING id::text AS id`,
        [req.user.id, crypto.randomUUID(), ...columns.map((key) => fields[key])]
      );
      await client.query(
        "INSERT INTO work_application_activity (user_id, application_id, kind, to_status) VALUES ($1, $2, 'created', $3)",
        [req.user.id, rows[0].id, fields.status]
      );
      if (closesOn) {
        await client.query(
          "INSERT INTO work_application_dates (user_id, application_id, kind, due_on) VALUES ($1, $2, 'closes', $3)",
          [req.user.id, rows[0].id, closesOn]
        );
      }
      return rows[0].id;
    });
    queueMirror(req);
    res.status(201).json(await detailPayload(db, req, id));
  }));

  router.get("/applications/:id", route(async (req, res, db) => {
    res.json(await detailPayload(db, req, req.params.id));
  }));

  router.patch("/applications/:id", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    const fields = applicationFields(req.body || {});
    if (fields.status === app.status) delete fields.status;
    if (fields.status && fields.status !== "saved" && !app.applied_on && fields.applied_on === undefined) fields.applied_on = req.today().date;
    const keys = Object.keys(fields);
    if (keys.length) {
      await withTransaction(db, async (client) => {
        await client.query(
          `UPDATE work_applications SET ${keys.map((key, i) => `${key} = $${i + 3}`).join(", ")},
             last_activity_at = NOW(), updated_at = NOW()${fields.status ? ", status_changed_at = NOW()" : ""}
           WHERE id = $1 AND user_id = $2`,
          [app.id, req.user.id, ...keys.map((key) => fields[key])]
        );
        if (fields.status) {
          await client.query(
            "INSERT INTO work_application_activity (user_id, application_id, kind, from_status, to_status) VALUES ($1, $2, 'status', $3, $4)",
            [req.user.id, app.id, app.status, fields.status]
          );
        }
      });
      queueMirror(req);
    }
    res.json(await detailPayload(db, req, app.id));
  }));

  // A row deleted in the sheet: add it back at the next sync.
  router.post("/applications/:id/put-back", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    await db.query("UPDATE work_applications SET in_sheet = TRUE, sheet_values = NULL, updated_at = NOW() WHERE id = $1 AND user_id = $2", [app.id, req.user.id]);
    await queueMirror(req);
    res.json(await detailPayload(db, req, app.id));
  }));

  router.delete("/applications/:id", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    await db.query("DELETE FROM work_applications WHERE id = $1 AND user_id = $2", [app.id, req.user.id]);
    queueMirror(req);
    res.json({ ok: true, deleted: `${app.role} at ${app.company}` });
  }));

  router.post("/applications/:id/notes", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    const note = text(req.body?.note, "Note", 4000, { multiline: true, required: true });
    await withTransaction(db, async (client) => {
      await client.query("INSERT INTO work_application_activity (user_id, application_id, kind, note) VALUES ($1, $2, 'note', $3)", [req.user.id, app.id, note]);
      await touch(client, req, app.id);
    });
    queueMirror(req);
    res.status(201).json(await detailPayload(db, req, app.id));
  }));

  router.delete("/application-activity/:id", route(async (req, res, db) => {
    const id = idParam(req.params.id, "Entry");
    const { rows } = await db.query(
      "DELETE FROM work_application_activity WHERE id = $1 AND user_id = $2 AND kind = 'note' RETURNING application_id::text AS app",
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "Only notes can be deleted from the timeline.");
    res.json(await detailPayload(db, req, rows[0].app));
  }));

  // ---- Dates ----

  function dateFields(body, { partial = false } = {}) {
    const fields = {};
    if (!partial || body.kind !== undefined) {
      if (!DATE_KIND_KEYS.includes(body.kind)) throw httpError(400, "Pick what the date is for.");
      fields.kind = body.kind;
    }
    if (!partial || body.date !== undefined) {
      const due = date(body.date, "Date");
      if (!due) throw httpError(400, "Date is required.");
      fields.due_on = due;
    }
    if (body.time !== undefined) {
      if (body.time !== null && body.time !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) throw httpError(400, "Time must be HH:MM.");
      fields.due_time = body.time || null;
    }
    if (body.note !== undefined) fields.note = text(body.note, "Note", 500) || "";
    if (body.done !== undefined) {
      if (typeof body.done !== "boolean") throw httpError(400, "Done must be true or false.");
      fields.done = body.done;
    }
    return fields;
  }

  router.post("/applications/:id/dates", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    const fields = dateFields(req.body || {});
    const keys = Object.keys(fields);
    await withTransaction(db, async (client) => {
      await client.query(
        `INSERT INTO work_application_dates (user_id, application_id, ${keys.join(", ")}) VALUES ($1, $2, ${keys.map((_, i) => `$${i + 3}`).join(", ")})`,
        [req.user.id, app.id, ...keys.map((key) => fields[key])]
      );
      await touch(client, req, app.id);
    });
    queueMirror(req);
    res.status(201).json(await detailPayload(db, req, app.id));
  }));

  async function findDate(db, req) {
    const id = idParam(req.params.id, "Date");
    const { rows } = await db.query("SELECT id::text AS id, application_id::text AS app FROM work_application_dates WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That date isn't here anymore.");
    return rows[0];
  }

  router.patch("/application-dates/:id", route(async (req, res, db) => {
    const entry = await findDate(db, req);
    const fields = dateFields(req.body || {}, { partial: true });
    const keys = Object.keys(fields);
    if (keys.length) {
      await withTransaction(db, async (client) => {
        await client.query(
          `UPDATE work_application_dates SET ${keys.map((key, i) => `${key} = $${i + 3}`).join(", ")} WHERE id = $1 AND user_id = $2`,
          [entry.id, req.user.id, ...keys.map((key) => fields[key])]
        );
        await touch(client, req, entry.app);
      });
      queueMirror(req);
    }
    res.json(await detailPayload(db, req, entry.app));
  }));

  router.delete("/application-dates/:id", route(async (req, res, db) => {
    const entry = await findDate(db, req);
    await db.query("DELETE FROM work_application_dates WHERE id = $1 AND user_id = $2", [entry.id, req.user.id]);
    queueMirror(req);
    res.json(await detailPayload(db, req, entry.app));
  }));

  // For Home: dates in the next 2 weeks, like school deadlines.
  router.get("/application-dates/upcoming", route(async (req, res, db) => {
    await applyNoResponse(db, req);
    const today = req.today().date;
    const { rows } = await db.query(
      `SELECT d.id::text AS id, d.kind, to_char(d.due_on, 'YYYY-MM-DD') AS due_on, to_char(d.due_time, 'HH24:MI') AS due_time, d.note, d.done,
              a.id::text AS application_id, a.company, a.role, a.status
       FROM work_application_dates d JOIN work_applications a ON a.id = d.application_id AND a.user_id = d.user_id
       WHERE d.user_id = $1 AND d.due_on >= $2 AND d.due_on < $3 AND a.status NOT IN ('rejected')
       ORDER BY d.done, d.due_on, d.due_time NULLS FIRST, d.id`,
      [req.user.id, today, addDays(today, HOME_DAYS)]
    );
    const urgentEnd = addDays(today, URGENT_DAYS);
    res.json({
      today,
      dates: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        date: row.due_on,
        time: row.due_time,
        note: row.note,
        done: row.done,
        urgent: !row.done && row.due_on <= urgentEnd,
        application: { id: row.application_id, company: row.company, role: row.role, status: row.status, statusLabel: statusLabel(row.status) }
      }))
    });
  }));

  // ---- Linked contacts ----

  router.put("/applications/:id/contacts/:contactId", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    const contactId = idParam(req.params.contactId, "Contact");
    const role = req.body?.role ?? "other";
    if (!CONTACT_ROLE_KEYS.includes(role)) throw httpError(400, "Pick how they're involved.");
    const contact = await db.query("SELECT 1 FROM work_contacts WHERE id = $1 AND user_id = $2", [contactId, req.user.id]);
    if (!contact.rows.length) throw httpError(404, "That contact isn't here anymore.");
    await withTransaction(db, async (client) => {
      await client.query(
        `INSERT INTO work_application_contacts (user_id, application_id, contact_id, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (application_id, contact_id) DO UPDATE SET role = $4`,
        [req.user.id, app.id, contactId, role]
      );
      await touch(client, req, app.id);
    });
    queueMirror(req);
    res.json(await detailPayload(db, req, app.id));
  }));

  router.delete("/applications/:id/contacts/:contactId", route(async (req, res, db) => {
    const app = await findApplication(db, req);
    const contactId = idParam(req.params.contactId, "Contact");
    await db.query("DELETE FROM work_application_contacts WHERE user_id = $1 AND application_id = $2 AND contact_id = $3", [req.user.id, app.id, contactId]);
    queueMirror(req);
    res.json(await detailPayload(db, req, app.id));
  }));

  return { applyNoResponse, queueMirror };
}

module.exports = { registerApplicationRoutes };
