// Two-way sync between work_contacts and the "Networking contacts" tab.
//
// Rows are matched by the App ID column. For each field the last value seen in
// the sheet is kept (sheet_values): if the sheet's value changed since then, the
// sheet wins; otherwise the app's value is written back. The interaction log is
// the app's, mirrored into "What we talked about"; text typed there by hand is
// kept as one "From the sheet" entry. Rows are never deleted; contacts added in
// the app go into the first empty row after the last contact.
const crypto = require("node:crypto");
const { columnLetter, quoteTab } = require("./google-sheets");
const {
  COLUMNS,
  FIELDS,
  FIELD_KEYS,
  NEW_COLUMNS,
  STAGES,
  cellValue,
  isEmptyRow,
  mapHeader,
  renderLog,
  rowCells,
  same,
  setupStage,
  sheetOnlyText,
  stageLabel
} = require("./work-contacts");

const DEFAULT_TAB = "Networking contacts";
const DEFAULT_COMPANIES_TAB = "Toronto + GTA tech";

const tabName = () => process.env.WORK_CONTACTS_TAB || DEFAULT_TAB;
const companiesTabName = () => process.env.WORK_COMPANIES_TAB || DEFAULT_COMPANIES_TAB;

class WorkSyncError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const newKey = () => crypto.randomUUID();

// One writer at a time per user for work_contacts (sync, moves, new contacts),
// so a background sync and a drag can't deadlock. Call inside a transaction.
const LOCK_ID = 751904220;
async function lockContacts(client, userId) {
  await client.query("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_ID, Number(userId)]);
}

// The sheet belongs to one person: sync only while the hub has one user (like Brightspace).
async function assertOnlyUser(db, userId) {
  const { rows } = await db.query("SELECT id::text AS id FROM users ORDER BY id LIMIT 2");
  if (rows.length !== 1 || rows[0].id !== String(userId)) {
    throw new WorkSyncError("The Google Sheet is linked to the hub's only user, and this hub has more than one.", 409);
  }
}

async function readTab(sheets) {
  const tab = await sheets.getTab(tabName());
  if (!tab) throw new WorkSyncError(`The sheet has no tab called “${tabName()}”.`, 404);
  const width = Math.max(tab.columnCount, 1);
  const values = await sheets.readRange(`${quoteTab(tab.title)}!A1:${columnLetter(width - 1)}${tab.rowCount}`);
  const header = values[0] || [];
  return { tab, values, header, ...mapHeader(header) };
}

// What "Set up the sheet" would do, without changing anything.
async function setupPreview({ sheets }) {
  const { tab, values, header, missing } = await readTab(sheets);
  const original = missing.filter((key) => !NEW_COLUMNS.includes(key));
  const toAdd = missing.filter((key) => NEW_COLUMNS.includes(key)).map((key) => COLUMNS[key]);
  const { columns } = mapHeader(header);
  const groups = new Map();
  let contacts = 0;
  if (!original.length) {
    for (const cells of values.slice(1)) {
      const row = rowCells(cells, columns);
      if (!String(row.name ?? "").trim()) continue;
      contacts += 1;
      const from = String(row.stage ?? "").trim() || "(empty)";
      const plan = setupStage(row);
      const key = `${from}→${plan.stage}→${plan.tag || ""}`;
      const group = groups.get(key) || { from, to: stageLabel(plan.stage), tag: plan.tag || null, count: 0 };
      group.count += 1;
      groups.set(key, group);
    }
  }
  return {
    tab: tab.title,
    contacts,
    missingColumns: original.map((key) => COLUMNS[key]),
    columnsToAdd: toAdd,
    stageChanges: [...groups.values()].sort((a, b) => b.count - a.count),
    ready: !original.length
  };
}

// Adds the three columns, the four-stage dropdown, then syncs.
async function setupSheet({ database, sheets, userId, today }) {
  await assertOnlyUser(database, userId);
  const { tab, header, missing } = await readTab(sheets);
  const original = missing.filter((key) => !NEW_COLUMNS.includes(key));
  if (original.length) {
    throw new WorkSyncError(`The tab is missing these columns: ${original.map((key) => COLUMNS[key]).join(", ")}.`, 409);
  }
  const toAdd = missing.filter((key) => NEW_COLUMNS.includes(key));
  const firstFree = header.length;
  const needed = firstFree + toAdd.length - tab.columnCount;
  if (needed > 0) await sheets.appendDimension(tab.sheetId, "COLUMNS", needed);
  await sheets.writeCells(toAdd.map((key, i) => ({ range: `${quoteTab(tab.title)}!${columnLetter(firstFree + i)}1`, value: COLUMNS[key] })));
  const stageColumn = mapHeader(header).columns.stage;
  await sheets.setDropdown(tab.sheetId, stageColumn, 2, tab.rowCount, STAGES.map((stage) => stage.label));
  return syncContacts({ database, sheets, userId, today, setup: true });
}

async function loadContacts(db, userId) {
  const [contacts, interactions] = await Promise.all([
    db.query(
      `SELECT id::text AS id, sheet_key, sheet_row, in_sheet, linked_at, name, stage, position, company, role, connected_via,
              to_char(last_contacted, 'YYYY-MM-DD') AS last_contacted, last_contacted_text, next_step, next_step_done,
              to_char(next_follow_up, 'YYYY-MM-DD') AS next_follow_up, linkedin_url, email, contact_other, tags, notes, sheet_values
       FROM work_contacts WHERE user_id = $1 ORDER BY id`,
      [userId]
    ),
    db.query(
      `SELECT id::text AS id, contact_id::text AS contact_id, to_char(happened_on, 'YYYY-MM-DD') AS happened_on, kind, note
       FROM work_interactions WHERE user_id = $1 ORDER BY happened_on DESC, id DESC`,
      [userId]
    )
  ]);
  const log = new Map();
  for (const entry of interactions.rows) {
    if (!log.has(entry.contact_id)) log.set(entry.contact_id, []);
    log.get(entry.contact_id).push(entry);
  }
  return { contacts: contacts.rows, log };
}

// Every field of a contact as sheet cells: { columnKey: value }.
function allCells(contact, interactions) {
  const cells = { appId: contact.sheet_key, talked: renderLog(interactions) };
  for (const key of FIELD_KEYS) Object.assign(cells, FIELDS[key].cells(FIELDS[key].db(contact)));
  return cells;
}

function lastSeen(contact, interactions) {
  const seen = { talked: renderLog(interactions) };
  for (const key of FIELD_KEYS) seen[key] = FIELDS[key].db(contact);
  return seen;
}

const DB_COLUMNS = ["name", "stage", "company", "role", "connected_via", "last_contacted", "last_contacted_text", "next_step",
  "next_step_done", "next_follow_up", "linkedin_url", "email", "contact_other", "tags", "notes"];

// One sync pass. Returns a summary; throws WorkSyncError or SheetsError.
async function syncContacts({ database, sheets, userId, today, setup = false }) {
  await assertOnlyUser(database, userId);
  const { tab, values, columns, missing } = await readTab(sheets);
  if (missing.length) {
    const names = missing.map((key) => COLUMNS[key]);
    throw new WorkSyncError(missing.includes("appId") && !setup
      ? "The sheet isn't set up for the app yet."
      : `The tab is missing these columns: ${names.join(", ")}.`, 409);
  }
  const { contacts, log } = await loadContacts(database, userId);
  const byKey = new Map(contacts.map((contact) => [contact.sheet_key, contact]));
  const quoted = quoteTab(tab.title);
  const writes = [];
  const write = (row, cells) => {
    for (const [key, value] of Object.entries(cells)) {
      if (columns[key] === undefined) continue;
      writes.push({ range: `${quoted}!${columnLetter(columns[key])}${row}`, value: cellValue(value) });
    }
  };
  const updates = []; // { contact, patch, sheetValues, row, sheetEntry }
  const inserts = []; // { contact fields, row, interactions }
  const seen = new Set();
  const nextPosition = new Map(STAGES.map((stage) => [stage.key, 0]));
  for (const contact of contacts) {
    nextPosition.set(contact.stage, Math.max(nextPosition.get(contact.stage), contact.position + 1));
  }
  let lastNamedRow = 1;
  const lateInserts = [];

  for (let index = 1; index < values.length; index += 1) {
    const row = rowCells(values[index], columns);
    const rowNumber = index + 1;
    const name = FIELDS.name.value(row);
    if (!name) continue;
    lastNamedRow = rowNumber;
    const key = String(row.appId ?? "").trim();
    let contact = key ? byKey.get(key) : null;
    if (contact && seen.has(contact.id)) contact = null; // a copied row: treat as a new contact
    if (!contact) {
      // An app-made contact whose row was written but whose ID wasn't recorded.
      contact = contacts.find((c) => !c.linked_at && !seen.has(c.id) && c.name.toLowerCase() === name.toLowerCase()) || null;
    }

    if (!contact) {
      // A contact typed in the sheet: import it.
      const plan = setupStage(row);
      const fields = {};
      for (const field of FIELD_KEYS) Object.assign(fields, FIELDS[field].patch(FIELDS[field].value(row)));
      fields.stage = plan.stage;
      if (plan.tag && !fields.tags.some((tag) => tag.toLowerCase() === plan.tag.toLowerCase())) fields.tags = [...fields.tags, plan.tag];
      const sheetKey = key && !byKey.has(key) ? key : newKey();
      const talked = String(row.talked ?? "").trim();
      const interactions = talked ? [{ id: "0", happened_on: fields.last_contacted || today, kind: "sheet", note: talked }] : [];
      const entry = { fields, sheetKey, row: rowNumber, interactions, last: plan.last };
      (plan.last ? lateInserts : inserts).push(entry);
      const cells = { appId: sheetKey };
      if (FIELDS.stage.value(row) !== plan.stage) cells.stage = stageLabel(plan.stage);
      if (!same(FIELDS.tags.value(row), fields.tags)) cells.tags = fields.tags.join(", ");
      write(rowNumber, cells);
      continue;
    }

    seen.add(contact.id);
    const interactions = log.get(contact.id) || [];
    const last = contact.sheet_values || {};
    const patch = {};
    const cells = {};
    const sheetValues = {};
    for (const field of FIELD_KEYS) {
      const spec = FIELDS[field];
      const sheetValue = spec.value(row);
      const appValue = spec.db(contact);
      if (field in last && !same(sheetValue, last[field]) && !(field === "stage" && sheetValue === null)) {
        Object.assign(patch, spec.patch(sheetValue)); // edited in the sheet: the sheet wins
        sheetValues[field] = sheetValue;
      } else if (!(field in last) && !same(sheetValue, appValue) && sheetValue !== null && !(Array.isArray(sheetValue) && !sheetValue.length)) {
        Object.assign(patch, spec.patch(sheetValue)); // first look at a new column: take what's there
        sheetValues[field] = sheetValue;
      } else {
        if (!same(sheetValue, appValue)) Object.assign(cells, spec.cells(appValue));
        sheetValues[field] = appValue;
      }
    }
    // The log: lines typed into the cell by hand become the "From the sheet" entry.
    const cellText = String(row.talked ?? "").trim();
    let sheetEntry;
    let newLog = interactions;
    if ("talked" in last && cellText !== last.talked) {
      const extra = sheetOnlyText(cellText, interactions);
      const current = interactions.find((entry) => entry.kind === "sheet");
      sheetEntry = { text: extra, id: current?.id || null };
      newLog = interactions.filter((entry) => entry.kind !== "sheet");
      if (extra) newLog = [...newLog, { id: current?.id || "0", happened_on: current?.happened_on || contact.last_contacted || today, kind: "sheet", note: extra }];
    } else if (!("talked" in last) && cellText && !interactions.length) {
      sheetEntry = { text: cellText, id: null };
      newLog = [{ id: "0", happened_on: contact.last_contacted || today, kind: "sheet", note: cellText }];
    }
    const rendered = renderLog(newLog);
    if (rendered !== cellText) cells.talked = rendered;
    sheetValues.talked = rendered;
    if (contact.sheet_key !== String(row.appId ?? "").trim()) cells.appId = contact.sheet_key;
    write(rowNumber, cells);
    updates.push({ contact, patch, sheetValues, row: rowNumber, sheetEntry });
  }

  // Contacts added in the app go below the last contact, into empty rows.
  let freeRow = lastNamedRow + 1;
  let rowsToAdd = 0;
  const appended = [];
  const missingNow = [];
  for (const contact of contacts) {
    if (seen.has(contact.id)) continue;
    if (contact.linked_at) { missingNow.push(contact); continue; }
    while (freeRow <= values.length && !isEmptyRow(values[freeRow - 1] || [])) freeRow += 1;
    if (freeRow > tab.rowCount + rowsToAdd) rowsToAdd += 1;
    const interactions = log.get(contact.id) || [];
    write(freeRow, allCells(contact, interactions));
    appended.push({ contact, row: freeRow, sheetValues: lastSeen(contact, interactions) });
    freeRow += 1;
  }

  if (rowsToAdd) await sheets.appendDimension(tab.sheetId, "ROWS", rowsToAdd);
  await sheets.writeCells(writes);

  // The sheet is written; now record it.
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await lockContacts(client, userId);
    for (const entry of [...inserts, ...lateInserts]) {
      const stage = entry.fields.stage;
      const position = nextPosition.get(stage);
      nextPosition.set(stage, position + 1);
      const insertValues = DB_COLUMNS.map((column) => entry.fields[column] ?? (column === "next_step_done" ? false : column === "tags" ? [] : null));
      const { rows } = await client.query(
        `INSERT INTO work_contacts (user_id, sheet_key, sheet_row, in_sheet, linked_at, position, ${DB_COLUMNS.join(", ")}, sheet_values)
         VALUES ($1, $2, $3, TRUE, NOW(), $4, ${DB_COLUMNS.map((_, i) => `$${i + 5}`).join(", ")}, $${DB_COLUMNS.length + 5})
         RETURNING id::text AS id`,
        [userId, entry.sheetKey, entry.row, position, ...insertValues, JSON.stringify(seenValues(entry.fields, entry.interactions))]
      );
      for (const interaction of entry.interactions) {
        await client.query(
          "INSERT INTO work_interactions (user_id, contact_id, happened_on, kind, note) VALUES ($1, $2, $3, $4, $5)",
          [userId, rows[0].id, interaction.happened_on, interaction.kind, interaction.note]
        );
      }
    }
    for (const { contact, patch, sheetValues, row, sheetEntry } of updates) {
      if (patch.stage && patch.stage !== contact.stage) {
        patch.position = nextPosition.get(patch.stage);
        nextPosition.set(patch.stage, patch.position + 1);
      }
      const keys = Object.keys(patch);
      await client.query(
        `UPDATE work_contacts SET sheet_row = $3, in_sheet = TRUE, linked_at = COALESCE(linked_at, NOW()), sheet_values = $4,
           ${keys.map((column, i) => `${column} = $${i + 5}, `).join("")}updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [contact.id, userId, row, JSON.stringify(sheetValues), ...keys.map((column) => patch[column])]
      );
      if (sheetEntry) {
        if (sheetEntry.id && sheetEntry.text) {
          await client.query("UPDATE work_interactions SET note = $3 WHERE id = $1 AND user_id = $2", [sheetEntry.id, userId, sheetEntry.text]);
        } else if (sheetEntry.id) {
          await client.query("DELETE FROM work_interactions WHERE id = $1 AND user_id = $2", [sheetEntry.id, userId]);
        } else if (sheetEntry.text) {
          await client.query(
            "INSERT INTO work_interactions (user_id, contact_id, happened_on, kind, note) VALUES ($1, $2, $3, 'sheet', $4)",
            [userId, contact.id, contact.last_contacted || today, sheetEntry.text]
          );
        }
      }
    }
    for (const { contact, row, sheetValues } of appended) {
      await client.query(
        `UPDATE work_contacts SET sheet_row = $3, in_sheet = TRUE, linked_at = NOW(), sheet_values = $4, updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [contact.id, userId, row, JSON.stringify(sheetValues)]
      );
    }
    for (const contact of missingNow) {
      await client.query("UPDATE work_contacts SET in_sheet = FALSE WHERE id = $1 AND user_id = $2", [contact.id, userId]);
    }
    await client.query(
      `INSERT INTO work_sheet_state (user_id, sheet_gid, set_up_at, last_sync_at, last_ok_at, last_error)
       VALUES ($1, $2, CASE WHEN $3 THEN NOW() END, NOW(), NOW(), NULL)
       ON CONFLICT (user_id) DO UPDATE SET sheet_gid = $2, set_up_at = COALESCE(work_sheet_state.set_up_at, NOW()),
         last_sync_at = NOW(), last_ok_at = NOW(), last_error = NULL`,
      [userId, tab.sheetId, true]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await refreshCompanies({ database, sheets, userId });
  return {
    imported: inserts.length + lateInserts.length,
    updatedFromSheet: updates.filter((entry) => Object.keys(entry.patch).length || entry.sheetEntry).length,
    cellsWritten: writes.length,
    appended: appended.length,
    notInSheet: missingNow.map((contact) => contact.name)
  };
}

// What the sheet holds for a contact just imported (so the next sync sees no change).
function seenValues(fields, interactions) {
  const contact = {
    ...fields,
    last_contacted: fields.last_contacted || null,
    next_follow_up: fields.next_follow_up || null
  };
  return lastSeen(contact, interactions);
}

// Company names from the companies tab, for suggestions (optional: a missing tab is fine).
async function refreshCompanies({ database, sheets, userId }) {
  let names = [];
  try {
    const tab = await sheets.getTab(companiesTabName());
    if (tab) {
      const rows = await sheets.readRange(`${quoteTab(tab.title)}!A2:A${tab.rowCount}`);
      names = [...new Set(rows.map((row) => String(row[0] ?? "").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 2000);
    }
  } catch {
    return;
  }
  await database.query("UPDATE work_sheet_state SET companies = $2 WHERE user_id = $1", [userId, names]);
}

async function recordFailure(database, userId, error) {
  await database.query(
    `INSERT INTO work_sheet_state (user_id, last_sync_at, last_error) VALUES ($1, NOW(), $2)
     ON CONFLICT (user_id) DO UPDATE SET last_sync_at = NOW(), last_error = $2`,
    [userId, String(error.message || error).slice(0, 500)]
  ).catch(() => {});
}

module.exports = { WorkSyncError, assertOnlyUser, lockContacts, recordFailure, setupPreview, setupSheet, syncContacts, tabName };
