// API routes for Home, mounted at /api/home behind login.
const express = require("express");
const { REPEATS, addDays, daysBetween, isValidDate, nextOccurrence } = require("../../core/reminders");

const MAX_REMINDERS = 500;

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

// Ideas live in todos (list = 'ideas') but are their own feature: while Ideas is off
// for this person, ideas rows are not found and can't be made.
async function ideasOn(req) {
  return !req.features || (await req.features()).on.has("ideas");
}
const notFound = () => Object.assign(new Error("To-do not found."), { status: 404 });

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
         WHERE user_id = $1 AND completed_at IS NULL AND (list <> 'ideas' OR $2)
         ORDER BY list, position, id`,
        [req.user.id, await ideasOn(req)]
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
      if (list === "ideas" && !(await ideasOn(req))) throw notFound();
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
      if (list === "ideas" && !(await ideasOn(req))) throw notFound();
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
      const ideas = await ideasOn(req);
      if (req.body?.list === "ideas" && !ideas) throw notFound();
      if (req.body?.completed === true) {
        const { rowCount } = await db.query(
          `UPDATE todos SET completed_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND user_id = $2 AND completed_at IS NULL AND (list <> 'ideas' OR $3)`,
          [id, req.user.id, ideas]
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
      const set = fields.map((field, index) => `${field} = $${index + 4}`).join(", ");
      const { rows } = await db.query(
        `UPDATE todos SET ${set}, updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND (list <> 'ideas' OR $3)
         RETURNING id, list, title, position`,
        [id, req.user.id, ideas, ...values]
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
        "DELETE FROM todos WHERE id = $1 AND user_id = $2 AND (list <> 'ideas' OR $3)",
        [Number(req.params.id), req.user.id, await ideasOn(req)]
      );
      if (rowCount === 0) throw Object.assign(new Error("To-do not found."), { status: 404 });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  // ---- Reminders: hidden until their date, then on Home until ticked ----

  function reminderJson(row, todayDate) {
    const remindOn = row.remind_on; // to_char(…, 'YYYY-MM-DD') in every query
    return {
      id: String(row.id),
      title: row.title,
      remindOn,
      remindTime: row.remind_time || null,
      repeat: row.repeat,
      overdueDays: Math.max(0, daysBetween(remindOn, todayDate))
    };
  }

  function reminderInput(body, todayDate, { partial = false } = {}) {
    const out = {};
    if (!partial || body?.title !== undefined) {
      out.title = textInput(body?.title, "Reminder", 200);
    }
    if (!partial || body?.remindOn !== undefined) {
      if (!isValidDate(body?.remindOn)) throw Object.assign(new Error("Pick a date for the reminder."), { status: 400 });
      if (body.remindOn < todayDate) throw Object.assign(new Error("Pick today or a later date."), { status: 400 });
      out.remindOn = body.remindOn;
    }
    if (!partial || body?.remindTime !== undefined) {
      const time = body?.remindTime;
      if (time === null || time === undefined || time === "") out.remindTime = null;
      else if (typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) out.remindTime = time;
      else throw Object.assign(new Error("Time must look like 09:30."), { status: 400 });
    }
    if (!partial || body?.repeat !== undefined) {
      const repeat = body?.repeat ?? "none";
      if (!REPEATS.includes(repeat)) throw Object.assign(new Error("Repeat must be none, daily, weekly, monthly or yearly."), { status: 400 });
      out.repeat = repeat;
    }
    return out;
  }

  async function remindersJson(db, req) {
    const todayDate = req.today().date;
    const { rows } = await db.query(
      `SELECT id, title, to_char(remind_on, 'YYYY-MM-DD') AS remind_on, to_char(remind_time, 'HH24:MI') AS remind_time, repeat
       FROM reminders
       WHERE user_id = $1 AND done_at IS NULL
       ORDER BY remind_on, remind_time NULLS FIRST, id`,
      [req.user.id]
    );
    const all = rows.map((row) => reminderJson(row, todayDate));
    return {
      today: todayDate,
      tomorrow: addDays(todayDate, 1),
      due: all.filter((reminder) => reminder.remindOn <= todayDate),
      upcoming: all.filter((reminder) => reminder.remindOn > todayDate)
    };
  }

  async function findReminder(db, userId, rawId) {
    if (!/^[1-9]\d{0,15}$/.test(String(rawId))) throw Object.assign(new Error("Reminder ID is invalid."), { status: 400 });
    const { rows } = await db.query(
      `SELECT id, title, to_char(remind_on, 'YYYY-MM-DD') AS remind_on, to_char(repeat_anchor, 'YYYY-MM-DD') AS repeat_anchor, repeat
       FROM reminders WHERE id = $1 AND user_id = $2 AND done_at IS NULL`,
      [rawId, userId]
    );
    if (!rows.length) throw Object.assign(new Error("That reminder no longer exists."), { status: 404 });
    return rows[0];
  }

  router.get("/reminders", async (req, res, next) => {
    try {
      res.json(await remindersJson(requireDatabase(database), req));
    } catch (error) {
      next(error);
    }
  });

  router.post("/reminders", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const input = reminderInput(req.body, req.today().date);
      const count = await db.query(`SELECT COUNT(*)::int AS n FROM reminders WHERE user_id = $1 AND done_at IS NULL`, [req.user.id]);
      if (Number(count.rows[0].n) >= MAX_REMINDERS) {
        throw Object.assign(new Error(`You can have up to ${MAX_REMINDERS} open reminders.`), { status: 400 });
      }
      await db.query(
        `INSERT INTO reminders (user_id, title, remind_on, remind_time, repeat, repeat_anchor)
         VALUES ($1, $2, $3, $4, $5, $3)`,
        [req.user.id, input.title, input.remindOn, input.remindTime, input.repeat]
      );
      res.status(201).json(await remindersJson(db, req));
    } catch (error) {
      next(error);
    }
  });

  // Edit title, date, time or repeat. A new date also becomes the repeat anchor.
  router.patch("/reminders/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const reminder = await findReminder(db, req.user.id, req.params.id);
      const input = reminderInput(req.body, req.today().date, { partial: true });
      const columns = { title: "title", remindOn: "remind_on", remindTime: "remind_time", repeat: "repeat" };
      const sets = [];
      const values = [reminder.id, req.user.id];
      for (const [key, column] of Object.entries(columns)) {
        if (input[key] === undefined) continue;
        values.push(input[key]);
        sets.push(`${column} = $${values.length}`);
        if (key === "remindOn") sets.push(`repeat_anchor = $${values.length}`);
      }
      if (!sets.length) throw Object.assign(new Error("Nothing to change."), { status: 400 });
      await db.query(`UPDATE reminders SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2`, values);
      res.json(await remindersJson(db, req));
    } catch (error) {
      next(error);
    }
  });

  // Tick: a one-off is done; a repeating one moves to its next date after
  // today (an overdue one skips the dates that already passed).
  router.post("/reminders/:id/done", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const reminder = await findReminder(db, req.user.id, req.params.id);
      const todayDate = req.today().date;
      let nextDate = null;
      if (reminder.repeat === "none") {
        await db.query(`UPDATE reminders SET done_at = NOW(), updated_at = NOW() WHERE id = $1 AND user_id = $2`, [reminder.id, req.user.id]);
      } else {
        const after = reminder.remind_on > todayDate ? reminder.remind_on : todayDate;
        nextDate = nextOccurrence(reminder.repeat_anchor, reminder.repeat, after);
        await db.query(`UPDATE reminders SET remind_on = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2`, [reminder.id, req.user.id, nextDate]);
      }
      res.json({ nextDate, previousDate: reminder.remind_on, ...(await remindersJson(db, req)) });
    } catch (error) {
      next(error);
    }
  });

  // Undo a tick: back to the date it had (keeps the repeat anchor).
  router.post("/reminders/:id/undo", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      if (!/^[1-9]\d{0,15}$/.test(String(req.params.id))) throw Object.assign(new Error("Reminder ID is invalid."), { status: 400 });
      if (!isValidDate(req.body?.previousDate)) throw Object.assign(new Error("Nothing to undo."), { status: 400 });
      const { rowCount } = await db.query(
        `UPDATE reminders SET done_at = NULL, remind_on = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
        [req.params.id, req.user.id, req.body.previousDate]
      );
      if (!rowCount) throw Object.assign(new Error("That reminder no longer exists."), { status: 404 });
      res.json(await remindersJson(db, req));
    } catch (error) {
      next(error);
    }
  });

  router.delete("/reminders/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const reminder = await findReminder(db, req.user.id, req.params.id);
      await db.query(`DELETE FROM reminders WHERE id = $1 AND user_id = $2`, [reminder.id, req.user.id]);
      res.json(await remindersJson(db, req));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
