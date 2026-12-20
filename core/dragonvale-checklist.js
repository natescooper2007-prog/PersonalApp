// Owned dragons -> the DragonVale checklist Google Sheet (DRAGONVALE_SHEET_ID).
//
// The sheet has one tab per event plus "Permanent Dragons" (and "Rift Grid",
// which holds no cell data and is never read or written). On each tab, dragons sit
// in blocks: a header row "1 | 2 | 3 | 4 | Name" (A-E), then one dragon per row,
// until the next row with text in column A ("Checklists … Dragons", a "Goal
// Amount" item table, or a section title). A dragon row has a plain checkbox in
// column A and a name in column E; blank names are placeholders.
//
// The only cells ever written are column A of dragon rows whose name matches a
// dragon: TRUE if owned, FALSE if not, and only where the value changes, in one
// values.batchUpdate per sync. Names that match no dragon are reported, never
// guessed. Nothing per row is stored: every sync reads the sheet again.
const fs = require("node:fs");
const { SheetsError, createSheetsClient, quoteTab } = require("./google-sheets");
const { withTransaction } = require("./courses");
const { FIXES_PATH } = require("./dragonvale-import");

const SKIP_TABS = new Set(["rift grid"]);
const DEBOUNCE_MS = 5000;
const SHOWN_PLACES = 3;
const COLUMN_A_CELL = /^'(?:[^']|'')+'!A[1-9]\d*$/;

class ChecklistError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = "ChecklistError";
    this.status = status;
  }
}

// The checklist sheet's own client. The ID is passed explicitly ("" when unset)
// so it can never fall back to the Work section's GOOGLE_SHEET_ID.
const createChecklistSheets = () => createSheetsClient({ spreadsheetId: process.env.DRAGONVALE_SHEET_ID || "" });

// "Kraka  &  Krummi " and "kraka & krummi" compare equal; so do ’ and '.
const nameKey = (name) => String(name ?? "").normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
const cellText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

// The import's reviewed names ("names"), plus the sheet's own: "sheet" (sheet name
// -> dragon name) and "sheetIgnore" (checkbox rows that are items, not dragons).
function loadChecklistFixes(file = FIXES_PATH) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // no file: no fixes
  }
  const pairs = (object) => Object.entries(object || {}).filter(([from, to]) => typeof from === "string" && typeof to === "string");
  return {
    names: new Map(pairs(data.names)),
    sheet: new Map(pairs(data.sheet)),
    ignore: new Set((Array.isArray(data.sheetIgnore) ? data.sheetIgnore : []).filter((name) => typeof name === "string").map(nameKey))
  };
}

const isHeader = (row) => [1, 2, 3, 4].every((n, i) => cellText(row[i]) === String(n)) && nameKey(row[4]) === "name";

// One tab's values (rows of A-E) and plain-checkbox flags for column A ->
// { blocks, rows: [{ row, name, value }] } (row is 1-based; value true/false).
function parseTab(values, checkboxes = []) {
  const rows = [];
  let blocks = 0;
  let inBlock = false;
  values.forEach((raw, index) => {
    const row = raw || [];
    if (isHeader(row)) {
      inBlock = true;
      blocks += 1;
      return;
    }
    const first = row[0];
    if (typeof first === "string" && first.trim()) {
      inBlock = false;
      return;
    }
    if (!inBlock) return;
    const name = cellText(row[4]);
    if (!name || !checkboxes[index]) return;
    if (first !== true && first !== false && first !== undefined && first !== "") return;
    rows.push({ row: index + 1, name, value: first === true });
  });
  return { blocks, rows };
}

// Dragons [{ id, name, alias }] -> name -> { dragon } | { ignored: true } | {}.
// Order: exact name, the sheet's reviewed names, the import's reviewed names,
// the same name ignoring case and spacing, then a wiki alias that only one dragon has.
function createMatcher(dragons, fixes) {
  const exact = new Map(dragons.map((dragon) => [dragon.name, dragon]));
  const unique = (pairs) => {
    const map = new Map();
    for (const [key, dragon] of pairs) {
      if (!key) continue;
      map.set(key, map.has(key) && map.get(key) !== dragon ? null : dragon);
    }
    return map;
  };
  const loose = unique(dragons.map((dragon) => [nameKey(dragon.name), dragon]));
  const aliases = unique(dragons.filter((dragon) => dragon.alias).map((dragon) => [nameKey(dragon.alias), dragon]));
  return (name) => {
    const key = nameKey(name);
    if (fixes.ignore.has(key)) return { ignored: true };
    const dragon = exact.get(name)
      || exact.get(fixes.sheet.get(name))
      || exact.get(fixes.names.get(name))
      || loose.get(key)
      || aliases.get(key);
    return dragon ? { dragon } : {};
  };
}

// Every tab except Rift Grid -> [{ title, blocks, rows }]. Three read calls.
async function readChecklist(sheets) {
  const all = await sheets.listTabs();
  const tabs = all.filter((tab) => !SKIP_TABS.has(tab.title.trim().toLowerCase()));
  const [values, checkboxes] = await Promise.all([
    sheets.readRanges(tabs.map((tab) => `${quoteTab(tab.title)}!A1:E${tab.rowCount}`)),
    sheets.columnACheckboxes(tabs)
  ]);
  return {
    skipped: all.filter((tab) => !tabs.includes(tab)).map((tab) => tab.title),
    tabs: tabs.map((tab, index) => ({ title: tab.title, ...parseTab(values[index] || [], checkboxes.get(tab.title) || []) }))
  };
}

const byName = (a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

// What a sync would write: { cells, summary, inSheetNotOwned }.
async function planChecklist({ database, sheets, userId, fixes }) {
  const [sheet, dragons, owned] = await Promise.all([
    readChecklist(sheets),
    database.query("SELECT id::text AS id, name, alias FROM dv_dragons"),
    database.query("SELECT dragon_id::text AS id FROM dv_owned WHERE user_id = $1", [userId])
  ]);
  const match = createMatcher(dragons.rows, fixes);
  const ownedIds = new Set(owned.rows.map((row) => row.id));
  const cells = [];
  const unmatched = new Map();
  const matched = new Set();
  const checkDragons = new Set();
  const uncheckDragons = new Set();
  const inSheetNotOwned = new Map();
  let rows = 0;
  let ignored = 0;
  let check = 0;
  let uncheck = 0;
  for (const tab of sheet.tabs) {
    for (const entry of tab.rows) {
      rows += 1;
      const found = match(entry.name);
      if (found.ignored) { ignored += 1; continue; }
      const place = `${tab.title} row ${entry.row}`;
      if (!found.dragon) {
        const list = unmatched.get(entry.name) || [];
        list.push(place);
        unmatched.set(entry.name, list);
        continue;
      }
      const { dragon } = found;
      matched.add(dragon.id);
      const want = ownedIds.has(dragon.id);
      if (entry.value && !want) inSheetNotOwned.set(dragon.id, dragon.name);
      if (entry.value === want) continue;
      cells.push({ range: `${quoteTab(tab.title)}!A${entry.row}`, value: want });
      if (want) { check += 1; checkDragons.add(dragon.name); } else { uncheck += 1; uncheckDragons.add(dragon.name); }
    }
  }
  const summary = {
    tabs: sheet.tabs.length,
    skippedTabs: sheet.skipped,
    tabsWithoutBlocks: sheet.tabs.filter((tab) => !tab.blocks).map((tab) => tab.title),
    rows,
    matchedRows: rows - ignored - [...unmatched.values()].reduce((n, list) => n + list.length, 0),
    dragons: matched.size,
    ignored,
    check,
    uncheck,
    checkDragons: [...checkDragons].sort(byName),
    uncheckDragons: [...uncheckDragons].sort(byName),
    unmatched: [...unmatched].sort(([a], [b]) => byName(a, b))
      .map(([name, places]) => ({ name, count: places.length, places: places.slice(0, SHOWN_PLACES) }))
  };
  return { cells, summary, inSheetNotOwned };
}

// The last line of defence: a write is only ever TRUE/FALSE into one column A cell.
function assertColumnA(cells) {
  for (const cell of cells) {
    if (!COLUMN_A_CELL.test(cell.range) || typeof cell.value !== "boolean") {
      throw new ChecklistError("The checklist sync refused to write outside column A. Nothing was changed.", 409);
    }
  }
}

async function assertOnlyUser(database, userId) {
  const { rows } = await database.query("SELECT id::text AS id FROM users ORDER BY id LIMIT 2");
  if (rows.length !== 1 || rows[0].id !== String(userId)) {
    throw new ChecklistError("The checklist sheet is linked to the hub's only user, and this hub has more than one.");
  }
}

// Google errors -> a plain message (never the key). A refused write usually means
// the sheet is shared as Viewer.
function explain(error, sheets) {
  if (!(error instanceof SheetsError)) return error;
  if (error.code === "forbidden") {
    const email = sheets.serviceAccountEmail?.();
    return new ChecklistError(`Google refused access to the checklist sheet. Share it with ${email || "the service account"} as Editor.`, 403);
  }
  if (error.code === "not_found") return new ChecklistError("Google couldn't find the checklist sheet. Check DRAGONVALE_SHEET_ID.", 404);
  if (error.code === "bad_key") return new ChecklistError(error.message, 409);
  return new ChecklistError("Google Sheets didn't answer. Try again in a minute.", 424);
}

function requireConfigured(sheets) {
  if (!sheets?.configured) {
    throw new ChecklistError("The checklist sheet isn't set up: DRAGONVALE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 are needed.", 409);
  }
}

async function loadState(database, userId) {
  const { rows } = await database.query(
    `SELECT confirmed_at, imported_at, last_sync_at, last_error, last_result FROM dv_sheet_state WHERE user_id = $1`,
    [userId]
  );
  return rows[0] || null;
}

async function saveState(database, userId, fields) {
  const keys = Object.keys(fields);
  const values = keys.map((key) => (key === "last_result" && fields[key] !== null ? JSON.stringify(fields[key]) : fields[key]));
  const columns = keys.map((key) => (key === "confirmed_at" ? "COALESCE(dv_sheet_state.confirmed_at, EXCLUDED.confirmed_at)" : `EXCLUDED.${key}`));
  await database.query(
    `INSERT INTO dv_sheet_state (user_id, ${keys.join(", ")}, updated_at) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(", ")}, NOW())
     ON CONFLICT (user_id) DO UPDATE SET ${keys.map((key, i) => `${key} = ${columns[i]}`).join(", ")}, updated_at = NOW()`,
    [userId, ...values]
  );
}

// The stored result: counts and unmatched names, not the long dragon lists.
const storedResult = ({ checkDragons, uncheckDragons, ...rest }) => rest;

async function withGoogle(sheets, fn) {
  try {
    return await fn();
  } catch (error) {
    throw explain(error, sheets);
  }
}

// A dry run: what a sync would write. Writes nothing anywhere.
async function previewChecklist({ database, sheets, userId, fixes = loadChecklistFixes() }) {
  requireConfigured(sheets);
  await assertOnlyUser(database, userId);
  const { summary } = await withGoogle(sheets, () => planChecklist({ database, sheets, userId, fixes }));
  return { dryRun: true, ...summary };
}

// A real sync. Before the first one is confirmed ({ confirm: true } after a
// preview) it refuses; an automatic sync ({ auto: true }) then just skips.
async function syncChecklist({ database, sheets, userId, confirm = false, auto = false, fixes = loadChecklistFixes() }) {
  requireConfigured(sheets);
  await assertOnlyUser(database, userId);
  const state = await loadState(database, userId);
  if (!state?.confirmed_at && !confirm) {
    if (auto) return { skipped: "not_confirmed" };
    throw Object.assign(new ChecklistError("Preview the first sync and confirm it before anything is written."), { notConfirmed: true });
  }
  const { cells, summary } = await withGoogle(sheets, () => planChecklist({ database, sheets, userId, fixes }));
  assertColumnA(cells);
  if (cells.length) await withGoogle(sheets, () => sheets.writeCells(cells, { raw: true }));
  await saveState(database, userId, { confirmed_at: new Date(), last_sync_at: new Date(), last_error: null, last_result: storedResult(summary) });
  return { dryRun: false, ...summary };
}

// Dragons ticked in column A that you don't own yet -> [{ id, name }]. Writes nothing.
async function previewImport({ database, sheets, userId, fixes = loadChecklistFixes() }) {
  requireConfigured(sheets);
  await assertOnlyUser(database, userId);
  const { inSheetNotOwned, summary } = await withGoogle(sheets, () => planChecklist({ database, sheets, userId, fixes }));
  return {
    dragons: [...inSheetNotOwned].map(([id, name]) => ({ id, name })).sort((a, b) => byName(a.name, b.name)),
    unmatched: summary.unmatched
  };
}

// Marks owned the previewed dragons that are still ticked in the sheet. Never un-owns.
async function applyImport({ database, sheets, userId, dragonIds, fixes = loadChecklistFixes() }) {
  requireConfigured(sheets);
  await assertOnlyUser(database, userId);
  const wanted = new Set((dragonIds || []).map(String));
  const { inSheetNotOwned } = await withGoogle(sheets, () => planChecklist({ database, sheets, userId, fixes }));
  const adding = [...inSheetNotOwned].filter(([id]) => wanted.has(id));
  await withTransaction(database, async (client) => {
    for (const [id] of adding) {
      await client.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [userId, id]);
    }
  });
  await saveState(database, userId, { imported_at: new Date() });
  return { added: adding.map(([, name]) => name).sort(byName) };
}

async function recordFailure(database, userId, error) {
  try {
    await saveState(database, userId, { last_error: String(error.message || error).slice(0, 500) });
  } catch {
    // the failure itself is reported to the caller
  }
}

// ---- One sync at a time per user; changes to owned dragons are debounced ----

const queues = new WeakMap();
const waiting = new WeakMap();

function perUser(map, database) {
  if (!map.has(database)) map.set(database, new Map());
  return map.get(database);
}

// Runs syncChecklist after any sync already running for this user. Rejects on failure
// (after saving the error for the settings page).
function queueChecklistSync(options) {
  const users = perUser(queues, options.database);
  const key = String(options.userId);
  const previous = users.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    try {
      return await syncChecklist(options);
    } catch (error) {
      if (!error.notConfirmed) await recordFailure(options.database, key, error);
      throw error;
    }
  });
  users.set(key, next);
  next.catch(() => {}).finally(() => { if (users.get(key) === next) users.delete(key); });
  return next;
}

// After owned dragons change: one automatic sync a few seconds after the last change.
// -> a promise of the result ({ error } on failure, never rejects), or null when off.
function scheduleChecklistSync({ delayMs = DEBOUNCE_MS, logger = console, ...options }) {
  if (!options.sheets?.configured) return null;
  const users = perUser(waiting, options.database);
  const key = String(options.userId);
  let entry = users.get(key);
  if (entry) {
    clearTimeout(entry.timer);
  } else {
    entry = {};
    entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    users.set(key, entry);
  }
  entry.timer = setTimeout(() => {
    users.delete(key);
    queueChecklistSync({ ...options, auto: true }).then(
      (result) => entry.resolve(result),
      (error) => {
        logger.error("DragonVale checklist sync failed:", error.message);
        entry.resolve({ error });
      }
    );
  }, delayMs);
  entry.timer.unref?.();
  return entry.promise;
}

module.exports = {
  ChecklistError,
  applyImport,
  assertColumnA,
  createChecklistSheets,
  createMatcher,
  loadChecklistFixes,
  loadState,
  nameKey,
  parseTab,
  planChecklist,
  previewChecklist,
  previewImport,
  queueChecklistSync,
  readChecklist,
  scheduleChecklistSync,
  syncChecklist
};
