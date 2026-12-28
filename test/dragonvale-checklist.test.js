const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/dragonvale/routes");
const { assertColumnA, createMatcher, parseTab } = require("../core/dragonvale-checklist");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeChecklistSheets } = require("./helpers/fake-sheets");

const NOW = new Date("2026-12-18T17:00:00Z");
const box = (name, a = false, b = false) => [a, b, false, false, name];

// Laid out like the real sheet: section title, "Checklists … Dragons", the
// 1|2|3|4|Name header, dragon rows; item rows without checkboxes; a Goal Amount table.
function checklistTabs() {
  return [
    {
      title: "Winter Fest",
      rows: [
        ["Winter Fest"],
        [],
        ["LIMITED"],
        ["Checklists", "", "", "", "Dragons"],
        [1, 2, 3, 4, "Name", "Notes"],
        box("Frostbite"), // 6
        box("kraka  &  krummi", false, true), // 7: case and spacing; B stays ticked
        box(""), // 8: placeholder
        box("Toy Chest"), // 9: an item on the ignore list
        box("Mysteryling"), // 10: no such dragon
        ["", "", "", "", "Spooky Habitat"], // 11: item, no checkbox
        ["BRANCHING"],
        ["Checklists", "", "", "", "Dragons"],
        [1, 2, 3, 4, "Name"],
        box("Lava", true), // 15: ticked by hand, not owned
        box("Dracomancy"), // 16: an alias two dragons share
        ["Goal Amount", "", "", "", "Name"],
        box("Frostbite") // 18: in an item table, not a dragon block
      ],
      checkboxes: [6, 7, 8, 9, 10, 15, 16, 18]
    },
    {
      title: "Permanent Dragons",
      rows: [
        [1, 2, 3, 4, "Name"],
        box("Frostbite"), // 2: Frostbite again
        box("Icarade"), // 3: the sheet's own reviewed spelling
        box("Snow Thing"), // 4: a wiki alias only Snowy has
        box("Plant") // 5: checkbox with custom values (not plain)
      ],
      checkboxes: [2, 3, 4]
    },
    { title: "Rift Grid", rows: [], checkboxes: [] }
  ];
}

const DRAGONS = [
  ["Frostbite"], ["Kraka & Krummi"], ["Lava"], ["Plant"], ["Icecarade"],
  ["Dracomancy 1", "Dracomancy"], ["Dracomancy 2", "Dracomancy"], ["Snowy", "Snow Thing"]
];

async function setup(t, { owned = ["Frostbite", "Kraka & Krummi", "Icecarade"], sheets = fakeChecklistSheets(checklistTabs()) } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const ids = new Map();
  for (const [name, alias] of DRAGONS) {
    const { rows } = await database.query("INSERT INTO dv_dragons (name, alias) VALUES ($1, $2) RETURNING id::text AS id", [name, alias || null]);
    ids.set(name, rows[0].id);
  }
  for (const name of owned) await database.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2)", [user.id, ids.get(name)]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-checklist-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixesPath = path.join(dir, "fixes.json");
  fs.writeFileSync(fixesPath, JSON.stringify({ names: { "First Snowy": "Snowy" }, sheet: { Icarade: "Icecarade" }, sheetIgnore: ["Toy Chest"] }));

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: user.id, time_zone: user.time_zone };
    req.today = () => today(user.time_zone, NOW);
    next();
  });
  app.use("/api/dragonvale", createRouter({ database, checklistSheets: sheets, checklistOptions: { fixesPath, delayMs: 30 } }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/dragonvale`;
  async function call(method, url, body) {
    const response = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  return { database, user, ids, sheets, call };
}

const columnA = (sheets, title) => sheets.tab(title).rows.map((row) => row[0]);
// Every cell except column A, to prove nothing else changes.
const otherCells = (sheets) => JSON.stringify(["Winter Fest", "Permanent Dragons"].map((title) => sheets.tab(title).rows.map((row) => row.slice(1))));

async function waitFor(check, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

test("reads dragon blocks only: header rows, Checklists rows, item tables, placeholders", () => {
  const [winter, permanent, rift] = checklistTabs();
  const flags = (tab) => tab.rows.map((_, i) => tab.checkboxes.includes(i + 1));
  const parsed = parseTab(winter.rows, flags(winter));
  assert.equal(parsed.blocks, 2);
  assert.deepEqual(parsed.rows.map((row) => [row.row, row.name, row.value]), [
    [6, "Frostbite", false], [7, "kraka & krummi", false], [9, "Toy Chest", false], [10, "Mysteryling", false],
    [15, "Lava", true], [16, "Dracomancy", false]
  ]);
  assert.deepEqual(parseTab(permanent.rows, flags(permanent)).rows.map((row) => row.name), ["Frostbite", "Icarade", "Snow Thing"]);
  assert.deepEqual(parseTab(rift.rows, []), { blocks: 0, rows: [] });

  const match = createMatcher(DRAGONS.map(([name, alias], i) => ({ id: String(i + 1), name, alias })),
    { names: new Map(), sheet: new Map([["Icarade", "Icecarade"]]), ignore: new Set(["toy chest"]) });
  assert.equal(match("kraka & krummi").dragon.name, "Kraka & Krummi");
  assert.equal(match("Icarade").dragon.name, "Icecarade");
  assert.equal(match("Snow Thing").dragon.name, "Snowy");
  assert.deepEqual(match("Dracomancy"), {}, "an alias two dragons share matches neither");
  assert.deepEqual(match("Toy Chest"), { ignored: true });
});

test("the first sync is a dry run; applying it writes only changed column A cells, in one call", async (t) => {
  const { sheets, call } = await setup(t);
  const before = otherCells(sheets);

  const preview = await call("POST", "/checklist/preview");
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.dryRun, true);
  assert.equal(preview.body.check, 4); // Frostbite x2, Kraka & Krummi, Icarade
  assert.equal(preview.body.uncheck, 1); // Lava
  assert.deepEqual(preview.body.checkDragons, ["Frostbite", "Icecarade", "Kraka & Krummi"]);
  assert.deepEqual(preview.body.uncheckDragons, ["Lava"]);
  assert.deepEqual(preview.body.unmatched, [
    { name: "Dracomancy", count: 1, places: ["Winter Fest row 16"] },
    { name: "Mysteryling", count: 1, places: ["Winter Fest row 10"] }
  ]);
  assert.equal(preview.body.ignored, 1);
  assert.deepEqual(preview.body.skippedTabs, ["Rift Grid"]);
  assert.equal(sheets.writes.length, 0, "a preview writes nothing");
  assert.equal(sheets.reads.some((range) => range.includes("Rift Grid")), false, "Rift Grid is never read");

  // Nothing is written until the preview is confirmed.
  const refused = await call("POST", "/checklist/sync");
  assert.equal(refused.status, 409);
  assert.equal(sheets.writes.length, 0);

  const applied = await call("POST", "/checklist/sync", { confirm: true });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(sheets.writes.length, 1, "one batchUpdate per sync");
  assert.deepEqual(sheets.writes[0].options, { raw: true });
  assert.deepEqual(sheets.writes[0].cells, [
    { range: "'Winter Fest'!A6", value: true },
    { range: "'Winter Fest'!A7", value: true },
    { range: "'Winter Fest'!A15", value: false },
    { range: "'Permanent Dragons'!A2", value: true },
    { range: "'Permanent Dragons'!A3", value: true }
  ]);
  assert.equal(otherCells(sheets), before, "columns B onward are untouched");
  assert.deepEqual(columnA(sheets, "Winter Fest").slice(8, 10), [false, false], "ignored and unmatched rows stay as they were");
  assert.equal(columnA(sheets, "Winter Fest")[17], false, "the Goal Amount table is not a dragon block");
  assert.equal(columnA(sheets, "Permanent Dragons")[4], false, "a checkbox with custom values is left alone");

  // Nothing changed since: the next sync reads but writes nothing.
  const again = await call("POST", "/checklist/sync");
  assert.equal(again.status, 200);
  assert.equal(again.body.check + again.body.uncheck, 0);
  assert.equal(sheets.writes.length, 1);

  const status = await call("GET", "/checklist");
  assert.ok(status.body.confirmedAt && status.body.lastSyncAt);
  assert.equal(status.body.lastResult.check, 0);
  assert.equal(status.body.lastResult.unmatched.length, 2);
});

test("changing owned dragons syncs every row a dragon appears on, debounced into one write", async (t) => {
  const { sheets, call, ids } = await setup(t);
  // Before the first sync is confirmed, changes don't touch the sheet.
  await call("PUT", `/owned/${ids.get("Plant")}`, { owned: true });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sheets.writes.length, 0);
  assert.equal(sheets.reads.length, 0, "nothing is even read before you confirm");

  await call("POST", "/checklist/sync", { confirm: true });
  assert.equal(sheets.writes.length, 1);

  // Two quick changes -> one sync: Frostbite off (both tabs), Lava on.
  await call("PUT", `/owned/${ids.get("Frostbite")}`, { owned: false });
  await call("PUT", `/owned/${ids.get("Lava")}`, { owned: true });
  await waitFor(() => sheets.writes.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sheets.writes.length, 2, "debounced into one write");
  assert.deepEqual(sheets.writes[1].cells, [
    { range: "'Winter Fest'!A6", value: false },
    { range: "'Winter Fest'!A15", value: true },
    { range: "'Permanent Dragons'!A2", value: false }
  ]);
});

test("Import from sheet previews ticked dragons you don't own, adds them, and never un-owns", async (t) => {
  const { sheets, call, database, user, ids } = await setup(t);
  const preview = await call("POST", "/checklist/import/preview");
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.dragons, [{ id: ids.get("Lava"), name: "Lava" }]);
  assert.equal(sheets.writes.length, 0);

  // An ID that isn't ticked in the sheet is not added.
  const done = await call("POST", "/checklist/import", { dragonIds: [ids.get("Lava"), ids.get("Snowy")] });
  assert.deepEqual(done.body, { added: ["Lava"] });
  const owned = (await database.query(
    "SELECT d.name FROM dv_owned o JOIN dv_dragons d ON d.id = o.dragon_id WHERE o.user_id = $1 ORDER BY d.name", [user.id]
  )).rows.map((row) => row.name);
  assert.deepEqual(owned, ["Frostbite", "Icecarade", "Kraka & Krummi", "Lava"]);
  assert.equal(sheets.writes.length, 0, "importing never writes (the sync is not confirmed yet)");

  // Now the first sync has nothing to uncheck.
  const sync = await call("POST", "/checklist/preview");
  assert.equal(sync.body.uncheck, 0);
  assert.ok((await call("GET", "/checklist")).body.importedAt);
  await new Promise((resolve) => setTimeout(resolve, 80)); // the automatic sync (skipped: not confirmed)
  assert.equal(sheets.writes.length, 0);
});

test("a sheet shared as Viewer gives a clear error and changes nothing", async (t) => {
  const { sheets, call } = await setup(t);
  sheets.failWrites = true;
  const result = await call("POST", "/checklist/sync", { confirm: true });
  assert.equal(result.status, 403);
  assert.match(result.body.error, /Share it with hub@example\.iam\.gserviceaccount\.com as Editor/);
  const status = await call("GET", "/checklist");
  assert.equal(status.body.confirmedAt, null, "a failed first sync isn't confirmed");
  assert.match(status.body.lastError, /as Editor/);

  sheets.failWrites = false;
  assert.equal((await call("POST", "/checklist/sync", { confirm: true })).status, 200);
  assert.equal((await call("GET", "/checklist")).body.lastError, null);
});

test("writes outside column A are refused, and an unset sheet says what's missing", async (t) => {
  assert.throws(() => assertColumnA([{ range: "'Winter Fest'!B6", value: true }]), /outside column A/);
  assert.throws(() => assertColumnA([{ range: "'Winter Fest'!A6:A7", value: true }]), /outside column A/);
  assert.throws(() => assertColumnA([{ range: "'Winter Fest'!A6", value: "TRUE" }]), /outside column A/);
  assert.doesNotThrow(() => assertColumnA([{ range: "'Gardenia''s Garden'!A12", value: false }]));

  const { call } = await setup(t, { sheets: { configured: false } });
  const result = await call("POST", "/checklist/preview");
  assert.equal(result.status, 409);
  assert.match(result.body.error, /Settings → Connections/);
  assert.equal((await call("GET", "/checklist")).body.configured, false);
});
