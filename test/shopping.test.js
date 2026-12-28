// Shopping: the check that keeps only what's in the notes (half tiers, groups in order,
// brands without details, unfinished notes, nothing invented), sorting, the merge preview,
// the routes (Claude counted, review before save, feature gate) and per-person data.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { giveEverything, sections, start } = require("./helpers/app");
const { checkParsed, rangeFrom, tierFrom } = require("../core/shopping-parse");
const { mergePreview } = require("../core/shopping-merge");

// Made-up notes in the same shape as real ones (a price key, groups, an extras list).
const NOTES = `Bags 👜
$ = $0–100
$$ = $100–250
$$$ = $250–500
$$$$ = $500–750
$$$$$$ = $750+

Top Tier
Polène - $$$ - neutral colors, real leather, gold hardware. Paris based
Little Liffner $$1/2 work bags, shoulder bags. Celestia shoulder bag is the one
Songmont $$ Korean, soft leather and

More Options
Cuyana $$ structured totes, work bags
Senreve $$$$ - like the

Extras
Mansur Gavriel
Coach
`;

// What Claude might send back: right, but with one invented brand, one invented tag, a wrong
// tier guess and a standout that isn't in the entry. The check has to catch all of them.
function claudeAnswer() {
  return {
    legend: [
      { symbol: "$", label: "$0–100" }, { symbol: "$$", label: "$100–250" }, { symbol: "$$$", label: "$250–500" },
      { symbol: "$$$$", label: "$500–750" }, { symbol: "$$$$$$", label: "$750+" }, { symbol: "$$$$$", label: "$600-700" }
    ],
    groups: ["More Options", "Top Tier", "Extras"],
    brands: [
      { name: "Polène", sourceText: "Polène - $$$ - neutral colors, real leather, gold hardware. Paris based", tags: ["neutral colors", "real leather", "gold hardware", "vegan"], standout: "", origin: "Paris based", unfinished: false },
      { name: "Little Liffner", sourceText: "Little Liffner $$1/2 work bags, shoulder bags. Celestia shoulder bag is the one", tags: ["work bags", "shoulder bags"], standout: "Celestia shoulder bag", origin: "", unfinished: false },
      { name: "Songmont", sourceText: "Songmont $$ Korean, soft leather and", tags: ["soft leather"], standout: "", origin: "Korean", unfinished: true },
      { name: "Cuyana", sourceText: "Cuyana $$ structured totes, work bags", tags: ["structured totes", "work bags"], standout: "Classic tote", origin: "", unfinished: false },
      { name: "Senreve", sourceText: "Senreve $$$$ - like the", tags: [], standout: "", origin: "", unfinished: false },
      { name: "Mansur Gavriel", sourceText: "Mansur Gavriel", tags: [], standout: "", origin: "", unfinished: false },
      { name: "Coach", sourceText: "Coach", tags: [], standout: "", origin: "", unfinished: false },
      { name: "Telfar", sourceText: "Telfar $$ shopping bags", tags: ["shopping bags"], standout: "", origin: "", unfinished: false }
    ]
  };
}

const byName = (result) => new Map(result.brands.map((brand) => [brand.name, brand]));

test("tiers: $$ is 2, $$1/2 / $$½ / $$.5 are 2.5, a dollar amount isn't a tier; ranges are read from the legend", () => {
  assert.equal(tierFrom("Polène - $$$ - neutral").tier, 3);
  assert.equal(tierFrom("Little Liffner $$1/2 work bags").tier, 2.5);
  assert.equal(tierFrom("x $$½").tier, 2.5);
  assert.equal(tierFrom("x $$ 1/2").tier, 2.5);
  assert.equal(tierFrom("x $$.5").tier, 2.5);
  assert.equal(tierFrom("about $200 each"), null);
  assert.deepEqual(rangeFrom("$100–250"), { min: 100, max: 250 });
  assert.deepEqual(rangeFrom("$750+"), { min: 750, max: null });
});

test("the check keeps only what's in the notes: groups in order, half tiers, Extras with no details, unfinished notes flagged", () => {
  const result = checkParsed(claudeAnswer(), NOTES);
  assert.deepEqual(result.legend.map((row) => [row.symbol, row.tier, row.label]), [
    ["$", 1, "$0–100"], ["$$", 2, "$100–250"], ["$$$", 3, "$250–500"], ["$$$$", 4, "$500–750"], ["$$$$$$", 6, "$750+"]
  ], "a legend row that isn't in the notes is dropped");
  assert.deepEqual(result.groups.map((group) => group.name), ["Top Tier", "More Options", "Extras"], "groups in the order written");
  const brands = byName(result);
  assert.deepEqual(result.brands.map((brand) => brand.name), ["Polène", "Little Liffner", "Songmont", "Cuyana", "Senreve", "Mansur Gavriel", "Coach"]);
  assert.ok(!brands.has("Telfar") && result.report.droppedBrands.includes("Telfar"), "an invented brand is dropped and reported");

  const polene = brands.get("Polène");
  assert.equal(polene.tier, 3);
  assert.equal(polene.group, "Top Tier");
  assert.deepEqual(polene.tags, ["neutral colors", "real leather", "gold hardware"], "an invented tag is dropped");
  assert.equal(polene.origin, "Paris based");

  const liffner = brands.get("Little Liffner");
  assert.equal(liffner.tier, 2.5, "half tiers stay half");
  assert.equal(liffner.tierText, "$$1/2");
  assert.equal(liffner.standout, "Celestia shoulder bag");
  assert.equal(liffner.status, "complete");

  const songmont = brands.get("Songmont");
  assert.equal(songmont.status, "partial");
  assert.equal(songmont.notes, "Songmont $$ Korean, soft leather and", "the partial note keeps its text");
  assert.equal(songmont.origin, "Korean");

  assert.equal(brands.get("Cuyana").standout, null, "a standout that isn't in the entry is dropped");
  assert.equal(brands.get("Cuyana").group, "More Options");
  assert.equal(brands.get("Senreve").status, "partial", "an entry that stops mid-thought is flagged even if Claude didn't");
  assert.equal(brands.get("Senreve").tier, 4);

  for (const name of ["Mansur Gavriel", "Coach"]) {
    const brand = brands.get(name);
    assert.equal(brand.group, "Extras");
    assert.equal(brand.status, "no_details");
    assert.equal(brand.tier, null, "no price is never guessed");
    assert.deepEqual(brand.tags, []);
  }
});

test("sorting: price low to high and high to low with half steps, no price last, A to Z, my order", async () => {
  const { sortBrands } = await import(pathToFileURL(path.join(__dirname, "..", "public", "sections", "shopping", "sort.js")));
  const brands = [
    { name: "Coach", tier: null, position: 0 },
    { name: "Polène", tier: 3, position: 3 },
    { name: "Little Liffner", tier: 2.5, position: 1 },
    { name: "Cuyana", tier: 2, position: 2 },
    { name: "aesther ekme", tier: 2, position: 4 }
  ];
  const names = (mode) => sortBrands(brands, mode).map((brand) => brand.name);
  assert.deepEqual(names("price_asc"), ["aesther ekme", "Cuyana", "Little Liffner", "Polène", "Coach"]);
  assert.deepEqual(names("price_desc"), ["Polène", "Little Liffner", "aesther ekme", "Cuyana", "Coach"]);
  assert.deepEqual(names("name"), ["aesther ekme", "Coach", "Cuyana", "Little Liffner", "Polène"]);
  assert.deepEqual(names("custom"), ["Coach", "Little Liffner", "Cuyana", "Polène", "aesther ekme"]);
});

test("merge preview: new, changed (price, tags), not in the new notes (kept unless removed), unchanged; app edits start unticked", () => {
  const before = checkParsed(claudeAnswer(), NOTES);
  const existing = {
    brands: before.brands.map((brand, index) => ({ ...brand, id: String(index + 1), userEdited: brand.name === "Cuyana" }))
  };
  const answer = claudeAnswer();
  // split/join, not replace(): "$$" in a replacement string means one "$".
  const swap = (text, from, to) => text.split(from).join(to);
  const newNotes = swap(swap(swap(NOTES,
    "Little Liffner $$1/2 work bags", "Little Liffner $$$ work bags"),
    "Cuyana $$ structured totes, work bags", "Cuyana $$ structured totes, work bags, leather"),
    "Coach\n", "Coach\nStaud\n");
  answer.brands[1].sourceText = "Little Liffner $$$ work bags, shoulder bags. Celestia shoulder bag is the one";
  answer.brands[3].sourceText = "Cuyana $$ structured totes, work bags, leather";
  answer.brands[3].tags = ["structured totes", "work bags", "leather"];
  answer.brands = answer.brands.filter((brand) => brand.name !== "Mansur Gavriel");
  answer.brands.push({ name: "Staud", sourceText: "Staud", tags: [], standout: "", origin: "", unfinished: false });
  const merge = mergePreview(existing, checkParsed(answer, newNotes.replace("Mansur Gavriel\n", "")));

  assert.deepEqual(merge.added.map((brand) => brand.name), ["Staud"]);
  const changed = new Map(merge.changed.map((item) => [item.name, item]));
  assert.deepEqual(changed.get("Little Liffner").changes.tier, { from: 2.5, to: 3 });
  assert.equal(changed.get("Little Liffner").update, true);
  assert.deepEqual(changed.get("Cuyana").changes.tags, { added: ["leather"], removed: [] });
  assert.equal(changed.get("Cuyana").update, false, "edited in the app: the update starts unticked");
  assert.deepEqual(merge.missing.map((item) => [item.name, item.remove]), [["Mansur Gavriel", false]], "kept unless Remove is ticked");
  assert.equal(merge.unchanged, 4);
});

// ---- Routes ----

async function setup(t, answer = claudeAnswer) {
  let calls = 0;
  const parser = async () => { calls += 1; return answer(); };
  const patched = sections.map((section) => section.id === "shopping"
    ? { ...section, createRouter: (deps) => section.createRouter({ ...deps, parser }) }
    : section);
  const app = await start(t, { sections: patched });
  return { ...app, calls: () => calls };
}

test("Read my notes: one Claude call counted under Shopping; nothing saved until Save; then shown, searched, edited", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const read = await ann.post("/api/shopping/read", { title: "Bags 👜", notes: NOTES });
  assert.equal(read.status, 200, read.text);
  assert.equal(app.calls(), 1);
  const usage = await app.database.query("SELECT feature, calls FROM claude_usage WHERE user_id = $1", [ann.id]);
  assert.deepEqual(usage.rows, [{ feature: "shopping", calls: 1 }]);
  assert.equal((await ann.get("/api/shopping")).body.categories.length, 0, "nothing saved yet");

  const { preview } = read.body;
  const saved = await ann.post("/api/shopping/categories", {
    title: "Bags 👜", notesText: NOTES, legend: preview.legend, groups: preview.groups.map((g) => g.name), brands: preview.brands
  });
  assert.equal(saved.status, 201, saved.text);
  assert.deepEqual(saved.body.groups.map((g) => g.name), ["Top Tier", "More Options", "Extras"]);
  assert.equal(saved.body.brands.find((b) => b.name === "Little Liffner").tier, 2.5);
  const list = (await ann.get("/api/shopping")).body.categories;
  assert.deepEqual(list.map((c) => [c.title, c.brands, c.minTier, c.maxTier]), [["Bags 👜", 7, 2, 4]]);

  const found = (await ann.get("/api/shopping/search?q=celestia")).body.results;
  assert.deepEqual(found.map((b) => [b.name, b.categoryTitle]), [["Little Liffner", "Bags 👜"]]);
  assert.deepEqual((await ann.get("/api/shopping/search?q=gold%20hardware")).body.results.map((b) => b.name), ["Polène"]);

  // A link only isn't an edit; a price change is.
  const coach = saved.body.brands.find((b) => b.name === "Coach");
  const linked = await ann.patch(`/api/shopping/brands/${coach.id}`, { url: "coach.com" });
  assert.equal(linked.body.brands.find((b) => b.id === coach.id).url, "https://coach.com/");
  assert.equal(linked.body.brands.find((b) => b.id === coach.id).userEdited, false);
  const priced = await ann.patch(`/api/shopping/brands/${coach.id}`, { tier: 2.5, status: "complete" });
  assert.equal(priced.body.brands.find((b) => b.id === coach.id).userEdited, true);
  assert.equal((await ann.patch(`/api/shopping/brands/${coach.id}`, { tier: 2.25 })).status, 400);

  // My order: saved, and the category switches to it.
  const top = saved.body.groups[0];
  const ids = saved.body.brands.filter((b) => b.groupId === top.id).map((b) => b.id).reverse();
  const ordered = await ann.put(`/api/shopping/groups/${top.id}/order`, { ids });
  assert.equal(ordered.body.category.sortMode, "custom");
  assert.deepEqual(ordered.body.brands.filter((b) => b.groupId === top.id).sort((a, b) => a.position - b.position).map((b) => b.id), ids);
});

test("applying a merge: adds, updates what's ticked, removes only what's ticked, keeps links and app edits", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const { preview } = (await ann.post("/api/shopping/read", { title: "Bags", notes: NOTES })).body;
  const saved = (await ann.post("/api/shopping/categories", {
    title: "Bags", notesText: NOTES, legend: preview.legend, groups: preview.groups.map((g) => g.name), brands: preview.brands
  })).body;
  const id = saved.category.id;
  const cuyana = saved.brands.find((b) => b.name === "Cuyana");
  await ann.patch(`/api/shopping/brands/${cuyana.id}`, { url: "https://cuyana.com", standout: "Classic tote" });

  const read = await ann.post("/api/shopping/read", { title: "Bags", notes: NOTES, categoryId: id });
  const { merge } = read.body;
  assert.ok(merge);
  const mansur = saved.brands.find((b) => b.name === "Mansur Gavriel");
  const coach = saved.brands.find((b) => b.name === "Coach");
  const applied = await ann.put(`/api/shopping/categories/${id}/notes`, {
    title: "Bags",
    notesText: NOTES,
    legend: read.body.preview.legend,
    groups: read.body.preview.groups.map((g) => g.name),
    brands: [
      { name: "Staud", group: "Extras", tier: null, tags: [], notes: "Staud", status: "no_details" },
      ...merge.changed.map((item) => item.update ? { ...item.next, id: item.id } : { id: item.id, update: false })
    ],
    removeIds: [coach.id]
  });
  assert.equal(applied.status, 200, applied.text);
  const names = applied.body.brands.map((b) => b.name);
  assert.ok(names.includes("Staud") && names.includes("Mansur Gavriel") && !names.includes("Coach"));
  const kept = applied.body.brands.find((b) => b.id === cuyana.id);
  assert.equal(kept.url, "https://cuyana.com/", "links are kept");
  assert.equal(kept.standout, "Classic tote", "an app edit stays unless its update is ticked");
  assert.equal(applied.body.brands.find((b) => b.id === mansur.id).status, "no_details");
});

test("Shopping is off for members until given, and nobody sees anyone else's categories", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const sam = await app.invited(ann, "sam");
  assert.equal((await sam.get("/api/shopping")).status, 404);
  assert.equal((await sam.get("/shopping")).status, 404);
  const { preview } = (await ann.post("/api/shopping/read", { title: "Bags", notes: NOTES })).body;
  const saved = (await ann.post("/api/shopping/categories", {
    title: "Bags", notesText: NOTES, legend: preview.legend, groups: preview.groups.map((g) => g.name), brands: preview.brands
  })).body;

  await giveEverything(ann, sam);
  assert.deepEqual((await sam.get("/api/shopping")).body.categories, []);
  assert.equal((await sam.get(`/api/shopping/categories/${saved.category.id}`)).status, 404);
  assert.deepEqual((await sam.get("/api/shopping/search?q=polene")).body.results, []);
  assert.equal((await sam.patch(`/api/shopping/brands/${saved.brands[0].id}`, { name: "Mine" })).status, 404);
  assert.equal((await sam.delete(`/api/shopping/categories/${saved.category.id}`)).status, 404);
  assert.equal((await sam.put(`/api/shopping/groups/${saved.groups[0].id}/order`, { ids: [] })).status, 404);
  assert.equal((await ann.get(`/api/shopping/categories/${saved.category.id}`)).body.brands.length, 7);
});
