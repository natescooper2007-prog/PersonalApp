// Scotiabank chequing ("Preferred Package" and other bank accounts). Amounts are negative
// for money out, so they flip: spending is positive, a return or correction negative.
// Only the date, the description (long digit runs removed), the bank's label and the amount
// are kept: the Filter and Balance columns, and the file's name, are never stored.
// Transfers, card payments, deposits, interest, cash and bank fees go to Excluded (not
// counted). E-transfers sent have no merchant, so each one is classified on its own.
const { cents, isoDate, label, parseRows, sameHeader } = require("../budget-csv");
const { cleanDescription, maskLongDigits, merchantKey } = require("../budget-normalize");

// Bank label -> how it's treated. purchase = classified into a category.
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

const HEADER = ["Filter", "Date", "Description", "Sub-description", "Type of Transaction", "Amount", "Balance"];

// The key for a row's merchant text: card rows are in the fixed-width layout (a blank
// Sub-description, where the text is the Description, isn't).
function key(bankKind, text) {
  const rule = SCOTIA_LABELS[bankKind];
  return merchantKey(text, { fixedWidth: Boolean(rule?.fixedWidth) && label(text) !== bankKind });
}

// One CSV row -> a transaction (before the occurrence index), or { skip: reason } / { ignore }.
function read(cells) {
  const [, dateText, labelText, detailText, , amountText] = cells;
  const date = isoDate(dateText);
  const amount = cents(amountText);
  if (!date) return { skip: "a date that isn't YYYY-MM-DD" };
  if (amount === null) return { skip: "an amount that isn't a number" };
  if (amount === 0) return { ignore: true }; // a $0.00 service charge: nothing happened
  const bankKind = label(labelText).slice(0, 60);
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
  } else if (bankKind === "customer transfer dr." && /^mb-credit card\/loc pay/i.test(detail)) {
    // Paying the Visa from chequing: the other side of the card's "payment from" credit.
    rule = { bucket: "excluded", reason: "card_payment" };
  }
  const eTransfer = bankKind === "withdrawal" && /e-?transfer/i.test(detail);
  const merchant = rule.bucket === "purchase" && !rule.noMerchant;
  return {
    date,
    description,
    bankKind,
    amountCents: -amount,
    status: "posted",
    eTransfer,
    unknownLabel: Boolean(rule.unknown),
    bucket: rule.bucket,
    excludedReason: rule.bucket === "excluded" ? rule.reason : null,
    // Rows with no merchant (e-transfers, blank withdrawals) get no key: classified one by one.
    // merchantText is kept (numbers masked) so the key can be recomputed if the rules change.
    merchantText: merchant ? maskLongDigits(merchantText) : null,
    merchantKey: merchant ? key(bankKind, merchantText) : "",
    locationText: null
  };
}

const format = {
  id: "scotia-debit",
  label: "Scotiabank chequing",
  available: true,
  header: HEADER,
  detect: (cells) => sameHeader(cells, HEADER),
  read,
  key,
  parse: (rows) => parseRows(format, rows)
};

module.exports = { ...format, SCOTIA_LABELS };
