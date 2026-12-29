// CSV reading shared by the bank formats in core/budget-formats/: RFC 4180 rows, amounts,
// dates, the exact-header check, and turning a format's rows into transactions.
// Lines before the header row are skipped, and $0.00 rows are ignored.

class BudgetCsvError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetCsvError";
    this.status = 400;
  }
}

const MAX_ROWS = 5000;

// RFC 4180: quoted fields, "" inside quotes, CRLF or LF, an optional byte-order mark.
// -> [{ cells, line }] (line = the file line the row starts on), blank rows left out.
function parseCsvLines(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else {
        if (char === "\n") line += 1;
        field += char;
      }
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push({ cells: row, line: rowLine });
      line += 1;
      rowLine = line;
      row = [];
      field = "";
    } else field += char;
  }
  if (quoted) throw new BudgetCsvError("The file ends inside a quoted value, so it isn't a complete CSV.");
  if (field || row.length) {
    row.push(field);
    rows.push({ cells: row, line: rowLine });
  }
  return rows.filter(({ cells }) => cells.some((cell) => cell.trim()));
}

function parseCsv(text) {
  return parseCsvLines(text).map(({ cells }) => cells);
}

// "-12.34" / "12.34" / "1,234.56" -> cents, or null.
function cents(value) {
  const text = String(value ?? "").trim().replace(/,/g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) return null;
  const negative = text.startsWith("-");
  const [whole, fraction = ""] = text.replace("-", "").split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return negative ? -amount : amount;
}

function isoDate(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [y, m, d] = text.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? text : null;
}

function sameHeader(cells, header) {
  return cells.length >= header.length &&
    header.every((name, i) => String(cells[i] ?? "").trim().toLowerCase() === name.toLowerCase()) &&
    cells.slice(header.length).every((cell) => !String(cell).trim());
}

// Lines before the header (a title such as "Preferred_Package") are skipped; the header is
// the first line that is exactly one format's columns (core/budget-formats/).
const HEADER_SEARCH = 10;

// The cells of a format's data rows -> { transactions, skipped: [{ line, reason }], ignored,
// pending, unknownLabels, cardLast4 }. format.read(cells) gives one row, or { skip: reason },
// { ignore: true } ($0.00) or { pending: true } (comes back later as posted).
// The same date + description + amount more than once in one file is kept, numbered
// (occurrence 1, 2, ...): uploading an overlapping file adds none of them twice.
function parseRows(format, rows) {
  if (rows.length > MAX_ROWS) throw new BudgetCsvError(`The file has more than ${MAX_ROWS} rows. Export a shorter date range.`);
  const transactions = [];
  const skipped = [];
  let ignored = 0;
  let pending = 0;
  const unknownLabels = new Set();
  const cardLast4 = new Set();
  const seen = new Map();
  rows.forEach(({ cells, line }) => {
    const read = format.read(cells);
    if (read.ignore) {
      ignored += 1;
      return;
    }
    if (read.pending) {
      pending += 1;
      return;
    }
    if (read.skip) {
      skipped.push({ line, reason: read.skip });
      return;
    }
    if (read.unknownLabel) unknownLabels.add(read.bankKind);
    if (read.cardLast4) cardLast4.add(read.cardLast4);
    const dedupeKey = `${read.date}|${read.description}|${read.amountCents}`;
    const occurrence = (seen.get(dedupeKey) || 0) + 1;
    seen.set(dedupeKey, occurrence);
    const { unknownLabel, cardLast4: _last4, ...transaction } = read;
    transactions.push({ ...transaction, occurrence });
  });
  return { transactions, skipped, ignored, pending, unknownLabels: [...unknownLabels], cardLast4: [...cardLast4] };
}

// Lower case, spaces collapsed: how bank labels and descriptions are compared.
const label = (value) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

module.exports = { BudgetCsvError, HEADER_SEARCH, MAX_ROWS, cents, isoDate, label, parseCsv, parseCsvLines, parseRows, sameHeader };
