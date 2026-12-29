// Scotiabank Visa ("Scotia Momentum VISA card"). The header is the first line (the Filter
// column holds "All available transactions…" on the first row only); lines before it are
// skipped, as with chequing.
//
// - Description is the merchant, lower case, padded and cut at 25 characters: read like a
//   chequing card name (core/budget-normalize.js), so a store gives the same key on both.
// - Sub-description is the city or the merchant's phone number, sometimes with
//   " (Apple Pay)": kept as location_text for display only, never in a key or sent anywhere.
// - Amount: positive = a purchase, negative = a credit, which is already the app's sign.
// - Status: only "posted" rows are imported. Pending ones come back posted, so they're
//   counted and skipped.
// - Associated card number is masked ("************1234"): only the last 4 are read, for
//   the account, and the column is never stored.
// - Payments to the card ("payment from - …", "scotiabank transit …", "bns standing
//   orders") are the other side of chequing's card payments, so they're excluded and
//   nothing is counted twice. The annual fee is a bank fee, the cash back a reward.
const { cents, isoDate, label, parseRows, sameHeader } = require("../budget-csv");
const { cleanDescription, maskLongDigits, merchantKey } = require("../budget-normalize");

const HEADER = ["Filter", "Date", "Description", "Sub-description", "Status", "Type of Transaction", "Amount", "Associated card number"];

// The whole description (so "la fitness *annualfee" stays a purchase).
const WHOLE = {
  "annual fee": { reason: "bank_fee", description: "Annual fee" },
  "annual cash back": { reason: "rewards", description: "Annual cash back" },
  "bns standing orders": { reason: "card_payment", description: "Bns standing orders" }
};
// The start of the description; what follows (masked or partial account digits) goes.
const STARTS = [
  [/^payment from\b/, { reason: "card_payment", description: "Payment from" }],
  [/^scotiabank transit\b/, { reason: "card_payment", description: "Scotiabank transit" }]
];

const MAX_LOCATION = 80;

// The Sub-description as kept: no long digit runs, spaces collapsed; nothing without a
// letter in it (a lone "99" next to a payment is part of an account number).
function locationText(text) {
  const value = cleanDescription(text).slice(0, MAX_LOCATION).trim();
  return /[a-z]/i.test(value) ? value : null;
}

// "************1234" -> "1234". Anything else isn't read.
function last4(text) {
  const match = /^\*+(\d{4})$/.exec(String(text ?? "").trim());
  return match ? match[1] : null;
}

const key = (_bankKind, text) => merchantKey(text, { fixedWidth: true });

function read(cells) {
  const [, dateText, descriptionText, subText, statusText, , amountText, cardText] = cells;
  const date = isoDate(dateText);
  const amount = cents(amountText);
  if (!date) return { skip: "a date that isn't YYYY-MM-DD" };
  if (amount === null) return { skip: "an amount that isn't a number" };
  if (amount === 0) return { ignore: true };
  const status = label(statusText);
  if (status === "pending") return { pending: true };
  if (status !== "posted") return { skip: "a status that isn't posted or pending" };
  const name = label(descriptionText);
  if (!name) return { skip: "no description" };
  const bankKind = amount > 0 ? "card purchase" : "card credit";
  const excluded = WHOLE[name] || STARTS.find(([pattern]) => pattern.test(name))?.[1];
  const common = { date, bankKind, amountCents: amount, status: "posted", eTransfer: false, cardLast4: last4(cardText) };
  if (excluded) {
    return {
      ...common, description: excluded.description, bucket: "excluded", excludedReason: excluded.reason,
      merchantText: null, merchantKey: "", locationText: null
    };
  }
  return {
    ...common,
    description: cleanDescription(descriptionText) || name,
    bucket: "purchase",
    excludedReason: null,
    merchantText: maskLongDigits(descriptionText),
    merchantKey: key(bankKind, descriptionText),
    locationText: locationText(subText)
  };
}

const format = {
  id: "scotia-credit",
  label: "Scotiabank Visa",
  available: true,
  header: HEADER,
  detect: (cells) => sameHeader(cells, HEADER),
  read,
  key,
  parse: (rows) => parseRows(format, rows)
};

module.exports = format;
