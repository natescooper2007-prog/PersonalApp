const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { today } = require("../core/time");
const { fetchPosting, PostingError } = require("../core/job-posting");
const { dueForNoResponse } = require("../core/work-applications");
const { fakeSheets } = require("./helpers/fake-sheets");

// Noon in Toronto on Dec 18, 2026.
const NOW = new Date("2026-12-18T17:00:00.000Z");

async function setup(t, { extractor = null, postingFetcher = null, sheets = fakeSheets() } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  let now = NOW;
  const router = createRouter({ database, sheets, extractor, postingFetcher: postingFetcher || undefined });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: current.time_zone };
    req.now = () => now;
    req.today = () => today(current.time_zone, now);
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
    return { status: response.status, body: await response.json() };
  }
  return { database, user, sheets, call, idle: () => router.idle(), switchUser: (next) => { current = next; }, setNow: (value) => { now = value; } };
}

const JOB_HTML = `<html><head><title>Junior Developer - Acme Careers</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Junior Developer",
"hiringOrganization":{"@type":"Organization","name":"Acme"},"jobLocation":{"address":{"addressLocality":"Toronto","addressRegion":"ON","addressCountry":"CA"}},
"validThrough":"2027-01-15T23:59:00-05:00","description":"<p>Build things &amp; ship them.</p>"}</script></head>
<body><h1>Junior Developer</h1><p>${"We are hiring. ".repeat(30)}</p><p>Salary: $70,000 to $80,000 a year.</p></body></html>`;

test("posting pages: public addresses only, redirects checked, JobPosting read", async () => {
  const lookup = async (host) => (host === "jobs.example.com" ? [{ address: "93.184.216.34" }] : host === "inside.example.com" ? [{ address: "10.1.2.3" }] : []);
  const page = (body, init = {}) => new Response(body, { status: 200, headers: { "content-type": "text/html" }, ...init });
  const fetchImpl = async (url) => {
    if (url === "https://jobs.example.com/redirect") return new Response("", { status: 302, headers: { location: "https://inside.example.com/admin" } });
    return page(JOB_HTML);
  };
  const result = await fetchPosting("https://jobs.example.com/job/1", { fetchImpl, lookup });
  assert.deepEqual(
    [result.posting.company, result.posting.role, result.posting.location, result.posting.closesOn],
    ["Acme", "Junior Developer", "Toronto, ON, CA", "2027-01-15"]
  );
  assert.equal(result.posting.description, "Build things & ship them.");
  assert.match(result.text, /Salary: \$70,000/);
  assert.doesNotMatch(result.text, /schema\.org/);
  for (const bad of ["http://127.0.0.1/", "http://localhost:3000/", "https://inside.example.com/", "ftp://jobs.example.com/", "file:///etc/passwd", "http://[::1]/"]) {
    await assert.rejects(fetchPosting(bad, { fetchImpl, lookup }), PostingError, bad);
  }
  await assert.rejects(fetchPosting("https://jobs.example.com/redirect", { fetchImpl, lookup }), /isn't a public website/);
  await assert.rejects(fetchPosting("https://jobs.example.com/x", { fetchImpl: async () => page("<p>login</p>"), lookup }), /Paste the job description/);
});

test("quick add: the page's JobPosting first, Claude fills the gaps, nothing is saved", async (t) => {
  const asked = [];
  const extractor = async ({ text, pageTitle }) => {
    asked.push({ text, pageTitle });
    return { company: "Wrong Co", role: "Wrong", location: "", workMode: "hybrid", salary: "$70,000 to $80,000 a year", closesOn: "" };
  };
  const postingFetcher = async (url) => {
    if (url.includes("login")) throw new PostingError("Couldn't read that page. Paste the job description instead.");
    return { url: "https://jobs.example.com/job/1", title: "Junior Developer - Acme Careers", text: "We are hiring. Salary: $70,000 to $80,000 a year.",
      posting: { company: "Acme", role: "Junior Developer", location: "Toronto, ON, CA", workMode: "", salary: "", closesOn: "2027-01-15", description: "Build things." } };
  };
  const { call } = await setup(t, { extractor, postingFetcher });
  const fromUrl = await call("POST", "/applications/extract", { url: "https://jobs.example.com/job/1" });
  assert.equal(fromUrl.status, 200, JSON.stringify(fromUrl.body));
  const { draft, filledBy } = fromUrl.body;
  assert.deepEqual([draft.company, draft.role, draft.location, draft.closesOn], ["Acme", "Junior Developer", "Toronto, ON, CA", "2027-01-15"]);
  assert.deepEqual([draft.salary, draft.workMode, filledBy.salary, filledBy.company], ["$70,000 to $80,000 a year", "hybrid", "claude", "page"]);
  assert.equal(draft.description, "Build things.");
  assert.equal(asked[0].pageTitle, "Junior Developer - Acme Careers");
  // A page that can't be read: say so, or carry on with pasted text.
  const blocked = await call("POST", "/applications/extract", { url: "https://jobs.example.com/login" });
  assert.equal(blocked.status, 422);
  const pasted = await call("POST", "/applications/extract", { url: "https://jobs.example.com/login", text: "Acme is hiring a Junior Developer in Toronto." });
  assert.equal(pasted.status, 200);
  assert.equal(pasted.body.draft.company, "Wrong Co");
  assert.match(pasted.body.notes[0], /Paste the job description/);
  assert.equal((await call("POST", "/applications/extract", {})).status, 400);
  assert.deepEqual((await call("GET", "/applications")).body.applications, []);
});

test("applications: create, status changes with a timeline, dates and the Home list", async (t) => {
  const { call } = await setup(t);
  assert.equal((await call("POST", "/applications", { company: "Acme" })).status, 400);
  const created = await call("POST", "/applications", {
    company: "Acme", role: "Junior Developer", postingUrl: "jobs.example.com/1", location: "Toronto", workMode: "hybrid",
    salary: "$70k–$80k", description: "Build things.", closesOn: "2026-12-19"
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.application.id;
  assert.deepEqual([created.body.application.status, created.body.application.appliedOn, created.body.application.postingUrl], ["saved", null, "https://jobs.example.com/1"]);
  assert.deepEqual(created.body.dates.map((d) => [d.kind, d.date]), [["closes", "2026-12-19"]]);

  const applied = await call("PATCH", `/applications/${id}`, { status: "applied" });
  assert.equal(applied.body.application.appliedOn, "2026-12-18");
  assert.deepEqual(applied.body.activity.map((a) => [a.kind, a.from, a.to]), [["status", "saved", "applied"], ["created", null, "saved"]]);
  assert.equal((await call("PATCH", `/applications/${id}`, { status: "hired" })).status, 400);

  await call("POST", `/applications/${id}/dates`, { kind: "interview", date: "2026-12-29", time: "10:00", note: "Video call" });
  await call("POST", `/applications/${id}/dates`, { kind: "other", date: "2027-02-01" });
  assert.equal((await call("POST", `/applications/${id}/dates`, { kind: "interview", date: "2026-12-29", time: "25:00" })).status, 400);
  const home = await call("GET", "/application-dates/upcoming");
  assert.deepEqual(home.body.dates.map((d) => [d.kind, d.date, d.time, d.urgent]), [["closes", "2026-12-19", null, true], ["interview", "2026-12-29", "10:00", false]]);
  const closes = home.body.dates[0];
  await call("PATCH", `/application-dates/${closes.id}`, { done: true });
  const after = await call("GET", "/application-dates/upcoming");
  assert.deepEqual(after.body.dates.map((d) => [d.kind, d.done, d.urgent]), [["interview", false, false], ["closes", true, false]]);

  const note = await call("POST", `/applications/${id}/notes`, { note: "Recruiter said two rounds." });
  assert.equal(note.body.activity[0].note, "Recruiter said two rounds.");
  const list = await call("GET", "/applications");
  assert.deepEqual(list.body.statuses.map((s) => s.count), [0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(list.body.applications[0].nextDate, { kind: "interview", date: "2026-12-29", time: "10:00" });
  assert.equal((await call("DELETE", `/applications/${id}`)).status, 200);
  assert.equal((await call("GET", `/applications/${id}`)).status, 404);
});

test("no response: Applied and Online assessment after the set days, never Interview, and the setting can change", async (t) => {
  const { call, database, setNow } = await setup(t);
  const make = async (role, status) => (await call("POST", "/applications", { company: "Co", role, status })).body.application.id;
  const applied = await make("A", "applied");
  const assessment = await make("B", "assessment");
  const interview = await make("C", "interview");
  const waiting = await make("D", "applied");
  await call("POST", `/applications/${waiting}/dates`, { kind: "assessment", date: "2027-01-31" });
  // 30 days pass (activity was Dec 18; Jan 17 is the 30th day).
  await database.query("UPDATE work_applications SET last_activity_at = NOW() - INTERVAL '40 days'");
  setNow(new Date("2027-01-17T17:00:00.000Z"));
  await database.query("UPDATE work_applications SET last_activity_at = '2026-12-18T17:00:00Z'");
  const list = await call("GET", "/applications");
  const status = Object.fromEntries(list.body.applications.map((app) => [app.role, app.status]));
  assert.deepEqual(status, { A: "no_response", B: "no_response", C: "interview", D: "applied" });
  const detail = await call("GET", `/applications/${applied}`);
  assert.deepEqual([detail.body.activity[0].kind, detail.body.activity[0].from, detail.body.activity[0].note], ["auto_no_response", "applied", "No update for 30 days"]);
  // Changing it back restarts the clock.
  await call("PATCH", `/applications/${assessment}`, { status: "assessment" });
  assert.equal((await call("GET", "/applications")).body.applications.find((app) => app.id === assessment).status, "assessment");
  // Off: nothing is marked.
  assert.equal((await call("PUT", "/applications-settings", { noResponseDays: 7 })).status, 400);
  const off = await call("PUT", "/applications-settings", { noResponseDays: 0 });
  assert.equal(off.body.settings.noResponseDays, 0);
  assert.deepEqual(dueForNoResponse([{ status: "applied", last_activity_at: "2026-01-01T00:00:00Z" }], { days: 0, today: "2027-01-17", timeZone: "America/Toronto" }), []);
  void interview;
});

test("linked contacts show on both pages; other users can't see or link anything", async (t) => {
  const { call, database, switchUser } = await setup(t);
  const contact = (await call("POST", "/contacts", { name: "Ann Lee", company: "Acme" })).body.contact.id;
  const app = (await call("POST", "/applications", { company: "Acme", role: "Developer" })).body.application.id;
  assert.equal((await call("PUT", `/applications/${app}/contacts/${contact}`, { role: "boss" })).status, 400);
  const linked = await call("PUT", `/applications/${app}/contacts/${contact}`, { role: "referred" });
  assert.deepEqual(linked.body.contacts.map((c) => [c.name, c.role]), [["Ann Lee", "referred"]]);
  const contactPage = await call("GET", `/contacts/${contact}`);
  assert.deepEqual(contactPage.body.applications.map((a) => [a.company, a.role, a.involvement, a.statusLabel]), [["Acme", "Developer", "referred", "Saved"]]);
  assert.deepEqual((await call("GET", "/applications")).body.applications[0].contacts.map((c) => c.name), ["Ann Lee"]);

  const other = await createUser(database, { username: "other" });
  switchUser(other);
  assert.equal((await call("GET", `/applications/${app}`)).status, 404);
  assert.equal((await call("PATCH", `/applications/${app}`, { status: "offer" })).status, 404);
  const mine = (await call("POST", "/applications", { company: "Mine", role: "Mine" })).body.application.id;
  assert.equal((await call("PUT", `/applications/${mine}/contacts/${contact}`, { role: "other" })).status, 404);
  assert.deepEqual((await call("GET", "/application-dates/upcoming")).body.dates, []);
});

test("the Applications tab: created on first sync, cells kept up to date, rows never deleted", async (t) => {
  const { call, sheets, idle } = await setup(t);
  const contact = (await call("POST", "/contacts", { name: "Ann Lee" })).body.contact.id;
  const first = (await call("POST", "/applications", { company: "Acme", role: "Developer", status: "applied", salary: "$70k", postingUrl: "https://jobs.example.com/1" })).body.application.id;
  await idle();
  const tab = sheets.tabs.get("Applications");
  assert.ok(tab, "tab created");
  const header = tab.grid[0];
  const col = (name) => header.indexOf(name);
  assert.deepEqual(header.slice(0, 4), ["Company", "Role", "Status", "Date applied"]);
  assert.deepEqual([tab.grid[1][col("Company")], tab.grid[1][col("Status")], tab.grid[1][col("Date applied")], tab.grid[1][col("Salary")]], ["Acme", "Applied", "2026-12-18", "$70k"]);
  assert.match(tab.grid[1][col("App ID")], /^[0-9a-f-]{36}$/);

  await call("PUT", `/applications/${first}/contacts/${contact}`, { role: "referred" });
  await call("POST", `/applications/${first}/dates`, { kind: "interview", date: "2026-12-29", time: "10:00" });
  // Rows sorted in the sheet: the App ID still finds the row.
  const second = (await call("POST", "/applications", { company: "Bolt", role: "Analyst" })).body.application.id;
  await idle();
  [tab.grid[1], tab.grid[2]] = [tab.grid[2], tab.grid[1]];
  await call("PATCH", `/applications/${first}`, { status: "interview" });
  await idle();
  const acme = tab.grid.find((row) => row[col("Company")] === "Acme");
  assert.equal(tab.grid.indexOf(acme), 2);
  assert.deepEqual([acme[col("Status")], acme[col("Contacts")], acme[col("Next date")]], ["Interview", "Ann Lee (referred me)", "Interview 2026-12-29 10:00"]);
  // Deleting keeps the row.
  await call("DELETE", `/applications/${second}`);
  await idle();
  const bolt = tab.grid.find((row) => row[col("Company")] === "Bolt");
  assert.equal(bolt[col("Status")], "Deleted in app");
  // More rows than the tab has: rows are added.
  for (let i = 0; i < 5; i += 1) await call("POST", "/applications", { company: `Co ${i}`, role: "Role" });
  await idle();
  assert.equal(tab.grid.filter((row) => /^[0-9a-f-]{36}$/.test(row[col("App ID")])).length, 7);
  // A failed write is reported and the next sync catches up.
  sheets.failWrites = true;
  await call("PATCH", `/applications/${first}`, { notes: "Follow up Monday" });
  await idle();
  assert.match((await call("GET", "/applications")).body.mirror.lastError, /refused/);
  sheets.failWrites = false;
  const synced = await call("POST", "/applications/sync");
  assert.equal(synced.status, 200);
  assert.equal(synced.body.mirror.lastError, null);
  assert.equal(tab.grid.find((row) => row[col("Company")] === "Acme")[col("Notes")], "Follow up Monday");
});
