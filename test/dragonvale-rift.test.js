const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/dragonvale/routes");
const { classify, possibleTraits, riftBoard } = require("../core/dragonvale-rift");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");

const NOW = new Date("2026-12-18T17:00:00Z");
const ALL = { Available: "All" };

// A small world in the wiki's shapes: [name, elements, traits, hint].
const DRAGONS = [
  ["Dodo", ["Plant", "Air"], ALL],
  ["Malachite", ["Metal", "Earth"], ALL],
  ["Glow", ["Light"], ALL],
  ["Shade", ["Dark"], ALL],
  ["Lumen", ["Light", "Dark"], ALL],
  ["Seaweed", ["Water", "Plant"], ALL],
  ["Primo", ["Plant"], null], // a primary: no traits
  ["Viridian", ["Rift", "Plant"], { Default: "Plant" }, { required_dragons: ["Dodo", "Malachite"], required_dragon_traits: ["Fire", "Light"], required_elements: ["Rift"] }],
  ["Kampos", ["Water", "Rift"], { Default: "Water" }, { required_elements: ["Rift"], required_traits: ["Water"] }],
  ["Antumbra", ["Light", "Rift"], { Default: "Earth" }, { required_elements: ["Light", "Dark", "Rift"], rift_alignment: "Earth" }],
  ["Chroma", ["Light", "Rift"], { Default: "Fire" }, { required_dragons: ["Glow", "Shade"], required_elements: ["Rift"] }],
  ["Fire Rift", ["Fire", "Rift"], { Default: "Fire" }]
];

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const ids = new Map();
  for (const [name, elements, traits, hint] of DRAGONS) {
    const { rows } = await database.query(
      "INSERT INTO dv_dragons (name, elements, traits) VALUES ($1, $2, $3) RETURNING id::text AS id",
      [name, elements, traits ? JSON.stringify(traits) : null]
    );
    ids.set(name, rows[0].id);
    if (hint) {
      await database.query(
        `INSERT INTO dv_breeding_hints (dragon_id, required_dragons, required_elements, required_traits, required_dragon_traits, rift_alignment)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [rows[0].id, hint.required_dragons || [], hint.required_elements || [], hint.required_traits || [], hint.required_dragon_traits || [], hint.rift_alignment || null]
      );
    }
  }
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: user.id, time_zone: user.time_zone };
    req.today = () => today(user.time_zone, NOW);
    next();
  });
  app.use("/api/dragonvale", createRouter({ database, checklistSheets: { configured: false }, fetchImpl: async () => { throw new Error("no network in tests"); } }));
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
  const card = async (name) => {
    const board = (await call("GET", "/rift")).body;
    return [...board.cards, ...board.have].find((entry) => entry.name === name);
  };
  return { database, user, ids, call, card };
}

// The same world without a database, for the pure rules.
function world() {
  const dragons = new Map();
  const hints = new Map();
  DRAGONS.forEach(([name, elements, traits, hint], index) => {
    const id = String(index + 1);
    dragons.set(id, { id, name, elements, traits, in_wiki: true, wiki_order: index });
    if (hint) {
      hints.set(id, {
        required_dragons: [], required_elements: [], required_traits: [], required_dragon_traits: [], both_parents_elements: [],
        rift_alignment: null, required_cave: null, minimum_elements: null, any_pair: false, required_artifacts: [], required_decorations: [],
        is_evolution: false, prerequisites: null, ...hint
      });
    }
  });
  return { dragons, hints, byName: new Map([...dragons.values()].map((dragon) => [dragon.name, dragon])) };
}
const entry = (w, name, trait, count = 1) => ({ id: `${name}-${trait}`, dragon: w.byName.get(name), trait, count });

test("traits: what each dragon can have, from the wiki's Traits field", () => {
  const w = world();
  assert.equal(possibleTraits(w.byName.get("Dodo")).length, 10);
  assert.deepEqual(possibleTraits(w.byName.get("Kampos")), ["Water"]);
  assert.deepEqual(possibleTraits(w.byName.get("Primo")), []);
});

test("trait matching: a parent with the wrong trait never counts and is never suggested", () => {
  const w = world();
  const viridian = w.byName.get("Viridian");
  const wrong = classify(viridian, w, [entry(w, "Dodo", "Water"), entry(w, "Malachite", "Light")]);
  assert.equal(wrong.status, "missing1");
  assert.equal(wrong.requirement, "Dodo · Fire trait + Malachite · Light trait");
  assert.equal(wrong.have, "Malachite · Light");
  assert.equal(wrong.need, "Dodo · Fire trait");
  assert.deepEqual(wrong.candidates.map((c) => [c.name, c.note]), [["Dodo", "not owned yet"]]);
  assert.deepEqual(wrong.wrongTrait, ["Dodo · Water"], "yours has the wrong trait, so it doesn't count");
  assert.match(wrong.traitNote, /Whether parents pass their traits on: unknown/);

  // Swapped traits don't count either.
  assert.equal(classify(viridian, w, [entry(w, "Dodo", "Light"), entry(w, "Malachite", "Fire")]).status, "missing2");

  const ready = classify(viridian, w, [entry(w, "Dodo", "Water"), entry(w, "Dodo", "Fire"), entry(w, "Malachite", "Light")]);
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.use, ["Dodo · Fire", "Malachite · Light"]);

  // Kampos needs a Water-trait parent: a primary (no traits) is never suggested for it.
  const kampos = classify(w.byName.get("Kampos"), w, [entry(w, "Primo", null)]);
  assert.equal(kampos.status, "missing1");
  assert.equal(kampos.need, "any dragon · Water trait");
  for (const candidate of kampos.candidates) assert.ok(possibleTraits(w.byName.get(candidate.name)).includes("Water"), candidate.name);
  assert.equal(classify(w.byName.get("Kampos"), w, [entry(w, "Primo", null), entry(w, "Seaweed", "Water")]).status, "ready");
});

test("classification: ready, missing 1, missing 2, unknown; two copies need a count of 2", () => {
  const w = world();
  const antumbra = w.byName.get("Antumbra");
  assert.equal(classify(antumbra, w, []).status, "missing2");
  assert.equal(classify(antumbra, w, [entry(w, "Lumen", null, 1)]).status, "missing1", "one Lumen: a partner is still needed");
  const two = classify(antumbra, w, [entry(w, "Lumen", null, 2)]);
  assert.equal(two.status, "ready");
  assert.equal(two.alignment, "Earth");
  assert.equal(classify(antumbra, w, [entry(w, "Glow", "Air"), entry(w, "Shade", null)]).status, "ready", "elements, any traits");

  const unknown = classify(w.byName.get("Fire Rift"), w, []);
  assert.equal(unknown.status, "unknown");
  assert.deepEqual(unknown.missing, ["The wiki has no breeding hint for Fire Rift."]);
});

test("the board: favorites first, then ready, missing 1, the rest; owned at the bottom", () => {
  const w = world();
  const inventory = [entry(w, "Glow", null), entry(w, "Shade", null), entry(w, "Malachite", "Light")];
  const id = (name) => w.byName.get(name).id;
  const board = riftBoard(w, inventory, { owned: new Set([id("Kampos")]), favorites: new Set([id("Fire Rift")]) });
  assert.deepEqual(board.cards.map((card) => [card.name, card.status]), [
    ["Fire Rift", "unknown"], // favorite
    ["Antumbra", "ready"],
    ["Chroma", "ready"],
    ["Viridian", "missing1"]
  ]);
  assert.deepEqual(board.have.map((card) => card.name), ["Kampos"]);
  assert.deepEqual(board.counts, { ready: 2, missing1: 1, missing2: 0, unknown: 1, have: 1 });
  assert.deepEqual(board.alignments, ["Earth"]);
});

test("my rift dragons: counts per dragon and trait, trait checks, owned, and quick edits", async (t) => {
  const { call, ids, database, user } = await setup(t);
  assert.equal((await call("POST", "/rift/mine", { name: "dodo", trait: "Fire" })).status, 201);
  await call("POST", "/rift/mine", { name: "Dodo", trait: "Fire", count: 2 });
  const added = await call("POST", "/rift/mine", { dragonId: ids.get("Dodo"), trait: "Water" });
  assert.deepEqual(added.body.dragons.map((d) => [d.dragon.name, d.trait, d.count]), [["Dodo", "Fire", 3], ["Dodo", "Water", 1]]);
  const owned = await database.query("SELECT 1 FROM dv_owned WHERE user_id = $1 AND dragon_id = $2", [user.id, ids.get("Dodo")]);
  assert.equal(owned.rows.length, 1, "adding to the Rift marks it owned");

  const bad = await call("POST", "/rift/mine", { name: "Kampos", trait: "Fire" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Kampos can't have the Fire trait/);
  assert.equal((await call("POST", "/rift/mine", { name: "Primo", trait: "Fire" })).status, 400);
  assert.equal((await call("POST", "/rift/mine", { name: "Primo" })).status, 201);
  assert.equal((await call("POST", "/rift/mine", { name: "Dodo", trait: "Fire", count: 0 })).status, 400);

  // Fixing a trait typed wrong merges with the row that has it.
  const water = added.body.dragons.find((d) => d.trait === "Water");
  const merged = await call("PATCH", `/rift/mine/${water.id}`, { trait: "Fire" });
  assert.deepEqual(merged.body.dragons.filter((d) => d.dragon.name === "Dodo").map((d) => [d.trait, d.count]), [["Fire", 4]]);
  const fire = merged.body.dragons.find((d) => d.dragon.name === "Dodo");
  assert.equal((await call("PATCH", `/rift/mine/${fire.id}`, { count: 2 })).body.dragons.find((d) => d.id === fire.id).count, 2);
  assert.equal((await call("DELETE", `/rift/mine/${fire.id}`)).status, 200);
  assert.equal((await database.query("SELECT 1 FROM dv_owned WHERE dragon_id = $1", [ids.get("Dodo")])).rows.length, 1, "removing never un-owns");

  // A name that matches nothing and can't be looked up: unable to save.
  const missing = await call("POST", "/rift/mine", { name: "Nobodyling", trait: null });
  assert.equal(missing.status, 424);
  assert.match(missing.body.error, /^Unable to save/);
});

test("Got it asks for the trait, adds to your Rift and owned; Undo puts both back", async (t) => {
  const { call, ids, card, database, user } = await setup(t);
  assert.equal((await call("POST", "/rift/got", { dragonId: ids.get("Viridian"), trait: "Fire" })).status, 400, "Viridian can only be Plant");
  // One possible trait: no need to ask.
  const got = await call("POST", "/rift/got", { dragonId: ids.get("Viridian") });
  assert.equal(got.status, 201);
  assert.equal(got.body.trait, "Plant");
  assert.equal((await card("Viridian")).owned, true);
  assert.equal((await call("GET", "/rift")).body.have.length, 1);

  assert.equal((await call("POST", `/rift/got/${got.body.gotId}/undo`)).status, 200);
  assert.equal((await card("Viridian")).owned, false);
  assert.deepEqual((await call("GET", "/rift/mine")).body.dragons, []);
  assert.equal((await call("POST", `/rift/got/${got.body.gotId}/undo`)).status, 404, "only once");

  // Already owned before: Undo keeps it owned.
  await database.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2)", [user.id, ids.get("Kampos")]);
  const again = await call("POST", "/rift/got", { dragonId: ids.get("Kampos") });
  await call("POST", `/rift/got/${again.body.gotId}/undo`);
  assert.equal((await database.query("SELECT 1 FROM dv_owned WHERE dragon_id = $1", [ids.get("Kampos")])).rows.length, 1);
});

test("the board and detail page use your rift dragons; favorites pin to the top", async (t) => {
  const { call, ids } = await setup(t);
  assert.equal((await call("GET", "/rift")).body.counts.ready, 0);
  await call("POST", "/rift/mine", { name: "Glow" });
  await call("POST", "/rift/mine", { name: "Shade", trait: "Dark" });
  const board = (await call("GET", "/rift")).body;
  assert.deepEqual(board.cards.slice(0, 2).map((c) => [c.name, c.status]), [["Antumbra", "ready"], ["Chroma", "ready"]]);
  assert.equal(board.inventory, 2);

  await call("PUT", `/favorites/${ids.get("Viridian")}`, { favorite: true });
  const pinned = (await call("GET", "/rift")).body.cards;
  assert.deepEqual([pinned[0].name, pinned[0].favorite], ["Viridian", true]);

  const detail = (await call("GET", `/dragons/${ids.get("Chroma")}`)).body;
  assert.equal(detail.dragon.favorite, false);
  assert.equal(detail.rift.card.status, "ready");
  assert.deepEqual(detail.rift.card.use, ["Glow · no trait", "Shade · Dark"]);
  const glow = (await call("GET", `/dragons/${ids.get("Glow")}`)).body;
  assert.deepEqual(glow.rift.inRift.map((e) => [e.trait, e.count]), [[null, 1]]);
  assert.equal(glow.rift.card, null);
});
