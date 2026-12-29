// Budget <-> the person's own Google Sheet (their budget_sheet connection; the service
// account must be an Editor). Only that sheet is read or written.
//   Transactions tab  the full log, two-way for Category only: a category changed in the
//                     sheet comes into the app (and becomes the merchant's rule); rows are
//                     never deleted (a row deleted in the sheet comes back); rows typed by
//                     hand (no App ID) are left alone and reported.
//   month tabs        generated from the log (core/budget-layout.js), from the first sheet
//                     month on. Hand edits there are overwritten, after a backup.
// Safety: before the app's first write to a tab that already has data, the tab is copied as
// "<name> (backup)"; a tab the app wrote that was since edited by hand is copied again
// ("<name> (backup 2026-12-29)"). A tab with data the app never wrote (like "August
// September") is written only if the person ticks it in the preview. The very first sync is
// a preview that has to be confirmed.
// Conflicts (a category changed in the sheet and in the app since the last sync): neither
// wins; the row is listed with both values for the person to choose, and that sheet cell is
// left as it is until then.
const { quoteTab, SheetsError } = require("./google-sheets");
const layout = require("./budget-layout");
const { applyAlways, categoriesOf, setExcluded, setOne, TX_COLUMNS } = require("./budget-store");

const LOG_WIDTH = layout.LOG_HEADER.length;

class BudgetSyncError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "BudgetSyncError";
    this.status = status;
  }
}

function sheetsMessage(error) {
  if (!(error instanceof SheetsError)) return null;
  if (error.code === "not_configured") return "The server has no Google service account, so sheets can't be used yet.";
  if (error.code === "forbidden" || error.status === 403) return "The app can't edit your Budget sheet. Share it with the service account as an Editor (Settings → Connections).";
  if (error.code === "not_found" || error.status === 404) return "Your Budget sheet couldn't be found. Check the link in Settings → Connections.";
  return "Google Sheets didn't answer. Try again in a minute.";
}

// One sync at a time per person.
const queues = new Map();
function serialize(userId, run) {
  const key = String(userId);
  const previous = queues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(run);
  queues.set(key, next.finally(() => { if (queues.get(key) === next) queues.delete(key); }));
  return next;
}

function backupTitle(title, existing, today) {
  const taken = new Set(existing.map((t) => t.toLowerCase()));
  const first = `${title} (backup)`;
  if (!taken.has(first.toLowerCase())) return first;
  const dated = `${title} (backup ${today})`;
  if (!taken.has(dated.toLowerCase())) return dated;
  for (let n = 2; ; n += 1) if (!taken.has(`${dated} ${n}`.toLowerCase())) return `${dated} ${n}`;
}

const nameKey = (name) => String(name ?? "").trim().toLowerCase();

// Everything the sync would do, without writing. -> plan (also the preview).
async function buildPlan(db, sheets, userId, { startMonth, today }) {
  const settings = (await db.query("SELECT * FROM budget_settings WHERE user_id = $1", [userId])).rows[0];
  const categories = await categoriesOf(db, userId);
  const startDate = `${startMonth}-01`;
  const { rows: transactions } = await db.query(
    // (A hold and its reversal never go to the sheet, unless one was written there before.)
    `SELECT ${TX_COLUMNS} FROM budget_transactions t WHERE t.user_id = $1 AND t.local_date >= $2::date
       AND (t.excluded_reason IS DISTINCT FROM 'reversed' OR t.synced_at IS NOT NULL)
     ORDER BY t.local_date, t.id`, [userId, startDate]);
  const tabs = await sheets.listTabs();
  const titles = tabs.map((tab) => tab.title);
  const tabByTitle = new Map(tabs.map((tab) => [tab.title.toLowerCase(), tab]));
  const written = settings.written || {};
  const consented = new Set(settings.consented || []);

  // Month tabs: purchases with a category, by the tab their month goes to.
  const months = [...new Set(transactions.map((t) => layout.monthOf(t.local_date)))];
  const tabFor = layout.monthTabs(months, { startMonth, existingTitles: titles });
  const groups = new Map();
  for (const [month, title] of tabFor) {
    const group = groups.get(title) || { title, months: [], rows: [], unclassified: 0 };
    group.months.push(month);
    groups.set(title, group);
  }
  for (const t of transactions) {
    const title = tabFor.get(layout.monthOf(t.local_date));
    if (!title || t.bucket !== "purchase") continue;
    if (t.category_id) groups.get(title).rows.push({ categoryId: t.category_id, amountCents: t.amount_cents });
    else groups.get(title).unclassified += 1;
  }

  const logTab = tabByTitle.get(layout.LOG_TAB.toLowerCase()) || null;
  const existingMonthTabs = [...groups.values()].map((g) => tabByTitle.get(g.title.toLowerCase())).filter(Boolean);
  const reads = await sheets.readFormulas([
    ...(logTab ? [`${quoteTab(logTab.title)}!A1:${String.fromCharCode(64 + LOG_WIDTH)}${Math.max(logTab.rowCount, 1)}`] : []),
    ...existingMonthTabs.map((tab) => quoteTab(tab.title))
  ]);
  const logValues = logTab ? reads[0] : [];
  const currentOf = new Map(existingMonthTabs.map((tab, i) => [tab.title.toLowerCase(), reads[(logTab ? 1 : 0) + i]]));

  // Decide each tab: create / write / unchanged / needs a tick; backup or not.
  function decide(title, current, generatedPrint) {
    const tab = tabByTitle.get(title.toLowerCase());
    if (!tab) return { action: "create", backup: null, needsTick: false };
    const exact = tab.title;
    if (!layout.hasData(current)) return { action: "write", backup: null, needsTick: false, title: exact };
    const ours = written[exact];
    const currentPrint = layout.fingerprint(current);
    if (ours === undefined) {
      return { action: "write", backup: backupTitle(exact, titles, today), needsTick: true, ticked: consented.has(exact), title: exact };
    }
    if (generatedPrint !== null && ours === currentPrint && currentPrint === generatedPrint) return { action: "unchanged", backup: null, needsTick: false, title: exact };
    return { action: "write", backup: ours === currentPrint || ours === "log" ? null : backupTitle(exact, titles, today), needsTick: false, title: exact };
  }

  const monthPlans = [];
  for (const group of groups.values()) {
    const { grid } = layout.monthGrid(categories, group.rows);
    const print = layout.fingerprint(grid);
    const current = currentOf.get(group.title.toLowerCase()) || [];
    monthPlans.push({ ...group, ...decide(group.title, current, print), title: tabByTitle.get(group.title.toLowerCase())?.title || group.title, grid, print, amounts: group.rows.length });
  }

  // The log: which app rows are where, what changed in the sheet.
  const logDecision = logTab
    ? (written[logTab.title] === "log" ? { action: "update", backup: null, needsTick: false, title: logTab.title } : decide(logTab.title, logValues, null))
    : { action: "create", backup: null, needsTick: false };
  const owned = logTab && written[logTab.title] === "log";
  const sheetRows = new Map(); // app id -> { row, category }
  const handRows = [];
  let lastUsed = 1;
  if (owned) {
    logValues.forEach((row, index) => {
      if (index === 0) return;
      if ((row || []).some((cell) => cell !== "" && cell !== null && cell !== undefined)) lastUsed = index + 1;
      const id = String(row?.[LOG_WIDTH - 1] ?? "").trim();
      if (/^\d+$/.test(id) && !sheetRows.has(id)) sheetRows.set(id, { row: index + 1, category: String(row?.[3] ?? "").trim() });
      else if ((row || []).some((cell) => String(cell ?? "").trim())) handRows.push(index + 1);
    });
  }
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const categoryByName = new Map(categories.map((c) => [nameKey(c.name), c]));
  const appValue = (t) => (t.bucket === "excluded" ? layout.EXCLUDED : t.category_id ? categoryById.get(t.category_id)?.name || "" : "");
  const fromSheet = [];
  const conflicts = [];
  const unknown = [];
  const blanks = [];
  const toWrite = [];
  for (const t of transactions) {
    const placed = sheetRows.get(t.id);
    const appChanged = t.category_changed_at && (!t.synced_at || new Date(t.category_changed_at) > new Date(t.synced_at));
    if (placed && t.synced_at && placed.category !== (t.sheet_category ?? "")) {
      const value = placed.category;
      if (!value) {
        blanks.push(t.id); // cleared in the sheet: the app's value is written back
        toWrite.push({ t, row: placed.row });
        continue;
      }
      if (appChanged && nameKey(value) !== nameKey(appValue(t))) {
        conflicts.push({ t, sheet: value });
        continue;
      }
      const target = nameKey(value) === nameKey(layout.EXCLUDED) ? "excluded" : categoryByName.get(nameKey(value));
      if (!target) {
        unknown.push({ t, sheet: value, row: placed.row });
        continue;
      }
      fromSheet.push({ t, target, row: placed.row, sheet: value });
      continue;
    }
    if (!placed || !t.synced_at || new Date(t.updated_at) > new Date(t.synced_at) || placed.category !== appValue(t)) {
      if (t.conflict_category) continue;
      toWrite.push({ t, row: placed ? placed.row : null });
    }
  }
  return {
    settings, categories, transactions, tabs, titles, monthPlans,
    log: { ...logDecision, title: logTab?.title || layout.LOG_TAB, sheetId: logTab?.sheetId ?? null, rowCount: logTab?.rowCount || 0, owned, lastUsed, handRows, fromSheet, conflicts, unknown, blanks, toWrite },
    appValue
  };
}

// The preview a person sees before confirming.
function previewOf(plan) {
  const tab = (p, extra = {}) => ({
    title: p.title, action: p.action, backup: p.backup || null, needsTick: Boolean(p.needsTick), ticked: Boolean(p.ticked), ...extra
  });
  return {
    tabs: [
      tab(plan.log, { kind: "log", rows: plan.transactions.length, newRows: plan.log.toWrite.filter((w) => !w.row).length }),
      ...plan.monthPlans.map((p) => tab(p, {
        kind: "month",
        months: p.months.map(layout.monthLabel),
        amounts: p.amounts,
        unclassified: p.unclassified,
        sumsRow: layout.monthGrid(plan.categories, p.rows).sumsRow,
        formulas: p.grid.slice(-3).map((row) => row.filter((cell) => typeof cell === "string" && cell.startsWith("=")).slice(0, 2))
      }))
    ],
    fromSheet: plan.log.fromSheet.length,
    conflicts: plan.log.conflicts.length,
    unknown: plan.log.unknown.map(({ t, sheet }) => ({ id: t.id, sheet, description: t.description })),
    handRows: plan.log.handRows.length
  };
}

function createBudgetSync({ database, sheetsFor, logger = console }) {
  // ({ userId, startMonth, today, confirm, include }) -> { needsConfirm, preview } or the result.
  async function sync({ userId, startMonth, today, confirm = false, include = [], previewOnly = false }) {
    return serialize(userId, async () => {
      const sheets = await sheetsFor(userId);
      if (!sheets) throw new BudgetSyncError("Connect your Budget sheet in Settings → Connections first.", 409);
      try {
        const db = database;
        let plan = await buildPlan(db, sheets, userId, { startMonth, today });
        const firstTime = !plan.settings.first_write_confirmed_at;
        if (previewOnly || (firstTime && !confirm)) return { needsConfirm: firstTime, preview: previewOf(plan) };

        // Tabs the person ticked now (only ones that needed a tick) are remembered.
        const tickable = new Set([plan.log, ...plan.monthPlans].filter((p) => p.needsTick).map((p) => p.title));
        const ticks = (Array.isArray(include) ? include : []).filter((title) => tickable.has(title));
        await db.query(
          `UPDATE budget_settings SET consented = ARRAY(SELECT DISTINCT unnest(consented || $2::text[])),
             first_write_confirmed_at = COALESCE(first_write_confirmed_at, NOW()) WHERE user_id = $1`,
          [userId, ticks]);
        if (ticks.length) plan = await buildPlan(db, sheets, userId, { startMonth, today });

        // 1. Sheet edits into the app (each one = the merchant's rule).
        for (const change of plan.log.fromSheet) {
          if (change.target === "excluded") await setExcluded(db, userId, change.t.id, true, { by: "sheet" });
          else if (change.t.merchant_key) await applyAlways(db, userId, change.t.merchant_key, change.target.id, { source: "sheet", changedId: change.t.id, changedBy: "sheet" });
          else await setOne(db, userId, change.t.id, change.target.id, { by: "sheet" });
          await db.query("UPDATE budget_transactions SET sheet_category = $3, conflict_category = NULL WHERE user_id = $1 AND id = $2", [userId, change.t.id, change.sheet]);
        }
        for (const conflict of plan.log.conflicts) {
          await db.query("UPDATE budget_transactions SET conflict_category = $3 WHERE user_id = $1 AND id = $2", [userId, conflict.t.id, conflict.sheet]);
        }
        // Everything after this point is read fresh, and rows changed later stay "to sync".
        const sheetChanges = plan.log.fromSheet;
        const startedAt = (await db.query("SELECT NOW() AS now")).rows[0].now;
        plan = await buildPlan(db, sheets, userId, { startMonth, today });

        const skipped = [];
        const backups = [];
        const created = [];
        const blocks = [];
        let titles = [...plan.titles];
        const written = { ...(plan.settings.written || {}) };

        // 2. Backups first, then tabs are cleared and written.
        async function prepare(p, width) {
          if (p.needsTick && !p.ticked) {
            skipped.push(p.title);
            return null;
          }
          if (p.backup) {
            const source = plan.tabs.find((tab) => tab.title === p.title);
            const name = backupTitle(p.title, titles, today);
            await sheets.duplicateTab(source.sheetId, name);
            titles.push(name);
            backups.push(name);
          }
          if (p.action === "create") {
            const tab = await sheets.addTab(p.title, width);
            titles.push(p.title);
            created.push(p.title);
            return tab;
          }
          return plan.tabs.find((tab) => tab.title === p.title);
        }

        // The log.
        const log = plan.log;
        let logRowsWritten = 0;
        const categoryById = new Map(plan.categories.map((c) => [c.id, c]));
        const logTab = await prepare(log, LOG_WIDTH);
        if (logTab) {
          const fresh = log.action === "create" || !log.owned;
          if (fresh && log.action !== "create") await sheets.clearTab(log.title);
          const rows = [];
          let next = fresh ? 2 : log.lastUsed + 1;
          const placements = [];
          const toWrite = fresh ? plan.transactions.filter((t) => !t.conflict_category).map((t) => ({ t, row: null })) : log.toWrite;
          for (const item of toWrite) {
            const row = item.row || next++;
            placements.push({ row, t: item.t });
          }
          const needed = Math.max(next, ...placements.map((p) => p.row)) + 20;
          if (needed > (logTab.rowCount || 0)) await sheets.appendDimension(logTab.sheetId, "ROWS", needed - (logTab.rowCount || 0));
          if (fresh) rows.push({ range: `${quoteTab(log.title)}!A1`, rows: [layout.LOG_HEADER] });
          for (const { row, t } of placements) {
            rows.push({ range: `${quoteTab(log.title)}!A${row}`, rows: [layout.logRow(t, t.bucket === "excluded" ? null : categoryById.get(t.category_id))] });
          }
          blocks.push(...rows);
          logRowsWritten = placements.length;
          written[log.title] = "log";
          if (fresh) {
            await sheets.formatTab(logTab.sheetId, { widths: [100, 260, 90, 150, 150, 130, 80] }).catch((error) => logger.warn?.(`budget: log format skipped (${error.code || "error"})`));
          }
          // Category dropdown, refreshed every time (names can change).
          await sheets.setDropdown(logTab.sheetId, 3, 2, Math.max(needed, logTab.rowCount || 0),
            [...plan.categories.map((c) => c.name), layout.EXCLUDED]).catch((error) => logger.warn?.(`budget: dropdown skipped (${error.code || "error"})`));
        }

        // Month tabs.
        const monthTabsWritten = [];
        for (const p of plan.monthPlans) {
          if (p.action === "unchanged") continue;
          const tab = await prepare(p, p.grid[0].length);
          if (!tab) continue;
          if (p.action !== "create") await sheets.clearTab(p.title);
          const width = p.grid[0].length;
          if (tab.columnCount && width > tab.columnCount) await sheets.appendDimension(tab.sheetId, "COLUMNS", width - tab.columnCount);
          if (tab.rowCount && p.grid.length > tab.rowCount) await sheets.appendDimension(tab.sheetId, "ROWS", p.grid.length - tab.rowCount);
          blocks.push({ range: `${quoteTab(p.title)}!A1`, rows: p.grid });
          written[p.title] = p.print;
          monthTabsWritten.push(p.title);
        }
        await sheets.writeRows(blocks);

        // 3. What the sheet now shows, so the next sync can tell what changed there. Rows
        // edited after the sync started stay "to sync".
        if (logTab) {
          const categoryNames = new Map(plan.categories.map((c) => [c.id, c.name]));
          const skip = new Set(log.unknown.map((u) => u.t.id));
          const done = plan.transactions.filter((t) => !t.conflict_category && !skip.has(t.id));
          await db.query(
            `UPDATE budget_transactions t SET sheet_category = x.shown, synced_at = $4
             FROM unnest($2::bigint[], $3::text[]) AS x(id, shown)
             WHERE t.user_id = $1 AND t.id = x.id AND t.updated_at <= $4`,
            [userId, done.map((t) => t.id), done.map((t) => (t.bucket === "excluded" ? layout.EXCLUDED : t.category_id ? categoryNames.get(t.category_id) || "" : "")), startedAt]);
        }
        await db.query(
          "UPDATE budget_settings SET written = $2::jsonb, last_synced_at = NOW(), last_sync_error = NULL WHERE user_id = $1",
          [userId, JSON.stringify(written)]);
        return {
          needsConfirm: false,
          logRows: logRowsWritten,
          monthTabs: monthTabsWritten,
          created,
          backups,
          skipped,
          fromSheet: sheetChanges.map(({ t, sheet }) => ({ id: t.id, description: t.description, category: sheet })),
          conflicts: plan.log.conflicts.length,
          unknown: plan.log.unknown.map(({ t, sheet }) => ({ id: t.id, description: t.description, sheet })),
          handRows: plan.log.handRows.length
        };
      } catch (error) {
        const message = sheetsMessage(error);
        if (message) {
          await database.query("UPDATE budget_settings SET last_sync_error = $2 WHERE user_id = $1", [userId, message]).catch(() => {});
          throw new BudgetSyncError(message, 502);
        }
        throw error;
      }
    });
  }

  return { sync };
}

module.exports = { BudgetSyncError, backupTitle, buildPlan, createBudgetSync, previewOf };
