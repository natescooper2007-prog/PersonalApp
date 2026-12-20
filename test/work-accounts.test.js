const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeSheets } = require("./helpers/fake-sheets");
const { today } = require("../core/time");
const { generatePassword, loadAccountCrypto } = require("../core/work-accounts");

const KEY = crypto.randomBytes(32).toString("base64");
const SECRET = "c0rrect-Horse_battery!";

async function setup(t, { accountCrypto = loadAccountCrypto(KEY), sheets = fakeSheets() } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  const router = createRouter({ database, sheets, extractor: null, accountCrypto });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: current.time_zone };
    req.now = () => new Date();
    req.today = () => today(current.time_zone, new Date());
    next();
  });
  app.use("/api/work", router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/work`;
  async function call(method, url, body) {
    const response = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  return { database, sheets, call, idle: () => router.idle(), switchUser: (next) => { current = next; } };
}

test("generated passwords: 20 characters with every kind, no look-alikes", () => {
  const seen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const password = generatePassword();
    assert.equal(password.length, 20);
    for (const pattern of [/[A-Z]/, /[a-z]/, /[2-9]/, /[!@#$%^&*\-_=+?]/]) assert.match(password, pattern);
    assert.doesNotMatch(password, /[0O1lI]/);
    seen.add(password);
  }
  assert.equal(seen.size, 50);
});

test("accounts: the password is stored encrypted and only the reveal endpoint returns it", async (t) => {
  const { call, database } = await setup(t);
  const app = (await call("POST", "/applications", { company: "Maple Robotics", role: "Developer" })).body.application.id;
  assert.equal((await call("POST", "/accounts", { username: "me@example.com" })).status, 400);
  const created = await call("POST", "/accounts", {
    site: "Maple Robotics careers", url: "careers.example.com", username: "me@example.com", password: SECRET, applicationId: app
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { account } = created.body;
  assert.deepEqual([account.url, account.hasPassword, account.application.company], ["https://careers.example.com", true, "Maple Robotics"]);
  assert.ok(account.passwordChangedAt);

  const stored = await database.query("SELECT password_encrypted FROM work_accounts");
  assert.match(stored.rows[0].password_encrypted, /^v1:/);
  assert.ok(!stored.rows[0].password_encrypted.includes(SECRET));
  // Nothing but the reveal endpoint carries the password.
  for (const url of ["/accounts", `/accounts/${account.id}`]) assert.ok(!JSON.stringify((await call("GET", url)).body).includes(SECRET), url);
  const revealed = await call("POST", `/accounts/${account.id}/password`);
  assert.equal(revealed.body.password, SECRET);
  assert.equal(revealed.headers.get("cache-control"), "no-store");

  // Edits keep the password unless one is given; null removes it.
  await call("PATCH", `/accounts/${account.id}`, { notes: "Made for the Maple application" });
  assert.equal((await call("POST", `/accounts/${account.id}/password`)).body.password, SECRET);
  await call("PATCH", `/accounts/${account.id}`, { password: "  spaces kept  " });
  assert.equal((await call("POST", `/accounts/${account.id}/password`)).body.password, "  spaces kept  ");
  const cleared = await call("PATCH", `/accounts/${account.id}`, { password: null });
  assert.equal(cleared.body.account.hasPassword, false);
  assert.equal((await call("POST", `/accounts/${account.id}/password`)).status, 404);
  assert.equal((await call("PATCH", `/accounts/${account.id}`, { password: "x".repeat(501) })).status, 400);

  const generated = await call("POST", "/accounts/generate-password");
  assert.equal(generated.body.password.length, 20);
  assert.equal(generated.headers.get("cache-control"), "no-store");

  // Deleting the application keeps the account, unlinked.
  await call("DELETE", `/applications/${app}`);
  assert.equal((await call("GET", `/accounts/${account.id}`)).body.account.application, null);
  assert.equal((await call("DELETE", `/accounts/${account.id}`)).status, 200);
  assert.deepEqual((await call("GET", "/accounts")).body.accounts, []);
});

test("accounts: other users can't see, reveal, change or link anything", async (t) => {
  const { call, database, switchUser } = await setup(t);
  const mine = (await call("POST", "/accounts", { site: "Lakeside Data", password: SECRET })).body.account.id;
  const myApp = (await call("POST", "/applications", { company: "Lakeside Data", role: "Analyst" })).body.application.id;
  const other = await createUser(database, { username: "other" });
  switchUser(other);
  assert.deepEqual((await call("GET", "/accounts")).body.accounts, []);
  assert.equal((await call("GET", `/accounts/${mine}`)).status, 404);
  assert.equal((await call("POST", `/accounts/${mine}/password`)).status, 404);
  assert.equal((await call("PATCH", `/accounts/${mine}`, { site: "Taken" })).status, 404);
  assert.equal((await call("DELETE", `/accounts/${mine}`)).status, 404);
  assert.equal((await call("POST", "/accounts", { site: "Mine", applicationId: myApp })).status, 404);
});

test("without TOKEN_ENCRYPTION_KEY: accounts save, passwords are refused", async (t) => {
  const { call } = await setup(t, { accountCrypto: null });
  assert.equal((await call("GET", "/accounts")).body.passwords, false);
  assert.equal((await call("POST", "/accounts", { site: "Northwind", password: SECRET })).status, 503);
  assert.equal((await call("POST", "/accounts", { site: "Northwind", username: "me" })).status, 201);
  assert.equal(loadAccountCrypto(""), null);
  assert.equal(loadAccountCrypto("too-short"), null);
});

test("the Accounts tab lists sites and usernames, never a password, and keeps deleted rows", async (t) => {
  const { call, sheets, idle } = await setup(t);
  const app = (await call("POST", "/applications", { company: "Maple Robotics", role: "Developer" })).body.application.id;
  const first = (await call("POST", "/accounts", { site: "Maple careers", username: "me@example.com", password: SECRET, applicationId: app })).body.account.id;
  const second = (await call("POST", "/accounts", { site: "Workday", url: "https://wd.example.com" })).body.account.id;
  await idle();
  const tab = sheets.tabs.get("Accounts");
  assert.ok(tab, "tab created");
  const header = tab.grid[0];
  const col = (name) => header.indexOf(name);
  assert.deepEqual(header, ["Site", "Username / email", "Link", "Application", "Notes", "Password", "App ID"]);
  assert.deepEqual(tab.grid[1].slice(0, 6), ["Maple careers", "me@example.com", "", "Developer at Maple Robotics", "", "In the app"]);
  assert.equal(tab.grid[2][col("Password")], "No password saved");
  assert.ok(!JSON.stringify(tab.grid).includes(SECRET));
  await call("DELETE", `/accounts/${second}`);
  await call("PATCH", `/accounts/${first}`, { password: null });
  await idle();
  assert.equal(tab.grid[1][col("Password")], "No password saved");
  assert.deepEqual([tab.grid[2][col("Site")], tab.grid[2][col("Password")]], ["Workday", "Deleted in app"]);
  sheets.failWrites = true;
  await call("PATCH", `/accounts/${first}`, { notes: "x" });
  await idle();
  assert.match((await call("GET", "/accounts")).body.mirror.lastError, /refused/);
  sheets.failWrites = false;
  assert.equal((await call("POST", "/accounts/sync")).body.mirror.lastError, null);
  assert.equal(tab.grid[1][col("Notes")], "x");
});
