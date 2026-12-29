// Bank CSV exports -> transactions. Each bank file is a FORMATS entry, recognized by its
// exact header; a file that matches none is refused (never guessed at). Only the date,
// the description (long digit runs removed), the bank's label and the amount are kept:
// the Filter and Balance columns, and the file's name, are never stored.
//
// Amounts: spending is positive, a refund or credit for a purchase negative. Transfers,
// card payments, deposits, interest, cash and bank fees go to Excluded (not counted).
// E-transfers sent have no merchant, so each one is classified on its own.
const { cleanDescription, merchantKey } = require("./budget-normalize");

class BudgetCsvError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetCsvError";
    this.status = 400;
  }
}

const MAX_ROWS = 5000;

// RFC 4180: quoted fields, "" inside quotes, CRLF or LF, an optional byte-order mark.
function parseCsv(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (quoted) throw new BudgetCsvError("The file ends inside a quoted value, so it isn't a complete CSV.");
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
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

// ---- Scotiabank chequing ("Preferred Package" and other bank accounts) ----

// Bank label -> how it's treated. purchase = classified into a category; amounts flip sign
// so spending is positive and a return or correction is negative.
const SCOTIA_LABELS = {
  "pos purchase": { bucket: "purchase", fixedWidth: true },
  "pos return": { bucket: "purchase", fixedWidth: true },
  correction: { bucket: "purchase", fixedWidth: true },
  "miscellaneous payment": { bucket: "purchase" },
  withdrawal: { bucket: "purchase", noMerchant: true },
  "crd. card bill payment": { bucket: "excluded", reason: "card_payment" },
  "customer transfer cr.": { bucket: "excluded", reason: "transfer" },
  "customer transfer dr.": { bucket: "excluded", reason: "transfer" },
  deposit: { bucket: "excluded", reason: "income" },
  "payroll deposit": { bucket: "excluded", reason: "income" },
  "returned cheque": { bucket: "excluded", reason: "income" },
  interest: { bucket: "excluded", reason: "interest" },
  "abm withdrawal": { bucket: "excluded", reason: "cash" },
  "service charge": { bucket: "excluded", reason: "bank_fee" }
};

const scotiaChequing = {
  id: "scotia_chequing",
  label: "Scotiabank chequing",
  header: ["Filter", "Date", "Description", "Sub-description", "Type of Transaction", "Amount", "Balance"],
  // One CSV row -> a transaction (before the occurrence index), or { skip: reason }.
  read(cells) {
    const [, dateText, labelText, detailText, , amountText] = cells;
    const date = isoDate(dateText);
    const amount = cents(amountText);
    if (!date) return { skip: "a date that isn't YYYY-MM-DD" };
    if (amount === null) return { skip: "an amount that isn't a number" };
    const bankKind = String(labelText ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 60);
    if (!bankKind) return { skip: "no description" };
    const rule = SCOTIA_LABELS[bankKind] || { bucket: "purchase", noMerchant: true, unknown: true };
    const detail = cleanDescription(detailText);
    const description = cleanDescription(detail ? detailText : bankKind) || bankKind;
    const eTransfer = bankKind === "withdrawal" && /e-?transfer/i.test(detail);
    return {
      date,
      description,
      bankKind,
      amountCents: -amount,
      eTransfer,
      unknownLabel: Boolean(rule.unknown),
      bucket: rule.bucket,
      excludedReason: rule.bucket === "excluded" ? rule.reason : null,
      // Rows with no merchant (e-transfers, blank withdrawals) get no key: classified one by one.
      merchantKey: rule.bucket === "purchase" && !rule.noMerchant && detail ? merchantKey(detailText, { fixedWidth: rule.fixedWidth }) : ""
    };
  }
};

// Add a credit card format here, with its own exact header.
const FORMATS = [scotiaChequing];

function sameHeader(cells, header) {
  return cells.length >= header.length &&
    header.every((name, i) => String(cells[i] ?? "").trim().toLowerCase() === name.toLowerCase()) &&
    cells.slice(header.length).every((cell) => !String(cell).trim());
}

// text -> { format, transactions, skipped: [{ line, reason }], unknownLabels: [label] }
function readStatement(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new BudgetCsvError("The file is empty.");
  const format = FORMATS.find((candidate) => sameHeader(rows[0], candidate.header));
  if (!format) {
    throw new BudgetCsvError(`This file's columns don't match a supported export (${FORMATS.map((f) => f.label).join(", ")}). Nothing was imported.`);
  }
  if (rows.length - 1 > MAX_ROWS) throw new BudgetCsvError(`The file has more than ${MAX_ROWS} rows. Export a shorter date range.`);
  const transactions = [];
  const skipped = [];
  const unknownLabels = new Set();
  const seen = new Map();
  rows.slice(1).forEach((cells, index) => {
    const read = format.read(cells);
    if (read.skip) {
      skipped.push({ line: index + 2, reason: read.skip });
      return;
    }
    if (read.unknownLabel) unknownLabels.add(read.bankKind);
    // The same date + description + amount more than once in this file: keep each one.
    const dedupeKey = `${read.date}|${read.description}|${read.amountCents}`;
    const occurrence = (seen.get(dedupeKey) || 0) + 1;
    seen.set(dedupeKey, occurrence);
    const { unknownLabel, ...transaction } = read;
    transactions.push({ ...transaction, occurrence });
  });
  return { format: format.id, transactions, skipped, unknownLabels: [...unknownLabels] };
}

module.exports = { BudgetCsvError, FORMATS, MAX_ROWS, SCOTIA_LABELS, cents, parseCsv, readStatement };
