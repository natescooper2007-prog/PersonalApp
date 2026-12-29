// Budget: the default categories a new person gets, and the order a transaction is sorted
// in. Only the person's own rules and categories are used; the obvious-merchants list
// (data/budget-obvious-merchants.json, written by hand) is the only shared source.
//   1. the person's own merchant rule (always wins)
//   2. the obvious-merchants list, only while they still have that built-in category
//   3. a Claude suggestion (core/budget-suggest.js), applied only within strict limits
//   4. otherwise To classify
const OBVIOUS = require("../data/budget-obvious-merchants.json");

// The person's sheet, in its column order ("Gam" isn't one: it was dropped).
const DEFAULT_CATEGORIES = [
  { key: "grocceries", name: "Grocceries", necessary: true },
  { key: "eating_out", name: "Eating Out", necessary: false },
  { key: "drinks_out", name: "Drinks Out", necessary: false },
  { key: "drinks", name: "Drinks", necessary: true },
  { key: "house_things", name: "House Things", necessary: true },
  { key: "clothes", name: "Clothes", necessary: false },
  { key: "transportation", name: "Transportation", necessary: true },
  { key: "suplements", name: "Suplements", necessary: true },
  { key: "tickets", name: "Tickets", necessary: true },
  { key: "laundry", name: "Laundry", necessary: true },
  { key: "subscriptions", name: "Subscriptions", necessary: false }
];

// A Claude suggestion is never applied on its own for these (they always need the person).
const NEVER_AUTO_KEYS = new Set(["gam", "clothes", "house_things"]);
const AUTO_LIMIT_CENTS = 15000;

// "METRO" matches "METRO" and "METRO PLUS", not "METROPOLIS".
function startsWithWord(key, term) {
  return key === term || (key.startsWith(term) && !/[A-Z0-9]/.test(key[term.length]));
}
// "PHARMA" anywhere at the start of a word: "REXALL PHARMACY", "PHARMAPRIX".
function hasWordStart(key, term) {
  let at = key.indexOf(term);
  while (at !== -1) {
    if (at === 0 || !/[A-Z0-9]/.test(key[at - 1])) return true;
    at = key.indexOf(term, at + 1);
  }
  return false;
}

function alwaysAsk(key, list = OBVIOUS.alwaysAsk) {
  return Boolean(key) && list.some((term) => hasWordStart(key, term));
}

// The built-in default key for a merchant key, or null.
function obviousDefault(key, list = OBVIOUS) {
  if (!key || alwaysAsk(key, list.alwaysAsk)) return null;
  // The longest match wins ("UBER CANADA/UBERTRIP" before a shorter one).
  const found = list.merchants
    .filter((entry) => startsWithWord(key, entry.match))
    .sort((a, b) => b.match.length - a.match.length)[0];
  return found ? found.category : null;
}

// One purchase -> { categoryId, classifiedBy } or null (To classify).
//   rules: Map(merchantKey -> categoryId); byDefault: Map(defaultKey -> categoryId).
function classify(transaction, { rules, byDefault }) {
  const key = transaction.merchantKey;
  if (!key) return null;
  if (rules.has(key)) return { categoryId: rules.get(key), classifiedBy: "rule" };
  const defaultKey = obviousDefault(key);
  if (defaultKey && byDefault.has(defaultKey)) return { categoryId: byDefault.get(defaultKey), classifiedBy: "obvious" };
  return null;
}

// May a Claude suggestion be applied without asking? Only "certain" for a well-known chain,
// up to $150, never for an always-ask merchant, and only into a built-in category the person
// still has unchanged that isn't Gam, Clothes or House Things.
function canAutoApply({ key, amountCents, certain, wellKnown, category }) {
  return Boolean(certain && wellKnown && category && category.default_key &&
    !NEVER_AUTO_KEYS.has(category.default_key) &&
    Math.abs(amountCents) <= AUTO_LIMIT_CENTS && !alwaysAsk(key));
}

module.exports = {
  AUTO_LIMIT_CENTS, DEFAULT_CATEGORIES, NEVER_AUTO_KEYS, OBVIOUS,
  alwaysAsk, canAutoApply, classify, obviousDefault
};
