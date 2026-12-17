const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { SECTIONS, publicSections } = require("../core/sections");

test("section ids are unique and URL-safe", () => {
  const ids = SECTIONS.map((section) => section.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z][a-z0-9-]*$/);
  assert.ok(!ids.includes("more"), "'more' is reserved for the More tab");
});

test("every section has a title, icon, valid placement and a view", () => {
  for (const section of SECTIONS) {
    assert.ok(section.title, `${section.id} needs a title`);
    assert.ok(section.icon, `${section.id} needs an icon`);
    assert.ok(["tab", "more"].includes(section.placement), `${section.id} placement`);
    const view = path.join(__dirname, "..", "public", "sections", section.id, "view.js");
    assert.ok(fs.existsSync(view), `missing ${path.relative(process.cwd(), view)}`);
    if (section.createRouter) {
      assert.equal(typeof section.createRouter({ database: null }), "function");
    }
  }
});

test("bottom nav is Home · School · Workouts · Cooking (+ More)", () => {
  const tabs = SECTIONS.filter((section) => section.placement === "tab").map((s) => s.id);
  assert.deepEqual(tabs, ["home", "school", "workouts", "cooking"]);
});

test("public registry exposes paths and no server internals", () => {
  const registry = publicSections();
  assert.equal(registry.find((s) => s.id === "home").path, "/");
  assert.equal(registry.find((s) => s.id === "school").path, "/school");
  for (const entry of registry) assert.equal(entry.createRouter, undefined);
});
