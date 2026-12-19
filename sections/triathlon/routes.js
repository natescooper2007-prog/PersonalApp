// API routes for Triathlon, mounted at /api/triathlon behind login.
// Four checklists (swim, run, bike, race day) with optional named groups.
// Reset only unchecks; items and groups are removed only when you delete them.
const express = require("express");
const { withTransaction } = require("../../core/courses");
const { DEFAULTS, KINDS } = require("../../core/triathlon-defaults");

const SEED_LOCK = 751904214;
const MAX_ITEMS = 300;
const MAX_GROUPS = 30;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireDatabase(database) {
  if (!database) throw httpError(503, "Database is unavailable.");
  return database;
}

function idParam(value, label = "ID") {
  if (!/^[1-9]\d{0,15}$/.test(String(value))) throw httpError(400, `${label} is invalid.`);
  return String(value);
}

function kindParam(value) {
  if (!KINDS.includes(value)) throw httpError(404, "Checklist not found.");
  return value;
}

function textInput(value, label, maxLength) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) throw httpError(400, `${label} is required.`);
  if (text.length > maxLength) throw httpError(400, `${label} must be ${maxLength} characters or fewer.`);
  return text;
}

const sameText = (left, right) => left.toLowerCase() === right.toLowerCase();

// Inserts the default lists the user doesn't have yet (normally all four, once).
async function seedDefaults(db, userId) {
  const existing = await db.query(`SELECT kind FROM checklists WHERE user_id = $1`, [userId]);
  if (existing.rows.length === KINDS.length) return;
  await withTransaction(db, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [SEED_LOCK, userId]);
    const have = new Set((await client.query(`SELECT kind FROM checklists WHERE user_id = $1`, [userId])).rows.map((row) => row.kind));
    for (const kind of KINDS) {
      if (have.has(kind)) continue;
      const list = (await client.query(
        `INSERT INTO checklists (user_id, kind) VALUES ($1, $2) RETURNING id`,
        [userId, kind]
      )).rows[0];
      let groupPosition = 0;
      for (const group of DEFAULTS[kind].groups) {
        let groupId = null;
        if (group.name) {
          groupId = (await client.query(
            `INSERT INTO checklist_groups (user_id, checklist_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id`,
            [userId, list.id, group.name, groupPosition++]
          )).rows[0].id;
        }
        for (const [position, title] of group.items.entries()) {
          await client.query(
            `INSERT INTO checklist_items (user_id, checklist_id, group_id, title, position) VALUES ($1, $2, $3, $4, $5)`,
            [userId, list.id, groupId, title, position]
          );
        }
      }
    }
  });
}

async function loadLists(db, userId) {
  const lists = (await db.query(
    `SELECT id, kind, last_reset_at FROM checklists WHERE user_id = $1`,
    [userId]
  )).rows;
  const groups = (await db.query(
    `SELECT id, checklist_id, name FROM checklist_groups WHERE user_id = $1 ORDER BY position, id`,
    [userId]
  )).rows;
  const items = (await db.query(
    `SELECT id, checklist_id, group_id, title, checked FROM checklist_items WHERE user_id = $1 ORDER BY position, id`,
    [userId]
  )).rows;
  return KINDS.map((kind) => lists.find((list) => list.kind === kind)).filter(Boolean).map((list) => {
    const own = items.filter((item) => String(item.checklist_id) === String(list.id));
    const itemJson = (item) => ({ id: String(item.id), title: item.title, checked: item.checked });
    const sections = [
      { id: null, name: null, items: own.filter((item) => item.group_id === null).map(itemJson) },
      ...groups
        .filter((group) => String(group.checklist_id) === String(list.id))
        .map((group) => ({
          id: String(group.id),
          name: group.name,
          items: own.filter((item) => String(item.group_id) === String(group.id)).map(itemJson)
        }))
    ];
    return {
      kind: list.kind,
      title: DEFAULTS[list.kind].title,
      lastResetAt: list.last_reset_at,
      total: own.length,
      checked: own.filter((item) => item.checked).length,
      groups: sections
    };
  });
}

function createRouter({ database } = {}) {
  const router = express.Router();

  async function respond(res, db, userId, extra = {}) {
    res.json({ ...extra, lists: await loadLists(db, userId) });
  }

  async function listFor(db, userId, kind) {
    await seedDefaults(db, userId);
    const { rows } = await db.query(`SELECT id FROM checklists WHERE user_id = $1 AND kind = $2`, [userId, kind]);
    return rows[0].id;
  }

  async function findGroup(db, userId, rawId) {
    const id = idParam(rawId, "Group ID");
    const { rows } = await db.query(
      `SELECT g.id, g.checklist_id, g.name, c.kind FROM checklist_groups g JOIN checklists c ON c.id = g.checklist_id
       WHERE g.id = $1 AND g.user_id = $2`,
      [id, userId]
    );
    if (!rows.length) throw httpError(404, "That group no longer exists.");
    return rows[0];
  }

  async function findItem(db, userId, rawId) {
    const id = idParam(rawId, "Item ID");
    const { rows } = await db.query(
      `SELECT id, checklist_id, group_id, title FROM checklist_items WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!rows.length) throw httpError(404, "That item no longer exists.");
    return rows[0];
  }

  // groupId from the client: null (no group) or a group of this list.
  async function groupInList(db, userId, checklistId, raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const group = await findGroup(db, userId, raw);
    if (String(group.checklist_id) !== String(checklistId)) throw httpError(400, "That group belongs to another list.");
    return group.id;
  }

  async function nextItemPosition(db, checklistId, groupId) {
    const { rows } = await db.query(
      `SELECT COALESCE(MAX(position) + 1, 0) AS next FROM checklist_items
       WHERE checklist_id = $1 AND group_id IS NOT DISTINCT FROM $2`,
      [checklistId, groupId]
    );
    return Number(rows[0].next);
  }

  router.get("/", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      await seedDefaults(db, req.user.id);
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // ---- Items ----

  router.post("/:kind/items", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const checklistId = await listFor(db, req.user.id, kindParam(req.params.kind));
      const title = textInput(req.body?.title, "Item", 200);
      const groupId = await groupInList(db, req.user.id, checklistId, req.body?.groupId);
      const count = await db.query(`SELECT COUNT(*)::int AS count FROM checklist_items WHERE checklist_id = $1`, [checklistId]);
      if (Number(count.rows[0].count) >= MAX_ITEMS) throw httpError(400, `A list can hold up to ${MAX_ITEMS} items.`);
      await db.query(
        `INSERT INTO checklist_items (user_id, checklist_id, group_id, title, position) VALUES ($1, $2, $3, $4, $5)`,
        [req.user.id, checklistId, groupId, title, await nextItemPosition(db, checklistId, groupId)]
      );
      res.status(201);
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // Tick, rename, or move to another group (it goes to the end of that group).
  router.patch("/items/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const item = await findItem(db, req.user.id, req.params.id);
      const sets = [];
      const values = [item.id, req.user.id];
      if (req.body?.checked !== undefined) {
        if (typeof req.body.checked !== "boolean") throw httpError(400, "checked must be true or false.");
        values.push(req.body.checked);
        sets.push(`checked = $${values.length}`);
      }
      if (req.body?.title !== undefined) {
        values.push(textInput(req.body.title, "Item", 200));
        sets.push(`title = $${values.length}`);
      }
      if (req.body?.groupId !== undefined) {
        const groupId = await groupInList(db, req.user.id, item.checklist_id, req.body.groupId);
        if (String(groupId) !== String(item.group_id)) {
          values.push(groupId);
          sets.push(`group_id = $${values.length}`);
          values.push(await nextItemPosition(db, item.checklist_id, groupId));
          sets.push(`position = $${values.length}`);
        }
      }
      if (!sets.length && req.body?.groupId === undefined) throw httpError(400, "Nothing to change.");
      if (sets.length) {
        await db.query(
          `UPDATE checklist_items SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
          values
        );
      }
      // A tick only needs a short answer; edits return the lists.
      if (Object.keys(req.body || {}).every((key) => key === "checked")) return res.json({ ok: true });
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  router.delete("/items/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const item = await findItem(db, req.user.id, req.params.id);
      await db.query(`DELETE FROM checklist_items WHERE id = $1 AND user_id = $2`, [item.id, req.user.id]);
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // Order inside one group: { groupId: id | null, ids: [...] } with every item of that group once.
  router.put("/:kind/order", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const checklistId = await listFor(db, req.user.id, kindParam(req.params.kind));
      const groupId = await groupInList(db, req.user.id, checklistId, req.body?.groupId);
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || ids.length > MAX_ITEMS) throw httpError(400, "Order is invalid.");
      const clean = ids.map((value) => idParam(value, "Item ID"));
      await withTransaction(db, async (client) => {
        const current = await client.query(
          `SELECT id FROM checklist_items WHERE checklist_id = $1 AND user_id = $2
           AND group_id IS NOT DISTINCT FROM $3 FOR UPDATE`,
          [checklistId, req.user.id, groupId]
        );
        const known = new Set(current.rows.map((row) => String(row.id)));
        const sent = new Set(clean);
        if (sent.size !== clean.length || sent.size !== known.size || clean.some((id) => !known.has(id))) {
          throw httpError(409, "The list changed somewhere else. Reload and try again.");
        }
        for (const [position, id] of clean.entries()) {
          await client.query(`UPDATE checklist_items SET position = $3 WHERE id = $1 AND user_id = $2`, [id, req.user.id, position]);
        }
      });
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // Drag into another group of the same list: { groupId: id | null, index }.
  // Puts the item at that index in the target group and renumbers both groups.
  router.post("/items/:id/move", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const item = await findItem(db, req.user.id, req.params.id);
      const groupId = await groupInList(db, req.user.id, item.checklist_id, req.body?.groupId);
      const index = req.body?.index;
      if (!Number.isInteger(index) || index < 0 || index > MAX_ITEMS) throw httpError(400, "Position is invalid.");
      await withTransaction(db, async (client) => {
        const renumber = async (group, ids) => {
          for (const [position, id] of ids.entries()) {
            await client.query(
              `UPDATE checklist_items SET position = $3, group_id = $4, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
              [id, req.user.id, position, group]
            );
          }
        };
        const idsIn = async (group) => (await client.query(
          `SELECT id FROM checklist_items WHERE checklist_id = $1 AND user_id = $2
           AND group_id IS NOT DISTINCT FROM $3 ORDER BY position, id FOR UPDATE`,
          [item.checklist_id, req.user.id, group]
        )).rows.map((row) => String(row.id)).filter((id) => id !== String(item.id));
        const target = await idsIn(groupId);
        target.splice(Math.min(index, target.length), 0, String(item.id));
        await renumber(groupId, target);
        if (String(groupId) !== String(item.group_id)) await renumber(item.group_id, await idsIn(item.group_id));
      });
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // ---- Groups ----

  router.post("/:kind/groups", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const checklistId = await listFor(db, req.user.id, kindParam(req.params.kind));
      const name = textInput(req.body?.name, "Group name", 60);
      const existing = (await db.query(`SELECT name, position FROM checklist_groups WHERE checklist_id = $1`, [checklistId])).rows;
      if (existing.some((group) => sameText(group.name, name))) throw httpError(409, `There is already a group called ${name}.`);
      if (existing.length >= MAX_GROUPS) throw httpError(400, `A list can have up to ${MAX_GROUPS} groups.`);
      const position = existing.reduce((max, group) => Math.max(max, group.position), -1) + 1;
      await db.query(
        `INSERT INTO checklist_groups (user_id, checklist_id, name, position) VALUES ($1, $2, $3, $4)`,
        [req.user.id, checklistId, name, position]
      );
      res.status(201);
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  router.patch("/groups/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const group = await findGroup(db, req.user.id, req.params.id);
      const name = textInput(req.body?.name, "Group name", 60);
      const clash = await db.query(
        `SELECT 1 FROM checklist_groups WHERE checklist_id = $1 AND lower(name) = lower($2) AND id <> $3`,
        [group.checklist_id, name, group.id]
      );
      if (clash.rows.length) throw httpError(409, `There is already a group called ${name}.`);
      await db.query(
        `UPDATE checklist_groups SET name = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
        [group.id, req.user.id, name]
      );
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // Deletes the group and the items in it (the app confirms with the count first).
  router.delete("/groups/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const group = await findGroup(db, req.user.id, req.params.id);
      await db.query(`DELETE FROM checklist_groups WHERE id = $1 AND user_id = $2`, [group.id, req.user.id]);
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // Group order: { ids: [...] } with every group of the list once.
  router.put("/:kind/group-order", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const checklistId = await listFor(db, req.user.id, kindParam(req.params.kind));
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || ids.length > MAX_GROUPS) throw httpError(400, "Order is invalid.");
      const clean = ids.map((value) => idParam(value, "Group ID"));
      await withTransaction(db, async (client) => {
        const current = await client.query(
          `SELECT id FROM checklist_groups WHERE checklist_id = $1 AND user_id = $2 FOR UPDATE`,
          [checklistId, req.user.id]
        );
        const known = new Set(current.rows.map((row) => String(row.id)));
        const sent = new Set(clean);
        if (sent.size !== clean.length || sent.size !== known.size || clean.some((id) => !known.has(id))) {
          throw httpError(409, "The list changed somewhere else. Reload and try again.");
        }
        for (const [position, id] of clean.entries()) {
          await client.query(`UPDATE checklist_groups SET position = $3 WHERE id = $1 AND user_id = $2`, [id, req.user.id, position]);
        }
      });
      await respond(res, db, req.user.id);
    } catch (error) {
      next(error);
    }
  });

  // ---- Reset and defaults ----

  // Unchecks every item of one list. Nothing is removed.
  router.post("/:kind/reset", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const checklistId = await listFor(db, req.user.id, kindParam(req.params.kind));
      const { rowCount } = await db.query(
        `UPDATE checklist_items SET checked = FALSE, updated_at = NOW() WHERE checklist_id = $1 AND user_id = $2 AND checked`,
        [checklistId, req.user.id]
      );
      await db.query(`UPDATE checklists SET last_reset_at = NOW() WHERE id = $1 AND user_id = $2`, [checklistId, req.user.id]);
      await respond(res, db, req.user.id, { unchecked: rowCount });
    } catch (error) {
      next(error);
    }
  });

  // Unchecks every item of all four lists. Nothing is removed.
  router.post("/reset-all", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      await seedDefaults(db, req.user.id);
      const { rowCount } = await db.query(
        `UPDATE checklist_items SET checked = FALSE, updated_at = NOW() WHERE user_id = $1 AND checked`,
        [req.user.id]
      );
      await db.query(`UPDATE checklists SET last_reset_at = NOW() WHERE user_id = $1`, [req.user.id]);
      await respond(res, db, req.user.id, { unchecked: rowCount });
    } catch (error) {
      next(error);
    }
  });

  // Adds back default items that are missing (same text, any case), recreating
  // a default group by name if needed. Never removes or changes anything.
  router.post("/:kind/restore-defaults", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const kind = kindParam(req.params.kind);
      const checklistId = await listFor(db, req.user.id, kind);
      const added = await withTransaction(db, async (client) => {
        const titles = (await client.query(`SELECT title FROM checklist_items WHERE checklist_id = $1`, [checklistId])).rows.map((row) => row.title);
        const groups = (await client.query(`SELECT id, name, position FROM checklist_groups WHERE checklist_id = $1`, [checklistId])).rows;
        let count = 0;
        for (const group of DEFAULTS[kind].groups) {
          const missing = group.items.filter((title) => !titles.some((existing) => sameText(existing, title)));
          if (!missing.length) continue;
          let groupId = null;
          if (group.name) {
            let found = groups.find((entry) => sameText(entry.name, group.name));
            if (!found) {
              const position = groups.reduce((max, entry) => Math.max(max, entry.position), -1) + 1;
              found = (await client.query(
                `INSERT INTO checklist_groups (user_id, checklist_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id, name, position`,
                [req.user.id, checklistId, group.name, position]
              )).rows[0];
              groups.push(found);
            }
            groupId = found.id;
          }
          let position = await nextItemPosition(client, checklistId, groupId);
          for (const title of missing) {
            await client.query(
              `INSERT INTO checklist_items (user_id, checklist_id, group_id, title, position) VALUES ($1, $2, $3, $4, $5)`,
              [req.user.id, checklistId, groupId, title, position++]
            );
            count += 1;
          }
        }
        return count;
      });
      await respond(res, db, req.user.id, { added });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
