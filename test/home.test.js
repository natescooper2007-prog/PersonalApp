const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createRouter } = require("../sections/home/routes");

async function startHomeServer(t, database) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 7 };
    req.today = () => ({
      date: "2026-12-17",
      start: new Date("2026-12-17T05:00:00Z"),
      end: new Date("2026-12-18T05:00:00Z")
    });
    next();
  });
  app.use("/api/home", createRouter({ database }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/home`;
}

test("002_home migration creates user-owned lists and date-keyed checks", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "002_home.sql"), "utf8");
  assert.match(sql, /CREATE TABLE daily_items/);
  assert.match(sql, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /CREATE TABLE daily_checks/);
  assert.match(sql, /UNIQUE \(user_id, item_id, local_date\)/);
  assert.match(sql, /CREATE TABLE todos/);
  assert.match(sql, /CHECK \(list IN \('get_done', 'ideas'\)\)/);
});

test("Home seeds Stretch and reads only the current user's data", async (t) => {
  const calls = [];
  const database = {
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      if (sql.includes("FROM daily_items")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO daily_items")) {
        return { rows: [{ id: 11, title: "Stretch", linked_workout: "stretch", position: 0, active: true }] };
      }
      if (sql.includes("FROM daily_checks")) return { rows: [] };
      if (sql.includes("FROM todos")) return { rows: [] };
      return { rows: [] };
    }
  };
  const base = await startHomeServer(t, database);
  const response = await fetch(base);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    date: "2026-12-17",
    dailyItems: [{ id: 11, title: "Stretch", linkedWorkout: "stretch", position: 0, checked: false }],
    todos: []
  });
  assert.ok(calls.every((call) => call.values.includes(7)));
  assert.ok(calls.some((call) =>
    call.sql.includes("INSERT INTO daily_items") &&
    call.sql.includes("user_id") &&
    call.values.includes(7)
  ));
});

test("todos can be created, moved to get done, and completed", async (t) => {
  const todos = new Map();
  let nextId = 20;
  const database = {
    async query(sql, values) {
      if (sql.includes("COALESCE(MAX(position)")) return { rows: [{ position: 0 }] };
      if (sql.includes("INSERT INTO todos")) {
        const [userId, list, title, position] = values;
        const row = { id: nextId++, list, title, position };
        todos.set(row.id, { ...row, userId, completed_at: null });
        return { rows: [row] };
      }
      if (sql.includes("SET completed_at = NOW()")) {
        const [id, userId] = values;
        const row = todos.get(id);
        if (!row || row.userId !== userId) return { rowCount: 0 };
        row.completed_at = new Date();
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE todos SET")) {
        // $3 is "Ideas is on" (true here: no feature lookup in this router-only test).
        const [id, userId, ideasOn, list] = values;
        assert.equal(ideasOn, true);
        const row = todos.get(id);
        if (!row || row.userId !== userId) return { rows: [] };
        row.list = list;
        return { rows: [{ id: row.id, list: row.list, title: row.title, position: row.position }] };
      }
      return { rows: [] };
    }
  };
  const base = await startHomeServer(t, database);
  const create = await fetch(`${base}/todos`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ list: "ideas", title: "Learn a song" })
  });
  assert.equal(create.status, 201);
  const idea = await create.json();

  const move = await fetch(`${base}/todos/${idea.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ list: "get_done" })
  });
  assert.equal(move.status, 200);
  assert.equal(todos.get(idea.id).list, "get_done");

  const complete = await fetch(`${base}/todos/${idea.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ completed: true })
  });
  assert.equal(complete.status, 204);
  assert.ok(todos.get(idea.id).completed_at);
});
