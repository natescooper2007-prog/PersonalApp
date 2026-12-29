// API for Budget, mounted at /api/budget behind login (404 when the feature is off).
// Everything is the logged-in person's own: every query filters by req.user.id, ids from
// the URL are only ever looked up together with it (another person's id answers 404), and
// the tables' (user_id, id) foreign keys make cross-account links impossible.
// The CSV is read in memory and never stored. Claude gets only merchant keys, one amount
// each and the person's category names (core/budget-suggest.js), counted under "budget".
const express = require("express");
const { useClaude: defaultUseClaude } = require("../../core/claude-usage");
const { createSheetsClient } = require("../../core/google-sheets");
const { BudgetCsvError, FORMATS, formatById, readStatement } = require("../../core/budget-formats");
const { createBudgetSuggester } = require("../../core/budget-suggest");
const { bootstrapReport, ruleFlags } = require("../../core/budget-bootstrap");
const { rekey, staleRuleIds } = require("../../core/budget-rekey");
const layout = require("../../core/budget-layout");
const store = require("../../core/budget-store");
const { BudgetSyncError, createBudgetSync } = require("../../core/budget-sync");
const { obviousDefault } = require("../../core/budget-classify");

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseId(value) {
  return typeof value === "string" && /^[1-9]\d{0,17}$/.test(value) ? value : null;
}

function idValue(value, label) {
  const id = typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : parseId(value);
  if (!id) throw httpError(400, `Choose ${label}.`);
  return id;
}

function nameValue(value) {
  if (typeof value !== "string") throw httpError(400, "Enter a name for the category.");
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!name) throw httpError(400, "Enter a name for the category.");
  if (name.length > 60) throw httpError(400, "A category name must be 60 characters or fewer.");
  if (name.toLowerCase() === layout.EXCLUDED.toLowerCase()) throw httpError(400, "“Excluded” is taken: it's where transfers and payments go.");
  return name;
}

function accountNameValue(value) {
  if (typeof value !== "string") throw httpError(400, "Enter a name for the account.");
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!name) throw httpError(400, "Enter a name for the account.");
  if (name.length > 60) throw httpError(400, "An account name must be 60 characters or fewer.");
  if (/\d{5,}/.test(name)) throw httpError(400, "Leave account and card numbers out of the name.");
  return name;
}

// The Visa's Sub-description under the merchant, unless it's only a phone number or digits.
function shownLocation(text) {
  if (!text) return null;
  return (text.match(/\d/g) || []).length >= 7 || !/[a-z]{2}/i.test(text) ? null : text;
}

const formatInfo = (f) => ({ id: f.id, label: f.available ? f.label : `${f.label} (coming soon)`, available: f.available });

function transaction(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    location: shownLocation(row.location_text),
    date: row.local_date,
    description: row.description,
    merchantKey: row.merchant_key,
    bankKind: row.bank_kind,
    amountCents: row.amount_cents,
    eTransfer: row.e_transfer,
    bucket: row.bucket,
    excludedReason: row.excluded_reason,
    pairedId: row.paired_id || null,
    categoryId: row.category_id,
    classifiedBy: row.classified_by,
    needsCheck: row.needs_check,
    candidateIds: row.candidate_ids || [],
    conflictCategory: row.conflict_category,
    importId: row.import_id
  };
}

function createRouter({
  database,
  connections,
  suggester = createBudgetSuggester(),
  useClaude = defaultUseClaude,
  sheetsFor = null,
  createSheets = createSheetsClient
} = {}) {
  const router = express.Router();
  const db = () => {
    if (!database) throw httpError(503, "Database is unavailable.");
    return database;
  };

  // The person's own Budget sheet, or null (Budget works without one).
  const sheetClients = connections?.perUser ? connections.perUser("budget_sheet", (c) => createSheets({ spreadsheetId: c.config.sheetId })) : null;
  const clientFor = sheetsFor || (async (userId) => (sheetClients ? sheetClients(userId) : null));
  async function sheetConfig(userId) {
    const connection = connections?.get ? await connections.get(userId, "budget_sheet") : null;
    if (!connection) return null;
    return { startMonth: MONTH.test(connection.config?.startMonth || "") ? connection.config.startMonth : null };
  }
  const budgetSync = database ? createBudgetSync({ database, sheetsFor: clientFor }) : null;

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  // Every route: the defaults exist before anything is read.
  // First use, and keys from an older version of the key rules brought up to date (rules follow).
  async function ready(req) {
    await store.ensureSetup(db(), req.user.id);
    await rekey(db(), req.user.id);
    return req.user.id;
  }

  async function ownTransaction(userId, id) {
    const clean = parseId(id);
    if (!clean) throw httpError(404, "That transaction isn't in your budget.");
    const { rows } = await db().query(`SELECT ${store.TX_COLUMNS} FROM budget_transactions t WHERE t.user_id = $1 AND t.id = $2`, [userId, clean]);
    if (!rows[0]) throw httpError(404, "That transaction isn't in your budget.");
    return rows[0];
  }
  async function ownCategory(userId, id) {
    const clean = idValue(id, "a category");
    const { rows } = await db().query(
      "SELECT id::text AS id, name, necessary, position, default_key FROM budget_categories WHERE user_id = $1 AND id = $2", [userId, clean]);
    if (!rows[0]) throw httpError(404, "That category isn't one of yours.");
    return rows[0];
  }
  async function ownAccount(userId, id) {
    const clean = typeof id === "number" ? idValue(id, "an account") : parseId(id);
    const { rows } = clean
      ? await db().query("SELECT id::text AS id, name, format, last4 FROM budget_accounts WHERE user_id = $1 AND id = $2", [userId, clean])
      : { rows: [] };
    if (!rows[0]) throw httpError(404, "That account isn't one of yours.");
    return rows[0];
  }
  async function accountsOf(userId) {
    const { rows } = await db().query(
      `SELECT a.id::text AS id, a.name, a.format, a.last4,
         (SELECT COUNT(*)::int FROM budget_transactions t WHERE t.user_id = a.user_id AND t.account_id = a.id) AS transactions
       FROM budget_accounts a WHERE a.user_id = $1 ORDER BY a.created_at, a.id`, [userId]);
    return rows.map((a) => ({ id: a.id, name: a.name, format: a.format, formatLabel: formatById(a.format)?.label || a.format, last4: a.last4, transactions: a.transactions }));
  }
  // ?account=<id> on the page: one of the person's accounts, or all of them (null).
  async function accountFilter(req, userId) {
    const value = req.query.account;
    if (value === undefined || value === "" || value === "all") return null;
    return (await ownAccount(userId, String(value))).id;
  }

  async function ownCategoryParam(userId, id) {
    if (!parseId(id)) throw httpError(404, "That category isn't one of yours.");
    return ownCategory(userId, id);
  }

  // ---- The page ----

  router.get("/", route(async (req, res) => {
    const userId = await ready(req);
    const accountId = await accountFilter(req, userId);
    const categories = await store.categoriesOf(db(), userId);
    // $N::bigint IS NULL = all accounts.
    const { rows: monthRows } = await db().query(
      `SELECT DISTINCT to_char(local_date, 'YYYY-MM') AS month FROM budget_transactions
       WHERE user_id = $1 AND ($2::bigint IS NULL OR account_id = $2) ORDER BY month DESC`, [userId, accountId]);
    const months = monthRows.map((row) => row.month);
    const wanted = typeof req.query.month === "string" && MONTH.test(req.query.month) ? req.query.month : null;
    const month = wanted || months[0] || req.today().date.slice(0, 7);
    const { rows: inMonth } = await db().query(
      `SELECT ${store.TX_COLUMNS} FROM budget_transactions t
       WHERE t.user_id = $1 AND t.local_date >= $2::date AND t.local_date < ($2::date + INTERVAL '1 month')
         AND ($3::bigint IS NULL OR t.account_id = $3)
       ORDER BY t.local_date DESC, t.id DESC`, [userId, `${month}-01`, accountId]);
    const { rows: open } = await db().query(
      `SELECT ${store.TX_COLUMNS} FROM budget_transactions t
       WHERE t.user_id = $1 AND ($2::bigint IS NULL OR t.account_id = $2) AND (
         (t.bucket = 'purchase' AND t.category_id IS NULL) OR t.needs_check OR t.conflict_category IS NOT NULL)
       ORDER BY t.local_date DESC, t.id DESC`, [userId, accountId]);
    const { rows: suggestions } = await db().query(
      "SELECT merchant_key, category_id::text AS category_id, certain FROM budget_suggestions WHERE user_id = $1", [userId]);
    const suggestionOf = new Map(suggestions.map((row) => [row.merchant_key, row]));
    const { rows: [latest] } = await db().query(
      `SELECT i.id::text AS id, i.created_at, i.added, i.duplicates, i.excluded,
         (SELECT COUNT(*)::int FROM budget_transactions t WHERE t.user_id = i.user_id AND t.import_id = i.id
            AND t.e_transfer AND t.bucket = 'purchase' AND t.category_id IS NULL) AS open_e_transfers
       FROM budget_imports i WHERE i.user_id = $1 AND ($2::bigint IS NULL OR i.account_id = $2)
       ORDER BY i.created_at DESC, i.id DESC LIMIT 1`, [userId, accountId]);

    const totals = new Map(categories.map((c) => [c.id, { total: 0, transactions: [] }]));
    let necessary = 0;
    let unnecessary = 0;
    let unclassified = 0;
    const excluded = [];
    const reversed = []; // holds and their reversals: hidden by default
    for (const row of inMonth) {
      if (row.bucket === "excluded") {
        (row.excluded_reason === "reversed" ? reversed : excluded).push(transaction(row));
        continue;
      }
      if (!row.category_id) {
        unclassified += row.amount_cents;
        continue;
      }
      const entry = totals.get(row.category_id);
      entry.total += row.amount_cents;
      entry.transactions.push(transaction(row));
      if (categories.find((c) => c.id === row.category_id).necessary) necessary += row.amount_cents;
      else unnecessary += row.amount_cents;
    }

    // To classify: grouped by merchant key (classify each merchant once); rows with no
    // merchant (e-transfers, blank withdrawals) one by one.
    const groups = new Map();
    const single = [];
    for (const row of open.filter((r) => r.bucket === "purchase" && !r.category_id)) {
      if (!row.merchant_key) {
        single.push(transaction(row));
        continue;
      }
      const group = groups.get(row.merchant_key) || { merchantKey: row.merchant_key, count: 0, totalCents: 0, transactions: [], candidateIds: new Set() };
      group.count += 1;
      group.totalCents += row.amount_cents;
      group.transactions.push(transaction(row));
      for (const id of row.candidate_ids || []) group.candidateIds.add(id);
      groups.set(row.merchant_key, group);
    }
    const known = new Set(categories.map((c) => c.id));
    const toClassify = [...groups.values()].sort((a, b) => b.count - a.count || a.merchantKey.localeCompare(b.merchantKey)).map((group) => {
      const suggestion = suggestionOf.get(group.merchantKey);
      return {
        ...group,
        candidateIds: [...group.candidateIds].filter((id) => known.has(id)),
        suggestion: suggestion && known.has(suggestion.category_id) ? { categoryId: suggestion.category_id, certain: suggestion.certain } : null
      };
    });
    const settings = await store.settingsOf(db(), userId);
    const sheet = await sheetConfig(userId);
    res.json({
      month,
      months,
      account: accountId,
      accounts: await accountsOf(userId),
      formats: FORMATS.map(formatInfo),
      categories: categories.map((c) => ({
        id: c.id, name: c.name, necessary: c.necessary, builtIn: Boolean(c.default_key),
        totalCents: totals.get(c.id).total, transactions: totals.get(c.id).transactions
      })),
      totals: { necessaryCents: necessary, unnecessaryCents: unnecessary, totalCents: necessary + unnecessary, unclassifiedCents: unclassified },
      excluded,
      reversed,
      toClassify,
      toClassifySingle: single,
      toClassifyCount: open.filter((r) => r.bucket === "purchase" && !r.category_id).length,
      checkThese: open.filter((r) => r.needs_check).map(transaction),
      conflicts: open.filter((r) => r.conflict_category).map(transaction),
      latestImport: latest ? { id: latest.id, createdAt: latest.created_at, added: latest.added, duplicates: latest.duplicates, excluded: latest.excluded, openETransfers: latest.open_e_transfers } : null,
      settings: { autoExcludeETransfers: settings.auto_exclude_e_transfers },
      sheet: sheet ? {
        connected: true,
        startMonth: sheet.startMonth,
        firstWriteConfirmed: Boolean(settings.first_write_confirmed_at),
        lastSyncedAt: settings.last_synced_at,
        lastError: settings.last_sync_error,
        bootstrapSaved: Boolean(settings.bootstrap_saved_at)
      } : { connected: false },
      suggestionsOn: Boolean(suggester)
    });
  }));

  router.put("/settings", route(async (req, res) => {
    const userId = await ready(req);
    const value = req.body?.autoExcludeETransfers;
    if (typeof value !== "boolean") throw httpError(400, "Choose on or off.");
    await db().query("UPDATE budget_settings SET auto_exclude_e_transfers = $2 WHERE user_id = $1", [userId, value]);
    res.json({ autoExcludeETransfers: value });
  }));

  // ---- Imports ----

  router.post("/imports", express.text({ type: ["text/csv", "text/plain", "application/vnd.ms-excel", "application/octet-stream"], limit: "3mb" }), route(async (req, res) => {
    const userId = await ready(req);
    if (req.query.account === undefined || req.query.account === "") throw httpError(400, "Choose the account this file is from.");
    const account = await ownAccount(userId, String(req.query.account));
    if (typeof req.body !== "string" || !req.body.trim()) throw httpError(400, "Choose a CSV file to upload.");
    let statement;
    try {
      statement = readStatement(req.body, { expect: { format: account.format, accountName: account.name } });
    } catch (error) {
      if (error instanceof BudgetCsvError) throw httpError(400, error.message);
      throw error;
    }
    const settings = await store.settingsOf(db(), userId);
    const result = await store.importStatement(db(), userId, statement, { autoExcludeETransfers: settings.auto_exclude_e_transfers, account });
    const suggested = result.ids.length
      ? await store.suggest(db(), userId, { suggester, useClaude, ids: result.ids })
      : { asked: 0, applied: 0, error: null };
    const { rows: [counts] } = await db().query(
      `SELECT COUNT(*) FILTER (WHERE bucket = 'purchase' AND category_id IS NULL)::int AS open,
              COUNT(*) FILTER (WHERE classified_by IN ('rule', 'obvious'))::int AS sorted
       FROM budget_transactions WHERE user_id = $1 AND id = ANY($2::bigint[])`, [userId, result.ids]);
    res.status(201).json({
      import: {
        id: result.importId, read: result.read, added: result.added, duplicates: result.duplicates, excluded: result.excluded,
        sorted: counts.sorted, suggested: suggested.applied, toClassify: counts.open,
        reversed: result.reversed, rekeyed: result.rekeyed, ignored: statement.ignored, pending: statement.pending,
        skipped: statement.skipped.length, unknownLabels: statement.unknownLabels,
        account: { id: account.id, name: account.name }, cardWarning: result.cardWarning, last4Set: result.last4Set
      },
      suggestionsError: suggested.error || null
    });
  }));

  router.get("/imports", route(async (req, res) => {
    const userId = await ready(req);
    const { rows } = await db().query(
      `SELECT id::text AS id, account_id::text AS account_id, format, rows_read, added, duplicates, excluded,
         first_date::text AS first_date, last_date::text AS last_date, created_at
       FROM budget_imports WHERE user_id = $1 ORDER BY created_at DESC, id DESC`, [userId]);
    res.json({ imports: rows });
  }));

  // ---- Accounts (each upload comes from one) ----

  router.get("/accounts", route(async (req, res) => {
    const userId = await ready(req);
    res.json({ accounts: await accountsOf(userId), formats: FORMATS.map(formatInfo) });
  }));

  // { name, format }. last4 isn't entered: it's read from the first upload.
  router.post("/accounts", route(async (req, res) => {
    const userId = await ready(req);
    const name = accountNameValue(req.body?.name);
    const format = typeof req.body?.format === "string" ? formatById(req.body.format) : null;
    if (!format || format.id !== req.body.format) throw httpError(400, "Choose the kind of export this account gives.");
    if (!format.available) throw httpError(400, `${format.label} exports aren't supported yet.`);
    const { rows } = await db().query(
      `INSERT INTO budget_accounts (user_id, name, format) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING id::text AS id, name, format, last4`, [userId, name, format.id]);
    if (!rows[0]) throw httpError(409, `You already have an account called “${name}”.`);
    res.status(201).json({ account: { ...rows[0], formatLabel: format.label, transactions: 0 } });
  }));

  // Renaming only: the format is fixed once rows are in it.
  router.patch("/accounts/:id", route(async (req, res) => {
    const userId = await ready(req);
    const account = await ownAccount(userId, req.params.id);
    const name = accountNameValue(req.body?.name);
    try {
      await db().query("UPDATE budget_accounts SET name = $3 WHERE user_id = $1 AND id = $2", [userId, account.id, name]);
    } catch (error) {
      if (error.code === "23505") throw httpError(409, `You already have an account called “${name}”.`);
      throw error;
    }
    res.json({ account: { id: account.id, name, format: account.format, last4: account.last4 } });
  }));

  // "Exclude all e-transfers in this import" (only ones not classified yet).
  router.post("/imports/:id/exclude-e-transfers", route(async (req, res) => {
    const userId = await ready(req);
    const id = parseId(req.params.id);
    const found = id && (await db().query("SELECT 1 FROM budget_imports WHERE user_id = $1 AND id = $2", [userId, id])).rows[0];
    if (!found) throw httpError(404, "That import isn't in your budget.");
    const { rowCount } = await db().query(
      `UPDATE budget_transactions SET bucket = 'excluded', excluded_reason = 'e_transfer', classified_by = 'manual',
         category_changed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND import_id = $2 AND e_transfer AND bucket = 'purchase' AND category_id IS NULL`, [userId, id]);
    res.json({ excluded: rowCount });
  }));

  // ---- Classifying ----

  // { categoryId, scope: "one" | "always" }: "always" remembers the merchant.
  router.post("/transactions/:id/category", route(async (req, res) => {
    const userId = await ready(req);
    const row = await ownTransaction(userId, req.params.id);
    const category = await ownCategory(userId, req.body?.categoryId);
    const scope = req.body?.scope === "always" ? "always" : req.body?.scope === "one" ? "one" : null;
    if (!scope) throw httpError(400, "Choose “Just this” or “Always”.");
    let moved = 1;
    if (scope === "always") {
      if (!row.merchant_key) throw httpError(400, "This one has no merchant to remember. Use “Just this”.");
      if (row.bucket !== "purchase") await store.setOne(db(), userId, row.id, category.id);
      moved = await store.applyAlways(db(), userId, row.merchant_key, category.id, { changedId: row.id, changedBy: "rule" });
    } else {
      await store.setOne(db(), userId, row.id, category.id);
    }
    res.json({ moved });
  }));

  // { excluded: true | false }: into Excluded (not counted) or back to To classify.
  router.post("/transactions/:id/exclude", route(async (req, res) => {
    const userId = await ready(req);
    const row = await ownTransaction(userId, req.params.id);
    if (typeof req.body?.excluded !== "boolean") throw httpError(400, "Choose exclude or include.");
    await store.setExcluded(db(), userId, row.id, req.body.excluded);
    res.json({ ok: true });
  }));

  // Check these: "Looks right" makes the suggestion the merchant's rule.
  router.post("/transactions/:id/confirm", route(async (req, res) => {
    const userId = await ready(req);
    const row = await ownTransaction(userId, req.params.id);
    if (!row.needs_check || !row.category_id) throw httpError(409, "There's nothing to confirm on this one.");
    const moved = row.merchant_key
      ? await store.applyAlways(db(), userId, row.merchant_key, row.category_id, { changedId: row.id })
      : await store.setOne(db(), userId, row.id, row.category_id);
    res.json({ moved });
  }));

  // A conflict: { use: "app" | "sheet" }.
  router.post("/transactions/:id/conflict", route(async (req, res) => {
    const userId = await ready(req);
    const row = await ownTransaction(userId, req.params.id);
    if (!row.conflict_category) throw httpError(409, "This one has no conflict.");
    const use = req.body?.use;
    if (use !== "app" && use !== "sheet") throw httpError(400, "Choose the app's category or the sheet's.");
    if (use === "sheet") {
      const sheetValue = row.conflict_category;
      if (sheetValue.trim().toLowerCase() === layout.EXCLUDED.toLowerCase()) await store.setExcluded(db(), userId, row.id, true, { by: "sheet" });
      else {
        const categories = await store.categoriesOf(db(), userId);
        const target = categories.find((c) => c.name.trim().toLowerCase() === sheetValue.trim().toLowerCase());
        if (!target) throw httpError(409, `“${sheetValue}” isn't one of your categories. Add it first, or keep the app's.`);
        if (row.merchant_key) await store.applyAlways(db(), userId, row.merchant_key, target.id, { source: "sheet", changedId: row.id, changedBy: "sheet" });
        else await store.setOne(db(), userId, row.id, target.id, { by: "sheet" });
      }
      await db().query("UPDATE budget_transactions SET conflict_category = NULL, sheet_category = $3 WHERE user_id = $1 AND id = $2", [userId, row.id, sheetValue]);
    } else {
      // The app's value is written to the sheet at the next sync.
      await db().query(
        `UPDATE budget_transactions SET sheet_category = conflict_category, conflict_category = NULL,
           category_changed_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND id = $2`, [userId, row.id]);
    }
    res.json({ ok: true });
  }));

  // To classify: a whole merchant at once (= "always").
  router.post("/merchants/classify", route(async (req, res) => {
    const userId = await ready(req);
    const key = typeof req.body?.merchantKey === "string" ? req.body.merchantKey : "";
    const category = await ownCategory(userId, req.body?.categoryId);
    const { rows } = await db().query("SELECT 1 FROM budget_transactions WHERE user_id = $1 AND merchant_key = $2 AND merchant_key <> '' LIMIT 1", [userId, key]);
    if (!rows.length) throw httpError(404, "That merchant isn't in your budget.");
    const moved = await store.applyAlways(db(), userId, key, category.id);
    res.json({ moved });
  }));

  // Ask Claude about merchants still to classify (suggestions only, within the limits).
  router.post("/suggestions", route(async (req, res) => {
    const userId = await ready(req);
    if (!suggester) throw httpError(503, "Claude isn't set up on the server (ANTHROPIC_API_KEY and ANTHROPIC_MODEL).");
    const result = await store.suggest(db(), userId, { suggester, useClaude });
    if (result.error) throw httpError(502, result.error);
    res.json(result);
  }));

  // ---- Categories ----

  router.get("/categories", route(async (req, res) => {
    const userId = await ready(req);
    res.json({ categories: (await store.categoriesOf(db(), userId)).map((c) => ({ id: c.id, name: c.name, necessary: c.necessary, builtIn: Boolean(c.default_key) })) });
  }));

  // New ones go at the end (the sheet's column order).
  router.post("/categories", route(async (req, res) => {
    const userId = await ready(req);
    const name = nameValue(req.body?.name);
    if (typeof req.body?.necessary !== "boolean") throw httpError(400, "Choose Necessary or Unnecessary.");
    const { rows } = await db().query(
      `INSERT INTO budget_categories (user_id, name, necessary, position)
       SELECT $1, $2, $3, COALESCE(MAX(position), 0) + 1 FROM budget_categories WHERE user_id = $1
       ON CONFLICT DO NOTHING RETURNING id::text AS id, name, necessary`, [userId, name, req.body.necessary]);
    if (!rows[0]) throw httpError(409, `You already have a category called “${name}”.`);
    res.status(201).json({ category: rows[0] });
  }));

  // Renaming makes it your own (the obvious-merchants list stops using it).
  router.patch("/categories/:id", route(async (req, res) => {
    const userId = await ready(req);
    const category = await ownCategoryParam(userId, req.params.id);
    const name = req.body?.name === undefined ? category.name : nameValue(req.body.name);
    const necessary = req.body?.necessary === undefined ? category.necessary : req.body.necessary;
    if (typeof necessary !== "boolean") throw httpError(400, "Choose Necessary or Unnecessary.");
    const renamed = name !== category.name;
    try {
      await db().query(
        `UPDATE budget_categories SET name = $3, necessary = $4, default_key = CASE WHEN $5 THEN NULL ELSE default_key END
         WHERE user_id = $1 AND id = $2`, [userId, category.id, name, necessary, renamed]);
    } catch (error) {
      if (error.code === "23505") throw httpError(409, `You already have a category called “${name}”.`);
      throw error;
    }
    // Its rows show the new name or kind in the sheet at the next sync.
    await db().query("UPDATE budget_transactions SET updated_at = NOW() WHERE user_id = $1 AND category_id = $2", [userId, category.id]);
    res.json({ category: { id: category.id, name, necessary } });
  }));

  // Its purchases go back to To classify; its rules go.
  router.delete("/categories/:id", route(async (req, res) => {
    const userId = await ready(req);
    const category = await ownCategoryParam(userId, req.params.id);
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      const { rowCount } = await client.query(
        `UPDATE budget_transactions SET category_id = NULL, classified_by = NULL, needs_check = FALSE,
           category_changed_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND category_id = $2`, [userId, category.id]);
      await client.query("DELETE FROM budget_categories WHERE user_id = $1 AND id = $2", [userId, category.id]);
      await client.query("COMMIT");
      res.json({ toClassify: rowCount });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }));

  // ---- Rules ----

  router.get("/rules", route(async (req, res) => {
    const userId = await ready(req);
    const { rows } = await db().query(
      `SELECT r.id::text AS id, r.merchant_key, r.category_id::text AS category_id, r.source, r.updated_at,
         (SELECT COUNT(*)::int FROM budget_transactions t WHERE t.user_id = r.user_id AND t.merchant_key = r.merchant_key) AS transactions
       FROM merchant_rules r WHERE r.user_id = $1 ORDER BY r.merchant_key`, [userId]);
    const stale = await staleRuleIds(db(), userId);
    res.json({
      rules: rows.map((r) => ({ id: r.id, merchantKey: r.merchant_key, categoryId: r.category_id, source: r.source, updatedAt: r.updated_at, transactions: r.transactions, obvious: Boolean(obviousDefault(r.merchant_key)), stale: stale.has(r.id) })),
      categories: (await store.categoriesOf(db(), userId)).map((c) => ({ id: c.id, name: c.name, necessary: c.necessary }))
    });
  }));

  async function ownRule(userId, id) {
    const clean = parseId(id);
    const { rows } = clean ? await db().query("SELECT id::text AS id, merchant_key FROM merchant_rules WHERE user_id = $1 AND id = $2", [userId, clean]) : { rows: [] };
    if (!rows[0]) throw httpError(404, "That rule isn't one of yours.");
    return rows[0];
  }

  router.patch("/rules/:id", route(async (req, res) => {
    const userId = await ready(req);
    const rule = await ownRule(userId, req.params.id);
    const category = await ownCategory(userId, req.body?.categoryId);
    const moved = await store.applyAlways(db(), userId, rule.merchant_key, category.id);
    res.json({ moved });
  }));

  router.delete("/rules/:id", route(async (req, res) => {
    const userId = await ready(req);
    const rule = await ownRule(userId, req.params.id);
    await db().query("DELETE FROM merchant_rules WHERE user_id = $1 AND id = $2", [userId, rule.id]);
    await store.resortKey(db(), userId, rule.merchant_key);
    res.status(204).end();
  }));

  // ---- Bootstrap from a month tab filled in by hand (read only; saved only on Save) ----

  async function bootstrapInput(userId) {
    const config = await sheetConfig(userId);
    const sheets = await clientFor(userId);
    if (!config || !sheets) throw httpError(409, "Connect your Budget sheet in Settings → Connections first.");
    if (!config.startMonth) throw httpError(409, "Set the first month in the sheet in Settings → Connections.");
    let tabs;
    try {
      tabs = await sheets.listTabs();
    } catch (error) {
      throw httpError(502, "Your Budget sheet couldn't be read. Check that it's shared with the service account.");
    }
    const tabFor = layout.monthTabs([config.startMonth], { startMonth: config.startMonth, existingTitles: tabs.map((t) => t.title) });
    const title = tabFor.get(config.startMonth);
    const tab = tabs.find((t) => t.title === title);
    if (!tab) throw httpError(404, `Your sheet has no tab for ${layout.monthLabel(config.startMonth)} to learn from.`);
    // The months that tab covers, from the first sheet month on.
    const covered = [];
    for (let month = config.startMonth, n = 0; n < 24; month = layout.nextMonth(month), n += 1) {
      if (layout.monthTabs([month], { startMonth: config.startMonth, existingTitles: tabs.map((t) => t.title) }).get(month) === tab.title) covered.push(month);
    }
    const values = await sheets.readRange(`'${tab.title.replace(/'/g, "''")}'!A1:Z500`);
    const columns = layout.readMonthTab(values);
    const { rows } = await db().query(
      `SELECT ${store.TX_COLUMNS} FROM budget_transactions t
       WHERE t.user_id = $1 AND t.bucket = 'purchase' AND to_char(t.local_date, 'YYYY-MM') = ANY($2::text[])
       ORDER BY t.local_date, t.id`, [userId, covered]);
    const categories = await store.categoriesOf(db(), userId);
    const rules = await store.rulesOf(db(), userId);
    const report = bootstrapReport({
      transactions: rows.map((r) => ({ id: r.id, accountId: r.account_id, merchantKey: r.merchant_key, amountCents: r.amount_cents, date: r.local_date, description: r.description, classifiedBy: r.classified_by })),
      columns,
      categories,
      rules
    });
    return { report, title: tab.title, months: covered, categories, accounts: await accountsOf(userId) };
  }

  router.get("/bootstrap", route(async (req, res) => {
    const userId = await ready(req);
    const { report, title, months, categories, accounts } = await bootstrapInput(userId);
    const name = new Map(categories.map((c) => [c.id, c.name]));
    // Purchases from every account; the account is shown when there's more than one.
    const accountName = new Map(accounts.length > 1 ? accounts.map((a) => [a.id, a.name]) : []);
    const row = (t) => ({ id: t.id, date: t.date, description: t.description, merchantKey: t.merchantKey, amountCents: t.amountCents, account: accountName.get(t.accountId) || null });
    res.json({
      tab: title,
      months: months.map(layout.monthLabel),
      matched: report.matched.map((t) => ({ ...row(t), category: name.get(t.categoryId) })),
      ambiguous: report.ambiguous.map((t) => ({ ...row(t), candidates: t.candidates.map((id) => name.get(id)).filter(Boolean), reason: t.reason })),
      unmatched: report.unmatched.map((t) => ({ ...row(t), note: t.note })),
      tabOnly: report.tabOnly,
      otherColumns: report.otherColumns,
      // Rules that start unticked, with the reason: one that disagrees with the obvious-merchants
      // list, or a merchant with other purchases in these months that aren't in the tab, unless
      // the obvious list puts it in the same category.
      rules: report.rules.map((r) => ({
        merchantKey: r.merchantKey, category: name.get(r.categoryId), missing: r.missing, ...ruleFlags(r, categories, obviousDefault)
      }))
    });
  }));

  router.post("/bootstrap/save", route(async (req, res) => {
    const userId = await ready(req);
    if (req.body?.confirm !== true) throw httpError(400, "Review the report, then save.");
    const { report } = await bootstrapInput(userId);
    // Rules the person unticked aren't saved, and their matches stay as they are.
    const skip = new Set(Array.isArray(req.body?.skip) ? req.body.skip.filter((k) => typeof k === "string") : []);
    report.rules = report.rules.filter((rule) => !skip.has(rule.merchantKey));
    report.matched = report.matched.filter((t) => !skip.has(t.merchantKey));
    let moved = 0;
    for (const rule of report.rules) {
      moved += await store.applyAlways(db(), userId, rule.merchantKey, rule.categoryId, { source: "bootstrap" });
    }
    await db().query(
      "UPDATE budget_transactions SET classified_by = 'bootstrap' WHERE user_id = $1 AND id = ANY($2::bigint[]) AND classified_by = 'rule'",
      [userId, report.matched.map((t) => t.id)]);
    // Matches with no merchant (e-transfers) are set one by one.
    for (const t of report.matched.filter((m) => !m.merchantKey && m.classifiedBy !== "manual")) {
      await store.setOne(db(), userId, t.id, t.categoryId, { by: "bootstrap" });
      moved += 1;
    }
    for (const t of report.ambiguous) {
      await db().query(
        `UPDATE budget_transactions SET candidate_ids = $3::bigint[] WHERE user_id = $1 AND id = $2 AND category_id IS NULL`,
        [userId, t.id, t.candidates]);
    }
    await db().query("UPDATE budget_settings SET bootstrap_saved_at = NOW() WHERE user_id = $1", [userId]);
    res.json({ rules: report.rules.length, moved, ambiguous: report.ambiguous.length });
  }));

  // ---- Google Sheet ----

  async function runSync(req, options) {
    const userId = await ready(req);
    const config = await sheetConfig(userId);
    if (!config) throw httpError(409, "Connect your Budget sheet in Settings → Connections first.");
    if (!config.startMonth) throw httpError(409, "Set the first month in the sheet in Settings → Connections.");
    try {
      return await budgetSync.sync({ userId, startMonth: config.startMonth, today: req.today().date, ...options });
    } catch (error) {
      if (error instanceof BudgetSyncError) throw httpError(error.status, error.message);
      throw error;
    }
  }

  router.get("/sheet/preview", route(async (req, res) => {
    res.json(await runSync(req, { previewOnly: true }));
  }));

  // { confirm, include: [tab titles ticked] }. The first time, without confirm, only previews.
  router.post("/sheet/sync", route(async (req, res) => {
    const include = Array.isArray(req.body?.include) ? req.body.include.filter((t) => typeof t === "string").slice(0, 50) : [];
    res.json(await runSync(req, { confirm: req.body?.confirm === true, include }));
  }));

  return router;
}

module.exports = { createRouter };
