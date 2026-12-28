const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/dragonvale/routes");
const { parseCsv, parseWikiDate, readSheet, transform, compareWithSheet } = require("../core/dragonvale-import");
const { today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");

const NOW = new Date("2026-12-18T17:00:00Z");

// A tiny wiki in the same layout as the real data files.
function fakeWiki() {
  const dragon = (Name, Elements, extra = {}) => ({ Name, Elements, Rarity: "Rare", Order: 0, Description: "flavour text", Goal: "more flavour", BuyPrice: 5, BuyCurrency: "Gems", ...extra });
  const primary = (Name) => dragon(Name, [Name], { Rarity: "Primary", BuyCurrency: "DragonCash", BuyPrice: 100 });
  const dragons = [
    primary("Plant"), primary("Fire"), primary("Earth"), primary("Cold"),
    dragon("Poison", ["Plant", "Fire"]),
    dragon("Lava", ["Earth", "Fire"]),
    dragon("Magma", ["Earth", "Fire", "Plant"]),
    dragon("Frostbite", ["Cold", "Fire"], { IsLimited: true }),
    dragon("Starlet", ["Plant", "Cold"], { IsLimited: true }),
    dragon("Oldie", ["Earth", "Cold"], { IsLimited: true }),
    dragon("Ghosty", ["Cold"], { IsLimited: true }),
    dragon("Riftling", ["Plant", "Rift"]),
    dragon("Riftwing", ["Fire", "Rift"]),
    dragon("Relic", ["Earth"]),
    dragon("Snowy", ["Cold", "Plant"], { IsLimited: true })
  ].map((entry, index) => ({ ...entry, Order: index + 1 }));
  const hint = (extra) => ({ BuyPrice: 2, BuyPriceType: "Gems", ...extra });
  return {
    Dragons: { dragons },
    BreedingHints: {
      breedingHints: {
        Poison: hint({ RequiredElements: ["Plant", "Fire"] }),
        Lava: hint({ RequiredElements: ["Earth", "Fire"] }),
        Magma: hint({ RequiredDragons: ["Poison", "Lava"] }),
        Frostbite: hint({ RequiredElements: ["Cold", "Fire"] }),
        Starlet: hint({ RequiredElements: ["Plant", "Cold"] }),
        Oldie: hint({ RequiredElements: ["Earth", "Cold"] }),
        Ghosty: hint({ RequiredElements: ["Cold", "Cold"] }),
        Riftling: hint({ RequiredElements: ["Plant", "Rift"], RiftAlignment: "Earth" }),
        Riftwing: hint({ RequiredElements: ["Fire", "Rift"], RequiredTraits: ["Dark"] }),
        Relic: { RequiredArtifacts: ["Old Shard", "Older Shard"] },
        Snowy: hint({ RequiredElements: ["Cold", "Plant"] })
      }
    },
    Limited: {
      dragons: { Starlet: { countdown: "December 31, 2026" } },
      islandThemes: {},
      decorations: {},
      events: {
        "Test Fest": {
          countdown: "January 6, 2027",
          dragons: {
            Frostbite: { Currency: "Tokens", Cost: 10 },
            Ghosty: { Currency: "Tokens", Cost: 10, Breedable: false },
            "First Snowy": { Currency: "Tokens", Cost: 10 },
            Unknownling: { Currency: "Tokens", Cost: 10 }
          },
          islands: {},
          islandThemes: {}
        }
      }
    },
    Dragonarium: {
      dragonarium: [
        { Collection: "Fire", Dragons: ["Fire", "Poison", "Lava", "Magma", "Frostbite", "Riftwing"], Tags: ["all", "elemental"] },
        { Collection: "Plant", Dragons: ["Plant", "Poison", "Starlet", "Riftling", "Snowy"], Tags: ["all", "elemental"] },
        { Collection: "Rift", Dragons: ["Riftling", "Riftwing"], Tags: ["all", "epic"] },
        { Collection: "Winter", Dragons: ["Cold", "Earth", "Frostbite", "Ghosty", "Oldie", "Relic", "Snowy"], Tags: ["all", "special"] }
      ]
    },
    BreedingOdds: {
      breedingOdds: {
        Lava: { breed: [0.05], clone: { single: { Normal: 0.01, Rift: 0.01 }, double: { Coop: 0.15 } } },
        Riftwing: { breed: [0.04, 0.01], clone: { single: { Rift: 0.01 }, double: {} } },
        Nobody: { breed: [0.02], clone: { single: {}, double: {} } },
        Poison: { breed: ["lots"], clone: {} }
      }
    }
  };
}

// The sheet differs on purpose: Magma missing from Fire, Bogus only in Plant.
const SHEET = [
  "Dragon,Section,Category",
  "Fire,Fire,Elemental", "Poison,Fire,Elemental", "Lava,Fire,Elemental", "Frostbite,Fire,Elemental", "Riftwing,Fire,Elemental",
  "Plant,Plant,Elemental", "Poison,Plant,Elemental", "Starlet,Plant,Elemental", "Bogus,Plant,Elemental", "Riftling,Plant,Elemental", "Snowy,Plant,Elemental",
  "Riftling,Rift,Epic", "Riftwing,Rift,Epic",
  "Cold,Winter,Special", "Earth,Winter,Special", "Frostbite,Winter,Special", "Ghosty,Winter,Special", "Oldie,Winter,Special", "Relic,Winter,Special", "Snowy,Winter,Special"
].join("\n");

function fakeFetch(state) {
  return async (url) => {
    state.requests += 1;
    if (state.down) throw new Error("offline");
    const params = new URL(url).searchParams;
    const titles = params.get("titles").split("|");
    let body;
    if (params.get("prop") === "revisions") {
      const name = /^Data:(.+)\.json$/.exec(titles[0])[1];
      body = { query: { pages: [{ title: titles[0], revisions: [{ timestamp: "2026-12-17T00:00:00Z", slots: { main: { content: JSON.stringify(state.wiki[name]) } } }] }] } };
    } else {
      // Every "<Name> Dragon" page exists except Relic's.
      body = { query: { pages: titles.map((title) => (title === "Relic Dragon" || !title.endsWith(" Dragon") ? { title, missing: true } : { title })) } };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sheetPath = path.join(dir, "sheet.csv");
  const fixesPath = path.join(dir, "fixes.json");
  fs.writeFileSync(sheetPath, SHEET);
  fs.writeFileSync(fixesPath, JSON.stringify({ names: { "First Snowy": "Snowy" } }));
  const sectionFixesPath = path.join(dir, "section-fixes.json");
  fs.writeFileSync(sectionFixesPath, JSON.stringify({ add: [{ dragon: "Lava", section: "Winter" }, { dragon: "Poison", section: "Fire" }, { dragon: "Nobody", section: "Fire" }] }));
  const wikiState = { wiki: fakeWiki(), requests: 0, down: false };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: current.time_zone };
    req.today = () => today(current.time_zone, NOW);
    next();
  });
  app.use("/api/dragonvale", createRouter({
    database,
    fetchImpl: fakeFetch(wikiState),
    wikiBase: "https://wiki.example",
    importOptions: { sheetPath, fixesPath, sectionFixesPath, pauseMs: 0 },
    checklistSheets: { configured: false }
  }));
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
  // Lets a test run another refresh at once (the 5-minute gap is tested separately).
  const allowRefresh = () => database.query("UPDATE dv_import_runs SET started_at = started_at - INTERVAL '1 hour'");
  return { database, user, call, wikiState, allowRefresh, switchUser: (next) => { current = next; } };
}

async function imported(t) {
  const ctx = await setup(t);
  const refresh = await ctx.call("POST", "/refresh");
  assert.equal(refresh.status, 200, JSON.stringify(refresh.body));
  const ids = new Map((await ctx.database.query("SELECT id::text AS id, name FROM dv_dragons")).rows.map((row) => [row.name, row.id]));
  return { ...ctx, refresh: refresh.body, ids };
}

const names = (list) => list.map((entry) => entry.name ?? entry.dragon.name);

test("parsers: quoted CSV, the sheet and wiki dates", () => {
  assert.deepEqual(parseCsv('a,"b, c",d\n"x ""y""",2,3\r\n'), [["a", "b, c", "d"], ['x "y"', "2", "3"]]);
  const sheet = readSheet("\uFEFFDragon,Section,Category\nAir,Air,Elemental\nWillow,Air,Elemental\nLove,Love,Special\n");
  assert.deepEqual([...sheet.keys()], ["Air", "Love"]);
  assert.deepEqual(sheet.get("Air"), { category: "elemental", dragons: ["Air", "Willow"] });
  assert.equal(parseWikiDate("January 6, 2027"), "2027-01-06");
  assert.equal(parseWikiDate("Soon"), null);
});

test("transform keeps facts only and reports mismatches instead of guessing", () => {
  const facts = transform(fakeWiki(), { nameFixes: new Map([["First Snowy", "Snowy"], ["Never Used", "Plant"]]) });
  const poison = facts.dragons.find((dragon) => dragon.name === "Poison");
  assert.equal(JSON.stringify(facts).includes("flavour"), false, "no descriptions or goals");
  assert.equal("BuyPrice" in poison || "buy_price" in poison, false);
  assert.deepEqual(facts.report.unmatchedNames, [{ name: "Unknownling", where: "event “Test Fest”" }]);
  assert.deepEqual(facts.report.nameFixesApplied, [{ from: "First Snowy", to: "Snowy" }]);
  assert.deepEqual(facts.report.nameFixesUnused, ["Never Used"]);
  const sheetCheck = compareWithSheet(facts.sections, readSheet(SHEET));
  assert.deepEqual(sheetCheck.sections, [
    { section: "Fire", onlyInSheet: [], onlyInWiki: ["Magma"], orderDiffers: false },
    { section: "Plant", onlyInSheet: ["Bogus"], onlyInWiki: [], orderDiffers: false }
  ]);
  assert.equal(sheetCheck.sectionOrderDiffers, false);
});

test("import stores the shared facts, links wiki pages and reports differences", async (t) => {
  const { refresh, database, call, wikiState, allowRefresh, ids } = await imported(t);
  assert.equal(refresh.source, "wiki");
  assert.deepEqual(refresh.report.counts, { dragons: 15, sections: 4, sectionEntries: 21, hints: 11, limited: 1, events: 1, eventDragons: 4, odds: 2 });
  // Odds: names the wiki has no dragon for, and entries that aren't odds, are reported, not guessed.
  assert.deepEqual([refresh.report.oddsWithoutDragon, refresh.report.oddsInvalid], [["Nobody"], ["Poison"]]);
  const stored = await database.query("SELECT d.name, o.breed::text, o.clone_single FROM dv_breeding_odds o JOIN dv_dragons d ON d.id = o.dragon_id ORDER BY d.name");
  assert.deepEqual(stored.rows, [
    { name: "Lava", breed: "{0.05}", clone_single: { Normal: 0.01, Rift: 0.01 } },
    { name: "Riftwing", breed: "{0.04,0.01}", clone_single: { Rift: 0.01 } }
  ]);
  // Reviewed section fixes: added, already on the wiki, or not matched.
  assert.deepEqual(refresh.report.sectionFixes, {
    applied: [{ dragon: "Lava", section: "Winter" }],
    alreadyOnWiki: [{ dragon: "Poison", section: "Fire" }],
    unknown: [{ dragon: "Nobody", section: "Fire" }]
  });
  // Winter: the section fix added Lava, which the test sheet doesn't list.
  assert.deepEqual(refresh.report.sheet.sections.map((entry) => entry.section), ["Fire", "Plant", "Winter"]);
  assert.deepEqual(refresh.report.unmatchedNames.map((entry) => entry.name), ["Unknownling"]);
  assert.deepEqual(refresh.report.wikiPages.missing, ["Relic"]);

  // Shared tables have no user_id; descriptions were never stored.
  const columns = await database.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('dv_dragons','dv_sections','dv_breeding_hints','dv_events','dv_limited') AND column_name IN ('user_id','description','goal')"
  );
  assert.deepEqual(columns.rows, []);
  const sections = await call("GET", "/sections");
  assert.deepEqual(sections.body.sections.map((section) => [section.name, section.category, section.total]),
    [["Fire", "elemental", 6], ["Plant", "elemental", 5], ["Rift", "epic", 2], ["Winter", "special", 8]]);
  const detail = await call("GET", `/dragons/${ids.get("Poison")}`);
  assert.equal(detail.body.dragon.wikiUrl, "https://wiki.example/wiki/Poison_Dragon");

  // The 5-minute gap between refreshes.
  assert.equal((await call("POST", "/refresh")).status, 429);

  // A refresh keeps ids (so owned rows survive) and marks dragons that left the wiki.
  await call("PUT", `/owned/${ids.get("Oldie")}`, { owned: true });
  wikiState.wiki.Dragons.dragons = wikiState.wiki.Dragons.dragons.filter((dragon) => dragon.Name !== "Oldie");
  wikiState.wiki.Dragonarium.dragonarium[3].Dragons = wikiState.wiki.Dragonarium.dragonarium[3].Dragons.filter((name) => name !== "Oldie");
  delete wikiState.wiki.BreedingHints.breedingHints.Oldie;
  await allowRefresh();
  const requestsBefore = wikiState.requests;
  const second = await call("POST", "/refresh");
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.report.noLongerOnWiki, ["Oldie"]);
  // Only the page that wasn't found before is checked again.
  assert.equal(wikiState.requests - requestsBefore, 5 + 1); // 4 data files + odds, then the one page
  const again = new Map((await database.query("SELECT id::text AS id, name, in_wiki FROM dv_dragons")).rows.map((row) => [row.name, row]));
  assert.equal(again.get("Poison").id, ids.get("Poison"));
  assert.equal(again.get("Oldie").in_wiki, false);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM dv_owned")).rows[0].n, 1);
});

test("when the wiki is down: seeds from the sheet only if nothing was imported, else changes nothing", async (t) => {
  const { call, wikiState, database, allowRefresh } = await setup(t);
  wikiState.down = true;
  const seeded = await call("POST", "/refresh");
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.source, "csv");
  const sections = await call("GET", "/sections");
  assert.deepEqual(sections.body.sections.map((section) => [section.name, section.total]), [["Fire", 5], ["Plant", 6], ["Rift", 2], ["Winter", 7]]);

  wikiState.down = false;
  await allowRefresh();
  assert.equal((await call("POST", "/refresh")).status, 200);
  wikiState.down = true;
  await allowRefresh();
  const failed = await call("POST", "/refresh");
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /Nothing was changed/);
  // Bogus came from the sheet seed; the wiki import marks it as not on the wiki.
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM dv_dragons WHERE in_wiki")).rows[0].n, 15);
  assert.equal((await database.query("SELECT in_wiki FROM dv_dragons WHERE name = 'Bogus'")).rows[0].in_wiki, false);
});

test("availability with no event, a wiki event and a typed event", async (t) => {
  const { call, ids } = await imported(t);
  const states = async () => {
    const winter = (await call("GET", "/sections")).body.sections.find((section) => section.name === "Winter");
    const fire = (await call("GET", "/sections")).body.sections.find((section) => section.name === "Fire");
    const all = [...(await call("GET", `/sections/${winter.id}`)).body.dragons, ...(await call("GET", `/sections/${fire.id}`)).body.dragons];
    return Object.fromEntries(all.map((dragon) => [dragon.name, dragon.availability.state]));
  };
  // No event: Frostbite and Ghosty are event dragons, so unavailable; Starlet is on sale until Dec 31.
  let now = await states();
  assert.equal(now.Fire, "available");
  assert.equal(now.Frostbite, "unavailable");
  assert.equal(now.Oldie, "unavailable");
  assert.equal((await call("GET", `/dragons/${ids.get("Starlet")}`)).body.dragon.availability.state, "available");
  const noEvent = await call("GET", "/available");
  assert.equal(noEvent.body.dragons.some((dragon) => dragon.name === "Frostbite"), false);

  const settings = await call("GET", "/settings");
  assert.deepEqual(settings.body.events.map((event) => [event.name, event.endsOn, event.isCurrent]), [["Test Fest", "2027-01-06", true]]);
  await call("PUT", "/event", { eventId: settings.body.events[0].id });
  now = await states();
  assert.equal(now.Frostbite, "available");
  assert.equal(now.Ghosty, "available");
  assert.equal(now.Oldie, "unavailable");
  const withEvent = await call("GET", "/available");
  assert.equal(names(withEvent.body.dragons)[0], "Frostbite"); // event dragons first
  assert.equal(names(withEvent.body.dragons).includes("Ghosty"), false); // in the event but not breedable
  assert.equal(names(withEvent.body.dragons).includes("Snowy"), true); // matched through the reviewed name fix

  // A typed name matching a wiki event uses that event; any other typed name makes limited dragons unsure.
  assert.equal((await call("PUT", "/event", { name: "test fest" })).body.event.custom, false);
  assert.deepEqual((await call("PUT", "/event", { name: "Mystery Week" })).body.event, { id: null, name: "Mystery Week", custom: true, endsOn: null });
  now = await states();
  assert.equal(now.Frostbite, "unsure");
  assert.equal(now.Oldie, "unsure");
  assert.equal(now.Fire, "available");
  assert.equal((await call("PUT", "/event", { none: true })).body.event, null);
  assert.equal((await call("PUT", "/event", {})).status, 400);
});

test("owned toggling, counts, filters and search", async (t) => {
  const { call, ids, database, switchUser } = await imported(t);
  const fire = (await call("GET", "/sections")).body.sections.find((section) => section.name === "Fire");
  assert.equal((await call("PUT", `/owned/${ids.get("Poison")}`, { owned: true })).body.owned, true);
  await call("PUT", `/owned/${ids.get("Poison")}`, { owned: true }); // twice is fine
  await call("PUT", `/owned/${ids.get("Lava")}`, { owned: true });
  await call("PUT", `/owned/${ids.get("Lava")}`, { owned: false }); // the Undo toast does this
  const sections = (await call("GET", "/sections")).body.sections;
  assert.deepEqual(sections.map((section) => [section.name, section.owned]), [["Fire", 1], ["Plant", 1], ["Rift", 0], ["Winter", 0]]);
  assert.deepEqual(names((await call("GET", `/sections/${fire.id}?filter=owned`)).body.dragons), ["Poison"]);
  assert.deepEqual(names((await call("GET", `/sections/${fire.id}?filter=missing`)).body.dragons), ["Fire", "Frostbite", "Lava", "Magma", "Riftwing"]); // A to Z
  // Poison is in two sections but counts once.
  assert.deepEqual((await call("GET", "/sections")).body.dragons, { total: 15, owned: 1 });
  assert.deepEqual((await call("GET", "/sections?category=epic")).body.sections.map((section) => section.name), ["Rift"]);
  assert.deepEqual((await call("GET", "/sections?category=epic")).body.dragons, { total: 2, owned: 0 });
  const search = await call("GET", "/dragons?q=rift");
  assert.deepEqual(names(search.body.dragons), ["Riftling", "Riftwing"]);
  assert.deepEqual(search.body.dragons[0].sections, ["Plant", "Rift"]);
  assert.deepEqual(names((await call("GET", "/dragons?q=o&filter=owned")).body.dragons), ["Poison"]);
  assert.deepEqual(names((await call("GET", "/dragons?q=%25")).body.dragons), []);
  const home = (await call("GET", "/home")).body;
  assert.equal(home.owned, 1);
  assert.equal(home.total, 15);
  assert.equal((await call("PUT", `/owned/${ids.get("Poison")}`, { owned: "yes" })).status, 400);
  assert.equal((await call("PUT", "/owned/999999", { owned: true })).status, 404);

  // Detail: prev / next inside the section you came from.
  const detail = (await call("GET", `/dragons/${ids.get("Lava")}?section=${fire.id}`)).body;
  // Fire, Frostbite, Lava, Magma, Poison, Riftwing (A to Z).
  assert.deepEqual([detail.nav.prev.name, detail.nav.next.name, detail.nav.index, detail.nav.total], ["Frostbite", "Magma", 2, 6]);
  assert.deepEqual(detail.combo.lines, ["Elements between the parents: Earth and Fire."]);
  // Odds model: the chance is the same for every pair (the wiki's rule), so the tighter
  // pool wins first: Fire + Earth (nothing extra) beats Poison (owned, but adds Plant).
  assert.deepEqual(detail.combo.suggestion.parents.map((parent) => [parent.name, parent.owned, parent.buyable]), [["Fire", false, true], ["Earth", false, true]]);
  // …and the best pair with what you own is shown next to it when there is one (none here: Earth isn't owned).

  // Another user sees none of it.
  switchUser(await createUser(database, { username: "someone-else" }));
  assert.equal((await call("GET", "/home")).body.owned, 0);
});

test("breeding list: event combos first, permanent below, only permanent with no event", async (t) => {
  const { call, ids } = await imported(t);
  const event = (await call("GET", "/settings")).body.events[0];
  await call("PUT", "/event", { eventId: event.id });
  const frost = await call("POST", "/breeding", { dragonId: ids.get("Frostbite") });
  assert.equal(frost.status, 201);
  assert.deepEqual([frost.body.kind, frost.body.eventName], ["event", "Test Fest"]);
  // A permanent dragon added during the event stays permanent.
  const lava = await call("POST", "/breeding", { dragonId: ids.get("Lava") });
  assert.equal(lava.body.kind, "permanent");
  const typed = await call("POST", "/breeding", { dragonId: ids.get("Poison"), parentA: " Plant ", parentB: "Fire" });
  assert.equal(typed.status, 201);
  assert.equal((await call("POST", "/breeding", { dragonId: ids.get("Lava") })).status, 409);

  let list = (await call("GET", "/breeding")).body;
  assert.deepEqual(names(list.eventCombos), ["Frostbite"]);
  assert.deepEqual(names(list.permanentCombos), ["Lava", "Poison"]);
  assert.deepEqual([list.permanentCombos[0].parentA, list.permanentCombos[0].parentB], ["Fire", "Earth"]); // looked up when added
  assert.deepEqual([list.permanentCombos[1].parentA, list.permanentCombos[1].parentB], ["Plant", "Fire"]);
  // Fire + Cold are opposite primaries and can't breed (wiki Breeding Rules): an opposite
  // dragon takes the primary plus a hybrid with the other element.
  assert.deepEqual([list.eventCombos[0].parentA, list.eventCombos[0].parentB], ["Cold", "Riftwing"]);

  await call("PUT", "/event", { none: true });
  list = (await call("GET", "/breeding")).body;
  assert.deepEqual(list.eventCombos, []);
  assert.deepEqual(names(list.permanentCombos), ["Lava", "Poison"]);
  assert.deepEqual(names(list.otherEventCombos), ["Frostbite"]); // kept, not shown with the list

  const edited = await call("PATCH", `/breeding/${list.permanentCombos[0].id}`, { parentA: "Magma", parentB: "" });
  assert.deepEqual([edited.body.permanentCombos[0].parentA, edited.body.permanentCombos[0].parentB], ["Magma", null]);
  assert.equal((await call("DELETE", `/breeding/${list.permanentCombos[1].id}`)).body.permanentCombos.length, 1);
});

test("got it: moves to owned when leaving the page, and undo puts it back", async (t) => {
  const { call, ids, database } = await imported(t);
  await call("PUT", `/owned/${ids.get("Lava")}`, { owned: true }); // owned before: undo must keep it
  await call("POST", "/breeding", { dragonId: ids.get("Poison") });
  await call("POST", "/breeding", { dragonId: ids.get("Lava") });
  await call("POST", "/breeding", { dragonId: ids.get("Magma") });
  let list = (await call("GET", "/breeding")).body;
  const byName = Object.fromEntries(list.permanentCombos.map((entry) => [entry.dragon.name, entry]));
  assert.deepEqual((await call("PATCH", `/breeding/${byName.Poison.id}`, { gotIt: true })).body, { ok: true });
  await call("PATCH", `/breeding/${byName.Lava.id}`, { gotIt: true });
  await call("PATCH", `/breeding/${byName.Magma.id}`, { gotIt: true });
  await call("PATCH", `/breeding/${byName.Magma.id}`, { gotIt: false }); // changed my mind before leaving

  // Still on the page: nothing moved yet.
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM dv_owned")).rows[0].n, 1);
  assert.deepEqual((await call("POST", "/breeding/commit")).body, { moved: 2 });
  assert.deepEqual((await call("POST", "/breeding/commit")).body, { moved: 0 });
  const owned = async () => (await database.query("SELECT d.name FROM dv_owned o JOIN dv_dragons d ON d.id = o.dragon_id ORDER BY d.name")).rows.map((row) => row.name);
  assert.deepEqual(await owned(), ["Lava", "Poison"]);
  list = (await call("GET", "/breeding")).body;
  assert.deepEqual(names(list.permanentCombos), ["Magma"]);
  assert.deepEqual(names(list.recentlyMoved).sort(), ["Lava", "Poison"]);

  const moved = Object.fromEntries(list.recentlyMoved.map((entry) => [entry.dragon.name, entry]));
  const undone = await call("POST", `/breeding/${moved.Poison.id}/undo`);
  assert.deepEqual(names(undone.body.permanentCombos), ["Poison", "Magma"]);
  assert.equal(undone.body.permanentCombos[0].gotIt, false);
  await call("POST", `/breeding/${moved.Lava.id}/undo`);
  assert.deepEqual(await owned(), ["Lava"]); // Poison un-owned; Lava was owned before
  assert.equal((await call("POST", `/breeding/${moved.Lava.id}/undo`)).status, 404);
});

test("two parents: the wiki's Breeding Sandbox rules; the named child first; impossible pairs get nothing", async (t) => {
  const { call } = await imported(t);
  const pair = await call("GET", "/children?a=poison&b=Lava");
  assert.equal(pair.status, 200, JSON.stringify(pair.body));
  assert.deepEqual(names(pair.body.parents), ["Poison", "Lava"]);
  assert.deepEqual(names(pair.body.exact), ["Magma"]);
  // Primaries only hatch from a parent, so two hybrids make none; Riftling needs the
  // Rift cave; Riftwing needs a Dark trait (parents here have none), so it isn't listed.
  assert.deepEqual(names(pair.body.possible), ["Poison", "Lava", "Riftling"]);
  assert.equal(pair.body.possibleTotal, 3);
  const riftling = pair.body.possible.find((entry) => entry.name === "Riftling");
  assert.equal(riftling.cave, "Rift");
  assert.deepEqual(riftling.notes, ["Earth alignment only"]);
  // The wiki's odds are an estimate, labelled as such.
  assert.equal(pair.body.possible.find((entry) => entry.name === "Lava").percent, "1%");
  assert.match(pair.body.assumptions, /Parent level/);
  assert.equal(pair.body.cannotBreed, false);

  // Two opposite primaries can't breed at all.
  const fireCold = await call("GET", "/children?a=Fire&b=Cold");
  assert.equal(fireCold.status, 200);
  assert.equal(fireCold.body.cannotBreed, true);
  assert.deepEqual([fireCold.body.exact, fireCold.body.possible, fireCold.body.exactNotNow], [[], [], []]);

  // Frostbite is an event dragon: not offered with no event set; first while it's on.
  assert.deepEqual(names((await call("GET", "/children?a=Poison&b=Cold")).body.possible), ["Starlet", "Cold", "Poison", "Riftling"]);
  await call("PUT", "/event", { name: "Test Fest" });
  assert.deepEqual(names((await call("GET", "/children?a=Poison&b=Cold")).body.possible), ["Frostbite", "Snowy", "Starlet", "Cold", "Poison", "Riftling"]);
  assert.equal((await call("GET", "/children?a=Fire&b=Cold")).body.cannotBreed, true, "an event doesn't change that");

  await call("POST", "/breeding", { dragonId: pair.body.exact[0].id, parentA: "Poison", parentB: "Lava" });
  assert.equal((await call("GET", "/children?a=Lava&b=Poison")).body.exact[0].onList, true);
  assert.equal((await call("GET", "/children?a=Poison&b=Nobody")).status, 404);
  assert.equal((await call("GET", "/children?a=Poison")).status, 400);
});

test("rift breeding lists rift-only dragons with their alignment and requirements", async (t) => {
  const { call } = await imported(t);
  const board = (await call("GET", "/rift")).body;
  assert.deepEqual(board.cards.map((card) => [card.name, card.alignment, card.requirement, card.status]), [
    ["Riftling", "Earth", "Plant", "missing2"],
    ["Riftwing", null, "Fire · at least one Dark trait", "missing2"]
  ]);
  assert.deepEqual(board.alignments, ["Earth"]);
  assert.equal(board.inventory, 0);
  // The Rift element comes from breeding in the Rift, not from a parent.
  const detail = (await call("GET", `/dragons/${board.cards[0].id}`)).body;
  assert.deepEqual(detail.combo.lines, ["Bred in the Rift.", "Elements between the parents: Plant.", "Rift alignment: Earth."]);
});

test("pathways build a tree down to owned or buyable dragons and add the whole path in order", async (t) => {
  const { call, ids } = await imported(t);
  const path = (await call("GET", `/pathway/${ids.get("Magma")}`)).body;
  assert.equal(path.complete, true);
  assert.deepEqual([path.tree.name, path.tree.status, names(path.tree.parents)], ["Magma", "breed", ["Poison", "Lava"]]);
  assert.deepEqual(path.tree.parents[0].parents.map((node) => [node.name, node.status]), [["Plant", "buy"], ["Fire", "buy"]]);
  assert.deepEqual(path.steps.map((step) => [step.name, step.parents]), [["Poison", ["Plant", "Fire"]], ["Lava", ["Fire", "Earth"]], ["Magma", ["Poison", "Lava"]]]);

  // Owning Poison shortens the path.
  await call("PUT", `/owned/${ids.get("Poison")}`, { owned: true });
  const shorter = (await call("GET", `/pathway/${ids.get("Magma")}`)).body;
  assert.equal(shorter.tree.parents[0].status, "owned");
  assert.deepEqual(names(shorter.steps), ["Lava", "Magma"]);

  await call("POST", "/breeding", { dragonId: ids.get("Lava") });
  const added = await call("POST", `/pathway/${ids.get("Magma")}/add`);
  assert.equal(added.status, 201);
  assert.deepEqual(added.body, { added: ["Magma"], skipped: ["Lava"] });
  const list = (await call("GET", "/breeding")).body.permanentCombos;
  assert.deepEqual(list.map((entry) => [entry.dragon.name, entry.parentA, entry.parentB, entry.pathStep]), [["Lava", "Fire", "Earth", null], ["Magma", "Poison", "Lava", 2]]);

  // Something that isn't bred can't be added as a path.
  const relic = (await call("GET", `/pathway/${ids.get("Relic")}`)).body;
  assert.deepEqual([relic.tree.status, relic.complete], ["special", false]);
  assert.equal((await call("POST", `/pathway/${ids.get("Relic")}/add`)).status, 409);
  // Owning everything needed: nothing to add.
  await call("PUT", `/owned/${ids.get("Lava")}`, { owned: true });
  await call("PUT", `/owned/${ids.get("Poison")}`, { owned: true });
  assert.deepEqual(names((await call("GET", `/pathway/${ids.get("Magma")}`)).body.steps), ["Magma"]);
});

test("a rift dragon the database doesn't have is looked up on the wiki and imported; no wiki entry = unable to save", async (t) => {
  const { call, database, wikiState } = await setup(t);
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM dv_dragons")).rows[0].n, 0);
  const saved = await call("POST", "/rift/mine", { name: "riftling dragon", trait: null });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal(saved.body.added.name, "Riftling");
  assert.ok((await database.query("SELECT COUNT(*)::int AS n FROM dv_dragons")).rows[0].n > 1, "the wiki import brought in its facts");

  const before = wikiState.requests;
  const missing = await call("POST", "/rift/mine", { name: "Nobodyling" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "Unable to save: the DragonVale wiki has no dragon called “Nobodyling”.");
  // Asked again soon: no second wiki request.
  assert.equal((await call("POST", "/rift/mine", { name: "nobodyling" })).status, 404);
  assert.equal(wikiState.requests, before + 1);

  wikiState.down = true;
  const down = await call("POST", "/rift/mine", { name: "Someoneling" });
  assert.equal(down.status, 424);
  assert.match(down.body.error, /^Unable to save: the DragonVale wiki couldn't be reached/);
});

test("favorites: a star pins a dragon to the top of its section and has its own filter", async (t) => {
  const { call, ids } = await imported(t);
  const fire = (await call("GET", "/sections")).body.sections.find((section) => section.name === "Fire");
  await call("PUT", `/favorites/${ids.get("Riftwing")}`, { favorite: true });
  const all = (await call("GET", `/sections/${fire.id}`)).body.dragons;
  assert.deepEqual([all[0].name, all[0].favorite], ["Riftwing", true]);
  assert.deepEqual(names((await call("GET", `/sections/${fire.id}?filter=favorites`)).body.dragons), ["Riftwing"]);
  assert.deepEqual(names((await call("GET", "/dragons?q=rift&filter=favorites")).body.dragons), ["Riftwing"]);
  assert.deepEqual(names((await call("GET", "/dragons?filter=favorites")).body.dragons), ["Riftwing"], "no search text: every favorite");
  assert.equal((await call("GET", "/dragons?filter=all")).body.dragons.length, 0, "no search text, not favorites: nothing");
  await call("PUT", `/favorites/${ids.get("Riftwing")}`, { favorite: false });
  assert.equal((await call("GET", `/sections/${fire.id}?filter=favorites`)).body.dragons.length, 0);
  assert.equal((await call("PUT", `/favorites/${ids.get("Riftwing")}`, { favorite: "yes" })).status, 400);
});

test("odds: best pair and best with what you own (refreshed when owned dragons change), and a pair's outcomes", async (t) => {
  const { call, ids } = await imported(t);
  const pairNames = (pair) => pair && pair.parents.map((parent) => parent.name).sort();
  let odds = (await call("GET", `/dragons/${ids.get("Lava")}`)).body.combo.odds;
  assert.deepEqual(pairNames(odds.best), ["Earth", "Fire"]);
  assert.equal(odds.bestOwned, null);
  assert.match(odds.assumptions, /Parent level/);
  // Owning Poison and Earth: a pair you own now exists, shown next to the (still tighter) best one.
  await call("PUT", `/owned/${ids.get("Poison")}`, { owned: true });
  await call("PUT", `/owned/${ids.get("Earth")}`, { owned: true });
  odds = (await call("GET", `/dragons/${ids.get("Lava")}`)).body.combo.odds;
  assert.deepEqual(pairNames(odds.best), ["Earth", "Fire"]);
  assert.deepEqual(pairNames(odds.bestOwned), ["Earth", "Poison"]);

  const out = (await call("GET", `/outcomes?a=${ids.get("Fire")}&b=${ids.get("Earth")}&target=${ids.get("Lava")}`)).body;
  assert.equal(out.cave, "Normal");
  assert.equal(out.target.possible, true);
  assert.deepEqual([out.target.chance, out.target.percent], [0.05, "5%"]);
  assert.deepEqual(out.results.map((item) => [item.name, item.percent]), [["Lava", "5%"]]);
  assert.deepEqual(out.noOdds.map((item) => item.name).sort(), ["Earth", "Fire"]);
  assert.equal((await call("GET", `/outcomes?a=${ids.get("Fire")}&b=${ids.get("Cold")}`)).body.noOdds.length, 0, "opposite primaries: nothing");
  assert.equal((await call("GET", "/outcomes?a=999999&b=1")).status, 404);
});
