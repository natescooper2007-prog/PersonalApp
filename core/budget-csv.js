// Bank CSV exports -> transactions. Each bank file is a FORMATS entry, recognized by its
// exact header; a file that matches none is refused (never guessed at). Only the date,
// the description (long digit runs removed), the bank's label and the amount are kept:
// the Filter and Balance columns, and the file's name, are never stored.
//
// Lines before the header row are skipped, and $0.00 rows are ignored.
// Amounts: spending is positive, a refund or credit for a purchase negative. Transfers,
// card payments, deposits, interest, cash and bank fees go to Excluded (not counted).
// E-transfers sent have no merchant, so each one is classified on its own.
const { cleanDescription, maskLongDigits, merchantKey } = require("./budget-normalize");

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

// The key for a row's merchant text: card rows are in the fixed-width layout (a blank
// Sub-description, where the text is the Description, isn't).
function scotiaKey(bankKind, text) {
  const rule = SCOTIA_LABELS[bankKind];
  const isLabel = String(text ?? "").trim().toLowerCase().replace(/\s+/g, " ") === bankKind;
  return merchantKey(text, { fixedWidth: Boolean(rule?.fixedWidth) && !isLabel });
}
const keyOf = scotiaKey;

const scotiaChequing = {
  id: "scotia_chequing",
  key: scotiaKey,
  label: "Scotiabank chequing",
  header: ["Filter", "Date", "Description", "Sub-description", "Type of Transaction", "Amount", "Balance"],
  // One CSV row -> a transaction (before the occurrence index), or { skip: reason }.
  read(cells) {
    const [, dateText, labelText, detailText, , amountText] = cells;
    const date = isoDate(dateText);
    const amount = cents(amountText);
    if (!date) return { skip: "a date that isn't YYYY-MM-DD" };
    if (amount === null) return { skip: "an amount that isn't a number" };
    if (amount === 0) return { ignore: true }; // a $0.00 service charge: nothing happened
    const bankKind = String(labelText ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 60);
    if (!bankKind) return { skip: "no description" };
    let rule = SCOTIA_LABELS[bankKind] || { bucket: "purchase", noMerchant: true, unknown: true };
    let detail = cleanDescription(detailText);
    // A blank Sub-description: the Description is the merchant text.
    const merchantText = detail ? detailText : labelText;
    let description = cleanDescription(detail ? detailText : bankKind) || bankKind;
    // "Pc From <name>" / "Pc To <name>": a transfer between people. The name isn't kept.
    if (/^pc (from|to)\b/i.test(detail)) {
      rule = { bucket: "excluded", reason: "transfer" };
      description = "Pc transfer";
      detail = description;
    } else if (bankKind === "deposit" && /e-?transfer rtn\b/i.test(detail)) {
      rule = { bucket: "excluded", reason: "e_transfer_return" };
    }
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
      // merchantText is kept (numbers masked) so the key can be recomputed if the rules change.
      merchantText: rule.bucket === "purchase" && !rule.noMerchant ? maskLongDigits(merchantText) : null,
      merchantKey: rule.bucket === "purchase" && !rule.noMerchant ? keyOf(bankKind, merchantText) : ""
    };
  }
};

// Add a credit card format here, with its own exact header (and its own key(bankKind, text)).
const FORMATS = [scotiaChequing];

// A saved row's key under the current rules, from its format and merchant text.
function keyFor(formatId, bankKind, merchantText) {
  const format = FORMATS.find((f) => f.id === formatId);
  return format && merchantText ? format.key(bankKind, merchantText) : null;
}

function sameHeader(cells, header) {
  return cells.length >= header.length &&
    header.every((name, i) => String(cells[i] ?? "").trim().toLowerCase() === name.toLowerCase()) &&
    cells.slice(header.length).every((cell) => !String(cell).trim());
}

// Lines before the header (a title such as "Preferred_Package") are skipped; the header is
// the first line that is exactly one format's columns.
const HEADER_SEARCH = 10;

// text -> { format, transactions, skipped: [{ line, reason }], ignored, unknownLabels: [label] }
function readStatement(text) {
  const rows = parseCsvLines(text);
  if (!rows.length) throw new BudgetCsvError("The file is empty.");
  let headerAt = -1;
  let format = null;
  for (let i = 0; i < Math.min(rows.length, HEADER_SEARCH) && !format; i += 1) {
    format = FORMATS.find((candidate) => sameHeader(rows[i].cells, candidate.header)) || null;
    if (format) headerAt = i;
  }
  if (!format) {
    throw new BudgetCsvError(`This file's columns don't match a supported export (${FORMATS.map((f) => f.label).join(", ")}). Nothing was imported.`);
  }
  const body = rows.slice(headerAt + 1);
  if (body.length > MAX_ROWS) throw new BudgetCsvError(`The file has more than ${MAX_ROWS} rows. Export a shorter date range.`);
  const transactions = [];
  const skipped = [];
  let ignored = 0;
  const unknownLabels = new Set();
  const seen = new Map();
  body.forEach(({ cells, line }) => {
    const read = format.read(cells);
    if (read.ignore) {
      ignored += 1;
      return;
    }
    if (read.skip) {
      skipped.push({ line, reason: read.skip });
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
  return { format: format.id, transactions, skipped, ignored, unknownLabels: [...unknownLabels] };
}

module.exports = { BudgetCsvError, FORMATS, keyFor, MAX_ROWS, SCOTIA_LABELS, cents, parseCsv, readStatement };
