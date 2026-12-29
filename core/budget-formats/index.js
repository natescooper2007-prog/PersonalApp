// The bank formats Budget reads, one module each: { id, label, available, header,
// detect(headerCells), read(cells), parse(rows), key(bankKind, merchantText) }.
// A file is recognized by its exact header, never guessed at, and must match the format of
// the account it's uploaded to. A format that isn't available yet (RBC) never matches.
const { BudgetCsvError, HEADER_SEARCH, parseCsvLines } = require("../budget-csv");

const FORMATS = [require("./scotia-debit"), require("./scotia-credit"), require("./rbc")];
// Format ids saved before the registry (budget_imports.format) -> today's.
const OLD_IDS = { scotia_chequing: "scotia-debit" };

function formatById(id) {
  const wanted = OLD_IDS[id] || id;
  return FORMATS.find((f) => f.id === wanted) || null;
}

// A header row -> the one format it is, or null.
function detect(cells) {
  return FORMATS.find((f) => f.available && f.detect(cells)) || null;
}

const available = () => FORMATS.filter((f) => f.available).map((f) => f.label).join(", ");

// text -> { format, transactions, skipped, ignored, pending, unknownLabels, cardLast4 }.
// expect = { format, accountName }: the account it's going to; another format is refused.
function readStatement(text, { expect = null } = {}) {
  const rows = parseCsvLines(text);
  if (!rows.length) throw new BudgetCsvError("The file is empty.");
  const wanted = expect ? formatById(expect.format) : null;
  if (expect && !wanted?.available) throw new BudgetCsvError(`${wanted?.label || "That"} exports aren't supported yet. Nothing was imported.`);
  let headerAt = -1;
  let format = null;
  for (let i = 0; i < Math.min(rows.length, HEADER_SEARCH) && !format; i += 1) {
    format = detect(rows[i].cells);
    if (format) headerAt = i;
  }
  if (!format) {
    throw new BudgetCsvError(`This file's columns don't match an export the app reads (${available()}). Nothing was imported.`);
  }
  if (wanted && format.id !== wanted.id) {
    const name = expect.accountName ? `“${expect.accountName}”` : "this account";
    throw new BudgetCsvError(`This looks like a ${format.label} export, but ${name} is a ${wanted.label} account. Choose the right account, or add one. Nothing was imported.`);
  }
  return { format: format.id, ...format.parse(rows.slice(headerAt + 1)) };
}

// A saved row's key under the current rules, from its format and merchant text.
function keyFor(formatId, bankKind, merchantText) {
  const format = formatById(formatId);
  return format && merchantText ? format.key(bankKind, merchantText) : null;
}

module.exports = { BudgetCsvError, FORMATS, detect, formatById, keyFor, readStatement };
