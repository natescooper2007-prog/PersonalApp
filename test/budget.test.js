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
const { readStatement, parseCsv, BudgetCsvError } = require("../core/budget-csv");
const { merchantKey, cleanDescription } = require("../core/budget-normalize");
const { obviousDefault, alwaysAsk, canAutoApply, OBVIOUS } = require("../core/budget-classify");
const { bootstrapReport } = require("../core/budget-bootstrap");
const layout = require("../core/budget-layout");
const { createBudgetSuggester, requestBody } = require("../core/budget-suggest");

const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures", "scotiabank-sample.csv"), "utf8");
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
  assert.equal(format, "scotia_chequing");
  assert.equal(transactions.length, 24);
  assert.deepEqual(skipped, []);
  const by = (key) => transactions.filter((tx) => tx.merchantKey === key);
  assert.deepEqual(by("TIM HORTONS").map((tx) => tx.amountCents), [425, 610], "spending is positive");
  assert.deepEqual(by("STEAMGAMES.COM").map((tx) => tx.amountCents), [1999, -1999], "a return is negative in its category");
  assert.deepEqual(by("UBER CANADA/UBERTRIP").map((tx) => tx.amountCents).sort((a, b) => a - b), [-715, 715], "a correction is a refund");
  const reasons = Object.fromEntries(transactions.filter((tx) => tx.bucket === "excluded").map((tx) => [tx.bankKind, tx.excludedReason]));
  assert.deepEqual(reasons, {
    "crd. card bill payment": "card_payment", deposit: "income", "customer transfer cr.": "transfer", "customer transfer dr.": "transfer",
    "abm withdrawal": "cash", "service charge": "bank_fee", interest: "interest"
  });
  const eTransfer = transactions.find((tx) => tx.eTransfer);
  assert.equal(eTransfer.bucket, "purchase");
  assert.equal(eTransfer.merchantKey, "", "an e-transfer has no merchant to learn");
  for (const tx of transactions) assert.equal(/\d{8,}/.test(tx.description + tx.merchantKey), false, `${tx.description} has a long digit run`);
  assert.equal(transactions.find((tx) => tx.bankKind === "customer transfer cr.").description, "Pc From", "the account number is gone");
  // Nothing of the Filter or Balance columns is kept.
  assert.equal(JSON.stringify(transactions).includes("statement period"), false);
  assert.equal(JSON.stringify(transactions).includes("1199.06"), false);
  // The same date + description + amount twice in one file: both kept.
  assert.deepEqual(by("COINAMATIC RUE TEST").map((tx) => tx.occurrence), [1, 2]);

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
  assert.equal(merchantKey("Coinamatic-1234 Rue Test Montr ", { fixedWidth: true }), "COINAMATIC RUE TEST");
  assert.equal(merchantKey("123456789012345 Bixi Montreal ", { fixedWidth: true }), "BIXI");
  assert.equal(merchantKey("Opos 12.34 Sq *Fake Shop  Toron ", { fixedWidth: true }), "FAKE SHOP");
});

test("obvious merchants: written by hand, only clear ones; pharmacies, Costco and corner stores always ask", () => {
  assert.equal(obviousDefault("STM"), "transportation");
  assert.equal(obviousDefault("UBER CANADA/UBERTRIP"), "transportation");
  assert.equal(obviousDefault("METRO PLUS"), "grocceries");
  assert.equal(obviousDefault("METROPOLIS"), null, "whole words only");
  assert.equal(obviousDefault("SPOTIFY"), "subscriptions");
  assert.equal(obviousDefault("COINAMATIC RUE TEST"), "laundry");
  for (const key of ["COSTCO WHOLESALE", "PHARMAPRIX", "REXALL PHARMACY", "AMAZON.CA", "DEPANNEUR GREEN", "COUCHE-TARD"]) {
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
  assert.equal(canAutoApply({ ...ok, key: "COSTCO WHOLESALE" }), false);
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
  assert.deepEqual(report.rules, [{ merchantKey: "TIM", categoryId: "1" }]);
  assert.deepEqual(report.ambiguous.map((m) => [m.id, m.candidates.sort().join("+")]).sort(), [["c", "1+2"], ["d", "1+2"], ["e", "3+4"], ["g", "2"], ["h", "2"]]);
  assert.deepEqual(report.unmatched.map((m) => [m.id, m.note]), [["f", null], ["i", "Only in Gam, which isn't one of your categories"]]);
  assert.deepEqual(report.otherColumns, ["Gam"]);
});

// ---- Through the API ----

test("import: rules and obvious merchants sort, the rest goes to To classify; re-importing adds nothing", async (t) => {
  const { owner } = await budgetApp(t);
  const ann = await owner();
  const first = await ann.upload("/api/budget/imports", FIXTURE);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.body.import.added, 24);
  assert.equal(first.body.import.excluded, 7);
  let data = await page(ann);
  // A brand-new person: the obvious merchants are sorted, marked as such.
  const sorted = Object.fromEntries(data.categories.filter((c) => c.transactions.length).map((c) => [c.name, c.transactions.map((tx) => tx.classifiedBy)]));
  assert.deepEqual(sorted, { Transportation: ["obvious", "obvious"], Laundry: ["obvious", "obvious"] });
  assert.equal(data.categories.find((c) => c.name === "Transportation").totalCents, 0, "a correction cancels the ride");
  const keys = data.toClassify.map((g) => g.merchantKey).sort();
  assert.ok(keys.includes("COSTCO WHOLESALE") && keys.includes("PHARMAPRIX"), "ambiguous merchants are asked about");
  assert.equal(data.toClassifySingle.length, 1, "the e-transfer, on its own");
  assert.equal(data.totals.totalCents, 700, "only classified purchases count");
  assert.equal(data.excluded.length, 6, "interest is in September");

  const again = await ann.upload("/api/budget/imports", FIXTURE);
  assert.deepEqual([again.body.import.added, again.body.import.duplicates], [0, 24]);
  // A later file with the laundry three times that day: the third is new.
  const later = csv([["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"], ["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"], ["2026-08-05", "pos purchase", ["Coinamatic-1234 Rue Test", "Montr"], "-3.50"]]);
  assert.equal((await ann.upload("/api/budget/imports", later)).body.import.added, 1);
  assert.equal((await ann.upload("/api/budget/imports", "Date,Amount\n2026-01-01,5")).status, 400);
  assert.equal((await ann.post("/api/budget/imports", {})).status, 400);
});

test("classifying: Always remembers the merchant (and wins over the obvious list), Just this doesn't; renaming turns the obvious list off", async (t) => {
  const { owner, database } = await budgetApp(t);
  const ann = await owner();
  await ann.upload("/api/budget/imports", FIXTURE);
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
  await ann.upload("/api/budget/imports", csv([["2026-10-03", "pos purchase", ["Opos Spotify P9876ZYXW", "Stock"], "-11.99"]]));
  const oct = await page(ann, "2026-10");
  assert.deepEqual(oct.categories.find((c) => c.name === "Drinks").transactions.map((tx) => [tx.merchantKey, tx.classifiedBy]), [["SPOTIFY", "rule"]]);

  // Renaming Laundry makes it the person's own: the obvious list stops filling it.
  const laundry = categoryId(data, "Laundry");
  assert.equal((await ann.patch(`/api/budget/categories/${laundry}`, { name: "Wash" })).status, 200);
  await ann.upload("/api/budget/imports", csv([["2026-10-04", "pos purchase", ["Coinamatic-9999 Rue Autre", "Montr"], "-3.75"]]));
  assert.ok((await page(ann, "2026-10")).toClassify.some((g) => g.merchantKey === "COINAMATIC RUE AUTRE"));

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
  await ann.upload("/api/budget/imports", FIXTURE);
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
  await ann.upload("/api/budget/imports", csv([["2026-10-05", "withdrawal", "Free Interac E-Transfer ", "-25.00"]]));
  const oct = await page(ann, "2026-10");
  assert.equal(oct.excluded.filter((tx) => tx.eTransfer).length, 1);
  assert.equal(oct.toClassifySingle.length, 0);
});

test("Claude suggestions: only keys, amounts and categories sent; a certain answer over $150 isn't applied; counted", async (t) => {
  const sent = [];
  const answers = {
    "FAKE THRIFT SHOP": ["Grocceries", "certain", true], // over $150
    "TEST FITNESS CLUB INC": ["Tickets", "certain", true], // applied, to check
    "FAKE BISTRO PLATEAU": ["Eating Out", "unsure", false], // a suggestion
    "COSTCO WHOLESALE": ["Grocceries", "certain", true], // always ask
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
  const made = await ann.upload("/api/budget/imports", FIXTURE);
  assert.equal(made.body.suggestionsError, null);
  assert.equal(made.body.import.suggested, 1);
  assert.equal(sent.length, 1, "one call per import");
  const message = JSON.stringify(sent[0].messages);
  assert.equal(/2026-|Apos|Montr|Interac|Pc From|statement/.test(message), false, `nothing but keys and amounts: ${message}`);
  assert.ok(message.includes("FAKE THRIFT SHOP") && message.includes("212.00"));
  const data = await page(ann);
  assert.deepEqual(data.checkThese.map((tx) => [tx.merchantKey, tx.classifiedBy]), [["TEST FITNESS CLUB INC", "suggested"]]);
  for (const key of ["FAKE THRIFT SHOP", "COSTCO WHOLESALE", "STEAMGAMES.COM", "FAKE BISTRO PLATEAU"]) {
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
  await ann.upload("/api/budget/imports", csv([["2026-10-06", "pos purchase", ["Apos Fake Bistro Plateau", "Montr"], "-9.00"]]));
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
  await ann.upload("/api/budget/imports", FIXTURE);
  const before = JSON.stringify(sheet.tabs);

  const report = (await ann.get("/api/budget/bootstrap")).body;
  assert.equal(report.tab, "August September");
  assert.deepEqual(report.months, ["August 2026", "September 2026"]);
  assert.deepEqual(report.rules.map((r) => `${r.merchantKey} → ${r.category}`).sort(), [
    "COINAMATIC RUE TEST → Laundry", "SPOTIFY → Subscriptions", "TIM HORTONS → Eating Out", "UBER CANADA/UBERTRIP → Transportation"
  ]);
  assert.equal(report.matched.length, 7);
  assert.deepEqual(report.ambiguous.map((a) => `${a.merchantKey}: ${a.candidates.sort().join(" or ")}`).sort(), [
    "COSTCO WHOLESALE: Grocceries or House Things", "FAKE BISTRO PLATEAU: Drinks Out or Eating Out", "FAKE BISTRO PLATEAU: Drinks Out or Eating Out"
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
  assert.deepEqual(data.toClassify.find((g) => g.merchantKey === "COSTCO WHOLESALE").candidateIds.map((id) => data.categories.find((c) => c.id === id).name).sort(), ["Grocceries", "House Things"]);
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
  await ann.upload("/api/budget/imports", FIXTURE);
  // Older months stay in the app only.
  await ann.upload("/api/budget/imports", csv([["2026-07-20", "pos purchase", ["Apos Fake Summer Cafe", "Montr"], "-8.00"]]));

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
  assert.deepEqual((await ann.get("/api/budget/rules")).body.rules.map((r) => [r.merchantKey, r.source]), [["FAKE CORNER CAFE", "sheet"]]);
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
  await ann.upload("/api/budget/imports", csv([["2026-10-09", "pos purchase", ["Apos Fake Corner Cafe", "Montr"], "-2.25"]]));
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
  await amy.upload("/api/budget/imports", FIXTURE);
  await bob.upload("/api/budget/imports", FIXTURE);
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
  await bob.upload("/api/budget/imports", csv([["2026-10-07", "pos purchase", ["Apos Tim Hortons #77", "Montr"], "-3.00"]]));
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
    rules: (await amy.get("/api/budget/rules")).body.rules.map((r) => r.id)
  };
  for (const [kind, ids] of Object.entries(amyIds)) assert.ok(ids.length, `Amy has ${kind}`);
  const bobCategory = bobNow.categories[0].id;
  const bobTransaction = allRows(bobNow)[0].id;
  const snapshot = async (userId) => JSON.stringify((await database.query(
    `SELECT (SELECT json_agg(t ORDER BY id) FROM budget_transactions t WHERE user_id = $1) AS t,
            (SELECT json_agg(c ORDER BY id) FROM budget_categories c WHERE user_id = $1) AS c,
            (SELECT json_agg(r ORDER BY id) FROM merchant_rules r WHERE user_id = $1) AS r,
            (SELECT json_agg(i ORDER BY id) FROM budget_imports i WHERE user_id = $1) AS i,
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
