// Multi-user: invites, joining, Admin, per-person connections,
// and that two people can never read or change each other's data, through every
// API route, the sync jobs and the Admin routes. Deleting a user removes all of it.
const test = require("node:test");
const assert = require("node:assert/strict");
const { sha256 } = require("../core/connections");
const { moveEnvToOwner } = require("../core/connections-env");
const { personalTables } = require("../core/accounts");
const { useClaude, usageFor } = require("../core/claude-usage");
const { createGarminService } = require("../core/garmin-sync");
const { syncBrightspaceFeed } = require("../core/brightspace-sync");
const { DEFAULT_ON, PASSWORD, START, giveEverything, sections, start } = require("./helpers/app");

const tokenFrom = (link) => new URL(link).searchParams.get("token");

test("invites: single use, 7 days, revocable; joining makes a member with the default features", async (t) => {
  const { owner, browser, clock, database } = await start(t);
  const ann = await owner();

  const made = await ann.post("/api/admin/invites", { note: "for Sam" });
  assert.equal(made.status, 201);
  assert.match(made.body.link, /\/join\?token=[A-Za-z0-9_-]{30,}$/);
  const token = tokenFrom(made.body.link);
  const { rows: stored } = await database.query("SELECT token_hash FROM invites");
  assert.deepEqual(stored, [{ token_hash: sha256(token) }], "only the token's hash is stored");

  const sam = browser();
  assert.deepEqual((await sam.get(`/api/auth/invite?token=${token}`)).body.valid, true);
  assert.equal((await sam.post("/api/auth/join", { token, username: "ann", password: PASSWORD })).status, 409, "taken username");
  assert.equal((await sam.post("/api/auth/join", { token, username: "Sam!", password: PASSWORD })).status, 400);
  assert.equal((await sam.post("/api/auth/join", { token, username: "sam", password: "short" })).status, 400);
  const joined = await sam.post("/api/auth/join", { token, username: "sam", password: PASSWORD });
  assert.equal(joined.status, 201, "a failed try doesn't use up the invite");
  assert.deepEqual(joined.body.user, { username: "sam", timeZone: "America/Toronto", role: "member" });
  const session = (await sam.get("/api/session")).body;
  assert.deepEqual([...session.features].sort(), DEFAULT_ON);
  assert.deepEqual(session.nav, ["school", "workouts", "ideas"]);

  // Used once: never again.
  assert.equal((await browser().get(`/api/auth/invite?token=${token}`)).body.valid, false);
  assert.equal((await browser().post("/api/auth/join", { token, username: "sam2", password: PASSWORD })).status, 410);

  // Expired after 7 days.
  const later = tokenFrom((await ann.post("/api/admin/invites")).body.link);
  clock.now += 7 * 24 * 60 * 60 * 1000 + 1000;
  assert.equal((await browser().get(`/api/auth/invite?token=${later}`)).body.valid, false);
  assert.equal((await browser().post("/api/auth/join", { token: later, username: "late", password: PASSWORD })).status, 410);

  // Revoked.
  const revokedInvite = await ann.post("/api/admin/invites");
  const revoked = tokenFrom(revokedInvite.body.link);
  assert.equal((await ann.post(`/api/admin/invites/${revokedInvite.body.invite.id}/revoke`)).status, 200);
  assert.equal((await browser().post("/api/auth/join", { token: revoked, username: "nope", password: PASSWORD })).status, 410);
  assert.equal((await browser().post("/api/auth/join", { token: "made-up-token-made-up-token-123", username: "nope", password: PASSWORD })).status, 410);

  const listed = (await ann.get("/api/admin")).body.invites.map((invite) => invite.status).sort();
  assert.deepEqual(listed, ["expired", "revoked", "used"]);
  assert.equal((await ann.get("/api/admin")).body.invites.find((i) => i.status === "used").usedBy, "sam");

  // There is no sign-up without an invite.
  assert.equal((await browser().post("/api/auth/join", { username: "free", password: PASSWORD })).status, 410);
  assert.equal((await browser().get("/join")).status, 200);
  assert.equal((await browser().get("/privacy")).status, 200);
});

test("rate limits: /join per IP and invite creation per owner", async (t) => {
  const { owner, browser } = await start(t, { joinLimit: 3 });
  const ann = await owner();
  const stranger = browser();
  for (let i = 0; i < 3; i += 1) assert.notEqual((await stranger.get("/api/auth/invite?token=x")).status, 429);
  assert.equal((await stranger.post("/api/auth/join", {})).status, 429);
  for (let i = 0; i < 20; i += 1) assert.equal((await ann.post("/api/admin/invites")).status, 201);
  assert.equal((await ann.post("/api/admin/invites")).status, 429);
});

test("Admin is owners only, and members get 404 for features they don't have", async (t) => {
  const { owner, invited } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  assert.ok((await ann.get("/api/session")).body.features.includes("admin"));
  assert.equal((await sam.get("/api/cooking/cards")).status, 404);
  assert.equal((await sam.get("/api/work/contacts")).status, 404);
  for (const [method, url] of [["GET", "/api/admin"], ["POST", "/api/admin/invites"], ["POST", `/api/admin/users/${ann.id}/disable`],
    ["POST", `/api/admin/users/${ann.id}/delete`], ["PUT", "/api/admin/default-cap"], ["PUT", `/api/admin/users/${sam.id}/cap`],
    ["GET", `/api/admin/users/${sam.id}/features`], ["PUT", `/api/admin/users/${sam.id}/features`], ["GET", "/api/admin/features"]]) {
    assert.equal((await sam.request(method, url, {})).status, 404, `${method} ${url}`);
  }
  // Owners have every feature without any rows.
  assert.ok((await ann.get("/api/session")).body.features.includes("dragonvale.rift"));
});

test("Admin: disable ends sessions and blocks login; delete needs the username; the last owner is protected", async (t) => {
  const { owner, invited, browser } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  assert.equal((await ann.post(`/api/admin/users/${ann.id}/disable`)).status, 409, "not yourself");
  assert.equal((await ann.post(`/api/admin/users/${sam.id}/disable`)).status, 200);
  assert.equal((await sam.get("/api/session")).status, 401, "logged out at once");
  const again = await browser().post("/api/auth/login", { username: "sam", password: PASSWORD });
  assert.equal(again.status, 403);
  assert.match(again.body.error, /disabled/);
  assert.equal((await ann.post(`/api/admin/users/${sam.id}/enable`)).status, 200);
  assert.equal((await browser().post("/api/auth/login", { username: "sam", password: PASSWORD })).status, 200);

  assert.equal((await ann.post(`/api/admin/users/${sam.id}/delete`, { confirm: "wrong" })).status, 400);
  assert.equal((await ann.post(`/api/admin/users/${ann.id}/delete`, { confirm: "ann" })).status, 409);
  assert.equal((await ann.post(`/api/admin/users/${sam.id}/delete`, { confirm: "sam" })).status, 200);
  assert.deepEqual((await ann.get("/api/admin")).body.users.map((u) => u.username), ["ann"]);
  // The only owner can't delete their own account either.
  assert.equal((await ann.post("/api/settings/account/delete", { password: PASSWORD })).status, 409);
});

test("account: change password keeps this device, ends the others; time zone; log out everywhere", async (t) => {
  const { owner, browser } = await start(t);
  const ann = await owner();
  const other = browser();
  await other.post("/api/auth/login", { username: "ann", password: PASSWORD });
  assert.equal((await ann.post("/api/settings/account/password", { current: "wrong password", next: "new password 123" })).status, 403);
  assert.equal((await ann.post("/api/settings/account/password", { current: PASSWORD, next: "new password 123" })).status, 200);
  assert.equal((await ann.get("/api/session")).status, 200, "this device stays logged in");
  assert.equal((await other.get("/api/session")).status, 401, "other devices are logged out");
  assert.equal((await ann.put("/api/settings/account/time-zone", { timeZone: "Mars/Olympus" })).status, 400);
  assert.equal((await ann.put("/api/settings/account/time-zone", { timeZone: "Europe/Paris" })).status, 200);
  assert.equal((await ann.get("/api/session")).body.user.timeZone, "Europe/Paris");
  assert.equal((await ann.post("/api/settings/account/logout-everywhere")).status, 204);
  assert.equal((await ann.get("/api/session")).status, 401);
});

test("connections: secrets are encrypted and never sent back; the env move happens once", async (t) => {
  const { owner, database, connections } = await start(t);
  const ann = await owner();
  const garminKey = "garmin-secret-key-ALPHA-1234";
  const saved = await ann.put("/api/settings/connections/garmin", { apiKey: garminKey });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.text.includes(garminKey), false);
  assert.equal(saved.body.connections.garmin.hint, "1234");
  const { rows } = await database.query("SELECT secret_encrypted FROM user_connections WHERE kind = 'garmin'");
  assert.ok(rows[0].secret_encrypted.startsWith("v1:") && !rows[0].secret_encrypted.includes(garminKey));
  assert.equal((await connections.get(ann.id, "garmin")).secret, garminKey);
  // Saving again without the key keeps it.
  await ann.put("/api/settings/connections/garmin", {});
  assert.equal((await connections.get(ann.id, "garmin")).secret, garminKey);
  assert.equal((await ann.put("/api/settings/connections/brightspace", { feedUrl: "http://insecure.example/feed.ics" })).status, 400);
  assert.equal((await ann.put("/api/settings/connections/work_sheet", { sheetId: "https://docs.google.com/spreadsheets/d/abcdefghijklmnopqrstuvwxyz012345/edit#gid=0" })).body.connections.work_sheet.config.sheetId, "abcdefghijklmnopqrstuvwxyz012345");
  const intake = await ann.post("/api/settings/connections/email_intake/token");
  assert.match(intake.body.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal((await ann.get("/api/settings/connections")).text.includes(intake.body.token), false, "shown once");
  const exported = await ann.get("/api/settings/account/export");
  assert.equal(exported.text.includes(garminKey), false);
  assert.equal(exported.text.includes("password_hash"), false);

  // Old variables -> the owner's connections, once. Values are never logged.
  const lines = [];
  const logger = { info: (m) => lines.push(m), error: (m) => lines.push(m) };
  const env = { BRIGHTSPACE_FEED_URL: "https://brightspace.example/feed/secret-ALPHA.ics", GARMIN_API_KEY: "other-key", DRAGONVALE_SHEET_ID: "dvsheetdvsheetdvsheetdvsheet01", EMAIL_WEBHOOK_SECRET: "x".repeat(40) };
  const first = await moveEnvToOwner({ database, connections, env, logger });
  assert.deepEqual(first.moved.sort(), ["brightspace", "dragonvale_sheet"]);
  assert.deepEqual(first.skipped.map((s) => s.kind).sort(), ["email_intake", "garmin"], "an existing connection is kept");
  assert.equal((await connections.get(ann.id, "garmin")).secret, garminKey);
  assert.equal(JSON.stringify(lines).includes("secret-ALPHA"), false);
  await connections.remove(ann.id, "brightspace");
  const second = await moveEnvToOwner({ database, connections, env, logger });
  assert.deepEqual(second.moved, [], "deleting it in Settings doesn't bring it back");
});

test("the monthly Claude cap: 100 by default, 1,000 for an owner, set in Admin", async (t) => {
  const { owner, invited, database } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  assert.equal((await usageFor(database, ann.id)).cap, 1000);
  assert.equal((await usageFor(database, sam.id)).cap, 100);
  // Only features Sam has count: grocery sorting is off for a new account.
  await assert.rejects(useClaude(database, sam.id, "grocery"), (error) => error.name === "FeatureOffError");
  assert.ok(!(await usageFor(database, sam.id)).byFeature.some((entry) => entry.feature === "grocery"));
  await giveEverything(ann, sam);
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/cap`, { cap: 2 })).status, 200);
  await useClaude(database, sam.id, "grocery");
  await useClaude(database, sam.id, "resume");
  await assert.rejects(useClaude(database, sam.id, "syllabus"), (error) => error.status === 429);
  const usage = (await sam.get("/api/settings/usage")).body;
  assert.deepEqual([usage.used, usage.cap, usage.left], [2, 2, 0]);
  assert.equal((await usageFor(database, ann.id)).used, 0, "one person's calls don't count for another");
  assert.equal((await ann.put("/api/admin/default-cap", { cap: 5 })).status, 200);
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/cap`, { cap: null })).status, 200);
  assert.equal((await usageFor(database, sam.id)).cap, 5);
});

// ---- Two people, every route ----

// Fills ann's account through the API, with ALPHA in every text she types.
async function fillAccount(ann, database) {
  const ok = async (label, response) => {
    assert.ok(response.status >= 200 && response.status < 300, `${label}: ${response.status} ${response.text.slice(0, 200)}`);
    return response.body;
  };
  const dragon = (await database.query("INSERT INTO dv_dragons (name, rarity, elements) VALUES ('Alphadrake', 'Common', '{Fire}') RETURNING id::text AS id")).rows[0].id;
  await database.query("INSERT INTO dv_import_runs (source, status, finished_at) VALUES ('wiki', 'ok', NOW())").catch(() => null);
  await ok("todo", await ann.post("/api/home/todos", { list: "get_done", title: "ALPHA todo" }));
  await ok("idea", await ann.post("/api/home/todos", { list: "ideas", title: "ALPHA idea" }));
  const daily = await ok("daily", await ann.post("/api/home/daily-items", { title: "ALPHA daily" }));
  await ok("check", await ann.put(`/api/home/daily-items/${daily.item?.id ?? daily.id}/check`, { checked: true }));
  await ok("reminder", await ann.post("/api/home/reminders", { title: "ALPHA reminder", remindOn: "2026-12-20" }));
  const course = await ok("course", await ann.post("/api/school/courses", { canonicalName: `ALPHA ${database.alphaCourse = (database.alphaCourse || 100) + 1}` }));
  await ok("deadline", await ann.post("/api/school/deadlines", { courseId: course.course?.id ?? course.id, title: "ALPHA deadline", type: "assignment", dueLocal: "2026-12-20T23:59" }));
  await ok("workout", await ann.post("/api/workouts/manual", { typeKey: "running", title: "ALPHA run", date: "2026-12-17", startTime: "07:00", durationSeconds: 1800 }));
  await ok("triathlon", await ann.get("/api/triathlon"));
  await ok("tri item", await ann.post("/api/triathlon/swim/items", { title: "ALPHA goggles" }));
  await ok("card", await ann.post("/api/cooking/cards", { title: "ALPHA soup", column: "want" }));
  await ok("sometimes", await ann.post("/api/cooking/sometimes", { text: "ALPHA flour" }));
  await ok("owned", await ann.put(`/api/dragonvale/owned/${dragon}`, { owned: true }));
  await ok("favorite", await ann.put(`/api/dragonvale/favorites/${dragon}`, { favorite: true }));
  await ok("rift", await ann.post("/api/dragonvale/rift/mine", { dragonId: dragon, count: 2 }));
  const contact = await ok("contact", await ann.post("/api/work/contacts", { name: "ALPHA Person", company: "ALPHA Co" }));
  const contactId = contact.contact?.id ?? contact.id;
  await ok("interaction", await ann.post(`/api/work/contacts/${contactId}/interactions`, { date: "2026-12-18", kind: "coffee", note: "ALPHA chat" }));
  const app = await ok("application", await ann.post("/api/work/applications", { company: "ALPHA Corp", role: "ALPHA Dev" }));
  const appId = app.application?.id ?? app.id;
  await ok("date", await ann.post(`/api/work/applications/${appId}/dates`, { kind: "interview", date: "2026-12-29", note: "ALPHA call" }));
  await ok("main note", await ann.put("/api/work/notes/main", { body: "ALPHA main notes" }));
  await ok("note", await ann.post("/api/work/notes", { title: "ALPHA Person" }));
  await ok("account", await ann.post("/api/work/accounts", { site: "ALPHA careers", username: "alpha@example.com", password: "ALPHA-password-1" }));
  await ok("resume", await ann.post("/api/work/resumes", { jobDescription: "ALPHA job" }));
  // Plan Workouts (a repeating plan), Meal plan and Shopping.
  await ok("plan", await ann.post("/api/plan-workouts/planned", {
    typeKey: "running", title: "ALPHA plan", date: "2026-12-21", startTime: "07:00", durationSeconds: 1800,
    repeat: { weekdays: [1, 3], weeks: 2 }
  }));
  await ok("meal", await ann.post("/api/cooking/meals", { date: "2026-12-18", slot: "dinner", kind: "text", title: "ALPHA soup" }));
  await ok("shopping", await ann.post("/api/shopping/categories", {
    title: "ALPHA bags", notesText: "ALPHA notes", groups: ["Top"], brands: [{ name: "ALPHA brand", group: "Top", tags: [] }]
  }));
  // Budget: an import (a merchant, a refund, a transfer), her own category and a rule.
  const statement = "\uFEFFFilter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\r\n" +
    '"","2026-12-10","pos purchase","Apos ALPHA Shop          Montr ","Debit","-12.34","100.00"\r\n' +
    '"","2026-12-11","pos return","Apos ALPHA Shop          Montr ","Credit","2.00","102.00"\r\n' +
    '"","2026-12-12","customer transfer dr.","Mb-Transfer ","Debit","-50.00","52.00"\r\n';
  const budgetAccount = await ok("budget account", await ann.post("/api/budget/accounts", { name: "ALPHA chequing", format: "scotia-debit" }));
  await ok("budget import", await ann.upload(`/api/budget/imports?account=${budgetAccount.account.id}`, statement));
  const budgetCategory = await ok("budget category", await ann.post("/api/budget/categories", { name: "ALPHA things", necessary: true }));
  await ok("budget rule", await ann.post("/api/budget/merchants/classify", { merchantKey: "ALPHA SHOP", categoryId: budgetCategory.category.id }));
  await ok("garmin key", await ann.put("/api/settings/connections/garmin", { apiKey: "ALPHA-garmin-key" }));
  await database.query(
    `INSERT INTO garmin_activities (user_id, garmin_activity_id, type_key, category, name, start_time, start_time_local, local_date, duration_seconds)
     VALUES ($1, 99, 'running', 'run', 'ALPHA garmin run', NOW(), NOW(), '2026-12-17', 1800)`,
    [ann.id]
  );
}

async function snapshot(database, userId) {
  const out = {};
  for (const table of await personalTables(database)) {
    const { rows } = await database.query(`SELECT * FROM "${table.name}" WHERE user_id = $1`, [userId]);
    out[table.name] = rows.map((row) => JSON.stringify(row, (_k, v) => (v instanceof Uint8Array ? `bytes:${v.length}` : v))).sort();
  }
  return out;
}

// Every route of every section router, as [method, path].
function allRoutes() {
  const routes = [];
  for (const section of sections) {
    if (!section.createRouter) continue;
    const router = section.createRouter({ database: null });
    for (const layer of router.stack) {
      if (!layer.route) continue;
      for (const method of Object.keys(layer.route.methods)) routes.push([method.toUpperCase(), `/api/${section.id}${layer.route.path}`]);
    }
  }
  return routes;
}

test("two people can't read or change each other's data through any API route", async (t) => {
  const { owner, invited, database } = await start(t);
  const ann = await owner();
  await fillAccount(ann, database);
  const bob = await invited(ann, "bob");
  // Ann gives Bob everything, so every route is open to him.
  await giveEverything(ann, bob);

  const before = await snapshot(database, ann.id);
  const filled = Object.entries(before).filter(([, rows]) => rows.length).map(([name]) => name);
  assert.ok(filled.length >= 25, `ann has data in ${filled.length} tables: ${filled.join(", ")}`);

  // Every id ann has, in any table, plus the words routes use as :kind.
  const ids = new Set();
  for (const table of await personalTables(database)) {
    if (!table.columns.includes("id")) continue;
    const { rows } = await database.query(`SELECT id::text AS id FROM "${table.name}" WHERE user_id = $1`, [ann.id]);
    for (const row of rows) ids.add(row.id);
  }
  const words = ["swim", "run", "bike", "race", "stretch", "strength", "garmin", "work_sheet", "email_intake"];
  const candidates = [...ids, ...words];
  const mutation = {
    title: "BOB", name: "BOB", note: "BOB", body: "BOB", text: "BOB", checked: true, done: true, active: false,
    completed: true, count: 5, stage: "done", status: "rejected", owned: false, favorite: false, list: "ideas", column: "have"
  };
  // Bob must not end his own session mid-sweep, nor delete his account.
  const skip = new Set(["POST /api/settings/account/logout-everywhere", "POST /api/settings/account/delete"]);

  let requests = 0;
  for (const [method, path] of allRoutes()) {
    if (skip.has(`${method} ${path}`)) continue;
    const params = path.match(/:[A-Za-z]+/g) || [];
    const urls = params.length === 0
      ? [path]
      : candidates.flatMap((first) => (params.length === 1 ? [[first]] : candidates.slice(0, 6).map((second) => [first, second])))
        .map((values) => params.reduce((url, param, i) => url.replace(param, encodeURIComponent(values[i])), path));
    for (const url of urls) {
      for (const body of method === "GET" ? [undefined] : [{}, mutation]) {
        const response = await bob.request(method, url, body);
        requests += 1;
        assert.notEqual(response.status, 401, `${method} ${url} logged bob out`);
        assert.equal(/ALPHA/.test(response.text), false, `${method} ${url} showed ann's data to bob: ${response.text.slice(0, 200)}`);
      }
    }
  }
  assert.ok(requests > 500, `${requests} requests`);
  assert.deepEqual(await snapshot(database, ann.id), before, "nothing of ann's changed");

  // Bob deletes his own account: only his rows go.
  assert.equal((await bob.post("/api/settings/account/delete", { password: PASSWORD })).status, 204);
  assert.deepEqual(await snapshot(database, ann.id), before);
});

test("deleting a user removes every row of theirs, in every personal table", async (t) => {
  const { owner, invited, database } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");
  await ann.put(`/api/admin/users/${sam.id}/cap`, { cap: 500 });
  // Sam fills his account like ann would.
  await giveEverything(ann, sam);
  await fillAccount(sam, database);
  await useClaude(database, sam.id, "grocery");
  await database.query("UPDATE dv_dragons SET name = 'Betadrake' WHERE name = 'Alphadrake'");
  await fillAccount(ann, database);
  const annBefore = await snapshot(database, ann.id);

  // Every table with user_id cascades from users.
  const { rows: fks } = await database.query(
    `SELECT kcu.table_name, rc.delete_rule
     FROM information_schema.key_column_usage kcu
     JOIN information_schema.referential_constraints rc ON rc.constraint_name = kcu.constraint_name
     JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = kcu.constraint_name
     WHERE kcu.column_name = 'user_id' AND ccu.table_name = 'users'`
  );
  const tables = (await personalTables(database)).map((table) => table.name);
  for (const table of tables) {
    const fk = fks.find((row) => row.table_name === table);
    assert.ok(fk, `${table}.user_id has no foreign key to users`);
    assert.equal(fk.delete_rule, "CASCADE", `${table}.user_id must be ON DELETE CASCADE`);
  }

  const counts = async (id) => Object.fromEntries(await Promise.all(tables.map(async (table) =>
    [table, (await database.query(`SELECT COUNT(*)::int AS n FROM "${table}" WHERE user_id = $1`, [id])).rows[0].n])));
  const had = await counts(sam.id);
  assert.ok(Object.values(had).filter(Boolean).length >= 25, "sam had data in many tables");

  const download = await sam.get("/api/settings/account/export");
  assert.equal(download.status, 200);
  assert.equal(download.text.includes("ALPHA-password-1"), false, "saved Work passwords aren't in the download");
  assert.equal(download.text.includes("ALPHA-garmin-key"), false);
  assert.ok(download.body.tables.work_resumes[0].pdf_file === null || /\.pdf/.test(download.body.tables.work_resumes[0].pdf_file));

  assert.equal((await ann.post(`/api/admin/users/${sam.id}/delete`, { confirm: "sam" })).status, 200);
  assert.deepEqual(Object.entries(await counts(sam.id)).filter(([, n]) => n), [], "nothing of sam's is left");
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM users WHERE id = $1", [sam.id])).rows[0].n, 0);
  assert.deepEqual(await snapshot(database, ann.id), annBefore, "ann's data is untouched");
  assert.equal((await sam.get("/api/session")).status, 401);
});

// ---- Sync jobs ----

test("sync jobs: each person's own feed, key and token, and one failure doesn't stop the others", async (t) => {
  const { owner, invited, database, connections, base } = await start(t);
  const ann = await owner();
  const sam = await invited(ann, "sam");

  // Brightspace: two feeds, two people.
  const feed = (title) => async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/calendar" }),
    text: async () => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", `UID:${title}@x`, `SUMMARY:${title} - Due`, "DTSTART:20261220T235900Z", "DTEND:20261220T235900Z", "END:VEVENT", "END:VCALENDAR"].join("\r\n")
  });
  await syncBrightspaceFeed({ database, userId: ann.id, feedUrl: "https://a.example/feed.ics", courseReviewer: null, fetchImpl: feed("Ann essay") });
  await syncBrightspaceFeed({ database, userId: sam.id, feedUrl: "https://s.example/feed.ics", courseReviewer: null, fetchImpl: feed("Sam lab") });
  const titles = async (id) => (await database.query("SELECT title FROM deadlines WHERE user_id = $1", [id])).rows.map((r) => r.title);
  assert.deepEqual(await titles(ann.id), ["Ann essay"]);
  assert.deepEqual(await titles(sam.id), ["Sam lab"]);

  // Garmin: each key gets its own client; a bad key fails only for its owner.
  await connections.save(ann.id, "garmin", { apiKey: "key-ann" });
  await connections.save(sam.id, "garmin", { apiKey: "key-sam" });
  const activity = (id) => ({ activityId: id, activityName: `Run ${id}`, activityType: { typeKey: "running" }, startTimeGMT: "2026-12-17 12:00:00", startTimeLocal: "2026-12-17 07:00:00", duration: 1800, elapsedDuration: 1800, distance: 5000 });
  const clientFor = (key) => ({
    configured: true,
    async activityTypes() { return [{ typeKey: "running", parentTypeId: null, typeId: 1 }]; },
    async searchActivities() {
      if (key === "key-ann") throw Object.assign(new Error("Garmin key invalid or expired."), { name: "GarminError", code: "key_invalid" });
      return [activity(501)];
    }
  });
  const garmin = createGarminService({ database, connections, clientFor, now: () => START });
  // Garmin is off for a new account, so Sam's saved key isn't used until he has it.
  assert.deepEqual((await garmin.syncAll({ pauseMs: 0 })).map((r) => r.user.id), [ann.id]);
  await giveEverything(ann, sam);
  const results = await garmin.syncAll({ pauseMs: 0 });
  assert.deepEqual(results.map((r) => [r.user.id, Boolean(r.error)]), [[ann.id, true], [sam.id, false]]);
  const runs = async (id) => (await database.query("SELECT garmin_activity_id::text AS id FROM garmin_activities WHERE user_id = $1", [id])).rows.map((r) => r.id);
  assert.deepEqual(await runs(sam.id), ["501"]);
  assert.deepEqual(await runs(ann.id), []);

  // A disabled person is skipped.
  await database.query("UPDATE users SET disabled_at = NOW() WHERE id = $1", [sam.id]);
  assert.deepEqual((await connections.usersWith("garmin")).map((u) => u.id), [ann.id]);
  await database.query("UPDATE users SET disabled_at = NULL WHERE id = $1", [sam.id]);

  // Gmail intake: the token decides whose email it is.
  const samToken = await connections.newIntakeToken(sam.id);
  const post = (token) => fetch(`${base}/api/school/email/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ messageId: "m1", sender: "prof@example.edu", subject: "Hello", receivedAt: "2026-12-17T15:00:00.000Z", text: "Hi" })
  });
  assert.equal((await post("not-a-real-token-not-a-real-token-123")).status, 401);
  await post(samToken);
  const owners = (await database.query("SELECT user_id::text AS id FROM email_messages")).rows.map((r) => r.id);
  assert.deepEqual(owners, [sam.id]);
});
