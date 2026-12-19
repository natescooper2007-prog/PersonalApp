const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/triathlon/routes");
const { DEFAULTS } = require("../core/triathlon-defaults");
const { createTestDatabase, createUser } = require("./helpers/pglite");

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let currentUser = user;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: currentUser.id }; next(); });
  app.use("/api/triathlon", createRouter({ database }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/triathlon`;
  async function call(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  return { database, user, call, switchUser: (next) => { currentUser = next; } };
}

const list = (body, kind) => body.lists.find((entry) => entry.kind === kind);
const titles = (section) => section.items.map((item) => item.title);
const allItems = (entry) => entry.groups.flatMap((group) => group.items);

test("the four lists are filled with the SPEC defaults once", async (t) => {
  const { call, database } = await setup(t);
  const first = await call("GET", "/");
  assert.deepEqual(first.body.lists.map((entry) => entry.title), ["Swim", "Run", "Bike", "Race day"]);
  assert.deepEqual(first.body.lists.map((entry) => entry.total), [9, 9, 10, 33]);
  const race = list(first.body, "race");
  assert.deepEqual(race.groups.map((group) => group.name), [null, "Before the race", "Swim", "Bike", "Run", "After", "Always"]);
  assert.deepEqual(titles(race.groups[2]), DEFAULTS.race.groups[1].items);
  assert.deepEqual(titles(list(first.body, "swim").groups[0]), DEFAULTS.swim.groups[0].items);

  // Deleting items never brings them back on their own; parallel first loads don't double up.
  const swimFirst = list(first.body, "swim").groups[0].items[0];
  await call("DELETE", `/items/${swimFirst.id}`);
  await Promise.all([call("GET", "/"), call("GET", "/")]);
  const again = await call("GET", "/");
  assert.equal(list(again.body, "swim").total, 8);
  const { rows } = await database.query("SELECT COUNT(*)::int AS n FROM checklists");
  assert.equal(rows[0].n, 4);
});

test("ticks stay until reset; reset unchecks one list, reset-all every list, nothing removed", async (t) => {
  const { call } = await setup(t);
  const { body } = await call("GET", "/");
  const swim = allItems(list(body, "swim"));
  const race = allItems(list(body, "race"));
  assert.deepEqual((await call("PATCH", `/items/${swim[0].id}`, { checked: true })).body, { ok: true });
  await call("PATCH", `/items/${swim[1].id}`, { checked: true });
  await call("PATCH", `/items/${race[5].id}`, { checked: true });
  assert.equal((await call("PATCH", `/items/${swim[0].id}`, { checked: "yes" })).status, 400);

  const reset = await call("POST", "/swim/reset");
  assert.equal(reset.body.unchecked, 2);
  assert.equal(list(reset.body, "swim").checked, 0);
  assert.equal(list(reset.body, "swim").total, 9);
  assert.equal(list(reset.body, "race").checked, 1, "other lists are untouched");
  assert.ok(list(reset.body, "swim").lastResetAt);

  await call("PATCH", `/items/${swim[2].id}`, { checked: true });
  const all = await call("POST", "/reset-all");
  assert.equal(all.body.unchecked, 2);
  assert.deepEqual(all.body.lists.map((entry) => [entry.checked, entry.total]), [[0, 9], [0, 9], [0, 10], [0, 33]]);
  assert.equal((await call("POST", "/kayak/reset")).status, 404);
});

test("edit items: add, rename, move between groups, reorder, delete", async (t) => {
  const { call } = await setup(t);
  const { body } = await call("GET", "/");
  const race = list(body, "race");
  const before = race.groups[1];
  const added = await call("POST", "/race/items", { title: "  Safety   pins ", groupId: before.id });
  assert.equal(added.status, 201);
  const pins = list(added.body, "race").groups[1].items.at(-1);
  assert.equal(pins.title, "Safety pins");

  const renamed = await call("PATCH", `/items/${pins.id}`, { title: "Safety pins (4)", groupId: race.groups[6].id });
  const always = list(renamed.body, "race").groups[6];
  assert.equal(always.items.at(-1).title, "Safety pins (4)");
  assert.equal(list(renamed.body, "race").groups[1].items.length, 8);

  const ungrouped = await call("PATCH", `/items/${pins.id}`, { groupId: null });
  assert.deepEqual(titles(list(ungrouped.body, "race").groups[0]), ["Safety pins (4)"]);

  const swimIds = list(body, "swim").groups[0].items.map((item) => item.id);
  const reversed = [...swimIds].reverse();
  const ordered = await call("PUT", "/swim/order", { groupId: null, ids: reversed });
  assert.deepEqual(list(ordered.body, "swim").groups[0].items.map((item) => item.id), reversed);
  assert.equal((await call("PUT", "/swim/order", { groupId: null, ids: reversed.slice(1) })).status, 409);
  // A group from another list is refused.
  assert.equal((await call("POST", "/swim/items", { title: "x", groupId: before.id })).status, 400);
  assert.equal((await call("POST", "/swim/items", { title: "   " })).status, 400);

  assert.equal((await call("DELETE", `/items/${pins.id}`)).status, 200);
  assert.equal((await call("DELETE", `/items/${pins.id}`)).status, 404);
});

test("groups: add, rename, reorder, delete with their items; names unique per list", async (t) => {
  const { call } = await setup(t);
  await call("GET", "/");
  const added = await call("POST", "/swim/groups", { name: "Open water" });
  assert.equal(added.status, 201);
  const group = list(added.body, "swim").groups[1];
  assert.equal(group.name, "Open water");
  assert.equal((await call("POST", "/swim/groups", { name: "open WATER" })).status, 409);
  assert.equal((await call("POST", "/race/groups", { name: "Open water" })).status, 201, "other lists may reuse a name");

  await call("POST", "/swim/items", { title: "Wetsuit", groupId: group.id });
  await call("POST", "/swim/items", { title: "Tow float", groupId: group.id });
  const renamed = await call("PATCH", `/groups/${group.id}`, { name: "Lake swim" });
  assert.equal(list(renamed.body, "swim").groups[1].name, "Lake swim");

  const race = list(renamed.body, "race");
  const ids = race.groups.filter((entry) => entry.id).map((entry) => entry.id);
  const moved = await call("PUT", "/race/group-order", { ids: [ids.at(-1), ...ids.slice(0, -1)] });
  assert.equal(list(moved.body, "race").groups[1].name, "Open water");
  assert.equal((await call("PUT", "/race/group-order", { ids: ids.slice(1) })).status, 409);

  const deleted = await call("DELETE", `/groups/${group.id}`);
  const swim = list(deleted.body, "swim");
  assert.equal(swim.groups.length, 1);
  assert.equal(swim.total, 9);
});

test("restore default items only adds back what's missing", async (t) => {
  const { call } = await setup(t);
  const { body } = await call("GET", "/");
  const race = list(body, "race");
  await call("DELETE", `/items/${race.groups[4].items[0].id}`);        // a Run item
  await call("DELETE", `/groups/${race.groups[5].id}`);                // the whole After group
  await call("POST", "/race/items", { title: "Spare laces", groupId: race.groups[4].id });
  const restored = await call("POST", "/race/restore-defaults");
  assert.equal(restored.body.added, 5);
  const after = list(restored.body, "race");
  assert.equal(after.total, 34);
  assert.deepEqual(after.groups.at(-1).name, "After");
  assert.ok(titles(after.groups[4]).includes("Spare laces"));
  assert.equal((await call("POST", "/race/restore-defaults")).body.added, 0);
});

test("each user only sees and edits their own lists", async (t) => {
  const { call, database, switchUser } = await setup(t);
  const mine = (await call("GET", "/")).body;
  const myItem = allItems(list(mine, "swim"))[0];
  const myGroup = list(mine, "race").groups[1];
  switchUser(await createUser(database, { username: "other" }));
  const theirs = (await call("GET", "/")).body;
  assert.equal(list(theirs, "swim").total, 9);
  assert.equal((await call("PATCH", `/items/${myItem.id}`, { checked: true })).status, 404);
  assert.equal((await call("PATCH", `/groups/${myGroup.id}`, { name: "Mine now" })).status, 404);
  assert.equal((await call("DELETE", `/groups/${myGroup.id}`)).status, 404);
});

test("drag into another group puts the item at the drop index and renumbers both groups", async (t) => {
  const { call, user, switchUser, database } = await setup(t);
  const race = list((await call("GET", "/")).body, "race");
  const [from, to] = race.groups.filter((group) => group.id);
  const moving = from.items[1];
  const moved = await call("POST", `/items/${moving.id}/move`, { groupId: to.id, index: 2 });
  assert.equal(moved.status, 200);
  const after = list(moved.body, "race");
  const fromAfter = after.groups.find((group) => group.id === from.id);
  const toAfter = after.groups.find((group) => group.id === to.id);
  assert.deepEqual(titles(fromAfter), titles(from).filter((title) => title !== moving.title));
  const expected = titles(to);
  expected.splice(2, 0, moving.title);
  assert.deepEqual(titles(toAfter), expected);
  assert.equal(after.total, 33);

  // Index past the end appends; moving within the same group reorders it.
  const end = await call("POST", `/items/${moving.id}/move`, { groupId: from.id, index: 99 });
  assert.equal(titles(list(end.body, "race").groups.find((group) => group.id === from.id)).at(-1), moving.title);
  const top = await call("POST", `/items/${moving.id}/move`, { groupId: from.id, index: 0 });
  assert.equal(titles(list(top.body, "race").groups.find((group) => group.id === from.id))[0], moving.title);

  // Positions are 0..n-1 in each group.
  const { rows } = await database.query(
    `SELECT group_id, array_agg(position ORDER BY position) AS positions FROM checklist_items
     WHERE user_id = $1 AND group_id = ANY($2::bigint[]) GROUP BY group_id`,
    [user.id, [from.id, to.id]]
  );
  for (const row of rows) assert.deepEqual(row.positions.map(Number), row.positions.map((_v, i) => i));

  // Bad input and other lists' groups are refused.
  const swimGroup = list((await call("GET", "/")).body, "swim").groups.find((group) => group.id);
  if (swimGroup) assert.equal((await call("POST", `/items/${moving.id}/move`, { groupId: swimGroup.id, index: 0 })).status, 400);
  assert.equal((await call("POST", `/items/${moving.id}/move`, { groupId: to.id, index: -1 })).status, 400);
  assert.equal((await call("POST", `/items/${moving.id}/move`, { groupId: to.id, index: "1" })).status, 400);

  // Another user can't move it.
  const other = await createUser(database, { username: "other-mover" });
  switchUser(other);
  assert.equal((await call("POST", `/items/${moving.id}/move`, { groupId: null, index: 0 })).status, 404);
});
