const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/cooking/routes");
const { RecipeSiteError, createRecipeSiteClient } = require("../core/recipe-site");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { today } = require("../core/time");
const { clearCheckedBeforeToday } = require("../core/grocery-clear");

// 12:00 noon in Toronto on Dec 18, 2026; the day began at 05:00Z.
const NOW = new Date("2026-12-18T17:00:00.000Z");

// In-memory stand-in for the recipe website's grocery API (same item fields).
function fakeSite({ items = [], recipes = [] } = {}) {
  let nextId = 100;
  const list = items.map((item, index) => ({
    id: index + 1, quantity: null, unit: null, amount: null, category: "Other",
    checked: false, inPantry: false, sources: [{ type: "manual" }], position: index, ...item
  }));
  const calls = [];
  const find = (id) => {
    const item = list.find((entry) => String(entry.id) === String(id));
    if (!item) throw new RecipeSiteError("rejected", { status: 404, message: "Grocery list item not found." });
    return item;
  };
  return {
    calls,
    list,
    configured: true,
    recipeUrl: (id) => `https://kitchen.example/recipe.html?id=${encodeURIComponent(id)}`,
    async listGrocery() { calls.push(["list"]); return list.map((item) => ({ ...item })); },
    async addGroceryItem(body) {
      calls.push(["add", body]);
      const same = list.find((item) => !item.checked && item.name.toLowerCase().replace(/s$/, "") === body.name.toLowerCase().replace(/s$/, ""));
      if (same) return { item: same, merged: true };
      const item = { id: nextId++, name: body.name, quantity: body.quantity, unit: body.unit, amount: [body.quantity, body.unit].filter(Boolean).join(" ") || null, category: "Other", checked: false, inPantry: false, sources: [{ type: "manual" }], position: list.length };
      list.push(item);
      return { item, merged: false };
    },
    async updateGroceryItem(id, changes) { calls.push(["update", String(id), changes]); Object.assign(find(id), changes, { updatedAt: NOW.toISOString() }); return { item: find(id) }; },
    async deleteGroceryItem(id) { calls.push(["delete", String(id)]); list.splice(list.indexOf(find(id)), 1); return null; },
    async listRecipes() { return recipes; },
    async findRecipe(id) { return recipes.find((recipe) => recipe.id === id) || null; }
  };
}

async function setup(t, { site = fakeSite(), categorizeNames = null } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: user.id, time_zone: user.time_zone };
    req.today = () => today(user.time_zone, NOW);
    next();
  });
  app.use("/api/cooking", createRouter({ database, recipeSite: site, categorizeNames, logger: { warn() {} } }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : "Something went wrong." }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/cooking`;
  async function call(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }
  return { database, user, site, call };
}

const names = (data) => data.categories.map((category) => [category.id, category.items.map((item) => item.name)]);

test("the list comes back sorted by category, with pizza last", async (t) => {
  const site = fakeSite({ items: [
    { name: "milk" }, { name: "pepperoni pizza" }, { name: "onions", quantity: 2, amount: "2" },
    { name: "pizza sauce" }, { name: "bread" }, { name: "sour cream" }, { name: "frozen peas" }
  ] });
  const { call } = await setup(t, { site });
  const { status, body } = await call("GET", "/grocery");
  assert.equal(status, 200);
  assert.deepEqual(names(body), [
    ["produce", ["onions"]], ["bakery", ["bread"]], ["dry", ["pizza sauce"]], ["frozen", ["frozen peas"]],
    ["dairy", ["sour cream", "milk"]], ["frozen_pizza", ["pepperoni pizza"]]
  ]);
  const pizza = body.categories.at(-1).items[0];
  assert.equal(pizza.locked, true);
  assert.equal(body.categories[0].items[0].amount, "2");
  assert.equal(body.total, 7);
});

test("pasted lines are split and added; the site merges duplicates", async (t) => {
  const site = fakeSite({ items: [{ name: "onion" }] });
  const { call } = await setup(t, { site });
  const { status, body } = await call("POST", "/grocery/items", { text: "2 onions\n500 g ground beef\n\n  milk  " });
  assert.equal(status, 201);
  assert.equal(body.added, 2);
  assert.equal(body.merged, 1);
  assert.deepEqual(site.calls.filter((entry) => entry[0] === "add").map((entry) => entry[1]), [
    { name: "onions", quantity: "2", unit: null },
    { name: "ground beef", quantity: "500", unit: "g" },
    { name: "milk", quantity: null, unit: null }
  ]);
  assert.equal((await call("POST", "/grocery/items", { text: " \n " })).status, 400);
  assert.equal((await call("POST", "/grocery/items", { text: Array(51).fill("x").join("\n") })).status, 400);
});

test("moving an item is remembered, beats the keyword map, and pizza can't move", async (t) => {
  const site = fakeSite({ items: [{ name: "Tofu" }, { name: "pizza" }] });
  const { call, database } = await setup(t, { site });
  const moved = await call("PUT", "/grocery/category", { name: "Tofu", category: "dairy" });
  assert.equal(moved.status, 200);
  assert.deepEqual(names(moved.body)[0], ["dairy", ["Tofu"]]);
  // Remembered by name: a new "tofu" line goes to Dairy too.
  site.list.length = 0;
  site.list.push({ id: 9, name: "tofu", checked: false, sources: [] });
  assert.deepEqual(names((await call("GET", "/grocery")).body), [["dairy", ["tofu"]]]);
  const { rows } = await database.query("SELECT name_key, category, source FROM grocery_category_overrides");
  assert.deepEqual(rows, [{ name_key: "tofu", category: "dairy", source: "user" }]);

  const pizza = await call("PUT", "/grocery/category", { name: "pizza", category: "frozen" });
  assert.equal(pizza.status, 400);
  assert.match(pizza.body.error, /Frozen pizza/);
  assert.equal((await call("PUT", "/grocery/category", { name: "Tofu", category: "aisle 9" })).status, 400);
  // The Rotisserie chicken section (migration 015) can hold a correction too.
  assert.equal((await call("PUT", "/grocery/category", { name: "Chicken", category: "rotisserie_chicken" })).status, 200);
});

test("Claude sorts unknown names once, never overrides a correction, and can't invent pizza", async (t) => {
  const site = fakeSite({ items: [{ name: "dragonfruit" }, { name: "gochujang" }, { name: "kimchi" }, { name: "onions" }] });
  const asked = [];
  const categorizeNames = async (list) => {
    asked.push(list);
    return new Map([["dragonfruit", "produce"], ["gochujang", "frozen_pizza"], ["kimchi", "canned"]]);
  };
  const { call, database, user } = await setup(t, { site, categorizeNames });
  await database.query(
    "INSERT INTO grocery_category_overrides (user_id, name_key, category, source) VALUES ($1, 'kimchi', 'dairy', 'user')",
    [user.id]
  );
  const first = await call("GET", "/grocery");
  assert.deepEqual(asked, [["dragonfruit", "gochujang"]]);
  assert.deepEqual(names(first.body), [["produce", ["dragonfruit", "onions"]], ["frozen", ["gochujang"]], ["dairy", ["kimchi"]]]);
  await call("GET", "/grocery");
  assert.equal(asked.length, 1, "remembered names are not sent again");
  const { rows } = await database.query("SELECT name_key, category, source FROM grocery_category_overrides ORDER BY name_key");
  assert.deepEqual(rows.map((row) => [row.name_key, row.category, row.source]),
    [["dragonfruit", "produce", "claude"], ["gochujang", "frozen", "claude"], ["kimchi", "dairy", "user"]]);
});

test("a Claude failure still shows the list, placed by the site's section", async (t) => {
  const site = fakeSite({ items: [{ name: "dragonfruit", category: "Produce" }] });
  const { call } = await setup(t, { site, categorizeNames: async () => { throw new Error("down"); } });
  const { status, body } = await call("GET", "/grocery");
  assert.equal(status, 200);
  assert.deepEqual(names(body), [["produce", ["dragonfruit"]]]);
  assert.match(body.sortWarning, /could not sort/);
});

test("edit text, tick, delete and clear checked go to the site", async (t) => {
  const site = fakeSite({ items: [{ name: "milk" }, { name: "eggs", checked: true }, { name: "bread", checked: true }] });
  const { call } = await setup(t, { site });
  const edited = await call("PATCH", "/grocery/items/1", { text: "2 L oat milk" });
  assert.equal(edited.status, 200);
  assert.deepEqual(site.calls.at(-2), ["update", "1", { name: "oat milk", quantity: "2", unit: "l" }]);
  assert.ok(edited.body.categories);
  assert.deepEqual((await call("PATCH", "/grocery/items/1", { checked: true })).body, { ok: true });
  assert.equal((await call("PATCH", "/grocery/items/1", { checked: "yes" })).status, 400);
  assert.equal((await call("PATCH", "/grocery/items/abc", { checked: true })).status, 400);
  assert.equal((await call("PATCH", "/grocery/items/999", { checked: true })).status, 404);
  const cleared = await call("POST", "/grocery/clear-checked");
  assert.equal(cleared.body.removed, 3);
  assert.equal(cleared.body.total, 0);
  assert.equal((await call("DELETE", "/grocery/items/1")).status, 404);
});

test("recipe site errors reach the page with a safe message", async (t) => {
  const site = fakeSite();
  site.listGrocery = async () => { throw new RecipeSiteError("key_invalid"); };
  const { call } = await setup(t, { site });
  const { status, body } = await call("GET", "/grocery");
  assert.equal(status, 502);
  assert.equal(body.code, "key_invalid");
  assert.match(body.error, /Recipe site key invalid or revoked/);
  const statusCard = await call("GET", "/status");
  assert.deepEqual({ ...statusCard.body, message: undefined }, { configured: true, connected: false, code: "key_invalid", message: undefined });
});

test("board: add cards, top of column, recipe links, edit and delete", async (t) => {
  const site = fakeSite({ recipes: [{ id: "tacos-1", title: "Fish tacos", tags: ["dinner"] }] });
  const { call } = await setup(t, { site });
  const first = await call("POST", "/cards", { title: "Ramen", column: "want" });
  assert.equal(first.status, 201);
  const second = await call("POST", "/cards", { link: "https://www.example.com/pad-thai", column: "want" });
  assert.equal(second.body.card.title, "example.com");
  const third = await call("POST", "/cards", { recipeId: "tacos-1", column: "have", link: "https://ignored.example" });
  assert.deepEqual(
    { title: third.body.card.title, link: third.body.card.link, url: third.body.card.recipeUrl },
    { title: "Fish tacos", link: null, url: "https://kitchen.example/recipe.html?id=tacos-1" }
  );
  const noted = await call("POST", "/cards", { note: "Grandma's soup\nask mom", column: "site" });
  assert.equal(noted.body.card.title, "Grandma's soup");

  assert.equal((await call("POST", "/cards", { column: "want" })).status, 400);
  assert.equal((await call("POST", "/cards", { title: "x", column: "later" })).status, 400);
  assert.equal((await call("POST", "/cards", { title: "x", link: "javascript:alert(1)" })).status, 400);
  assert.equal((await call("POST", "/cards", { recipeId: "missing" })).status, 404);

  const board = (await call("GET", "/cards")).body.columns;
  assert.deepEqual(board.want.map((card) => card.title), ["example.com", "Ramen"]);
  assert.deepEqual(board.want.map((card) => card.position), [0, 1]);

  const edited = await call("PATCH", `/cards/${first.body.card.id}`, { title: "Miso ramen", note: "extra egg", link: "" });
  assert.deepEqual([edited.body.card.title, edited.body.card.note, edited.body.card.link], ["Miso ramen", "extra egg", null]);
  assert.equal((await call("PATCH", `/cards/${first.body.card.id}`, { title: " " })).status, 400);
  assert.equal((await call("DELETE", `/cards/${first.body.card.id}`)).status, 204);
  assert.equal((await call("DELETE", `/cards/${first.body.card.id}`)).status, 404);
});

test("board order: saved across columns, and a stale order is refused", async (t) => {
  const { call, database } = await setup(t);
  const ids = [];
  for (const title of ["A", "B", "C"]) ids.push((await call("POST", "/cards", { title, column: "want" })).body.card.id);
  const [a, b, c] = ids;
  const saved = await call("PUT", "/cards/order", { columns: { want: [a], have: [c, b], site: [] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.columns.have.map((card) => [card.title, card.position]), [["C", 0], ["B", 1]]);
  assert.deepEqual(saved.body.columns.want.map((card) => card.title), ["A"]);

  // Missing a card, a duplicate, or someone else's card: refused, nothing changes.
  assert.equal((await call("PUT", "/cards/order", { columns: { want: [a], have: [c] } })).status, 409);
  assert.equal((await call("PUT", "/cards/order", { columns: { want: [a, a], have: [c, b] } })).status, 409);
  const other = await createUser(database, { username: "other" });
  const { rows } = await database.query(
    "INSERT INTO recipe_cards (user_id, board_column, position, title) VALUES ($1, 'want', 0, 'Theirs') RETURNING id",
    [other.id]
  );
  assert.equal((await call("PUT", "/cards/order", { columns: { want: [a, rows[0].id], have: [c, b] } })).status, 409);
  assert.equal((await call("DELETE", `/cards/${rows[0].id}`)).status, 404);
  assert.deepEqual((await call("GET", "/cards")).body.columns.have.map((card) => card.title), ["C", "B"]);
});

test("recipe search filters by title and tag", async (t) => {
  const site = fakeSite({ recipes: [
    { id: "1", title: "Pad thai", tags: ["noodles"] },
    { id: "2", title: "Banana bread", tags: ["baking"] },
    { id: "3", title: "Ramen", tags: ["noodles", "soup"] }
  ] });
  const { call } = await setup(t, { site });
  assert.deepEqual((await call("GET", "/recipes?q=NOODLE")).body.recipes.map((recipe) => recipe.title), ["Pad thai", "Ramen"]);
  assert.deepEqual((await call("GET", "/recipes?q=bread")).body.recipes.map((recipe) => recipe.id), ["2"]);
  assert.equal((await call("GET", "/recipes")).body.recipes.length, 3);
});

// ---- The HTTP client itself ----

function fakeFetch(responder) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, ...options });
    const { status = 200, body } = responder(url, options) || {};
    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status, headers: { "Content-Type": "application/json" } });
  };
  return { fetchImpl, requests };
}

test("client: Bearer key on grocery calls only, never in errors", async () => {
  const key = "rk_live_secret_value_123";
  const { fetchImpl, requests } = fakeFetch((url) => {
    if (url.endsWith("/api/v1/grocery-list")) return { body: { items: [{ id: 1, name: "milk" }] } };
    if (url.endsWith("/api/recipes")) return { body: [{ id: "a", title: "Soup", tags: ["x", 3] }, { id: 5, title: "bad" }] };
    if (url.includes("/items/2")) return { status: 403, body: { error: "This API key does not have the grocery:write scope." } };
    if (url.includes("/items/3")) return { status: 401, body: { error: "Invalid API key." } };
    if (url.includes("/items/4")) return { status: 400, body: { error: `Quantity must be a number. ${key}`.slice(0, 26) } };
    return { status: 500, body: { error: "boom" } };
  });
  const client = createRecipeSiteClient({ baseUrl: "https://kitchen.example/some/path", apiKey: key, fetchImpl });
  assert.equal(client.configured, true);
  assert.deepEqual(await client.listGrocery(), [{ id: 1, name: "milk" }]);
  assert.equal(requests[0].url, "https://kitchen.example/api/v1/grocery-list");
  assert.equal(requests[0].headers.Authorization, `Bearer ${key}`);
  assert.deepEqual(await client.listRecipes(), [{ id: "a", title: "Soup", tags: ["x"] }]);
  assert.equal(requests[1].headers.Authorization, undefined, "public recipe routes get no key");

  const errors = [];
  for (const id of [2, 3, 4, 5]) {
    await client.updateGroceryItem(id, { checked: true }).catch((error) => errors.push(error));
  }
  assert.deepEqual(errors.map((error) => [error.code, error.status]),
    [["scope", 502], ["key_invalid", 502], ["rejected", 400], ["unavailable", 502]]);
  for (const error of errors) assert.equal(error.message.includes(key), false);
  await assert.rejects(client.deleteGroceryItem("1/../../admin"), (error) => error.status === 400);
  assert.equal(requests.length, 6);
});

test("client: not configured without a valid URL and key", async () => {
  for (const options of [{ baseUrl: "", apiKey: "k" }, { baseUrl: "https://x.example", apiKey: "" }, { baseUrl: "ftp://x.example", apiKey: "k" }]) {
    const client = createRecipeSiteClient({ ...options, fetchImpl: async () => { throw new Error("no calls"); } });
    assert.equal(client.configured, false);
    await assert.rejects(client.listGrocery(), (error) => error.code === "not_configured" && error.status === 503);
  }
});

// ---- End-of-day clear ----

test("checked items from before today are cleared when the list loads; today's stay grayed", async (t) => {
  const site = fakeSite({ items: [
    { name: "milk", checked: true, updatedAt: "2026-12-18T04:59:00.000Z" },   // 11:59 pm yesterday, Toronto
    { name: "eggs", checked: true, updatedAt: "2026-12-18T05:01:00.000Z" },   // 12:01 am today
    { name: "bread", checked: false, updatedAt: "2026-12-01T12:00:00.000Z" }, // old but not bought
    { name: "butter", checked: true }                                          // no timestamp: kept
  ] });
  const { call } = await setup(t, { site });
  const { body } = await call("GET", "/grocery");
  assert.deepEqual(site.list.map((item) => item.name).sort(), ["bread", "butter", "eggs"]);
  assert.equal(body.total, 3);
  assert.equal(body.checkedCount, 2);
});

test("the end-of-day clear helper ignores items deleted meanwhile", async () => {
  const deleted = [];
  const recipeSite = {
    listGrocery: async () => [
      { id: 1, checked: true, updatedAt: "2026-12-17T10:00:00Z" },
      { id: 2, checked: true, updatedAt: "2026-12-17T11:00:00Z" }
    ],
    deleteGroceryItem: async (id) => {
      if (id === 1) throw new RecipeSiteError("rejected", { status: 404 });
      deleted.push(id);
    }
  };
  const removed = await clearCheckedBeforeToday({ recipeSite, dayStart: today("America/Toronto", NOW).start });
  assert.equal(removed, 1);
  assert.deepEqual(deleted, [2]);
});

// ---- Sometimes need ----

const someNames = (body) => body.items.map((item) => item.name);

test("Sometimes: paste several, skip duplicates, A to Z until reordered", async (t) => {
  const { call } = await setup(t);
  const added = await call("POST", "/sometimes", { text: "Dish soap\n- batteries\n\nOlive oil\nBattery" });
  assert.equal(added.status, 201);
  assert.deepEqual([added.body.added, added.body.skipped], [3, 1]);
  assert.deepEqual(someNames(added.body), ["batteries", "Dish soap", "Olive oil"]);
  assert.equal(added.body.customOrder, false);
  assert.equal(added.body.items[0].key, "battery");

  const more = await call("POST", "/sometimes", { text: "Aluminum foil" });
  assert.deepEqual(someNames(more.body), ["Aluminum foil", "batteries", "Dish soap", "Olive oil"]);

  const ids = Object.fromEntries(more.body.items.map((item) => [item.name, item.id]));
  const ordered = await call("PUT", "/sometimes/order", { ids: [ids["Olive oil"], ids["Dish soap"], ids.batteries, ids["Aluminum foil"]] });
  assert.equal(ordered.body.customOrder, true);
  assert.deepEqual(someNames(ordered.body), ["Olive oil", "Dish soap", "batteries", "Aluminum foil"]);
  // In your own order, new things go to the bottom.
  const appended = await call("POST", "/sometimes", { text: "Coffee filters" });
  assert.deepEqual(someNames(appended.body).at(-1), "Coffee filters");

  assert.equal((await call("PUT", "/sometimes/order", { ids: [ids["Olive oil"]] })).status, 409);
  const reset = await call("POST", "/sometimes/sort-az");
  assert.equal(reset.body.customOrder, false);
  assert.deepEqual(someNames(reset.body), ["Aluminum foil", "batteries", "Coffee filters", "Dish soap", "Olive oil"]);

  assert.equal((await call("POST", "/sometimes", { text: " \n " })).status, 400);
  assert.equal((await call("POST", "/sometimes", { text: "x".repeat(121) })).status, 400);
});

test("Sometimes: rename, duplicate names, delete, and other users' items", async (t) => {
  const { call, database } = await setup(t);
  const { body } = await call("POST", "/sometimes", { text: "Dish soap\nBatteries" });
  const soap = body.items.find((item) => item.name === "Dish soap").id;
  const renamed = await call("PATCH", `/sometimes/${soap}`, { name: "Dish soap (lemon)" });
  assert.deepEqual(someNames(renamed.body), ["Batteries", "Dish soap (lemon)"]);
  const clash = await call("PATCH", `/sometimes/${soap}`, { name: "battery" });
  assert.equal(clash.status, 409);
  assert.equal((await call("DELETE", `/sometimes/${soap}`)).status, 200);
  assert.equal((await call("DELETE", `/sometimes/${soap}`)).status, 404);

  const other = await createUser(database, { username: "other" });
  const { rows } = await database.query(
    "INSERT INTO reminder_items (user_id, name, name_key) VALUES ($1, 'Theirs', 'theirs') RETURNING id",
    [other.id]
  );
  assert.equal((await call("PATCH", `/sometimes/${rows[0].id}`, { name: "Mine" })).status, 404);
  assert.equal((await call("POST", `/sometimes/${rows[0].id}/add-to-grocery`)).status, 404);
  assert.deepEqual(someNames((await call("GET", "/sometimes")).body), ["Batteries"]);
});

test("Sometimes +: adds to the grocery list, stays on Sometimes, refuses a duplicate", async (t) => {
  const site = fakeSite({ items: [{ name: "olive oil", checked: true }] });
  const { call } = await setup(t, { site });
  const { body } = await call("POST", "/sometimes", { text: "Batteries\nOlive oil" });
  const batteries = body.items.find((item) => item.name === "Batteries").id;
  const oil = body.items.find((item) => item.name === "Olive oil").id;

  const added = await call("POST", `/sometimes/${batteries}/add-to-grocery`);
  assert.equal(added.status, 200);
  assert.deepEqual(site.calls.find((entry) => entry[0] === "add")[1], { name: "Batteries", quantity: null, unit: null });
  const item = added.body.categories.flatMap((category) => category.items).find((entry) => entry.name === "Batteries");
  assert.equal(item.key, "battery");
  assert.deepEqual(someNames((await call("GET", "/sometimes")).body), ["Batteries", "Olive oil"]);

  const again = await call("POST", `/sometimes/${batteries}/add-to-grocery`);
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already on your grocery list/);
  // Checked (bought) doesn't count as on the list.
  assert.equal((await call("POST", `/sometimes/${oil}/add-to-grocery`)).status, 200);
});

// ---- Costco: the same as Sometimes need, kept apart ----

test("Costco: its own list; the same name can be on both; order and delete stay per list", async (t) => {
  const site = fakeSite();
  const { call, database } = await setup(t, { site });
  await call("POST", "/sometimes", { text: "Batteries\nDish soap" });
  const added = await call("POST", "/costco", { text: "Paper towels\nbattery\nCoffee\nCoffee" });
  assert.equal(added.status, 201);
  assert.deepEqual([added.body.added, added.body.skipped], [3, 1]);
  assert.deepEqual(someNames(added.body), ["battery", "Coffee", "Paper towels"]);
  assert.deepEqual(someNames((await call("GET", "/sometimes")).body), ["Batteries", "Dish soap"]);

  const ids = Object.fromEntries(added.body.items.map((item) => [item.name, item.id]));
  const someIds = (await call("GET", "/sometimes")).body.items.map((item) => item.id);
  // An order must list exactly this list's items.
  assert.equal((await call("PUT", "/costco/order", { ids: [...Object.values(ids), ...someIds] })).status, 409);
  const ordered = await call("PUT", "/costco/order", { ids: [ids["Paper towels"], ids.Coffee, ids.battery] });
  assert.deepEqual(someNames(ordered.body), ["Paper towels", "Coffee", "battery"]);
  assert.equal((await call("GET", "/sometimes")).body.customOrder, false);
  assert.equal((await call("POST", "/costco/sort-az")).body.customOrder, false);

  // Items of the other list are not found here.
  assert.equal((await call("PATCH", `/costco/${someIds[0]}`, { name: "Mine" })).status, 404);
  assert.equal((await call("DELETE", `/sometimes/${ids.Coffee}`)).status, 404);
  assert.equal((await call("PATCH", `/costco/${ids.Coffee}`, { name: "paper towel" })).status, 409);
  assert.equal((await call("PATCH", `/costco/${ids.Coffee}`, { name: "Dish soap" })).status, 200);
  assert.equal((await call("DELETE", `/costco/${ids.battery}`)).status, 200);
  assert.deepEqual(someNames((await call("GET", "/sometimes")).body), ["Batteries", "Dish soap"]);
  assert.deepEqual(someNames((await call("GET", "/costco")).body), ["Dish soap", "Paper towels"]);

  const towels = await call("POST", `/costco/${ids["Paper towels"]}/add-to-grocery`);
  assert.equal(towels.status, 200);
  assert.deepEqual(site.calls.find((entry) => entry[0] === "add")[1], { name: "Paper towels", quantity: null, unit: null });
  assert.equal((await call("POST", `/costco/${ids["Paper towels"]}/add-to-grocery`)).status, 409);

  const other = await createUser(database, { username: "other" });
  const { rows } = await database.query(
    "INSERT INTO reminder_items (user_id, list, name, name_key) VALUES ($1, 'costco', 'Theirs', 'theirs') RETURNING id",
    [other.id]
  );
  assert.equal((await call("DELETE", `/costco/${rows[0].id}`)).status, 404);
});

// ---- Copy as text ----

test("copy text: headings, amount first, unchecked only, blank line between groups", async () => {
  const { groceryText, sometimesText } = await import("../public/sections/cooking/text-format.js");
  const categories = [
    { label: "Produce", items: [{ name: "onions", amount: "2", checked: false }, { name: "Lime", amount: null, checked: true }] },
    { label: "Meat", items: [{ name: "Cooked chicken", amount: "2 cups", checked: false }] },
    { label: "Dairy", items: [{ name: "milk", amount: null, checked: true }] }
  ];
  assert.equal(groceryText(categories), "Produce\n2 onions\n\nMeat\n2 cups Cooked chicken");
  assert.equal(groceryText([]), "");
  assert.equal(sometimesText([{ name: "Dish soap" }, { name: "Batteries" }]), "Dish soap\nBatteries");
});
