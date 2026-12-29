// Budget sheet layout (pure, no Google calls), shaped like the person's own month tabs:
//   row 1        Transactions | <categories in column order>
//   rows 2..L    amounts stacked under each category (L = the longest column)
//   row L+1      blank
//   row L+2      blank, with "Totals" over the grand-total column
//   row S = L+3  Sums         =SUM(B2:B{L+2}) ...   =SUM(B{S}:{last}{S})
//   row S+1      Necessary    =B{S} for necessary categories   =SUM(...)
//   row S+2      Unnecessary  =B{S} for the others             =SUM(...)
// The sums include the two blank rows, so an amount typed there by hand still counts.
// Formulas, never totals, so the sheet keeps working when edited by hand.
const { columnLetter } = require("./google-sheets");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const LOG_TAB = "Transactions";
const LOG_HEADER = ["Date", "Description", "Amount", "Category", "Necessary/Unnecessary", "Month", "App ID"];
const EXCLUDED = "Excluded";

const monthOf = (date) => String(date).slice(0, 7);
const monthLabel = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
function nextMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
const dollars = (amountCents) => Math.round(amountCents) / 100;

// The month names in a tab title: "August September" -> [8, 9]; "January 2027" -> [1] + year.
function monthsInTitle(title) {
  const words = String(title).trim().split(/\s+/);
  const found = [];
  let year = null;
  for (const word of words) {
    const index = MONTHS.findIndex((name) => name.toLowerCase() === word.toLowerCase());
    if (index !== -1) found.push(index + 1);
    else if (/^\d{4}$/.test(word)) year = Number(word);
    else return { months: [], year: null }; // any other word: not a month tab
  }
  return { months: found, year };
}

// Which tab each month goes to, from the first sheet month on: an existing tab whose title
// names that month (the first time that month name comes up), else the month's name, or
// "January 2027" once the name would repeat. -> Map(month -> title)
function monthTabs(months, { startMonth, existingTitles = [] }) {
  const wanted = [...new Set(months)].filter((month) => month >= startMonth).sort();
  const out = new Map();
  if (!wanted.length) return out;
  const seenNames = new Set();
  const byNumber = new Map();
  for (const title of existingTitles) {
    if (/\(backup/i.test(title)) continue;
    const { months: numbers, year } = monthsInTitle(title);
    for (const number of numbers) {
      const key = year ? `${year}-${number}` : String(number);
      if (!byNumber.has(key)) byNumber.set(key, title);
    }
  }
  for (let month = startMonth; month <= wanted[wanted.length - 1]; month = nextMonth(month)) {
    const number = Number(month.slice(5, 7));
    const repeat = seenNames.has(number);
    seenNames.add(number);
    if (!wanted.includes(month)) continue;
    const title = repeat
      ? byNumber.get(`${month.slice(0, 4)}-${number}`) || monthLabel(month)
      : byNumber.get(String(number)) || byNumber.get(`${month.slice(0, 4)}-${number}`) || MONTHS[number - 1];
    out.set(month, title);
  }
  return out;
}

// categories: [{ id, name, necessary }] in column order; rows: [{ categoryId, amountCents }]
// in date order -> a grid of cell values (numbers, text, "=formulas").
function monthGrid(categories, rows) {
  const columns = categories.map((category) => rows.filter((row) => String(row.categoryId) === String(category.id)).map((row) => dollars(row.amountCents)));
  const last = Math.max(1, 1 + Math.max(0, ...columns.map((column) => column.length))); // L
  const sums = last + 3;
  const lastColumn = columnLetter(categories.length); // categories are B..; columnLetter(0) = "A"
  const totalColumn = categories.length + 1;
  const width = categories.length + 2;
  const blank = () => Array(width).fill("");
  const grid = [];
  grid.push(["Transactions", ...categories.map((category) => category.name), ""]);
  for (let r = 0; r < last - 1; r += 1) {
    grid.push(["", ...columns.map((column) => (r < column.length ? column[r] : "")), ""]);
  }
  grid.push(blank());
  const totals = blank();
  totals[totalColumn] = "Totals";
  grid.push(totals);
  const range = (row) => `B${row}:${lastColumn}${row}`;
  grid.push(["Sums", ...categories.map((_c, i) => `=SUM(${columnLetter(i + 1)}2:${columnLetter(i + 1)}${last + 2})`), categories.length ? `=SUM(${range(sums)})` : ""]);
  grid.push(["Necessary", ...categories.map((c, i) => (c.necessary ? `=${columnLetter(i + 1)}${sums}` : "")), categories.length ? `=SUM(${range(sums + 1)})` : ""]);
  grid.push(["Unnecessary", ...categories.map((c, i) => (c.necessary ? "" : `=${columnLetter(i + 1)}${sums}`)), categories.length ? `=SUM(${range(sums + 2)})` : ""]);
  return { grid, lastAmountRow: last, sumsRow: sums, width };
}

// The log's row for one transaction.
function logRow(transaction, category) {
  const name = transaction.bucket === "excluded" ? EXCLUDED : category ? category.name : "";
  const kind = transaction.bucket === "excluded" || !category ? "" : category.necessary ? "Necessary" : "Unnecessary";
  return [transaction.local_date, transaction.description, dollars(transaction.amount_cents), name, kind, monthLabel(monthOf(transaction.local_date)), String(transaction.id)];
}

// A grid compared without trailing empty cells and rows (how Sheets returns them), with
// numbers and text as the sheet stores them.
function fingerprint(grid) {
  const rows = (grid || []).map((row) => {
    const cells = (row || []).map((cell) => (cell === null || cell === undefined ? "" : typeof cell === "number" ? String(Math.round(cell * 100) / 100) : String(cell)));
    while (cells.length && cells[cells.length - 1] === "") cells.pop();
    return cells;
  });
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return JSON.stringify(rows);
}

const hasData = (grid) => (grid || []).some((row) => (row || []).some((cell) => cell !== "" && cell !== null && cell !== undefined));

// A month tab as typed by hand -> { headers: [name], amounts: [[cents] per column] }, the
// amount rows being every row above the first one whose column A is "Sums".
function readMonthTab(values) {
  const header = (values[0] || []).slice(1).map((name) => String(name ?? ""));
  const width = header.length;
  const amounts = header.map(() => []);
  for (const row of values.slice(1)) {
    const label = String(row?.[0] ?? "").trim().toLowerCase();
    if (["sums", "sum", "necessary", "unnecessary"].includes(label)) break;
    for (let c = 0; c < width; c += 1) {
      const cell = row?.[c + 1];
      if (typeof cell === "number" && Number.isFinite(cell)) amounts[c].push(Math.round(cell * 100));
    }
  }
  // Columns with no header name (the "Totals" column) aren't categories.
  return header.map((name, c) => ({ name, amounts: amounts[c] })).filter((column) => column.name.trim() && column.name.trim().toLowerCase() !== "totals");
}

module.exports = {
  EXCLUDED, LOG_HEADER, LOG_TAB, MONTHS,
  dollars, fingerprint, hasData, logRow, monthGrid, monthLabel, monthOf, monthTabs, monthsInTitle, nextMonth, readMonthTab
};
