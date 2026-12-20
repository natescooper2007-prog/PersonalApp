// A one-way copy of app rows into a Google Sheet tab (Applications, Accounts).
// The app is the record: each run writes only the cells that differ, rows are
// matched by the App ID column (so sorting the tab is fine), a missing header
// column is added at the right, and rows are never deleted: a row whose record
// is gone gets `deleted.value` in the `deleted.column` cell. The tab is created
// on the first run.
const { columnLetter, quoteTab } = require("./google-sheets");
const { cellValue, parseDate } = require("./work-contacts");

const norm = (value) => String(value ?? "").replace(/\r\n/g, "\n").trim();
// Dates may come back formatted ("12/19/2026"); compare them as dates.
function sameCell(current, wanted) {
  const a = norm(current);
  const b = norm(wanted);
  if (a === b) return true;
  const da = parseDate(a);
  return Boolean(da) && da === parseDate(b);
}

// Creates the tab with its header row, then lays it out (`layout`: widths by column
// key, and dropdowns { key: [options] }). Returns the tab; an existing tab is left as is.
async function ensureTab(sheets, tabName, columns, layout = {}) {
  const existing = await sheets.getTab(tabName);
  if (existing) return { tab: existing, created: false };
  const tab = await sheets.addTab(tabName, columns.length);
  await sheets.writeCells(columns.map(([, header], i) => ({ range: `${quoteTab(tab.title)}!${columnLetter(i)}1`, value: header })));
  if (sheets.formatTab) await sheets.formatTab(tab.sheetId, { widths: columns.map(([key]) => layout.widths?.[key] || 140) });
  for (const [key, options] of Object.entries(layout.dropdowns || {})) {
    const index = columns.findIndex(([k]) => k === key);
    if (index >= 0 && sheets.setDropdown) await sheets.setDropdown(tab.sheetId, index, 2, tab.rowCount, options);
  }
  return { tab, created: true };
}

// columns: [[key, header]], must include ["appId", "App ID"].
// rows: [{ appId, ...cells by key }]
async function mirrorRows({ sheets, tabName, columns, rows, deleted, layout }) {
  let { tab } = await ensureTab(sheets, tabName, columns, layout);
  const quoted = quoteTab(tab.title);
  const values = await sheets.readRange(`${quoted}!A1:${columnLetter(Math.max(tab.columnCount, 1) - 1)}${tab.rowCount}`);
  const header = values[0] || [];
  const index = new Map(header.map((cell, i) => [norm(cell).toLowerCase(), i]));
  const at = {};
  const headerWrites = [];
  let width = header.length;
  for (const [key, title] of columns) {
    const found = index.get(title.toLowerCase());
    if (found !== undefined) at[key] = found;
    else {
      at[key] = width;
      headerWrites.push({ range: `${quoted}!${columnLetter(width)}1`, value: title });
      width += 1;
    }
  }
  if (width > tab.columnCount) await sheets.appendDimension(tab.sheetId, "COLUMNS", width - tab.columnCount);
  if (headerWrites.length) await sheets.writeCells(headerWrites);

  const rowOf = new Map();
  let lastUsed = 1;
  values.forEach((row, i) => {
    if (i === 0) return;
    if (row.some((cell) => norm(cell))) lastUsed = i + 1;
    const key = norm(row[at.appId]);
    if (key && !rowOf.has(key)) rowOf.set(key, i + 1);
  });

  const writes = [];
  const keep = new Set();
  let nextRow = lastUsed + 1;
  let rowsNeeded = 0;
  for (const record of rows) {
    keep.add(record.appId);
    let row = rowOf.get(record.appId);
    if (!row) {
      row = nextRow;
      nextRow += 1;
      if (row > tab.rowCount + rowsNeeded) rowsNeeded += 1;
    }
    const current = values[row - 1] || [];
    for (const [key] of columns) {
      const value = record[key] ?? "";
      if (!sameCell(current[at[key]], value)) writes.push({ range: `${quoted}!${columnLetter(at[key])}${row}`, value: cellValue(value) });
    }
  }
  for (const [key, row] of rowOf) {
    const current = values[row - 1] || [];
    if (!keep.has(key) && norm(current[at[deleted.column]]) !== deleted.value) {
      writes.push({ range: `${quoted}!${columnLetter(at[deleted.column])}${row}`, value: deleted.value });
    }
  }
  if (rowsNeeded) await sheets.appendDimension(tab.sheetId, "ROWS", rowsNeeded);
  if (writes.length) await sheets.writeCells(writes);
  return { cellsWritten: writes.length, rows: rows.length };
}

module.exports = { ensureTab, mirrorRows, sameCell };
