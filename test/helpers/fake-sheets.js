// An in-memory Google Sheet with the calls of core/google-sheets.js, for tests.
const assert = require("node:assert/strict");

// A Google Sheet with any number of tabs, the calls of core/google-sheets.js.
function fakeSheets() {
  const tabs = new Map();
  let nextId = 100;
  const colIndex = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const cell = (ref) => { const m = /^([A-Z]+)(\d+)$/.exec(ref); return { col: colIndex(m[1]), row: Number(m[2]) - 1 }; };
  const split = (range) => { const m = /^'((?:[^']|'')+)'!(.+)$/.exec(range); return { tab: tabs.get(m[1].replace(/''/g, "'")), ref: m[2] }; };
  return {
    tabs,
    configured: true,
    failWrites: false,
    async getTab(title) {
      const tab = [...tabs.values()].find((t) => t.title.toLowerCase() === title.toLowerCase());
      return tab ? { sheetId: tab.sheetId, title: tab.title, rowCount: tab.grid.length, columnCount: tab.grid[0].length } : null;
    },
    async addTab(title, columnCount) {
      const tab = { sheetId: nextId++, title, grid: Array.from({ length: 5 }, () => Array(columnCount).fill("")) };
      tabs.set(title, tab);
      return { sheetId: tab.sheetId, title, rowCount: 5, columnCount };
    },
    async readRange(range) {
      const { tab, ref } = split(range);
      const [from, to] = ref.split(":");
      const s = cell(from);
      const e = cell(to);
      const rows = [];
      for (let r = s.row; r <= Math.min(e.row, tab.grid.length - 1); r += 1) {
        const row = tab.grid[r].slice(s.col, e.col + 1);
        while (row.length && row[row.length - 1] === "") row.pop();
        rows.push(row);
      }
      while (rows.length && !rows[rows.length - 1].length) rows.pop();
      return rows;
    },
    async writeCells(cells) {
      if (this.failWrites) throw Object.assign(new Error("Google refused access."), { name: "SheetsError", status: 403 });
      for (const { range, value } of cells) {
        const { tab, ref } = split(range);
        const { row, col } = cell(ref);
        assert.ok(row < tab.grid.length && col < tab.grid[0].length, `write outside the grid: ${ref}`);
        tab.grid[row][col] = typeof value === "string" && value.startsWith("'") ? value.slice(1) : value;
      }
    },
    async appendDimension(sheetId, dimension, length) {
      const tab = [...tabs.values()].find((t) => t.sheetId === sheetId);
      if (dimension === "COLUMNS") for (const row of tab.grid) row.push(...Array(length).fill(""));
      else for (let i = 0; i < length; i += 1) tab.grid.push(Array(tab.grid[0].length).fill(""));
    },
    async setDropdown() {},
    rowUrl: (gid, row) => `https://sheet.example/#gid=${gid}&range=A${row}`
  };
}

// The DragonVale checklist sheet: tabs = [{ title, rows, checkboxes: [1-based rows
// with a plain checkbox in column A] }]. Records every read and write.
function fakeChecklistSheets(tabs) {
  const { SheetsError } = require("../../core/google-sheets");
  const byTitle = new Map(tabs.map((tab, index) => [tab.title, { sheetId: index + 1, rowCount: Math.max(tab.rows.length, 5), ...tab }]));
  const tabOf = (range) => {
    const m = /^'((?:[^']|'')+)'!(.+)$/.exec(range);
    return { tab: byTitle.get(m[1].replace(/''/g, "'")), ref: m[2] };
  };
  const sheets = {
    configured: true,
    spreadsheetId: "test-checklist",
    failWrites: false,
    reads: [],
    writes: [],
    tab: (title) => byTitle.get(title),
    serviceAccountEmail: () => "hub@example.iam.gserviceaccount.com",
    async listTabs() {
      return [...byTitle.values()].map(({ sheetId, title, rowCount }) => ({ sheetId, title, rowCount, columnCount: 26 }));
    },
    async readRanges(ranges) {
      sheets.reads.push(...ranges);
      return ranges.map((range) => {
        const { tab, ref } = tabOf(range);
        assert.match(ref, /^A1:E\d+$/);
        return tab.rows.map((row) => row.slice(0, 5));
      });
    },
    async columnACheckboxes(list) {
      sheets.reads.push(...list.map((tab) => `${tab.title} (column A checkboxes)`));
      return new Map(list.map(({ title }) => {
        const tab = byTitle.get(title);
        return [title, tab.rows.map((_, index) => tab.checkboxes.includes(index + 1))];
      }));
    },
    async writeCells(cells, options = {}) {
      if (sheets.failWrites) throw new SheetsError("forbidden", "Google refused access.", { status: 403 });
      sheets.writes.push({ cells: cells.map((cell) => ({ ...cell })), options });
      for (const { range, value } of cells) {
        const { tab, ref } = tabOf(range);
        const m = /^([A-Z]+)(\d+)$/.exec(ref);
        const row = tab.rows[Number(m[2]) - 1];
        row[m[1].charCodeAt(0) - 65] = value;
      }
    }
  };
  return sheets;
}

module.exports = { fakeChecklistSheets, fakeSheets };
