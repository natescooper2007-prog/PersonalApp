// Breeding odds (core/dragonvale-odds.js): outcomes follow the wiki's Breeding
// Sandbox rules, the chance is the wiki's own odds, ranking prefers the tighter pool.
const test = require("node:test");
const assert = require("node:assert/strict");
const { outcomes, oddsOf, rankPairs, scorePair, canBreed, CAVES } = require("../core/dragonvale-odds");
const { suggestPairs, oddsContext } = require("../core/dragonvale-breeding");
const { classify } = require("../core/dragonvale-rift");

const HINT = {
  required_dragons: [], required_elements: [], both_parents_elements: [], minimum_elements: null, any_pair: false,
  required_traits: [], required_dragon_traits: [], rift_alignment: null, required_cave: null, required_clone_cave: null,
  required_weather: null, required_time: null, required_artifacts: [], required_decorations: [], is_evolution: false
};

// A small world: id = name.
function makeWorld() {
  const dragons = new Map();
  const hints = new Map();
  const odds = new Map();
  const add = (name, elements, { rarity = "Rare", hint = null, breed = null, clone = null, buy = null, limited = false, traits = { Available: "All" }, tags = [] } = {}) => {
    dragons.set(name, { id: name, name, elements, rarity, tags, breeding_elements: [], is_limited: limited, buy_currency: buy, traits, in_wiki: true, wiki_order: dragons.size, breeding_seconds: 3600 });
    if (hint) hints.set(name, { ...HINT, ...hint });
    if (breed || clone) odds.set(name, { breed: breed || [], cloneSingle: clone?.single || {}, cloneDouble: clone?.double || {} });
  };
  for (const element of ["Plant", "Fire", "Earth", "Cold", "Air", "Metal", "Light"]) add(element, [element], { rarity: "Primary", buy: "DragonCash" });
  add("Lava", ["Earth", "Fire"], { rarity: "Hybrid", hint: { required_elements: ["Earth", "Fire"] } });
  add("Poison", ["Plant", "Fire"], { rarity: "Hybrid", hint: { required_elements: ["Plant", "Fire"] } });
  add("Magma", ["Earth", "Fire", "Plant"], { hint: { required_elements: ["Earth", "Fire", "Plant"] }, breed: [0.05] });
  add("Ember", ["Earth", "Fire"], { hint: { required_elements: ["Earth", "Fire"] }, breed: [0.04, 0.02], clone: { single: { Normal: 0.01 }, double: { Normal: 0.25 } } });
  add("Sunset", ["Earth", "Fire"], { limited: true, hint: { required_elements: ["Earth", "Fire"] }, breed: [0.03] });
  add("Dodo", ["Earth", "Air"], { hint: { required_dragons: ["Earth", "Air"] }, breed: [0.05] });
  add("Malachite", ["Metal", "Plant"], { hint: { required_dragons: ["Metal", "Plant"] }, breed: [0.05] });
  add("Viridian", ["Plant", "Air", "Rift"], {
    hint: { required_dragons: ["Dodo", "Malachite"], required_dragon_traits: ["Fire", "Light"], required_elements: ["Rift"] },
    breed: [0.01], traits: { Default: "Light" }
  });
  add("Kampos", ["Water", "Rift"], { hint: { required_traits: ["Water"], required_elements: ["Rift"] }, breed: [0.03, 0.01] });
  const byName = new Map([...dragons.values()].map((dragon) => [dragon.name, dragon]));
  return { dragons, byName, hints, odds };
}

const player = (owned = [], extra = {}) => ({ owned: new Set(owned), favorites: new Set(), today: "2026-12-26", limited: new Map(), event: null, ...extra });
const ctx = (world, p = player()) => oddsContext(world, p);
const p = (world, name, { trait = null, owned = true } = {}) => ({ dragon: world.dragons.get(name), trait, owned, ready: owned, cost: owned ? 0 : 3 });
const names = (list) => list.map((item) => item.name);

test("two primaries of the same element hatch only that primary; opposite primaries can't breed", () => {
  const world = makeWorld();
  const fire = outcomes([p(world, "Fire"), p(world, "Fire")], { ...ctx(world), cave: CAVES.Normal });
  assert.deepEqual(names(fire), ["Fire"]);
  assert.equal(fire[0].odds, null, "the wiki gives primaries no odds");
  assert.equal(canBreed(world.dragons.get("Plant"), world.dragons.get("Metal")), false);
  assert.deepEqual(outcomes([p(world, "Plant"), p(world, "Metal")], { ...ctx(world), cave: CAVES.Normal }), []);
});

test("outcomes: the pool decides, named parents and availability are checked, rarest chance first", () => {
  const world = makeWorld();
  const list = outcomes([p(world, "Earth"), p(world, "Fire")], { ...ctx(world), cave: CAVES.Normal });
  // Ember and Lava fit the pool; Magma needs Plant; Sunset is limited and not on sale; Dodo needs Earth + Air.
  assert.deepEqual(names(list), ["Ember", "Earth", "Fire", "Lava"]);
  assert.equal(list[0].odds, 0.04);
  // On sale: Sunset can hatch too.
  const onSale = player([], { limited: new Map([["Sunset", null]]) });
  assert.deepEqual(names(outcomes([p(world, "Earth"), p(world, "Fire")], { ...ctx(world, onSale), cave: CAVES.Normal })), ["Ember", "Sunset", "Earth", "Fire", "Lava"]);
});

test("the chance is the wiki's odds: by how many you own, and cloning odds when a parent is the target", () => {
  const world = makeWorld();
  const kampos = world.dragons.get("Kampos");
  assert.equal(oddsOf(kampos, [p(world, "Fire"), p(world, "Earth")], CAVES.Rift, world, 0), 0.03);
  assert.equal(oddsOf(kampos, [p(world, "Fire"), p(world, "Earth")], CAVES.Rift, world, 1), 0.01);
  assert.equal(oddsOf(kampos, [p(world, "Fire"), p(world, "Earth")], CAVES.Rift, world, 5), 0.01, "2+ owned repeats the last value");
  const ember = world.dragons.get("Ember");
  assert.equal(oddsOf(ember, [p(world, "Ember"), p(world, "Earth")], CAVES.Normal, world), 0.01, "one copy of the target: single clone odds");
  assert.equal(oddsOf(ember, [p(world, "Ember"), p(world, "Ember")], CAVES.Normal, world), 0.25, "two copies: double clone odds");
  assert.equal(oddsOf(world.dragons.get("Lava"), [p(world, "Earth"), p(world, "Fire")], CAVES.Normal, world), null, "hybrids: no odds");
});

test("ranking: same chance for every pair, so the tighter pool wins; then owned before buy", () => {
  const world = makeWorld();
  const ember = world.dragons.get("Ember");
  const ranked = rankPairs(ember, [
    [p(world, "Poison"), p(world, "Earth")], // adds Plant (and Magma competes)
    [p(world, "Fire"), p(world, "Earth")],
    [p(world, "Fire", { owned: false }), p(world, "Lava")]
  ], ctx(world));
  assert.deepEqual(ranked.map((pair) => pair.parents.map((parent) => parent.name).join("+")), ["Fire+Earth", "Fire+Lava", "Poison+Earth"]);
  assert.deepEqual(ranked.map((pair) => pair.chance), [0.04, 0.04, 0.04]);
  assert.deepEqual(ranked.map((pair) => pair.extra), [0, 0, 1]);
  assert.ok(ranked[2].competing > ranked[0].competing, "Magma competes in the wider pool");
  // A pair that can't hatch it isn't scored.
  assert.equal(scorePair(ember, [p(world, "Plant"), p(world, "Fire")], ctx(world)), null);
});

test("Viridian: exactly Dodo · Fire + Malachite · Light, at the wiki's 1%", () => {
  const world = makeWorld();
  const viridian = world.dragons.get("Viridian");
  const [pair] = suggestPairs(viridian, world, player());
  assert.deepEqual(pair.odds.parents.map((parent) => [parent.name, parent.trait]), [["Dodo", "Fire"], ["Malachite", "Light"]]);
  assert.equal(pair.odds.chance, 0.01);
  assert.equal(pair.odds.cave, "Rift");

  // In the Rift: the card ranks your pairs and says when a better one needs something you don't have.
  const inventory = [
    { id: "1", dragon: world.dragons.get("Dodo"), trait: "Fire", count: 1 },
    { id: "2", dragon: world.dragons.get("Malachite"), trait: "Light", count: 1 }
  ];
  const card = classify(viridian, world, inventory, player(["Dodo", "Malachite"]));
  assert.equal(card.status, "ready");
  assert.deepEqual(card.use, ["Dodo · Fire", "Malachite · Light"]);
  assert.equal(card.odds.chance, 0.01);
  assert.equal(card.odds.pairs[0].label, "Dodo · Fire + Malachite · Light");
  assert.equal(card.odds.bestPossible, null, "nothing beats the only pair");

  // Wrong trait: not ready; the best possible pair says what you'd need.
  const wrong = classify(viridian, world, [{ ...inventory[0], trait: "Water" }, inventory[1]], player(["Dodo", "Malachite"]));
  assert.notEqual(wrong.status, "ready");
  assert.deepEqual(wrong.odds.bestPossible.need, ["Dodo · Fire"]);
});

test("odds only appear with a full player (availability known); the plain rules still work without", () => {
  const world = makeWorld();
  const card = classify(world.dragons.get("Viridian"), world, [], { owned: new Set(), favorites: new Set() });
  assert.equal(card.odds, undefined);
  assert.equal(card.status, "missing2");
});
