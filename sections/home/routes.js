// API routes for Home, mounted at /api/home behind login.
const express = require("express");

function requireDatabase(database) {
  if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
  return database;
}

function textInput(value, label, maxLength = 120) {
  if (typeof value !== "string" || !value.trim()) {
    throw Object.assign(new Error(`${label} is required.`), { status: 400 });
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw Object.assign(new Error(`${label} must be ${maxLength} characters or fewer.`), { status: 400 });
  }
  return text;
}

function createRouter({ database } = {}) {
  const router = express.Router();

  router.get("/", async (req, res, next) => {
    const db = requireDatabase(database);
    const localDate = req.today().date;
    try {
      const itemsResult = await db.query(
        `SELECT id, title, linked_workout, position, active
         FROM daily_items
         WHERE user_id = $1 AND active = TRUE
         ORDER BY position, id`,
        [req.user.id]
      );
      if (itemsResult.rows.length === 0) {
        const inserted = await db.query(
          `INSERT INTO daily_items (user_id, title, linked_workout, position)
           VALUES ($1, 'Stretch', 'stretch', 0)
           RETURNING id, title, linked_workout, position, active`,
          [req.user.id]
        );
        itemsResult.rows.push(inserted.rows[0]);
      }

      const checks = await db.query(
        `SELECT item_id FROM daily_checks
         WHERE user_id = $1 AND local_date = $2`,
        [req.user.id, localDate]
      );
      const todos = await db.query(
        `SELECT id, list, title, position
         FROM todos
         WHERE user_id = $1 AND completed_at IS NULL
         ORDER BY list, position, id`,
        [req.user.id]
      );
      const checked = new Set(checks.rows.map((row) => String(row.item_id)));
      res.json({
        date: localDate,
        dailyItems: itemsResult.rows.map((row) => ({
          id: row.id,
          title: row.title,
          linkedWorkout: row.linked_workout,
          position: row.position,
          checked: checked.has(String(row.id))
        })),
        todos: todos.rows
          .filter((row) => row.list === "get_done")
          .map((row) => ({ id: row.id, title: row.title, position: row.position }))
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/daily-items", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const title = textInput(req.body?.title, "Title");
      const linkedWorkout = req.body?.linkedWorkout === "stretch" ? "stretch" : null;
      const positionResult = await db.query(
        `SELECT COALESCE(MAX(position), -1) + 1 AS position
         FROM daily_items WHERE user_id = $1`,
        [req.user.id]
      );
      const { rows } = await db.query(
        `INSERT INTO daily_items (user_id, title, linked_workout, position)
         VALUES ($1, $2, $3, $4)
         RETURNING id, title, linked_workout, position, active`,
        [req.user.id, title, linkedWorkout, positionResult.rows[0].position]
      );
      res.status(201).json({
        id: rows[0].id,
        title: rows[0].title,
        linkedWorkout: rows[0].linked_workout,
        position: rows[0].position,
        checked: false
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/daily-items/:id", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("Invalid item."), { status: 400 });
      const fields = [];
      const values = [];
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "title")) {
        fields.push("title"); values.push(textInput(req.body.title, "Title"));
      }
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "position")) {
        if (!Number.isSafeInteger(req.body.position) || req.body.position < 0) {
          throw Object.assign(new Error("Position must be a whole number."), { status: 400 });
        }
        fields.push("position"); values.push(req.body.position);
      }
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "active")) {
        if (typeof req.body.active !== "boolean") {
          throw Object.assign(new Error("Active must be true or false."), { status: 400 });
        }
        fields.push("active"); values.push(req.body.active);
      }
      if (fields.length === 0) throw Object.assign(new Error("No changes supplied."), { status: 400 });
      const set = fields.map((field, index) => `${field} = $${index + 3}`).join(", ");
      const { rows } = await db.query(
        `UPDATE daily_items SET ${set}, updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, title, linked_workout, position, active`,
        [id, req.user.id, ...values]
      );
      if (rows.length === 0) throw Object.assign(new Error("Item not found."), { status: 404 });
      res.json({
        id: rows[0].id,
        title: rows[0].title,
        linkedWorkout: rows[0].linked_workout,
        position: rows[0].position
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/daily-items/:id", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const id = Number(req.params.id);
      const { rowCount } = await db.query(
        "DELETE FROM daily_items WHERE id = $1 AND user_id = $2",
        [id, req.user.id]
      );
      if (rowCount === 0) throw Object.assign(new Error("Item not found."), { status: 404 });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.put("/daily-items/:id/check", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const id = Number(req.params.id);
      if (typeof req.body?.checked !== "boolean") {
        throw Object.assign(new Error("Checked must be true or false."), { status: 400 });
      }
      const localDate = req.today().date;
      if (req.body.checked) {
        await db.query(
          `INSERT INTO daily_checks (user_id, item_id, local_date)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, item_id, local_date) DO NOTHING`,
          [req.user.id, id, localDate]
        );
      } else {
        await db.query(
          "DELETE FROM daily_checks WHERE user_id = $1 AND item_id = $2 AND local_date = $3",
          [req.user.id, id, localDate]
        );
      }
      res.json({ id, checked: req.body.checked, date: localDate });
    } catch (error) {
      next(error);
    }
  });

  router.get("/todos", async (req, res, next) => {
    const db = requireDatabase(database);
    const list = req.query.list;
    if (!["get_done", "ideas"].includes(list)) {
      return res.status(400).json({ error: "List must be get_done or ideas." });
    }
    try {
      const { rows } = await db.query(
        `SELECT id, title, position
         FROM todos
         WHERE user_id = $1 AND list = $2 AND completed_at IS NULL
         ORDER BY position, id`,
        [req.user.id, list]
      );
      res.json({ todos: rows.map((row) => ({ id: row.id, title: row.title, position: row.position })) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/todos", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const list = req.body?.list;
      if (!["get_done", "ideas"].includes(list)) {
        throw Object.assign(new Error("List must be get_done or ideas."), { status: 400 });
      }
      const title = textInput(req.body.title, "Title");
      const positionResult = await db.query(
        `SELECT COALESCE(MAX(position), -1) + 1 AS position
         FROM todos WHERE user_id = $1 AND list = $2`,
        [req.user.id, list]
      );
      const { rows } = await db.query(
        `INSERT INTO todos (user_id, list, title, position)
         VALUES ($1, $2, $3, $4)
         RETURNING id, list, title, position`,
        [req.user.id, list, title, positionResult.rows[0].position]
      );
      res.status(201).json({ id: rows[0].id, title: rows[0].title, position: rows[0].position });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/todos/:id", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const id = Number(req.params.id);
      if (req.body?.completed === true) {
        const { rowCount } = await db.query(
          `UPDATE todos SET completed_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND user_id = $2 AND completed_at IS NULL`,
          [id, req.user.id]
        );
        if (rowCount === 0) throw Object.assign(new Error("To-do not found."), { status: 404 });
        return res.status(204).end();
      }
      const fields = [];
      const values = [];
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "title")) {
        fields.push("title"); values.push(textInput(req.body.title, "Title"));
      }
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "list")) {
        if (!["get_done", "ideas"].includes(req.body.list)) {
          throw Object.assign(new Error("List must be get_done or ideas."), { status: 400 });
        }
        fields.push("list"); values.push(req.body.list);
      }
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "position")) {
        fields.push("position"); values.push(req.body.position);
      }
      if (fields.length === 0) throw Object.assign(new Error("No changes supplied."), { status: 400 });
      const set = fields.map((field, index) => `${field} = $${index + 3}`).join(", ");
      const { rows } = await db.query(
        `UPDATE todos SET ${set}, updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, list, title, position`,
        [id, req.user.id, ...values]
      );
      if (rows.length === 0) throw Object.assign(new Error("To-do not found."), { status: 404 });
      return res.json({ id: rows[0].id, title: rows[0].title, position: rows[0].position });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/todos/:id", async (req, res, next) => {
    const db = requireDatabase(database);
    try {
      const { rowCount } = await db.query(
        "DELETE FROM todos WHERE id = $1 AND user_id = $2",
        [Number(req.params.id), req.user.id]
      );
      if (rowCount === 0) throw Object.assign(new Error("To-do not found."), { status: 404 });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
