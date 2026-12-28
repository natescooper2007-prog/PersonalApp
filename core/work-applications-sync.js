// Two-way sync between job applications and the sheet's Applications tab.
// - Columns are found by header text; rows are matched by App ID (sorting is fine).
// - A row with Company and Role but no App ID becomes a new application, and gets an App ID.
// - Editable cells (Company, Role, Status, Date applied, Location, Work mode, Salary, Posting
//   link, Notes, Job description): a cell changed in the sheet since the last sync wins;
//   otherwise the app's value is written. Invalid sheet values are reported and replaced.
// - Next date, Contacts and Last activity are the app's. Text typed there is never lost:
//   Contacts names that match a Networking contact are linked, and the rest is moved into
//   Notes, then the app's value is written.
// - Rows are never deleted. An application deleted in the app keeps its row, marked
//   "Deleted in app". A row deleted in the sheet leaves the application in the app with
//   in_sheet = false; it isn't added back until "Put back in the sheet".
// Database changes are made in one transaction that commits only after the sheet write
// succeeds, so a failed write changes nothing and the next sync tries again.
const crypto = require("node:crypto");
const { withTransaction } = require("./courses");
const { columnLetter, quoteTab } = require("./google-sheets");
const { cellValue, isValidDate, parseDate } = require("./work-contacts");
const { STATUSES, WORK_MODES, statusLabel, workModeLabel } = require("./work-applications");
const { APPS_TAB, COLUMNS, DELETED, cellsFor, ensureApplicationsTab, loadApplications } = require("./work-applications-sheet");
const { startOfLocalDay } = require("./time");

const EDITABLE = ["company", "role", "status", "applied", "location", "mode", "salary", "link", "notes", "description"];
const COMPUTED = ["next", "contacts", "activity"];
const COMPUTED_LABEL = { next: "Next date", contacts: "Contacts", activity: "Last activity" };
const DESCRIPTION_CELL = 45000;
const LIMITS = { company: 200, role: 200, location: 200, salary: 200, link: 2000, notes: 10000, description: 50000 };

const line = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const block = (value) => String(value ?? "").replace(/\r\n/g, "\n").trim();
const statusByLabel = new Map(STATUSES.flatMap((s) => [[s.label.toLowerCase(), s.key], [s.key, s.key]]));
const modeByLabel = new Map(WORK_MODES.flatMap((m) => [[workModeLabel(m).toLowerCase(), m], [m, m], [m.replace("onsite", "on site"), m]]));

// A cell as the app compares it: dates as YYYY-MM-DD, Status and Work mode as keys.
// A value the app can't use is kept as "?<text>".
function canon(key, raw) {
  if (key === "notes" || key === "description") return block(raw);
  const text = line(typeof raw === "number" && key !== "applied" ? String(raw) : raw);
  if (!text) return "";
  if (key === "status") return statusByLabel.get(text.toLowerCase()) || `?${text}`;
  if (key === "mode") return modeByLabel.get(text.toLowerCase()) || `?${text}`;
  if (key === "applied") return parseDate(text) || (isValidDate(text) ? text : `?${text}`);
  return text;
}

// The app's own value, in the same form.
function appCanon(app) {
  return {
    company: app.company,
    role: app.role,
    status: app.status,
    applied: app.applied_on || "",
    location: app.location || "",
    mode: app.work_mode || "",
    salary: app.salary || "",
    link: app.posting_url || "",
    notes: block(app.notes),
    description: block(app.description).slice(0, DESCRIPTION_CELL)
  };
}

function normalizeUrl(text) {
  const full = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const parsed = new URL(full);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname.includes(".") ? full : null;
  } catch {
    return null;
  }
}

// A sheet value -> { ok, value (for the database column) } or { ok: false, why }.
function fromSheet(key, value) {
  if (value.startsWith?.("?")) {
    const shown = value.slice(1);
    if (key === "status") return { ok: false, why: `Status “${shown}” isn't one of the app's statuses` };
    if (key === "mode") return { ok: false, why: `Work mode “${shown}” should be Remote, Hybrid or On-site` };
    return { ok: false, why: `Date applied “${shown}” isn't a date` };
  }
  if ((key === "company" || key === "role") && !value) return { ok: false, why: `${key === "company" ? "Company" : "Role"} can't be empty` };
  if (LIMITS[key] && value.length > LIMITS[key]) return { ok: false, why: `${key} is longer than ${LIMITS[key]} characters` };
  if (key === "status" && !value) return { ok: true, value: "saved" };
  if (key === "link" && value) {
    const url = normalizeUrl(value);
    return url ? { ok: true, value: url } : { ok: false, why: `Posting link “${value}” isn't a web address` };
  }
  return { ok: true, value: value || null };
}

const COLUMN_OF = { company: "company", role: "role", status: "status", applied: "applied_on", location: "location", mode: "work_mode", salary: "salary", link: "posting_url", notes: "notes", description: "description" };

async function readTab(sheets) {
  const { tab } = await ensureApplicationsTab(sheets);
  const quoted = quoteTab(tab.title);
  const values = await sheets.readRange(`${quoted}!A1:${columnLetter(Math.max(tab.columnCount, 1) - 1)}${tab.rowCount}`);
  const header = values[0] || [];
  const index = new Map(header.map((cell, i) => [line(cell).toLowerCase(), i]));
  const at = {};
  const headerWrites = [];
  let width = header.length;
  for (const [key, title] of COLUMNS) {
    const found = index.get(title.toLowerCase());
    if (found !== undefined) at[key] = found;
    else {
      at[key] = width;
      headerWrites.push({ range: `${quoted}!${columnLetter(width)}1`, value: title });
      width += 1;
    }
  }
  return { tab, quoted, values, at, headerWrites, width };
}

// Names typed into Contacts -> Networking contacts with exactly that name (not already linked).
async function matchContacts(client, userId, text) {
  const names = String(text).split(/[,;\n]+/).map((name) => line(name.replace(/\(.*?\)/g, ""))).filter(Boolean);
  if (!names.length) return { ids: [], unmatched: [] };
  const { rows } = await client.query(
    "SELECT id::text AS id, lower(name) AS name FROM work_contacts WHERE user_id = $1 AND lower(name) = ANY($2)",
    [userId, names.map((n) => n.toLowerCase())]
  );
  const byName = new Map();
  for (const row of rows) if (!byName.has(row.name)) byName.set(row.name, row.id);
  return {
    ids: [...new Set(names.map((n) => byName.get(n.toLowerCase())).filter(Boolean))],
    unmatched: names.filter((n) => !byName.has(n.toLowerCase()))
  };
}

async function syncApplications({ database, sheets, userId, timeZone, today }) {
  const { tab, quoted, values, at, headerWrites, width } = await readTab(sheets);
  const notes = [];
  const writes = [...headerWrites];
  const cell = (row, key) => `${quoted}!${columnLetter(at[key])}${row}`;

  return withTransaction(database, async (client) => {
    const apps = await loadApplications(client, userId, today, { forSync: true });
    const byKey = new Map(apps.map((app) => [app.sheet_key, app]));
    const seen = new Set();
    let lastUsed = 1;
    values.forEach((row, i) => { if (i > 0 && row.some((c) => line(c))) lastUsed = i + 1; });
    const counts = { created: 0, updatedFromSheet: 0, written: 0, removed: 0 };
    const pendingWrites = []; // computed after DB changes (Last activity, Contacts may change)
    const changed = new Set();

    for (let i = 1; i < values.length; i += 1) {
      const rowNumber = i + 1;
      const row = values[i] || [];
      const get = (key) => row[at[key]];
      const appId = line(get("appId"));
      const filled = row.some((c) => line(c));
      if (!filled) continue;

      if (appId && seen.has(appId)) { notes.push(`Row ${rowNumber} has the same App ID as an earlier row, so it was skipped. Clear its App ID to add it as a new application.`); continue; }
      const app = appId ? byKey.get(appId) : null;
      if (appId && !app) {
        // Deleted in the app (or an ID from elsewhere): the row stays, marked.
        if (line(get("status")) !== DELETED) writes.push({ range: cell(rowNumber, "status"), value: DELETED });
        continue;
      }

      if (!app) {
        // A new row typed in the sheet.
        const company = canon("company", get("company"));
        const role = canon("role", get("role"));
        if (line(get("status")) === DELETED) continue;
        if (!company || !role) { notes.push(`Row ${rowNumber} needs both a Company and a Role to be added.`); continue; }
        const fields = {};
        const sheetValues = {};
        for (const key of EDITABLE) {
          const value = canon(key, get(key));
          const parsed = fromSheet(key, value);
          if (parsed.ok) { fields[COLUMN_OF[key]] = parsed.value; sheetValues[key] = value; } else { notes.push(`Row ${rowNumber}: ${parsed.why}, so it was left empty.`); }
        }
        fields.status ||= "saved";
        if (fields.status !== "saved" && !fields.applied_on) fields.applied_on = today;
        const extra = [];
        let contactIds = [];
        for (const key of COMPUTED) {
          const typed = block(get(key));
          if (!typed) continue;
          if (key === "contacts") {
            const match = await matchContacts(client, userId, typed);
            contactIds = match.ids;
            if (match.unmatched.length) extra.push(`Contacts (from the sheet): ${match.unmatched.join(", ")}`);
          } else extra.push(`${COMPUTED_LABEL[key]} (from the sheet): ${typed}`);
        }
        if (extra.length) fields.notes = [fields.notes, ...extra].filter(Boolean).join("\n").slice(0, LIMITS.notes);
        // Its history starts on the date it was applied, so "No response" counts from then.
        if (fields.applied_on && fields.applied_on < today) {
          const since = startOfLocalDay(timeZone, fields.applied_on);
          fields.last_activity_at = since;
          fields.status_changed_at = since;
        }
        const sheetKey = crypto.randomUUID();
        const columns = Object.keys(fields);
        const inserted = await client.query(
          `INSERT INTO work_applications (user_id, sheet_key${columns.map((c) => `, ${c}`).join("")})
           VALUES ($1, $2${columns.map((_, j) => `, $${j + 3}`).join("")}) RETURNING id::text AS id`,
          [userId, sheetKey, ...columns.map((c) => fields[c])]
        );
        const id = inserted.rows[0].id;
        await client.query(
          "INSERT INTO work_application_activity (user_id, application_id, kind, to_status, note) VALUES ($1, $2, 'created', $3, 'Added in the sheet')",
          [userId, id, fields.status]
        );
        for (const contactId of contactIds) {
          await client.query(
            "INSERT INTO work_application_contacts (user_id, application_id, contact_id, role) VALUES ($1, $2, $3, 'other') ON CONFLICT DO NOTHING",
            [userId, id, contactId]
          );
        }
        writes.push({ range: cell(rowNumber, "appId"), value: sheetKey });
        pendingWrites.push({ id, rowNumber, sheetKey });
        seen.add(sheetKey);
        changed.add(id);
        counts.created += 1;
        continue;
      }

      // An application already in the app.
      seen.add(appId);
      const mine = appCanon(app);
      const last = app.sheet_values;
      const updates = {};
      const sheetValues = {};
      for (const key of EDITABLE) {
        const theirs = canon(key, get(key));
        if (last && theirs !== (last[key] ?? "") && theirs !== mine[key]) {
          // Changed in the sheet since the last sync: the sheet wins, if the app can use it.
          const parsed = fromSheet(key, theirs);
          if (parsed.ok) {
            updates[key] = parsed.value;
            sheetValues[key] = theirs;
            continue;
          }
          notes.push(`Row ${rowNumber}: ${parsed.why}, so the app's value was put back.`);
        }
        sheetValues[key] = mine[key];
      }
      const extra = [];
      for (const key of COMPUTED) {
        const typed = block(get(key));
        const before = block(last?.[key] ?? "");
        if (typed && typed !== before && last) extra.push(`${COMPUTED_LABEL[key]} (from the sheet): ${typed}`);
      }
      if (!last) {
        // First two-way sync of a row the one-way copy wrote: the app's values stand.
      }
      if (extra.length) updates.notes = [updates.notes ?? app.notes, ...extra].filter(Boolean).join("\n").slice(0, LIMITS.notes);
      if (Object.keys(updates).length) {
        const sets = Object.keys(updates).map((key, j) => `${COLUMN_OF[key]} = $${j + 3}`);
        const statusChanged = updates.status && updates.status !== app.status;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("today must be YYYY-MM-DD");
        const autoApplied = statusChanged && updates.status !== "saved" && !app.applied_on && updates.applied === undefined;
        await client.query(
          `UPDATE work_applications SET ${sets.join(", ")}, last_activity_at = NOW(), updated_at = NOW()
             ${statusChanged ? ", status_changed_at = NOW()" : ""}${autoApplied ? `, applied_on = '${today}'` : ""}
           WHERE id = $1 AND user_id = $2`,
          [app.id, userId, ...Object.keys(updates).map((key) => updates[key])]
        );
        if (statusChanged) {
          await client.query(
            "INSERT INTO work_application_activity (user_id, application_id, kind, from_status, to_status, note) VALUES ($1, $2, 'status', $3, $4, 'Changed in the sheet')",
            [userId, app.id, app.status, updates.status]
          );
        }
        changed.add(app.id);
        counts.updatedFromSheet += 1;
      }
      pendingWrites.push({ id: app.id, rowNumber, sheetKey: app.sheet_key, previous: row });
    }

    // Applications whose row isn't in the sheet.
    let nextRow = lastUsed + 1;
    let rowsNeeded = 0;
    for (const app of apps) {
      if (seen.has(app.sheet_key)) continue;
      if (!app.in_sheet) continue;
      if (app.sheet_values) {
        // It was in the sheet and its row is gone: deleted there. Keep it in the app.
        await client.query("UPDATE work_applications SET in_sheet = FALSE, updated_at = NOW() WHERE id = $1 AND user_id = $2", [app.id, userId]);
        counts.removed += 1;
        continue;
      }
      const rowNumber = nextRow;
      nextRow += 1;
      if (rowNumber > tab.rowCount + rowsNeeded) rowsNeeded += 1;
      pendingWrites.push({ id: app.id, rowNumber, sheetKey: app.sheet_key, previous: [] });
    }

    // Every row the app owns: write what differs, and remember what the sheet now holds.
    const current = new Map((await loadApplications(client, userId, today, { forSync: true })).map((app) => [app.id, app]));
    for (const entry of pendingWrites) {
      const app = current.get(entry.id);
      const cells = cellsFor(app, timeZone);
      const previous = entry.previous || values[entry.rowNumber - 1] || [];
      const stored = {};
      for (const [key] of COLUMNS) {
        const wanted = cells[key] ?? "";
        const now = previous[at[key]];
        const same = key === "applied" ? canon("applied", now) === canon("applied", wanted)
          : key === "status" || key === "mode" ? canon(key, now) === canon(key, wanted)
            : (key === "notes" || key === "description" ? block(now) === block(wanted) : line(now) === line(wanted));
        if (!same || entry.previous === undefined) writes.push({ range: cell(entry.rowNumber, key), value: cellValue(wanted) });
        if (EDITABLE.includes(key)) stored[key] = canon(key, wanted);
        if (COMPUTED.includes(key)) stored[key] = block(wanted);
      }
      counts.written += 1;
      await client.query("UPDATE work_applications SET sheet_values = $3, in_sheet = TRUE WHERE id = $1 AND user_id = $2", [entry.id, userId, JSON.stringify(stored)]);
    }

    if (width > tab.columnCount) await sheets.appendDimension(tab.sheetId, "COLUMNS", width - tab.columnCount);
    if (rowsNeeded) await sheets.appendDimension(tab.sheetId, "ROWS", rowsNeeded);
    // Dedupe writes to the same cell (last one wins).
    const unique = [...new Map(writes.map((w) => [w.range, w])).values()];
    if (unique.length) await sheets.writeCells(unique);
    await client.query(
      `INSERT INTO work_sheet_state (user_id, apps_last_sync_at, apps_last_read_at, apps_last_error, apps_notes) VALUES ($1, NOW(), NOW(), NULL, $2)
       ON CONFLICT (user_id) DO UPDATE SET apps_last_sync_at = NOW(), apps_last_read_at = NOW(), apps_last_error = NULL, apps_notes = $2`,
      [userId, notes.slice(0, 20)]
    );
    return { ...counts, cellsWritten: unique.length, notes, changed: [...changed] };
  });
}

// One sync at a time per database and user, shared by the routes and the timer.
const queues = new WeakMap();
function queueApplicationsSync(options, recordFailure) {
  const { database, userId } = options;
  if (!queues.has(database)) queues.set(database, new Map());
  const perUser = queues.get(database);
  const key = String(userId);
  const previous = perUser.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    try {
      return await syncApplications(options);
    } catch (error) {
      await recordFailure?.(database, key, error);
      return { error };
    }
  });
  perUser.set(key, next);
  next.finally(() => { if (perUser.get(key) === next) perUser.delete(key); });
  return next;
}
const pendingSyncs = (database) => [...(queues.get(database)?.values() || [])];

module.exports = { APPS_TAB, EDITABLE, canon, pendingSyncs, queueApplicationsSync, statusLabel, syncApplications };

// Reads each person's Applications tab every 10 minutes (rows typed in the sheet),
// one person after another; one failure doesn't stop the rest.
// sheets (tests): one client for everyone instead of each person's saved sheet.
function startApplicationsSheetScheduler({ database, connections, sheets = null, intervalMs = 10 * 60 * 1000, logger = console, todayFor, pauseMs }) {
  if (sheets && !sheets.configured) return null;
  const { today } = require("./time");
  const { recordMirrorFailure } = require("./work-applications-sheet");
  const { createSheetsClient } = require("./google-sheets");
  const { createConnections, forEachUser } = require("./connections");
  const store = connections || createConnections({ database });
  const sheetsFor = sheets
    ? async () => sheets
    : store.perUser("work_sheet", (connection) => createSheetsClient({ spreadsheetId: connection.config.sheetId, tabs: connection.config.tabs }));
  const run = async () => {
    try {
      const users = sheets
        ? (await database.query("SELECT id::text AS id, time_zone FROM users WHERE disabled_at IS NULL ORDER BY id")).rows
        : await store.usersWith("work_sheet", ["work.applications"]);
      const results = await forEachUser(users, async (user) => {
        const userSheets = await sheetsFor(user.id);
        if (!userSheets?.configured) return null;
        const result = await queueApplicationsSync({
          database, sheets: userSheets, userId: user.id, timeZone: user.time_zone,
          today: (todayFor || ((tz) => today(tz).date))(user.time_zone)
        }, recordMirrorFailure);
        if (result?.error) throw result.error;
        return result;
      }, { pauseMs });
      for (const { user, result, error } of results) {
        if (error) logger.error(`Applications sheet sync failed for user ${user.id}:`, error.message);
        else if (result?.created) logger.info(`Applications sheet sync: ${result.created} added from the sheet for user ${user.id}.`);
      }
    } catch (error) {
      logger.error("Applications sheet sync failed:", error.message);
    }
  };
  setTimeout(run, 15000).unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), run };
}

module.exports.startApplicationsSheetScheduler = startApplicationsSheetScheduler;
