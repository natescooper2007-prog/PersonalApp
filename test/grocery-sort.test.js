const test = require("node:test");
const assert = require("node:assert/strict");
const { CATEGORIES, categorize, isPizza, nameKey, parseLine, sortItems } = require("../core/grocery-sort");

const categoryOf = (name, memory) => categorize({ name }, memory).category;

test("categories follow the order in SPEC.md", () => {
  assert.deepEqual(CATEGORIES.map((category) => category.id),
    ["rotisserie_chicken", "produce", "bakery", "pasta", "meat", "canned", "snacks", "dry", "frozen", "dairy", "frozen_pizza"]);
});

test("only names ending in pizza count as frozen pizza", () => {
  for (const name of ["pizza", "Pepperoni Pizza", "frozen pizzas", "Margherita pizza (2)"]) {
    assert.equal(isPizza(name), true, name);
    assert.deepEqual(categorize({ name }), { category: "frozen_pizza", locked: true, known: true });
  }
  for (const name of ["pizza sauce", "pizza dough", "pizza cheese"]) {
    assert.equal(isPizza(name), false, name);
    assert.notEqual(categoryOf(name), "frozen_pizza", name);
  }
  // Even a correction cannot pull a pizza out of Frozen pizza.
  const memory = new Map([[nameKey("pizza"), { category: "dry", source: "user" }]]);
  assert.equal(categoryOf("pizza", memory), "frozen_pizza");
});

test("the keyword map puts phrases before single words", () => {
  const expected = {
    onions: "produce", "red bell pepper": "produce", bread: "bakery", tortillas: "bakery", cereal: "bakery",
    spaghetti: "pasta", "ground beef": "meat", salmon: "meat", "diced tomatoes": "canned", "black beans": "canned",
    "chicken broth": "canned", chips: "snacks", "orange juice": "snacks", "peanut butter": "dry", "black pepper": "dry",
    "olive oil": "dry", rice: "dry", "frozen peas": "frozen", "ice cream": "frozen", "sour cream": "dairy",
    butter: "dairy", "greek yogurt": "dairy", "cheddar cheese": "dairy", milk: "dairy", eggs: "dairy",
    "coconut milk": "canned", "lime juice": "dry", "lemon juice": "dry", "jalapeño cheese": "dairy",
    "cooked chicken": "rotisserie_chicken", "Rotisserie Chicken": "rotisserie_chicken", "shredded cooked chicken": "rotisserie_chicken",
    "chicken breast": "meat", "chicken": "meat", "frozen cooked chicken": "frozen"
  };
  for (const [name, category] of Object.entries(expected)) assert.equal(categoryOf(name), category, name);
});

test("a correction beats the keyword map; Claude's guess only fills gaps", () => {
  const memory = new Map([
    [nameKey("tofu"), { category: "dairy", source: "user" }],
    [nameKey("rice"), { category: "pasta", source: "claude" }],
    [nameKey("dragonfruit"), { category: "produce", source: "claude" }]
  ]);
  assert.equal(categoryOf("Tofu", memory), "dairy");
  assert.equal(categoryOf("rice", memory), "dry");
  assert.equal(categoryOf("dragonfruits", memory), "produce");
  const unknown = categorize({ name: "dragonfruit", category: "Produce" });
  assert.deepEqual(unknown, { category: "produce", locked: false, known: false });
  assert.equal(categorize({ name: "zzz", category: "Other" }).category, "dry");
});

test("name keys ignore case, spacing and a plural last word", () => {
  assert.equal(nameKey("  Red   Onions "), "red onion");
  assert.equal(nameKey("red onion"), "red onion");
  assert.equal(nameKey("Berries"), "berry");
  assert.equal(nameKey("Tomatoes"), "tomato");
});

test("sorting: category order, the dairy order, then A to Z", () => {
  const items = ["milk", "pizza", "cheddar cheese", "bananas", "apples", "yogurt", "cream", "butter", "sour cream", "frozen peas", "bread"]
    .map((name, index) => ({ id: String(index + 1), name, hubCategory: categoryOf(name) }));
  assert.deepEqual(sortItems(items).map((item) => item.name),
    ["apples", "bananas", "bread", "frozen peas", "sour cream", "butter", "cream", "yogurt", "cheddar cheese", "milk", "pizza"]);
});

test("lines split into quantity, unit and name", () => {
  assert.deepEqual(parseLine("2 onions"), { name: "onions", quantity: "2", unit: null });
  assert.deepEqual(parseLine("1 1/2 cups milk"), { name: "milk", quantity: "1 1/2", unit: "cups" });
  assert.deepEqual(parseLine("500 g ground beef"), { name: "ground beef", quantity: "500", unit: "g" });
  assert.deepEqual(parseLine("2 tbsp. of olive oil"), { name: "olive oil", quantity: "2", unit: "tbsp" });
  assert.deepEqual(parseLine("- 3 cans black beans"), { name: "black beans", quantity: "3", unit: "cans" });
  assert.deepEqual(parseLine("½ lemon"), { name: "lemon", quantity: "½", unit: null });
  assert.deepEqual(parseLine("milk"), { name: "milk", quantity: null, unit: null });
  assert.deepEqual(parseLine("2 x eggs"), { name: "eggs", quantity: "2", unit: null });
  assert.equal(parseLine("   "), null);
  assert.equal(parseLine("3"), null);
});

test("Rotisserie chicken is its own section, first, before Produce", () => {
  const items = ["onions", "cooked chicken", "milk", "chicken thighs"].map((name, id) => ({ id, name, hubCategory: categorize({ name }).category }));
  assert.deepEqual(sortItems(items).map((item) => item.name), ["cooked chicken", "onions", "chicken thighs", "milk"]);
  assert.equal(CATEGORIES[0].label, "Rotisserie chicken");
  assert.equal(CATEGORIES[1].id, "produce");
});
