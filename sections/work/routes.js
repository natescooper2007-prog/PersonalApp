// API routes for Work, mounted at /api/work behind login. Part 1: networking
// contacts, kept in step with the Google Sheet (core/work-sync.js). Changes are
// saved here first, then written to the sheet in the background, one sync at a
// time per user; a failed write is retried by the next sync.
const crypto = require("node:crypto");
const express = require("express");
const { addDays } = require("../../core/time");
const { withTransaction } = require("../../core/courses");
const { createSheetsClient } = require("../../core/google-sheets");
const { createConnections } = require("../../core/connections");
const { KIND_KEYS, STAGES, STAGE_KEYS, isValidDate, parseTags } = require("../../core/work-contacts");
const { WorkSyncError, lockContacts, recordFailure, setupPreview, setupSheet, syncContacts } = require("../../core/work-sync");
const { registerApplicationRoutes } = require("./applications-routes");
const { registerAccountRoutes } = require("./accounts-routes");
const { registerResumeRoutes } = require("./resume-routes");
const { registerNoteRoutes } = require("./notes-routes");
const { statusLabel } = require("../../core/work-applications");

const STALE_MS = 2 * 60 * 1000;
const MAX_CONTACTS = 2000;
const MAX_TAGS = 20;
const SEARCH_TEXT_LIMIT = 4000;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireDatabase(database) {
  if (!database) throw httpError(503, "The database is not configured.");
  return database;
}

function idParam(value, label = "Contact") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

function optionalText(value, label, max, { multiline = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const text = multiline ? value.replace(/\r\n/g, "\n").trim() : value.replace(/\s+/g, " ").trim();
  if (text.length > max) throw httpError(400, `${label} can be up to ${max} characters.`);
  return text || null;
}

function optionalDate(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !isValidDate(value)) throw httpError(400, `${label} must be a date.`);
  return value;
}

function optionalUrl(value) {
  const text = optionalText(value, "LinkedIn link", 500);
  if (!text) return text;
  const url = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname.includes(".")) throw new Error("bad");
  } catch {
    throw httpError(400, "LinkedIn link must be a web address.");
  }
  return url;
}

function optionalEmail(value) {
  const text = optionalText(value, "Email", 320);
  if (text && !/^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i.test(text)) throw httpError(400, "Email doesn't look right.");
  return text;
}

function optionalTags(value) {
  if (value === undefined) return undefined;
  const list = Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : null;
  if (list === null) throw httpError(400, "Tags must be a list.");
  const tags = parseTags(list);
  if (tags.length > MAX_TAGS) throw httpError(400, `Up to ${MAX_TAGS} tags.`);
  return tags;
}

// Request body -> database columns (only what was sent).
function contactFields(body, { requireName = false } = {}) {
  const fields = {
    name: optionalText(body.name, "Name", 200),
    company: optionalText(body.company, "Company", 200),
    role: optionalText(body.role, "Role", 200),
    connected_via: optionalText(body.connectedVia, "How you're connected", 2000, { multiline: true }),
    next_step: optionalText(body.nextStep, "Next step", 2000, { multiline: true }),
    next_follow_up: optionalDate(body.nextFollowUp, "Next follow-up"),
    linkedin_url: optionalUrl(body.linkedin),
    email: optionalEmail(body.email),
    tags: optionalTags(body.tags),
    notes: optionalText(body.notes, "Notes", 10000, { multiline: true })
  };
  if (body.nextStepDone !== undefined) {
    if (typeof body.nextStepDone !== "boolean") throw httpError(400, "Next step done must be true or false.");
    fields.next_step_done = body.nextStepDone;
  }
  if (body.stage !== undefined) {
    if (!STAGE_KEYS.includes(body.stage)) throw httpError(400, "Stage is invalid.");
    fields.stage = body.stage;
  }
  if ((requireName || fields.name !== undefined) && !fields.name) throw httpError(400, "Name is required.");
  for (const key of Object.keys(fields)) if (fields[key] === undefined) delete fields[key];
  return fields;
}

const CONTACT_COLUMNS = `c.id::text AS id, c.name, c.stage, c.position, c.company, c.role, c.connected_via,
  to_char(c.last_contacted, 'YYYY-MM-DD') AS last_contacted, c.last_contacted_text, c.next_step, c.next_step_done,
  to_char(c.next_follow_up, 'YYYY-MM-DD') AS next_follow_up, c.linkedin_url, c.email, c.contact_other, c.tags, c.notes,
  c.in_sheet, c.sheet_row, c.linked_at`;

function followUpState(date, today) {
  if (!date) return null;
  if (date < today) return "overdue";
  if (date === today) return "today";
  return "upcoming";
}

function contactJson(row, today) {
  return {
    id: row.id,
    name: row.name,
    stage: row.stage,
    position: row.position,
    company: row.company,
    role: row.role,
    connectedVia: row.connected_via,
    lastContacted: row.last_contacted,
    lastContactedText: row.last_contacted_text,
    nextStep: row.next_step,
    nextStepDone: row.next_step_done,
    nextFollowUp: row.next_follow_up,
    followUp: followUpState(row.next_follow_up, today),
    linkedin: row.linkedin_url,
    email: row.email,
    contactOther: row.contact_other,
    tags: row.tags || [],
    notes: row.notes,
    inSheet: row.in_sheet,
    waitingForSheet: !row.linked_at,
    sheetRow: row.sheet_row
  };
}

// extractor / postingFetcher (tests): stand-ins for Claude and the page fetch in Quick add.
// sheets (tests): one sheet client for everyone instead of each person's saved sheet.
function createRouter({
  database, sheets = null, connections = database ? createConnections({ database }) : null,
  extractor, postingFetcher, accountCrypto, picker, portfolioLoader
} = {}) {
  const router = express.Router();
  const queues = new Map(); // userId -> promise of the running/queued sync
  const unconfigured = createSheetsClient({ spreadsheetId: "" });
  const savedSheets = connections
    ? connections.perUser("work_sheet", (connection) => createSheetsClient({ spreadsheetId: connection.config.sheetId, tabs: connection.config.tabs }))
    : async () => null;
  // The person's own Work sheet (Settings → Connections), or an unconfigured client.
  const sheetsFor = async (userId) => sheets || await savedSheets(userId) || unconfigured;
  router.use(async (req, _res, next) => {
    try {
      req.sheets = await sheetsFor(req.user.id);
      next();
    } catch (error) {
      next(error);
    }
  });

  // One sync at a time per user; failures are recorded, not thrown.
  function queueSync(userId, today, run = syncContacts) {
    const previous = queues.get(userId) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      try {
        return { ok: true, summary: await run({ database, sheets: await sheetsFor(userId), userId, today }) };
      } catch (error) {
        await recordFailure(database, userId, error);
        return { ok: false, error };
      }
    });
    queues.set(userId, next);
    next.finally(() => { if (queues.get(userId) === next) queues.delete(userId); });
    return next;
  }
  // Tests: wait for background writes.
  router.idle = () => Promise.all([...queues.values()]);

  // After a change: write it to the sheet in the background (once the sheet is set up).
  async function pushSoon(db, req) {
    if (!req.sheets.configured) return;
    const { rows } = await db.query("SELECT set_up_at FROM work_sheet_state WHERE user_id = $1", [req.user.id]);
    if (rows[0]?.set_up_at) queueSync(String(req.user.id), req.today().date);
  }

  async function syncState(db, req) {
    const { rows } = await db.query(
      `SELECT sheet_gid, set_up_at, last_sync_at, last_ok_at, last_error, companies FROM work_sheet_state WHERE user_id = $1`,
      [req.user.id]
    );
    const state = rows[0] || {};
    const lastSync = state.last_sync_at ? new Date(state.last_sync_at) : null;
    return {
      configured: req.sheets.configured,
      setUp: Boolean(state.set_up_at),
      lastSyncAt: state.last_sync_at || null,
      lastOkAt: state.last_ok_at || null,
      lastError: state.last_error || null,
      syncing: queues.has(String(req.user.id)),
      stale: req.sheets.configured && Boolean(state.set_up_at) && (!lastSync || req.now() - lastSync > STALE_MS),
      sheetGid: state.sheet_gid ?? null,
      companies: state.companies || []
    };
  }

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res, requireDatabase(database));
    } catch (error) {
      next(error);
    }
  };

  async function contactsPayload(db, req) {
    const today = req.today().date;
    const [contacts, logs, sync] = await Promise.all([
      db.query(`SELECT ${CONTACT_COLUMNS} FROM work_contacts c WHERE c.user_id = $1 ORDER BY c.stage, c.position, lower(c.name), c.id`, [req.user.id]),
      db.query(
        `SELECT contact_id::text AS id, string_agg(note, ' ' ORDER BY happened_on DESC) AS text
         FROM work_interactions WHERE user_id = $1 GROUP BY contact_id`,
        [req.user.id]
      ),
      syncState(db, req)
    ]);
    const logText = new Map(logs.rows.map((row) => [row.id, row.text.slice(0, SEARCH_TEXT_LIMIT)]));
    const list = contacts.rows.map((row) => ({ ...contactJson(row, today), logText: logText.get(row.id) || "" }));
    const companies = [...new Set(list.map((contact) => contact.company).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const tags = [...new Set(list.flatMap((contact) => contact.tags))].sort((a, b) => a.localeCompare(b));
    const { companies: suggestions, sheetGid, ...state } = sync;
    return {
      today,
      stages: STAGES.map((stage) => ({ ...stage, count: list.filter((contact) => contact.stage === stage.key).length })),
      contacts: list,
      companies,
      tags,
      companySuggestions: [...new Set([...companies, ...suggestions])].sort((a, b) => a.localeCompare(b)),
      sync: { ...state, sheetUrl: req.sheets.configured && sheetGid !== null ? req.sheets.rowUrl(sheetGid, 1) : null }
    };
  }

  async function findContact(db, req, rawId = req.params.id) {
    const id = idParam(rawId);
    const { rows } = await db.query(`SELECT ${CONTACT_COLUMNS} FROM work_contacts c WHERE c.id = $1 AND c.user_id = $2`, [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That contact isn't here anymore.");
    return rows[0];
  }

  async function detailPayload(db, req, id) {
    const today = req.today().date;
    const contact = await findContact(db, req, id);
    const [interactions, sync, applications, workNotes] = await Promise.all([
      db.query(
        `SELECT id::text AS id, to_char(happened_on, 'YYYY-MM-DD') AS happened_on, kind, note FROM work_interactions
         WHERE user_id = $1 AND contact_id = $2 ORDER BY happened_on DESC, id DESC`,
        [req.user.id, contact.id]
      ),
      syncState(db, req),
      db.query(
        `SELECT a.id::text AS id, a.company, a.role, a.status, ac.role AS involvement FROM work_application_contacts ac
         JOIN work_applications a ON a.id = ac.application_id AND a.user_id = ac.user_id
         WHERE ac.user_id = $1 AND ac.contact_id = $2 ORDER BY a.last_activity_at DESC`,
        [req.user.id, contact.id]
      ),
      notes.notesForContact(db, req.user.id, contact.id)
    ]);
    const { companies: suggestions, sheetGid, ...state } = sync;
    return {
      today,
      contact: contactJson(contact, today),
      interactions: interactions.rows.map((row) => ({ id: row.id, date: row.happened_on, kind: row.kind, note: row.note })),
      sheetRowUrl: req.sheets.configured && sheetGid !== null && contact.sheet_row && contact.in_sheet ? req.sheets.rowUrl(sheetGid, contact.sheet_row) : null,
      companySuggestions: suggestions,
      applications: applications.rows.map((row) => ({ ...row, statusLabel: statusLabel(row.status) })),
      workNotes,
      sync: state
    };
  }

  // ---- Work home ----

  router.get("/home", route(async (req, res, db) => {
    const today = req.today().date;
    const { rows } = await db.query(
      `SELECT stage, COUNT(*)::int AS count, COUNT(*) FILTER (WHERE next_follow_up <= $2)::int AS due
       FROM work_contacts WHERE user_id = $1 GROUP BY stage`,
      [req.user.id, today]
    );
    const sync = await syncState(db, req);
    await applications.applyNoResponse(db, req);
    const apps = await db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('applied', 'assessment', 'interview', 'offer'))::int AS active,
              (SELECT COUNT(*)::int FROM work_application_dates d WHERE d.user_id = $1 AND NOT d.done AND d.due_on >= $2 AND d.due_on < $3) AS upcoming
       FROM work_applications WHERE user_id = $1`,
      [req.user.id, today, addDays(today, 7)]
    );
    const people = await db.query("SELECT COUNT(*)::int AS n FROM work_notes WHERE user_id = $1 AND kind = 'person'", [req.user.id]);
    res.json({
      notes: people.rows[0].n,
      contacts: rows.reduce((sum, row) => sum + row.count, 0),
      followUpsDue: rows.reduce((sum, row) => sum + row.due, 0),
      applications: apps.rows[0],
      sync: { configured: sync.configured, setUp: sync.setUp, lastError: sync.lastError }
    });
  }));

  // For the Home screen: follow-ups due today or overdue.
  router.get("/follow-ups", route(async (req, res, db) => {
    const today = req.today().date;
    const { rows } = await db.query(
      `SELECT ${CONTACT_COLUMNS} FROM work_contacts c WHERE c.user_id = $1 AND c.next_follow_up <= $2
       ORDER BY c.next_follow_up, lower(c.name)`,
      [req.user.id, today]
    );
    res.json({ today, followUps: rows.map((row) => contactJson(row, today)) });
  }));

  // ---- Sheet setup and sync ----

  router.get("/setup", route(async (req, res) => {
    if (!req.sheets.configured) throw httpError(503, "Your Google Sheet isn't connected. Save its link in Settings → Connections.");
    res.json(await setupPreview({ sheets: req.sheets }));
  }));

  router.post("/setup", route(async (req, res, db) => {
    if (!req.sheets.configured) throw httpError(503, "Your Google Sheet isn't connected. Save its link in Settings → Connections.");
    const result = await queueSync(String(req.user.id), req.today().date, setupSheet);
    if (!result.ok) throw result.error;
    res.json({ summary: result.summary, ...(await contactsPayload(db, req)) });
  }));

  router.post("/sync", route(async (req, res, db) => {
    if (!req.sheets.configured) throw httpError(503, "Your Google Sheet isn't connected. Save its link in Settings → Connections.");
    const result = await queueSync(String(req.user.id), req.today().date);
    if (!result.ok) throw result.error;
    res.json({ summary: result.summary, ...(await contactsPayload(db, req)) });
  }));

  // ---- Contacts ----

  router.get("/contacts", route(async (req, res, db) => {
    res.json(await contactsPayload(db, req));
  }));

  router.post("/contacts", route(async (req, res, db) => {
    const fields = contactFields(req.body || {}, { requireName: true });
    const stage = fields.stage || "prospect";
    const id = await withTransaction(db, async (client) => {
      await lockContacts(client, req.user.id);
      const count = await client.query("SELECT COUNT(*)::int AS n FROM work_contacts WHERE user_id = $1", [req.user.id]);
      if (count.rows[0].n >= MAX_CONTACTS) throw httpError(400, `Up to ${MAX_CONTACTS} contacts.`);
      // New contacts go to the top of their stage.
      await client.query("UPDATE work_contacts SET position = position + 1 WHERE user_id = $1 AND stage = $2", [req.user.id, stage]);
      const columns = Object.keys(fields).filter((key) => key !== "stage");
      const { rows } = await client.query(
        `INSERT INTO work_contacts (user_id, sheet_key, stage, position${columns.map((c) => `, ${c}`).join("")})
         VALUES ($1, $2, $3, 0${columns.map((_, i) => `, $${i + 4}`).join("")}) RETURNING id::text AS id`,
        [req.user.id, crypto.randomUUID(), stage, ...columns.map((key) => fields[key])]
      );
      return rows[0].id;
    });
    await pushSoon(db, req);
    res.status(201).json(await detailPayload(db, req, id));
  }));

  router.get("/contacts/:id", route(async (req, res, db) => {
    res.json(await detailPayload(db, req, req.params.id));
  }));

  router.patch("/contacts/:id", route(async (req, res, db) => {
    const contact = await findContact(db, req);
    const fields = contactFields(req.body || {});
    if (!fields.stage || fields.stage === contact.stage) delete fields.stage;
    const keys = Object.keys(fields);
    if (keys.length) {
      await withTransaction(db, async (client) => {
        await lockContacts(client, req.user.id);
        if (fields.stage) {
          // Moved here from another stage: to the top.
          await client.query("UPDATE work_contacts SET position = position + 1 WHERE user_id = $1 AND stage = $2", [req.user.id, fields.stage]);
          fields.position = 0;
        }
        const columns = Object.keys(fields);
        await client.query(
          `UPDATE work_contacts SET ${columns.map((key, i) => `${key} = $${i + 3}`).join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
          [contact.id, req.user.id, ...columns.map((key) => fields[key])]
        );
      });
      await pushSoon(db, req);
    }
    res.json(await detailPayload(db, req, contact.id));
  }));

  // { stage, index }: one tap (index 0 = top) or a drag to an exact place.
  router.post("/contacts/:id/move", route(async (req, res, db) => {
    const stage = req.body?.stage;
    if (!STAGE_KEYS.includes(stage)) throw httpError(400, "Stage is invalid.");
    const index = req.body?.index ?? 0;
    if (!Number.isSafeInteger(index) || index < 0) throw httpError(400, "Index is invalid.");
    const contact = await findContact(db, req);
    await withTransaction(db, async (client) => {
      await lockContacts(client, req.user.id);
      const { rows } = await client.query(
        "SELECT id::text AS id FROM work_contacts WHERE user_id = $1 AND stage = $2 AND id <> $3 ORDER BY position, lower(name), id",
        [req.user.id, stage, contact.id]
      );
      const ids = rows.map((row) => row.id);
      ids.splice(Math.min(index, ids.length), 0, contact.id);
      for (const [position, id] of ids.entries()) {
        await client.query(
          `UPDATE work_contacts SET position = $3, stage = $4, updated_at = CASE WHEN id = $1 THEN NOW() ELSE updated_at END
           WHERE id = $1 AND user_id = $2`,
          [id, req.user.id, position, stage]
        );
      }
    });
    if (stage !== contact.stage) await pushSoon(db, req);
    res.json(await contactsPayload(db, req));
  }));

  // ---- Interaction log ----

  // "Last contacted" is the newest date in the log.
  async function refreshLastContacted(db, userId, contactId) {
    await db.query(
      `UPDATE work_contacts c SET last_contacted = m.latest, last_contacted_text = NULL, updated_at = NOW()
       FROM (SELECT MAX(happened_on) AS latest FROM work_interactions WHERE user_id = $1 AND contact_id = $2) m
       WHERE c.id = $2 AND c.user_id = $1 AND m.latest IS NOT NULL AND c.last_contacted IS DISTINCT FROM m.latest`,
      [userId, contactId]
    );
  }

  function interactionFields(body, { partial = false } = {}) {
    const fields = {};
    if (!partial || body.date !== undefined) {
      const date = optionalDate(body.date, "Date");
      if (!date) throw httpError(400, "Date is required.");
      fields.happened_on = date;
    }
    if (!partial || body.kind !== undefined) {
      if (!KIND_KEYS.includes(body.kind)) throw httpError(400, "Pick what kind of contact it was.");
      fields.kind = body.kind;
    }
    if (!partial || body.note !== undefined) {
      fields.note = optionalText(body.note ?? "", "Note", 4000, { multiline: true }) || "";
    }
    return fields;
  }

  router.post("/contacts/:id/interactions", route(async (req, res, db) => {
    const contact = await findContact(db, req);
    const fields = interactionFields(req.body || {});
    if (fields.happened_on > req.today().date) throw httpError(400, "The date can't be in the future.");
    await db.query(
      "INSERT INTO work_interactions (user_id, contact_id, happened_on, kind, note) VALUES ($1, $2, $3, $4, $5)",
      [req.user.id, contact.id, fields.happened_on, fields.kind, fields.note]
    );
    await refreshLastContacted(db, req.user.id, contact.id);
    await pushSoon(db, req);
    res.status(201).json(await detailPayload(db, req, contact.id));
  }));

  async function findInteraction(db, req) {
    const id = idParam(req.params.id, "Entry");
    const { rows } = await db.query(
      "SELECT id::text AS id, contact_id::text AS contact_id, kind FROM work_interactions WHERE id = $1 AND user_id = $2",
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That entry isn't in the log anymore.");
    return rows[0];
  }

  router.patch("/interactions/:id", route(async (req, res, db) => {
    const entry = await findInteraction(db, req);
    const fields = interactionFields(req.body || {}, { partial: true });
    // Text typed into the sheet keeps its kind.
    if (entry.kind === "sheet") delete fields.kind;
    if (fields.happened_on && fields.happened_on > req.today().date) throw httpError(400, "The date can't be in the future.");
    const keys = Object.keys(fields);
    if (keys.length) {
      await db.query(
        `UPDATE work_interactions SET ${keys.map((key, i) => `${key} = $${i + 3}`).join(", ")} WHERE id = $1 AND user_id = $2`,
        [entry.id, req.user.id, ...keys.map((key) => fields[key])]
      );
      await refreshLastContacted(db, req.user.id, entry.contact_id);
      await pushSoon(db, req);
    }
    res.json(await detailPayload(db, req, entry.contact_id));
  }));

  router.delete("/interactions/:id", route(async (req, res, db) => {
    const entry = await findInteraction(db, req);
    await db.query("DELETE FROM work_interactions WHERE id = $1 AND user_id = $2", [entry.id, req.user.id]);
    await refreshLastContacted(db, req.user.id, entry.contact_id);
    await pushSoon(db, req);
    res.json(await detailPayload(db, req, entry.contact_id));
  }));

  const applications = registerApplicationRoutes(router, {
    database, route, ...(extractor !== undefined && { extractor }), ...(postingFetcher && { postingFetcher })
  });
  registerAccountRoutes(router, { database, route, ...(accountCrypto !== undefined && { accountCrypto }) });
  const notes = registerNoteRoutes(router, { route });
  registerResumeRoutes(router, { database, route, ...(picker !== undefined && { picker }), ...(portfolioLoader && { portfolioLoader }) });

  // Sheet problems have plain messages of our own (never the key): show them.
  router.use((error, _req, res, next) => {
    // Portfolio data that doesn't match the agreed format: list what's wrong.
    if (Array.isArray(error?.problems) && error.status) return res.status(error.status).json({ error: error.message, problems: error.problems });
    if (error instanceof WorkSyncError || error?.name === "SheetsError") {
      console.warn(`Work sheet sync: ${error.message}`);
      return res.status(error.status && error.status < 500 && error.status >= 400 ? error.status : 502).json({ error: error.message });
    }
    return next(error);
  });

  return router;
}

module.exports = { createRouter };
