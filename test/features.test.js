// Features: the registry (core/features.js) and who has what (core/feature-access.js).
// A person can never reach a feature that's off for them, through any API route or
// page; the bottom bar is exactly 3 sections that are on; presets, Copy from, hiding,
// the registry driving nav and Connections, migration 030 and the scaffold script.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  CHOOSABLE, CONNECTION_KINDS, FEATURES, OAUTH_KINDS, PINNABLE, SECTIONS, apiFeature, featuresNeeding, pageFeature, publicRegistry
} = require("../core/features");
const { checkNav, computeAccess, fillNav } = require("../core/feature-access");
const { KINDS } = require("../core/connections");
const { FEATURES: CLAUDE_COUNTERS } = require("../core/claude-usage");
const { EVERYTHING, giveEverything, sections, start } = require("./helpers/app");

const ROOT = path.join(__dirname, "..");
const ids = (list) => list.map((feature) => feature.id);

// ---- The registry ----

test("registry: unique ids, parents first, real views and routers, known connections and Claude counters", () => {
  const all = ids(FEATURES);
  assert.equal(new Set(all).size, all.length);
  const seen = new Set();
  for (const feature of FEATURES) {
    assert.match(feature.id, /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)?$/);
    assert.ok(feature.title && feature.icon && feature.description, `${feature.id} needs a title, icon and description`);
    if (feature.parent) {
      assert.ok(seen.has(feature.parent), `${feature.id}: its section must come first`);
      assert.ok(!feature.module && !feature.route, `${feature.id}: a part has no folder or route`);
    } else {
      assert.ok(fs.existsSync(path.join(ROOT, "public", "sections", feature.id, "view.js")), `${feature.id} needs a view`);
      if (feature.module) assert.equal(typeof require(path.join(ROOT, "sections", feature.module)).createRouter({ database: null }), "function");
    }
    for (const kind of feature.connections || []) assert.ok(OAUTH_KINDS.includes(kind) || KINDS.includes(kind), `${feature.id}: ${kind}`);
    for (const counter of feature.claude || []) assert.ok(CLAUDE_COUNTERS[counter], `${feature.id}: ${counter}`);
    if (feature.setup) assert.ok(feature.connections.includes(feature.setup.kind));
    seen.add(feature.id);
  }
  assert.ok(!all.includes("more"), "'more' is the More tab");
  assert.deepEqual([...CONNECTION_KINDS].sort(), [...KINDS, ...OAUTH_KINDS].sort(), "every connection belongs to a feature");
  // No two parts of a section claim the same API path.
  for (const section of SECTIONS) {
    const claimed = FEATURES.filter((f) => f.parent === section.id).flatMap((f) => f.api || []);
    assert.equal(new Set(claimed).size, claimed.length, `${section.id} API paths`);
  }
  // Every existing feature from the request is in the list.
  for (const id of ["home", "school.deadlines", "school.brightspace", "school.calendar", "school.syllabus", "school.email",
    "workouts.quick", "workouts.manual", "workouts.garmin", "cooking.grocery", "cooking.sometimes", "cooking.board", "triathlon",
    "dragonvale.dragonarium", "dragonvale.breeding", "dragonvale.rift", "dragonvale.pathways", "dragonvale.available",
    "dragonvale.checklist", "work.contacts", "work.applications", "work.resumes", "ideas"]) assert.ok(all.includes(id), id);
  // The browser gets no server internals.
  for (const entry of publicRegistry()) assert.equal(entry.module, undefined);
  assert.equal(publicRegistry().find((f) => f.id === "home").path, "/");
});

test("registry: every API route of every section belongs to a feature, and page paths map to their part", () => {
  for (const section of sections) {
    const router = section.createRouter({ database: null });
    for (const layer of router.stack) {
      if (!layer.route) continue;
      const segment = layer.route.path.split("/")[1] || "";
      const part = apiFeature(section.id, segment);
      // A path no part claims is the section's own (its base).
      if (part) assert.equal(part.parent, section.id);
    }
  }
  assert.equal(pageFeature("/workouts/log/3").part.id, "workouts.manual");
  assert.equal(pageFeature("/dragonvale/rift/mine").part.id, "dragonvale.rift");
  assert.equal(pageFeature("/settings/courses").section.id, "school");
  assert.equal(pageFeature("/work/notes/2").part.id, "work.contacts");
  assert.equal(pageFeature("/dragonvale").part, null);
  assert.equal(pageFeature("/nope"), null);
});

test("access rules: owners default to everything; parts need their section; base parts follow it; hidden hides", () => {
  const owner = computeAccess({ role: "owner" });
  for (const feature of FEATURES) assert.ok(owner.on.has(feature.id), feature.id);
  assert.deepEqual(owner.nav, ["school", "workouts", "cooking"], "today's bar");

  const member = computeAccess({ role: "member" });
  assert.deepEqual([...member.on].sort(), ["home", "settings"]);
  assert.deepEqual(member.nav, []);

  const rows = new Map([
    ["school", { granted: true }], ["school.syllabus", { granted: true }],
    ["workouts.garmin", { granted: true }], // no Workouts: no Garmin
    ["ideas", { granted: true, hidden: true }]
  ]);
  const some = computeAccess({ role: "member" }, { rows });
  assert.ok(some.on.has("school.deadlines"), "a base part comes with its section");
  assert.ok(some.on.has("school.syllabus"));
  assert.ok(!some.granted.has("workouts.garmin"));
  assert.ok(some.granted.has("ideas") && !some.on.has("ideas") && some.hidden.has("ideas"));
  assert.deepEqual(some.nav, ["school"], "fewer than 3 sections: all of them");

  const ownerHidden = computeAccess({ role: "owner" }, { rows: new Map([["school", { granted: null, hidden: true }]]) });
  assert.ok(!ownerHidden.on.has("school.calendar"), "a hidden section hides its parts");
});

test("bottom bar rules: exactly 3 when there are 3 or more, all of them under 3, no repeats, only sections that are on", () => {
  const on = ["school", "workouts", "cooking", "ideas"];
  assert.deepEqual(checkNav(["ideas", "school", "cooking"], on), ["ideas", "school", "cooking"]);
  for (const bad of [["school", "workouts"], ["school", "workouts", "cooking", "ideas"], ["school", "school", "ideas"],
    ["home", "school", "ideas"], ["more", "school", "ideas"], ["school", "workouts", "work"], ["school", "workouts", "settings"]]) {
    assert.throws(() => checkNav(bad, on), (error) => error.status === 400, bad.join());
  }
  assert.deepEqual(checkNav(["ideas", "school"], ["school", "ideas"]), ["ideas", "school"]);
  assert.throws(() => checkNav(["ideas"], ["school", "ideas"]), /all 2/);
  assert.deepEqual(checkNav([], []), []);
  assert.deepEqual(fillNav(["work", "ideas"], ["school", "ideas", "work", "triathlon"]), ["work", "ideas", "school"]);
  assert.deepEqual(fillNav(["cooking"], ["school"]), ["school"], "a pinned section that's off is replaced");
  assert.ok(PINNABLE.every((f) => !f.system));
});

// ---- Through the app ----

// Every route of every section, with :params filled in.
function concreteRoutes() {
  const out = [];
  for (const section of sections) {
    const router = section.createRouter({ database: null });
    for (const layer of router.stack) {
      if (!layer.route) continue;
      for (const method of Object.keys(layer.route.methods)) {
        out.push({
          method: method.toUpperCase(),
          url: `/api/${section.id}${layer.route.path.replace(/:[A-Za-z]+/g, "1")}`,
          section: section.id,
          part: apiFeature(section.id, layer.route.path.split("/")[1] || "")?.id || null
        });
      }
    }
  }
  return out;
}

const PAGES = [
  ["/school", "school"], ["/settings/courses", "school"], ["/workouts", "workouts"], ["/workouts/log", "workouts.manual"],
  ["/cooking", "cooking"], ["/triathlon", "triathlon"], ["/dragonvale", "dragonvale"], ["/dragonvale/breeding", "dragonvale.breeding"],
  ["/dragonvale/rift/mine", "dragonvale.rift"], ["/dragonvale/pathways/4", "dragonvale.pathways"], ["/work", "work"],
  ["/work/contacts/2", "work.contacts"], ["/work/resumes", "work.resumes"], ["/ideas", "ideas"], ["/admin", "admin"]
];

test("a feature that's off answers 404 on every one of its API routes and pages; one that's on doesn't", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  // Sam mustn't log himself out or delete his account mid-sweep.
  const skip = new Set(["POST /api/settings/account/logout-everywhere", "POST /api/settings/account/delete"]);
  const routes = concreteRoutes().filter((route) => !skip.has(`${route.method} ${route.url}`));

  async function expectAccess(label) {
    const { features } = (await sam.get("/api/session")).body;
    const on = new Set(features);
    for (const route of routes) {
      const allowed = on.has(route.section) && (!route.part || on.has(route.part));
      const response = await sam.request(route.method, route.url, {});
      if (!allowed) assert.equal(response.status, 404, `${label}: ${route.method} ${route.url} should be 404`);
      else if (response.status === 404) assert.notEqual(response.body?.error, "Not found.", `${label}: ${route.method} ${route.url} is on but got the gate's 404`);
    }
    for (const [page, id] of PAGES) {
      const allowed = on.has(id) && on.has(id.split(".")[0]);
      assert.equal((await sam.get(page)).status, allowed ? 200 : 404, `${label}: page ${page}`);
    }
    // Google sign-in is shared by every feature that uses Google (School's calendar, Meal plan).
    const google = featuresNeeding("google_calendar").some((id) => on.has(id) && on.has(id.split(".")[0]));
    const googleStatus = await sam.get("/api/school/google/status");
    if (google) assert.notEqual(googleStatus.status, 404, `${label}: Google sign-in should be on`);
    else assert.equal(googleStatus.status, 404, `${label}: Google sign-in should be off`);
    // Ideas share Home's table but are their own feature.
    assert.equal((await sam.get("/api/home/todos?list=ideas")).status, on.has("ideas") ? 200 : 404, `${label}: ideas`);
    assert.equal((await sam.post("/api/home/todos", { list: "ideas", title: "x" })).status, on.has("ideas") ? 201 : 404, `${label}: new idea`);
  }

  await expectAccess("defaults");
  // Nothing at all.
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: [], nav: [] })).status, 200);
  await expectAccess("none");
  // Every section, but no optional parts.
  const sectionsOnly = ids(CHOOSABLE.filter((f) => !f.parent));
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: sectionsOnly, nav: ["school", "workouts", "cooking"] })).status, 200);
  await expectAccess("sections only");
  // Everything but one part at a time.
  for (const part of CHOOSABLE.filter((f) => f.parent && (f.api || f.pages))) {
    const without = EVERYTHING.filter((id) => id !== part.id);
    assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: without, nav: ["school", "workouts", "cooking"] })).status, 200);
    await expectAccess(`without ${part.id}`);
  }
  // Admin is never a member's, whatever they're given.
  await giveEverything(ann, sam);
  assert.equal((await sam.get("/api/admin")).status, 404);
  assert.ok(!(await sam.get("/api/session")).body.features.includes("admin"));
});

test("restricted features: presets, Select all and Copy from never give them; ticking one does", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  const kim = await invited(ann, "kim");
  assert.equal((await ann.put("/api/admin/features/dragonvale", { restricted: true })).status, 200);
  assert.equal((await ann.put("/api/admin/features/dragonvale.rift", { restricted: true })).status, 200);
  assert.equal((await ann.put("/api/admin/features/nope", { restricted: true })).status, 404);

  const preset = async (who, body) => (await ann.post(`/api/admin/users/${who.id}/features/preset`, body)).body.features;
  const everything = await preset(sam, { preset: "everything", current: [] });
  assert.ok(!everything.some((id) => id.startsWith("dragonvale")), "Everything skips restricted features");
  assert.ok(everything.includes("work.resumes"));
  assert.deepEqual(await preset(sam, { preset: "none", current: [] }), []);
  const student = await preset(sam, { preset: "student", current: [] });
  assert.deepEqual([...new Set(student.map((id) => id.split(".")[0]))], ["school", "workouts", "ideas"]);
  assert.ok(student.includes("school.syllabus") && student.includes("workouts.garmin"));
  // A restricted feature Sam already has stays when a preset is applied.
  assert.ok((await preset(sam, { preset: "none", current: ["dragonvale", "dragonvale.rift"] })).includes("dragonvale"));

  // Ticking it gives it: Sam has DragonVale, Kim doesn't see it.
  const forSam = [...everything, "dragonvale", "dragonvale.rift"];
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: forSam, nav: ["school", "workouts", "dragonvale"] })).status, 200);
  assert.equal((await sam.get("/api/dragonvale/rift")).status, 200);
  // Copy from Sam to Kim: everything except the restricted ones.
  const copied = await preset(kim, { preset: "copy", from: sam.id, current: [] });
  assert.deepEqual(copied, everything);
  assert.equal((await ann.put(`/api/admin/users/${kim.id}/features`, { features: copied, nav: ["school", "workouts", "cooking"] })).status, 200);
  assert.equal((await kim.get("/api/dragonvale/home")).status, 404);
  assert.ok(!(await kim.get("/api/session")).body.features.some((id) => id.startsWith("dragonvale")));
  const who = (await ann.get("/api/admin/features")).body.features.find((f) => f.id === "dragonvale");
  assert.equal(who.restricted, true);
  assert.deepEqual(who.users.map((u) => u.username).sort(), ["ann", "sam"]);
  // Copy needs a real account.
  assert.equal((await ann.post(`/api/admin/users/${kim.id}/features/preset`, { preset: "copy", from: "999" })).status, 404);
  assert.equal((await ann.post(`/api/admin/users/${kim.id}/features/preset`, { preset: "bogus" })).status, 400);
});

test("bottom bar through Admin and Settings: exactly 3 enabled sections; reordering only when allowed", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  const put = (body) => ann.put(`/api/admin/users/${sam.id}/features`, body);
  for (const nav of [["school", "workouts"], ["school", "workouts", "cooking", "ideas"], ["school", "school", "ideas"],
    ["home", "school", "ideas"], ["school", "workouts", "triathlon"]]) {
    assert.equal((await put({ features: EVERYTHING.filter((id) => id !== "triathlon"), nav })).status, 400, nav.join());
  }
  assert.equal((await put({ features: EVERYTHING, nav: ["work", "ideas", "school"] })).status, 200);
  assert.deepEqual((await sam.get("/api/session")).body.nav, ["work", "ideas", "school"]);
  // Fewer than 3 sections: all of them.
  assert.equal((await put({ features: ["school", "ideas"], nav: ["ideas", "school"] })).status, 200);
  assert.deepEqual((await sam.get("/api/session")).body.nav, ["ideas", "school"]);
  assert.equal((await put({ features: [], nav: [] })).status, 200);
  assert.deepEqual((await sam.get("/api/session")).body.nav, []);
  // Turning off a pinned section: the bar fills from what's left.
  assert.equal((await put({ features: EVERYTHING, nav: ["work", "ideas", "school"] })).status, 200);
  assert.equal((await put({ features: EVERYTHING.filter((id) => id !== "work" && !id.startsWith("work.")) })).status, 200);
  assert.deepEqual((await sam.get("/api/session")).body.nav, ["ideas", "school", "workouts"]);

  // Sam can't reorder until allowed; then only with his own sections that are on.
  assert.equal((await sam.put("/api/settings/nav", { items: ["school", "workouts", "ideas"] })).status, 403);
  assert.equal((await put({ features: EVERYTHING, canReorder: true })).status, 200);
  assert.equal((await sam.put("/api/settings/nav", { items: ["school", "workouts"] })).status, 400);
  assert.equal((await sam.put("/api/settings/nav", { items: ["school", "workouts", "admin"] })).status, 400);
  assert.equal((await sam.put("/api/settings/nav", { items: ["triathlon", "school", "work"] })).status, 200);
  assert.deepEqual((await sam.get("/api/session")).body.nav, ["triathlon", "school", "work"]);
  // The owner edits their own account the same way.
  assert.equal((await ann.put(`/api/admin/users/${ann.id}/features`, { features: EVERYTHING, nav: ["ideas", "school", "work"] })).status, 200);
  assert.deepEqual((await ann.get("/api/session")).body.nav, ["ideas", "school", "work"]);
  assert.ok((await ann.get("/api/session")).body.features.includes("admin"), "Admin stays on for owners");
});

test("people can hide features they were given, never turn on ones they weren't; Admin sees what's hidden", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  const mine = (await sam.get("/api/settings/sections")).body;
  assert.deepEqual(mine.features.map((f) => f.id).sort(), CHOOSABLE.filter((f) => f.defaultOn && (!f.parent || CHOOSABLE.find((p) => p.id === f.parent)?.defaultOn)).map((f) => f.id).sort());
  assert.equal((await sam.put("/api/settings/sections", { hidden: ["cooking"] })).status, 403, "not given");
  assert.equal((await sam.put("/api/settings/sections", { hidden: ["admin"] })).status, 400);
  assert.equal((await sam.put("/api/settings/sections", { hidden: ["workouts", "school.calendar"] })).status, 200);
  const session = (await sam.get("/api/session")).body;
  assert.ok(!session.features.includes("workouts") && !session.features.includes("workouts.manual"));
  assert.ok(!session.features.includes("school.calendar") && session.features.includes("school"));
  assert.deepEqual(session.nav, ["school", "ideas"]);
  assert.equal((await sam.get("/api/workouts")).status, 404);
  assert.equal((await sam.get("/api/school/schedule")).status, 404);
  const admin = (await ann.get(`/api/admin/users/${sam.id}/features`)).body;
  assert.deepEqual(admin.hidden.sort(), ["school.calendar", "workouts"]);
  assert.ok(admin.features.includes("workouts"), "still given");
  assert.equal((await ann.get("/api/admin")).body.users.find((u) => u.id === sam.id).hiddenCount, 2);
  // Hiding nothing brings them back.
  assert.equal((await sam.put("/api/settings/sections", { hidden: [] })).status, 200);
  assert.equal((await sam.get("/api/workouts")).status, 200);
});

test("the registry drives Connections, Get started, the Claude counters and the Gmail intake", async (t) => {
  const { owner, invited, base } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  const kinds = async (who) => Object.keys((await who.get("/api/settings/connections")).body.connections).sort();
  assert.deepEqual(await kinds(sam), ["brightspace", "google_calendar"], "only the cards Sam's features need");
  assert.deepEqual(await kinds(ann), [...KINDS, ...OAUTH_KINDS].sort());
  assert.equal((await sam.put("/api/settings/connections/garmin", { apiKey: "abc" })).status, 404);
  assert.equal((await sam.post("/api/settings/connections/email_intake/token")).status, 404);

  const setup = async () => (await sam.get("/api/settings/setup")).body.items.map((item) => item.kind);
  assert.deepEqual(await setup(), ["brightspace", "google_calendar"]);
  assert.equal((await sam.post("/api/settings/setup/google_calendar/dismiss")).status, 204);
  assert.deepEqual(await setup(), ["brightspace"]);
  assert.equal((await sam.put("/api/settings/connections/brightspace", { feedUrl: "https://example.com/feed.ics" })).status, 200);
  assert.deepEqual(await setup(), [], "connected: no longer listed");

  // Giving Garmin shows its card and its Get started line.
  const given = (await ann.get(`/api/admin/users/${sam.id}/features`)).body.features;
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: [...given, "workouts.garmin", "school.email"] })).status, 200);
  assert.ok((await kinds(sam)).includes("garmin"));
  assert.deepEqual(await setup(), ["email_intake", "garmin"]);

  // Claude usage lists only Sam's counters.
  const counters = (await sam.get("/api/settings/usage")).body.byFeature.map((entry) => entry.feature).sort();
  assert.deepEqual(counters, ["course_review", "email"], "syllabus upload is off by default");

  // Gmail intake: with the feature off, the token is refused (404) and nothing is stored.
  const { token } = (await sam.post("/api/settings/connections/email_intake/token")).body;
  assert.equal((await sam.put("/api/settings/sections", { hidden: ["school.email"] })).status, 200);
  const sent = await fetch(`${base}/api/school/email/webhook`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ messageId: "m1", threadId: "t1", sender: "a@b.c", subject: "Essay", receivedAt: "2026-12-18T12:00:00Z", text: "Essay due Friday" })
  });
  assert.equal(sent.status, 404);
});

test("Admin list: last active, feature count and search data", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  await sam.get("/api/session");
  const users = (await ann.get("/api/admin")).body.users;
  const row = users.find((u) => u.id === sam.id);
  assert.ok(row.lastSeenAt, "last active is recorded");
  assert.equal(row.features, CHOOSABLE.filter((f) => f.defaultOn && (!f.parent || CHOOSABLE.find((p) => p.id === f.parent)?.defaultOn)).length);
  assert.equal(users.find((u) => u.id === ann.id).features, CHOOSABLE.length);
});

// ---- Migration 030 ----

test("migration 030 moves the old section lists: members keep what they had, owners keep everything", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  const dir = path.join(ROOT, "migrations");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files.filter((name) => name < "030")) await db.exec(fs.readFileSync(path.join(dir, name), "utf8"));
  await db.exec(`
    INSERT INTO users (id, username, password_hash, time_zone, role) VALUES
      (1, 'owner1', 'x', 'America/Toronto', 'owner'), (2, 'member1', 'x', 'America/Toronto', 'member'),
      (3, 'oldmember', 'x', 'America/Toronto', 'member'), (4, 'owner2', 'x', 'America/Toronto', 'owner');
    INSERT INTO user_settings (user_id, key, value) VALUES
      (2, 'sections', '["school","cooking"]'), (4, 'sections', '["school","workouts","ideas"]');
  `);
  for (const name of files.filter((name) => name >= "030")) await db.exec(fs.readFileSync(path.join(dir, name), "utf8"));
  const rows = async (id) => (await db.query("SELECT feature_id, granted, hidden FROM user_features WHERE user_id = $1 ORDER BY feature_id", [id])).rows;
  const access = async (id, role) => computeAccess({ role }, {
    rows: new Map((await rows(id)).map((row) => [row.feature_id, row]))
  });

  assert.deepEqual(await rows(1), [], "an owner with no list keeps the default: everything");
  const member = await access(2, "member");
  assert.deepEqual(SECTIONS.filter((s) => member.on.has(s.id)).map((s) => s.id), ["home", "school", "cooking", "settings"]);
  assert.ok(member.on.has("cooking.grocery") && member.on.has("school.syllabus"), "sections were all-or-nothing");
  const old = await access(3, "member");
  // Everything that existed when 030 ran; features added since stay off for them (defaultOn false).
  const sql030 = fs.readFileSync(path.join(dir, files.find((name) => name.startsWith("030"))), "utf8");
  const known = EVERYTHING.filter((id) => sql030.includes(`'${id}'`));
  assert.ok(known.length > 20 && known.every((id) => old.on.has(id)), "members from before (no list) had everything");
  assert.ok(EVERYTHING.filter((id) => !known.includes(id)).every((id) => !old.on.has(id)), "newer features aren't given by 030");
  const owner2 = await access(4, "owner");
  assert.ok(EVERYTHING.every((id) => owner2.granted.has(id)), "owners are given everything");
  assert.deepEqual(SECTIONS.filter((s) => owner2.on.has(s.id) && !s.system && known.includes(s.id)).map((s) => s.id), ["school", "workouts", "ideas"], "what they'd hidden stays hidden");
  assert.deepEqual(owner2.nav, ["school", "workouts", "ideas"]);
  await db.close();
});

// ---- npm run feature:new ----

test("feature:new scaffolds a section that's off for everyone but owners, and refuses to overwrite", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-feature-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, "core"));
  fs.mkdirSync(path.join(tmp, "migrations"));
  fs.copyFileSync(path.join(ROOT, "core", "features.js"), path.join(tmp, "core", "features.js"));
  for (const name of fs.readdirSync(path.join(ROOT, "migrations"))) fs.writeFileSync(path.join(tmp, "migrations", name), "");
  const script = path.join(ROOT, "scripts", "new-feature.js");
  const run = (...args) => execFileSync(process.execPath, [script, "--root", tmp, ...args], { encoding: "utf8", stdio: "pipe" });

  run("reading-log", "Reading log");
  for (const file of ["sections/reading-log/index.js", "sections/reading-log/routes.js", "public/sections/reading-log/view.js",
    "public/sections/reading-log/reading-log.css", "test/reading-log.test.js"]) {
    assert.ok(fs.existsSync(path.join(tmp, file)), file);
  }
  const migration = fs.readdirSync(path.join(tmp, "migrations")).filter((name) => name.includes("reading_log"));
  assert.equal(migration.length, 1);
  assert.match(fs.readFileSync(path.join(tmp, "migrations", migration[0]), "utf8"), /user_id BIGINT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  const registry = fs.readFileSync(path.join(tmp, "core", "features.js"), "utf8");
  assert.match(registry, /id: "reading-log", title: "Reading log".*defaultOn: false/);
  assert.ok(registry.indexOf('id: "reading-log"') < registry.indexOf('id: "settings"'), "before Settings and Admin");
  // The edited registry still loads, with the new section last before Settings.
  const loaded = require(path.join(tmp, "core", "features.js"));
  assert.deepEqual(loaded.SECTIONS.slice(-3).map((s) => s.id), ["reading-log", "settings", "admin"]);

  assert.throws(() => run("reading-log", "Again"), /already in core\/features.js/);
  assert.throws(() => run("school", "School"), /already in core\/features.js/);
  assert.throws(() => run("More", "Bad"), /isn't a valid id/);
  assert.throws(() => run("more", "Reserved"), /reserved/);
  assert.throws(() => run("x"), /Usage/);
});
