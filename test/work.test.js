const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { today } = require("../core/time");
const { parseContact, parseOrg, renderLog, sheetOnlyText, cellValue } = require("../core/work-contacts");

// Noon in Toronto on Dec 18, 2026.
const NOW = new Date("2026-12-18T17:00:00.000Z");

const HEADER = ["Name", "Stage", "Organization / role", "How we're connected", "Linked company", "Date contacted",
  "What we talked about", "Next step", "Next step done?", "LinkedIn / contact", "Notes"];

// An in-memory Google Sheet with the same calls as core/google-sheets.js.
function fakeSheet() {
  const blank = () => ["", "", "", "", "", "", "", "", false, "", ""];
  const grid = [
    HEADER,
    ["Ann Lee", "Research first", "Engineer, Shopify", "Alumni", "Shopify", "", "", "", false, "linkedin.com/in/ann", ""],
    ["Bob Ray", "To contact", "Recruiter, Wealthsimple", "Met at an event", "Wealthsimple", "", "", "Email him", false, "", ""],
    ["Cara Wu", "LinkedIn Random Message", "Designer", "", "", "", "", "", false, "", ""],
    blank(),
    ["Dan Oh", "Talked to", "PM, Ada", "", "Ada", "2026-12-01", "Chatted about roles", "Coffee chat in Jan", false,
      "https://www.linkedin.com/in/dan  dan@ada.com", "Nice"],
    ["Eve Kim", "Talked to", "", "", "", "Nov 20", "", "Send notes", true, "", ""],
    ["Finn Ng", "Intro email sent", "Lead, Cohere", "", "Cohere", "", "", "", false, "", ""],
    blank(), blank(), blank(), blank()
  ];
  const state = { title: "Networking contacts", sheetId: 7, rowCount: grid.length, columnCount: 11, dropdown: null, writes: [], reads: 0, failWrites: false };
  const colIndex = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const parseCell = (ref) => { const m = /^([A-Z]+)(\d+)$/.exec(ref); return { col: colIndex(m[1]), row: Number(m[2]) - 1 }; };
  const split = (range) => { const m = /^'((?:[^']|'')+)'!(.+)$/.exec(range); return { tab: m[1].replace(/''/g, "'"), ref: m[2] }; };
  return {
    grid,
    state,
    configured: true,
    async getTab(title) {
      if (title.toLowerCase() !== state.title.toLowerCase()) return null;
      return { sheetId: state.sheetId, title: state.title, rowCount: state.rowCount, columnCount: state.columnCount };
    },
    async readRange(range) {
      state.reads += 1;
      const { tab, ref } = split(range);
      assert.equal(tab, state.title);
      const [from, to] = ref.split(":");
      const start = parseCell(from);
      const end = /\d/.test(to) ? parseCell(to) : { col: colIndex(to), row: state.rowCount - 1 };
      const rows = [];
      for (let r = start.row; r <= Math.min(end.row, grid.length - 1); r += 1) {
        const row = (grid[r] || []).slice(start.col, end.col + 1);
        while (row.length && (row[row.length - 1] === "" || row[row.length - 1] === undefined)) row.pop();
        rows.push(row);
      }
      while (rows.length && !rows[rows.length - 1].length) rows.pop();
      return rows;
    },
    async writeCells(cells) {
      if (state.failWrites) throw Object.assign(new Error("Google refused access. Share the sheet with the service account as Editor."), { name: "SheetsError", status: 403 });
      for (const { range, value } of cells) {
        const { ref } = split(range);
        const { row, col } = parseCell(ref);
        assert.ok(col < state.columnCount, `write past the last column: ${ref}`);
        assert.ok(row < state.rowCount, `write past the last row: ${ref}`);
        while (grid.length <= row) grid.push(blank());
        grid[row][col] = typeof value === "string" && value.startsWith("'") ? value.slice(1) : value;
        state.writes.push(ref);
      }
    },
    async appendDimension(sheetId, dimension, length) {
      assert.equal(sheetId, state.sheetId);
      if (dimension === "COLUMNS") state.columnCount += length;
      else state.rowCount += length;
    },
    async setDropdown(sheetId, column, startRow, endRow, options) {
      state.dropdown = { column, startRow, endRow, options };
    },
    rowUrl: (gid, row) => `https://sheet.example/#gid=${gid}&range=A${row}`
  };
}

async function setup(t, { sheet = fakeSheet() } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  const router = createRouter({ database, sheets: sheet });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: current.time_zone };
    req.now = () => NOW;
    req.today = () => today(current.time_zone, NOW);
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
  return { database, user, sheet, call, idle: () => router.idle(), switchUser: (next) => { current = next; } };
}

async function setUp(t) {
  const ctx = await setup(t);
  const result = await ctx.call("POST", "/setup");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const byName = Object.fromEntries(result.body.contacts.map((contact) => [contact.name, contact]));
  return { ...ctx, setupResult: result.body, byName };
}

test("parsing: Role, Company with the linked company, links, and the log text", () => {
  assert.deepEqual(parseOrg("Engineer, Shopify", "Shopify"), { company: "Shopify", role: "Engineer" });
  assert.deepEqual(parseOrg("VP, Eng, Ada", ""), { company: "Ada", role: "VP, Eng" });
  assert.deepEqual(parseOrg("Shopify", "Shopify"), { company: "Shopify", role: null });
  assert.deepEqual(parseOrg("Designer", ""), { company: "Designer", role: null });
  assert.deepEqual(parseContact("https://www.linkedin.com/in/dan  dan@ada.com"), { linkedin: "https://www.linkedin.com/in/dan", email: "dan@ada.com", other: null });
  assert.deepEqual(parseContact("linkedin.com/in/ann 416-555-0100"), { linkedin: "https://linkedin.com/in/ann", email: null, other: "416-555-0100" });
  const log = [
    { id: "2", happened_on: "2026-12-18", kind: "coffee", note: "Talked referrals" },
    { id: "1", happened_on: "2026-12-01", kind: "sheet", note: "Chatted about roles" }
  ];
  assert.equal(renderLog(log), "2026-12-18 · Coffee chat · Talked referrals\nChatted about roles");
  assert.equal(sheetOnlyText("Sent thanks\n2026-12-18 · Coffee chat · Talked referrals\nChatted about roles", log), "Sent thanks\nChatted about roles");
  assert.equal(cellValue("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(cellValue("416-555-0100"), "'416-555-0100");
  assert.equal(cellValue("2026-12-18"), "2026-12-18");
  assert.equal(cellValue(true), true);
});

test("setup preview shows the stage changes and new columns without changing the sheet", async (t) => {
  const { call, sheet } = await setup(t);
  const preview = await call("GET", "/setup");
  assert.equal(preview.status, 200);
  assert.equal(preview.body.contacts, 6);
  assert.deepEqual(preview.body.columnsToAdd, ["Next follow-up", "Tags", "App ID"]);
  const changes = Object.fromEntries(preview.body.stageChanges.map((change) => [`${change.from} → ${change.to}`, [change.to, change.tag, change.count]]));
  assert.deepEqual(changes["Research first → Prospects"], ["Prospects", "research first", 1]);
  assert.deepEqual(changes["LinkedIn Random Message → Prospects"], ["Prospects", "linkedin message", 1]);
  assert.deepEqual(changes["Intro email sent → To reach out"], ["To reach out", "waiting for reply", 1]);
  // "Talked to": in conversation while a next step is open, else done.
  assert.deepEqual(changes["Talked to → In conversation"], ["In conversation", null, 1]);
  assert.deepEqual(changes["Talked to → Done"], ["Done", null, 1]);
  assert.equal(sheet.state.writes.length, 0);
  // Not set up yet: a sync says so.
  const sync = await call("POST", "/sync");
  assert.equal(sync.status, 409);
  assert.match(sync.body.error, /isn't set up/);
});

test("setup adds the columns and dropdown, imports every contact, and maps the old stages", async (t) => {
  const { sheet, byName, setupResult, call } = await setUp(t);
  assert.deepEqual(sheet.grid[0].slice(11), ["Next follow-up", "Tags", "App ID"]);
  assert.equal(sheet.state.columnCount, 14);
  assert.deepEqual(sheet.state.dropdown, { column: 1, startRow: 2, endRow: 12, options: ["Prospects", "To reach out", "In conversation", "Done"] });
  assert.equal(setupResult.summary.imported, 6);
  const stages = Object.fromEntries(Object.values(byName).map((contact) => [contact.name, contact.stage]));
  assert.deepEqual(stages, { "Ann Lee": "prospect", "Bob Ray": "reach_out", "Cara Wu": "prospect", "Dan Oh": "conversation", "Eve Kim": "done", "Finn Ng": "reach_out" });
  assert.deepEqual(byName["Ann Lee"].tags, ["research first"]);
  assert.deepEqual(byName["Finn Ng"].tags, ["waiting for reply"]);
  assert.deepEqual(byName["Cara Wu"].tags, ["linkedin message"]);
  // The random LinkedIn message goes to the bottom of Prospects.
  assert.ok(byName["Cara Wu"].position > byName["Ann Lee"].position);
  assert.deepEqual([byName["Dan Oh"].company, byName["Dan Oh"].role, byName["Dan Oh"].email], ["Ada", "PM", "dan@ada.com"]);
  assert.equal(byName["Ann Lee"].linkedin, "https://linkedin.com/in/ann");
  // "Nov 20" isn't a date: kept as typed.
  assert.deepEqual([byName["Eve Kim"].lastContacted, byName["Eve Kim"].lastContactedText], [null, "Nov 20"]);
  // The sheet now says the new stages and tags; App IDs are filled in; the blank row is untouched.
  assert.equal(sheet.grid[1][1], "Prospects");
  assert.equal(sheet.grid[1][12], "research first");
  assert.match(sheet.grid[1][13], /^[0-9a-f-]{36}$/);
  assert.equal(sheet.grid[5][1], "In conversation");
  assert.deepEqual(sheet.grid[4], ["", "", "", "", "", "", "", "", false, "", ""]);
  // Cells the app didn't change keep their own formatting.
  assert.equal(sheet.grid[5][9], "https://www.linkedin.com/in/dan  dan@ada.com");
  assert.equal(sheet.state.writes.some((ref) => /^[A-Z]+5$/.test(ref)), false);
  // The text in "What we talked about" became the first log entry.
  const dan = await call("GET", `/contacts/${byName["Dan Oh"].id}`);
  assert.deepEqual(dan.body.interactions.map((entry) => [entry.date, entry.kind, entry.note]), [["2026-12-01", "sheet", "Chatted about roles"]]);
  assert.equal(dan.body.sheetRowUrl, "https://sheet.example/#gid=7&range=A6");
  // A second sync has nothing to write.
  const again = await call("POST", "/sync");
  assert.equal(again.status, 200);
  assert.equal(again.body.summary.cellsWritten, 0);
});

test("edits in the sheet win; edits in the app are written back to the right cells", async (t) => {
  const { sheet, byName, call, idle } = await setUp(t);
  // In the sheet: Bob moved on and changed role.
  sheet.grid[2][1] = "In conversation";
  sheet.grid[2][2] = "Senior Recruiter, Wealthsimple";
  // Rows sorted in the sheet: Ann's row swaps with Finn's; the App ID follows the person.
  [sheet.grid[1], sheet.grid[7]] = [sheet.grid[7], sheet.grid[1]];
  const synced = await call("POST", "/sync");
  const bob = synced.body.contacts.find((contact) => contact.name === "Bob Ray");
  assert.deepEqual([bob.stage, bob.role, bob.company], ["conversation", "Senior Recruiter", "Wealthsimple"]);

  const patch = await call("PATCH", `/contacts/${byName["Ann Lee"].id}`, { nextFollowUp: "2026-12-18", tags: "research first, alumni", role: "Staff Engineer" });
  assert.equal(patch.status, 200);
  await idle();
  const annRow = sheet.grid.find((row) => row[0] === "Ann Lee");
  assert.equal(sheet.grid.indexOf(annRow), 7);
  assert.deepEqual([annRow[2], annRow[11], annRow[12]], ["Staff Engineer, Shopify", "2026-12-18", "research first, alumni"]);
});

test("the interaction log updates last contacted and is mirrored into the sheet", async (t) => {
  const { sheet, byName, call, idle } = await setUp(t);
  const dan = byName["Dan Oh"].id;
  assert.equal((await call("POST", `/contacts/${dan}/interactions`, { date: "2026-12-19", kind: "call", note: "x" })).status, 400);
  assert.equal((await call("POST", `/contacts/${dan}/interactions`, { date: "2026-12-18", kind: "dinner" })).status, 400);
  const added = await call("POST", `/contacts/${dan}/interactions`, { date: "2026-12-18", kind: "coffee", note: "Talked referrals" });
  assert.equal(added.status, 201);
  assert.equal(added.body.contact.lastContacted, "2026-12-18");
  await idle();
  assert.equal(sheet.grid[5][5], "2026-12-18");
  assert.equal(sheet.grid[5][6], "2026-12-18 · Coffee chat · Talked referrals\nChatted about roles");

  // A line typed into the cell by hand is kept as part of the "From the sheet" entry.
  sheet.grid[5][6] = `Sent a thank-you\n${sheet.grid[5][6]}`;
  await call("POST", "/sync");
  const detail = await call("GET", `/contacts/${dan}`);
  assert.deepEqual(detail.body.interactions.map((entry) => entry.note), ["Talked referrals", "Sent a thank-you\nChatted about roles"]);
  assert.equal(sheet.grid[5][6], "2026-12-18 · Coffee chat · Talked referrals\nSent a thank-you\nChatted about roles");

  // Deleting the newest entry moves last contacted back.
  const coffee = detail.body.interactions.find((entry) => entry.kind === "coffee");
  const removed = await call("DELETE", `/interactions/${coffee.id}`);
  assert.equal(removed.body.contact.lastContacted, "2026-12-01");
  await idle();
  assert.equal(sheet.grid[5][5], "2026-12-01");
});

test("a contact added in the app goes into the first empty row after the last contact", async (t) => {
  const { sheet, call, idle } = await setUp(t);
  const added = await call("POST", "/contacts", { name: "Gia Park", company: "Cohere", role: "ML Engineer", stage: "reach_out", tags: ["referral"], email: "gia@cohere.com" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.contact.waitingForSheet, true);
  assert.equal((await call("POST", "/contacts", { name: " " })).status, 400);
  assert.equal((await call("POST", "/contacts", { name: "X", email: "nope" })).status, 400);
  await idle();
  // Row 5 is a blank row between contacts: left alone. Row 9 is the first free row after Finn.
  assert.deepEqual(sheet.grid[4], ["", "", "", "", "", "", "", "", false, "", ""]);
  const row = sheet.grid[8];
  assert.deepEqual([row[0], row[1], row[2], row[4], row[9], row[12]], ["Gia Park", "To reach out", "ML Engineer, Cohere", "Cohere", "gia@cohere.com", "referral"]);
  assert.match(row[13], /^[0-9a-f-]{36}$/);
  const list = await call("GET", "/contacts");
  const gia = list.body.contacts.find((contact) => contact.name === "Gia Park");
  assert.deepEqual([gia.waitingForSheet, gia.sheetRow, gia.position], [false, 9, 0]);
  // When the tab is full, a row is added at the end (never replacing one).
  sheet.state.rowCount = sheet.grid.length;
  for (const name of ["H1", "H2", "H3", "H4"]) await call("POST", "/contacts", { name });
  await idle();
  assert.equal(sheet.grid.filter((r) => r[0]).length, 1 + 7 + 4);
  assert.equal(sheet.state.rowCount, 13);
});

test("a failed write is kept and sent by the next sync; a contact deleted from the sheet stays in the app", async (t) => {
  const { sheet, byName, call, idle } = await setUp(t);
  sheet.state.failWrites = true;
  await call("PATCH", `/contacts/${byName["Bob Ray"].id}`, { nextStep: "Call on Monday" });
  await idle();
  const failed = await call("GET", "/contacts");
  assert.match(failed.body.sync.lastError, /Editor/);
  assert.equal((await call("POST", "/sync")).status, 403);
  sheet.state.failWrites = false;
  // Meanwhile Eve's row was cleared in the sheet.
  sheet.grid[6] = ["", "", "", "", "", "", "", "", false, "", ""];
  const ok = await call("POST", "/sync");
  assert.equal(ok.status, 200);
  assert.equal(sheet.grid[2][7], "Call on Monday");
  assert.equal(ok.body.sync.lastError, null);
  assert.deepEqual(ok.body.summary.notInSheet, ["Eve Kim"]);
  assert.equal(ok.body.contacts.find((contact) => contact.name === "Eve Kim").inSheet, false);
  void idle;
});

test("moving: one tap to the top of a stage, or a drag to an exact place", async (t) => {
  const { byName, call } = await setUp(t);
  const moved = await call("POST", `/contacts/${byName["Eve Kim"].id}/move`, { stage: "prospect" });
  const prospects = (body) => body.contacts.filter((contact) => contact.stage === "prospect").map((contact) => contact.name);
  assert.deepEqual(prospects(moved.body), ["Eve Kim", "Ann Lee", "Cara Wu"]);
  const dragged = await call("POST", `/contacts/${byName["Eve Kim"].id}/move`, { stage: "prospect", index: 2 });
  assert.deepEqual(prospects(dragged.body), ["Ann Lee", "Cara Wu", "Eve Kim"]);
  assert.deepEqual(dragged.body.stages.map((stage) => stage.count), [3, 2, 1, 0]);
  assert.equal((await call("POST", `/contacts/${byName["Eve Kim"].id}/move`, { stage: "nowhere" })).status, 400);
});

test("follow-ups due today or overdue, for this user only", async (t) => {
  const { byName, call, database, switchUser } = await setUp(t);
  await call("PATCH", `/contacts/${byName["Ann Lee"].id}`, { nextFollowUp: "2026-12-18" });
  await call("PATCH", `/contacts/${byName["Eve Kim"].id}`, { nextFollowUp: "2026-12-10" });
  await call("PATCH", `/contacts/${byName["Bob Ray"].id}`, { nextFollowUp: "2026-12-19" });
  const due = await call("GET", "/follow-ups");
  assert.deepEqual(due.body.followUps.map((contact) => [contact.name, contact.followUp]), [["Eve Kim", "overdue"], ["Ann Lee", "today"]]);
  assert.equal((await call("GET", "/home")).body.followUpsDue, 2);

  const other = await createUser(database, { username: "other" });
  switchUser(other);
  assert.deepEqual((await call("GET", "/follow-ups")).body.followUps, []);
  assert.equal((await call("GET", `/contacts/${byName["Ann Lee"].id}`)).status, 404);
  assert.equal((await call("PATCH", `/contacts/${byName["Ann Lee"].id}`, { name: "Mine" })).status, 404);
  // The sheet is the only user's: with two users, syncing stops.
  assert.equal((await call("POST", "/sync")).status, 409);
});
