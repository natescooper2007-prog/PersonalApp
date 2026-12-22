const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { matchContact } = require("../core/work-notes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeSheets } = require("./helpers/fake-sheets");
const { today } = require("../core/time");

async function setup(t) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  const sheets = fakeSheets();
  const router = createRouter({ database, sheets, extractor: null });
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
    return { status: response.status, body: await response.json() };
  }
  const contact = async (name, company) => (await call("POST", "/contacts", { name, company })).body.contact.id;
  return { database, sheets, call, contact, user, switchUser: (next) => { current = next; } };
}

test("matching: full name, or a first name only one contact has; never a guess", () => {
  const contacts = [
    { id: "1", name: "Sarah Chen" }, { id: "2", name: "Sarah Lee" }, { id: "3", name: "Priya Patel" },
    { id: "4", name: "José Álvarez" }, { id: "5", name: "Sam Wu" }, { id: "6", name: "sam wu" }
  ];
  assert.equal(matchContact("  priya   PATEL ", contacts).match.id, "3");
  assert.equal(matchContact("Priya", contacts).match.id, "3", "the only Priya");
  assert.equal(matchContact("jose alvarez", contacts).match.id, "4", "accents and capitals ignored");
  const sarah = matchContact("Sarah", contacts);
  assert.equal(sarah.match, null, "two Sarahs: pick one");
  assert.deepEqual(sarah.candidates.map((c) => c.id), ["1", "2"]);
  assert.deepEqual(matchContact("Sam Wu", contacts).candidates.map((c) => c.id), ["5", "6"], "same full name twice: pick one");
  assert.deepEqual(matchContact("Priya Shah", contacts), { match: null, candidates: [] }, "a different last name is not a match");
  assert.deepEqual(matchContact("Chen", contacts), { match: null, candidates: [] }, "last names alone don't match");
});

test("the main note saves as written and is one per user", async (t) => {
  const { call, database } = await setup(t);
  assert.deepEqual((await call("GET", "/notes")).body.main, { body: "", updatedAt: null });
  const text = "Questions:\n- What surprised you in your first year? \n\n- How did you find this team?";
  assert.equal((await call("PUT", "/notes/main", { body: text })).status, 200);
  assert.equal((await call("PUT", "/notes/main", { body: `${text}\nMore` })).status, 200);
  assert.equal((await call("GET", "/notes")).body.main.body, `${text}\nMore`, "kept exactly, spaces and blank lines too");
  const rows = await database.query("SELECT COUNT(*)::int AS n FROM work_notes WHERE kind = 'main'");
  assert.equal(rows.rows[0].n, 1);
  assert.equal((await call("PUT", "/notes/main", { body: "x".repeat(50001) })).status, 400);
});

test("a person note links to its contact by name and shows on their page", async (t) => {
  const { call, contact } = await setup(t);
  const priya = await contact("Priya Patel", "Maple Robotics");
  const created = await call("POST", "/notes", { title: "priya" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.note.contact, { id: priya, name: "Priya Patel", company: "Maple Robotics" });
  assert.equal(created.body.note.linkedBy, "auto");
  await call("PATCH", `/notes/${created.body.note.id}`, { body: "Ask about the robotics co-op." });

  const page = await call("GET", `/contacts/${priya}`);
  assert.deepEqual(page.body.workNotes.map((note) => note.body), ["Ask about the robotics co-op."]);
  assert.equal(page.body.contact.notes, null, "the contact's own Notes field (synced with the sheet) is untouched");

  // One note per person: a second name for the same person can't link to her.
  const second = await call("POST", "/notes", { title: "Priya Patel" });
  assert.equal(second.body.note.contact, null);
  assert.equal(second.body.takenBy.contact.name, "Priya Patel");
  // Same name twice -> 409 pointing at the existing note.
  const dup = await call("POST", "/notes", { title: " PRIYA " });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.noteId, created.body.note.id);
});

test("two contacts fit: nothing links until you pick; a contact added later links by itself", async (t) => {
  const { call, contact } = await setup(t);
  const chen = await contact("Sarah Chen", "Northwind");
  await contact("Sarah Lee", "Contoso");
  const note = (await call("POST", "/notes", { title: "Sarah" })).body;
  assert.equal(note.note.contact, null);
  assert.deepEqual(note.candidates.map((c) => c.name), ["Sarah Chen", "Sarah Lee"]);
  const picked = await call("PATCH", `/notes/${note.note.id}`, { contactId: chen });
  assert.equal(picked.body.note.contact.name, "Sarah Chen");
  assert.equal(picked.body.note.linkedBy, "user");

  const later = (await call("POST", "/notes", { title: "Marcus Bell" })).body.note;
  assert.equal(later.contact, null);
  const marcus = await contact("Marcus Bell", "Fabrikam");
  assert.deepEqual((await call("GET", `/contacts/${marcus}`)).body.workNotes.map((n) => n.id), [later.id]);
  const list = (await call("GET", "/notes")).body.people;
  assert.deepEqual(list.find((entry) => entry.id === later.id).contact, { id: marcus, name: "Marcus Bell", company: "Fabrikam" });
});

test("unlinking sticks, renaming re-matches, and deleting a contact keeps the note", async (t) => {
  const { call, contact, database } = await setup(t);
  const dev = await contact("Dev Singh", "Tailspin");
  const id = (await call("POST", "/notes", { title: "Dev Singh" })).body.note.id;
  const unlinked = await call("PATCH", `/notes/${id}`, { contactId: null });
  assert.equal(unlinked.body.note.contact, null);
  assert.equal((await call("GET", `/notes/${id}`)).body.note.contact, null, "never re-linked by itself");
  assert.deepEqual((await call("GET", `/contacts/${dev}`)).body.workNotes, []);

  // Renaming an auto-linked note works its contact out again.
  const anna = await contact("Anna Ito", "Litware");
  const other = (await call("POST", "/notes", { title: "Dev Singh 2" })).body.note;
  assert.equal(other.contact, null);
  const renamed = await call("PATCH", `/notes/${other.id}`, { title: "Anna" });
  assert.equal(renamed.body.note.contact.id, anna);
  const renamedAgain = await call("PATCH", `/notes/${other.id}`, { title: "Somebody Else" });
  assert.equal(renamedAgain.body.note.contact, null);
  assert.equal((await call("PATCH", `/notes/${other.id}`, { title: "dev singh" })).status, 409, "names are unique");

  // Linking by hand to someone who already has a note is refused.
  await call("PATCH", `/notes/${other.id}`, { contactId: anna });
  const fresh = (await call("POST", "/notes", { title: "Zed" })).body.note;
  assert.equal((await call("PATCH", `/notes/${fresh.id}`, { contactId: anna })).status, 409);

  await database.query("DELETE FROM work_contacts WHERE id = $1", [anna]);
  const kept = await call("GET", `/notes/${other.id}`);
  assert.equal(kept.status, 200);
  assert.equal(kept.body.note.contact, null);

  assert.equal((await call("DELETE", `/notes/${fresh.id}`)).status, 200);
  assert.equal((await call("GET", `/notes/${fresh.id}`)).status, 404);
});

test("notes stay out of the sheet and belong to one user", async (t) => {
  const { call, contact, sheets, database, switchUser } = await setup(t);
  await contact("Priya Patel");
  const before = JSON.stringify([...sheets.tabs.values()].map((tab) => tab.grid));
  const id = (await call("POST", "/notes", { title: "Priya" })).body.note.id;
  await call("PATCH", `/notes/${id}`, { body: "secret strategy" });
  await call("PUT", "/notes/main", { body: "main thoughts" });
  assert.equal(JSON.stringify([...sheets.tabs.values()].map((tab) => tab.grid)), before);
  assert.equal(before.includes("secret strategy"), false);

  const other = await createUser(database, { username: "someone" });
  switchUser(other);
  assert.equal((await call("GET", `/notes/${id}`)).status, 404);
  assert.deepEqual((await call("GET", "/notes")).body, { main: { body: "", updatedAt: null }, people: [], contactNames: [] });
  assert.equal((await call("PATCH", `/notes/${id}`, { body: "x" })).status, 404);
  assert.equal((await call("DELETE", `/notes/${id}`)).status, 404);
});
