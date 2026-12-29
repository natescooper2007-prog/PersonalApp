// Budget: CSV parsing (an invented file in the real export's shape), digit stripping,
// normalization, dedupe, excluded transfers and refunds; the classification order (own rule,
// obvious merchants, Claude within its limits, To classify); the bootstrap matcher; the sheet
// layout and the two-way sync (preview first, backups, untouched tabs, conflicts); and that
// every bit of it is per person.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PASSWORD, giveEverything, sections, start } = require("./helpers/app");
const { fakeSheets } = require("./helpers/fake-budget-sheets");
const { parseCsv } = require("../core/budget-csv");
const { BudgetCsvError, FORMATS, detect, readStatement } = require("../core/budget-formats");
const { KEY_VERSION, merchantKey, cleanDescription } = require("../core/budget-normalize");
const { obviousDefault, alwaysAsk, canAutoApply, OBVIOUS } = require("../core/budget-classify");
const { bootstrapReport, ruleFlags } = require("../core/budget-bootstrap");
const { resolve } = require("../core/budget-rekey");
const layout = require("../core/budget-layout");
const { createBudgetSuggester, requestBody } = require("../core/budget-suggest");
const { findReversals } = require("../core/budget-reversals");

const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures", "scotiabank-sample.csv"), "utf8");
// The real export's row shapes, invented amounts and names: a title line before the header,
// Uber services, older rows with no card prefix, cities glued onto the name, holds.
const SHAPES = fs.readFileSync(path.join(__dirname, "fixtures", "scotiabank-shapes.csv"), "utf8");
// The Visa export, invented values in the real shapes: a title line, then the header; a hold
// and its reversal, a same-day repeat, card payments, the fee, cash back, a pending row, $0.00.
// CARD_RECENT is a shorter export of the same card whose rows are all in CARD too.
const CARD = fs.readFileSync(path.join(__dirname, "fixtures", "scotia-credit-sample.csv"), "utf8");
const CARD_RECENT = fs.readFileSync(path.join(__dirname, "fixtures", "scotia-credit-recent.csv"), "utf8");
const HEADER = "Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance";
const SHEET_ID = "test-budget-sheet-id-0123456789";

// A small CSV in the same format: rows of [date, label, detail, amount].
function csv(rows) {
  const pad = (name, city) => (name.padEnd(25).slice(0, 25) + city).padEnd(31);
  return `\uFEFF${HEADER}\r\n${rows.map(([date, label, detail, amount], i) =>
    [i === 0 ? "Current statement period" : "", date, label, Array.isArray(detail) ? pad(...detail) : detail, amount.startsWith("-") ? "Debit" : "Credit", amount, "100.00"]
      .map((v) => `"${v}"`).join(",")).join("\r\n")}\r\n`;
}

// The whole app, with Budget's sheet and Claude replaced.
async function budgetApp(t, { sheets = new Map(), suggester = null } = {}) {
  const budgetSections = sections.map((section) => (section.id === "budget"
    ? { ...section, createRouter: (deps) => section.createRouter({ ...deps, suggester, sheetsFor: async (userId) => sheets.get(String(userId)) || null }) }
    : section));
  return start(t, { sections: budgetSections });
}

// The person's account with that name (made the first time), and a file uploaded to it.
async function accountFor(browser, name = "Scotia chequing", format = "scotia-debit") {
  const list = await browser.get("/api/budget/accounts");
  assert.equal(list.status, 200, list.text);
  const found = list.body.accounts.find((a) => a.name === name);
  if (found) return found.id;
  const made = await browser.post("/api/budget/accounts", { name, format });
  assert.equal(made.status, 201, made.text);
  return made.body.account.id;
}
async function uploadCsv(browser, text, { name, format } = {}) {
  return browser.upload(`/api/budget/imports?account=${await accountFor(browser, name, format)}`, text);
}

const page = async (browser, month = "2026-08") => {
  const response = await browser.get(`/api/budget?month=${month}`);
  assert.equal(response.status, 200, response.text);
  return response.body;
};
const categoryId = (data, name) => data.categories.find((c) => c.name === name).id;
const allRows = (data) => [
  ...data.categories.flatMap((c) => c.transactions), ...data.excluded, ...data.toClassifySingle,
  ...data.toClassify.flatMap((g) => g.transactions)
];

// ---- Pure rules ----

test("CSV: the export's columns, BOM and CRLF; purchases, refunds as negatives, transfers excluded; no long digit runs", () => {
  const { format, transactions, skipped } = readStatement(FIXTURE);
  assert.equal(format, "scotia-debit");
  assert.equal(transactions.length, 24);
  assert.deepEqual(skipped, []);
  const by = (key) => transactions.filter((tx) => tx.merchantKey === key);
  assert.deepEqual(by("TIM HORTONS").map((tx) => tx.amountCents), [425, 610], "spending is positive");
  assert.deepEqual(by("STEAMGAMES.COM").map((tx) => tx.amountCents), [1999, -1999], "a return is negative in its category");
  assert.deepEqual(by("UBER TRIP").map((tx) => tx.amountCents).sort((a, b) => a - b), [-315, 715], "a correction is a refund");
  const reasons = Object.fromEntries(transactions.filter((tx) => tx.bucket === "excluded").map((tx) => [tx.bankKind, tx.excludedReason]));
  assert.deepEqual(reasons, {
    "crd. card bill payment": "card_payment", deposit: "income", "customer transfer cr.": "transfer", "customer transfer dr.": "card_payment",
    "abm withdrawal": "cash", "service charge": "bank_fee", interest: "interest"
  });
  assert.equal(transactions.find((tx) => tx.description.startsWith("Mb-Credit Card/Loc Pay")).excludedReason, "card_payment", "paying the Visa from chequing");
  const eTransfer = transactions.find((tx) => tx.eTransfer);
  assert.equal(eTransfer.bucket, "purchase");
  assert.equal(eTransfer.merchantKey, "", "an e-transfer has no merchant to learn");
  for (const tx of transactions) assert.equal(/\d{8,}/.test(tx.description + tx.merchantKey), false, `${tx.description} has a long digit run`);
  assert.equal(transactions.find((tx) => tx.bankKind === "customer transfer cr.").description, "Pc transfer", "the account number (or name) is gone");
  // Nothing of the Filter or Balance columns is kept.
  assert.equal(JSON.stringify(transactions).includes("statement period"), false);
  assert.equal(JSON.stringify(transactions).includes("1199.06"), false);
  // The same date + description + amount twice in one file: both kept.
  assert.deepEqual(by("COINAMATIC").map((tx) => tx.occurrence), [1, 2]);

  assert.throws(() => readStatement("Date,Amount\n2026-01-01,5"), BudgetCsvError, "another bank's columns are refused");
  assert.throws(() => readStatement(""), BudgetCsvError);
  assert.deepEqual(parseCsv('"a ""b""",c\r\n'), [['a "b"', "c"]]);
  assert.equal(cleanDescription("Pc To 123456789012 "), "Pc To");
});

test("merchant keys: store numbers, ids and locations go", () => {
  assert.equal(merchantKey("TIM HORTONS #1234 MONTREAL"), "TIM HORTONS");
  assert.equal(merchantKey("TIM HORTONS #5678"), "TIM HORTONS");
  assert.equal(merchantKey("Apos Tim Hortons #12     Montr ", { fixedWidth: true }), "TIM HORTONS");
  assert.equal(merchantKey("Fpos Tim Hortons #4321   Toron ", { fixedWidth: true }), "TIM HORTONS");
  assert.equal(merchantKey("Opos Via Rail/12w34m     Montr ", { fixedWidth: true }), "VIA RAIL");
  assert.equal(merchantKey("Coinamatic-1234 Rue Test Montr ", { fixedWidth: true }), "COINAMATIC");
  assert.equal(merchantKey("123456789012345 Bixi Montreal ", { fixedWidth: true }), "BIXI");
  assert.equal(merchantKey("Opos 12.34 Sq *Fake Shop  Toron ", { fixedWidth: true }), "FAKE SHOP");
});

test("obvious merchants: written by hand, only clear ones; pharmacies, Costco and corner stores always ask", () => {
  assert.equal(obviousDefault("STM"), "transportation");
  assert.equal(obviousDefault("UBER TRIP"), "transportation");
  assert.equal(obviousDefault("METRO PLUS"), "grocceries");
  assert.equal(obviousDefault("METROPOLIS"), null, "whole words only");
  assert.equal(obviousDefault("SPOTIFY"), "subscriptions");
  assert.equal(obviousDefault("COINAMATIC"), "laundry");
  for (const key of ["COSTCO WHOLESAL", "PHARMAPRIX", "REXALL PHARMACY", "AMAZON.CA", "DEPANNEUR GREEN", "COUCHE-TARD"]) {
    assert.equal(obviousDefault(key), null, key);
    assert.equal(alwaysAsk(key), true, key);
  }
  for (const key of ["STEAMGAMES.COM", "MICROSOFT*XBOX", "DRAFTKINGS"]) assert.equal(obviousDefault(key), null, `${key} isn't on the list`);
  const defaults = new Set(require("../core/budget-classify").DEFAULT_CATEGORIES.map((c) => c.key));
  assert.ok(!defaults.has("gam"), "Gam isn't a category");
  for (const entry of OBVIOUS.merchants) assert.ok(defaults.has(entry.category), entry.match);
});

test("Claude limits: certain + well-known chain, up to $150, never Gam, Clothes, House Things or always-ask", () => {
  const groceries = { default_key: "grocceries" };
  const ok = { key: "FAKE CHAIN", amountCents: 15000, certain: true, wellKnown: true, category: groceries };
  assert.equal(canAutoApply(ok), true);
  assert.equal(canAutoApply({ ...ok, amountCents: 15001 }), false, "over $150");
  assert.equal(canAutoApply({ ...ok, certain: false }), false);
  assert.equal(canAutoApply({ ...ok, wellKnown: false }), false);
  assert.equal(canAutoApply({ ...ok, key: "COSTCO WHOLESAL" }), false);
  for (const key of ["clothes", "house_things", "gam"]) assert.equal(canAutoApply({ ...ok, category: { default_key: key } }), false, key);
  assert.equal(canAutoApply({ ...ok, category: { default_key: null } }), false, "a category the person made or renamed");
  // What's sent: merchant keys, one amount each, category names. Nothing else.
  const body = requestBody({ model: "m", merchants: [{ key: "FAKE CHAIN", amountCents: 1234 }], categories: ["Grocceries"] });
  assert.equal(body.messages[0].content, 'Categories: ["Grocceries"]\nMerchants:\n[{"merchant":"FAKE CHAIN","amount":"12.34"}]');
});

test("sheet layout: Sums two blank rows below the last amount, formula ranges follow the row count", () => {
  const categories = [{ id: "1", name: "Grocceries", necessary: true }, { id: "2", name: "Eating Out", necessary: false }];
  const rows = (n) => Array.from({ length: n }, (_v, i) => ({ categoryId: i % 3 === 0 ? "2" : "1", amountCents: 100 + i }));
  for (const n of [3, 40]) {
    const longest = Math.max(rows(n).filter((r) => r.categoryId === "1").length, rows(n).filter((r) => r.categoryId === "2").length);
    const { grid, lastAmountRow, sumsRow } = layout.monthGrid(categories, rows(n));
    assert.equal(lastAmountRow, longest + 1);
    assert.equal(sumsRow, lastAmountRow + 3);
    assert.deepEqual(grid[sumsRow - 1], ["Sums", `=SUM(B2:B${lastAmountRow + 2})`, `=SUM(C2:C${lastAmountRow + 2})`, `=SUM(B${sumsRow}:C${sumsRow})`]);
    assert.deepEqual(grid[sumsRow], ["Necessary", `=B${sumsRow}`, "", `=SUM(B${sumsRow + 1}:C${sumsRow + 1})`]);
    assert.deepEqual(grid[sumsRow + 1], ["Unnecessary", "", `=C${sumsRow}`, `=SUM(B${sumsRow + 2}:C${sumsRow + 2})`]);
    assert.equal(grid[sumsRow - 2][3], "Totals");
    assert.deepEqual([grid[lastAmountRow], grid[lastAmountRow + 1].slice(0, 3)], [["", "", "", ""], ["", "", ""]], "two blank rows");
  }
  assert.deepEqual(layout.monthGrid(categories, rows(3)).grid[0], ["Transactions", "Grocceries", "Eating Out", ""]);
  // Tab names: the existing combined tab, then month names, "<Month> <year>" once a name repeats.
  const tabs = layout.monthTabs(["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2027-01", "2027-08"], { startMonth: "2026-08", existingTitles: ["August September", "October"] });
  assert.deepEqual([...tabs], [["2026-08", "August September"], ["2026-09", "August September"], ["2026-10", "October"], ["2026-11", "November"], ["2027-01", "January"], ["2027-08", "August 2027"]]);
});

test("bootstrap matcher: one category = a rule; several, too many, or a merchant in two = ambiguous", () => {
  const cats = [{ id: "1", name: "Eating Out" }, { id: "2", name: "Drinks Out" }, { id: "3", name: "Grocceries" }, { id: "4", name: "House Things" }];
  const tx = (id, key, cents) => ({ id, merchantKey: key, amountCents: cents });
  const report = bootstrapReport({
    transactions: [tx("a", "TIM", 425), tx("b", "TIM", 610), tx("c", "BISTRO", 3120), tx("d", "BISTRO", 1280), tx("e", "BIG", 8840), tx("f", "X", 999), tx("g", "Y", 500), tx("h", "Z", 500), tx("i", "G", 1999)],
    columns: [
      { name: "Eating Out", amounts: [425, 610, 3120] }, { name: "Drinks Out", amounts: [1280, 500] },
      { name: "Grocceries", amounts: [8840] }, { name: "House Things", amounts: [8840] }, { name: "Gam", amounts: [1999] }
    ],
    categories: cats
  });
  assert.deepEqual(report.matched.map((m) => m.id), ["a", "b"]);
  assert.deepEqual(report.rules, [{ merchantKey: "TIM", categoryId: "1", missing: 0 }]);
  assert.deepEqual(report.ambiguous.map((m) => [m.id, m.candidates.sort().join("+")]).sort(), [["c", "1+2"], ["d", "1+2"], ["e", "3+4"], ["g", "2"], ["h", "2"]]);
  assert.deepEqual(report.unmatched.map((m) => [m.id, m.note]), [["f", null], ["i", "Only in Gam, which isn't one of your categories"]]);
  assert.deepEqual(report.otherColumns, ["Gam"]);
});

test("real export shapes: title line, quoted commas, $0.00 rows, blank sub-description, Pc transfers, returned e-transfers", () => {
  const { format, transactions, skipped, ignored } = readStatement(SHAPES);
  assert.equal(format, "scotia-debit", "the header is found after the title line");
  assert.deepEqual(skipped, []);
  assert.equal(ignored, 1, "the $0.00 service charge is ignored");
  assert.equal(transactions.length, 24);
  const byDate = (date, kind) => transactions.filter((t) => t.date === date && t.bankKind === kind);
  assert.equal(byDate("2026-08-02", "pos purchase")[0].merchantKey, "ZWIFT, INC", "a quoted comma stays in the field");
  assert.equal(byDate("2026-08-02", "miscellaneous payment")[0].merchantKey, "MISCELLANEOUS PAYMENT", "a blank Sub-description: the Description is the merchant");
  const pc = transactions.filter((t) => t.description === "Pc transfer");
  assert.deepEqual(pc.map((t) => [t.bucket, t.excludedReason, t.merchantKey]), [["excluded", "transfer", ""], ["excluded", "transfer", ""]]);
  assert.equal(JSON.stringify(transactions).includes("Fakename"), false, "the other person's name isn't kept");
  assert.equal(byDate("2026-08-07", "deposit")[0].excludedReason, "e_transfer_return");
  assert.equal(byDate("2026-08-07", "payroll deposit")[0].excludedReason, "income");
  // Without the title line it reads the same.
  const plain = SHAPES.replace("Preferred_Package\r\n", "");
  assert.equal(readStatement(plain).transactions.length, 24);
  assert.throws(() => readStatement("Preferred_Package\r\nDate,Amount\r\n2026-08-01,1.00\r\n"), BudgetCsvError);
});

test("merchant keys: Uber keeps its service; card prefix or not, city glued or not, one store = one key", () => {
  const key = (text) => merchantKey(text, { fixedWidth: true });
  assert.equal(key("Opos Uber Canada/Ubertriptoron "), "UBER TRIP");
  assert.equal(key("Opos Uber Canada/Ubereatstoron "), "UBER EATS");
  assert.equal(key("Opos Uber Canada/Uberonemtoron "), "UBER ONE");
  assert.equal(obviousDefault("UBER TRIP"), "transportation");
  assert.equal(obviousDefault("UBER EATS"), null, "Uber Eats is classified by the person");
  assert.equal(obviousDefault("VIA RAIL"), null, "Via Rail can be a ticket or food on board");
  // Older rows have no prefix; the bank cuts the name at 15 (Apos), 20 (Opos, Fpos) or 25.
  for (const text of ["Chipotle 1234            Toron ", "Apos Chipotle #5678      Toron ", "Fpos Chipotle 4321       Missi "]) assert.equal(key(text), "CHIPOTLE", text);
  for (const text of ["Fpos Marche Ave Du Parc 2montr ", "Apos Marche Ave Du P     Montr ", "Marche Ave Du Parc 2     Montr "]) assert.equal(key(text), "MARCHE AVE DU P", text);
  for (const text of ["Fpos Thorncrest Market Fotoron ", "Apos Thorncrest Mark     Toron ", "Thorncrest Market Food   Toron "]) assert.equal(key(text), "THORNCREST MARK", text);
  for (const text of ["Opos Via Rail/Ab12cd     Montr ", "Opos Via Rail/Abcdef     Montr ", "Opos Via Rail            Montr "]) assert.equal(key(text), "VIA RAIL", text);
  assert.equal(key("Apos Via Rail Canada     Montr "), "VIA RAIL", "on-board food is the same merchant as tickets: never automatic");
  assert.equal(key("Opos Uber * Pending      Toron "), key("Opos Uber* Pending       Uber. "));
});

test("merchant keys: Steam with or without the processor's Wl * is one key, read before the cut", () => {
  const key = (text) => merchantKey(text, { fixedWidth: true });
  for (const text of ["Opos Wl *Steam Purchase  Bellevue ", "Opos Steam Purchase      Bellevue ", "Apos Wl *Steam Purchase  Belle ", "Steam Purchase           Belle "]) {
    assert.equal(key(text), "STEAM", text);
  }
  assert.equal(key("Opos Steamgames.Com 12345678-9 "), "STEAMGAMES.COM", "the store site keeps its own key");
});

test("holds: a correction or return with the same key and amount within 3 days cancels one purchase", () => {
  const { transactions } = readStatement(SHAPES);
  const rows = transactions.map((t, i) => ({ ...t, id: String(i + 1) }));
  const pairs = findReversals(rows);
  const show = (id) => { const t = rows.find((r) => r.id === id); return `${t.merchantKey} ${t.date} ${t.amountCents}`; };
  assert.deepEqual(pairs.map(([a, b]) => [show(a), show(b)]), [
    ["BIXI 2026-08-08 10000", "BIXI 2026-08-10 -10000"],
    ["LS SPIRULINA 2026-08-11 2150", "LS SPIRULINA 2026-08-12 -2150"]
  ], "one Spirulina purchase stays; the shoe return and the hotel credit 19 days later stay refunds");
  // Set by hand or put back by the person: never paired.
  const marked = rows.map((r) => (r.merchantKey === "BIXI" ? { ...r, noPair: true } : r));
  assert.equal(findReversals(marked).length, 1);
});

test("Uber's service is read before the 15-character cut; the obvious list matches cut keys by prefix", () => {
  const key = (text) => merchantKey(text, { fixedWidth: true });
  const uber = ["Opos Uber Canada/Ubertriptoron ", "Opos Uber Canada/Ubereatstoron ", "Opos Uber Canada/Uberonemtoron "].map(key);
  assert.deepEqual(uber, ["UBER TRIP", "UBER EATS", "UBER ONE"]);
  assert.equal(uber.includes("UBER CANADA/UBE"), false, "never collapsed by the cut");
  const { transactions } = readStatement(SHAPES);
  assert.deepEqual([...new Set(transactions.filter((t) => t.merchantKey.startsWith("UBER")).map((t) => t.merchantKey))], ["UBER TRIP", "UBER EATS", "UBER ONE"]);
  // Cut keys still match the list: PROVIGO is a word-prefix of "PROVIGO GUILLAU".
  assert.equal(key("Apos Provigo Guillaume   Montr "), "PROVIGO GUILLAU");
  assert.equal(obviousDefault("PROVIGO GUILLAU"), "grocceries");
  assert.equal(obviousDefault(key("Fpos Metro Plus Du Parc 1montr ")), "grocceries");
  assert.equal(obviousDefault(key("Apos Coinamatic-1234 Ru Montr ")), "laundry");
  assert.equal(obviousDefault("PROVIGOSOMETHING"), null, "a prefix of a word, not of characters");
});

test("bootstrap ticks: unticked when other purchases aren't in the tab, unless the obvious list agrees", () => {
  const cats = [
    { id: "1", name: "Eating Out", default_key: "eating_out" }, { id: "2", name: "Transportation", default_key: "transportation" },
    { id: "3", name: "Grocceries", default_key: "grocceries" }, { id: "4", name: "Clothes", default_key: "clothes" }
  ];
  const flag = (merchantKey, categoryId, missing) => ruleFlags({ merchantKey, categoryId, missing }, cats, obviousDefault).untick;
  assert.match(flag("VIA RAIL", "1", 1), /1 other purchase from this merchant isn't in the tab, so it may not always be Eating Out/);
  assert.match(flag("HBV", "4", 1), /isn't in the tab/);
  assert.equal(flag("UBER TRIP", "2", 2), null, "the obvious list says Transportation too: stays ticked");
  assert.equal(flag("PROVIGO GUILLAU", "3", 1), null, "PROVIGO is on the obvious list as Grocceries");
  assert.equal(flag("TIM HORTONS", "1", 0), null, "every purchase is in the tab");
  assert.match(flag("UBER TRIP", "1", 0), /obvious-merchants list says Transportation/);
});

test("key versions: old keys follow moves across versions; a split store keeps every new key", () => {
  const moves = [
    { from_version: 1, from_key: "UBER CANADA/UBERTRIP", to_version: 2, to_key: "UBER TRIP" },
    { from_version: 1, from_key: "MARCHE AVE DU PARC", to_version: 2, to_key: "MARCHE AVE DU P" }
  ];
  assert.deepEqual(resolve(moves, 1, "UBER CANADA/UBERTRIP"), ["UBER TRIP"]);
  assert.deepEqual(resolve(moves, 1, "NOT MOVED"), []);
  assert.deepEqual(resolve(moves, KEY_VERSION, "UBER TRIP"), ["UBER TRIP"], "already current");
  // Moved to version 2, then unchanged by a later version (no move recorded): still followed.
  assert.deepEqual(resolve(moves, 2, "UBER TRIP"), [], "no move from it at all: not moved");
  assert.deepEqual(resolve([...moves, { from_version: 2, from_key: "STEAM PURCH", to_version: 3, to_key: "STEAM" }], 1, "UBER CANADA/UBERTRIP"), ["UBER TRIP"]);
  assert.deepEqual(resolve([{ from_version: 2, from_key: "STEAM PURCH", to_version: 3, to_key: "STEAM" }], 2, "STEAM PURCH"), ["STEAM"]);
});

// ---- Through the API ----

test("import: rules and obvious merchants sort, the rest goes to To classify; re-importing adds nothing", async (t) => {
  const { owner } = await budgetApp(t);
  const ann = await owner();
  const first = await uploadCsv(ann, FIXTURE);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.body.import.added, 24);
  assert.equal(first.body.import.excluded, 7);
  let data = await page(ann);
  // A brand-new person: the obvious merchants are sorted, marked as such.
  const sorted = Object.fromEntries(data.categories.filter((c) => c.transactions.length).map((c) => [c.name, c.transactions.map((tx) => tx.classifiedBy)]));
  assert.deepEqual(sorted, { Transportation: ["obvious", "obvious"], Laundry: ["obvious", "obvious"] });
  assert.equal(data.categories.find((c) => c.name === "Transportation").totalCents, 400, "a partial correction is a refund: 7.15 - 3.15");
  const keys = data.toClassify.map((g) => g.merchantKey).sort();
  assert.ok(keys.includes("COSTCO WHOLESAL") && keys.includes("PHARMAPRIX"), "ambiguous merchants are asked about");
  assert.equal(data.toClassifySingle.length, 1, "the e-transfer, on its own");
  assert.equal(data.totals.totalCents, 1100, "only classified purchases count (laundry 7.00 + the ride after its partial refund 4.00)");
  assert.equal(data.excluded.length, 6, "interest is in September");

  const again = await uploadCsv(ann, FIXTURE);
  assert.deepEqual([again.body.import.added, again.body.import.duplicates], [0, 24]);
  // A later file with the laundry three times that day: the third is new.
  const later = csv([["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"], ["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"], ["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"]]);
  assert.equal((await uploadCsv(ann, later)).body.import.added, 1);
  assert.equal((await uploadCsv(ann, "Date,Amount\n2026-01-01,5")).status, 400);
  assert.equal((await ann.post("/api/budget/imports", {})).status, 400);
});

test("classifying: Always remembers the merchant (and wins over the obvious list), Just this doesn't; renaming turns the obvious list off", async (t) => {
  const { owner, database } = await budgetApp(t);
  const ann = await owner();
  await uploadCsv(ann, FIXTURE);
  let data = await page(ann);
  const eatingOut = categoryId(data, "Eating Out");
  const drinks = categoryId(data, "Drinks");
  const tim = data.toClassify.find((g) => g.merchantKey === "TIM HORTONS");
  // Just this: one row.
  assert.equal((await ann.post(`/api/budget/transactions/${tim.transactions[0].id}/category`, { categoryId: drinks, scope: "one" })).status, 200);
  data = await page(ann);
  assert.equal(data.toClassify.find((g) => g.merchantKey === "TIM HORTONS").count, 1);
  // Always: the merchant, everywhere it isn't "just this".
  const moved = await ann.post("/api/budget/merchants/classify", { merchantKey: "TIM HORTONS", categoryId: eatingOut });
  assert.equal(moved.body.moved, 1);
  data = await page(ann);
  assert.deepEqual(data.categories.find((c) => c.name === "Drinks").transactions.map((tx) => tx.classifiedBy), ["manual"]);
  assert.deepEqual(data.categories.find((c) => c.name === "Eating Out").transactions.map((tx) => tx.classifiedBy), ["rule"]);

  // My rule beats the obvious list: Spotify into Drinks, then a new Spotify charge.
  const spotify = allRows(data).find((tx) => tx.merchantKey === "SPOTIFY");
  assert.equal(spotify, undefined, "September isn't on this page");
  const sept = await page(ann, "2026-09");
  const spotifyRow = sept.categories.find((c) => c.name === "Subscriptions").transactions[0];
  assert.equal(spotifyRow.classifiedBy, "obvious");
  await ann.post(`/api/budget/transactions/${spotifyRow.id}/category`, { categoryId: drinks, scope: "always" });
  await uploadCsv(ann, csv([["2026-10-03", "pos purchase", ["Opos Spotify P9876ZYXW", "Stock"], "-11.99"]]));
  const oct = await page(ann, "2026-10");
  assert.deepEqual(oct.categories.find((c) => c.name === "Drinks").transactions.map((tx) => [tx.merchantKey, tx.classifiedBy]), [["SPOTIFY", "rule"]]);

  // Renaming Laundry makes it the person's own: the obvious list stops filling it.
  const laundry = categoryId(data, "Laundry");
  assert.equal((await ann.patch(`/api/budget/categories/${laundry}`, { name: "Wash" })).status, 200);
  await uploadCsv(ann, csv([["2026-10-04", "pos purchase", ["Coinamatic-9999 Rue Autre", "Montr"], "-3.75"]]));
  assert.ok((await page(ann, "2026-10")).toClassify.some((g) => g.merchantKey === "COINAMATIC"));

  // Rules screen: change one, delete one (its rows go back to the obvious list or To classify).
  const rules = (await ann.get("/api/budget/rules")).body.rules;
  assert.deepEqual(rules.map((r) => r.merchantKey), ["SPOTIFY", "TIM HORTONS"]);
  assert.equal((await ann.delete(`/api/budget/rules/${rules.find((r) => r.merchantKey === "SPOTIFY").id}`)).status, 204);
  const subs = (await page(ann, "2026-09")).categories.find((c) => c.name === "Subscriptions").transactions;
  assert.deepEqual(subs.map((tx) => tx.classifiedBy), ["obvious"]);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM merchant_rules")).rows[0].n, 1);

  // A new category from To classify goes at the end; it can't be "Excluded" or a repeat.
  const gym = await ann.post("/api/budget/categories", { name: "Gym", necessary: true });
  assert.equal(gym.status, 201);
  const cats = (await ann.get("/api/budget/categories")).body.categories;
  assert.equal(cats[cats.length - 1].name, "Gym");
  assert.equal((await ann.post("/api/budget/categories", { name: "gym", necessary: false })).status, 409);
  assert.equal((await ann.post("/api/budget/categories", { name: "Excluded", necessary: false })).status, 400);
  await ann.post("/api/budget/merchants/classify", { merchantKey: "TEST FITNESS CLUB INC", categoryId: gym.body.category.id });
  // Deleting a category: its purchases go back to To classify.
  const removed = await ann.delete(`/api/budget/categories/${gym.body.category.id}`);
  assert.equal(removed.body.toClassify, 1);
  assert.ok((await page(ann)).toClassify.some((g) => g.merchantKey === "TEST FITNESS CLUB INC"));
});

test("e-transfers: bulk exclude per import, the auto-exclude setting, and any one can be moved into a category", async (t) => {
  const { owner } = await budgetApp(t);
  const ann = await owner();
  await uploadCsv(ann, FIXTURE);
  let data = await page(ann);
  assert.equal(data.latestImport.openETransfers, 1);
  assert.equal((await ann.post(`/api/budget/imports/${data.latestImport.id}/exclude-e-transfers`, {})).body.excluded, 1);
  data = await page(ann);
  const sent = data.excluded.find((tx) => tx.eTransfer);
  assert.equal(sent.excludedReason, "e_transfer");
  // Moved into a category ("just this": there's no merchant to remember).
  assert.equal((await ann.post(`/api/budget/transactions/${sent.id}/category`, { categoryId: categoryId(data, "Drinks"), scope: "always" })).status, 400);
  assert.equal((await ann.post(`/api/budget/transactions/${sent.id}/category`, { categoryId: categoryId(data, "Drinks"), scope: "one" })).status, 200);
  assert.equal((await page(ann)).categories.find((c) => c.name === "Drinks").totalCents, 4000);
  // The setting, off by default.
  assert.equal(data.settings.autoExcludeETransfers, false);
  await ann.put("/api/budget/settings", { autoExcludeETransfers: true });
  await uploadCsv(ann, csv([["2026-10-05", "withdrawal", "Free Interac E-Transfer ", "-25.00"]]));
  const oct = await page(ann, "2026-10");
  assert.equal(oct.excluded.filter((tx) => tx.eTransfer).length, 1);
  assert.equal(oct.toClassifySingle.length, 0);
});

test("Claude suggestions: only keys, amounts and categories sent; a certain answer over $150 isn't applied; counted", async (t) => {
  const sent = [];
  const answers = {
    "FAKE THRIFT SHO": ["Grocceries", "certain", true], // over $150
    "TEST FITNESS CLUB INC": ["Tickets", "certain", true], // applied, to check
    "FAKE BISTRO PLA": ["Eating Out", "unsure", false], // a suggestion
    "COSTCO WHOLESAL": ["Grocceries", "certain", true], // always ask
    "STEAMGAMES.COM": ["Clothes", "certain", true] // never Clothes
  };
  const suggester = createBudgetSuggester({
    apiKey: "test-key",
    model: "test-model",
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body);
      sent.push(body);
      const merchants = JSON.parse(body.messages[0].content.split("Merchants:\n")[1]);
      const suggestions = merchants.filter((m) => answers[m.merchant]).map((m) => {
        const [category, certainty, wellKnownChain] = answers[m.merchant];
        return { merchant: m.merchant, category, certainty, wellKnownChain };
      });
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ suggestions }) }] }), { status: 200 });
    }
  });
  const { owner, database } = await budgetApp(t, { suggester });
  const ann = await owner();
  const made = await uploadCsv(ann, FIXTURE);
  assert.equal(made.body.suggestionsError, null);
  assert.equal(made.body.import.suggested, 1);
  assert.equal(sent.length, 1, "one call per import");
  const message = JSON.stringify(sent[0].messages);
  assert.equal(/2026-|Apos|Montr|Interac|Pc From|statement/.test(message), false, `nothing but keys and amounts: ${message}`);
  assert.ok(message.includes("FAKE THRIFT SHO") && message.includes("212.00"));
  const data = await page(ann);
  assert.deepEqual(data.checkThese.map((tx) => [tx.merchantKey, tx.classifiedBy]), [["TEST FITNESS CLUB INC", "suggested"]]);
  for (const key of ["FAKE THRIFT SHO", "COSTCO WHOLESAL", "STEAMGAMES.COM", "FAKE BISTRO PLA"]) {
    const group = data.toClassify.find((g) => g.merchantKey === key);
    assert.ok(group, `${key} still to classify`);
    assert.ok(group.suggestion, `${key} has a one-tap suggestion`);
  }
  const usage = (await database.query("SELECT feature, calls FROM claude_usage")).rows;
  assert.deepEqual(usage, [{ feature: "budget", calls: 1 }]);
  // Confirming a checked one makes it the merchant's rule.
  assert.equal((await ann.post(`/api/budget/transactions/${data.checkThese[0].id}/confirm`, {})).status, 200);
  assert.deepEqual((await ann.get("/api/budget/rules")).body.rules.map((r) => r.merchantKey), ["TEST FITNESS CLUB INC"]);
  // Asked once: a second import with the same merchants doesn't call again.
  await uploadCsv(ann, csv([["2026-10-06", "pos purchase", ["Apos Fake Bistro Plateau", "Montr"], "-9.00"]]));
  assert.equal(sent.length, 1);
});

test("bootstrap: reads the hand-filled tab, shows matched / ambiguous / unmatched, saves rules only on Save", async (t) => {
  const handTab = [
    ["Transactions", "Grocceries", "Eating Out", "Drinks Out", "Drinks", "House Things", "Clothes", "Transportation", "Suplements ", "Tickets", "Gam", "Laundry", "Subscriptions"],
    ["", 88.4, 4.25, 12.8, 40, 88.4, 50, 7.15, "", "", 19.99, 3.5, 11.99],
    ["", "", 31.2, "", "", "", "", "", "", "", -19.99, 3.5],
    ["", "", 6.1],
    [], [], [], [], [], [], [], [], [], [], [], [], [], [], [], [],
    ["", "", "", "", "", "", "", "", "", "", "", "", "", "Totals"],
    ["Sums", "=SUM(B2:B21)", "=SUM(C2:C21)"],
    ["Necessary", "=B22"],
    ["Unnecessary", "", "=C22"]
  ];
  const sheet = fakeSheets({ "August September": handTab, October: [] });
  const sheets = new Map();
  const { owner, database } = await budgetApp(t, { sheets });
  const ann = await owner();
  sheets.set(ann.id, sheet);
  assert.equal((await ann.put("/api/settings/connections/budget_sheet", { sheetId: SHEET_ID, startMonth: "2026-08" })).status, 200);
  await uploadCsv(ann, FIXTURE);
  const before = JSON.stringify(sheet.tabs);

  const report = (await ann.get("/api/budget/bootstrap")).body;
  assert.equal(report.tab, "August September");
  assert.deepEqual(report.months, ["August 2026", "September 2026"]);
  assert.deepEqual(report.rules.map((r) => `${r.merchantKey} → ${r.category}`).sort(), [
    "COINAMATIC → Laundry", "SPOTIFY → Subscriptions", "TIM HORTONS → Eating Out", "UBER TRIP → Transportation"
  ]);
  assert.equal(report.matched.length, 7);
  assert.deepEqual(report.ambiguous.map((a) => `${a.merchantKey}: ${a.candidates.sort().join(" or ")}`).sort(), [
    "COSTCO WHOLESAL: Grocceries or House Things", "FAKE BISTRO PLA: Drinks Out or Eating Out", "FAKE BISTRO PLA: Drinks Out or Eating Out"
  ]);
  assert.equal(report.unmatched.length, 6);
  assert.ok(report.unmatched.some((u) => /Gam, which isn't one of your categories/.test(u.note || "")));
  assert.deepEqual(report.tabOnly, [{ column: "Clothes", amountCents: 5000 }]);
  assert.deepEqual(report.otherColumns, ["Gam"]);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM merchant_rules")).rows[0].n, 0, "nothing saved by the report");
  assert.equal((await ann.post("/api/budget/bootstrap/save", {})).status, 400, "Save needs confirm");

  assert.deepEqual(report.rules.filter((r) => r.differsFrom).map((r) => r.merchantKey), [], "these agree with the obvious list");
  // Unticked rules aren't saved, and their merchants stay as they were.
  const saved = await ann.post("/api/budget/bootstrap/save", { confirm: true, skip: ["TIM HORTONS"] });
  assert.equal(saved.body.rules, 3);
  assert.ok((await page(ann)).toClassify.some((g) => g.merchantKey === "TIM HORTONS"));
  const data = await page(ann);
  assert.equal(data.categories.find((c) => c.name === "Drinks").transactions[0].classifiedBy, "bootstrap", "the e-transfer, one by one");
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM merchant_rules WHERE merchant_key = 'TIM HORTONS'")).rows[0].n, 0);
  assert.deepEqual(data.toClassify.find((g) => g.merchantKey === "COSTCO WHOLESAL").candidateIds.map((id) => data.categories.find((c) => c.id === id).name).sort(), ["Grocceries", "House Things"]);
  assert.equal(JSON.stringify(sheet.tabs), before, "the sheet was only read");
  assert.equal(sheet.writes.length, 0);
});

test("sheet sync: preview first, Transactions tab two-way, month tabs with formulas, backups, August September only if ticked", async (t) => {
  const original = [["Transactions", "Grocceries", "Gam"], ["", 10, 5], [], ["Sums", "=SUM(B2:B3)", "=SUM(C2:C3)"]];
  const sheet = fakeSheets({ "August September": original, October: [] });
  const sheets = new Map();
  const { owner } = await budgetApp(t, { sheets });
  const ann = await owner();
  assert.equal((await ann.post("/api/budget/sheet/sync", {})).status, 409, "no sheet connected yet");
  sheets.set(ann.id, sheet);
  await ann.put("/api/settings/connections/budget_sheet", { sheetId: SHEET_ID, startMonth: "2026-08" });
  await uploadCsv(ann, FIXTURE);
  // Older months stay in the app only.
  await uploadCsv(ann, csv([["2026-07-20", "pos purchase", ["Apos Fake Summer Cafe", "Montr"], "-8.00"]]));

  // 1. The first sync is a preview.
  const preview = await ann.post("/api/budget/sheet/sync", {});
  assert.equal(preview.body.needsConfirm, true);
  const tabs = Object.fromEntries(preview.body.preview.tabs.map((tab) => [tab.title, tab]));
  assert.deepEqual(Object.keys(tabs), ["Transactions", "August September", "October"]);
  assert.equal(tabs.Transactions.action, "create");
  assert.deepEqual([tabs["August September"].needsTick, tabs["August September"].backup], [true, "August September (backup)"]);
  assert.deepEqual([tabs.October.needsTick, tabs.October.backup], [false, null]);
  assert.equal(sheet.writes.length, 0, "a preview writes nothing");

  // 2. Confirmed without ticking August September: it's left exactly as it was.
  const first = await ann.post("/api/budget/sheet/sync", { confirm: true });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.body.skipped, ["August September"]);
  assert.deepEqual(sheet.grid("August September"), original);
  assert.ok(!sheet.writes.some((w) => w.title === "August September"));
  const log = sheet.grid("Transactions");
  assert.deepEqual(log[0], layout.LOG_HEADER);
  assert.equal(log.length, 1 + 24, "July isn't in the sheet");
  const october = sheet.grid("October");
  assert.deepEqual(october[0].slice(0, 3), ["Transactions", "Grocceries", "Eating Out"]);
  assert.deepEqual(october.map((row) => row[0]).filter(Boolean), ["Transactions", "Sums", "Necessary", "Unnecessary"]);
  const sumsRow = october.findIndex((row) => row[0] === "Sums") + 1;
  assert.equal(october[sumsRow - 1][1], `=SUM(B2:B${sumsRow - 1})`);
  const rowOf = (description) => sheet.grid("Transactions").findIndex((row) => row[1] === description) + 1;
  const appIdAt = (row) => sheet.grid("Transactions")[row - 1][6];

  // 3. A category changed in the sheet comes back, and becomes the merchant's rule.
  sheet.type("Transactions", rowOf("Apos Fake Corner Cafe Montr"), 3, "Eating Out");
  const second = await ann.post("/api/budget/sheet/sync", {});
  assert.deepEqual(second.body.fromSheet.map((c) => c.category), ["Eating Out"]);
  let data = await page(ann, "2026-10");
  assert.deepEqual(data.categories.find((c) => c.name === "Eating Out").transactions.map((tx) => tx.classifiedBy), ["sheet"]);
  assert.deepEqual((await ann.get("/api/budget/rules")).body.rules.map((r) => [r.merchantKey, r.source]), [["FAKE CORNER CAF", "sheet"]]);
  assert.equal(sheet.grid("October")[1][2], 5.75, "the month tab follows");

  // 4. Changed in both places: neither wins; the sheet cell is left; the person chooses.
  data = await page(ann);
  const timRow = data.toClassify.find((g) => g.merchantKey === "TIM HORTONS").transactions.find((tx) => tx.amountCents === 425);
  await ann.post(`/api/budget/transactions/${timRow.id}/category`, { categoryId: categoryId(data, "Drinks"), scope: "one" });
  const timAt = sheet.grid("Transactions").findIndex((row) => String(row[6]) === timRow.id) + 1;
  sheet.type("Transactions", timAt, 3, "Drinks Out");
  const third = await ann.post("/api/budget/sheet/sync", {});
  assert.equal(third.body.conflicts, 1);
  assert.equal(sheet.grid("Transactions")[timAt - 1][3], "Drinks Out", "left as it is");
  data = await page(ann);
  assert.deepEqual(data.conflicts.map((tx) => [tx.id, tx.conflictCategory]), [[timRow.id, "Drinks Out"]]);
  await ann.post(`/api/budget/transactions/${timRow.id}/conflict`, { use: "app" });
  await ann.post("/api/budget/sheet/sync", {});
  assert.equal(sheet.grid("Transactions")[timAt - 1][3], "Drinks");
  assert.equal((await page(ann)).conflicts.length, 0);

  // 5. A name that isn't a category is reported and changes nothing.
  const pharmaAt = rowOf("Apos Pharmaprix 0123 Montr");
  sheet.type("Transactions", pharmaAt, 3, "Snacks");
  const fourth = await ann.post("/api/budget/sheet/sync", {});
  assert.deepEqual(fourth.body.unknown.map((u) => u.sheet), ["Snacks"]);
  assert.ok((await page(ann)).toClassify.some((g) => g.merchantKey === "PHARMAPRIX"));

  // 6. Rows are never deleted: one deleted in the sheet comes back; one typed by hand stays.
  const goneId = String(appIdAt(rowOf("Test Fitness Club Inc")));
  sheet.deleteRow("Transactions", rowOf("Test Fitness Club Inc"));
  sheet.type("Transactions", 60, 1, "typed by hand");
  const fifth = await ann.post("/api/budget/sheet/sync", {});
  assert.equal(fifth.body.handRows, 1);
  const grid = sheet.grid("Transactions");
  assert.ok(grid.some((row) => String(row?.[6]) === goneId), "the deleted row is back");
  assert.equal(grid[59][1], "typed by hand");
  assert.ok(grid.findIndex((row) => String(row?.[6]) === goneId) > 59, "added after the last row");

  // 7. Ticking August September: backed up first, then written.
  const ticked = await ann.post("/api/budget/sheet/sync", { confirm: true, include: ["August September"] });
  assert.deepEqual(ticked.body.backups, ["August September (backup)"]);
  assert.deepEqual(sheet.grid("August September (backup)"), original);
  assert.equal(sheet.grid("August September")[0].includes("Gam"), false);
  assert.ok(sheet.writes.findIndex((w) => w.op === "duplicate") < sheet.writes.findIndex((w) => w.title === "August September" && w.op === "clear"), "backup before clearing");

  // 8. A month tab edited by hand is backed up before it's written again.
  sheet.type("October", 2, 2, 999);
  await uploadCsv(ann, csv([["2026-10-09", "pos purchase", ["Apos Fake Corner Cafe", "Montr"], "-2.25"]]));
  const sixth = await ann.post("/api/budget/sheet/sync", {});
  assert.deepEqual(sixth.body.backups, ["October (backup)"]);
  assert.equal(sheet.grid("October (backup)")[1][2], 999);
  assert.deepEqual(sheet.grid("October")[1].slice(2, 3), [5.75]);
  // Unchanged tabs aren't written again.
  const writesBefore = sheet.writes.length;
  const seventh = await ann.post("/api/budget/sheet/sync", {});
  assert.deepEqual(seventh.body.monthTabs, []);
  assert.ok(sheet.writes.slice(writesBefore).every((w) => w.title === "Transactions"));
});

// ---- Per person ----

test("per person: same CSV for two people, rules and categories never cross, other ids are 404, deleting one leaves the other", async (t) => {
  const sheetA = fakeSheets({});
  const sheets = new Map();
  const { owner, invited, database } = await budgetApp(t, { sheets });
  const ann = await owner(); // only the admin here
  const amy = await invited(ann, "amy"); // user A
  const bob = await invited(ann, "bob"); // user B
  await giveEverything(ann, amy);
  await giveEverything(ann, bob);
  sheets.set(amy.id, sheetA);
  await amy.put("/api/settings/connections/budget_sheet", { sheetId: SHEET_ID, startMonth: "2026-08" });
  await uploadCsv(amy, FIXTURE);
  await uploadCsv(bob, FIXTURE);
  const amyData = await page(amy);
  const bobData = await page(bob);
  assert.notDeepEqual(amyData.categories.map((c) => c.id), bobData.categories.map((c) => c.id), "each has their own category rows");

  // Amy's rules and categories only touch her rows.
  await amy.post("/api/budget/merchants/classify", { merchantKey: "TIM HORTONS", categoryId: categoryId(amyData, "Eating Out") });
  await amy.patch(`/api/budget/categories/${categoryId(amyData, "Drinks")}`, { name: "Coffee" });
  await amy.post("/api/budget/categories", { name: "Amy only", necessary: false });
  await amy.post("/api/budget/sheet/sync", { confirm: true });
  const bobNow = await page(bob);
  assert.ok(bobNow.toClassify.some((g) => g.merchantKey === "TIM HORTONS"), "Amy's rule doesn't sort Bob's rows");
  assert.ok(bobNow.categories.some((c) => c.name === "Drinks") && !bobNow.categories.some((c) => c.name === "Amy only" || c.name === "Coffee"));
  assert.deepEqual((await bob.get("/api/budget/rules")).body.rules, []);
  await uploadCsv(bob, csv([["2026-10-07", "pos purchase", ["Apos Tim Hortons #77", "Montr"], "-3.00"]]));
  assert.ok((await page(bob, "2026-10")).toClassify.some((g) => g.merchantKey === "TIM HORTONS"));
  // Bob has no sheet: Budget works, sync says so, and nothing reads Amy's.
  assert.equal(bobNow.sheet.connected, false);
  const writes = sheetA.writes.length;
  assert.equal((await bob.post("/api/budget/sheet/sync", { confirm: true })).status, 409);
  assert.equal((await bob.get("/api/budget/bootstrap")).status, 409);
  assert.equal(sheetA.writes.length, writes);

  // Every budget endpoint, as Bob, with Amy's ids: 404 (and nothing of hers changes).
  const amyIds = {
    transactions: allRows(await page(amy)).map((tx) => tx.id),
    imports: (await amy.get("/api/budget/imports")).body.imports.map((i) => i.id),
    categories: (await amy.get("/api/budget/categories")).body.categories.map((c) => c.id),
    rules: (await amy.get("/api/budget/rules")).body.rules.map((r) => r.id),
    accounts: (await amy.get("/api/budget/accounts")).body.accounts.map((a) => a.id)
  };
  for (const [kind, ids] of Object.entries(amyIds)) assert.ok(ids.length, `Amy has ${kind}`);
  const bobCategory = bobNow.categories[0].id;
  const bobTransaction = allRows(bobNow)[0].id;
  const snapshot = async (userId) => JSON.stringify((await database.query(
    `SELECT (SELECT json_agg(t ORDER BY id) FROM budget_transactions t WHERE user_id = $1) AS t,
            (SELECT json_agg(c ORDER BY id) FROM budget_categories c WHERE user_id = $1) AS c,
            (SELECT json_agg(r ORDER BY id) FROM merchant_rules r WHERE user_id = $1) AS r,
            (SELECT json_agg(i ORDER BY id) FROM budget_imports i WHERE user_id = $1) AS i,
            (SELECT json_agg(a ORDER BY id) FROM budget_accounts a WHERE user_id = $1) AS a,
            (SELECT row_to_json(s) FROM budget_settings s WHERE user_id = $1) AS s`, [userId])).rows[0]);
  const before = await snapshot(amy.id);
  const router = sections.find((s) => s.id === "budget").createRouter({ database: null });
  const routes = router.stack.filter((layer) => layer.route && layer.route.path.includes(":id"))
    .flatMap((layer) => Object.keys(layer.route.methods).map((method) => [method.toUpperCase(), layer.route.path]));
  assert.ok(routes.length >= 9, `${routes.length} routes with ids`);
  const bodies = { categoryId: bobCategory, scope: "always", excluded: true, use: "app", name: "Bob's", necessary: true };
  for (const [method, routePath] of routes) {
    const kind = routePath.split("/")[1];
    for (const id of amyIds[kind].slice(0, 3)) {
      const response = await bob.request(method, `/api/budget${routePath.replace(":id", id)}`, method === "GET" ? undefined : bodies);
      assert.equal(response.status, 404, `${method} ${routePath} with Amy's ${kind} id: ${response.status} ${response.text}`);
    }
  }
  // Amy's category ids in a body are refused too, on Bob's own rows.
  for (const id of amyIds.categories.slice(0, 3)) {
    assert.equal((await bob.post(`/api/budget/transactions/${bobTransaction}/category`, { categoryId: id, scope: "one" })).status, 404);
    assert.equal((await bob.post("/api/budget/merchants/classify", { merchantKey: "TIM HORTONS", categoryId: id })).status, 404);
    assert.equal((await bob.patch(`/api/budget/rules/${amyIds.rules[0]}`, { categoryId: id })).status, 404);
  }
  // Amy's account: Bob can't upload to it, filter by it or see it.
  for (const id of amyIds.accounts) {
    assert.equal((await bob.upload(`/api/budget/imports?account=${id}`, FIXTURE)).status, 404);
    assert.equal((await bob.get(`/api/budget?month=2026-08&account=${id}`)).status, 404);
  }
  assert.deepEqual((await bob.get("/api/budget/accounts")).body.accounts.map((a) => a.id).filter((id) => amyIds.accounts.includes(id)), []);
  assert.equal(await snapshot(amy.id), before, "nothing of Amy's changed");
  const bobText = JSON.stringify(await Promise.all(["/api/budget?month=2026-08", "/api/budget/rules", "/api/budget/imports", "/api/budget/categories"].map(async (url) => (await bob.get(url)).body)));
  const bobRows = new Set([...allRows(await page(bob)), ...allRows(await page(bob, "2026-09")), ...allRows(await page(bob, "2026-10"))].map((tx) => tx.id));
  assert.ok(bobRows.size > 20);
  for (const id of amyIds.transactions) assert.equal(bobRows.has(id), false, "Bob never sees Amy's rows");
  assert.equal(bobText.includes("Amy only"), false);

  // Admin shows no budget data for anyone.
  const adminText = JSON.stringify([(await ann.get("/api/admin")).body, (await ann.get(`/api/admin/users/${amy.id}`)).body, (await ann.get(`/api/admin/users/${bob.id}`)).body]);
  assert.equal(/TIM HORTONS|Tim Hortons|Bistro|Amy only|merchant|amountCents|budget_/i.test(adminText), false, "no budget data in Admin");

  // Download my data has Amy's budget, and only hers.
  const exported = await amy.get("/api/settings/account/export");
  assert.equal(exported.status, 200);
  assert.ok(["budget_transactions", "budget_categories", "merchant_rules", "budget_imports", "budget_settings"].every((name) => exported.text.includes(name)));
  assert.ok(exported.text.includes("Amy only"));
  assert.equal((await bob.get("/api/settings/account/export")).text.includes("Amy only"), false);

  // Amy deletes her account: all of her budget goes, Bob's is untouched.
  const bobBefore = await snapshot(bob.id);
  assert.equal((await amy.post("/api/settings/account/delete", { password: PASSWORD })).status, 204);
  for (const table of ["budget_transactions", "budget_categories", "merchant_rules", "budget_imports", "budget_settings", "budget_suggestions"]) {
    assert.equal((await database.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE user_id = $1`, [amy.id])).rows[0].n, 0, table);
  }
  assert.equal(await snapshot(bob.id), bobBefore);
});

test("holds through the API: paired on import, hidden and not counted; putting one back puts back both for good", async (t) => {
  const { owner } = await budgetApp(t);
  const ann = await owner();
  const made = await uploadCsv(ann, SHAPES);
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.import.added, 24);
  assert.equal(made.body.import.reversed, 2);
  assert.equal(made.body.import.ignored, 1);
  let data = await page(ann);
  assert.equal(data.reversed.length, 4);
  assert.ok(data.reversed.every((tx) => tx.excludedReason === "reversed" && tx.pairedId));
  assert.equal(data.excluded.some((tx) => tx.excludedReason === "reversed"), false, "kept apart from Excluded");
  const open = (key) => data.toClassify.find((g) => g.merchantKey === key);
  assert.equal(open("LS SPIRULINA").count, 1, "one Spirulina purchase is still a purchase");
  assert.deepEqual(open("FAKE SHOE STORE").transactions.map((tx) => tx.amountCents), [-3000], "a credit with no purchase is a refund");
  assert.ok(open("UBER EATS") && !open("UBER TRIP"));
  const transport = data.categories.find((c) => c.name === "Transportation");
  assert.deepEqual(transport.transactions.map((tx) => tx.merchantKey).sort(), ["BIXI", "UBER TRIP"], "the $100 Bixi hold isn't counted");
  assert.equal(transport.totalCents, 1234 + 325);

  // Put the Bixi hold back: both halves return, and a new import doesn't pair them again.
  const hold = data.reversed.find((tx) => tx.merchantKey === "BIXI" && tx.amountCents === 10000);
  assert.equal((await ann.post(`/api/budget/transactions/${hold.id}/exclude`, { excluded: false })).status, 200);
  data = await page(ann);
  assert.equal(data.reversed.length, 2);
  assert.equal((await uploadCsv(ann, SHAPES)).body.import.reversed, 0);
  data = await page(ann);
  assert.equal(data.reversed.length, 2);
  const back = data.toClassify.find((g) => g.merchantKey === "BIXI");
  assert.deepEqual(back.transactions.map((tx) => tx.amountCents).sort((a, b) => a - b), [-10000, 10000], "both back in To classify");
});

test("key versions through the API: re-uploading recomputes old keys, and saved rules move with them", async (t) => {
  const { owner, database } = await budgetApp(t);
  const ann = await owner();
  assert.equal((await uploadCsv(ann, SHAPES)).status, 201);
  let data = await page(ann);
  const eatingOut = categoryId(data, "Eating Out");
  const groceries = categoryId(data, "Grocceries");
  // Make it look like migration 035's version 1: old keys, no saved merchant text, old rules.
  const q = (sql, params) => database.query(sql, [ann.id, ...params]);
  await q(`UPDATE budget_transactions SET merchant_key = 'UBER CANADA/UBERTRIP', merchant_text = NULL, key_version = 1,
    category_id = $2, classified_by = 'rule' WHERE user_id = $1 AND merchant_key = 'UBER TRIP'`, [eatingOut]);
  await q(`UPDATE budget_transactions SET merchant_key = 'MARCHE AVE DU PARC', merchant_text = NULL, key_version = 1
    WHERE user_id = $1 AND description LIKE 'Fpos Marche%'`, []);
  await q("UPDATE budget_transactions SET merchant_text = NULL, key_version = 1 WHERE user_id = $1 AND merchant_key = 'CHIPOTLE'", []);
  for (const [key, category] of [["UBER CANADA/UBERTRIP", eatingOut], ["MARCHE AVE DU PARC", groceries], ["GONE STORE", groceries]]) {
    await q("INSERT INTO merchant_rules (user_id, merchant_key, category_id, source, key_version) VALUES ($1, $2, $3, 'user', 1)", [key, category]);
  }
  let rules = (await ann.get("/api/budget/rules")).body.rules;
  const ruleOf = (key) => rules.find((r) => r.merchantKey === key);
  assert.equal(ruleOf("UBER CANADA/UBERTRIP").stale, false, "rows not uploaded again still have its key");
  assert.equal(ruleOf("GONE STORE").stale, true, "no row has its key: shown, never guessed at");

  // Upload the same file again: nothing new, keys recomputed, the rules follow.
  const again = await uploadCsv(ann, SHAPES);
  assert.equal(again.body.import.added, 0);
  assert.equal(again.body.import.rekeyed, 5, "the 5 rows from the old version (1 Uber trip, 1 Marche, 3 Chipotle)");
  rules = (await ann.get("/api/budget/rules")).body.rules;
  assert.equal(ruleOf("UBER CANADA/UBERTRIP"), undefined);
  assert.equal(ruleOf("MARCHE AVE DU PARC"), undefined);
  assert.equal(ruleOf("UBER TRIP").categoryId, eatingOut, "the person's rule, under its new key");
  assert.equal(ruleOf("MARCHE AVE DU P").categoryId, groceries);
  assert.equal(ruleOf("GONE STORE").stale, true);
  const { rows: versions } = await q("SELECT DISTINCT key_version FROM merchant_rules WHERE user_id = $1 AND merchant_key <> 'GONE STORE'", []);
  assert.deepEqual(versions.map((r) => r.key_version), [KEY_VERSION]);
  data = await page(ann);
  // All three forms of the Marche store now sort by the moved rule.
  const marche = data.categories.find((c) => c.name === "Grocceries").transactions.filter((tx) => tx.merchantKey === "MARCHE AVE DU P");
  assert.equal(marche.length, 3);
  assert.ok(data.categories.find((c) => c.name === "Eating Out").transactions.some((tx) => tx.merchantKey === "UBER TRIP"));
  const { rows: moves } = await q("SELECT from_key, to_key FROM budget_key_moves WHERE user_id = $1 ORDER BY from_key", []);
  assert.deepEqual(moves.map((m) => `${m.from_key} -> ${m.to_key}`), ["MARCHE AVE DU PARC -> MARCHE AVE DU P", "UBER CANADA/UBERTRIP -> UBER TRIP"]);
  const { rows: texts } = await q("SELECT merchant_text FROM budget_transactions WHERE user_id = $1 AND merchant_text IS NOT NULL", []);
  assert.equal(texts.some((r) => /\d{8,}/.test(r.merchant_text)), false, "no long digit run is saved");
  assert.ok(texts.some((r) => r.merchant_text.startsWith("###############")), "the Bixi reference is masked, its length kept");
});

// ---- Accounts and formats ----

test("formats: each fixture is detected as its own format only; RBC never matches; the wrong account is refused", () => {
  const headerOf = (text) => parseCsv(text).find((cells) => detect(cells));
  const expected = [[FIXTURE, "scotia-debit"], [SHAPES, "scotia-debit"], [CARD, "scotia-credit"], [CARD_RECENT, "scotia-credit"]];
  for (const [text, id] of expected) {
    const cells = headerOf(text);
    assert.deepEqual(FORMATS.filter((f) => f.detect(cells)).map((f) => f.id), [id]);
    assert.equal(readStatement(text).format, id);
  }
  const rbc = FORMATS.find((f) => f.id === "rbc");
  assert.equal(rbc.available, false);
  assert.equal(parseCsv(CARD).concat(parseCsv(FIXTURE)).some((cells) => rbc.detect(cells)), false);
  assert.throws(() => readStatement(CARD, { expect: { format: "scotia-debit", accountName: "Scotia chequing" } }),
    /looks like a Scotiabank Visa export, but “Scotia chequing” is a Scotiabank chequing account/);
  assert.throws(() => readStatement(FIXTURE, { expect: { format: "scotia-credit", accountName: "Scotia Visa" } }),
    /looks like a Scotiabank chequing export, but “Scotia Visa” is a Scotiabank Visa account/);
  assert.throws(() => readStatement(FIXTURE, { expect: { format: "rbc", accountName: "RBC" } }), /RBC exports aren't supported yet/);
});

test("Visa: signs, pending skipped, last 4 only, payments, fee and cash back excluded, same-day repeats kept", () => {
  const { format, transactions, pending, ignored, cardLast4, skipped } = readStatement(CARD);
  assert.equal(format, "scotia-credit", "the header is found after the title line");
  assert.deepEqual([pending, ignored, skipped.length], [1, 1, 0]);
  assert.deepEqual(cardLast4, ["4321"]);
  assert.equal(/\*{4}|4321/.test(JSON.stringify(transactions)), false, "the masked card column isn't in any row");
  assert.equal(transactions.some((t) => /\d{8,}/.test(JSON.stringify(t))), false);
  const by = (key) => transactions.filter((t) => t.merchantKey === key);
  assert.deepEqual(by("PROVIGO GUILLAU").map((t) => t.amountCents), [5421], "a purchase is positive (the file's sign)");
  assert.deepEqual(by("LA FITNESS").map((t) => [t.bankKind, t.amountCents]), [["card purchase", 4519], ["card credit", -4519]]);
  assert.deepEqual(by("POSIVELO").map((t) => [t.date, t.amountCents, t.occurrence]), [["2026-08-10", 16908, 1], ["2026-08-10", 16908, 2]]);
  assert.equal(by("LA FITNESS*ANN")[0].bucket, "purchase", "the gym's own annual fee is a purchase, not the card's fee");
  const excluded = transactions.filter((t) => t.bucket === "excluded").map((t) => [t.description, t.excludedReason, t.merchantKey, t.locationText]);
  assert.deepEqual(excluded, [
    ["Payment from", "card_payment", "", null], ["Scotiabank transit", "card_payment", "", null],
    ["Annual fee", "bank_fee", "", null], ["Annual cash back", "rewards", "", null], ["Bns standing orders", "card_payment", "", null]
  ], "no account digits kept from payments");
  assert.equal(by("FAKE GIFT SHOP")[0].locationText, "Montreal,Qc (Apple Pay)", "a quoted comma in the Sub-description");
  assert.equal(by("FAKE SHOE STORE")[0].amountCents, -4000, "a credit is negative");
  assert.equal(transactions.some((t) => /montreal|toronto|800-555/i.test(t.merchantKey)), false, "the location is never in a key");
  const pairs = findReversals(transactions.map((t, i) => ({ ...t, id: String(i + 1), accountId: "1" })));
  assert.equal(pairs.length, 1, "the gym's hold and its reversal pair; the shoe return stays a refund");
});

test("merchant keys: the same store gives the same key on chequing and on the Visa", () => {
  const debit = (text) => FORMATS[0].key("pos purchase", text);
  const credit = (text) => FORMATS[1].key("card purchase", text);
  const same = [
    ["Apos Provigo Guillau     Montr ", "provigo guillaume vail   ", "PROVIGO GUILLAU"],
    ["Opos Uber Canada/Ubertriptoron ", "uber canada/ubertrip     ", "UBER TRIP"],
    ["Opos Uber Canada/Uberonemtoron ", "uberone ca/uberonememb   ", "UBER ONE"],
    ["Apos Marche Ave Du P     Montr ", "marche ave du parc 211   ", "MARCHE AVE DU P"],
    ["Apos Pres/Sskqnvqmzv     Toron ", "presto fare/z9x8c7v6b5   ", "PRESTO"],
    ["Fpos Pres/Abcdefgh       Toron ", "presto fare/q1w2e3r4     ", "PRESTO"],
    ["Apos Sq *Posivelo        Montr ", "sq *posivelo             ", "POSIVELO"],
    ["Apos Tim Hortons #1234   Montr ", "tim hortons #9999        ", "TIM HORTONS"]
  ];
  for (const [chequing, visa, key] of same) {
    assert.equal(debit(chequing), key, chequing);
    assert.equal(credit(visa), key, visa);
  }
  assert.equal(obviousDefault("PRESTO"), "transportation");
  assert.equal(credit("president's choice       "), "PRESIDENT'S CHO", "Presto only with its slash or as a word");
});

test("accounts: uploads are checked against the account, rules work across accounts, filter by account", async (t) => {
  const { owner } = await budgetApp(t);
  const ann = await owner();
  assert.equal((await ann.upload("/api/budget/imports", FIXTURE)).status, 400, "an upload needs an account");
  const formats = (await ann.get("/api/budget/accounts")).body.formats;
  assert.deepEqual(formats.map((f) => [f.id, f.label, f.available]), [
    ["scotia-debit", "Scotiabank chequing", true], ["scotia-credit", "Scotiabank Visa", true], ["rbc", "RBC (coming soon)", false]]);
  assert.equal((await ann.post("/api/budget/accounts", { name: "RBC chequing", format: "rbc" })).status, 400);
  assert.equal((await ann.post("/api/budget/accounts", { name: "Visa 4520123412341234", format: "scotia-credit" })).status, 400, "no card numbers in names");
  const chequing = await accountFor(ann, "Scotia chequing", "scotia-debit");
  const visa = await accountFor(ann, "Scotia Visa", "scotia-credit");
  assert.equal((await ann.post("/api/budget/accounts", { name: "scotia visa", format: "scotia-credit" })).status, 409);

  const wrong = await ann.upload(`/api/budget/imports?account=${chequing}`, CARD);
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /looks like a Scotiabank Visa export/);
  assert.equal((await ann.upload(`/api/budget/imports?account=${visa}`, FIXTURE)).status, 400);

  assert.equal((await ann.upload(`/api/budget/imports?account=${chequing}`, FIXTURE)).status, 201);
  assert.equal((await ann.upload(`/api/budget/imports?account=${chequing}`, csv([["2026-08-03", "pos purchase", ["Apos Provigo Guillau", "Montr"], "-20.00"]]))).status, 201);
  const data = await page(ann);
  // Provigo learned on chequing sorts the Visa's Provigo too.
  await ann.post("/api/budget/merchants/classify", { merchantKey: "PROVIGO GUILLAU", categoryId: categoryId(data, "Grocceries") });
  const made = await ann.upload(`/api/budget/imports?account=${visa}`, CARD);
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.import.pending, 1);
  assert.equal(made.body.import.ignored, 1);
  assert.equal(made.body.import.last4Set, "4321");
  assert.equal(made.body.import.cardWarning, null);
  assert.equal(made.body.import.reversed, 1, "the gym's hold pairs within the Visa");
  const accounts = (await ann.get("/api/budget/accounts")).body.accounts;
  assert.deepEqual(accounts.map((a) => [a.name, a.last4]), [["Scotia chequing", null], ["Scotia Visa", "4321"]]);

  const all = await page(ann);
  const visaOnly = (await ann.get(`/api/budget?month=2026-08&account=${visa}`)).body;
  const chequingOnly = (await ann.get(`/api/budget?month=2026-08&account=${chequing}`)).body;
  assert.equal(visaOnly.account, visa);
  const ids = (d) => new Set([...allRows(d), ...d.reversed].map((tx) => tx.id));
  assert.equal(ids(all).size, ids(visaOnly).size + ids(chequingOnly).size, "the two filters split All accounts");
  assert.ok([...ids(visaOnly)].every((id) => !ids(chequingOnly).has(id)));
  assert.ok([...allRows(visaOnly), ...visaOnly.reversed].every((tx) => tx.accountId === visa));
  const groceries = all.categories.find((c) => c.name === "Grocceries").transactions.filter((tx) => tx.merchantKey === "PROVIGO GUILLAU");
  assert.deepEqual(groceries.map((tx) => tx.accountId).sort(), [chequing, visa].sort(), "one rule, both accounts");
  assert.equal(groceries.find((tx) => tx.accountId === visa).location, "Montreal Qc (Apple Pay)");
  const gym = allRows(all).concat(all.reversed).filter((tx) => tx.merchantKey.startsWith("LA FITNESS"));
  assert.ok(gym.length && gym.every((tx) => tx.location === null), "a phone number isn't shown");
  // Card payments: excluded on both sides, never counted.
  const payments = all.excluded.filter((tx) => tx.excludedReason === "card_payment");
  assert.ok(payments.some((tx) => tx.accountId === chequing) && payments.some((tx) => tx.accountId === visa));
  const reasons = new Set(all.excluded.filter((tx) => tx.accountId === visa).map((tx) => tx.excludedReason));
  assert.deepEqual([...reasons].sort(), ["bank_fee", "card_payment", "rewards"]);

  // A file for another card on this account: imported, with a warning.
  const other = await ann.upload(`/api/budget/imports?account=${visa}`, CARD.replace(/\*{12}4321/g, "************8765"));
  assert.match(other.body.import.cardWarning, /card ending 8765, but “Scotia Visa” is the card ending 4321/);
  assert.equal((await ann.get("/api/budget/accounts")).body.accounts.find((a) => a.id === visa).last4, "4321", "last4 isn't changed");
  // Renaming.
  assert.equal((await ann.patch(`/api/budget/accounts/${visa}`, { name: "Momentum Visa" })).status, 200);
  assert.equal((await ann.patch(`/api/budget/accounts/${visa}`, { name: "Scotia chequing" })).status, 409);
});

test("accounts: overlapping uploads add nothing twice, same-day repeats included", async (t) => {
  const { owner, invited } = await budgetApp(t);
  const ann = await owner();
  const amy = await invited(ann, "amy");
  await giveEverything(ann, amy);
  const count = async (browser, key) => {
    const d = await page(browser);
    return [...allRows(d), ...d.reversed].filter((tx) => !key || tx.merchantKey === key).length;
  };
  // Ann: the recent file, then the full one. Amy: the full one only.
  const recent = await uploadCsv(ann, CARD_RECENT, { name: "Scotia Visa", format: "scotia-credit" });
  assert.equal(recent.body.import.pending, 1);
  const full = await uploadCsv(ann, CARD, { name: "Scotia Visa", format: "scotia-credit" });
  assert.equal(full.body.import.duplicates, recent.body.import.added, "every row of the recent file was already in");
  await uploadCsv(amy, CARD, { name: "Scotia Visa", format: "scotia-credit" });
  assert.equal(await count(ann, "POSIVELO"), 2, "the two same-day rides stay exactly two");
  assert.equal(await count(ann), await count(amy), "same rows as uploading the full file alone");
  const again = await uploadCsv(ann, CARD_RECENT, { name: "Scotia Visa", format: "scotia-credit" });
  assert.equal(again.body.import.added, 0);
  assert.equal(await count(ann, "POSIVELO"), 2);
});

test("migration 037: existing rows go to a Scotia chequing account, card payments relabelled, duplicates per account", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  const dir = path.join(__dirname, "..", "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const name of files.filter((f) => f < "037")) await db.exec(fs.readFileSync(path.join(dir, name), "utf8"));
  await db.exec(`
    INSERT INTO users (username, password_hash) VALUES ('ann', 'x'), ('bob', 'x'), ('cat', 'x');
    INSERT INTO budget_imports (user_id, format) SELECT id, 'scotia_chequing' FROM users WHERE username IN ('ann', 'bob');
    INSERT INTO budget_transactions (user_id, import_id, local_date, description, bank_kind, amount_cents, bucket, excluded_reason)
    SELECT i.user_id, i.id, '2026-08-13', 'Mb-Credit Card/Loc Pay.', 'customer transfer dr.', 6000, 'excluded', 'transfer' FROM budget_imports i;
    INSERT INTO budget_transactions (user_id, import_id, local_date, description, bank_kind, amount_cents, bucket, excluded_reason)
    SELECT i.user_id, i.id, '2026-08-14', 'Mb-Transfer', 'customer transfer dr.', 5000, 'excluded', 'transfer' FROM budget_imports i;
  `);
  await db.exec(fs.readFileSync(path.join(dir, files.find((f) => f.startsWith("037"))), "utf8"));
  const { rows: accounts } = await db.query("SELECT u.username, a.name, a.format FROM budget_accounts a JOIN users u ON u.id = a.user_id ORDER BY u.username");
  assert.deepEqual(accounts.map((a) => [a.username, a.name, a.format]), [["ann", "Scotia chequing", "scotia-debit"], ["bob", "Scotia chequing", "scotia-debit"]], "nobody without budget data gets one");
  const { rows: tx } = await db.query(
    `SELECT t.description, t.excluded_reason, a.user_id = t.user_id AS own FROM budget_transactions t
     JOIN budget_accounts a ON a.id = t.account_id ORDER BY t.id`);
  assert.ok(tx.every((r) => r.own));
  assert.deepEqual([...new Set(tx.map((r) => `${r.description}: ${r.excluded_reason}`))].sort(), ["Mb-Credit Card/Loc Pay.: card_payment", "Mb-Transfer: transfer"]);
  const { rows: formats } = await db.query("SELECT DISTINCT format FROM budget_imports");
  assert.deepEqual(formats.map((r) => r.format), ["scotia-debit"]);
  // The same row in a second account of Ann's is allowed now.
  await db.exec(`
    INSERT INTO budget_accounts (user_id, name, format) SELECT id, 'Scotia Visa', 'scotia-credit' FROM users WHERE username = 'ann';
    INSERT INTO budget_transactions (user_id, account_id, local_date, description, bank_kind, amount_cents, bucket)
    SELECT a.user_id, a.id, '2026-08-14', 'Mb-Transfer', 'card purchase', 5000, 'purchase' FROM budget_accounts a WHERE a.name = 'Scotia Visa';`);
  await assert.rejects(db.exec(`
    INSERT INTO budget_transactions (user_id, account_id, local_date, description, bank_kind, amount_cents, bucket)
    SELECT a.user_id, a.id, '2026-08-14', 'Mb-Transfer', 'card purchase', 5000, 'purchase' FROM budget_accounts a WHERE a.name = 'Scotia Visa';`), /once_per_account/);
  await db.close();
});
