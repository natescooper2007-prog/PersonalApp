// For the Budget tests: an in-memory Google Sheet with the Sheets client's methods
// (core/google-sheets.js). Tabs are grids of cells as typed ("=SUM(...)" for formulas). It records
// every write so tests can check what was (and wasn't) touched.
function fakeSheets(initial = {}) {
  let nextId = 1;
  const tabs = [];
  const writes = []; // { title, op }
  for (const [title, grid] of Object.entries(initial)) tabs.push({ sheetId: nextId++, title, grid: grid.map((row) => [...row]), rowCount: 1000, columnCount: 26 });

  const find = (title) => tabs.find((tab) => tab.title.toLowerCase() === String(title).toLowerCase());
  const unquote = (title) => title.replace(/^'|'$/g, "").replace(/''/g, "'");
  function parseRange(range) {
    const match = /^('(?:[^']|'')+'|[^!]+)(?:!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?)?$/.exec(range);
    if (!match) throw new Error(`bad range ${range}`);
    const col = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    return {
      title: unquote(match[1]),
      row: match[3] ? Number(match[3]) - 1 : 0,
      col: match[2] ? col(match[2]) : 0,
      endRow: match[5] ? Number(match[5]) - 1 : null,
      endCol: match[4] ? col(match[4]) : null
    };
  }
  function read(range) {
    const r = parseRange(range);
    const tab = find(r.title);
    if (!tab) throw Object.assign(new Error("no tab"), { code: "not_found" });
    const rows = tab.grid.slice(r.row, r.endRow === null ? undefined : r.endRow + 1)
      .map((row) => (row || []).slice(r.col, r.endCol === null ? undefined : r.endCol + 1).map((cell) => (cell === undefined ? "" : cell)));
    // Like the API: no trailing empty cells or rows.
    const trimmed = rows.map((row) => {
      const out = [...row];
      while (out.length && (out[out.length - 1] === "" || out[out.length - 1] === null)) out.pop();
      return out;
    });
    while (trimmed.length && !trimmed[trimmed.length - 1].length) trimmed.pop();
    return trimmed;
  }

  const client = {
    tabs,
    writes,
    grid: (title) => find(title)?.grid,
    async listTabs() {
      return tabs.map(({ sheetId, title, rowCount, columnCount }) => ({ sheetId, title, rowCount, columnCount }));
    },
    async readRange(range) {
      return read(range);
    },
    async readFormulas(ranges) {
      return ranges.map(read);
    },
    async addTab(title, columnCount) {
      if (find(title)) throw new Error("tab exists");
      const tab = { sheetId: nextId++, title, grid: [], rowCount: 200, columnCount: Math.max(columnCount, 1) };
      tabs.push(tab);
      writes.push({ title, op: "add" });
      return { sheetId: tab.sheetId, title, rowCount: tab.rowCount, columnCount: tab.columnCount };
    },
    async duplicateTab(sheetId, newTitle) {
      const source = tabs.find((tab) => tab.sheetId === sheetId);
      if (find(newTitle)) throw new Error("tab exists");
      const tab = { sheetId: nextId++, title: newTitle, grid: source.grid.map((row) => [...(row || [])]), rowCount: source.rowCount, columnCount: source.columnCount };
      tabs.push(tab);
      writes.push({ title: newTitle, op: "duplicate", from: source.title });
      return { sheetId: tab.sheetId, title: newTitle };
    },
    async clearTab(title) {
      const tab = find(unquote(title));
      tab.grid = [];
      writes.push({ title: tab.title, op: "clear" });
    },
    async writeRows(blocks) {
      for (const { range, rows } of blocks) {
        const r = parseRange(range);
        const tab = find(r.title);
        if (!tab) throw new Error(`no tab ${r.title}`);
        rows.forEach((row, i) => {
          if (r.row + i >= tab.rowCount) throw new Error(`row ${r.row + i + 1} is past the grid (${tab.rowCount})`);
          tab.grid[r.row + i] ||= [];
          row.forEach((cell, j) => { tab.grid[r.row + i][r.col + j] = cell; });
        });
        writes.push({ title: tab.title, op: "write", range });
      }
    },
    async appendDimension(sheetId, dimension, length) {
      const tab = tabs.find((t) => t.sheetId === sheetId);
      if (dimension === "ROWS") tab.rowCount += length;
      else tab.columnCount += length;
    },
    async setDropdown() {},
    async formatTab() {},
    // A person typing in a cell (1-based row, 0-based column).
    type(title, row, col, value) {
      const tab = find(title);
      tab.grid[row - 1] ||= [];
      tab.grid[row - 1][col] = value;
    },
    deleteRow(title, row) {
      find(title).grid.splice(row - 1, 1);
    }
  };
  return client;
}

module.exports = { fakeSheets };
